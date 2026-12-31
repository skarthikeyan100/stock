import { errorText } from '../util/brokerRetry';
import { brokerOrderAccepted } from '../util/brokerRetry';
import { markNotPlaced, isNotPlaced, PRICE_BAND_REJECTION } from '../util/notPlaced';
import { cancelThenRecheck, fillStateUnknownError } from '../util/fillWait';
import { KiteConnect } from 'kiteconnect';
import Log from '../util/Log';
import fs from 'fs';
import path from 'path';
import { sleep } from '../util/sleep';
import { runOrderWrite } from '../util/brokerOrderQueue';
import { SessionValidityCache } from '../util/SessionValidityCache';
import { isLoggedInToday, markLoggedIn } from '../util/loginState';
import { NFO_TICK_SIZE, roundToTick } from '../util/tick';
import { classifyRefusal, ownerSellCap } from '../processes/order/neverShortClass';

// NFO/BFO options tick size - Kite rejects GTT trigger/order prices that
// aren't an exact multiple of this (confirmed live: "Stoploss trigger price
// should be a multiple of tick size 0.05" - a plain 2-decimal round isn't
// enough, e.g. a multi-fill average entry price like 133.61363636363637
// rounds to 122.61 after subtracting stopLossPoints, which is NOT a multiple
// of 0.05). Exported so callers (e.g. kiteExecutor.ts) can pre-round
// values that end up in bookkeeping/exitMonitor comparisons too, so they stay
// consistent with whatever the broker actually enforces.
export { NFO_TICK_SIZE, roundToTick }; // moved to util/tick.ts; re-exported for existing importers

// GTT stop leg limit sits this fraction below the trigger so the sell still fills on a gap-down
// (a LIMIT at exactly the trigger can sit unfilled while price falls through it).
export const GTT_STOP_LIMIT_BUFFER = 0.03;

export function stopLimitPrice(stopTrigger: number): number {
    return Math.max(NFO_TICK_SIZE, roundToTick(stopTrigger * (1 - GTT_STOP_LIMIT_BUFFER)));
}


// Classifies a failed Kite placeOrder (queuedPlaceOrder applies it):
//  - NOT placed (markNotPlaced, safe to retry): Kite answered with a client-side error type (InputException, TokenException, PermissionException,
//    MarginException, OrderException = the OMS refused the order; an `error_type` body is Kite's own reply, see kiteconnect/lib/connect.js), or a
//    local TypeError/RangeError that carries no request/response (thrown before any HTTP call). A missing access token is not local: the SDK
//    sends the request and Kite answers TokenException.
//  - MAY BE LIVE (orderMayBeLive, blocks a blind retry): NetworkException (no response, or an HTTP error without a Kite body), timeouts and socket
//    errors (ETIMEDOUT, ECONNRESET, ECONNABORTED, ESOCKETTIMEDOUT, EAI_AGAIN, a "timeout" message), and everything else unclassifiable:
//    GeneralException and DataException (the SDK also uses them for unknown replies), untyped errors and non-Error rejections.
//  - Rate limit (HTTP 429) = NOT placed: the request was rejected before reaching the OMS, so a retry is safe. Verified in kiteconnect/lib/connect.js
//    (response interceptor): the SDK has no rate-limit exception class and the rejected object carries no HTTP status. If Kite's reply body has
//    `error_type` that body is the error; otherwise the error is {error_type:'NetworkException', message:<HTTP statusText>}, so a 429 arrives as a
//    NetworkException with message 'Too Many Requests'. GeneralException ('Unknown error') and DataException ('Unknown content type') are the SDK's own
//    fallbacks, not reply-derived. So it is recognised by error_type NetworkException with the message /too many requests/i only (or a numeric 429 in status/statusCode/response.status if
//    present) and checked BEFORE the network class. It matches nothing else, so 'timed out' style messages stay may-be-live.
const KITE_REFUSAL_TYPES = /^(InputException|TokenException|PermissionException|MarginException|OrderException)$/;
const RATE_LIMIT_MESSAGE = /too many requests/i;
const NETWORK_ERROR_CODES = /^(ETIMEDOUT|ECONNRESET|ECONNABORTED|ESOCKETTIMEDOUT|EAI_AGAIN)$/;
export function classifyKitePlacementError(e: any): any {
    if (isNotPlaced(e)) return e;
    const type = String(e?.error_type ?? '');
    if (KITE_REFUSAL_TYPES.test(type)) return markNotPlaced(e);
    const httpStatus = Number(e?.status ?? e?.statusCode ?? e?.response?.status);
    if (httpStatus === 429 || (type === 'NetworkException' && RATE_LIMIT_MESSAGE.test(String(e?.message ?? '')))) return markNotPlaced(e);
    const networkClass = type === 'NetworkException' || NETWORK_ERROR_CODES.test(String(e?.code ?? '')) || /timeout|timed out/i.test(String(e?.message ?? ''));
    if (!networkClass && !type && (e instanceof TypeError || e instanceof RangeError) && !(e as any).request && !(e as any).response) return markNotPlaced(e);
    if (e && typeof e === 'object') { e.orderMayBeLive = true; return e; }
    return Object.assign(new Error(String(e)), { orderMayBeLive: true });
}

class Kite {
    private static instance: Kite;

    // Kite Configuration - Update these with your actual credentials
    private apiKey = '8ugdwlq4fz81o218';
    private apiSecret = '914b3mcaxlx94jfmleikmexysueqohmn';
    private kc: KiteConnect;
    private accessToken: string | null = null;
    // Every Kite order this process has placed. The order id is the only reliable owner key: reconcileManualSells must
    // not book a system-placed sell to whichever tracked trade happens to hold the same contract (real 2026-10-27
    // 11:02: BulkPcr's 1690 sell was booked against ContinuousStrategy's 130-qty leg on the same tsym).
    private placedOrderIds = new Set<string>();
    isOwnOrder(orderId: string): boolean { return this.placedOrderIds.has(orderId); }
    private sessionFile = path.join(__dirname, '../../.kite_session.json');
    // Pre-rename session file name; read as a fallback only so an existing login survives the rename.
    private legacySessionFile = path.join(__dirname, '../../.zerodha_session.json');

    // Set once the broker rejects a buy with an "ageing debit balance" error
    // (InputException - collateral margin for option buying is blocked until
    // the debit is cleared). Every subsequent buy would fail the same way, so
    // rather than keep hitting the broker and burning 90s per attempt (see
    // orderProcess.ts's OrderClient timeout), fail fast in-process instead.
    // Deliberately never auto-clears - the debit balance is an account-level
    // condition this app has no way to observe changing; recovering requires
    // a process restart once the balance is actually cleared. Sells/square-offs
    // are unaffected - they go through getKiteConnect().placeOrder() directly,
    // not buyOption()/placeLimitBuyOption().
    private buyHaltReason: string | null = null;



