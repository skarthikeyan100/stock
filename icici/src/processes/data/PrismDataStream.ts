import Log from '../../util/Log';
import CaptureFeed from '../../prism/CaptureFeed';
import Mongo from '../../tools/mongo';
import configService from '../../prism/ConfigService';
import AntContractMaster from '../../ant/AntContractMaster';
import { FutVwapTracker } from '../../lib/futVwap';
import { localDayKey } from '../../strategy/dayKey';
import { FutQuote, NiftyQuote, OptionQuote, SensexQuote } from '../../model/model';
import { DataStream } from './DataStream';
import { getTickStore, fromPrismTick } from './TickStore';
import { platformLoggedIn, markLoggedIn } from '../../util/loginState';
import { RECONNECT_INITIAL_MS, RECONNECT_MAX_MS, nextReconnectDelayMs, describeConnectError } from './connectRetry';

// data process's only tick source: every tick (index, NIFTY future, options of every broker) comes from the Prism capture's local tick
// socket (src/prism/CaptureFeed.ts). The raw Prism ticks carry the same fields as ANT's (Noren), so the ANT parsers are reused. ANT and
// Breeze are used for orders and order notifications only. Needs no broker login: only the capture running and logged in to Prism.
class PrismDataStream implements DataStream {
    private static instance: PrismDataStream;
    private ws: CaptureFeed | null = null;
    private connected = false;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectDelayMs = RECONNECT_INITIAL_MS;
    private loginWaitMs = 5000; // how often the login state is looked at while nothing is logged in
    private connectedAt = 0;
    private connectFailures = 0;
    private manualDisconnect = false;
    private connecting: Promise<void> | null = null;

    private readonly INDEX_TOKEN = '26000'; // NIFTY
    private readonly SENSEX_TOKEN = '1';
    // The current-month NIFTY future: its `ap` (exchange VWAP) and `v` feed BreakoutStrategy. Resolved from the contract master on every
    // (re)connect, so it rolls to the next month by itself after expiry.
    private futToken: string | null = null;
    private futSymbol = '';
    private readonly futVwap = new FutVwapTracker();
    private futTicks = 0;
    private firstFutTickLogged = false;
    // No-tick alert: the NIFTY index ticks all session, so 10 s of silence between 09:15 and 15:30 means the capture or its Prism socket
    // is down. Logged once a minute while it lasts. Nothing else (no feed switch, no polling).
    private lastNiftyTickAt = 0;
    private lastNoTickAlertAt = 0;
    private readonly startedAt = Date.now();
    private noTickTimer: NodeJS.Timeout | null = null;
    private readonly NO_TICK_MS = 10_000;
    private readonly NO_TICK_REPEAT_MS = 60_000;
    private futDay = '';
    private readonly FUT_SESSION_START_SEC = 9 * 3600 + 15 * 60; // 09:15 local (IST in production): the VWAP starts with the first tick of the session
    private firstFutTickAt = 0;
    private lastFutTickAt = 0;
    private lastFutHeartbeatAt = 0;
    private lastFutAlertAt = 0;
    private lastFutSilenceAlertAt = 0; // separate from lastFutAlertAt: a stream of 'ap is zero' issue alerts must not suppress the silence alert
    private lastFutMissingAlertAt = 0;
    private readonly FUT_HEARTBEAT_MS = 60_000;
    private readonly FUT_ALERT_REPEAT_MS = 5 * 60_000;
    private readonly ALWAYS_ON = [
        { exch: 'NSE', token: '26000' },
        { exch: 'BSE', token: '1' },
    ];

    // Maps bare token -> its exchange ('NFO'/'BFO'), not a Set<string> -
    // the reconnect resubscribe below (and unsubscribe) must rebuild the
    // same `${exchange}|${token}` key a BFO (SENSEX) token was originally
    // subscribed with, not always assume NFO (found on code review).
    private dynamicOptionTokens: Map<string, 'NFO' | 'BFO'> = new Map();
    // Depth-mode subscriptions - a separate AliceBlue subscription type from
    // dynamicOptionTokens' touchline above, used only for the momentum
    // signal's tbq/tsq (see MomentumSignal.ts). A token can be in both maps
    // independently (e.g. an open leg's touchline token happening to also be
    // momentum-checked).
    private dynamicDepthTokens: Map<string, 'NFO' | 'BFO'> = new Map();

