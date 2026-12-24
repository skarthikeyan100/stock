import { markNotPlaced, isNotPlaced } from '../util/notPlaced';
import { brokerOrderAccepted } from '../util/brokerRetry';
import { createHash } from 'crypto';
import Log from '../util/Log';
import fs from 'fs';
import path from 'path';
// Use a separate axios instance to avoid Shoonya interceptors
import axiosModule from 'axios';
import { runOrderWrite } from '../util/brokerOrderQueue';
import { sleep } from '../util/sleep';
import { antOrderAveragePrices } from './tradeBook';
import AntContractMaster from './AntContractMaster';
import { SessionValidityCache } from '../util/SessionValidityCache';
import { markLoggedIn } from '../util/loginState';
import { buyPollMs, FillWaitBuy } from '../util/fillWait';

// One contract's figures for the Search & Buy panel (see ANT.getContractSnapshot). null = ANT returned no usable value.
export interface ContractSnapshot {
    ltp: number | null;
    open: number | null;
    high: number | null;
    low: number | null;
    vwap: number | null;
    volume: number | null;
    bid: number | null;
    ask: number | null;
    bidQty: number | null;
    askQty: number | null;
    oiCall: number | null;
    oiPut: number | null;
}
// Default per-call timeout for every ANT broker HTTP call (order placement,
// quotes, option chain, fill polling, etc). Applies automatically to every
// axios.get/axios.post made through the shared instance below - previously
// a hung connection to AliceBlue left the caller (a strategy awaiting an
// order placement, via OrderClient -> order process -> ANT) stuck forever
// with no error surfaced anywhere. 15s is generous headroom over
// AliceBlue's typical sub-second-to-a-few-second REST latency while still
// bounding the worst case. See docs/archive/plans/bugs/bug-09-no-timeout-broker-http-ipc.md.
export const ANT_HTTP_TIMEOUT_MS = 15000;
const axios = axiosModule.create({ timeout: ANT_HTTP_TIMEOUT_MS });
// Exported for testability only (see src/test/antHttpTimeout.test.ts) - not
// intended to be used as a general-purpose HTTP client outside this file.
export const antAxiosInstance = axios;

export type AntProduct = 'INTRADAY' | 'LONGTERM';

// An omitted price means MARKET on purpose; a price that IS given must be a usable LIMIT price. A 0/NaN/negative price used to
// fall through to MARKET silently, so a bad computed limit (e.g. a target-hit sell) became an unpriced market order.
function orderTypeFor(price: number | undefined): 'LIMIT' | 'MARKET' {
    if (price === undefined) return 'MARKET';
    // Nothing was sent: flagged so the exit re-price chain retries instead of treating the outcome as unknown.
    if (!Number.isFinite(price) || price <= 0) throw markNotPlaced(new Error(`ANT order refused: invalid limit price ${price}`));
    return 'LIMIT';
}

class ANT {
    private static instance: ANT;

    // ANT Configuration - Update these with your actual credentials
    private appKey = 'voMvjS7seC'; // Alice Blue App Key (from developer console)
    private apiSecret = 'U6LMFnm9ZWguxyiurcr37Jd9qCyHVTsu8ZSfZ3JR6mwShz8jk7g6kDRXFu595ZRt3oxFHAtc5CbTk51j4oNmbm0yXgkJQ7TLF72z'; // Alice Blue API Secret
    private tokenUrl = 'https://a3.aliceblueonline.com/open-api/od/v1/vendor/getUserDetails';
    private userSession: string | null = null;
    private userId: string | null = null;
    // Every ANT order this process has placed (all placement paths go through submitOrder): lets the non-platform-sell attribution
    // (bookkeeping.bookForeignSellShortfall) tell a platform order whose fill is not booked yet from a manual one.
    private placedOrderIds = new Set<string>();
    isOwnOrder(orderId: string): boolean { return this.placedOrderIds.has(String(orderId)); }
    private sessionFile = path.join(__dirname, '../../.ant_session.json');

    // AliceBlue's OHLC endpoint (getQuote/getQuotes) rate-limits (429) after
    // just 1-2 rapid sequential calls (confirmed live - see getQuotes'
    // comment). Both methods hit the same endpoint, so they share this gap
    // tracking rather than each having their own.
    private static readonly OHLC_MIN_GAP_MS = 1200;
    private static readonly OHLC_RETRY_DELAY_MS = 1500;
    private lastOhlcCallAt = 0;

    private ohlcChain: Promise<void> = Promise.resolve();

    private throttleOhlc(): Promise<void> {
        const slot = this.ohlcChain.then(async () => {
            const wait = this.lastOhlcCallAt + ANT.OHLC_MIN_GAP_MS - Date.now();
            if (wait > 0) await sleep(wait);
            this.lastOhlcCallAt = Date.now();
        });
        this.ohlcChain = slot.catch(() => undefined);
        return slot;
    }

    // Wait the server asked for on a 429 (Retry-After, seconds), capped. null if absent.
    static retryAfterMs(e: any, capMs = 30000): number | null {
        const raw = e?.response?.headers?.['retry-after'];
        const secs = Number(raw);
        if (!raw || !Number.isFinite(secs) || secs < 0) return null;
        return Math.min(secs * 1000, capMs);
    }

    // getQuote cache, keyed by `${exchange}:${token}`. Confirmed live
    // 2026-10-13: a single BulkPcrStrategy entry attempt calls getQuote
    // twice for the SAME contract ~1-2s apart (once in
    // antExecutor.estimateOptionPrice for sizing, once again in
    // antExecutor.enterPosition to price the limit order) - exactly the
    // "1-2 rapid sequential calls" pattern that trips AliceBlue's OHLC 429
    // (see OHLC_MIN_GAP_MS's comment above). throttleOhlc's 1200ms min-gap
    // only spaces those two calls out, it doesn't stop them from both firing -
    // caching the result for a few seconds removes the redundant second call
    // entirely instead of just surviving its rate-limit consequences. TTL is
    // short enough that a price several seconds later (e.g. a retried/
    // resting order) is still fetched fresh.
    private static readonly QUOTE_CACHE_TTL_MS = 5000;
    private quoteCache = new Map<string, { price: number; fetchedAt: number }>();
    private lastQuoteCacheSweepAt = 0;
    // ANT is a long-lived singleton (one process runs all day via `npm run
    // processes`), and distinct (exchange,token) pairs get queried as
    // strategies roll through different strikes/expiries over the day - so
    // entries that are overwritten only on re-query of the SAME key would
    // otherwise accumulate forever. Sweep out anything past its TTL every
    // time it's been a while since the last sweep, rather than adding a
    // separate timer.
    private sweepQuoteCache(): void {
        const now = Date.now();
        if (now - this.lastQuoteCacheSweepAt < ANT.QUOTE_CACHE_TTL_MS) return;
        this.lastQuoteCacheSweepAt = now;
        for (const [key, entry] of this.quoteCache) {
            if (now - entry.fetchedAt >= ANT.QUOTE_CACHE_TTL_MS) this.quoteCache.delete(key);
        }
    }