    // Every Kite order placement goes through the per-broker order queue (one at a time, one second apart; see util/brokerOrderQueue.ts).
    private queuedPlaceOrder(params: Parameters<KiteConnect['placeOrder']>[1]) {
        return runOrderWrite('kite', `placeOrder ${params.transaction_type} ${params.tradingsymbol}`, () => this.kc.placeOrder('regular', params))
            .then((r) => { brokerOrderAccepted('kite'); return r; }, (e) => { throw classifyKitePlacementError(e); });
    }

    private assertBuysNotHalted(): void {
        if (this.buyHaltReason) {
            throw new Error(`Kite buying halted - ${this.buyHaltReason}`);
        }
    }

    private haltBuysOnDebitBalance(e: any): void {
        const message = e?.message ?? String(e);
        if (/ageing debit balance/i.test(message)) {
            this.buyHaltReason = message;
            Log.log(`[Kite] FATAL: ${message} - halting ALL further buy orders until the order process is restarted (sell/square-off is unaffected)`);
        }
    }

    private constructor() {
        this.kc = new KiteConnect({ api_key: this.apiKey });
        this.loadSession();
    }

    static getInstance(): Kite {
        if (!Kite.instance) {
            Kite.instance = new Kite();
        }
        return Kite.instance;
    }

    // Public re-read hook: `order` calls this after `frontend` completes a fresh
    // OAuth login in a different process, so this already-running singleton picks
    // up the new token without a restart (see reloadSession in orderProcess.ts).
    reloadSession(): void {
        this.loadSession();
    }

    private loadSession(): void {
        try {
            const file = fs.existsSync(this.sessionFile) ? this.sessionFile : fs.existsSync(this.legacySessionFile) ? this.legacySessionFile : null;
            if (file) {
                const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
                if (data.access_token && !isLoggedInToday('kite', file)) {
                    // First start of a day: yesterday's token is dead, so it is not used or checked (no broker call) until the next login.
                    Log.log('Kite session is from an earlier day - not used until the next login');
                    this.accessToken = null;
                    try { this.kc.setAccessToken(''); } catch { /* ignore */ }
                } else if (data.access_token) {
                    this.accessToken = data.access_token;
                    this.kc.setAccessToken(this.accessToken);
                    Log.log('Kite session loaded from file');
                } else {
                    this.accessToken = null; // file parsed but holds no token: drop the stale in-memory one
                try { this.kc.setAccessToken(''); } catch { /* ignore */ }
                }
            } else if (this.accessToken) {
                Log.log('Kite session file is gone - clearing the in-memory token');
                this.accessToken = null;
                try { this.kc.setAccessToken(''); } catch { /* ignore */ }
            }
        } catch (e) {
            Log.log('Failed to load Kite session:', e);
        }
    }

    private saveSession(): void {
        try {
            if (this.accessToken) {
                fs.writeFileSync(this.sessionFile, JSON.stringify({ access_token: this.accessToken }), { mode: 0o600 });
                markLoggedIn('kite');
                Log.log('Kite session saved');
            }
        } catch (e) {
            Log.log('Failed to save Kite session:', e);
        }
    }

    getLoginURL(): string {
        const url = this.kc.getLoginURL();
        Log.log('Generated Kite login URL:', url);
        return url;
    }

    async exchangeRequestTokenForSession(requestToken: string): Promise<{ access_token: string; profile: any }> {
        try {
            Log.log('=== Kite Token Exchange Starting ===');
            Log.log('Request token:', requestToken.substring(0, 20) + '...');

            const session = await this.kc.generateSession(requestToken, this.apiSecret);

            Log.log('Kite session generated for user', session.user_id ?? '(unknown)');

            this.accessToken = session.access_token;
            this.kc.setAccessToken(this.accessToken);
            this.saveSession();

            Log.log('✓ Access token obtained and saved');
            Log.log('=== Kite Token Exchange Successful! ===');

            return {
                access_token: this.accessToken,
                profile: session
            };
        } catch (e: any) {
            Log.log('❌ Kite Token Exchange Failed!');
            Log.log('Error message:', e.message);
            Log.log('Error:', e);

            const errorMsg = e.message || 'Token exchange failed';
            throw new Error(`Kite token exchange failed: ${errorMsg}`);
        }
    }

    private sessionValidity = new SessionValidityCache();
    // Why the last session check said no (undefined after a good one), for the callers' ALERT lines.
    lastSessionError: string | undefined;
    private sessionErrorLoggedAt = 0;

    async hasValidSession(): Promise<boolean> {
        try {
            if (!this.accessToken) { this.lastSessionError = 'no access token (not logged in)'; return false; }
            if (this.sessionValidity.isValid(this.accessToken)) return true;
            await this.kc.getProfile();
            this.sessionValidity.markValid(this.accessToken);
            this.lastSessionError = undefined;
            return true;
        } catch (e) {
            this.sessionValidity.invalidate();
            const cause = errorText(e);
            // One line per new cause, and at most once a minute: callers ask on every poll.
            if (cause !== this.lastSessionError || Date.now() - this.sessionErrorLoggedAt >= 60_000) {
                this.sessionErrorLoggedAt = Date.now();
                Log.log(`[Kite] session check failed: ${cause}`);
            }
            this.lastSessionError = cause;
            return false;
        }
    }


    getKiteConnect(): KiteConnect {
        return this.kc;
    }





    async getTrades(): Promise<any[]> {
        try {
            if (!this.accessToken) {
                throw new Error('No active session. Please login first.');
            }
            Log.log('Fetching Kite trades...');
            const trades = await (this.kc as any).getTrades();
            Log.log('Trades fetched:', trades.length);
            return trades;
        } catch (e: any) {
            Log.log('Error fetching trades:', e.message);
            throw new Error(`Failed to fetch trades: ${e.message}`);
        }
    }

    async getGTTs(): Promise<any[]> {
        try {
            if (!this.accessToken) {
                throw new Error('No active session. Please login first.');
            }
            return await this.kc.getGTTs();
        } catch (e: any) {
            Log.log('Error fetching GTTs:', e.message);
            throw new Error(`Failed to fetch GTTs: ${e.message}`);
        }
    }

