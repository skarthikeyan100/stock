import Log from '../util/Log';
import { cancelThenRecheck, fillStateUnknownError, buyPollMs, FillWaitBuy } from '../util/fillWait';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { sleep } from '../util/sleep';
import { runOrderWrite } from '../util/brokerOrderQueue';
import { markNotPlaced } from '../util/notPlaced';
import { brokerOrderAccepted } from '../util/brokerRetry';
import { SessionValidityCache } from '../util/SessionValidityCache';
import { markLoggedIn } from '../util/loginState';

// breezeconnect ships no TypeScript types and is a plain CommonJS export
// (exports.BreezeConnect = ...), so it's required untyped here rather than
// via an ambient .d.ts like kiteconnect.d.ts - matches the existing
// convention for other untyped libs in this codebase (see payout.ts,
// functions.ts).
// breezeconnect sets NODE_TLS_REJECT_UNAUTHORIZED='0' when it is loaded (breezeConnect.js), which turns certificate verification off for every
// HTTPS and WebSocket connection of the process - all brokers included. The earlier value is put back right after the load: the ICICI hosts it uses
// pass normal verification (checked 2026-12-01).
const tlsSetting = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
const { BreezeConnect } = require('breezeconnect');
if (tlsSetting === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
else process.env.NODE_TLS_REJECT_UNAUTHORIZED = tlsSetting;
const BREEZE_API_URL = 'https://api.icicidirect.com/breezeapi/api/v1/';

// breezeconnect's own error handling destroys the real HTTP error body: its
// internal errorException() helper (breezeConnect.js) does
// `throw message + error.stack` - a STRING, not an Error - so the original
// axios error's `.response.data` (which carries ICICI's real error message,
// e.g. "Request Denied: Kindly pass 'limit' as parameter...") is gone by the
// time it reaches our code. Worse, every wrapped method's own catch block
// re-wraps that already-mangled string through errorException a SECOND time,
// and a string has no `.stack`, producing garbage like
// "placeOrder() Errorundefined" (confirmed live 2026-09-17).
//
// The only way to recover the real body is to capture it independently,
// before breezeconnect's catch ever runs - this interceptor runs inside
// axios's own promise chain, ahead of that. Scoped to icicidirect.com (not
// installed on RestAPI.ts's shared global axios instance) and, like that
// file's own interceptors, deliberately narrow so it can't affect unrelated
// callers. NOT concurrency-safe (a second concurrent Breeze call can
// overwrite this before the first one's catch block reads it) - acceptable
// here since this app places orders for one ICICI account mostly serially,
// matching the same single-account assumption Kite.buyHaltReason makes.
let lastBreezeHttpError: { url?: string; status?: number; data?: any; code?: string; text?: string } | null = null;
axios.interceptors.response.use(
    (response) => response,
    (error) => {
        if (error?.config?.url?.includes('icicidirect.com')) {
            lastBreezeHttpError = { url: error.config.url, status: error.response?.status, data: error.response?.data, code: error.code, text: error.message };
        }
        return Promise.reject(error);
    }
);

// Terminal verdicts from getFillPrice's poll loop, tagged so they are never confused with a
// transient poll error (message-regex classification missed e.g. 'Order Rejected'/'Expired').
class BreezeTerminalOrderError extends Error {
    // Carries the partial fill (same shape as Kite's driftCancelled errors) so executors can book it.
    driftCancelled = false;
    filledQuantity = 0;
    averagePrice = 0;
    constructor(message: string, partial?: { filled: number; price: number }) {
        super(message);
        this.name = 'BreezeTerminalOrderError';
        if (partial && partial.filled > 0) {
            this.driftCancelled = true;
            this.filledQuantity = partial.filled;
            this.averagePrice = partial.price;
        }
    }
}

class Breeze {
    private static instance: Breeze;

    // ICICI Breeze (BreezeConnect) API credentials - update these with your
    // actual keys from https://api.icicidirect.com/apiuser/register-apps.
    // Register the app's Redirect URL as <server origin>/breeze/callback
    // (e.g. http://localhost:3000/breeze/callback for local dev) - matches
    // the /ant/callback, /kite/callback convention.
    private appKey = '60p7JA03s42b462Z58K39T796437m239';
    private appSecret = '5b459373860r3(CK2j1s(9918Y4y7360';

    private breeze: any;
    // Every Breeze order this process has placed (placeOrder and squareOff): see ANT.placedOrderIds.
    private placedOrderIds = new Set<string>();
    isOwnOrder(orderId: string): boolean { return this.placedOrderIds.has(String(orderId)); }
    private apiSession: string | null = null;
    private sessionFile = path.join(__dirname, '../../.breeze_session.json');
    // Tracks the in-flight constructor-time session restore (see loadSession) -
    // hasValidSession() and every other public method await this first, so a
    // caller in a freshly-started process (e.g. `order`, right after restart)
    // can't race ahead of the restore and see "no session" when a valid one
    // is on disk and simply hasn't finished loading yet (confirmed live
    // 2026-09-17: the very first buy attempt after an `order` restart failed
    // with "Please login first" despite a valid .breeze_session.json, because
    // hasValidSession() ran before the fire-and-forget generateSession() call
    // below had resolved).
    private sessionLoadPromise: Promise<void> | null = null;

    private constructor() {
        this.breeze = new BreezeConnect({ appKey: this.appKey });
        this.loadSession();
    }

    static getInstance(): Breeze {
        if (!Breeze.instance) {
            Breeze.instance = new Breeze();
        }
        return Breeze.instance;
    }

    // Every breezeconnect call goes through here. Two failure shapes to
    // normalize into a real, useful Error:
    //  1. The SDK throws (HTTP-level failure) - the real message is already
    //     gone from `error` itself (see header comment), so fall back to
    //     `lastBreezeHttpError` captured by the interceptor above.
    //  2. The SDK resolves normally with ICICI's own error envelope
    //     (`{Success: null, Status: 500, Error: "..."}`) - confirmed live,
    //     this is how *business* errors (bad params, rejected orders) come
    //     back, never as a throw.
    private async callSdk<T>(methodName: string, fn: () => Promise<T>): Promise<any> {
        let result: any;
        // Reset so a diagnostic captured by an EARLIER failed call is never attributed to this one.
        lastBreezeHttpError = null;
        try {
            result = await fn();
        } catch (e) {
            const captured = lastBreezeHttpError as { url?: string; status?: number; data?: any; code?: string; text?: string } | null;
            lastBreezeHttpError = null;
            const body = captured?.data?.Error ?? (captured?.data ? (typeof captured.data === 'string' ? captured.data : JSON.stringify(captured.data)).slice(0, 200) : undefined);
            // The SDK throws a STRING (message + error.stack, see header comment), never an Error: its first 200 chars name the axios failure
            // (timeout / ECONNRESET / socket hang up / status code) when no response body was captured.
            const sdkText = e instanceof Error ? e.message : typeof e === 'string' ? e.slice(0, 200) : undefined;
            // Status and cause are prefixed so a log line tells 429 from 5xx from a timeout or reset (no response at all).
            const cause = captured ? [captured.status ? `HTTP ${captured.status}` : 'no HTTP response', captured.code, captured.status ? undefined : captured.text].filter(Boolean).join(' ') : undefined;
            const detail = body ?? sdkText;
            throw new Error(`Breeze ${methodName} failed: ${cause ? `[${cause}] ` : ''}${detail ?? 'breezeconnect SDK threw with no recoverable diagnostic'}`);
        }
        if (result?.Error || (result?.Status && result.Status !== 200)) {
            const refusal = new Error(`Breeze ${methodName} failed: ${result.Error ?? `unexpected status ${result.Status}`}`);
            // ICICI answered the placement with an error envelope: it was refused, nothing is resting.
            throw methodName === 'placeOrder' ? markNotPlaced(refusal) : refusal;
        }
        return result;
    }

    // Public re-read hook, mirroring Kite.reloadSession/ANT's session
    // reload - lets a long-running process (e.g. `order`) pick up a fresh
    // login done by a different process (`frontend`) without restarting.
    reloadSession(): void {
        this.loadSession();
    }

    private loadSession(): void {
        try {
            if (fs.existsSync(this.sessionFile)) {
                const data = JSON.parse(fs.readFileSync(this.sessionFile, 'utf-8'));
                if (data.apiSession) {
                    // Tracked (not truly fire-and-forget) so hasValidSession()/
                    // every other public method can await this exact in-flight
                    // restore instead of racing ahead of it - see the field
                    // comment above.
                    this.sessionLoadPromise = this.generateSession(data.apiSession, true).catch((e: any) =>
                        Log.log('[Breeze] Failed to restore session from file:', e)
                    );
                    Log.log('[Breeze] Session loaded from file');
                }
            }
        } catch (e) {
            Log.log('[Breeze] Failed to load session:', e);
        }
    }

    // Every public method that needs an active session calls this first: waits for the on-disk session to finish loading, then throws
    // if there still is none.
    private async requireSession(): Promise<void> {
        await this.ensureSessionRestored();
        if (!this.apiSession) throw new Error('No active Breeze session. Please login first.');
    }

    // Waits for the on-disk session load to settle (used directly by hasValidSession, which must not throw).
    private async ensureSessionRestored(): Promise<void> {
        if (this.sessionLoadPromise) {
            await this.sessionLoadPromise;
            this.sessionLoadPromise = null;
        }
    }

    // --- Live streaming (WebSocket) ---
    // breezeconnect's SDK funnels BOTH price ticks and order notifications
    // through the exact same single `breeze.onTicks` callback (confirmed by
    // reading breezeConnect.js's onMessage/notify wiring - subscribeFeeds's
    // getOrderNotification branch does `wsConnectOrder(); notify();`, and
    // `notify()` is just `socketOrder.on('order', self.onMessage)`, the same
    // onMessage that regular quote ticks use) - so this class owns ONE
    // dispatcher installed once, fanning out to however many listeners
    // BreezeStream/BreezeOrderNotifyStream register, rather than each of
    // those modules fighting over the SDK's single onTicks slot directly.
    // Distinguished by shape: an order notification (parseData's order_dict
    // branch) always carries `orderStatus`; a price tick (parseData's
    // dataDict branch) never does.
    // Sets, not arrays: registering the same callback twice (e.g. a stream re-running connect())
    // must not deliver every tick/fill twice.
    private quoteListeners = new Set<(tick: any) => void>();
    private orderNotifyListeners = new Set<(notification: any) => void>();
    private wsDispatcherInstalled = false;

    private installWsDispatcher(): void {
        if (this.wsDispatcherInstalled) return;
        this.breeze.onTicks = (data: any) => {
            if (data && typeof data === 'object' && 'orderStatus' in data) {
                for (const l of this.orderNotifyListeners) l(data);
            } else {
                for (const l of this.quoteListeners) l(data);
            }
        };
        this.wsDispatcherInstalled = true;
    }

    onQuote(callback: (tick: any) => void): void {
        this.installWsDispatcher();
        this.quoteListeners.add(callback);
    }

    onOrderNotification(callback: (notification: any) => void): void {
        this.installWsDispatcher();
        this.orderNotifyListeners.add(callback);
    }

    // wsConnect/wsDisconnect are synchronous, fire-and-forget per the SDK
    // (socket.io connect/disconnect - no REST round-trip, so callSdk's
    // envelope handling doesn't apply here).
    // The SDK owns ONE socket shared by price ticks and order notifications, so connect/disconnect
    // is ref-counted by owner: one consumer disconnecting must not kill the other's feed.
    private wsOwners = new Set<string>();
    private wsSocketOpen = false;

    wsConnect(owner = 'default'): void {
        this.installWsDispatcher();
        this.wsOwners.add(owner);
        if (!this.wsSocketOpen) {
            this.breeze.wsConnect();
            this.wsSocketOpen = true;
        }
        this.attachSocketHooks();
    }

    wsDisconnect(owner = 'default'): void {
        this.wsOwners.delete(owner);
        if (this.wsOwners.size > 0) return; // someone else still needs the socket
        if (this.wsSocketOpen) {
            this.breeze.wsDisconnect();
            // The SDK's wsConnect() only creates a socket when `socket` is null and never clears it, so without this a later
            // wsConnect() (a re-login / manual reconnect) is a silent no-op that leaves the old, manually-disconnected socket
            // (with its stale auth) in place. Dropping it makes the next wsConnect() build a fresh socket from the current session.
            this.breeze.socket = null;
            this.wsSocketOpen = false;
        }
    }

    // Raw socket.io lifecycle hooks - `this.breeze.socket` is a plain public
    // property set inside the SDK's own wsConnect() (self.socket = io.connect(...)),
    // so it's only safely accessible once wsConnect() has run at least once.
    // Needed because socket.io's own auto-reconnect does NOT replay our
    // watch()/join subscriptions (confirmed: no such replay exists in the SDK
    // source) - without an explicit resubscribe-on-connect hook, a transient
    // network blip would silently and permanently stop ticks for every open
    // Breeze leg. Also used to catch the very first 'connect' (BreezeDataStream
    // subscribes only after this fires).
    // Callbacks are stored and attached whenever a socket exists (now, or once wsConnect() creates
    // it), so registering before the socket exists no longer silently drops the hook.
    private socketHooks: { event: string; cb: (...a: any[]) => void; attachedTo: Set<any> }[] = [];

    private addSocketHook(event: string, cb: (...a: any[]) => void): void {
        if (this.socketHooks.some((h) => h.event === event && h.cb === cb)) return;
        this.socketHooks.push({ event, cb, attachedTo: new Set() });
        this.attachSocketHooks();
    }

    private attachSocketHooks(): void {
        const sock = this.breeze.socket;
        if (!sock) return;
        for (const h of this.socketHooks) {
            if (h.attachedTo.has(sock)) continue;
            sock.on(h.event, h.cb);
            h.attachedTo.add(sock);
        }
    }

    // The SDK's watch() adds `socket.on('stock', onMessage)` on EVERY subscribeFeeds call and never removes it, so each repeat
    // subscribe (heartbeat, watchdog, reconnect) made every tick run the handler once more. Keep exactly one.
    private dedupeStockListeners(): void {
        const sock = this.breeze.socket;
        const fn = this.breeze.onMessage;
        if (!sock || typeof sock.listeners !== 'function' || typeof fn !== 'function') return;
        const extra = sock.listeners('stock').filter((l: unknown) => l === fn).length - 1;
        for (let i = 0; i < extra; i++) sock.off('stock', fn);
    }

    // socket.io does not auto-reconnect after a server-initiated disconnect or an auth rejection (socket.active is false then).
    // Returns true when a manual reconnect was started.
    reviveSocketIfIdle(): boolean {
        const sock = this.breeze.socket;
        if (!sock || sock.connected || sock.active) return false;
        sock.connect();
        return true;
    }

    onSocketConnect(callback: () => void): void {
        this.addSocketHook('connect', callback);
    }

    onSocketDisconnect(callback: (reason: any) => void): void {
        this.addSocketHook('disconnect', callback);
    }

    onSocketError(callback: (err: any) => void): void {
        this.addSocketHook('connect_error', callback);
    }

    // stockToken form ("4.1!<token>") or the structured
    // {exchangeCode, stockCode, productType, expiryDate, strikePrice, right,
    // getExchangeQuotes, getMarketDepth} form both work per the SDK's README -
    // structured form used throughout this codebase (BreezeStream.ts) since
    // it doesn't require a separate token lookup.
    async subscribeFeeds(params: {
        stockToken?: string;
        stockCode?: string;
        exchangeCode?: string;
        productType?: string;
        expiryDate?: string;
        strikePrice?: string;
        right?: string;
        getExchangeQuotes?: boolean;
        getMarketDepth?: boolean;
        getOrderNotification?: boolean;
    }): Promise<any> {
        await this.requireSession();
        try {
            return await this.callSdk('subscribeFeeds', () => this.breeze.subscribeFeeds(params));
        } finally {
            this.dedupeStockListeners();
        }
    }

    async unsubscribeFeeds(params: {
        stockToken?: string;
        stockCode?: string;
        exchangeCode?: string;
        productType?: string;
        expiryDate?: string;
        strikePrice?: string;
        right?: string;
        getExchangeQuotes?: boolean;
        getMarketDepth?: boolean;
        getOrderNotification?: boolean;
    }): Promise<any> {
        await this.requireSession();
        return this.callSdk('unsubscribeFeeds', () => this.breeze.unsubscribeFeeds(params));
    }

    private saveSession(): void {
        try {
            if (this.apiSession) {
                fs.writeFileSync(this.sessionFile, JSON.stringify({ apiSession: this.apiSession }), { mode: 0o600 });
                Log.log('[Breeze] Session saved');
            }
        } catch (e) {
            Log.log('[Breeze] Failed to save session:', e);
        }
    }

    getLoginURL(): string {
        const url = `https://api.icicidirect.com/apiuser/login?api_key=${encodeURIComponent(this.appKey)}`;
        Log.log('[Breeze] Generated login URL:', url);
        return url;
    }

    // apiSession is the `API_Session` value ICICI's redirect to /breeze/callback
    // hands back as a `?apisession=` query param (confirmed live 2026-09-17).
    //
    // Deliberately does NOT call the SDK's own generateSession() - that method
    // chains apiUtil() (the actual customerdetails auth call, which works) with
    // getStockScriptList() (downloads a NSE/BSE/NFO stock-code lookup CSV from
    // traderweb.icicidirect.com, used only by the SDK's getNames()-style
    // symbol-translation helpers). Confirmed live that traderweb.icicidirect.com
    // resets the connection instantly on every request (bare `curl`/axios
    // reproduce it outside the SDK too, consistently, TLS handshake completes
    // fine then RST right after the HTTP request - looks like a WAF/anti-bot
    // block on that consumer-web subdomain, not a transient blip) while
    // api.icicidirect.com (everything placeOrder/squareOff/etc.
    // actually need, since they all take stockCode as a plain string) works
    // fine. So this replicates just the apiUtil() half directly instead of
    // letting the CSV download's failure abort session generation entirely -
    // safe since nothing here uses the SDK's stock-code lookup tables.
    async generateSession(apiSession: string, restoredFromFile = false): Promise<void> {
        Log.log('[Breeze] Generating session...');
        const prevSessionKey = this.breeze.sessionKey;
        const prevSecretKey = this.breeze.secretKey;
        this.breeze.sessionKey = apiSession;
        this.breeze.secretKey = this.appSecret;
        try {
            await this.callSdk('generateSession', () => this.breeze.apiUtil());
        } catch (e) {
            // Don't leave the SDK holding a rejected session's keys (would poison later calls).
            this.breeze.sessionKey = prevSessionKey;
            this.breeze.secretKey = prevSecretKey;
            throw e;
        }
        this.apiSession = apiSession;
        this.sessionVersion++;
        this.saveSession();
        if (!restoredFromFile) markLoggedIn('breeze'); // a login, not the restore of the file's (possibly old) session at startup
        Log.log('[Breeze] Session generated and saved');
    }

    // Bumped on every successful login: the SDK captures the session key when it creates the ORDER socket, so that socket is stale after a re-login.
    sessionVersion = 0;
    // Drops the SDK's order-notification socket so the next subscribeFeeds({ getOrderNotification: true }) builds one with the current session.
    resetOrderSocket(): void {
        const sock = this.breeze.socketOrder;
        if (!sock) return;
        try { sock.disconnect(); } catch { /* already gone */ }
        this.breeze.socketOrder = null;
    }

    private sessionValidity = new SessionValidityCache();

    // The check is a read, so one failed answer is asked again after a moment before the session counts as inactive (live 2026-11-06 13:50: a buy
    // was refused during a data-socket reconnect although the session was fine).
    private sessionRecheckMs = 1_500;
    async hasValidSession(): Promise<boolean> {
        for (let attempt = 1; ; attempt++) {
            try {
                await this.ensureSessionRestored();
                if (!this.apiSession) return false;
                if (this.sessionValidity.isValid(this.apiSession)) return true;
                await this.getCustomerDetails();
                this.sessionValidity.markValid(this.apiSession);
                return true;
            } catch (e: any) {
                this.sessionValidity.invalidate();
                if (attempt >= 2) {
                    Log.log(`[Breeze] session check failed twice: ${e?.message ?? e}`);
                    return false;
                }
                await new Promise((r) => setTimeout(r, this.sessionRecheckMs));
            }
        }
    }

    async getCustomerDetails(): Promise<any> {
        await this.requireSession();
        return this.callSdk('getCustomerDetails', () => this.breeze.getCustomerDetails(this.apiSession));
    }

    async getFunds(): Promise<any> {
        await this.requireSession();
        return this.callSdk('getFunds', () => this.breeze.getFunds());
    }

    async getOptionChainQuotes(params: {
        stockCode: string;
        exchangeCode: string;
        productType: string;
        expiryDate?: string;
        right?: string;
        strikePrice?: string;
    }): Promise<any> {
        await this.requireSession();
        return this.callSdk('getOptionChainQuotes', () => this.breeze.getOptionChainQuotes(params));
    }

    // Response shape confirmed live: every REST call resolves to the raw
    // {Success, Status, Error} envelope - callSdk already throws on a
    // non-200/Error envelope, so a resolved value here always has a real
    // Success.order_id.
    async placeOrder(params: {
        stockCode: string;
        exchangeCode: string;
        product: string;
        action: 'buy' | 'sell';
        orderType: 'market' | 'limit';
        quantity: string;
        price?: string;
        validity?: string;
        stoploss?: string;
        disclosedQuantity?: string;
        expiryDate?: string;
        right?: string;
        strikePrice?: string;
        userRemark?: string;
    }): Promise<{ orderId: string }> {
        await this.requireSession();
        Log.log(`[Breeze] Placing ${params.action} ${params.orderType} order: ${params.stockCode} qty=${params.quantity}`);
        const response = await runOrderWrite('breeze', `placeOrder ${params.action} ${params.stockCode}`, () => this.callSdk('placeOrder', () => this.breeze.placeOrder(params)));
        const orderId = response?.Success?.order_id;
        if (!orderId) {
            throw new Error(`Breeze placeOrder returned no order_id: ${JSON.stringify(response)}`);
        }
        Log.log(`[Breeze] Order placed: ${orderId}`);
        brokerOrderAccepted('breeze');
        this.placedOrderIds.add(String(orderId));
        return { orderId };
    }

    async squareOff(params: {
        exchangeCode: string;
        product: string;
        stockCode: string;
        action: 'buy' | 'sell';
        orderType: 'market' | 'limit';
        quantity: string;
        price?: string;
        validity?: string;
        stoploss?: string;
        expiryDate?: string;
        right?: string;
        strikePrice?: string;
        disclosedQuantity?: string;
    }): Promise<{ orderId: string }> {
        await this.requireSession();
        Log.log(`[Breeze] Squaring off: ${params.stockCode} qty=${params.quantity}`);
        const response = await runOrderWrite('breeze', `squareOff ${params.stockCode}`, () => this.callSdk('squareOff', () => this.breeze.squareOff(params)));
        const orderId = response?.Success?.order_id;
        if (!orderId) {
            throw new Error(`Breeze squareOff returned no order_id: ${JSON.stringify(response)}`);
        }
        brokerOrderAccepted('breeze');
        this.placedOrderIds.add(String(orderId));
        return { orderId };
    }

    // Changes the limit price of a resting day order (lock profits). Sent here, not through breezeconnect: its modifyOrder reads an undefined
    // variable (`order_id`), so every call fails. `quantity` is the order's total quantity.
    async modifyOrder(exchangeCode: string, orderId: string, quantity: number, price: number): Promise<void> {
        await this.requireSession();
        Log.log(`[Breeze] Modifying order ${orderId} to price ${price}`);
        await runOrderWrite('breeze', `modifyOrder ${orderId}`, () => this.callSdk('modifyOrder', async () => {
            const body = { order_id: orderId, exchange_code: exchangeCode, order_type: 'limit', quantity: String(quantity), price: String(price), validity: 'day' };
            const headers = this.breeze.generateHeaders(body);
            const res = await axios.create().put(`${BREEZE_API_URL}order`, body, { headers, validateStatus: () => true });
            if (res.status < 200 || res.status >= 300) {
                const detail = typeof res.data === 'string' ? res.data.slice(0, 200) : JSON.stringify(res.data);
                throw new Error(`HTTP ${res.status}: ${detail}`);
            }
            if (!res.data || typeof res.data !== 'object') {
                throw new Error(`unexpected modify response: ${String(res.data).slice(0, 200)}`);
            }
            return res.data;
        }));
    }

    async cancelOrder(exchangeCode: string, orderId: string): Promise<void> {
        await this.requireSession();
        Log.log(`[Breeze] Cancelling order ${orderId}`);
        // breezeconnect's cancelOrder calls axios.delete(url, body, {headers}) - axios takes (url, config), so
        // the auth headers are never sent and every cancel fails with "appkey is empty". Send it ourselves.
        await runOrderWrite('breeze', `cancelOrder ${orderId}`, () => this.callSdk('cancelOrder', async () => {
            const body = { exchange_code: exchangeCode, order_id: orderId };
            const headers = this.breeze.generateHeaders(body);
            const res = await axios.create().delete(`${BREEZE_API_URL}order`, { data: body, headers, validateStatus: () => true });
            // An HTTP failure must not be mistaken for a successful cancel (callSdk only inspects the
            // envelope, and a non-JSON / empty error body has neither Error nor Status).
            if (res.status < 200 || res.status >= 300) {
                const detail = typeof res.data === 'string' ? res.data.slice(0, 200) : JSON.stringify(res.data);
                throw new Error(`HTTP ${res.status}: ${detail}`);
            }
            if (!res.data || typeof res.data !== 'object') {
                throw new Error(`unexpected cancel response: ${String(res.data).slice(0, 200)}`);
            }
            return res.data;
        }));
    }

    async getOrderDetail(exchangeCode: string, orderId: string): Promise<any> {
        await this.requireSession();
        return this.callSdk('getOrderDetail', () => this.breeze.getOrderDetail({ exchangeCode, orderId }));
    }

    async getOrderList(params: { exchangeCode: string; fromDate: string; toDate: string }): Promise<any> {
        await this.requireSession();
        return this.callSdk('getOrderList', () => this.breeze.getOrderList(params));
    }

    async getPortfolioPositions(): Promise<any> {
        await this.requireSession();
        try {
            return await this.callSdk('getPortfolioPositions', () => this.breeze.getPortfolioPositions());
        } catch (e: any) {
            // Breeze answers a flat account with an Error ("No Positions available.") instead of an
            // empty list; that is a successful read of zero positions, not a failed one.
            if (/No Positions available/i.test(String(e?.message ?? e))) return { Status: 200, Success: [] };
            throw e;
        }
    }

    async getTradeList(params: {
        fromDate: string;
        toDate: string;
        exchangeCode: string;
        productType?: string;
        action?: string;
        stockCode?: string;
    }): Promise<any> {
        await this.requireSession();
        return this.callSdk('getTradeList', () => this.breeze.getTradeList(params));
    }

    // The trade book of BOTH derivative exchanges (NFO for NIFTY, BFO for SENSEX), merged into one `{ Success: [...] }`. Breeze answers
    // an empty book with Error 'No Data Found', which is a readable empty list here, not a failure. An NFO failure of any other kind
    // throws; a BFO failure is logged and read as empty (NFO is the established read).
    async getTradeListAllExchanges(params: { fromDate: string; toDate: string; productType?: string; action?: string; stockCode?: string }): Promise<{ Success: any[] }> {
        const read = async (exchangeCode: 'NFO' | 'BFO'): Promise<any[]> => {
            try {
                const r = await this.getTradeList({ ...params, exchangeCode });
                return Array.isArray(r?.Success) ? r.Success : [];
            } catch (e: any) {
                if (/No Data Found/i.test(String(e?.message ?? e))) return [];
                throw e;
            }
        };
        const nfo = await read('NFO');
        let bfo: any[] = [];
        try { bfo = await read('BFO'); } catch (e: any) { Log.log('[Breeze] BFO trade book read failed (treated as empty):', e?.message ?? e); }
        return { Success: [...nfo, ...bfo] };
    }

    // Polls getOrderDetail until the fill price is known - mirrors
    // Kite.getFillPrice's poll loop. Field names confirmed live 2026-09-17
    // against a real order (see the raw response captured below): `status`
    // starts as "Ordered", `average_price` stays "0" until filled; a rejected/
    // cancelled order's real status text wasn't observed live (no such order
    // occurred this session) so that check stays a defensive regex rather
    // than a confirmed exact string.
    //
    // Raw confirmed response while pending:
    // {"order_id":"...","status":"Ordered","average_price":"0","action":"Sell",
    //  "quantity":"65","price":"143.5","expiry_date":"22-Sep-2026","right":"Call",
    //  "strike_price":23300,"pending_quantity":"65","cancelled_quantity":"0", ...}
    //
    // Requires pending_quantity === 0 in addition to average_price > 0 -
    // average_price alone also goes nonzero for a genuine PARTIAL fill
    // (pending_quantity still > 0, the rest still resting), which the old
    // `price > 0` check alone would have returned as if it were the whole
    // order's fill price - every caller of getFillPrice assumes the quantity
    // it asked for is what filled, so resolving early on a partial silently
    // misrecords bookkeeping quantity (overstates a buy, or understates a
    // sell's true remainder) - see docs/status/gaps.md's "Partial-fill accounting" entry.
    // A caller that specifically needs to recognize + record a genuine
    // partial fill (e.g. cancelOrderOnBreeze's post-cancel recheck) uses
    // breezeExecutor.ts's getBreezeOrderFillInfo instead, not this function.
    // cancelOnTimeout defaults to true (every direct caller wants an
    // unfilled/stuck order cleaned up automatically) - pass false when the
    // caller already owns cancellation itself right after this throws (e.g.
    // squareOffOnBreeze's retry loop, which immediately calls
    // cancelOrderOnBreeze on any getFillPrice failure) to avoid a redundant
    // double-cancel-and-recheck round trip and the confusing log sequence
    // that produces.
    // `buy`: a buy's wait (fillWait.BUY_FILL_WAIT): polled until `until` (maxAttempts is ignored), the interval growing after a minute;
    // `pause` waits between two polls and returns the price when the order-notify push reports the fill meanwhile.
    async getFillPrice(exchangeCode: string, orderId: string, maxAttempts = 12, intervalMs = 5000, cancelOnTimeout = true, buy?: FillWaitBuy): Promise<number> {
        const readRecord = async () => {
            const result = await this.getOrderDetail(exchangeCode, orderId);
            return Array.isArray(result?.Success) ? result.Success[0] : result?.Success;
        };
        // 'full' = whole quantity filled, 'partial' = some filled then the rest cancelled/rejected.
        const classify = (record: any, cancelIssued = false): { kind: 'full'; price: number } | { kind: 'partial'; price: number; filled: number } | { kind: 'dead' } | { kind: 'open' } => {
            const price = Number(record?.average_price);
            const pending = Number(record?.pending_quantity ?? 0);
            const cancelled = Number(record?.cancelled_quantity ?? 0);
            const qty = Number(record?.quantity ?? 0);
            // Filled so far: explicit field if the API gives one, else quantity minus what is pending/cancelled.
            const explicitFilled = Number(record?.filled_quantity ?? record?.executed_quantity);
            const cancelledStatus = /reject|cancel|expire/i.test(String(record?.status ?? ''));
            // A cancelled/part-cancelled record may still show pending_quantity at the full order quantity (live 2026-11-25 and 2026-12-02), so
            // quantity - pending - cancelled read a 130-lot partial fill as 0: with a cancel status the filled part is quantity - cancelled.
            const filledNow = Number.isFinite(explicitFilled) && explicitFilled > 0 ? explicitFilled
                : cancelledStatus && cancelled > 0 && price > 0 ? Math.max(0, qty - cancelled) : Math.max(0, qty - pending - cancelled);
            // Our cancel succeeded but the order record may not have caught up: pending > 0 with a price
            // means a partial fill whose remainder is being cancelled.
            if (cancelIssued && price > 0 && pending > 0) return { kind: 'partial', price, filled: filledNow };
            if (price > 0 && pending === 0 && !(cancelled > 0)) return { kind: 'full', price };
            if (price > 0 && pending === 0 && cancelled > 0) {
                return { kind: 'partial', price, filled: filledNow };
            }
            if (record?.status && /reject|cancel|expire/i.test(String(record.status))) {
                return price > 0 ? { kind: 'partial', price, filled: filledNow } : { kind: 'dead' };
            }
            return { kind: 'open' };
        };
        const partialError = (c: { price: number; filled: number }) =>
            new BreezeTerminalOrderError(`Breeze order ${orderId} only partially filled (filled=${c.filled} @ ${c.price}) before the remainder was cancelled`, { filled: c.filled, price: c.price });

        // A cancelled / rejected ('dead') record with no sign of a fill: the order is over with nothing bought.
        const unfilled = (record: any): boolean => {
            const cancelled = Number(record?.cancelled_quantity ?? 0);
            return !(Number(record?.filled_quantity ?? record?.executed_quantity) > 0) && !(cancelled > 0 && cancelled < Number(record?.quantity ?? 0));
        };
        let confirmedUnfilled = false;

        let lastError: unknown = null;
        const started = Date.now();
        for (let attempt = 0; buy ? attempt === 0 || Date.now() < buy.until : attempt < maxAttempts; attempt++) {
            try {
                const record = await readRecord();
                const c = classify(record);
                if (c.kind === 'full') return c.price;
                if (c.kind === 'partial') throw partialError(c);
                if (c.kind === 'dead') throw Object.assign(new BreezeTerminalOrderError(`Breeze order ${orderId} ${record.status}`), { orderTerminal: true, nothingFilled: unfilled(record) });
            } catch (e: any) {
                // Terminal verdicts propagate; a transient poll error just burns one attempt - it
                // must NOT skip the timeout cancel below and leave the order resting at the broker.
                if (e instanceof BreezeTerminalOrderError) throw e;
                lastError = e;
                Log.log(`[Breeze] getFillPrice poll error for ${orderId} (attempt ${attempt + 1}${buy ? '' : `/${maxAttempts}`}):`, e);
            }
            if (!buy) { await sleep(intervalMs); continue; }
            const pushed = await buy.pause(Math.min(buyPollMs(Date.now() - started, intervalMs), Math.max(0, buy.until - Date.now())));
            if (pushed !== undefined) return pushed;
        }
        // Give up waiting - but an order left resting at the broker after we
        // stop watching it is an orphan, same risk Kite.getFillPrice's own
        // timeout branch guards against.
        let cancelWasFailed = false;
        if (cancelOnTimeout) {
            // Re-check in BOTH cases (see cancelThenRecheck): a failed cancel may mean it just fully filled; a successful
            // cancel may have left a partial fill behind (cancelled_quantity > 0) that must not be reported as either a full
            // fill or as nothing.
            const settled = await cancelThenRecheck({
                label: `Breeze order ${orderId}`,
                cancel: () => this.cancelOrder(exchangeCode, orderId),
                recheck: async (cancelFailed) => {
                    const record = await readRecord();
                    const c = classify(record, !cancelFailed);
                    if (c.kind === 'full') return { outcome: 'full', avgPrice: c.price };
                    if (c.kind === 'partial') throw partialError(c);
                    confirmedUnfilled = !cancelFailed && c.kind === 'dead' && unfilled(record);
                    return { outcome: 'none' };
                },
            });
            if (settled.result?.outcome === 'full') {
                Log.log(`[Breeze] Order ${orderId} actually filled fully at ${settled.result.avgPrice} during the timeout-cancel race - using it instead of discarding it`);
                return settled.result.avgPrice;
            }
            if (settled.recheckError) {
                if (settled.recheckError instanceof BreezeTerminalOrderError) throw Object.assign(settled.recheckError, { orderMayBeLive: settled.cancelFailed });
                Log.log(`[Breeze] Post-timeout re-check of ${orderId} failed:`, settled.recheckError);
                throw fillStateUnknownError(`Breeze order ${orderId} fill-price timeout: the status re-check failed: ${(settled.recheckError as any)?.message ?? settled.recheckError}`, settled.cancelFailed);
            }
            if (settled.cancelFailed) {
                cancelWasFailed = true;
                lastError = lastError ?? settled.cancelError ?? new Error('cancel failed');
                Log.log(`[Breeze] ALERT: order ${orderId} did not fill within the timeout and the cancel failed - it may still be resting live at the broker`);
            }
        }
        // orderTerminal (a buy): the cancel went through and the re-check shows nothing filled - the order is over (PendingOrderTracker.awaitBuy).
        throw Object.assign(new Error(`Breeze order ${orderId} did not fill within timeout${lastError ? ` (last error: ${(lastError as any)?.message ?? lastError})` : ''}`), { orderMayBeLive: cancelWasFailed, ...(buy && cancelOnTimeout && !cancelWasFailed ? { orderTerminal: true, nothingFilled: confirmedUnfilled } : {}) });
    }
}

export default Breeze;
