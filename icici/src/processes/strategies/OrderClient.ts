import net from 'net';
import { AsyncLocalStorage } from 'async_hooks';
import type { BrokerName } from '../../util/brokerName';
import type { ChunkedFillResult } from '../../ipc/orderProtocol';
import Log from '../../util/Log';
import { writeJsonLine, readJsonLines } from '../../ipc/jsonLines';
import { ORDER_SOCKET_PATH, NOT_PLACED_TAG, OrderRequest, OrderRequestType, OrderResponse, FillNotification, OrderCancelledNotification } from '../../ipc/orderProtocol';
import { Trade } from '../../model/model';
import { buyRequestTimeoutMs } from '../../util/fillWait';
import type { Mark, MarkRow } from './markPrice';

// The strategies process's only path to broker execution - no Prism/Kite
// dependency lives here at all, by design (see plan). Connects to `order`'s
// Unix socket as a client and reconnects on drop, since `order` is the stable
// side and `strategies` is the one that gets restarted on every code change.
// Also used directly by server.ts (the `frontend` process) - not strategy-only
// despite the file's location, see src/server.ts's imports.

type FillHandler = (userId: string, trade: any, openQuantity?: number) => void;
type PositionsChangedHandler = () => void;
type CancelledHandler = (userId: string, notification: OrderCancelledNotification) => void;

// What 'chunkedBuyIndex' returns: the chunked run's totals plus the contract that was bought (see chunkedOrder.ChunkedFillResult).
export type ChunkedBuyIndexResult = ChunkedFillResult & {
    tsym: string;
    token: string | number;
    feedToken?: string | number;
};

// A strategy's reconcile() only restores state; it must never place, cancel or modify a broker order (user's rule, 2026-11-11: "reconcile must not do
// any trades, its only job is to fix Mongo"). strategiesProcess runs every reconcile() inside OrderClient.withNoOrders; while that scope is active
// every request NOT on this read-only list is refused here, in one place, instead of trusting each strategy to remember. Default-deny: a new request
// type is blocked inside a reconcile until someone decides it is a read.
const READ_ONLY_REQUESTS: ReadonlySet<OrderRequestType> = new Set<OrderRequestType>([
    'openTrades', 'getPendingSells', 'getPendingBuys', 'getLiveQuantity', 'contractHolders', 'stats', 'platformSells', 'canPlaceOrder', 'brokerSessions', 'getToken',
    'getContractByPriceRange', 'getContractByPriceRangeBare', 'getPCR', 'getATMTokens', 'resolveOptionContract', 'getOptionLtp', 'getOrderPrice', 'markPrices', 'paperBook',
    // Not orders: they restore a runtime cap / setting that a latched strategy re-applies when it reloads.
    'setBrokerInvestmentCap', 'updateUserSettings', 'reloadUserLimits', 'restoreFromMongo',
    'userOrderState',
]);
type NoOrdersScope = { label: string; active: boolean };
const noOrdersScope = new AsyncLocalStorage<NoOrdersScope>();

class OrderClient {
    private static instance: OrderClient;

    // Runs `fn` with order-placing requests refused (see READ_ONLY_REQUESTS). `active` is cleared when fn settles so a timer or promise that was
    // started inside the scope and fires later is not blocked forever (a protective exit scheduled from there must still be able to go out).
    static async withNoOrders<T>(label: string, fn: () => Promise<T>): Promise<T> {
        const scope: NoOrdersScope = { label, active: true };
        try {
            return await noOrdersScope.run(scope, fn);
        } finally {
            scope.active = false;
        }
    }
    // A buy request waits for its fill and gets its own, longer timeout (fillWait.buyRequestTimeoutMs: every order's BUY_FILL_WAIT plus overhead),
    // so the caller never gives up on (and never frees its slot for) a buy that is still live.
    // Default timeout for a single request()/response round trip over the
    // IPC socket to the `order` process. Must comfortably exceed the
    // slowest legitimate round trip: an order-placing request can
    // internally wait for a broker fill confirmation with its own budget of
    // up to ~60s (see AntOrderNotifyStream.waitForFill's 60000ms default in
    // src/ant/AntOrderNotifyStream.ts and Kite.getFillPrice's 12
    // attempts * 5000ms poll in src/kite/Kite.ts), stacked on top of
    // the ANT HTTP call itself (capped at 15s - see ANT_HTTP_TIMEOUT_MS in
    // src/ant/ANT.ts). 90s gives headroom above that combined ~75s worst
    // case without leaving a wedged `order` process able to block a
    // strategy indefinitely. Overridable via ORDER_IPC_TIMEOUT_MS (mirrors
    // ORDER_SOCKET_PATH's env-override convention in
    // src/ipc/orderProtocol.ts). Deliberately not `readonly` - TypeScript's
    // `private`/`static` are compile-time-only and don't survive an `as
    // any` cast, so a test can override this directly instead of waiting
    // out the real production value (see src/test/orderClientTimeout.test.ts).
    private static REQUEST_TIMEOUT_MS = Number(process.env.ORDER_IPC_TIMEOUT_MS) || 90000;
    private socket: net.Socket | null = null;
    private connected = false;
    private pending: Map<string, { resolve: (r: OrderResponse) => void; reject: (e: Error) => void }> = new Map();
    private fillHandlers: FillHandler[] = [];
    private positionsChangedHandlers: PositionsChangedHandler[] = [];
    private cancelledHandlers: CancelledHandler[] = [];
    private nextId = 0;

