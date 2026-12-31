import type { BrokerName } from '../util/brokerName';
// Message shapes for the order<->strategies/frontend Unix-domain-socket channel.
// `order` is the server (stable, rarely restarted); `strategies` and `frontend`
// are clients that (re)connect to it. Framed as newline-delimited JSON via
// src/ipc/jsonLines.ts over a net.Socket.

export const ORDER_SOCKET_PATH = process.env.ORDER_IPC_SOCKET || '/tmp/icici-order.sock';

export type OrderRequestType =
    | 'buyContract'
    // One NSE equity delivery order (WeeklyMomentumStrategy): { broker, symbol, qty, side: 'BUY'|'SELL', price? } -> { orderId }. Not booked as a position.
    | 'equityOrder'
    | 'sellContract'
    | 'buyIndex'
    | 'squareOff'
    | 'canPlaceOrder'
    | 'stats'
    // The price each open position is valued at: the last tick, a live ANT quote only when there is none (strategies/markPrice.ts). Read-only;
    // { rows: MarkRow[] } -> Mark[] in the same order.
    | 'markPrices'
    // The platform's own Sell fills of one contract for the caller's user today (read-only; a strategy's reconcile uses it, see bookkeeping.platformSells).
    | 'platformSells'
    | 'getContractByPriceRange'
    | 'getToken'
    | 'manualBuy'
    // The trading page's orders at the price the user clicked (order/lockedEntry.ts, lockedSquareOff.ts, lockedOrders.ts). New request types on purpose: an
    // order process that predates them answers 'Unknown request type', so a newer frontend can never have a locked-price click executed at market.
    // manualBuyLocked: resting limit buy { contract | (index, right, strikePrice), token, limitPrice, target?, completeStop?, broker? } -> { results }.
    // squareOffLocked: resting limit sell of an open position { token, broker?, price, quantity? } -> { results }.
    // cancelUserOrder: cancel one of the caller's resting locked-price orders { broker, orderId }. userOrderState: read-only, every user's pending ones.
    | 'manualBuyLocked'
    | 'squareOffLocked'
    | 'cancelUserOrder'
    | 'userOrderState'
    | 'setTargetStopLoss'
    | 'antPlaceCoverOrder'
    | 'reloadSession'
    | 'reloadUserLimits'
    | 'reconcileBrokerPositions'
    // Whether each broker's saved session is valid right now (read-only). The strategies process waits on this before its startup reconcile.
    | 'brokerSessions'
    // Rebuilds the order process's open trades from Mongo alone (no broker read, no login). The strategies process asks for it at startup.
    | 'restoreFromMongo'
    // End-of-day / on-demand broker -> Mongo sync (npm run sync, POST /sync): returns the per-broker report. Reads brokers, writes Mongo, places no order.
    | 'eodSync'
    | 'updateUserSettings'
    // Runtime per-(user, broker) investment cap for the rest of the local day (BulkPcr loss-trip cut). payload: { broker, cap }.
    | 'setBrokerInvestmentCap'
    | 'openTrades'
    // Bare (unprotected, self-monitored) execution path used by LegManager
    // (ContinuousStrategy/SupportResistanceStrategy) - broker-resolved per userId
    // via bookkeeping.getUserBroker in orderProcess.ts's handlers, the same
    // convention buyIndex/manualBuy/squareOff already use for real users. Not
    // broker-specific despite the historical "Kite" naming these replaced -
    // see orderProcess.ts's case 'buyContractBare' etc.
    | 'buyContractBare'
    | 'placeLimitBuyBare'
    | 'cancelOrderBare'
    | 'getContractByPriceRangeBare'
    | 'getPCR'
    | 'getATMTokens'
    // Broker-agnostic freeze-quantity-chunked buy/squareoff (see
    // src/processes/order/chunkedOrder.ts) - only Breeze is wired up today
    // (BulkPcrStrategy's use case), but the dispatch already branches on
    // getBrokerExecutor(userId) so extending to other brokers is additive.
    | 'chunkedBuyIndex'
    | 'chunkedSquareOff'
    // LIMIT-priced counterpart of chunkedSquareOff - places resting sells at
    // a caller-chosen price instead of squareOffChunked's immediate market/
    // current-bid exit (see chunkedOrder.ts's squareOffLimitChunked).
    | 'chunkedSquareOffLimit'
    // POST /order/lock-profits: limit-sell every open long of a strategy or listed frontend user at the locked price (see order/lockProfits.ts). payload: { broker? }.
    | 'lockProfits'
    // Broker-uniform query of this app's own pending-order trackers (pendingAntLimitOrders.ts
    // and its kite/breeze/prism siblings - all four share the same {quantity, action, ...}
    // shape) for a given tsym, filtered to SELL orders only. Added for BulkPcrStrategy.reconcile()
    // to check whether an exit sell already survived from before a crash (live 2026-10-21 -
    // reconcile's no-persisted-state fallback was placing a brand-new sell on top of one still
    // resting from before the incident, oversubscribing the sell quantity and triggering a
    // broker margin-shortfall rejection, not a broker netting bug) before placing a duplicate.
    | 'getPendingSells'
    // Read-only: this user's resting limit BUYS of one contract on one broker, as the pending-order tracker holds them, with the filled quantity
    // the last poll saw while still open (`seenFilled`). payload: { broker, tradingSymbol }.
    | 'getPendingBuys'
    // Live net position of one contract on one broker, read inside `order` (where the broker sessions live). Strategies used to import
    // the executors directly and query through a second, unmanaged session in their own process.
    | 'getLiveQuantity'
    // Read-only: the broker's live net quantity of one contract plus what this platform's bookkeeping holds open on it per user, so a strategy can
    // tell a position closed outside the platform from lots another strategy of this platform holds (LegManager.reconcileLegsWithBroker).
    | 'contractHolders'
    // Books the Buy of an entry whose outcome was unknown but that filled at the broker (ExpiryStrategy.adoptUnknownEntry); see bookkeeping.bookAdoptedBuy. payload: { broker, tradingSymbol, token, quantity, price }.
    | 'bookAdoptedBuy'
    // ANT-specific (not broker-generic like the 'Bare' family above, which
    // has no ant branch) - used by TopStockOptionsOpeningGapStrategy, which
    // runs in the separate `strategies` process and so cannot call
    // antExecutor.ts's enterPosition/placeLimitSellBareOnAnt directly (those
    // rely on bookkeeping.ts/exitMonitor.ts/pendingAntLimitOrders.ts
    // singletons that only do anything useful inside `order`). Plain buy,
    // no bracket/cover/target broker-side - target is recorded on the Trade
    // and the caller places its own separate resting sell via
    // 'antPlaceLimitSellBare' right after.
    | 'antBuyTargetOnly'
    | 'antPlaceLimitSellBare'
    // Broker-parameterized counterpart of 'antPlaceLimitSellBare' - same
    // plain resting-limit-sell-only shape, dispatched by an explicit
    // `broker` field (kite/breeze/ant) instead of being ANT-only, so
    // TopStockOptionsOpeningGapStrategy's kite/breeze legs can place
    // their own target-only resting sell too.
    | 'brokerPlaceLimitSellBare'
    // Broker-dispatched (see orderProcess.ts's case comment). The generic 'Bare' family above
    // (buyContractBare/sellContractBare/placeLimitBuyBare/cancelOrderBare/getContractByPriceRangeBare)
    // takes an optional explicit `broker` in its payload: antLegOps.ts passes 'ant' for the ANT hedge/refill legs.
    | 'cancelRestingLimitSells'
    // Rests the open quantity of a calculated-stop strategy's position as a limit sell at the stop price (order/stopSell.ts). payload: { broker, tradingSymbol, price }.
    | 'restStopSell'
    | 'cancelRestingLimitBuys'
    // ButterflyStrategy's narrow sell-to-open/buy-to-close exception (see
    // Kite.ts's NEVER-SHORT GUARD comment and bookkeeping.recordShortFill) -
    // dispatches per-broker in orderProcess.ts. 'resolveOptionContract' is a
    // read-only strike+right -> {tsym, token, exchange} lookup, broker-dispatched
    // to each broker's own contract master, used by ButterflyStrategy to resolve
    // all 4 of its legs before placing anything.
    | 'butterflySellToOpen'
    | 'butterflyBuyToClose'
    // Long-side (buy-to-open/sell-to-close) legs, explicit-broker dispatch. NOT the
    // existing 'buyContractBare'/'sellContractBare' (those resolve broker via
    // bookkeeping.getUserBroker(userId) - a per-USER setting, wrong for one strategy
    // instance that runs several brokers' legs concurrently within one tick) nor
    // 'buyContract' alone (prism-only, no kite/breeze
    // equivalent with this same explicit-broker shape). Mechanically identical to the
    // existing bare buy/sell primitives per broker - just dispatched by an explicit
    // `broker` field in the payload instead of a per-user default.
    | 'butterflyBuyLeg'
    | 'butterflyCloseLeg'
    | 'resolveOptionContract'
    // Attaches an absolute target/stop-loss to an already-open (filled limit buy) position - kite GTT, ant in-app exitMonitor. payload: { broker, tradingSymbol, targetPrice, stopLossPrice }.
    | 'attachProtection'
    // Undoes attachProtection (deletes the Kite GTT, drops the exitMonitor watch) before a manual close. payload: { broker, tradingSymbol }.
    | 'cancelProtection'
    // Last traded price of one option contract from its broker's quote API. payload: { tradingSymbol, token, exchange }.
    | 'getOptionLtp'
    // Read-only: THE order price for an order intended as a market / LTP order - BUY: REST best bid rounded down, SELL: REST best offer rounded up (orderPrice.ts).
    // payload: { tradingSymbol, token, exchange, side: 'BUY' | 'SELL', broker } -> { price, bid, ask, ltp, spread }.
    | 'getOrderPrice'
    // Read-only: the in-memory paper book (open paper legs, resting paper orders, the day's paper fills) for GET /broker/paper/positions|trades.
    | 'paperBook';