    constructor(private writeTick: (tick: any) => void) {
        this.noTickTimer = setInterval(() => this.checkNiftySilence(Date.now()), 5000);
        this.noTickTimer.unref();
    }

    // Public for the test: alerts when the market is open (09:15-15:30 local, IST in production) and no NIFTY tick came for NO_TICK_MS.
    checkNiftySilence(now: number): void {
        const d = new Date(now);
        const minutes = d.getHours() * 60 + d.getMinutes();
        if (d.getDay() === 0 || d.getDay() === 6 || minutes < 9 * 60 + 15 || minutes >= 15 * 60 + 30) return;
        const open = new Date(now); open.setHours(9, 15, 0, 0);
        const since = Math.max(this.lastNiftyTickAt, this.startedAt, open.getTime());
        if (now - since < this.NO_TICK_MS || now - this.lastNoTickAlertAt < this.NO_TICK_REPEAT_MS) return;
        this.lastNoTickAlertAt = now;
        Log.log(`[PrismDataStream] ALERT: no NIFTY tick for ${Math.round((now - since) / 1000)}s during market hours (capture ${this.connected ? 'connected' : 'NOT connected'}) - check the Prism capture (the data project beside this repo) and its Prism login`);
    }

    static getInstance(writeTick: (tick: any) => void): PrismDataStream {
        if (!PrismDataStream.instance) {
            PrismDataStream.instance = new PrismDataStream(writeTick);
        }
        return PrismDataStream.instance;
    }

    async connect(): Promise<void> {
        if (this.connected) {
            Log.log('[PrismDataStream] Already connected');
            return;
        }
        // In-flight guard: concurrent callers share one attempt.
        if (this.connecting) return this.connecting;
        this.connecting = this.doConnect().finally(() => {
            this.connecting = null;
        });
        return this.connecting;
    }

    private async doConnect(): Promise<void> {
        this.manualDisconnect = false;
        Log.log('[PrismDataStream] Connecting to the Prism capture tick socket...');

        // Drop any previous socket first so its late 'close' cannot schedule a duplicate reconnect.
        if (this.ws) {
            const old = this.ws;
            this.ws = null;
            try { old.close(); } catch (e) { /* already closed */ }
        }

        const ws = new CaptureFeed();
        // Handlers are bound to THIS socket; events from a superseded socket are ignored.
        ws.on('open', () => {
            if (this.ws !== ws) return;
            Log.log('[PrismDataStream] Capture socket open, subscribing to always-on instruments...');
            const fixedKeys = this.ALWAYS_ON.map((i) => `${i.exch}|${i.token}`);
            const futKey = this.resolveFuture();
            if (futKey) fixedKeys.push(futKey);
            const dynamicKeys = Array.from(this.dynamicOptionTokens, ([t, exch]) => `${exch}|${t}`);
            ws.subscribe([...fixedKeys, ...dynamicKeys]);
            if (this.dynamicDepthTokens.size > 0) {
                ws.subscribeDepth(Array.from(this.dynamicDepthTokens, ([t, exch]) => `${exch}|${t}`));
            }
        });

        ws.on('quote', (_event, data) => {
            if (this.ws !== ws) return;
            if (!this.wanted(data)) return;
            this.storeOptionTick(data);
            this.persistQuote(data);
            this.emitTick(data);
        });

        ws.on('error', (_event, error) => {
            if (this.connected) Log.log('[PrismDataStream] Capture socket error:', error?.message ?? error); // a failed connect attempt is logged by its own failure line
        });

        ws.on('close', () => {
            if (this.ws !== ws) return; // superseded/manually closed socket
            Log.log('[PrismDataStream] Capture socket closed');
            this.ws = null;
            this.connected = false;
            if (this.manualDisconnect) return;
            // Retried at any hour, also after the close: the capture is local and may restart overnight. The backoff caps at a minute.
            this.scheduleReconnect();
        });

        this.ws = ws;
        try {
            await ws.connect();
        } catch (e) {
            if (this.ws === ws) this.ws = null;
            try { ws.close(); } catch (_) { /* ignore */ }
            throw e;
        }
        if (this.ws !== ws) return; // disconnect() raced the connect

        this.connected = true;
        this.connectedAt = Date.now(); // the backoff resets only once the socket has stayed up (see scheduleReconnect), so connect-then-drop flapping backs off
        this.connectFailures = 0;
        markLoggedIn('prism');
        Log.log('[PrismDataStream] Connected and streaming');
    }