    async getPositions(): Promise<any> {
        try {
            if (!this.accessToken) {
                throw new Error('No active session. Please login first.');
            }
            Log.log('Fetching Kite positions...');
            const positions = await (this.kc as any).getPositions();
            Log.log('Positions fetched');
            return positions;
        } catch (e: any) {
            Log.log('Error fetching positions:', e.message);
            throw new Error(`Failed to fetch positions: ${e.message}`);
        }
    }

    // Standalone LIMIT buy - no market_protection (that's a MARKET/SL-M-only param; a plain
    // `price` is what Kite expects for LIMIT). Originally added for ContinuousStrategy's
    // target-hit re-entries; since 2026-09-22 this is also the ONLY entry point every
    // Kite buy anywhere in the app funnels through - the old buyOption() (blind
    // MARKET + market_protection:-1) was removed, since a market order has no price
    // floor at all (see kiteExecutor.ts's getMarketableKitePrice comment for why).
    // Every caller now fetches a live ANT-sourced quote first and prices a marketable
    // limit here instead.
    async placeLimitBuyOption(tradingSymbol: string, quantity: number, price: number, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<{ orderId: string }> {
        if (!Number.isFinite(price) || price <= 0) throw markNotPlaced(new Error(`Kite placeLimitBuyOption refused: invalid limit price ${price} (an empty book prices at 0)`)); // nothing was sent
        this.assertBuysNotHalted();
        if (!this.accessToken) {
            throw new Error('No active session. Please login first.');
        }
        Log.log(`[Kite] Placing NRML limit buy: ${tradingSymbol} qty=${quantity} price=${price} exchange=${exchange}`);
        try {
            const response = await this.queuedPlaceOrder({
                exchange,
                tradingsymbol: tradingSymbol,
                transaction_type: 'BUY',
                quantity,
                product: 'NRML',
                order_type: 'LIMIT',
                price,
            });
            Log.log(`[Kite] Limit buy order placed: ${response.order_id}`);
            this.sellRefusals.delete(tradingSymbol); // a fresh buy can make the contract sellable again
            this.placedOrderIds.add(response.order_id);
            return { orderId: response.order_id };
        } catch (e) {
            this.haltBuysOnDebitBalance(e);
            // Kite refuses a limit buy outside its price band synchronously ("order price is higher than the current limit price
            // protection of 108.65"): nothing was placed, so it is a definite refusal, not an unknown outcome.
            if (PRICE_BAND_REJECTION.test(String((e as any)?.message ?? e))) throw markNotPlaced(e);
            throw e;
        }
    }

    // Standalone LIMIT sell, mirroring placeLimitBuyOption above (no buy-halt
    // check - that only applies to entries). Used for a target-hit exit that
    // must lock in a specific price rather than accept whatever a MARKET
    // order fills at - see BulkPcrStrategy's target-hit exit (2026-09-22
    // incident: a MARKET square-off filled below entry on a stray tick that
    // never reflected a real tradable price).
    // Contracts with a sell currently between its sellable-quantity check and the broker accepting the order.
    // Serialized per contract (user decision 2026-11-20): a second sell for the same contract WAITS for the first (which ends once the broker has
    // accepted/refused it, so it is visible as an open sell) and then re-runs the never-short check on fresh broker state. It used to be refused
    // ('another sell is in flight'): 2026-11-20 10:00:04 ScaledHedged's sell of NIFTY26NOV25550CE was refused because SimpleContinuous's sell on the
    // same contract was mid-flight. The wait is bounded; on timeout the sell is refused with one ALERT.
    // Set by the order process: says whether a non-platform sell explains a refusal (bookkeeping.explainNeverShort). Diagnostic only.
    static neverShortExplainer?: (tradingSymbol: string) => Promise<string>;
    // Set by the order process: a refusal also triggers the repair of the platform's data (bookkeeping.requestNeverShortRepair; rate-limited there, so it is
    // called on EVERY refusal including the ones answered from memory, and the repair never runs once per refused call).
    static neverShortRepair?: (tradingSymbol: string) => void;
    private sellLocks = new Map<string, Promise<void>>();
    static SELL_LOCK_WAIT_MS = 45_000; // static (not readonly) so a unit test can shorten it

    private async acquireSellLock(tradingSymbol: string): Promise<() => void> {
        const prev = this.sellLocks.get(tradingSymbol) ?? Promise.resolve();
        let release!: () => void;
        const mine = new Promise<void>((r) => { release = r; });
        const tail = prev.then(() => mine);
        this.sellLocks.set(tradingSymbol, tail);
        const done = () => { release(); if (this.sellLocks.get(tradingSymbol) === tail) this.sellLocks.delete(tradingSymbol); };
        let timer: NodeJS.Timeout | undefined;
        const timedOut = await Promise.race([
            prev.then(() => false),
            new Promise<boolean>((r) => { timer = setTimeout(() => r(true), Kite.SELL_LOCK_WAIT_MS); }),
        ]);
        if (timer) clearTimeout(timer);
        if (timedOut) {
            // Our turn stays in the chain but is released as soon as the earlier holder finishes, so later sells are not blocked by us.
            done();
            Log.log(`[Kite] ALERT: NEVER-SHORT GUARD: an earlier sell for ${tradingSymbol} did not finish within ${Kite.SELL_LOCK_WAIT_MS / 1000}s - refusing this sell`);
            throw new Error(`NEVER-SHORT GUARD: an earlier sell for ${tradingSymbol} did not finish within ${Kite.SELL_LOCK_WAIT_MS / 1000}s - refusing this sell (retry later)`);
        }
        return done;
    }

    // A refused sell (nothing sellable) is remembered per contract for SELL_REFUSAL_TTL_MS: the guard's check costs two broker REST calls
    // (positions + orders), and a caller that retries at tick rate (live 2026-11-12 10:11: 279 refusals in 90 s on one contract after the
    // broker's own GTT had already sold it) must not turn each retry into broker traffic or an ALERT line. Within the window the refusal is
    // answered from memory; one ALERT per minute per contract reports how many were suppressed. Only refusals are cached - a positive
    // sellable quantity is always re-read, so a real sell is never delayed by this.
    private sellRefusals = new Map<string, { until: number; suppressed: number; loggedAt: number; real: boolean }>();
    private static readonly SELL_REFUSAL_TTL_MS = 5_000;
    private static readonly SELL_REFUSAL_LOG_EVERY_MS = 60_000;

    // NEVER-SHORT GUARD. How many of `tradingSymbol` can still be sold without going net short:
    // the lower of the broker's net position and the net implied by today's orders (overnight qty +
    // filled buys - filled sells; covers a position update that lags a fill), minus quantity already
    // resting in open sells. 2026-10-19: strategies sold their tracked quantity again on retries and
    // mass closes while earlier sells had already filled, leaving a naked short (see docs/status/bugs.md).
    async getSellableQuantity(tradingSymbol: string): Promise<number> {
        return (await this.getSellFacts(tradingSymbol)).sellable;
    }

    // The numbers behind getSellableQuantity: live = the lower of the broker's net and the net implied by today's orders, openSells = quantity resting in open sells
    // of the whole ACCOUNT (own and other owners', the broker does not say whose).
    async getSellFacts(tradingSymbol: string): Promise<{ live: number; openSells: number; sellable: number }> {
        const positions = await (this.kc as any).getPositions();
        const pos = (positions?.net ?? []).find((p: any) => p.tradingsymbol === tradingSymbol);
        const positionNet = Number(pos?.quantity ?? 0);
        const orders: any[] = await this.kc.getOrders();
        let ordersNet = Number(pos?.overnight_quantity ?? 0);
        let openSells = 0;
        for (const o of orders) {
            if (o.tradingsymbol !== tradingSymbol) continue;
            const filled = Number(o.filled_quantity ?? 0);
            ordersNet += o.transaction_type === 'BUY' ? filled : -filled;
            if (o.transaction_type === 'SELL' && !['COMPLETE', 'CANCELLED', 'REJECTED'].includes(String(o.status).toUpperCase())) {
                openSells += Math.max(0, Number(o.quantity ?? 0) - filled);
            }
        }
        const live = Math.min(positionNet, ordersNet);
        return { live, openSells, sellable: live - openSells };
    }

    // Sells whose placement got no answer and whose tag was not (yet) seen in the broker's book: the next sell of the contract settles them first.
    private unansweredSells = new Map<string, { tag: string; at: number }[]>();
    private static sellTagSeq = 0;
    private static readonly UNANSWERED_SELL_TTL_MS = 10 * 60_000;
    static nextSellTag(): string { return `S${Date.now().toString(36)}${(Kite.sellTagSeq++ % 1296).toString(36)}`.slice(0, 20).toUpperCase(); }

    // After a placement error that is not a definite refusal: reads the broker's order book (3 tries, 1.5 s apart) for the order carrying `tag`.
    // Found open or filled = returned (adopt it); found rejected/cancelled = a definite refusal (markNotPlaced is thrown); not found or the book
    // unreadable = null and the tag is remembered, so the next sell of the contract settles it before placing.
    private async settleUnansweredSell(tradingSymbol: string, tag: string, err: any): Promise<{ order_id: string; quantity: number } | null> {
        if (isNotPlaced(err)) return null;
        for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) await sleep(1500);
            let orders: any[];
            try { orders = await this.kc.getOrders(); } catch { continue; }
            const o = orders.find((x: any) => x.tag === tag && x.tradingsymbol === tradingSymbol);
            if (!o) continue;
            const status = String(o.status).toUpperCase();
            if (status === 'REJECTED' || status === 'CANCELLED') {
                if (Number(o.filled_quantity ?? 0) > 0) return { order_id: String(o.order_id), quantity: Number(o.quantity) };
                throw markNotPlaced(err);
            }
            return { order_id: String(o.order_id), quantity: Number(o.quantity) };
        }
        const list = (this.unansweredSells.get(tradingSymbol) ?? []).filter((x) => Date.now() - x.at < Kite.UNANSWERED_SELL_TTL_MS);
        list.push({ tag, at: Date.now() });
        this.unansweredSells.set(tradingSymbol, list);
        Log.log(`[Kite] ALERT: sell of ${tradingSymbol} (tag ${tag}) got no answer and is not (yet) in the broker's book - the next sell of this contract checks the book first`);
        return null;
    }

    // Runs under the sell lock before the guard: an unanswered earlier sell (same contract) that is in the book now is returned as the placed order.
    // The book unreadable -> throws a plain error (the caller's back-off retries; placing blind could duplicate the sell).
    private async adoptEarlierUnansweredSell(tradingSymbol: string, quantity: number, price: number): Promise<{ orderId: string; quantity: number; clamped: boolean } | null> {
        const list = (this.unansweredSells.get(tradingSymbol) ?? []).filter((x) => Date.now() - x.at < Kite.UNANSWERED_SELL_TTL_MS);
        if (list.length === 0) { this.unansweredSells.delete(tradingSymbol); return null; }
        let orders: any[];
        try { orders = await this.kc.getOrders(); } catch (e: any) {
            throw new Error(`Kite order book unreadable while an earlier sell of ${tradingSymbol} is unconfirmed - not placing another sell blind (${errorText(e)})`);
        }
        this.unansweredSells.delete(tradingSymbol);
        for (const u of list) {
            const o = orders.find((x: any) => x.tag === u.tag && x.tradingsymbol === tradingSymbol);
            if (!o) continue;
            const status = String(o.status).toUpperCase();
            if ((status === 'REJECTED' || status === 'CANCELLED') && !(Number(o.filled_quantity ?? 0) > 0)) continue;
            const oq = Number(o.quantity);
            if (Number(o.price) !== price || oq > quantity) {
                Log.log(`[Kite] ALERT: earlier unanswered sell ${o.order_id} of ${tradingSymbol} is live (${oq} @ ${o.price}) but differs from this sell (${quantity} @ ${price}) - not adopted`);
                continue;
            }
            Log.log(`[Kite] earlier sell of ${tradingSymbol} that got no answer is in the broker's book as ${o.order_id} (${oq} @ ${o.price}) - adopted, not placed again`);
            this.placedOrderIds.add(String(o.order_id));
            return { orderId: String(o.order_id), quantity: oq, clamped: oq < quantity };
        }
        return null;
    }

    // `ownerCap`: the most the CALLING owner may sell while other platform owners hold the same contract on this (shared) account (ownerSellCap); the
    // account's net position is one number, so an owner's sell may never take another owner's lots. Omitted = no owner awareness.
    async placeLimitSellOption(tradingSymbol: string, quantity: number, price: number, exchange: 'NFO' | 'BFO' = 'NFO', ownerCap?: () => number | undefined): Promise<{ orderId: string; quantity: number; clamped: boolean }> {
        if (!Number.isFinite(price) || price <= 0) throw markNotPlaced(new Error(`Kite placeLimitSellOption refused: invalid limit price ${price} (an empty book prices at 0)`)); // nothing was sent
        if (!this.accessToken) {
            throw new Error('No active session. Please login first.');
        }
        // Held from the check until the broker has accepted the order (so it shows up as an open sell
        // for the next check): two concurrent sells for one contract can never both pass; the later one waits its turn.
        const releaseSellLock = await this.acquireSellLock(tradingSymbol);
        try {
        // An earlier sell of this contract got no answer from Kite: settle it against the broker's book BEFORE placing anything (a blind retry rests a duplicate).
        const earlier = await this.adoptEarlierUnansweredSell(tradingSymbol, quantity, price);
        if (earlier) return earlier;
        const cached = this.sellRefusals.get(tradingSymbol);
        if (cached && Date.now() < cached.until) {
            cached.suppressed++;
            if (cached.real) try { Kite.neverShortRepair?.(tradingSymbol); } catch { /* never blocks the refusal */ }
            if (Date.now() - cached.loggedAt >= Kite.SELL_REFUSAL_LOG_EVERY_MS) {
                Log.log(`[Kite] ${cached.real ? 'ALERT: ' : ''}NEVER-SHORT GUARD still refusing sells of ${tradingSymbol} (${cached.suppressed} refusal(s) answered from memory, no broker call)`);
                cached.loggedAt = Date.now();
                cached.suppressed = 0;
            }
            throw new Error(`NEVER-SHORT GUARD: nothing sellable for ${tradingSymbol} (sellable=0, refusal remembered for ${Kite.SELL_REFUSAL_TTL_MS / 1000}s) - refusing to sell ${quantity}`);
        }
        {
            const facts = await this.getSellFacts(tradingSymbol);
            const sellable = facts.sellable;
            if (sellable <= 0) {
                const refusal = classifyRefusal({ requested: quantity, live: facts.live, ownResting: facts.openSells, othersResting: 0 });
                if (refusal.real) try { Kite.neverShortRepair?.(tradingSymbol); } catch { /* never blocks the refusal */ }
                const prev = this.sellRefusals.get(tradingSymbol);
                const logNow = !prev || Date.now() - prev.loggedAt >= Kite.SELL_REFUSAL_LOG_EVERY_MS;
                this.sellRefusals.set(tradingSymbol, { until: Date.now() + Kite.SELL_REFUSAL_TTL_MS, suppressed: 0, loggedAt: logNow ? Date.now() : prev!.loggedAt, real: refusal.real });
                if (logNow) {
                    Log.log(`[Kite] ${refusal.real ? 'ALERT: ' : ''}NEVER-SHORT GUARD refused a sell of ${quantity} ${tradingSymbol} - nothing sellable (sellable=${sellable}, live=${facts.live}, open sells=${facts.openSells}, cause class: ${refusal.cls}); the caller's position tracking is out of sync with the broker`);
                    if (Kite.neverShortExplainer && refusal.real) {
                        let timer: NodeJS.Timeout | undefined;
                        const why = await Promise.race([
                            Kite.neverShortExplainer(tradingSymbol).catch((e: any) => `cause check failed: ${e?.message ?? e}`),
                            new Promise<string>((r) => { timer = setTimeout(() => r('cause check timed out'), 8000); }),
                        ]);
                        if (timer) clearTimeout(timer);
                        Log.log(`[Kite] NEVER-SHORT cause for ${tradingSymbol}: ${why}`);
                    }
                }
                throw new Error(`NEVER-SHORT GUARD: nothing sellable for ${tradingSymbol} (sellable=${sellable}) - refusing to sell ${quantity}`);
            }
            const requestedQuantity = quantity;
            let allowed = sellable;
            let cappedByOwner = false;
            let cap: number | undefined;
            try { cap = ownerCap?.(); } catch { cap = undefined; }
            if (cap !== undefined && cap < allowed) { allowed = cap; cappedByOwner = true; }
            if (allowed <= 0) {
                Log.log(`[Kite] ALERT: NEVER-SHORT GUARD refused a sell of ${quantity} ${tradingSymbol} - the caller's own lots are all reserved and another platform owner holds the rest of this account's position (sellable=${sellable}, cause class: other-owner-lots)`);
                throw new Error(`NEVER-SHORT GUARD: nothing sellable for ${tradingSymbol} (sellable=${sellable}, owner cap ${cap}) - refusing to sell ${quantity}`);
            }
            if (quantity > allowed) {
                Log.log(`[Kite] ALERT: NEVER-SHORT GUARD clamped a sell of ${tradingSymbol} from ${quantity} to ${allowed} (account sellable=${sellable}${cappedByOwner ? `, owner cap=${cap}` : ''}; cause class: ${cappedByOwner ? 'other-owner-lots' : 'broker-short'}) - the caller's position tracking is out of sync with the broker`);
                quantity = allowed;
            }
            Log.log(`[Kite] Placing NRML limit sell: ${tradingSymbol} qty=${quantity} price=${price} exchange=${exchange}`);
            const tag = Kite.nextSellTag();
            let response: { order_id: string };
            try {
                response = await this.queuedPlaceOrder({
                    exchange,
                    tradingsymbol: tradingSymbol,
                    transaction_type: 'SELL',
                    quantity,
                    product: 'NRML',
                    order_type: 'LIMIT',
                    price,
                    tag,
                });
            } catch (e: any) {
                // No answer (timeout / socket error) does not mean the order is not there (live 2026-12-16 12:32: a timed-out sell landed, its retry rested a second one).
                // The order carries our tag, so the broker's book says whether it landed.
                const settled = await this.settleUnansweredSell(tradingSymbol, tag, e);
                if (!settled) throw e;
                Log.log(`[Kite] sell of ${quantity} ${tradingSymbol} got no answer but order ${settled.order_id} (tag ${tag}) is in the broker's book - adopted, not placed again`);
                this.placedOrderIds.add(settled.order_id);
                return { orderId: settled.order_id, quantity: settled.quantity, clamped: settled.quantity < requestedQuantity };
            }
            Log.log(`[Kite] Limit sell order placed: ${response.order_id}`);
            this.placedOrderIds.add(response.order_id);
            // quantity/clamped let callers see that less than requested was actually placed.
            return { orderId: response.order_id, quantity, clamped: quantity < requestedQuantity };
        }
        } finally {
            releaseSellLock();
        }
    }

    // Polls order history until the fill (average_price) is known - Kite has no
    // bracket-order support anymore (SEBI discontinued BO/CO in 2021), so callers
    // need the real fill price before they can attach a GTT target/stop-loss.
    async getFillPrice(
        orderId: string,
        maxAttempts = 12,
        intervalMs = 5000,
        driftCheck?: { limitPrice: number; driftPoints: number; getLtp: () => Promise<number> },
        // A buy's wait (fillWait.BUY_FILL_WAIT): polled until this much time has passed, however many polls that takes (maxAttempts is ignored).
        waitMs?: number
    ): Promise<number> {
        const deadline = waitMs ? Date.now() + waitMs : undefined;
        // A sell's default wait (no timing given): a marketable sell fills within a second, so it is polled quickly at first and then every
        // intervalMs, for the same total time. A caller's own timing, and a buy's wait (waitMs), keep a fixed interval.
        const ramp = !waitMs && arguments.length <= 1 ? [250, 500, 750, 1000, 1000, 1500] : [];
        if (ramp.length) {
            const extra = Math.ceil(((maxAttempts - 1) * intervalMs - ramp.reduce((s, ms) => s + ms, 0)) / intervalMs);
            maxAttempts = ramp.length + 1 + Math.max(0, extra);
        }
        for (let attempt = 0; deadline ? attempt === 0 || Date.now() < deadline : attempt < maxAttempts; attempt++) {
            // A transient history-fetch failure must not abort the wait: that would skip the
            // timeout-cancel below and leave a live order resting, untracked.
            let latest: any;
            try {
                const history = await this.kc.getOrderHistory(orderId);
                latest = history[history.length - 1];
            } catch (e) {
                Log.log(`[Kite] getOrderHistory failed for order ${orderId} (attempt ${attempt + 1}${deadline ? '' : `/${maxAttempts}`}) - will retry:`, e);
                await sleep(intervalMs);
                continue;
            }

            if (latest?.status === 'COMPLETE' && latest.average_price) {
                return latest.average_price;
            }
            if (latest?.status === 'REJECTED' || latest?.status === 'CANCELLED') {
                const filledQuantity = Number(latest.filled_quantity ?? 0);
                if (filledQuantity > 0) {
                    // Partially filled, then cancelled/rejected: that quantity is real at the broker.
                    const averagePrice = Number(latest.average_price ?? 0);
                    throw Object.assign(
                        new Error(`Kite order ${orderId} ${latest.status} after a partial fill (${filledQuantity} @ ${averagePrice})`),
                        { driftCancelled: true, filledQuantity, averagePrice }
                    );
                }
                // Nothing filled: a definite refusal, so a strategy may safely re-arm ([NOT_PLACED] in the order process).
                const reason = latest.status_message ? `: ${latest.status_message}` : ''; // callers act on it (insufficient funds)
                throw markNotPlaced(new Error(`Kite order ${orderId} ${latest.status}${reason}`));
            }

            // Skip the drift check on the very first attempt: the resting
            // limit price (buyPrice) was itself computed from a quote that
            // can already be up to 5s stale (ANT.getQuote's own cache - see
            // its comment), so comparing it against a freshly-fetched LTP
            // immediately after placement can flag "drift" that's really
            // just cache staleness at placement time, not real movement
            // since the order started resting - confirmed via code review.
            // Give it at least one real poll interval to actually rest first.
            if (driftCheck && attempt > 0) {
                // Guard the LTP fetch itself - it's a real network call (ANT quote
                // API), and a transient failure here (e.g. AliceBlue's documented
                // rate-limit 429) must not abort the whole wait/cancel/fill flow.
                // Skip just this one drift check and keep polling normally.
                let ltp: number | undefined;
                try {
                    ltp = await driftCheck.getLtp();
                } catch (e) {
                    Log.log(`[Kite] Drift-check LTP fetch failed for order ${orderId} - skipping this check, will retry next poll:`, e);
                }
                const drift = ltp !== undefined ? ltp - driftCheck.limitPrice : -Infinity; // one-directional, mirrors LegManager.checkRefillDrift
                if (drift > driftCheck.driftPoints) {
                    // Cancel, then re-check whatever the cancel did: a cancel can succeed after a PARTIAL fill (Kite cancels only the
                    // unfilled remainder) just as it can fail because the order filled in the race window (the LTP fetch above is a
                    // real round-trip), and neither may silently discard quantity that filled at the broker.
                    Log.log(`[Kite] Order ${orderId} price drifted ${drift.toFixed(2)} above limit ${driftCheck.limitPrice} (threshold ${driftCheck.driftPoints}) - cancelling`);
                    const settled = await this.cancelAndRecheck(orderId);
                    if (settled.recheckError) {
                        // Fill state is unknown - say so loudly rather than a bare transport error.
                        throw fillStateUnknownError(`Kite order ${orderId} drift-cancel issued but the status re-check failed: ${(settled.recheckError as any)?.message ?? settled.recheckError}`, settled.cancelFailed);
                    }
                    if (settled.result?.outcome === 'full') {
                        Log.log(`[Kite] Order ${orderId} actually filled fully during the drift-cancel race - using real fill price ${settled.result.avgPrice}`);
                        return settled.result.avgPrice;
                    }
                    const filledQuantity = settled.result?.outcome === 'partial' ? settled.result.filledQuantity : 0;
                    const averagePrice = settled.result?.outcome === 'partial' ? settled.result.avgPrice : 0;
                    if (settled.orderMayBeLive) {
                        Log.log(`[Kite] Order ${orderId} may still be resting live at the broker after a failed drift-cancel - filled_quantity as of recheck: ${filledQuantity}`);
                    }
                    throw Object.assign(
                        new Error(
                            `Kite order ${orderId} cancelled - price drifted ${drift.toFixed(2)} points above limit ${driftCheck.limitPrice} (threshold ${driftCheck.driftPoints})` +
                                (filledQuantity > 0 ? ` (partial fill ${filledQuantity} @ ${averagePrice} before cancel)` : '')
                        ),
                        { driftCancelled: true, filledQuantity, averagePrice, orderMayBeLive: settled.orderMayBeLive }
                    );
                }
            }

            await sleep(ramp[attempt] ?? intervalMs);
        }
        // Give up waiting - but an order left resting at the broker after we stop watching it is an orphan: no bookkeeping, no
        // target/SL, no exit monitoring, yet still live and able to fill later on its own. Cancel it (best effort; a market-protection
        // LIMIT that never matched must not silently turn into an untracked position - NIFTY2690124100PE, 2026-08-31), then re-check
        // regardless of the cancel's outcome (see cancelThenRecheck). A partial fill is surfaced the same way the drift-cancel path does.
        const settled = await this.cancelAndRecheck(orderId);
        if (settled.result?.outcome === 'full') {
            Log.log(`[Kite] Order ${orderId} actually filled fully during the timeout-cancel race - using real fill price ${settled.result.avgPrice}`);
            return settled.result.avgPrice;
        }
        if (settled.result?.outcome === 'partial') {
            const { filledQuantity, avgPrice: averagePrice } = settled.result;
            throw Object.assign(
                new Error(`Kite order ${orderId} only partially filled within timeout (${filledQuantity} @ ${averagePrice}), ${settled.orderMayBeLive ? 'remainder may STILL BE RESTING (cancel failed)' : 'remainder cancelled'}`),
                { timeoutPartial: true, driftCancelled: true, filledQuantity, averagePrice, orderMayBeLive: settled.orderMayBeLive }
            );
        }
        if (settled.recheckError) {
            // Fill state is unknown - say so rather than "did not fill", which makes the caller retry the same order (double fill).
            throw fillStateUnknownError(`Kite order ${orderId} fill-price timeout: the status re-check failed: ${(settled.recheckError as any)?.message ?? settled.recheckError}`, settled.cancelFailed);
        }
        if (settled.orderMayBeLive) Log.log(`[Kite] ALERT: order ${orderId} did not fill within the timeout and the cancel failed - it may still be resting live at the broker`);
        // orderTerminal: the cancel went through and the re-check shows nothing filled - the order is over (PendingOrderTracker.awaitBuy).
        throw Object.assign(new Error(`Kite order ${orderId} did not fill within timeout${waitMs ? ` (${Math.round(waitMs / 1000)}s)` : ''}`), { orderMayBeLive: settled.orderMayBeLive, nothingFilled: settled.nothingFilled, ...(!settled.cancelFailed && settled.result?.outcome === 'none' ? { orderTerminal: true } : {}) });
    }

    // Cancel an order we have stopped waiting for, then ALWAYS re-check it (see cancelThenRecheck). `orderMayBeLive` is true only when
    // the cancel failed AND the re-check shows the order still open: a cancel that failed because the order was already complete,
    // cancelled or rejected leaves nothing resting. A COMPLETE with no average price cannot be priced, so it is a failed re-check
    // (fill state unknown), never a partial fill at 0.
    private async cancelAndRecheck(orderId: string) {
        let finalStatus: string | undefined;
        let finalFilled: unknown;
        const over = (status: unknown) => status === 'COMPLETE' || status === 'CANCELLED' || status === 'REJECTED';
        const settled = await cancelThenRecheck({
            label: `Kite order ${orderId}`,
            cancel: () => this.cancelOrder(orderId),
            recheck: async (cancelFailed) => {
                const history = await this.kc.getOrderHistory(orderId);
                let latest = history[history.length - 1];
                // Kite cancels asynchronously: give an accepted cancel a moment to show before reading the verdict.
                for (let i = 0; !cancelFailed && i < 3 && !over(latest?.status) && !(Number(latest?.filled_quantity) > 0); i++) {
                    await sleep(1000);
                    const next = await this.kc.getOrderHistory(orderId).catch(() => undefined);
                    latest = next?.[next.length - 1] ?? latest;
                }
                finalStatus = latest?.status;
                finalFilled = latest?.filled_quantity;
                if (latest?.status === 'COMPLETE') {
                    if (!latest.average_price) throw new Error(`order reported COMPLETE with no average price`);
                    return { outcome: 'full', avgPrice: latest.average_price };
                }
                const filledQuantity = Number(latest?.filled_quantity ?? 0);
                if (filledQuantity > 0) return { outcome: 'partial', filledQuantity, avgPrice: Number(latest?.average_price ?? 0) };
                return { outcome: 'none' };
            },
        });
        const nothingFilled = !settled.cancelFailed && settled.result?.outcome === 'none' && (finalStatus === 'CANCELLED' || finalStatus === 'REJECTED')
            && finalFilled !== undefined && Number(finalFilled) === 0;
        return { ...settled, orderMayBeLive: settled.cancelFailed && !over(finalStatus), nothingFilled };
    }

    // Two-leg GTT (OCO): whichever trigger fires first (stop-loss or target) places
    // that SELL order and Kite auto-cancels the other leg - the modern replacement
    // for the now-discontinued bracket-order product type.
    async placeTargetStopLossGTT(
        tradingSymbol: string,
        exchange: string,
        quantity: number,
        entryPrice: number,
        targetPoints: number,
        stopLossPoints: number,
        lastPrice: number,
        stopLimitAtTrigger = false // calculated-stop strategies (util/calculatedStop.ts): the stop leg's limit is the stop price itself, no buffer below it
    ): Promise<number> {
        const targetPrice = roundToTick(entryPrice + targetPoints);
        const stopLossPrice = roundToTick(entryPrice - stopLossPoints);
        lastPrice = roundToTick(lastPrice);
        Kite.assertGttPrices(stopLossPrice, lastPrice, targetPrice);

        Log.log(`[Kite] Placing GTT OCO for ${tradingSymbol}: stopLoss=${stopLossPrice} target=${targetPrice}`);

        const response = await runOrderWrite('kite', `placeGTT ${tradingSymbol}`, () => this.kc.placeGTT({
            trigger_type: 'two-leg', // KiteConnect.GTT_TYPE_OCO - not in the SDK's type defs
            tradingsymbol: tradingSymbol,
            exchange,
            last_price: lastPrice,
            trigger_values: [stopLossPrice, targetPrice],
            orders: [
                { transaction_type: 'SELL', quantity, order_type: 'LIMIT', product: 'NRML', price: stopLimitAtTrigger ? stopLossPrice : stopLimitPrice(stopLossPrice) },
                { transaction_type: 'SELL', quantity, order_type: 'LIMIT', product: 'NRML', price: targetPrice },
            ],
        }));

        Log.log(`[Kite] GTT placed: trigger_id=${response.trigger_id}`);
        return response.trigger_id;
    }

    // Deletes a GTT trigger (e.g. before the position it protects is closed by hand, so the trigger cannot fire later on a flat account).
    async deleteGTT(triggerId: number): Promise<void> {
        if (!this.accessToken) throw new Error('No active session. Please login first.');
        Log.log(`[Kite] Deleting GTT ${triggerId}`);
        await runOrderWrite('kite', `deleteGTT ${triggerId}`, () => (this.kc as any).deleteGTT(triggerId)); // in the SDK (lib/connect.js) but missing from its type defs
    }

    // Kite's two-leg GTT requires stop trigger < last price < target trigger (all on the tick grid);
    // fail locally with a clear message instead of an opaque broker rejection.
    private static assertGttPrices(stopLoss: number, last: number, target: number): void {
        if (!(stopLoss > 0) || !(stopLoss < last) || !(last < target)) {
            throw new Error(`Invalid GTT prices: need 0 < stopLoss < lastPrice < target (stopLoss=${stopLoss}, last=${last}, target=${target})`);
        }
    }

    // Replaces an existing GTT's target/stop-loss (POST /prism/settarget's Kite
    // path) - modifyGTT requires the full trigger definition, not just the changed
    // fields, so this re-sends the same two-leg OCO shape placeTargetStopLossGTT
    // uses, with new trigger_values.
    async modifyTargetStopLossGTT(
        triggerId: number,
        tradingSymbol: string,
        exchange: string,
        quantity: number,
        targetPrice: number,
        stopLossPrice: number,
        lastPrice: number,
        stopLimitAtTrigger = false // see placeTargetStopLossGTT
    ): Promise<void> {
        // Round here too (not just in placeTargetStopLossGTT) - callers (e.g.
        // setTargetStopLoss) compute these from trade.price +/- points
        // without rounding, so a non-tick entry price hits the same rejection
        // on modify as on initial placement.
        targetPrice = roundToTick(targetPrice);
        stopLossPrice = roundToTick(stopLossPrice);
        lastPrice = roundToTick(lastPrice);
        Kite.assertGttPrices(stopLossPrice, lastPrice, targetPrice);
        Log.log(`[Kite] Modifying GTT ${triggerId} for ${tradingSymbol}: stopLoss=${stopLossPrice} target=${targetPrice}`);
        const orders = [
            { transaction_type: 'SELL' as const, quantity, order_type: 'LIMIT' as const, product: 'NRML' as const, price: stopLimitAtTrigger ? stopLossPrice : stopLimitPrice(stopLossPrice) },
            { transaction_type: 'SELL' as const, quantity, order_type: 'LIMIT' as const, product: 'NRML' as const, price: targetPrice },
        ];
        try {
            await runOrderWrite('kite', `modifyGTT ${triggerId}`, () => this.kc.modifyGTT(triggerId, {
                trigger_type: 'two-leg',
                tradingsymbol: tradingSymbol,
                exchange,
                last_price: lastPrice,
                trigger_values: [stopLossPrice, targetPrice],
                orders,
            }));
        } catch (e: any) {
            // Kite refuses a modify that changes nothing (live 2026-12-10 12:25:23, split GTTs re-attached at the same levels). That is a success
            // only when the GTT book shows the live GTT already as asked, quantities included; anything else stays a failure.
            if (!/no changes detected/i.test(String(e?.message)) || !(await this.gttAlreadyAs(triggerId, [stopLossPrice, targetPrice], orders))) throw e;
            Log.log(`[Kite] GTT ${triggerId} for ${tradingSymbol} already has these levels and quantity - nothing to modify`);
        }
    }

    private async gttAlreadyAs(triggerId: number, triggers: number[], orders: { quantity: number; price: number }[]): Promise<boolean> {
        let gtt: any;
        try { gtt = (await this.getGTTs()).find((g) => g.id === triggerId); } catch { return false; }
        const same = (a: unknown, b: number) => Math.abs(Number(a) - b) < 0.001;
        const values = gtt?.condition?.trigger_values;
        return gtt?.status === 'active' && values?.length === triggers.length && triggers.every((t, i) => same(values[i], t))
            && gtt.orders?.length === orders.length && orders.every((o, i) => same(gtt.orders[i].quantity, o.quantity) && same(gtt.orders[i].price, o.price));
    }

    // Cancels a plain (non-GTT) order, e.g. a resting root-refill LIMIT buy
    // (see ContinuousStrategy's checkRootRefillDrift) - same 'regular' variety
    // used by every other order this class places.
    async cancelOrder(orderId: string): Promise<void> {
        if (!this.accessToken) {
            throw new Error('No active session. Please login first.');
        }
        Log.log(`[Kite] Cancelling order ${orderId}`);
        await runOrderWrite('kite', `cancelOrder ${orderId}`, () => this.kc.cancelOrder('regular', orderId));
    }

    // Changes the limit price of a resting regular order (lock profits).
    async modifyOrderPrice(orderId: string, price: number): Promise<void> {
        if (!this.accessToken) {
            throw new Error('No active session. Please login first.');
        }
        Log.log(`[Kite] Modifying order ${orderId} to price ${price}`);
        await runOrderWrite('kite', `modifyOrder ${orderId}`, () => this.kc.modifyOrder('regular', orderId, { order_type: 'LIMIT', price }));
    }

    // NARROW EXCEPTION TO THE NEVER-SHORT GUARD (see getSellableQuantity/placeLimitSellOption
    // above): ButterflyStrategy's own 2 sell legs are allowed to open a short position, ONLY
    // after its own 2 buy legs for the same entry cycle are confirmed filled - that sequencing
    // is enforced entirely in ButterflyStrategy.ts, not here. This function deliberately does
    // NOT call getSellableQuantity/sellsInFlight and never should - any caller reaching this
    // other than the butterflySellToOpen IPC case (orderProcess.ts) is a bug.
    async placeShortEntryOption(tradingSymbol: string, quantity: number, price: number, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<{ orderId: string }> {
        if (!Number.isFinite(price) || price <= 0) throw markNotPlaced(new Error(`Kite placeShortEntryOption refused: invalid limit price ${price} (an empty book prices at 0)`)); // nothing was sent
        this.assertBuysNotHalted();
        if (!this.accessToken) {
            throw new Error('No active session. Please login first.');
        }
        Log.log(`[Kite] [BUTTERFLY SHORT-ENTRY] Placing NRML limit sell-to-open: ${tradingSymbol} qty=${quantity} price=${price} exchange=${exchange}`);
        let response;
        try {
            response = await this.queuedPlaceOrder({
                exchange,
                tradingsymbol: tradingSymbol,
                transaction_type: 'SELL',
                quantity,
                product: 'NRML',
                order_type: 'LIMIT',
                price,
            });
        } catch (e) {
            this.haltBuysOnDebitBalance(e);
            throw e;
        }
        Log.log(`[Kite] [BUTTERFLY SHORT-ENTRY] Limit sell-to-open order placed: ${response.order_id}`);
        this.placedOrderIds.add(response.order_id);
        return { orderId: response.order_id };
    }

    // Read-only live net quantity for `tradingSymbol`, for ButterflyStrategy's reconcile() to
    // cross-check a persisted leg's status against the real broker position - deliberately
    // NOT getSellableQuantity (that's guard-bearing logic for a different decision: how much
    // can still be sold without going short). Mirrors bookkeeping.reconcileKitePositions'
    // own direct getPositions() read.
    async getLiveNetQuantity(tradingSymbol: string): Promise<number> {
        const positions = await this.getPositions();
        const pos = (positions?.net ?? []).find((p: any) => p.tradingsymbol === tradingSymbol);
        return Number(pos?.quantity ?? 0);
    }
}

export default Kite;