export interface OrderRequest {
    kind: 'request';
    id: string;
    type: OrderRequestType;
    userId: string;
    payload: any;
}

// Prefix on an error that is a DEFINITE refusal (the order never reached the broker). Absent = outcome unknown.
export const NOT_PLACED_TAG = '[NOT_PLACED]';
// The opposite verdict: the order may be live or filled at the broker (a fill wait could not settle it). Never retry blind.
export const ORDER_MAY_BE_LIVE_TAG = '[ORDER_MAY_BE_LIVE]';
// A buy that WAS placed and is confirmed over with nothing filled (its fill wait cancelled it). Separate from NOT_PLACED on purpose:
// consumers of NOT_PLACED retry or re-arm at once, which after a whole fill wait would be a re-buy loop.
export const NOT_FILLED_TAG = '[NOT_FILLED]';
// Same verdict, raised by the strategies-side antLegOps.buy (not by the order process) for an ANT buy whose fill could not be
// confirmed. Lives here beside its sibling tag so the two are checked together (LegManager.isUnconfirmedBuyError).
export const HEDGE_UNCONFIRMED_TAG = '[HEDGE_UNCONFIRMED]';

export interface OrderResponse {
    kind: 'response';
    id: string;
    ok: boolean;
    result?: any;
    error?: string;
}