    // Startup entry point (dataProcess): one connect attempt; a failure hands over to the same bounded backoff as a dropped socket
    // (the capture may simply not be up yet).
    async connectWithRetry(): Promise<void> {
        try {
            await this.connect();
        } catch (e) {
            this.onConnectFailed(e);
            throw e; // the caller only logs it
        }
    }

    // Every failed connect (initial, scheduled or manual) lands here, and the connect is always tried again, never needing a 'reconnect' command:
    // while the platform is logged in (any broker, or this feed, marked logged in today in data/login-state) with a doubling backoff up to a minute;
    // before any login (the first start of a day) it only waits, one cheap state-file check every few seconds and no connect attempt, as an attempt
    // cannot succeed before the login.
    private onConnectFailed(e: unknown): void {
        if (this.manualDisconnect) return;
        this.connectFailures++;
        if (this.reconnectTimer) return; // an attempt is already scheduled
        if (!platformLoggedIn()) {
            if (this.connectFailures === 1) Log.log(`[PrismDataStream] Connect failed: ${describeConnectError(e)} - no login today yet, connecting again once a broker is logged in`);
            this.armReconnectTimer(this.loginWaitMs);
            return;
        }
        const delay = this.reconnectDelayMs;
        if (delay < RECONNECT_MAX_MS || this.connectFailures % 10 === 0) {
            Log.log(`[PrismDataStream] Connect failed (attempt ${this.connectFailures}): ${describeConnectError(e)} - retrying in ${Math.round(delay / 1000)}s`);
        }
        this.reconnectDelayMs = nextReconnectDelayMs(delay, e);
        this.armReconnectTimer(delay);
    }

    // Auto-reconnect after a dropped socket (exponential backoff). A manual 'reconnect' command still works via reconnect() below.
    private scheduleReconnect(): void {
        if (this.reconnectTimer) return;
        if (this.connectedAt && Date.now() - this.connectedAt >= 60_000) this.reconnectDelayMs = RECONNECT_INITIAL_MS; // it was stable: start the backoff over
        this.connectedAt = 0;
        const delay = this.reconnectDelayMs;
        this.reconnectDelayMs = nextReconnectDelayMs(delay, undefined);
        Log.log(`[PrismDataStream] Reconnecting in ${delay}ms...`);
        this.armReconnectTimer(delay);
    }