    private constructor() {
        this.loadSession();
    }

    static getInstance(): ANT {
        if (!ANT.instance) {
            ANT.instance = new ANT();
        }
        return ANT.instance;
    }

    private loadSession(): void {
        try {
            if (fs.existsSync(this.sessionFile)) {
                const data = JSON.parse(fs.readFileSync(this.sessionFile, 'utf-8'));
                if (data.userSession && this.isSessionStale(data.userSession)) {
                    Log.log('ANT session was issued on an earlier date - discarding, re-login required (/ant/login)');
                    fs.unlinkSync(this.sessionFile);
                    // Also drop the in-memory copy: a reload on a long-lived process must not keep
                    // using the expired token.
                    this.userSession = null;
                    this.userId = null;
                    return;
                }
                if (data.userSession) {
                    this.userSession = data.userSession;
                }
                if (data.userId) {
                    this.userId = data.userId;
                }
                Log.log('ANT session loaded from file');
            }
        } catch (e) {
            Log.log('Failed to load ANT session:', e);
        }
    }

    // AliceBlue invalidates the session server-side once the calendar day it
    // was issued on has passed, regardless of the JWT's own (much later) exp
    // claim - confirmed live: a session issued Fri got a 401 from createWsSess
    // the following Mon despite exp claiming validity into the next month. So
    // staleness is judged by the JWT's iat date vs today, not by exp.
    private isSessionStale(token: string): boolean {
        try {
            const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf-8'));
            if (!payload.iat) return false;
            const issuedDate = new Date(payload.iat * 1000);
            return issuedDate.toDateString() !== new Date().toDateString();
        } catch (e) {
            Log.log('Failed to check ANT session staleness:', e);
            return false;
        }
    }

    private saveSession(): void {
        try {
            fs.writeFileSync(
                this.sessionFile,
                JSON.stringify({ userSession: this.userSession, userId: this.userId }),
                { mode: 0o600 }
            );
            Log.log('ANT session saved');
        } catch (e) {
            Log.log('Failed to save ANT session:', e);
        }
    }

    getAuthorizationUrl(): string {
        const url = `https://ant.aliceblueonline.com/?appcode=${encodeURIComponent(this.appKey)}`;
        Log.log('Generated ANT Authorization URL:', url);
        return url;
    }

    async exchangeAuthCodeForToken(userId: string, authCode: string): Promise<{ userSession: string }> {
        try {
            Log.log('=== ANT Token Exchange Starting ===');
            Log.log('userId:', userId);
            Log.log('authCode:', authCode.substring(0, 20) + '...');

            // Step 1: Compute checksum
            Log.log('\n--- Step 1: Computing checksum ---');
            const checksumInput = userId + authCode + this.apiSecret;
            const checksum = createHash('sha256')
                .update(checksumInput)
                .digest('hex');
            Log.log('✓ Checksum computed:', checksum.substring(0, 20) + '...');

            // Step 2: Exchange for userSession
            Log.log('\n--- Step 2: Exchanging authCode for userSession ---');
            Log.log('POST:', this.tokenUrl);

            const tokenResp = await axios.post(
                this.tokenUrl,
                { checkSum: checksum },
                { headers: { 'Content-Type': 'application/json' } }
            );

            Log.log('Response status:', tokenResp.status);
            Log.log('Response data: userSession', tokenResp.data?.userSession ? '(received)' : '(missing)', 'status', tokenResp.data?.stat ?? tokenResp.data?.status);

            const newSession = tokenResp.data?.userSession;
            if (!newSession) {
                // A failed exchange must leave the existing session/userId untouched.
                throw new Error(`Failed to get userSession. Response: ${JSON.stringify(tokenResp.data)}`);
            }
            this.userSession = newSession;
            this.userId = userId;

            this.saveSession();
            markLoggedIn('ant');

            Log.log('✓ Step 2 Success: userSession obtained');
            Log.log('\n=== ANT Token Exchange Successful! ===\n');

            return {
                userSession: this.userSession
            };
        } catch (e: any) {
            Log.log('\n❌ ANT Token Exchange Failed!');
            Log.log('Error message:', e.message);
            Log.log('Error status:', e.response?.status);
            Log.log('Error data:', e.response?.data);

            let errorMsg = 'Unknown error';
            if (e.response) {
                errorMsg = e.response.data?.emsg || e.response.data?.error || e.message;
            } else if (e.request) {
                errorMsg = `No response from server: ${e.message}`;
            } else {
                errorMsg = e.message;
            }

            throw new Error(`ANT token exchange failed: ${errorMsg}`);
        }
    }

    // Public re-read hook: called after a fresh OAuth login completes in a different
    // process (frontend), so this already-running singleton (e.g. in `data`) picks
    // up the new token without a restart. Mirrors Kite.ts's reloadSession.
    reloadSession(): void {
        this.loadSession();
    }

    getUserSession(): string | null {
        return this.userSession;
    }

    // No dedicated lightweight "am I logged in" endpoint exists for ANT the
    // way Kite.hasValidSession has getProfile() - mirrors that same
    // pattern (a cheap authenticated call, fail closed on any error) using
    // getPositions() instead. Added for BrokerExecutor parity - not
    // previously called anywhere, so its actual behavior against a real
    // stale/valid session is unverified. See ToDo.md.
    private sessionValidity = new SessionValidityCache();

    async hasValidSession(): Promise<boolean> {
        if (!this.userSession) return false;
        if (this.sessionValidity.isValid(this.userSession)) return true;
        try {
            // strict: a 200 carrying an error envelope (expired/invalid session) must not read as valid.
            await this.getPositions({ strict: true });
            this.sessionValidity.markValid(this.userSession);
            return true;
        } catch {
            this.sessionValidity.invalidate();
            return false;
        }
    }

    getUserId(): string | null {
        return this.userId;
    }







    // ANT answers an empty book with a non-Ok envelope instead of an empty list. Only an exact status + message pair is a definitive empty
    // book; every other non-Ok reply (an expired/invalid session, EC915 "Failed to retrieve the order book", EC997, ...) stays a failure.
    // Seen in the live logs: positions EC920 "Error: No positions found for this user." and trades EC926 "No trades found for this user.".
    // EC926 on positions was accepted before EC920 was seen and stays accepted.
    private static isEmptyPositions(data: any): boolean {
        const message = String(data?.message ?? '');
        return (data?.status === 'EC920' && /No positions found/i.test(message))
            || (data?.status === 'EC926' && /No (positions|trades) found/i.test(message));
    }