    static getInstance(): OrderClient {
        if (!OrderClient.instance) OrderClient.instance = new OrderClient();
        return OrderClient.instance;
    }

    onFill(handler: FillHandler) {
        this.fillHandlers.push(handler);
    }

    onPositionsChanged(handler: PositionsChangedHandler) {
        this.positionsChangedHandlers.push(handler);
    }

    onCancelled(handler: CancelledHandler) {
        this.cancelledHandlers.push(handler);
    }

    // For short-lived, one-shot callers (e.g. GapScreenerCoverOrder.ts) that
    // need to know whether the initial connect() attempt succeeded before
    // issuing a request, rather than relying on request()'s "Not connected"
    // rejection or connect()'s indefinite background retry loop.
    isConnected(): boolean {
        return this.connected;
    }

    // Resolves true once connected, false after `timeoutMs`. For process start-up: the strategies process begins handling ticks and
    // slots right away, and a request made before the order process is reachable fails closed with "Not connected to order process"
    // (live 2026-10-29: the PCR check, the investment-cap push and the first entry attempts all hit it). Never rejects.
    async waitUntilConnected(timeoutMs: number): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        while (!this.connected) {
            if (Date.now() >= deadline) return false;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return true;
    }

    // One incoming message from the order process: a response to a pending request, or a pushed notification.
    private dispatch(msg: any): void {
        if (msg.kind === 'response') {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
                this.pending.delete(msg.id);
                waiter.resolve(msg as OrderResponse);
            }
        } else if (msg.kind === 'fill') {
            const fill = msg as FillNotification;
            for (const h of this.fillHandlers) h(fill.userId, fill.trade, fill.openQuantity);
        } else if (msg.kind === 'positionsChanged') {
            for (const h of this.positionsChangedHandlers) h();
        } else if (msg.kind === 'cancelled') {
            const cancelled = msg as OrderCancelledNotification;
            for (const h of this.cancelledHandlers) h(cancelled.userId, cancelled);
        }
    }

    // In-process mode (the merged trading process): requests go straight to the order handler instead of over the Unix socket, and
    // the order side pushes notifications through deliverLocal. Everything is JSON-cloned both ways - the same isolation the socket gave,
    // so a strategy can never mutate bookkeeping's own objects through a returned Trade.
    private local: ((req: OrderRequest) => Promise<OrderResponse>) | null = null;

    useLocalServer(handler: (req: OrderRequest) => Promise<OrderResponse>): void {
        this.local = handler;
        this.connected = true;
        Log.log('[strategies] Using the in-process order handler');
    }

    deliverLocal(msg: unknown): void {
        if (!this.local) return;
        this.dispatch(JSON.parse(JSON.stringify(msg)));
    }

    connect(): void {
        if (this.local) return; // nothing to connect: the order handler lives in this process

        this.socket = net.createConnection(ORDER_SOCKET_PATH);

        this.socket.on('connect', () => {
            this.connected = true;
            Log.log('[strategies] Connected to order process');
        });

        readJsonLines(
            this.socket,
            (msg) => this.dispatch(msg),
            (line, err) => Log.log('[strategies] Failed to parse order-process message:', line, err)
        );

        this.socket.on('close', () => {
            this.connected = false;
            Log.log('[strategies] Disconnected from order process, retrying in 2s...');
            // Reject anything already in flight on this now-dead socket - it will
            // never get a response (confirmed live: a request written right as a
            // startup/reconnect race closed the old socket just sat in `pending`
            // forever, with no timeout, permanently wedging the caller - e.g.
            // ContinuousStrategy's `this.ordered` never resetting after a T1
            // attempt landed in this window).
            for (const waiter of this.pending.values()) waiter.reject(new Error('Order process connection closed'));
            this.pending.clear();
            setTimeout(() => this.connect(), 2000);
        });
        this.socket.on('error', (e) => Log.log('[strategies] Order socket error:', e));
    }

    private request(type: OrderRequestType, userId: string, payload: any, timeoutMs: number = OrderClient.REQUEST_TIMEOUT_MS): Promise<OrderResponse> {
        const scope = noOrdersScope.getStore();
        if (scope?.active && !READ_ONLY_REQUESTS.has(type)) {
            Log.log(`[strategies] ALERT: RECONCILE-NO-ORDERS refused '${type}' for ${userId} (${scope.label}) - a reconcile only restores state; the strategy places this from its own tick path`);
            return Promise.reject(new Error(`${NOT_PLACED_TAG} '${type}' refused: ${scope.label} may not place, cancel or modify orders`));
        }
        return new Promise((resolve, reject) => {
            if (!this.local && (!this.socket || !this.connected)) return reject(new Error(`${NOT_PLACED_TAG} Not connected to order process`));
            const id = String(this.nextId++);
            // If `order` never replies (hung broker call inside it, a
            // dropped/malformed response, a wedged process that's still
            // technically connected), this used to leave the caller awaiting
            // forever - the socket 'close' handler above only covers the
            // socket actually dropping, not "still open but silent". See
            // docs/archive/plans/bugs/bug-09-no-timeout-broker-http-ipc.md.
            const timer = setTimeout(() => {
                if (this.pending.delete(id)) {
                    Log.log(`[strategies] Order request '${type}' (id=${id}) timed out after ${timeoutMs}ms - order process may be stuck`);
                    reject(new Error(`Order process request '${type}' timed out after ${timeoutMs}ms`));
                }
            }, timeoutMs);
            this.pending.set(id, {
                resolve: (r: OrderResponse) => { clearTimeout(timer); resolve(r); },
                reject: (e: Error) => { clearTimeout(timer); reject(e); },
            });
            const req: OrderRequest = { kind: 'request', id, type, userId, payload };
            if (this.local) {
                const handler = this.local;
                // Same 'response' path as a socket reply, so the timeout and pending bookkeeping above apply unchanged.
                handler(JSON.parse(JSON.stringify(req)) as OrderRequest)
                    .then((res) => this.dispatch(JSON.parse(JSON.stringify(res))))
                    .catch((e) => this.dispatch({ kind: 'response', id, ok: false, error: e?.message ?? String(e) }));
                return;
            }
            writeJsonLine(this.socket!, req);
        });
    }

    // Sends a request and unwraps the response: throws the order process's error text on !ok, else returns the result. Every simple
    // wrapper below is one line over this (about 30 were three-line copies of it).
    private async call<T = any>(type: OrderRequestType, userId: string, payload: any, timeoutMs?: number): Promise<T> {
        const res = await this.request(type, userId, payload, timeoutMs);
        if (!res.ok) throw new Error(res.error);
        return res.result as T;
    }

    async buyIndex(userId: string, payload: { niftyLtp: number; right: string; quantity: number; maxInvestment?: number; index?: 'NIFTY' | 'SENSEX'; target?: number; completeStop?: number; strike?: number; expiry?: string; skipIfOpenPositionType?: 'CE' | 'PE' }): Promise<any> {
        return this.call('buyIndex', userId, payload, buyRequestTimeoutMs(payload.quantity));
    }

    async equityOrder(userId: string, payload: { broker: string; symbol: string; qty: number; side: 'BUY' | 'SELL'; price?: number }): Promise<{ orderId: string }> {
        return this.call('equityOrder', userId, payload);
    }

    async squareOff(userId: string, payload: { tsym?: string; token?: string; quantity?: number; exchange?: 'NFO' | 'BFO'; broker?: string }): Promise<any> {
        return this.call('squareOff', userId, payload);
    }

    async canPlaceOrder(userId: string): Promise<{ allowed: boolean; reason?: string }> {
        return this.call('canPlaceOrder', userId, {});
    }

    // Prism/Shoonya contract-by-price-range path (secondary broker path - see
    // src/processes/order/prismExecutor.ts). userId isn't meaningful for the
    // read-only lookups but the wire protocol always carries one.
    async getContractByPriceRange(userId: string, right: string): Promise<string | null> {
        return this.call('getContractByPriceRange', userId, { right });
    }

    async getToken(userId: string, contract: string): Promise<string> {
        return this.call('getToken', userId, { contract });
    }


    async buyContract(userId: string, contract: string, quantity: number, price?: number): Promise<any> {
        return this.call('buyContract', userId, { contract, quantity, price });
    }

    async sellContract(userId: string, contract: string, quantity: number, price?: number): Promise<any> {
        return this.call('sellContract', userId, { contract, quantity, price });
    }

    // The sells the platform itself placed and booked for this user on one contract today (or since the start of day `since`, YYYY-MM-DD: the day-rollover
    // check of an earlier day's open legs), oldest first (order id, summed quantity, average price, time).
    // null = the evidence could not be read (the caller must not conclude anything from it).
    async platformSells(userId: string, broker: string, tradingSymbol: string, since?: string): Promise<{ orderId: string; quantity: number; price: number; at: number }[] | null> {
        return this.call('platformSells', userId, { broker, tradingSymbol, since });
    }

    // The paper broker's in-memory book (read-only), held by the order process.
    async paperBook(): Promise<{ positions: any[]; orders: any[]; trades: any[] }> {
        return this.call('paperBook', 'Default', {});
    }

    async stats(userId = 'Default'): Promise<{ trades: any[]; closedTrades: any[]; userPnL: Record<string, number> }> {
        return this.call('stats', userId, {});
    }

    // The trading page's orders at the clicked price (see orderProtocol.ts).
    async manualBuyLocked(userId: string, payload: { index?: 'NIFTY' | 'SENSEX'; right?: string; contract?: string; strikePrice?: number; token?: string; limitPrice: number; target?: number; completeStop?: number }): Promise<{ results: Array<{ broker: string; ok: boolean; tsym?: string; quantity?: number; limitPrice?: number; orderIds?: string[]; error?: string }> }> {
        return this.call('manualBuyLocked', userId, payload);
    }

    async squareOffLocked(userId: string, payload: { token: string; broker?: string; price: number; quantity?: number }): Promise<{ results: Array<{ broker: string; tsym: string; ok: boolean; quantity: number; limitPrice: number; orderIds: string[]; error?: string; closed?: boolean }> }> {
        return this.call('squareOffLocked', userId, payload);
    }

    async cancelUserOrder(userId: string, payload: { broker: string; orderId: string }): Promise<{ status: 'cancelled' | 'filled' | 'unconfirmed'; filledQuantity?: number }> {
        return this.call('cancelUserOrder', userId, payload);
    }

    async userOrderState(timeoutMs = 5000): Promise<{ lockedPrice: boolean; pending: any[]; positions: Array<{ user: string; broker: string; tsym: string; token: string }>; outcomes: any[] }> {
        return this.call('userOrderState', '', {}, timeoutMs);
    }

    async manualBuy(userId: string, payload: { index?: 'NIFTY' | 'SENSEX'; right?: string; contract?: string; strikePrice?: number; price?: number; quantity?: number; target?: number; completeStop?: number; limitPrice?: number; broker?: string; contractorBudget?: { amount: number; strict?: boolean } }): Promise<any> {
        // A resting limit entry returns at once; every other buy waits for its fill.
        return this.call('manualBuy', userId, payload, payload.limitPrice !== undefined ? undefined : buyRequestTimeoutMs(payload.quantity));
    }

    async setTargetStopLoss(userId: string, token: string, target: number, completeStop: number, broker?: string): Promise<void> {
        const res = await this.request('setTargetStopLoss', userId, { token, target, completeStop, broker });
        if (!res.ok) throw new Error(res.error);
    }



    // Broker-agnostic freeze-quantity-chunked buy/squareoff - see
    // src/processes/order/chunkedOrder.ts. BulkPcrStrategy's use case (13975
    // qty = 8 sequential chunks against NIFTY's 1755 freeze cap). Each chunk
    // is one full broker round trip; on the (fixed) square-off side each
    // chunk can itself retry/re-price up to ~60s if it doesn't fill
    // immediately (see breezeExecutor.ts's squareOffOnBreeze), and on the
    // entry/buy side (deliberately not given the same retry treatment - see
    // that file's scope note) a single chunk can still take up to ~90s
    // (waitForBreezeFill's un-overridden default) before throwing outright.
    // 8 chunks worst-case on either side is well past the default 90s IPC
    // timeout used by every other (single-order) request type - exactly what
    // left a chunk resting unfilled and the whole call timing out live on
    // 2026-09-21 before a single retry was even possible. 15 minutes covers
    // both sides' theoretical worst case (8x60s=8min sell, 8x90s=12min buy)
    // with margin; every other request type keeps failing fast at the
    // default, since only these two are structurally multi-chunk/variable-
    // duration.
    private static CHUNKED_ORDER_TIMEOUT_MS = 15 * 60 * 1000;

    // `broker`, when supplied, overrides the per-userId broker resolution for
    // this one call (see getBrokerExecutor) - lets a single strategy identity
    // place independent orders on several brokers at once (BulkPcrStrategy's
    // multi-broker support). Omitted by every other caller, which keeps
    // today's per-userId resolution unchanged.
    async chunkedBuyIndex(userId: string, payload: { right: string; quantity: number; freezeQuantity?: number; niftyLtp?: number; broker?: BrokerName; driftCancelPoints?: number; index?: 'NIFTY' | 'SENSEX'; hedgeRebuy?: boolean }): Promise<ChunkedBuyIndexResult> {
        return this.call('chunkedBuyIndex', userId, payload, Math.max(OrderClient.CHUNKED_ORDER_TIMEOUT_MS, buyRequestTimeoutMs(payload.quantity)));
    }

    async chunkedSquareOff(userId: string, payload: { tradingSymbol: string; quantity: number; freezeQuantity?: number; broker?: BrokerName }): Promise<any> {
        return this.call('chunkedSquareOff', userId, payload, OrderClient.CHUNKED_ORDER_TIMEOUT_MS);
    }

    // LIMIT-priced counterpart of chunkedSquareOff - returns once the resting
    // orders are placed, not once filled (see chunkedOrder.ts's
    // squareOffLimitChunked). Reuses the same generous chunked timeout since
    // placement is still up to 8 sequential broker calls, even though it
    // shouldn't normally take anywhere near as long as a fill-waiting call.
    async chunkedSquareOffLimit(userId: string, payload: { tradingSymbol: string; instrumentId: string; quantity: number; price: number; freezeQuantity?: number; broker?: BrokerName; locked?: boolean }): Promise<any> {
        return this.call('chunkedSquareOffLimit', userId, payload, OrderClient.CHUNKED_ORDER_TIMEOUT_MS);
    }

    async antPlaceCoverOrder(userId: string, payload: { tradingSymbol: string; instrumentId: string; quantity: number; exchange: 'NFO' | 'BFO'; transactionType: 'BUY' | 'SELL'; completeStop: number }): Promise<any> {
        return this.call('antPlaceCoverOrder', userId, payload, payload.transactionType === 'BUY' ? buyRequestTimeoutMs(payload.quantity) : undefined);
    }

    // ANT-specific (see orderProtocol.ts's comment) - plain MARKET buy (with
    // market protection), no broker-side bracket/cover, waits for the real
    // fill inside `order` and returns the resulting Trade (targetPrice set
    // after the real fill from targetAmount).
    async antBuyTargetOnly(userId: string, payload: { tradingSymbol: string; instrumentId: string; quantity: number; exchange: 'NFO' | 'BFO'; targetAmount: number; marketProtectionPercent: number; product?: 'INTRADAY' | 'LONGTERM' }): Promise<Trade> {
        return this.call('antBuyTargetOnly', userId, payload, buyRequestTimeoutMs(payload.quantity));
    }

    async antPlaceLimitSellBare(userId: string, payload: { tradingSymbol: string; instrumentId: string; quantity: number; price: number; exchange: 'NFO' | 'BFO'; product?: 'INTRADAY' | 'LONGTERM' }): Promise<{ orderId: string }> {
        return this.call('antPlaceLimitSellBare', userId, payload);
    }

    // Broker-parameterized counterpart of antPlaceLimitSellBare - see orderProtocol.ts's comment.
    async brokerPlaceLimitSellBare(userId: string, payload: { broker: BrokerName; tradingSymbol: string; instrumentToken: string; quantity: number; price: number; exchange: 'NFO' | 'BFO' }): Promise<{ orderId: string }> {
        return this.call('brokerPlaceLimitSellBare', userId, payload);
    }


    // The stop of a calculated-stop strategy: the open quantity rests as a limit sell at `price` (order/stopSell.ts). Returns without waiting for a fill.
    async restStopSell(userId: string, payload: { broker: BrokerName; tradingSymbol: string; price: number }): Promise<{ restingQuantity: number; placedQuantity: number; orderIds: string[] }> {
        return this.call('restStopSell', userId, payload, OrderClient.CHUNKED_ORDER_TIMEOUT_MS);
    }

    async cancelRestingLimitSells(userId: string, payload: { tradingSymbol: string; broker: BrokerName }): Promise<{ filledQty: number; cancelFailed: boolean; error?: string }> {
        return this.call('cancelRestingLimitSells', userId, payload);
    }

    // Buy-side counterpart: filledQty is the quantity bought in the cancel window (orders found already filled at the recheck).
    async cancelRestingLimitBuys(userId: string, payload: { tradingSymbol: string; broker: BrokerName }): Promise<{ filledQty: number; cancelFailed: boolean; error?: string }> {
        return this.call('cancelRestingLimitBuys', userId, payload);
    }

    // ButterflyStrategy's narrow sell-to-open exception ONLY - see Kite.ts's
    // NEVER-SHORT GUARD comment. Deliberately NOT a generic "sell" method - do not call
    // this from any other strategy.
    // Long-side (buy-to-open/sell-to-close) legs, explicit-broker dispatch - see
    // orderProtocol.ts's comment for why these are separate from 'buyContractBare'/
    // 'sellContractBare' (which resolve broker per-user, wrong for one strategy
    // instance running several brokers' legs concurrently).
    async butterflyBuyLeg(userId: string, payload: { broker: BrokerName; tradingSymbol: string; instrumentToken: string; quantity: number; exchange: 'NFO' | 'BFO' }): Promise<Trade> {
        return this.call('butterflyBuyLeg', userId, payload, buyRequestTimeoutMs(payload.quantity));
    }

    async butterflyCloseLeg(userId: string, payload: { broker: BrokerName; tradingSymbol: string; instrumentToken: string; quantity: number; exchange: 'NFO' | 'BFO' }): Promise<Trade> {
        return this.call('butterflyCloseLeg', userId, payload);
    }

    async butterflySellToOpen(userId: string, payload: { broker: BrokerName; tradingSymbol: string; instrumentToken: string; quantity: number; exchange: 'NFO' | 'BFO' }): Promise<Trade> {
        return this.call('butterflySellToOpen', userId, payload);
    }

    async butterflyBuyToClose(userId: string, payload: { broker: BrokerName; tradingSymbol: string; instrumentToken: string; quantity: number; exchange: 'NFO' | 'BFO' }): Promise<Trade> {
        return this.call('butterflyBuyToClose', userId, payload, buyRequestTimeoutMs(payload.quantity)); // an ANT buy-to-close waits as long as an entry buy
    }

    async resolveOptionContract(userId: string, payload: { broker: BrokerName; index: 'NIFTY' | 'SENSEX'; strike: number; right: 'CE' | 'PE'; skipNearestExpiryDay?: boolean; expiryOffset?: number }): Promise<{ tsym: string; token: string; exchange: 'NFO' | 'BFO' }> {
        return this.call('resolveOptionContract', userId, payload);
    }

    // Attaches an absolute target/stop-loss to an already-open position (see order/attachProtection.ts).
    async attachProtection(userId: string, payload: { broker: BrokerName; tradingSymbol: string; targetPrice: number; stopLossPrice: number }): Promise<{ mode: 'gtt' | 'exitMonitor'; gttTriggerId?: number }> {
        return this.call('attachProtection', userId, payload);
    }

    async cancelProtection(userId: string, payload: { broker: BrokerName; tradingSymbol: string }): Promise<{ gttDeleted: boolean }> {
        return this.call('cancelProtection', userId, payload);
    }

    async getOptionLtp(userId: string, payload: { tradingSymbol: string; token: string; exchange: 'NFO' | 'BFO' }): Promise<number> {
        return this.call('getOptionLtp', userId, payload);
    }

    // Open positions valued from the trading process's ticks (see orderProtocol 'markPrices').
    async markPrices(rows: MarkRow[]): Promise<Mark[]> {
        return this.call('markPrices', 'Default', { rows });
    }

    // The central order price (see orderProtocol 'getOrderPrice'); strategies never compute an LTP-derived order price themselves.
    async getOrderPrice(userId: string, payload: { tradingSymbol: string; token: string; exchange: 'NFO' | 'BFO'; side: 'BUY' | 'SELL'; broker: BrokerName | string }): Promise<{ price: number; bid: number; ask: number; ltp: number; spread: number | null }> {
        return this.call('getOrderPrice', userId, payload);
    }

    async reloadSession(userId = 'Default'): Promise<void> {
        const res = await this.request('reloadSession', userId, {});
        if (!res.ok) throw new Error(res.error);
    }

    async reloadUserLimits(userId = 'Default'): Promise<void> {
        const res = await this.request('reloadUserLimits', userId, {});
        if (!res.ok) throw new Error(res.error);
    }

    // Explicit broker-position reconcile (POST /reconcile) - returns per-broker
    // success flags; throws if the order process refused (e.g. before 09:10).
    async reconcileBrokerPositions(): Promise<Record<string, boolean>> {
        return this.call('reconcileBrokerPositions', 'Default', {}, 180000);
    }

    // Rebuilds the order process's open trades from Mongo alone - no broker read, no login. The strategies process asks for it at startup;
    // `ok:false` means Mongo was not readable (no trade was restored) and the caller must retry or stay unloaded.
    async restoreFromMongo(): Promise<{ ok: boolean; restored: number; contracts: number; skippedExpired: string[]; skippedUnknownToken: string[]; skippedNoToken: string[]; error?: string }> {
        return this.call('restoreFromMongo', 'Default', {}, 120000);
    }

    // The broker -> Mongo sync (end of day / `npm run sync`): per-broker report of what was booked and what could not be attributed.
    async eodSync(): Promise<Record<string, any>> {
        return this.call('eodSync', 'Default', {}, 300000);
    }

    // Per-broker session validity (kite / ant / breeze), read-only; a broker whose check throws counts as invalid.
    async brokerSessions(): Promise<Record<string, boolean>> {
        return this.call('brokerSessions', 'Default', {}, 30000);
    }



    async updateUserSettings(userId: string, settings: { lossLimit?: number; weeklyLossLimit?: number; perTradeLossLimit?: number; maxProfit?: number; maxTrades?: number; lotLimit?: number; maxInvestment?: number; investmentMode?: string; accountCapital?: number; useGTT?: boolean; broker?: 'kite' | 'ant' | 'breeze'; brokers?: string[]; perOrderCap?: number; strategyCapital?: number; manualTarget?: number; manualCompleteStop?: number; accountClosed?: boolean; proficiencyLevel?: "beginner" | "advanced"; contractor?: boolean }): Promise<void> {
        const res = await this.request('updateUserSettings', userId, settings);
        if (!res.ok) throw new Error(res.error);
    }

    // Sets this strategy's cap for one broker for the rest of the local day (BulkPcr loss-trip cut).
    async setBrokerInvestmentCap(userId: string, broker: string, cap: number): Promise<void> {
        const res = await this.request('setBrokerInvestmentCap', userId, { broker, cap });
        if (!res.ok) throw new Error(res.error);
    }

    // undefined result means "no per-user override" - caller falls back to
    // its own config default (see ContinuousStrategy.capitalCheck).
    async getOpenTrades(userId: string): Promise<any[]> {
        return this.call('openTrades', userId, {});
    }

    // Broker-uniform query of this app's own pending-order trackers for a given tsym,
    // filtered to SELL orders only (see orderProtocol.ts's 'getPendingSells' comment).
    // `price` is the resting limit price (absent for an order tracked without one).
    async getPendingSells(userId: string, broker: string, tradingSymbol: string): Promise<{ quantity: number; price?: number; stop?: boolean; locked?: boolean }[]> {
        return this.call('getPendingSells', userId, { broker, tradingSymbol });
    }

    // The resting limit BUYS of a tsym in this app's pending-order trackers. `seenFilled`: filled so far as the last poll saw it (not booked yet).
    async getPendingBuys(userId: string, broker: string, tradingSymbol: string): Promise<{ orderId: string; quantity: number; seenFilled?: number }[]> {
        return this.call('getPendingBuys', userId, { broker, tradingSymbol });
    }

    // Sells every open long of a strategy or listed frontend user on `broker` (all brokers when omitted) at the live price; see order/lockProfits.ts.
    async lockProfits(payload: { broker?: string; skipScalps?: boolean } = {}): Promise<any> {
        return this.call('lockProfits', 'lock-profits', payload, OrderClient.CHUNKED_ORDER_TIMEOUT_MS);
    }

    // Live net quantity of a contract on a broker, read in the order process (throws when the broker cannot be read).
    async getLiveQuantity(userId: string, broker: string, tradingSymbol: string): Promise<number> {
        return this.call('getLiveQuantity', userId, { broker, tradingSymbol });
    }

    // The broker's live signed net quantity of a contract plus the quantity this platform's bookkeeping holds open on it, per user (strategy name),
    // on that broker. Read-only; throws when the broker cannot be read.
    async getContractHolders(userId: string, broker: string, tradingSymbol: string): Promise<{ live: number; byUser: Record<string, number> }> {
        return this.call('contractHolders', userId, { broker, tradingSymbol });
    }





    // Books the Buy fill of an entry whose outcome was unknown but that filled at the broker (see bookkeeping.bookAdoptedBuy). `booked` is what this
    // call wrote (0 when this user's books already held `quantity`); `price` is the average price of that fill. Throws when it could not be booked.
    async bookAdoptedBuy(userId: string, p: { broker: string; tradingSymbol: string; token: string; quantity: number; price: number }): Promise<{ booked: number; price: number }> {
        return this.call('bookAdoptedBuy', userId, p);
    }

    // Bare (unprotected, self-monitored) execution path used by LegManager
    // (ContinuousStrategy/SupportResistanceStrategy) - see
    // src/processes/order/kiteExecutor.ts/breezeExecutor.ts. Bypasses the
    // GTT/exitMonitor bracket the other entry points (buyIndex, manualBuy) go
    // through - these strategies self-monitor every leg from live option ticks
    // instead. Broker is resolved server-side in orderProcess.ts, keyed off
    // userId (a strategy's pseudo-user id) via bookkeeping.getUserBroker - the
    // same per-user convention buyIndex/manualBuy/squareOff already use for
    // real users, so this class stays entirely broker-agnostic.
    // opts.hedgeRebuy: see placeLimitBuyBare (BulkPcr's hedge top-up buys lots of a slot the cap already counted).
    // maxCost: the order process cuts the order to what fits in it at the order price (a maxInvestment cap).
    // limitPrice: the buy rests at this price (the strategy's grid price) instead of the central order price (the best bid).
    // hedgeMarket: a SimpleContinuous-family hedge buy: waits HEDGE_BUY_FILL_WAIT (30 s), then the unbought quantity is bought at the market (Kite / Breeze).
    async buyContractBare(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, exchange: 'NFO' | 'BFO', price?: number, broker?: BrokerName, opts?: { hedgeRebuy?: boolean; maxCost?: number; limitPrice?: number; hedgeMarket?: boolean }): Promise<any> {
        return this.call('buyContractBare', userId, { tradingSymbol, instrumentToken, quantity, exchange, price, broker, ...(opts?.hedgeRebuy ? { hedgeRebuy: true } : {}), ...(opts?.maxCost != null ? { maxCost: opts.maxCost } : {}), ...(opts?.limitPrice != null ? { limitPrice: opts.limitPrice } : {}), ...(opts?.hedgeMarket ? { hedgeMarket: true } : {}) }, buyRequestTimeoutMs(quantity));
    }


    // Returns immediately with {orderId} - the fill arrives later as a normal
    // fill notification once pendingLimitOrders.ts's/breezePendingLimitOrders.ts's
    // poller sees it complete.
    // hedgeRebuy: a re-buy of a slot the investment cap already counted (BulkPcr's resting re-buy after a +2 target hit). The order process then skips
    // ONLY the max-investment gate for it (strategy pseudo-users only); every other gate still applies.
    async placeLimitBuyBare(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, price: number, exchange: 'NFO' | 'BFO', broker?: BrokerName, opts?: { hedgeRebuy?: boolean }): Promise<{ orderId: string }> {
        return this.call('placeLimitBuyBare', userId, { tradingSymbol, instrumentToken, quantity, price, exchange, broker, ...(opts?.hedgeRebuy ? { hedgeRebuy: true } : {}) });
    }

    async cancelOrderBare(userId: string, orderId: string, exchange?: 'NFO' | 'BFO', broker?: BrokerName): Promise<void> {
        const res = await this.request('cancelOrderBare', userId, { orderId, exchange, broker });
        if (!res.ok) throw new Error(res.error);
    }

    async getContractByPriceRangeBare(userId: string, underlyingLtp: number, optionType: 'CE' | 'PE', minPremium: number, index: 'NIFTY' | 'SENSEX' = 'NIFTY', excludeStrikes: number[] = [], broker?: BrokerName, skipNearestExpiryDay?: boolean, maxPremium?: number): Promise<{ tradingSymbol: string; instrumentToken: number; lotSize: number; exchange: 'NFO' | 'BFO'; strike: number; premium: number; antToken: string }> {
        return this.call('getContractByPriceRangeBare', userId, { underlyingLtp, optionType, minPremium, index, excludeStrikes, broker, skipNearestExpiryDay, maxPremium });
    }

    async getPCR(userId: string, underlying: string, spot: number, window: number): Promise<number> {
        return this.call('getPCR', userId, { underlying, spot, window });
    }

    async getATMTokens(userId: string, niftyLtp: number, index: string = 'NIFTY'): Promise<{ ce: { token: string; tradingSymbol: string }; pe: { token: string; tradingSymbol: string } }> {
        return this.call('getATMTokens', userId, { niftyLtp, index });
    }
}

export default OrderClient;