    private armReconnectTimer(delayMs: number): void {
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!platformLoggedIn()) { this.armReconnectTimer(this.loginWaitMs); return; } // still no login: wait, no attempt
            this.connect().catch((e) => this.onConnectFailed(e));
        }, delayMs);
    }

    // Forces a fresh connection even if one is already considered active -
    // the 'reconnect' command's semantics (idempotent-ish manual trigger).
    // A connect already in flight is joined, not repeated: if it succeeds that is the fresh connection.
    async reconnect(): Promise<void> {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.connecting) {
            try {
                await this.connecting;
                if (this.connected) return;
            } catch (e) { /* retry below */ }
        }
        this.disconnect();
        this.manualDisconnect = false;
        try {
            await this.connect();
        } catch (e) {
            this.onConnectFailed(e); // a failed manual attempt must not leave the feed without a retry either
            throw e;
        }
    }

    // Looks up the nearest NIFTY future and returns its subscription key, or null (logged) when the contract master has none. A failure here
    // must never stop the index/option subscriptions, so it is caught.
    private resolveFuture(): string | null {
        try {
            const fut = AntContractMaster.getInstance().findNearestFuture('NIFTY', 'NFO');
            if (this.futToken !== fut.token) {
                this.firstFutTickLogged = false;
                this.firstFutTickAt = 0;
            }
            // A reconnect (the future's ticks stopped with the old socket): restart the silence clock so it does not fire on the gap.
            if (this.firstFutTickAt > 0) this.lastFutTickAt = Date.now();
            this.futToken = fut.token;
            this.futSymbol = fut.tradingSymbol;
            Log.log(`[VWAP-FEED] subscribing NIFTY future ${fut.tradingSymbol} token ${fut.token} (expires ${new Date(fut.expiryMs).toISOString().slice(0, 10)}) for VWAP`);
            return `NFO|${fut.token}`;
        } catch (e: any) {
            this.futToken = null;
            Log.log(`[VWAP-FEED] ALERT: could not resolve the NIFTY future (${e?.message ?? e}) - no VWAP feed; BreakoutStrategy will not trade`);
            return null;
        }
    }

    // One future tick: merge the partial update, log the first raw tick of the day and a once-a-minute heartbeat (exchange `ap` next to our
    // own volume-weighted figure), store the heartbeat in Mongo (vwapSamples) and emit a FutQuote.
    private onFutTick(data: any): void {
        const now = Date.now();
        const day = localDayKey();
        // Pre-open ticks (ap=0, auction volume, call-auction price) must not seed the VWAP or raise feed alerts: nothing is recorded until 09:15.
        const d = new Date(now);
        if (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds() < this.FUT_SESSION_START_SEC) return;
        if (day !== this.futDay) { this.futDay = day; this.firstFutTickLogged = false; this.firstFutTickAt = 0; this.futTicks = 0; }
        this.lastFutTickAt = now;
        this.futTicks++;
        if (!this.firstFutTickLogged) {
            this.firstFutTickLogged = true;
            this.firstFutTickAt = now;
            Log.log(`[VWAP-FEED] first ${this.futSymbol} tick of the day, raw fields: ${JSON.stringify({ t: data.t, tk: data.tk, lp: data.lp, v: data.v, ap: data.ap, ltq: data.ltq, ft: data.ft, oi: data.oi })}`);
        }
        const issues = this.futVwap.update({ lp: data.lp, v: data.v, ap: data.ap }, day);
        for (const issue of issues) {
            if (now - this.lastFutAlertAt >= this.FUT_ALERT_REPEAT_MS) {
                this.lastFutAlertAt = now;
                Log.log(`[VWAP-FEED] ALERT: ${this.futSymbol} ${issue} (raw v=${data.v}, ap=${data.ap}, lp=${data.lp})`);
            }
        }
        const st = this.futVwap.state();
        const best = this.futVwap.best();
        if (now - this.lastFutHeartbeatAt >= this.FUT_HEARTBEAT_MS) {
            this.lastFutHeartbeatAt = now;
            const diff = st.exchangeVwap !== undefined && st.ownVwap !== undefined ? (st.ownVwap - st.exchangeVwap).toFixed(2) : 'n/a';
            Log.log(`[VWAP-FEED] ${this.futSymbol} ltp ${Number.isFinite(st.ltp) ? st.ltp : 'n/a'} | ap ${st.exchangeVwap?.toFixed(2) ?? 'MISSING'} | own vwap ${st.ownVwap?.toFixed(2) ?? 'n/a'} (own - ap = ${diff}) | v ${st.volume ?? 'n/a'} (own since v ${st.ownSinceVolume ?? 'n/a'}) | ticks ${this.futTicks}`);
            try {
                Mongo.getInstance()?.tryInsert({ day, at: new Date(), token: this.futToken, tsym: this.futSymbol, ltp: Number.isFinite(st.ltp) ? st.ltp : null, ap: st.exchangeVwap ?? null, ownVwap: st.ownVwap ?? null, v: st.volume ?? null }, 'vwapSamples');
            } catch (e) { /* logging only */ }
            if (st.exchangeVwap === undefined && this.firstFutTickAt > 0 && now - this.firstFutTickAt >= 60_000 && now - this.lastFutMissingAlertAt >= this.FUT_ALERT_REPEAT_MS) {
                this.lastFutMissingAlertAt = now;
                Log.log(`[VWAP-FEED] ALERT: no ap (exchange VWAP) on ${this.futSymbol} ${Math.round((now - this.firstFutTickAt) / 1000)}s after its first tick - using the own volume-weighted VWAP${st.ownVwap === undefined ? ' (none yet: no volume seen either)' : ''}`);
            }
        }
        if (!Number.isFinite(st.ltp)) return; // nothing priced yet (a tick carrying only v/ap before the first lp)
        const quote = new FutQuote();
        quote.ltp = st.ltp;
        quote.ltt = data.ft ?? String(Math.floor(now / 1000)); // a v/ap-only update may carry no ft
        quote.token = String(data.tk);
        quote.volume = st.volume;
        quote.exchangeVwap = st.exchangeVwap;
        quote.ownVwap = st.ownVwap;
        quote.vwap = best?.vwap;
        quote.vwapSource = best?.source;
        // Additive (forecast engine): the depth feed's total buy/sell quantity when this update carries it. Nothing else reads these fields.
        if (data.tbq !== undefined && Number.isFinite(parseInt(data.tbq))) quote.tbq = parseInt(data.tbq);
        if (data.tsq !== undefined && Number.isFinite(parseInt(data.tsq))) quote.tsq = parseInt(data.tsq);
        this.writeTick({ type: 'fut', quote });
    }

    // A NIFTY tick arrived but the future has been silent for a minute: logged at most every 5 minutes.
    private checkFutSilence(): void {
        if (!this.futToken || this.firstFutTickAt === 0) return;
        const now = Date.now();
        if (now - this.lastFutTickAt >= 60_000 && now - this.lastFutSilenceAlertAt >= this.FUT_ALERT_REPEAT_MS) {
            this.lastFutSilenceAlertAt = now;
            Log.log(`[VWAP-FEED] ALERT: no ${this.futSymbol} tick for ${Math.round((now - this.lastFutTickAt) / 1000)}s while NIFTY ticks keep arriving`);
        }
    }

    // The capture sends every contract it ticks to every client, as a touchline update (tk/tf) and, for contracts anyone asked depth of, a
    // depth update (dk/df) of the same tick. ANT sent only what this process subscribed: touchline updates for the index, SENSEX, the
    // future and the option tokens, depth updates for the depth tokens. The same filter here keeps one tick per update.
    private wanted(data: any): boolean {
        // The exchange is part of the identity: the capture serves NSE, BSE, NFO and BFO, whose token numbers can coincide.
        const tk = String(data?.tk);
        if (data?.t === 'dk' || data?.t === 'df') return this.dynamicDepthTokens.get(tk) === data.e;
        if (tk === this.INDEX_TOKEN) return data.e === 'NSE';
        if (tk === this.SENSEX_TOKEN) return data.e === 'BSE';
        if (tk === this.futToken) return data.e === 'NFO';
        return this.dynamicOptionTokens.get(tk) === data.e;
    }

    private emitTick(data: any): void {
        if (data.tk === this.INDEX_TOKEN) this.lastNiftyTickAt = Date.now();
        if (this.futToken && data.tk === this.futToken) {
            // A future update can carry only v/ap (no lp): it still moves the VWAP, so the usual "no lp, nothing new" guard is skipped for it.
            try { this.onFutTick(data); } catch (e) { Log.log('[PrismDataStream] fut tick failed:', e); }
            return;
        }
        // Depth feed updates ('df') are sparse - a tick carrying a fresh
        // tbq/tsq for a depth-tracked token doesn't always also carry 'lp',
        // so the usual "no lp, nothing new" short-circuit would silently
        // drop it. Relax the guard only for tokens actually depth-tracked.
        const isDepthTracked = this.dynamicDepthTokens.has(data.tk);
        if (!data.lp && !(isDepthTracked && (data.tbq !== undefined || data.tsq !== undefined))) return;
        try {
            if (data.tk === this.INDEX_TOKEN) {
                this.checkFutSilence();
                this.writeTick({ type: 'nifty', quote: NiftyQuote.fromAnt(data) });
            } else if (data.tk === this.SENSEX_TOKEN) {
                this.writeTick({ type: 'sensex', quote: SensexQuote.fromAnt(data) });
            } else if (this.dynamicOptionTokens.has(data.tk) || isDepthTracked) {
                this.writeTick({ type: 'option', quote: OptionQuote.fromAnt(data) });
            }
        } catch (e) {
            Log.log('[PrismDataStream] emitTick failed:', e);
        }
    }

    // Tick history (tickHistory): option tokens only. Index, SENSEX and the NIFTY future never get here; nothing in this call can throw into
    // the tick path or delay it (a push on a bounded array).
    private storeOptionTick(data: any): void {
        try {
            const exch = this.dynamicOptionTokens.get(data.tk) ?? this.dynamicDepthTokens.get(data.tk);
            if (!exch) return;
            getTickStore().record(fromPrismTick(data, exch, Date.now()));
        } catch (e) { /* the tick history never affects the feed */ }
    }

    private persistQuote(data: any): void {
        if (!data.lp || !configService.getConfig().settings?.logQuotes) return;
        try {
            if (data.tk === this.INDEX_TOKEN) {
                Mongo.getInstance()?.tryInsert(NiftyQuote.fromAnt(data));
            } else if (data.tk === this.SENSEX_TOKEN) {
                Mongo.getInstance()?.tryInsert(SensexQuote.fromAnt(data));
            } else if (this.dynamicOptionTokens.has(data.tk) || this.dynamicDepthTokens.has(data.tk)) {
                Mongo.getInstance()?.tryInsert(OptionQuote.fromAnt(data));
            }
        } catch (e) {
            Log.log('[PrismDataStream] Mongo insert failed:', e);
        }
    }

    async subscribeOption(token: string, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<void> {
        if (this.dynamicOptionTokens.has(token)) return;
        this.dynamicOptionTokens.set(token, exchange);
        this.ws?.subscribe([`${exchange}|${token}`]);
    }

    async unsubscribeOption(token: string, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<void> {
        if (!this.dynamicOptionTokens.has(token)) return;
        // Unsubscribe with the exchange it was actually subscribed under, not
        // whatever the caller passes this time - defensive, in case a caller
        // ever gets that wrong.
        const actualExchange = this.dynamicOptionTokens.get(token)!;
        this.dynamicOptionTokens.delete(token);
        this.ws?.unsubscribe([`${actualExchange}|${token}`]);
    }

    async subscribeOptionDepth(token: string, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<void> {
        if (this.dynamicDepthTokens.has(token)) return;
        this.dynamicDepthTokens.set(token, exchange);
        this.ws?.subscribeDepth([`${exchange}|${token}`]);
    }

    async unsubscribeOptionDepth(token: string, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<void> {
        if (!this.dynamicDepthTokens.has(token)) return;
        const actualExchange = this.dynamicDepthTokens.get(token)!;
        this.dynamicDepthTokens.delete(token);
        this.ws?.unsubscribeDepth([`${actualExchange}|${token}`]);
    }

    disconnect(): void {
        this.manualDisconnect = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        const ws = this.ws;
        this.ws = null;
        ws?.close();
        this.connected = false;
    }
}

export default PrismDataStream;