// Unsolicited push from order -> strategies when a broker fill/GTT-trigger comes in.
export interface FillNotification {
    kind: 'fill';
    userId: string;
    trade: any;
    // The user's net open quantity of this trade's token on this trade's broker AFTER the fill was booked (0 = flat). Computed in
    // the order process at the moment the fill is announced, so a consumer never has to reconstruct it from the fill stream (which
    // loses positions held from before a restart and double-counts around one).
    openQuantity?: number;
}

// Unsolicited push from order -> frontend on any trades/closedTrades mutation
// (fills, closes, target/SL edits) - broader than FillNotification, feeds
// GET /positionstream. No payload - frontend re-requests 'stats' and re-filters
// per connected user, same as the original per-connection filter in server.ts.
export interface PositionsChangedNotification {
    kind: 'positionsChanged';
}

// Unsolicited push from order -> strategies when a resting limit order is
// cancelled/rejected (e.g. a DAY-validity order expires unfilled at end of session).
// Allows strategies like BulkPcrStrategy to detect and re-place exits that were
// orphaned by broker cancellation, rather than silently abandoning the position.
export interface OrderCancelledNotification {
    kind: 'cancelled';
    userId: string;
    tradingSymbol: string;
    instrumentToken: string;
    quantity: number;        // qty that was resting in the cancelled/rejected order
    exchange: 'NFO' | 'BFO';
    action: 'Buy' | 'Sell';
    broker: BrokerName;
    orderId: string;
    reason: 'CANCELLED' | 'REJECTED';
    // The broker's own rejection remark (e.g. a margin-shortfall message), when available.
    // Only populated on the ANT path today (AliceBlue's rejreason field) - other brokers'
    // pending-order pollers don't yet surface an equivalent.
    rejectReason?: string;
}

// What a chunked buy/sell run returns over the wire (produced by processes/order/chunkedOrder.ts).
export interface ChunkedFillResult {
    quantity: number;
    avgPrice: number;
    // Set when the run stopped early and the cancel of the unfilled remainder FAILED: `quantity` is booked, but the remainder
    // may still be resting at the broker and fill later. A caller must not re-arm or retry the entry.
    orderMayBeLive?: true;
}