    // strict=true: a non-Ok envelope throws instead of returning [] (only the EC926 "No trades found" reply is a definitive empty book).
    async getTrades(opts?: { strict?: boolean }): Promise<any[]> {
        try {
            if (!this.userSession) {
                throw new Error('No active session. Please login first.');
            }
            Log.log('Fetching ANT trades...');

            const tradesResp = await axios.get(
                'https://a3.aliceblueonline.com/open-api/od/v1/orders/trades',
                { headers: { 'Authorization': `Bearer ${this.userSession}` } }
            );

            Log.log('ANT Trades response:', tradesResp.data?.status);
            if (tradesResp.data?.status === 'Ok' && tradesResp.data?.result) {
                return tradesResp.data.result;
            }
            if (opts?.strict && !(tradesResp.data?.status === 'EC926' && /No (positions|trades) found/i.test(String(tradesResp.data?.message ?? '')))) {
                throw new Error(`ANT trades not Ok: ${JSON.stringify(tradesResp.data).slice(0, 200)}`);
            }
            return [];
        } catch (e: any) {
            Log.log('Error fetching ANT trades:', e.message);
            // Rethrow (was previously swallowed into an empty array) - an
            // absent/expired session must not look identical to "genuinely no
            // trades today". Callers (the /ant/trades route, and anything
            // that later depends on this as a live session probe) need the
            // failure to actually surface. Mirrors getPositions() below and
            // Kite.getPositions()'s existing throw-on-failure pattern.
            throw new Error(`Failed to fetch trades: ${e.message}`);
        }
    }

    // strict=true: a non-Ok envelope throws instead of returning [], for callers (the
    // unverifiable-order give-up path) that would otherwise read "couldn't fetch" as "no positions".
    async getPositions(opts?: { strict?: boolean }): Promise<any> {
        try {
            if (!this.userSession) {
                throw new Error('No active session. Please login first.');
            }
            Log.log('Fetching ANT positions...');

            const posResp = await axios.get(
                'https://a3.aliceblueonline.com/open-api/od/v1/positions',
                { headers: { 'Authorization': `Bearer ${this.userSession}` } }
            );

            Log.log('ANT Positions response:', posResp.data?.status);
            if (posResp.data?.status === 'Ok' && posResp.data?.result) {
                return posResp.data.result;
            }
            if (ANT.isEmptyPositions(posResp.data)) {
                return []; // definitive "no positions" (a flat account), not a failure
            }
            if (opts?.strict) {
                throw new Error(`ANT positions not Ok: ${JSON.stringify(posResp.data).slice(0, 200)}`);
            }
            return [];
        } catch (e: any) {
            Log.log('Error fetching ANT positions:', e.message);
            // Rethrow (was previously swallowed into an empty array) - see
            // getTrades()'s comment above for why. Also relied on by
            // bookkeeping.loadOpenTradesFromBroker's own try/catch, which
            // otherwise silently never fires on a real session failure.
            throw new Error(`Failed to fetch positions: ${e.message}`);
        }
    }

    private authHeader() {
        if (!this.userSession) {
            throw new Error('No active session. Please login first.');
        }
        return { Authorization: `Bearer ${this.userSession}` };
    }

    // Shared by getQuote/getQuotes - both hit this same endpoint, so the
    // throttle gap and the one-retry-on-429 policy are centralized here
    // rather than duplicated in each. A 429 is retried exactly once after
    // OHLC_RETRY_DELAY_MS; any other failure (or a second 429) propagates to
    // the caller, which already has its own fail-safe (see antExecutor.ts's
    // safeAntQuote, which retries 429s itself and returns 0 for any other failure).
    // The only 429 retry layer for OHLC quotes. Each retry waits max(Retry-After capped at 3s,
    // that retry's delay). Default [1500] = one retry after 1.5s. Callers choose their own schedule
    // via getQuote's retryDelaysMs (entry sizing uses a longer one, exits a shorter one).
    private async postOhlc(payload: { exchange: string; token: string }[], retryDelaysMs: number[] = [ANT.OHLC_RETRY_DELAY_MS]): Promise<any> {
        let lastErr: any = null;
        for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
            if (attempt > 0) {
                const waitMs = Math.max(ANT.retryAfterMs(lastErr, 3000) ?? 0, retryDelaysMs[attempt - 1]);
                Log.log(`[ANT] OHLC endpoint rate-limited (429), retry ${attempt}/${retryDelaysMs.length} in ${waitMs}ms`);
                await sleep(waitMs);
            }
            await this.throttleOhlc();
            try {
                return await axios.post(
                    'https://a3.aliceblueonline.com/open-api/od/ChartAPIService/chart/get/multi/ohlc',
                    payload,
                    { headers: { ...this.authHeader(), 'Content-Type': 'application/json' } }
                );
            } catch (e: any) {
                if (e?.response?.status !== 429) throw e;
                lastErr = e;
            }
        }
        throw lastErr ?? new Error(`ANT OHLC: no attempt made for ${payload.map((x) => x.token).join(',')}`);
    }

    // Live LTP for a specific instrument - needed because ANT rejects MARKET
    // orders for Bracket Orders (confirmed live: "Market orders are not
    // allowed"), so a BO entry needs a LIMIT price computed from the current
    // quote. Short-TTL cached by default (see quoteCache's comment) so
    // repeated calls for the same contract within one entry attempt collapse
    // to one HTTP call instead of tripping AliceBlue's OHLC rate limit.
    //
    // skipCache=true forces a fresh fetch - needed by any caller that must
    // detect real price movement rather than reuse a recent snapshot, e.g.
    // kiteExecutor.ts's drift-cancel poll, which deliberately bypassed
    // getMarketableKitePrice's own now-removed cache for exactly this
    // reason before this method grew its own cache.
    async getQuote(exchange: string, token: string, opts?: { skipCache?: boolean; retryDelaysMs?: number[] }): Promise<number> {
        this.sweepQuoteCache();
        const key = `${exchange}:${token}`;
        if (!opts?.skipCache) {
            const cached = this.quoteCache.get(key);
            if (cached && Date.now() - cached.fetchedAt < ANT.QUOTE_CACHE_TTL_MS) return cached.price;
        }

        const resp = await this.postOhlc([{ exchange, token }], opts?.retryDelaysMs);
        const ltp = resp.data?.result?.[0]?.ltp;
        if (ltp == null) {
            throw new Error(`ANT getQuote failed for ${exchange}|${token}: ${JSON.stringify(resp.data)}`);
        }
        const price = Number(ltp);
        // Throws on a zero or non-numeric LTP. Callers must treat that as "no usable price": a 0 or NaN
        // limit price would be sent to the broker. (kiteExecutor's getMarketableKitePrice and the drift
        // getLtp used to receive 0 here; they now receive this exception and fail the order.)
        if (!(price > 0)) throw new Error(`ANT getQuote unusable ltp for ${exchange}|${token}: ${JSON.stringify(ltp)}`);
        // Only cache a usable price: a cached 0 would be re-served to every caller for the
        // whole TTL, including the retries meant to get past it.
        this.quoteCache.set(key, { price, fetchedAt: Date.now() });
        return price;
    }

    // Batched sibling of getQuote - same endpoint, but sends every requested
    // (exchange, token) pair in one call instead of one call each. AliceBlue's
    // OHLC endpoint rate-limits (429) after just 1-2 rapid sequential single
    // calls (confirmed live) - a strike-range walk that checks several
    // candidates' premiums must batch them into one request instead of
    // looping getQuote(), or most candidates silently read as "no data".
    // Matched by the response's own `tk` field - order isn't guaranteed.
    async getQuotes(requests: { exchange: string; token: string }[]): Promise<Map<string, number>> {
        if (requests.length === 0) return new Map();
        const resp = await this.postOhlc(requests.map((r) => ({ exchange: r.exchange, token: r.token })));
        const map = new Map<string, number>();
        for (const row of resp.data?.result ?? []) {
            // Same "no usable price" guard as getQuote: never hand back 0/NaN as a price.
            const ltp = Number(row?.ltp);
            if (row?.tk != null && ltp > 0) map.set(String(row.tk), ltp);
        }
        return map;
    }

    // Batched today's-open + previous-close fetch - same OHLC endpoint as
    // getQuotes (confirmed live 2026-10-16: the raw response already carries
    // `open` and `close` per row alongside `ltp`/`tk` - `close` here is
    // confirmed to be the PREVIOUS trading day's close, not a running
    // intraday value, by live inspection: e.g. RELIANCE returned
    // ltp=open=1198.6 with close=1215 while NIFTY was still trading near its
    // own open, i.e. `close` sat apart from the live ltp/open pair exactly as
    // a fixed prior-day anchor would). A separate method from getQuotes
    // rather than extending its return shape, so existing callers (option
    // premium lookups, which only ever need ltp) are unaffected. Used by
    // TopStockOptionsOpeningGapStrategy to compute each stock's own gap %
    // directly from ANT instead of the external Chartink/Yahoo screener.
    async getOpenAndPrevClose(requests: { exchange: string; token: string }[]): Promise<Map<string, { open: number; prevClose: number }>> {
        if (requests.length === 0) return new Map();
        const resp = await this.postOhlc(requests.map((r) => ({ exchange: r.exchange, token: r.token })));
        const map = new Map<string, { open: number; prevClose: number }>();
        for (const row of resp.data?.result ?? []) {
            if (row?.tk == null || row?.open == null || row?.close == null) continue;
            const open = Number(row.open);
            const prevClose = Number(row.close);
            if (!(open > 0) || !(prevClose > 0)) continue; // same "no usable price" guard as getQuote
            map.set(String(row.tk), { open, prevClose });
        }
        return map;
    }

    // Per-scrip quote via AliceBlue's older ScripDetails endpoint (different
    // host/API family from the OHLC endpoint above, and a different auth
    // header shape - "Bearer <USERID> <userSession>" rather than just
    // "Bearer <userSession>"). Confirmed live to return real LTP for a token
    // that the OHLC endpoint's postOhlc/getQuote returned `result: [null]`
    // for post-market-close, so this is used as the post-close fallback
    // instead of getQuote (see GapScreenerOptionQuoteEod.ts) - not used
    // during live market hours, where getQuote/getQuotes (used for BO limit
    // pricing and strike-range walks) are unaffected and already proven.
    private async fetchScripDetails(exchange: string, token: string): Promise<any> {
        if (!this.userSession || !this.userId) {
            throw new Error('No active session. Please login first.');
        }
        const resp = await axios.post(
            'https://ant.aliceblueonline.com/rest/AliceBlueAPIService/api/ScripDetails/getScripQuoteDetails',
            { exch: exchange, symbol: String(token) },
            {
                headers: {
                    'X-SAS-Version': '2.0',
                    Authorization: `Bearer ${this.userId.toUpperCase()} ${this.userSession}`,
                },
            }
        );
        return resp.data;
    }

    async getScripQuote(exchange: string, token: string): Promise<number> {
        const data = await this.fetchScripDetails(exchange, token);
        const ltp = Number(data?.LTP);
        if (data?.LTP == null || !(ltp > 0)) {
            throw new Error(`ANT getScripQuote failed for ${exchange}|${token}: ${JSON.stringify(data)}`);
        }
        return ltp;
    }

    // Live (uncached) ScripDetails quote with the best bid/ask, for pricing marketable limits. getQuote's OHLC
    // endpoint ran a minute or more behind on a fast expiry-day option (54 quoted vs a 65 ask on 2026-10-19),
    // so a limit priced off it never reached the ask. bid/ask are 0 when a side is empty or the market is closed.
    async getLiveQuote(exchange: string, token: string): Promise<{ ltp: number; bid: number; ask: number }> {
        const data = await this.fetchScripDetails(exchange, token);
        const ltp = Number(data?.LTP);
        if (!(ltp > 0)) {
            throw new Error(`ANT getLiveQuote unusable LTP for ${exchange}|${token}: ${JSON.stringify(data).slice(0, 200)}`);
        }
        const bid = Number(data?.BRate);
        const ask = Number(data?.SRate);
        return { ltp, bid: bid > 0 ? bid : 0, ask: ask > 0 ? ask : 0 };
    }

    // Figures for the Search & Buy panel on a selected contract, from two ANT calls: ScripDetails for the selected token (LTP, day
    // open/high/low, best bid/ask price and quantity, VWAP, volume) and one OHLC call for both legs of the strike (open interest of the
    // CE and the PE). Every field is null when ANT did not return a usable value - never 0 or NaN. An OHLC failure leaves only the OI
    // null; the ScripDetails figures still come back. The OHLC `close` is not used: it is not a stable previous close on live data.
    // BQty/SQty are the top-of-book bid/ask quantities, not the day's total buy/sell quantity (ScripDetails' TotalBuy/TotalSell equal the
    // traded volume on live data, so they are not used).
    async getContractSnapshot(exchange: string, selectedToken: string, ceToken: string, peToken: string): Promise<ContractSnapshot> {
        const positive = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
        const nonNegative = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
        const snap: ContractSnapshot = {
            ltp: null, open: null, high: null, low: null, vwap: null, volume: null,
            bid: null, ask: null, bidQty: null, askQty: null, oiCall: null, oiPut: null,
        };
        const data = await this.fetchScripDetails(exchange, selectedToken);
        snap.ltp = positive(data?.LTP);
        snap.open = positive(data?.openPrice);
        snap.high = positive(data?.High);
        snap.low = positive(data?.Low);
        snap.vwap = positive(data?.vwapAveragePrice);
        snap.volume = nonNegative(data?.TradeVolume);
        snap.bid = positive(data?.BRate);
        snap.ask = positive(data?.SRate);
        snap.bidQty = positive(data?.BQty);
        snap.askQty = positive(data?.SQty);
        try {
            const resp = await this.postOhlc([{ exchange, token: ceToken }, { exchange, token: peToken }]);
            for (const row of resp.data?.result ?? []) {
                const tk = String(row?.tk);
                if (tk === String(ceToken)) snap.oiCall = nonNegative(row.oi);
                if (tk === String(peToken)) snap.oiPut = nonNegative(row.oi);
            }
        } catch (e) {
            Log.log(`[ANT] getContractSnapshot OHLC for ${exchange}|${ceToken},${peToken} failed; OI left null: ${(e as Error).message}`);
        }
        return snap;
    }

    // Shared by getOptionChainPCR/getOptionChain - both need the same
    // nearest-expiry option chain raw rows (v2, obrest/optionChain). Field
    // shape confirmed live: getUnderlyingExp -> result[0].underlying_expiry[]
    // (nearest-first); getOptionChain -> result[0].data[] of
    // {strikeprice, CE:{ltp,oi,token,tradingsymbol,...}, PE:{...}}. This
    // endpoint is on a separate rate-limit bucket from the OHLC endpoint
    // (getQuote/getQuotes/postOhlc) - confirmed live, no 429s seen here even
    // when the OHLC endpoint was rate-limiting on a single call.
    private async fetchOptionChainRows(underlying: string, skipNearestExpiryDay?: boolean): Promise<any[]> {
        const chainExch = underlying === 'SENSEX' ? 'bse_fo' : 'nse_fo';
        const expResp = await axios.post(
            'https://a3.aliceblueonline.com/obrest/optionChain/getUnderlyingExp',
            { underlying, exch: chainExch },
            { headers: { ...this.authHeader(), 'Content-Type': 'application/json' } }
        );
        // Nearest expiry, or the next one when a skip setting applies (expiry day / eve): the same index the contract masters resolve, so the
        // chain's tokens and premiums are for the contract the order will actually be on.
        let offset = 0;
        try { offset = AntContractMaster.getInstance().nearestExpiryIndex(underlying, underlying === 'SENSEX' ? 'BFO' : 'NFO', skipNearestExpiryDay); } catch { /* master unreadable: nearest */ }
        const expiries = expResp.data?.result?.[0]?.underlying_expiry;
        const expiry = expiries?.[offset] ?? expiries?.[0];
        if (!expiry) {
            throw new Error(`ANT option chain: no expiry for ${underlying}: ${JSON.stringify(expResp.data)}`);
        }

        const chainResp = await axios.post(
            'https://a3.aliceblueonline.com/obrest/optionChain/getOptionChain',
            { underlying, expiry, interval: 5, exch: chainExch },
            { headers: { ...this.authHeader(), 'Content-Type': 'application/json' } }
        );
        return chainResp.data?.result?.[0]?.data ?? [];
    }

    // Put-Call Ratio from the option chain - summed over strikes within
    // `window` points of `spot`.
    async getOptionChainPCR(underlying: string, spot: number, window: number): Promise<number> {
        const rows = await this.fetchOptionChainRows(underlying);
        let ceOi = 0;
        let peOi = 0;
        for (const row of rows) {
            const strike = Number(row.strikeprice);
            if (Math.abs(strike - spot) > window) continue;
            ceOi += Number(row.CE?.oi ?? 0);
            peOi += Number(row.PE?.oi ?? 0);
        }
        if (ceOi === 0) {
            throw new Error(`ANT getOptionChainPCR: no CE OI in +/-${window} window around ${spot}`);
        }
        const pcr = peOi / ceOi;
        Log.log(`[ANT] getOptionChainPCR ${underlying}: spot=${spot} window=${window} ceOi=${ceOi} peOi=${peOi} pcr=${pcr.toFixed(4)}`);
        return pcr;
    }

    // Per-strike CE/PE token + live LTP for every strike in the nearest
    // expiry's chain - lets a caller price/resolve several candidate strikes
    // from a single pair of requests, without ever touching the fragile OHLC
    // endpoint (see antExecutor.ts's estimateOptionPricesBatch, its
    // motivating caller).
    async getOptionChain(underlying: string, skipNearestExpiryDay?: boolean): Promise<Array<{
        strike: number;
        ce: { ltp: number; token: string; tradingsymbol: string };
        pe: { ltp: number; token: string; tradingsymbol: string };
    }>> {
        const rows = await this.fetchOptionChainRows(underlying, skipNearestExpiryDay);
        return rows
            .filter((row) => row?.CE != null && row?.PE != null)
            .map((row) => ({
                strike: Number(row.strikeprice),
                ce: { ltp: Number(row.CE.ltp), token: String(row.CE.token), tradingsymbol: String(row.CE.tradingsymbol) },
                pe: { ltp: Number(row.PE.ltp), token: String(row.PE.token), tradingsymbol: String(row.PE.tradingsymbol) },
            }))
            .sort((a, b) => a.strike - b.strike);
    }

    // ORDER PLACEMENT — AliceBlue's own documentation disagrees with itself on
    // field names for these endpoints (productdocumentation/orders%20Management
    // shows a single-object body with target/stopLoss/trailingStopLoss; the
    // downloadable Postman collection shows an array-wrapped body with
    // targetLegPrice/slLegPrice). The shape below follows the Postman
    // collection (more likely to reflect what's actually accepted, since it's
    // meant to be run as-is) but has NOT been verified against a live
    // response. Log the raw request/response on the first real call and
    // correct field names here if the broker rejects the shape.

    // Single submission path for placeOrder/placeBracketOrder/placeCoverOrder. The order
    // endpoint has no idempotency key, so a transport failure with NO HTTP response (e.g. the 15s
    // timeout) is ambiguous: the broker may well have accepted the order. It is tagged
    // `ambiguousPlacement` and must NOT be blindly retried by callers - verify against the
    // order/trade book first. This method itself never retries a placement.
    private async submitOrder(label: string, body: any[], untracked = false): Promise<{ orderNo: string }> {
        Log.log(`[ANT] ${label} request:`, JSON.stringify(body));
        let resp;
        const headers = { ...this.authHeader(), 'Content-Type': 'application/json' }; // throws (not ambiguous) with no session
        try {
            resp = await runOrderWrite('ant', `${label} ${body[0]?.instrumentId ?? ''}`, () => axios.post(
                'https://a3.aliceblueonline.com/open-api/od/v1/orders/placeorder',
                body,
                { headers }
            ));
        } catch (e: any) {
            if (isNotPlaced(e)) throw e; // the queue refused it (waited too long): nothing was sent - keep the definite-refusal flag
            if (!e?.response) {
                // orderMayBeLive makes the order process tag the failure [ORDER_MAY_BE_LIVE], so a strategy never frees the slot and re-buys.
                throw Object.assign(
                    new Error(`ANT ${label} outcome UNKNOWN (no response: ${e?.message ?? e}) - the order may have been placed; verify before retrying`),
                    { ambiguousPlacement: true, orderMayBeLive: true }
                );
            }
            const status = Number(e.response.status);
            if (status >= 400 && status < 500) {
                if (e.response.data) e.message = `${e.message}: ${JSON.stringify(e.response.data)}`; // the broker's reason: callers act on it (insufficient funds)
                throw markNotPlaced(e); // the broker answered with a rejection: nothing was placed
            }
            throw Object.assign(e, { ambiguousPlacement: true, orderMayBeLive: true }); // a 5xx may still have reached the matching engine
        }
        Log.log(`[ANT] ${label} response:`, JSON.stringify(resp.data));
        // Confirmed live: the field is brokerOrderId, not orderNo (AliceBlue's
        // own doc pages disagreed here too).
        const orderNo = resp.data?.result?.[0]?.brokerOrderId;
        if (!orderNo) {
            throw markNotPlaced(new Error(`ANT ${label} failed: ${JSON.stringify(resp.data)}`)); // the broker replied without an order id: nothing was placed
        }
        brokerOrderAccepted('ant');
        if (!untracked) this.placedOrderIds.add(String(orderNo));
        return { orderNo };
    }

    async placeOrder(params: {
        exchange: 'NFO' | 'BFO';
        instrumentId: string;
        tradingSymbol: string;
        quantity: number;
        transactionType: 'BUY' | 'SELL';
        price?: number; // omitted => MARKET; any given price must be a finite positive LIMIT price (0/NaN throws)
        marketProtectionPercent?: string; // only meaningful when price is omitted (MARKET)
        product: AntProduct; // required: an exit must name the position's own product. LONGTERM = carry-forward (NRML); INTRADAY is squared off by the broker at ~3:20pm
    }): Promise<{ orderNo: string }> {
        const body = [{
            exchange: params.exchange,
            instrumentId: params.instrumentId,
            tradingSymbol: params.tradingSymbol,
            transactionType: params.transactionType,
            quantity: params.quantity,
            product: params.product,
            orderType: orderTypeFor(params.price),
            price: params.price ?? 0,
            orderComplexity: 'REGULAR',
            validity: 'DAY',
            ...(params.marketProtectionPercent && params.price === undefined ? { marketProtectionPercent: params.marketProtectionPercent } : {}),
        }];
        return this.submitOrder('placeOrder', body);
    }

    // Equity delivery (NSE cash) order for scripts/momentum-amo.js; amo=true sends orderComplexity 'AMO' (after-market order). NOT yet verified
    // against a live AliceBlue response: tradingSymbol '<SYMBOL>-EQ', product 'LONGTERM' (delivery) and complexity 'AMO' follow placeOrder's
    // field names - check the logged request/response of the first live order and correct here if the broker rejects them.
    async placeEquityOrder(params: {
        instrumentId: string;
        tradingSymbol: string;
        quantity: number;
        transactionType: 'BUY' | 'SELL';
        price?: number; // omitted => MARKET
        amo: boolean;
    }): Promise<{ orderNo: string }> {
        const body = [{
            exchange: 'NSE',
            instrumentId: params.instrumentId,
            tradingSymbol: params.tradingSymbol,
            transactionType: params.transactionType,
            quantity: params.quantity,
            product: 'LONGTERM',
            orderType: orderTypeFor(params.price),
            price: params.price ?? 0,
            orderComplexity: params.amo ? 'AMO' : 'REGULAR',
            validity: 'DAY',
        }];
        return this.submitOrder('placeEquityOrder', body);
    }

    // NOTE ON targetLegPrice/slLegPrice: unlike Kite's GTT (placed AFTER
    // entry, once the fill price is known, with absolute trigger prices), a
    // Bracket Order on ANT IS the entry order itself - the fill price isn't
    // known yet when this is called, so absolute leg prices can't be computed
    // up front. These are passed through as POINT OFFSETS from the eventual
    // fill (matching this codebase's existing targetPoints/stopLossPoints
    // convention, and Kite's old pre-2021 Kite BO API, which used the same
    // point-offset convention for its squareoff/stoploss fields) - NOT
    // verified against a live AliceBlue response yet. Confirm on first real
    // use; if AliceBlue actually expects absolute prices here, this will
    // reject or silently mis-bracket the position.
    async placeBracketOrder(params: {
        exchange: 'NFO' | 'BFO';
        instrumentId: string;
        tradingSymbol: string;
        quantity: number;
        transactionType: 'BUY' | 'SELL';
        price?: number; // omitted => MARKET entry; any given price must be a finite positive LIMIT price
        targetPoints: number;
        stopLossPoints: number;
        // Placed and forgotten: nothing of it is booked, so the id is not an "own order". Its exit legs get ids of the broker's own, so the books
        // checks would count the entry buy without the sells (a realizedGap, or a manual sell attributed against it).
        untracked?: boolean;
    }): Promise<{ orderNo: string }> {
        const body = [{
            exchange: params.exchange,
            instrumentId: params.instrumentId,
            tradingSymbol: params.tradingSymbol,
            transactionType: params.transactionType,
            quantity: params.quantity,
            product: 'INTRADAY',
            orderType: orderTypeFor(params.price),
            price: params.price ?? 0,
            orderComplexity: 'BO',
            validity: 'DAY',
            targetLegPrice: params.targetPoints,
            slLegPrice: params.stopLossPoints,
        }];
        return this.submitOrder('placeBracketOrder', body, params.untracked);
    }

    // Same unverified-against-a-live-response caveat as placeBracketOrder
    // above: orderComplexity 'CO' and slLegPrice as a point-offset are
    // inferred from AliceBlue's BO shape, not confirmed live. Confirm on
    // first real use (see the gap-screener cover-order plan's verification
    // section). A cover order carries only a stop-loss leg, no target leg.
    async placeCoverOrder(params: {
        exchange: 'NFO' | 'BFO';
        instrumentId: string;
        tradingSymbol: string;
        quantity: number;
        transactionType: 'BUY' | 'SELL';
        price?: number; // omitted => MARKET entry; any given price must be a finite positive LIMIT price
        stopLossPoints: number;
    }): Promise<{ orderNo: string }> {
        const body = [{
            exchange: params.exchange,
            instrumentId: params.instrumentId,
            tradingSymbol: params.tradingSymbol,
            transactionType: params.transactionType,
            quantity: params.quantity,
            product: 'INTRADAY',
            orderType: orderTypeFor(params.price),
            price: params.price ?? 0,
            orderComplexity: 'CO',
            validity: 'DAY',
            slLegPrice: params.stopLossPoints,
        }];
        return this.submitOrder('placeCoverOrder', body);
    }

    // Closes BOTH legs of a live BO/CO position - distinct from cancelOrder,
    // which only cancels a pending/unfilled order.
    async exitBracketOrder(orderNo: string, orderComplexity: 'BO' | 'CO' = 'BO'): Promise<void> {
        const body = [{ orderNo, orderComplexity }];
        Log.log('[ANT] exitBracketOrder request:', JSON.stringify(body));
        const headers = { ...this.authHeader(), 'Content-Type': 'application/json' };
        const resp = await runOrderWrite('ant', `exitBracketOrder ${orderNo}`, () => axios.post(
            'https://a3.aliceblueonline.com/open-api/od/v1/orders/exit/sno',
            body,
            { headers }
        ));
        Log.log('[ANT] exitBracketOrder response:', JSON.stringify(resp.data));
        if (resp.data?.status !== 'Ok') {
            throw new Error(`ANT exitBracketOrder failed: ${JSON.stringify(resp.data)}`);
        }
    }

    // Changes the limit price of a resting regular day order (lock profits). Body as in ANT's Modify Order documentation; `quantity` is the
    // order's total quantity.
    async modifyOrder(orderNo: string, quantity: number, price: number): Promise<void> {
        const body = { brokerOrderId: orderNo, quantity, orderType: 'LIMIT', price, validity: 'DAY', disclosedQuantity: 0 };
        const headers = { ...this.authHeader(), 'Content-Type': 'application/json' };
        Log.log('[ANT] modifyOrder request:', JSON.stringify(body));
        const resp = await runOrderWrite('ant', `modifyOrder ${orderNo}`, () => axios.post(
            'https://a3.aliceblueonline.com/open-api/od/v1/orders/modify',
            body,
            { headers }
        ));
        Log.log('[ANT] modifyOrder response:', JSON.stringify(resp.data));
        if (resp.data?.status !== 'Ok') {
            throw new Error(`ANT modifyOrder failed: ${JSON.stringify(resp.data)}`);
        }
    }

    async cancelOrder(orderNo: string): Promise<void> {
        const body = { brokerOrderId: orderNo };
        const headers = { ...this.authHeader(), 'Content-Type': 'application/json' };
        const resp = await runOrderWrite('ant', `cancelOrder ${orderNo}`, () => axios.post(
            'https://a3.aliceblueonline.com/open-api/od/v1/orders/cancel',
            body,
            { headers }
        ));
        if (resp.data?.status !== 'Ok') {
            throw new Error(`ANT cancelOrder failed: ${JSON.stringify(resp.data)}`);
        }
    }

    // A terminal-rejected/cancelled record's orderStatus string, per
    // AliceBlue's REST orders/history endpoint. Confirmed live 2026-10-13:
    // a broker-side cancel comes back spelled 'CANCELED' (one L, American
    // spelling) - NOT 'CANCELLED' - so matching only the two-L spelling let
    // a genuinely cancelled order keep reading as PENDING forever (both
    // getFillPrice and getOrderStatus below looped/timed out instead of
    // recognizing the terminal state). Matches both spellings defensively.
    // Not private: AntOrderNotifyStream.ts's push-feed handler needs the same
    // check and must not duplicate it inline - a future third spelling fixed
    // here only would otherwise silently miss that file.
    static isTerminalRejectOrCancel(status: string): boolean {
        return status === 'REJECTED' || status === 'CANCELLED' || status === 'CANCELED';
    }

    // Canonicalizes whatever spelling AliceBlue used to the one every
    // downstream caller already checks for ('CANCELLED', two Ls) - so
    // getOrderStatus's caller (pendingAntLimitOrders.ts) doesn't also need
    // to know about the 'CANCELED' variant. REJECTED passes through as-is.
    private static canonicalStatus(status: string): string {
        return status === 'CANCELED' ? 'CANCELLED' : status;
    }

    // Polls order history until the order is COMPLETE (or REJECTED/CANCELED),
    // mirroring Kite.getFillPrice's poll/timeout shape. Confirmed live:
    // `result` is an array of order-state-transition records (PENDING/OPEN/
    // COMPLETE/...), NOT chronologically ordered (COMPLETE was observed first
    // in one response) - so every record must be scanned for a terminal
    // status rather than trusting array position. Fill price field is
    // `averageTradedPrice` (confirmed live), populated only on the COMPLETE
    // record.
    // `buy`: a buy's wait (fillWait.BUY_FILL_WAIT): polled until `until` (maxAttempts is ignored), the interval growing after a minute; no
    // poll failure ends the wait early, only a terminal order status does. `pause` waits between two polls and returns the price when the
    // order-notify push reports the fill meanwhile.
    async getFillPrice(orderNo: string, maxAttempts = 12, intervalMs = 5000, buy?: FillWaitBuy): Promise<number> {
        // Headers built once, outside the retry loop: an absent/expired session throws
        // here and must fail fast rather than be retried as if it were a network blip.
        const headers = this.orderHistoryHeaders();
        let lastPollError: unknown = null;
        let anyPollSucceeded = false;
        const started = Date.now();
        // Between two polls: a buy's wait listens for the push meanwhile (and returns its price).
        const between = async (): Promise<number | undefined> => {
            if (!buy) { await sleep(intervalMs); return undefined; }
            return buy.pause(Math.min(buyPollMs(Date.now() - started, intervalMs), Math.max(0, buy.until - Date.now())));
        };
        for (let attempt = 0; buy ? attempt === 0 || Date.now() < buy.until : attempt < maxAttempts; attempt++) {
            const isLast = !buy && attempt === maxAttempts - 1;
            let records: any[];
            try {
                records = await this.postOrderHistory(orderNo, headers);
                anyPollSucceeded = true;
            } catch (pollErr: any) {
                if (!buy && !ANT.isTransientPollError(pollErr)) throw pollErr;
                // A transient error on one poll must not abort the loop - the order may
                // well have filled and the next poll would see it.
                lastPollError = pollErr;
                Log.log(`[ANT.getFillPrice] poll ${attempt + 1}${buy ? '' : `/${maxAttempts}`} for ${orderNo} transient error, retrying: ${pollErr?.message ?? pollErr}`);
                if (!isLast) {
                    const pushed = await between();
                    if (pushed !== undefined) return pushed;
                }
                continue;
            }
            const completed = records.find((r) => r.orderStatus === 'COMPLETE');
            if (completed) {
                const fillPrice = completed.averageTradedPrice ?? completed.averagePrice ?? completed.avgPrice;
                if (!fillPrice) {
                    throw new Error(`ANT order ${orderNo} COMPLETE but no recognizable fill-price field: ${JSON.stringify(completed)}`);
                }
                return Number(fillPrice);
            }
            const rejected = records.find((r) => ANT.isTerminalRejectOrCancel(r.orderStatus));
            if (rejected) {
                // Carry what filled before the cancel/reject so a caller can book a partial fill.
                const filledQuantity = Math.max(0, ...records.map((r) => Number(r.filledQuantity ?? 0) || 0));
                const averagePrice = Number(rejected.averageTradedPrice ?? rejected.averagePrice ?? rejected.avgPrice ?? 0) || 0;
                throw Object.assign(
                    new Error(`ANT order ${orderNo} ${rejected.orderStatus}: ${JSON.stringify(rejected)}`),
                    { filledQuantity, averagePrice }
                );
            }
            if (!isLast) {
                const pushed = await between();
                if (pushed !== undefined) return pushed;
            }
        }
        // Only claim UNKNOWN when no poll ever reached the broker. If some polls succeeded
        // and showed a non-terminal status, the order is known to be open, not unknown.
        const unknown = !anyPollSucceeded && lastPollError
            ? ` - fill status UNKNOWN (no poll succeeded), last poll error: ${(lastPollError as any)?.message ?? lastPollError}`
            : '';
        throw new Error(`ANT order ${orderNo} did not complete within ${buy ? Date.now() - started : maxAttempts * intervalMs}ms${unknown}`);
    }

    // Shared by getFillPrice and getOrderStatus so the endpoint, headers and response
    // shape live in one place.
    private orderHistoryHeaders(): Record<string, string> {
        return { ...this.authHeader(), 'Content-Type': 'application/json' };
    }

    private async postOrderHistory(orderNo: string, headers: Record<string, string>): Promise<any[]> {
        const resp = await axios.post(
            'https://a3.aliceblueonline.com/open-api/od/v1/orders/history',
            { brokerOrderId: orderNo },
            { headers }
        );
        // A 200 carrying an error envelope is not "no records yet" - surface it so an
        // invalid session can't masquerade as a pending order.
        const envelopeStatus = resp.data?.status;
        if (envelopeStatus !== undefined && envelopeStatus !== 'Ok') {
            const envelopeErr: any = new Error(`ANT orders/history not Ok for ${orderNo}: ${JSON.stringify(resp.data)}`);
            envelopeErr.nonTransient = true;
            throw envelopeErr;
        }
        return resp.data?.result ?? [];
    }

    // Transient = no HTTP response at all (ECONNRESET, timeout, DNS), or 5xx/408/429.
    // Any other status (401/403 auth, 4xx) is a real answer and must fail fast.
    private static isTransientPollError(e: any): boolean {
        if (e?.nonTransient) return false;
        if (e?.response) {
            const status = e.response.status;
            return status >= 500 || status === 408 || status === 429;
        }
        // No HTTP response: only genuine network-level codes count. Anything else (a
        // programming error, a non-network throw) must surface immediately, not be retried.
        return ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EPIPE'].includes(e?.code);
    }

    // Fill source for when the order-history poll could not confirm a fill. The trade book
    // lists each execution with filledQuantity/tradedPrice keyed by brokerOrderId (confirmed
    // live 2026-10-14, order 26101400059996 - one row per fill). Quantity 0 means no fill is
    // listed. Throws on lookup failure on purpose: a caller must never read a failed lookup
    // as "nothing filled" and record 0 over a possibly-filled order.
    async getFilledFromTradeBook(orderNo: string): Promise<{ quantity: number; avgPrice: number }> {
        if (!this.userSession) throw new Error('No active session. Please login first.');
        const tradesResp = await axios.get(
            'https://a3.aliceblueonline.com/open-api/od/v1/orders/trades',
            { headers: { 'Authorization': `Bearer ${this.userSession}` } }
        );
        // ANT answers a trade book with no executions at all (seen live 2026-10-22) as status EC926
        // "No trades found for this user." rather than an empty list - a definitive "nothing filled",
        // unlike any other non-Ok reply, which stays a lookup failure.
        const emptyBook = tradesResp.data?.status === 'EC926' && /No trades found/i.test(String(tradesResp.data?.message ?? ''));
        if (tradesResp.data?.status !== 'Ok' && !emptyBook) {
            throw new Error(`ANT trade book not Ok: ${JSON.stringify(tradesResp.data)}`);
        }
        const trades: any[] = emptyBook ? [] : (tradesResp.data.result ?? []);
        // tradedPrice is a cumulative average per row (see tradeBook.ts), so the order's average is its last row's price, not a quantity-weighted sum.
        let qty = 0;
        for (const t of trades) {
            if (String(t.brokerOrderId) !== String(orderNo)) continue;
            qty += Number(t.filledQuantity ?? 0);
        }
        const avg = antOrderAveragePrices(trades.filter((t) => String(t.brokerOrderId) === String(orderNo))).get(String(orderNo)) ?? 0;
        return { quantity: qty, avgPrice: qty > 0 ? avg : 0 };
    }

    // Single-shot status check (no retry loop) - for a poller that checks a
    // resting order once per interval tick rather than blocking until it
    // fills, mirroring Kite.getOrderHistory's role in pollPendingLimitOrders.
    // Same field/shape caveats as getFillPrice above.
    //
    // filledQuantity: confirmed live 2026-10-13 against a real order
    // (brokerOrderId 26101300128081) that AliceBlue's history record carries
    // filledQuantity/pendingQuantity/cancelledQuantity as separate fields
    // from orderStatus - so a partial-fill-then-cancel comes back as a
    // 'CANCELED'/'CANCELLED' record with a nonzero filledQuantity, not
    // "not filled" (see docs/status/gaps.md's "Partial-fill accounting" entry, now
    // resolved for ANT). Returned alongside status rather than folded into
    // the boolean callers used to derive from status alone.
    async getOrderStatus(orderNo: string): Promise<{ status: string; fillPrice?: number; filledQuantity?: number; rejectReason?: string }> {
        // One retry for a transient error (user's rule 2026-11-30: more draw 429s) - this
        // feeds the cancel recheck, where a single reset would leave the caller unable to
        // tell whether the resting order filled.
        const headers = this.orderHistoryHeaders();
        const maxAttempts = 2; // the call and one retry
        let records: any[] = [];
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
                records = await this.postOrderHistory(orderNo, headers);
                break;
            } catch (e: any) {
                if (!ANT.isTransientPollError(e) || attempt === maxAttempts - 1) throw e;
                Log.log(`[ANT.getOrderStatus] attempt ${attempt + 1}/${maxAttempts} for ${orderNo} transient error, retrying: ${e?.message ?? e}`);
                await sleep(1000);
            }
        }
        const completed = records.find((r) => r.orderStatus === 'COMPLETE');
        if (completed) {
            const fillPrice = completed.averageTradedPrice ?? completed.averagePrice ?? completed.avgPrice;
            return {
                status: 'COMPLETE',
                fillPrice: fillPrice ? Number(fillPrice) : undefined,
                filledQuantity: Number(completed.filledQuantity ?? completed.quantity ?? 0),
            };
        }
        const rejected = records.find((r) => ANT.isTerminalRejectOrCancel(r.orderStatus));
        if (rejected) {
            // rejreason carries the broker's actual remark (e.g. a margin-shortfall message) -
            // confirmed present on order-history/WS-push records (see AntOrderNotifyStream.ts).
            // Without surfacing it, a caller re-placing on REJECTED has no way to tell a
            // transient broker hiccup apart from a rejection that will never succeed by retrying
            // unchanged (e.g. the position no longer exists to cover a sell against).
            const rejectReason = rejected.rejreason || rejected.remarks || undefined;
            // Undefined when no record carries the field at all: a missing field must not read as "nothing filled".
            const reported = records.filter((r) => r.filledQuantity !== undefined && r.filledQuantity !== null);
            const filledQuantity = reported.length > 0 ? Math.max(0, ...reported.map((r) => Number(r.filledQuantity) || 0)) : undefined;
            return { status: ANT.canonicalStatus(rejected.orderStatus), filledQuantity, rejectReason };
        }
        // Still open: report any partial fill so far instead of a hard 0.
        const partialFilled = Math.max(0, ...records.map((r) => Number(r.filledQuantity ?? 0) || 0));
        return { status: 'PENDING', filledQuantity: partialFilled };
    }
}

export default ANT;
