// This host is dual-stack and Node's Happy-Eyeballs connection logic prefers
// IPv6 when both are available, which bypasses Kite's AND AliceBlue/ANT's
// IPv4-only order-placement allowlists. dns.setDefaultResultOrder('ipv4first')
// looks like the fix but does NOT actually change the connected family
// (confirmed live - autoSelectFamily doesn't honor it); forcing IPv4
// process-wide (via NODE_OPTIONS) does work but broke Breeze, whose
// registered "static IP" is apparently the IPv6 address, not IPv4 - see
// orchestrator.ts's note. So the override is scoped to just the specific
// hostnames that need it (see kiteDns.ts) - `order` is the only process that
// calls api.kite.trade (Kite) AND the one that places/cancels/exits ANT
// orders via a3.aliceblueonline.com, so it's installed here.
import '../util/tz'; // pin TZ=Asia/Kolkata before any other module reads the clock
import { installIpv4OnlyHostOverride } from './order/kiteDns';
installIpv4OnlyHostOverride();

import { TRACKERS, TRACKER_BROKERS } from './order/pendingTrackers';
import { BROKER_TO_FEED_SOURCE, DEFAULT_FEED_SOURCE } from '../ipc/feedSource';
import { runLockProfits, LockProfitsResult } from './order/lockProfits';
import { liveLockDeps } from './order/lockProfitsWiring';
import { priceBook, syncPositionSubscriptions } from './order/priceBook';
import { FRONTEND_STRATEGY_TYPE } from '../util/frontendUsers';
import { ownSocketTracker } from '../ipc/ownSocket';
import { verifyMasterFiles } from '../util/masterFiles';
import { DataLink } from '../ipc/DataLink';
import net from 'net';
import { placeEquityDelivery } from '../momentum/equityDelivery';
import fs from 'fs';
import Log from '../util/Log';
import Mongo from '../tools/mongo';
import { ensureOrderIndexes } from './order/orderOwners';
import { isScalpUser } from '../util/scalpUser';
import configService from '../prism/ConfigService';
import { writeJsonLine, readJsonLines } from '../ipc/jsonLines';
import { ORDER_SOCKET_PATH, NOT_PLACED_TAG, NOT_FILLED_TAG, ORDER_MAY_BE_LIVE_TAG, OrderRequest, OrderResponse, FillNotification, PositionsChangedNotification, OrderCancelledNotification } from '../ipc/orderProtocol';
import bookkeeping, { MongoRestoreResult, EodBrokerReport } from './order/bookkeeping';
import { onEntryFill, onEntryCancelled } from './order/entryExits';
import { sweepWaitedBuys, cancelWaitedBuysOf, WaitedBuyCanceller } from './order/waitedBuys';
import { loadKeptGttSells } from './order/splitSell';
import { lockedBuyOnBroker, loadLockedEntries, LockedBuyResult } from './order/lockedEntry';
import { squareOffAtPrice, sweepUserExits, onExitFill, loadUserExits } from './order/lockedSquareOff';
import { userOrderState, pendingLockedOrders, cancelLockedOrder, onLockedFill, onLockedTrackerCancel, sweepPartialBuys, setLockedCanceller } from './order/lockedOrders';
import { buyIndexOnKite, manualBuyOnKite, setTargetStopLoss, pollGttFills, reconcileManualSells } from './order/kiteExecutor';
import * as antExecutor from './order/antExecutor';
import { getOrderPrice } from './order/orderPrice';
import { buyIndexOnBreeze, manualBuyOnBreeze, getMarketableBreezeBuyPrice, tsymFor } from './order/breezeExecutor';
import { attachProtection, cancelProtection } from './order/attachProtection';
import { restStopSell, keepStopSellResting } from './order/stopSell';
import { errorText } from '../util/brokerRetry';
import { markRestingSellTrim, runRestingSellTrim, startRestingSellTrims, sweepRestingSellTrims } from './order/restingSellTrim';
import type { CancelledListener } from './order/pendingOrderTracker';
import { isLockedSell, onLockedSellCancelled, recordLockedSells, loadLockedSellsFromMongo } from './order/lockedSells';
import { buyChunked, marketBuyBareChunked, squareOffChunked, squareOffAutoChunked, squareOffLimitChunked } from './order/chunkedOrder';
import BreezeContractMaster, { breezeTsym } from '../breeze/BreezeContractMaster';
import Breeze from '../breeze/Breeze';
import KiteContractMaster from '../kite/KiteContractMaster';
import AntContractMaster from '../ant/AntContractMaster';
import { getSpotLtp } from './order/spotQuote';
import { beginnerBuy, pickBeginnerStrike } from '../beginnerBuy';
import PrismContractMaster from '../prism/PrismContractMaster';
import Prism from '../prism';
import BreezeOrderNotifyStream from '../breeze/BreezeOrderNotifyStream';
import { parseBrokerTime } from './order/timedFills';
import AntOrderNotifyStream from '../ant/AntOrderNotifyStream';
import { onRestingTick, requestCheck, startRestingWatch } from './order/restingWatch';
import * as exitMonitor from './order/exitMonitor';
import { startMirrorBuy, undoMirrorBuy, onUserSell, mirrorSetTargetStopLoss, forgetRestingMirror, type MirrorLeg, type MirrorHook } from './order/mirror';
import { isRealUser } from '../util/realUser';
import * as prismExecutor from './order/prismExecutor';
import { getBrokerExecutor, getExecutorByBroker } from './order/brokerExecutors';
import { onPaperTick, paperBookSnapshot, restorePaperBook } from './order/paperExecutor';
import { BrokerExecutor, withSellLock, OrderAlreadyFilledError, waitUntilNotResting } from './order/BrokerExecutor';
import Kite from '../kite/Kite';
import ANT from '../ant/ANT';
import { markPrices } from './strategies/markPrice';
import NorenRestApi from '../prism/RestAPI';
import { USER_LOSS_LIMIT, DEFAULT_LOT_LIMIT, CALL } from '../constants';
import { resolveMaxInvestment, investmentForBroker } from '../prism/configVocabulary';
import { getUser, getAllUsers } from '../user';
import { OptionQuote, Trade } from '../model/model';
import { isPastExpirySquareOffTime, isPastSensexExpirySquareOffTime, isPastReconcileTime, isPastTime } from '../util/marketHours';
import { effectiveEodReconcileTime } from '../util/eodReconcile';
import { localDayKey } from '../strategy/dayKey';
import { normalizeBrokerName, configuredBrokersOf } from '../util/brokerName';
import { brokerClientFor } from '../broker/brokerClients';
import { exchangeForIndex, exchangeForTsym } from '../util/underlyings';
import type { BrokerName } from '../util/brokerName';

// Defense-in-depth: an unhandled promise rejection anywhere in this process
// (e.g. a fire-and-forget Mongo write - see bookkeeping.ts's
// _processTradeEvent/checkDrawdownNotification/persistClosedTrade) would
// otherwise crash the whole `order` process on Node's default
// unhandledRejection behavior, losing all in-flight risk state
// (bookkeeping.trades, pending order attribution, GTT tracking, P&L). Log
// and keep running instead - deliberately no process.exit() here.
process.on('unhandledRejection', (reason) => {
    Log.log('[order] Unhandled promise rejection (process kept alive):', reason);
});

// Entry point for the `order` process - the IPC server. `strategies` and
// `frontend` connect to it as clients over a Unix domain socket (siblings can't
// use Node's fork()-only IPC directly, and `order` is the stable side on purpose:
// when `strategies` gets killed/respawned for a code change, it just reconnects -
// `order`'s live broker sessions and GTTs are never touched). Its stdin/stdout
// also take ticks over the data socket, solely so exitMonitor.ts can watch
// useGTT=false trades against live option ticks (see orderProcess.ts's onTick below).

const clients = new Set<net.Socket>();

type OrderNotification = FillNotification | PositionsChangedNotification | OrderCancelledNotification;
const notificationListeners: Array<(msg: OrderNotification) => void> = [];
// In-process subscribers (the merged trading process's strategies side) get every push the socket clients get.
export function onNotification(listener: (msg: OrderNotification) => void): void {
    notificationListeners.push(listener);
}

function broadcast(msg: OrderNotification) {
    for (const c of clients) writeJsonLine(c, msg);
    for (const l of notificationListeners) {
        try { l(msg); } catch (e) { Log.log('[order] in-process notification listener threw:', e); }
    }
}

// A frontend user's sell (squareoff, target/stop hit, force-close, expiry) closes the matching share of the admin's mirror leg.
bookkeeping.onFill(onUserSell);
// Daily-drawdown open P&L falls back to the position's own broker last price when ANT's REST quote is slow or fails.
bookkeeping.setBrokerPriceSource((broker) => brokerLastPrices(broker));
// A filled resting limit entry (a contractor's recommendation, and the admin's mirror of it) gets its target and stop-loss (order/entryExits.ts).
bookkeeping.onFill((userId, trade) => { void onEntryFill(userId, trade); });
// The trading page's resting orders at the clicked price: record the outcome of a fill, close a square-off's record once the position is gone.
bookkeeping.onFill((userId, trade) => { onLockedFill(userId, trade); onExitFill(userId, trade); });
setLockedCanceller((broker, userId, orderId, exchange) => getBrokerExecutor(userId, broker).cancelOrder(orderId, exchange));

bookkeeping.onFill((userId, trade) => {
    // Net open quantity of this token once the fill is booked (listeners run after booking), summed over every broker on the same
    // tick feed: the strategies process keys its subscription by (user, feed, token), and kite and ant share the ANT feed.
    const feedOf = (broker?: string) => BROKER_TO_FEED_SOURCE[(broker ?? 'kite') as keyof typeof BROKER_TO_FEED_SOURCE];
    const feed = feedOf(trade.broker);
    const openQuantity = bookkeeping.getOpenTrades(userId)
        .filter((t) => t.token === trade.token && feedOf(t.broker) === feed)
        .reduce((sum, t) => sum + Math.max(0, Number(t.quantity) || 0), 0);
    broadcast({ kind: 'fill', userId, trade, openQuantity });
});

bookkeeping.onPositionsChanged(() => {
    broadcast({ kind: 'positionsChanged' });
});

for (const trackerBroker of TRACKER_BROKERS) TRACKERS[trackerBroker].onCancelled(trackerCancelListener(trackerBroker));

function trackerCancelListener(trackerBroker: (typeof TRACKER_BROKERS)[number]): CancelledListener {
    return (userId, tradingSymbol, instrumentToken, quantity, exchange, action, broker, orderId, reason, rejectReason) => {
        onLockedTrackerCancel(broker, orderId, quantity, reason, rejectReason);
        if (action === 'Buy') { void onEntryCancelled(userId, orderId); void forgetRestingMirror(userId, instrumentToken); }
        // A calculated-stop sell is placed again at its price by the order side (order/stopSell.ts); the strategies are not told.
        const stopPrice = action === 'Sell' ? TRACKERS[trackerBroker].stopPriceOf?.(orderId) : undefined;
        if (stopPrice !== undefined) {
            void keepStopSellResting(userId, broker, tradingSymbol, stopPrice, rejectReason ? `${reason}: ${rejectReason}` : `was ${reason}`)
                .catch((e) => Log.log(`[order] ALERT: could not keep the stop sell of ${tradingSymbol} (${userId}) resting:`, e));
            return;
        }
        // A locked-price sell (max-profit trip) is re-placed here at its locked price, owned by the order side whether or not a strategy is
        // enabled (order/lockedSells.ts). Handled = the strategies are not told (their resting-sell bookkeeping stays right).
        if (action === 'Sell' && isLockedSell(broker, orderId)) {
            void onLockedSellCancelled(userId, tradingSymbol, quantity, action, broker, orderId, reason, rejectReason)
                .catch((e) => { Log.log('[order] ALERT: lockedSells handler threw:', e); return false; })
                .then((handled) => { if (!handled) broadcast({ kind: 'cancelled', userId, tradingSymbol, instrumentToken, quantity, exchange, action, broker, orderId, reason, rejectReason }); });
            return;
        }
        broadcast({ kind: 'cancelled', userId, tradingSymbol, instrumentToken, quantity, exchange, action, broker, orderId, reason, rejectReason });
    };
}

// exitMonitor watches live ticks for every monitored trade (both in-app
// target/SL monitoring and the watch-only mode used for GTT/bracket trades'
// live P&L) but has no way to call bookkeeping directly (circular import -
// see exitMonitor.ts's onPriceUpdate comment). Without this, a monitored
// trade's lastTradePrice kept updating in memory but nothing ever told
// /positionstream's already-connected clients to re-fetch and push it - the
// displayed price only changed on the next unrelated trade event (fill/close/
// target-SL edit), not on the price tick itself.
exitMonitor.onPriceUpdate(() => bookkeeping.triggerPositionsChanged());
// Chunked entries register one detached Trade per chunk - exits and live prices must act on the bookkeeping aggregate.
// Breeze has no broker-side bracket: exitMonitor squares a Breeze position off (chunked) when its target / stop is crossed.
exitMonitor.onExit('breeze', async (trade, exchange, minSellPrice) => {
    await squareOffChunked(getBrokerExecutor(trade.user, 'breeze'), trade.user, trade.tsym, trade.quantity, exchange, undefined, minSellPrice);
});
exitMonitor.onStopRest(async (trade, broker, price) => { await restStopSell(trade.user, broker, trade.tsym, price); });
exitMonitor.setLockSellResolver((t, broker) => {
    const locked = (TRACKERS[broker as keyof typeof TRACKERS]?.find(t.user, t.tsym) ?? [])
        .filter((o) => o.action === 'Sell' && Number((o as { lockPrice?: number }).lockPrice) > 0)
        .map((o) => Number((o as { price?: number }).price));
    return locked.length ? Math.max(...locked) : undefined;
});
exitMonitor.setAggregateResolver((t, broker) =>
    bookkeeping.trades.find((x) => x.tsym === t.tsym && x.user === t.user && (x.broker === broker || (x.broker === undefined && broker === 'kite'))));

// AntOrderNotifyStream.connect() throws (rather than retrying) when the ANT
// session isn't there yet or was issued on an earlier day (ANT.loadSession
// already discards those) - getUserSession() is null in exactly that case, so
// gate on it instead of letting connect() fail every time this process starts
// before the day's ANT login has happened.
// Non-platform sells (the user's own app orders, a broker's auto square-off) are booked when they HAPPEN (user decision 2026-11-20): the order-update
// streams hand every row of the account to bookkeeping.noteBrokerOrderEvent, which triggers the attribution for a sell whose order id is not the
// platform's. Whether a stream delivers orders the platform did not place is NOT established (no such row exists in the logs; the ANT stream did not
// deliver the broker's own 2026-11-11 15:16 square-off), so the safety poll below stays on for every broker.
AntOrderNotifyStream.onOrderRow = (d) => {
    const filled = Number(d.flqty) > 0 || d.reporttype === 'Fill';
    if (filled || ANT.isTerminalRejectOrCancel(d.status)) requestCheck('ant', String(d.norenordno));
    void bookkeeping.noteBrokerOrderEvent('ant', { orderId: String(d.norenordno), side: d.trantype === 'S' ? 'Sell' : d.trantype === 'B' ? 'Buy' : null, tsym: d.tsym ? String(d.tsym) : undefined, filled, fillAt: parseBrokerTime(d.fltm) });
};
BreezeOrderNotifyStream.onPush = (d) => {
    const filled = d.orderStatus === 'Executed' || d.orderStatus === 'Partially Executed';
    requestCheck('breeze', String(d.orderReference ?? d.orderPipeId ?? ''));
    void bookkeeping.noteBrokerOrderEvent('breeze', { orderId: String(d.orderReference ?? d.orderPipeId ?? ''), side: d.orderFlow === 'Sell' ? 'Sell' : d.orderFlow === 'Buy' ? 'Buy' : null, filled, fillAt: parseBrokerTime(`${d.messageDate ?? ''} ${d.messageTime ?? ''}`.trim()) });
};
bookkeeping.setPendingOrderSource((b) => TRACKERS[b].all());

// A broker-owned exit (a Kite GTT) is booked by the GTT poll: run it at once when a tick reaches its level, not only every 60 s.
let lastGttPollAsked = 0;
function pollGttSoon(): void {
    if (Date.now() - lastGttPollAsked < 2_000) return;
    lastGttPollAsked = Date.now();
    pollGttFills().catch((e) => Log.log('[order] early GTT poll failed:', e?.message ?? e));
}
exitMonitor.onBrokerExitLevel((_trade, broker) => { if (broker === 'kite') pollGttSoon(); });
bookkeeping.onOutsideClose({ mark: markRestingSellTrim, run: runRestingSellTrim });

function connectAntOrderNotifyIfSessionValid(context: string): void {
    if (!ANT.getInstance().getUserSession()) {
        Log.log(`[order] ANT session not valid for today (${context}) - skipping AntOrderNotifyStream connect until next ANT login`);
        return;
    }
    AntOrderNotifyStream.getInstance().connect().catch((e) => Log.log('[order] AntOrderNotifyStream connect failed (ANT fills will not resolve until this connects):', e));
}

// Same gating reasoning as connectAntOrderNotifyIfSessionValid above, adapted
// for Breeze's async hasValidSession() (a REST round-trip, unlike ANT's
// synchronous local session-file check) - waitForBreezeFill's push path
// (breezeExecutor.ts) silently degrades to REST polling if this never
// connects, so a failed/skipped connect here is non-fatal, just slower fills.
async function connectBreezeOrderNotifyIfSessionValid(context: string): Promise<void> {
    if (!(await Breeze.getInstance().hasValidSession())) {
        Log.log(`[order] Breeze session not valid (${context}) - skipping BreezeOrderNotifyStream connect until next Breeze login`);
        return;
    }
    BreezeOrderNotifyStream.getInstance().connect().catch((e) => Log.log('[order] BreezeOrderNotifyStream connect failed (Breeze fills will fall back to REST polling):', e));
}

// The IPC payload names the contract `tradingSymbol`; `tsym` (the old wire name, and still what /order/squareoff?tsym= and a strategies
// process started before a hot restart send) is accepted too.
function payloadTradingSymbol(payload: any): string {
    return payload.tradingSymbol ?? payload.tsym;
}


// Shared guard for every buy-style request type: check canPlaceOrder, reserve
// the slot via bookkeeping.markPending() (so a concurrent request for the same
// user sees the reservation - see bookkeeping.markPending's doc comment), then
// run the actual broker call.
//
// On success, the broker call itself is responsible for releasing the
// reservation - synchronously, via bookkeeping.recordFill, for every market
// order here; asynchronously, later, via pollPendingLimitOrders'/
// pollPendingBreezeLimitOrders' recordFill, for placeLimitBuyBare specifically.
// Either way this function must
// NOT release on success, or it would double-release / release too early for
// the limit-order case.
//
// On a thrown/rejected broker call, release it here - this is the leak fix:
// previously pendingUsers was never cleared on this path, so a single failed
// order (broker rejection, network error, waitForFill timeout) permanently
// blocked that user's future orders until process restart.
// chunkedBuyIndex's quantity: -1 convention - "spend whatever maxInvestment
// headroom is left" instead of a fixed quantity. Resolved here, once a
// broker-specific price estimate exists, rather than in BulkPcrStrategy
// itself (which never sees per-broker pricing - see chunkedBuyIndex's
// payload). Returns a lot-aligned quantity, or an error string when there's
// no headroom (or the computed quantity would be 0 for some other reason),
// so callers can respond with ok:false instead of placing a zero-quantity
// order.
// Which broker a given request's canPlaceOrder/markPending/releasePending
// reservation should be scoped to - maxInvestment is now checked per (user,
// broker), not pooled across every broker a multi-broker strategy
// pseudo-user trades under (see bookkeeping.canPlaceOrder's own comment).
// Matches each request type's own actual broker dispatch: the explicit-
// broker families (antXxx, breezeBuyIndex, buyContract/prism) always trade
// that one broker regardless of the user's configured default, so they're
// hardcoded here rather than resolved from bookkeeping.getUserBroker, which
// would give the wrong answer for a user whose default broker setting
// differs from the broker this specific request type always uses.
// chunkedBuyIndex/butterflyBuyLeg/butterflySellToOpen already carry an
// explicit `broker` field in their payload (multi-broker-per-user support -
// see orderProtocol.ts's own comments on those types) - use it when present.
// Every other (single-implicit-broker-per-user) type falls back to
// bookkeeping.getUserBroker(userId), identical to how its own handler
// resolves which broker to actually call.
function resolveRequestBroker(req: OrderRequest): string {
    switch (req.type) {
        case 'antPlaceCoverOrder':
        case 'antBuyTargetOnly':
            return 'ant';
            return 'breeze';
        case 'buyContract':
            return 'prism';
        case 'manualBuy': // a multi-broker user's buy is placed once per broker, each request carrying its own payload.broker
        case 'chunkedBuyIndex':
        case 'butterflyBuyLeg':
        case 'butterflySellToOpen':
            return normalizeBrokerName(req.payload?.broker) || bookkeeping.getUserBroker(req.userId);
        // The generic Bare family: an explicit payload broker (a strategy running legs on a broker other than the user's default, e.g.
        // an ANT tree) wins, otherwise the user's own broker.
        case 'buyContractBare':
        case 'placeLimitBuyBare':
        case 'cancelOrderBare':
        case 'getContractByPriceRangeBare':
            return normalizeBrokerName(req.payload?.broker) || bookkeeping.getUserBroker(req.userId);
        default:
            return bookkeeping.getUserBroker(req.userId);
    }
}

// `knownLotSize` is the contract's own lot size as resolved by that broker's contract master
// (AntContractMaster/KiteContractMaster/BreezeContractMaster all already carry it on the
// resolved contract) - preferred over bookkeeping.getInstrumentLotSize(tsym), which only
// recognizes BANKNIFTY/FINNIFTY by name and silently falls back to 65 (NIFTY's lot size) for
// everything else, including SENSEX (actual lot size 20). That mismatch sized a real SENSEX
// order at 325 (5 x 65) instead of a multiple of 20 and got REJECTED at the broker (live
// 2026-10-21, BulkPcr-SENSEX's 11:05 slot, quantity=-1) - PrismContractMaster.findATMOption
// doesn't return a lot size today, so its caller omits knownLotSize and this still falls back
// to the guess for that one broker.
function resolveChunkedBuyQuantity(req: OrderRequest, pricePerUnit: number, tsym: string, knownLotSize?: number): { quantity: number; error?: undefined } | { quantity?: undefined; error: string } {
    if (req.payload.quantity !== -1) return { quantity: req.payload.quantity };
    const broker = resolveRequestBroker(req);
    const lotSize = knownLotSize && knownLotSize > 0 ? knownLotSize : bookkeeping.getInstrumentLotSize(tsym);
    const quantity = bookkeeping.resolveMaxInvestmentQuantity(req.userId, pricePerUnit, lotSize, broker);
    if (quantity <= 0) {
        return { error: `chunkedBuyIndex: quantity=-1 but no available investment headroom to size an order from (broker=${broker}, maxInvestment=${bookkeeping.getUserMaxInvestment(req.userId, broker)}, current=${bookkeeping.getCurrentInvestment(req.userId, broker)}, price=${pricePerUnit})` };
    }
    return { quantity };
}

// The contract a 'chunkedBuyIndex' buys, resolved per broker from the underlying's spot (`niftyLtp`, ANT-sourced for every
// broker): which instrument, its pre-trade price estimate and the order quantity (-1 = size from the investment headroom).
// `orderToken` is what the broker's executor is given (instrumentId); `token` is what the caller and bookkeeping key the position
// by (the ANT common token for kite, the broker's own id for breeze/ant/prism); `feedToken` (breeze only) is the ANT common
// token live ticks and resting-sell tracking key off. Live ticks for a kite-routed strategy arrive over the ANT feed, not Kite's
// own, so a kite position's token must be ANT's commonToken, never KiteContractMaster's instrumentToken.
interface ChunkedContract {
    tradingSymbol: string;
    orderToken: string;
    token: string;
    feedToken?: string | number;
    exchange: 'NFO' | 'BFO';
    supportsDriftCancel: boolean;
}
async function resolveChunkedContract(
    executor: BrokerExecutor,
    req: OrderRequest,
): Promise<{ contract: ChunkedContract; estimatedPrice: number; quantity: number } | { error: string }> {
    const broker = executor.brokerName;
    if (broker !== 'breeze' && broker !== 'kite' && broker !== 'ant' && broker !== 'prism') {
        return { error: `chunkedBuyIndex: broker '${broker}' not yet supported (breeze/kite/ant/prism only)` };
    }
    const optionType = req.payload.right === CALL ? 'CE' : 'PE';
    const niftyLtp = req.payload.niftyLtp;
    if (!Number.isFinite(niftyLtp)) return { error: `chunkedBuyIndex (${broker}): niftyLtp is required and must be a finite number` };
    // index threaded through (never hardcoded NIFTY): a SENSEX-configured instance resolves a BFO contract against the SENSEX spot
    // it passes as niftyLtp.
    const index = req.payload.index === 'SENSEX' ? 'SENSEX' : 'NIFTY';
    const ant = AntContractMaster.getInstance();
    // Entry strike (ATM shifted OTM by days to expiry), computed once so every broker resolves the same contract.
    const entryStrike = ant.entryStrike(niftyLtp, optionType, index);
    // ANT-sourced premium of the entry strike (kite, ant and prism size and price the order off it).
    const estimateAtmPrice = () => {
        return antExecutor.estimateOptionPrice(index, entryStrike, optionType);
    };

    let contract: ChunkedContract;
    let estimatedPrice: number;
    let lotSize: number | undefined;
    if (broker === 'breeze') {
        // Real pre-trade valuation (maxInvestment/perOrderCap must actually gate this order). The premium estimate is ANT-sourced
        // (getMarketableBreezeBuyPrice): Breeze's own getQuotes was observed returning a generic nginx "resource unavailable" page
        // live 2026-09-23, and niftyLtp is available here for free either way.
        const c = await BreezeContractMaster.getInstance().findATMOption(entryStrike, optionType, index);
        estimatedPrice = await getMarketableBreezeBuyPrice(c);
        lotSize = c.lotSize;
        // feedToken is resolved before the order is placed so a lookup failure cannot follow a live fill.
        contract = { tradingSymbol: tsymFor(c), orderToken: c.token, token: c.token, feedToken: ant.resolveCommonToken(index, optionType, { atmLtp: entryStrike }), exchange: c.exchange, supportsDriftCancel: false };
    } else if (broker === 'kite') {
        const c = await KiteContractMaster.getInstance().findATMOption(entryStrike, optionType, index);
        const commonToken = String(ant.resolveCommonToken(index, optionType, { atmLtp: entryStrike }));
        estimatedPrice = await estimateAtmPrice();
        lotSize = c.lotSize;
        contract = { tradingSymbol: c.tradingSymbol, orderToken: commonToken, token: commonToken, exchange: c.exchange, supportsDriftCancel: true };
    } else if (broker === 'ant') {
        // ANT's own token IS the live-tick token here (this order executes on ANT itself).
        const c = ant.findATMOption(entryStrike, optionType, index);
        estimatedPrice = await estimateAtmPrice();
        lotSize = Number(c.lotSize);
        contract = { tradingSymbol: c.tradingSymbol, orderToken: c.token, token: c.token, exchange: c.exch as 'NFO' | 'BFO', supportsDriftCancel: true };
    } else if (broker === 'prism') {
        // PrismContractMaster has no live-tick concept and no exchange field (derived from the index); the price estimate reuses
        // ANT, and it carries no lot size (resolveChunkedBuyQuantity falls back to a guess for that one broker).
        const c = PrismContractMaster.getInstance().findATMOption(entryStrike, optionType, index);
        estimatedPrice = await estimateAtmPrice();
        contract = { tradingSymbol: c.tradingSymbol, orderToken: c.token, token: c.token, exchange: exchangeForIndex(index), supportsDriftCancel: true };
    } else {
        const unreachable: never = broker;
        return { error: `chunkedBuyIndex: broker '${unreachable}' not yet supported (breeze/kite/ant/prism only)` };
    }
    const resolvedQty = resolveChunkedBuyQuantity(req, estimatedPrice, contract.tradingSymbol, lotSize);
    if (resolvedQty.error) return { error: resolvedQty.error };
    return { contract, estimatedPrice, quantity: resolvedQty.quantity };
}

async function placeOrderWithPendingGuard(
    req: OrderRequest,
    estimatedOrderValue: number | undefined,
    place: () => Promise<any>,
): Promise<OrderResponse> {
    // See reconcileInFlight's comment on 'openTrades' below - this is the
    // function that actually gates every real buy (buyIndex/antBuyIndex/
    // breezeBuyIndex/chunkedBuyIndex/manualBuy/buyContract/antManualBuy/
    // antPlaceCoverOrder all funnel through it), so it needs the same guard
    // 'canPlaceOrder'/'squareOff'/'openTrades' already have - otherwise a buy
    // arriving mid-reconcile can approve itself against still-incomplete
    // bookkeeping.trades, reopening the exact doubled-quantity failure mode
    // the reconcileInFlight mechanism exists to close.
    if (reconcileInFlight) await reconcileInFlight;
    const broker = resolveRequestBroker(req);
    // check + reserve is one atomic step per user: canPlaceOrder awaits (drawdown ledger reads), so two concurrent
    // requests could otherwise both pass against the same not-yet-reserved headroom.
    const gate = await withUserGate(req.userId, async () => {
        // A hedge re-buy / top-up (BulkPcr, placeLimitBuyBare / buyContractBare) re-opens a slot the investment cap already counted, so only that gate is skipped.
        const skipInvestmentCap = (req.type === 'placeLimitBuyBare' || req.type === 'buyContractBare' || req.type === 'chunkedBuyIndex') && req.payload?.hedgeRebuy === true;
        const validation = await bookkeeping.canPlaceOrder(req.userId, estimatedOrderValue, broker, skipInvestmentCap);
        if (!validation.allowed) return { reason: validation.reason } as const;
        return { entry: bookkeeping.markPending(req.userId, estimatedOrderValue, broker) } as const;
    });
    if (!('entry' in gate)) {
        return { kind: 'response', id: req.id, ok: false, error: `${NOT_PLACED_TAG} ${gate.reason}` };
    }
    const entry = gate.entry;
    try {
        const result = await bookkeeping.runWithReservation(req.userId, entry, place);
        // Chunk fills only consumed part of the reservation (see releasePending): the residual is estimate error, release it now.
        if (entry.filledInContext) bookkeeping.releaseReservation(req.userId, entry);
        // A resting limit buy returns only its order id and keeps its reservation until it fills or is cancelled: remember which
        // order owns it so either outcome releases exactly this one (bookkeeping.releaseReservationForOrder).
        const restingOrderId = (result as any)?.orderId;
        if (typeof restingOrderId === 'string' && restingOrderId && !entry.filledInContext) entry.orderId = restingOrderId;
        return { kind: 'response', id: req.id, ok: true, result };
    } catch (e) {
        // Identity release: if a chunk's fill already released this request's reservation, this is a no-op.
        bookkeeping.releaseReservation(req.userId, entry);
        throw e;
    }
}

// Serialises async sections per user (FIFO).
const userGates = new Map<string, Promise<void>>();
async function withUserGate<T>(user: string, fn: () => Promise<T>): Promise<T> {
    const prev = userGates.get(user) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const tail = prev.then(() => mine);
    userGates.set(user, tail);
    await prev;
    try {
        return await fn();
    } finally {
        release();
        if (userGates.get(user) === tail) userGates.delete(user);
    }
}

// Cancels any resting limit-sell order(s) tracked for this user+tsym before a
// force-close path market-sells the same still-open quantity - added
// 2026-09-22 alongside chunkedSquareOffLimit (BulkPcrStrategy's target-hit
// exit, which now leaves a limit sell resting indefinitely instead of
// filling near-instantly like the old market order it replaced). Without
// this, a drawdown-breach or expiry-day force-close firing while that
// resting order is still live would place a SECOND, independent sell for the
// same quantity - an oversell if both filled. Module-scoped (not nested
// inside main()) so handleRequest's 'cancelRestingLimitSells' IPC case
// (BulkPcrStrategy's hedge hand-off, see antLegOps.ts) can call it too.
//
// Returns filledQty: the TOTAL quantity, across every resting Sell order
// found for this tsym, that was confirmed already filled during cancellation
// (each broker's cancelOrderOnX throws OrderAlreadyFilledError specifically
// for this - see BrokerExecutor.ts). Per-order, not a single yes/no for the
// whole tsym (confirmed via code review: an earlier version collapsed this
// to one boolean, which meant ONE filled chunk of a multi-chunk
// squareOffLimitChunked position - see chunkedOrder.ts - made the caller
// skip the force-close for the ENTIRE trade, leaving any OTHER still-open
// chunk unprotected). Callers MUST subtract filledQty from trade.quantity
// before calling squareOff, and skip it entirely only if that leaves nothing
// left - never "proceed anyway" with the stale pre-fill trade.quantity, or
// they double-sell the portion that already closed.
//
// Returns cancelFailed: true if any cancel attempt failed for a reason OTHER
// than "already filled" (already gone, genuinely still open, network
// hiccup). A cancel failing for that reason means the resting order's true
// state is unknown - the pending-order poller self-heals its own tracking
// within 15s regardless, so the drawdown-breach/expiry-squareoff force-close
// paths below still proceed anyway for that order's quantity, but
// BulkPcrStrategy's hedge hand-off (cancelRestingLimitSells's caller) must
// NOT adopt the root leg on a failed cancel - see BulkPcrStrategy.ts's
// handOff.
// `action` selects which side's resting orders are cancelled; every force-close caller wants the default 'Sell', BulkPcrStrategy's
// resting re-buy cancel passes 'Buy' (the filledQty then is the quantity BOUGHT in the cancel window).
async function cancelAnyRestingLimitSell(executor: BrokerExecutor, userId: string, tsym: string, action: 'Sell' | 'Buy' = 'Sell'): Promise<{ filledQty: number; cancelFailed: boolean; error?: string }> {
    // Looks at ONLY this executor's broker's pending orders, not all four merged
    // together - BulkPcrAutoStartStrategy can now hold simultaneous
    // ant+prism positions on the identical tsym (both Noren/Omnesys-family
    // contract-symbol formats) under the same userId. Merging every
    // tracker's matches by tsym alone (as this used to) would hand a
    // Prism-tracked order id to antExecutor.cancelOrder() (or vice versa)
    // whenever both brokers happened to have a resting sell on the same
    // symbol at once - a foreign order id sent to the wrong broker's cancel
    // API, silently relying on that broker's API to reject it rather than on
    // correct routing.
    const pending = executor.findPendingOrders(userId, tsym).filter((o) => o.action === action);
    // Only orders of `action` are touched: a buy cancel never reaches a resting sell. The log lines name the side.
    const what = action === 'Buy' ? 'cancelRestingLimitBuys' : 'cancelAnyRestingLimitSell';
    const kind = action === 'Buy' ? 'buy' : 'sell';
    let filledQty = 0;
    let cancelFailed = false;
    let error: string | undefined; // why a cancel failed: the caller's retry back-off classifies it (util/brokerRetry.ts)
    const racedFill: string[] = [];
    for (const order of pending) {
        try {
            await executor.cancelOrder(order.orderId, order.exchange);
            Log.log(`[order] ${what}: cancelled resting limit ${kind} ${order.orderId} for ${tsym} (${userId})`);
        } catch (e) {
            if (e instanceof OrderAlreadyFilledError) {
                // e.filledQuantity is the broker-confirmed actual fill - may
                // be LESS than order.quantity (a genuine partial fill whose
                // remainder was cancelled, not filled). Using order.quantity
                // here would wrongly exclude that still-open remainder from
                // the force-close below, leaving it unprotected - see
                // docs/status/gaps.md's "Partial-fill accounting" entry.
                filledQty += e.filledQuantity;
                racedFill.push(order.orderId);
                Log.log(`[order] ${what}: ${order.orderId} (${tsym}, ${userId}) already filled qty=${e.filledQuantity}/${order.quantity}${action === 'Sell' ? ' - excluding the filled portion' : ''}`);
            } else {
                cancelFailed = true;
                error = errorText(e);
                Log.log(`[order] ${what}: cancel of the resting ${kind} failed for ${order.orderId} (${tsym}, ${userId}):`, e);
            }
        }
    }
    // A cancel that raced a fill leaves the order TRACKED (the poller books the fill, then untracks it). Until then the never-short guard
    // still counts it as a resting sell (live 2026-11-20 11:44:19: the replacement sell for the remaining 195 was refused with 'live=195,
    // resting sells=455' while the 260 fill of the cancelled 455 was booked 9 s later). So wait, bounded, until none of the raced orders is
    // tracked any more (fill booked); on timeout say so and go on - the caller's own guard/retry then decides.
    if (racedFill.length > 0) await waitUntilNotResting(() => executor.findPendingOrders(userId, tsym), racedFill, `${tsym} (${userId})`);
    return { filledQty, cancelFailed, ...(error ? { error } : {}) };
}

// Shared by the drawdown-breach liquidation and the expiry-day sweep so the two can never both
// square off the same position. A key is held from the moment a force-close starts until the
// trade has left bookkeeping.trades (its sell fill was booked) or FORCE_CLOSE_COOLDOWN_MS has
// passed - a squareoff call returning does not mean the sell has filled, so releasing on return
// would let the next sweep tick (or a second breach event) sell the same position again.
// A failed attempt releases at once so it is retried.
const FORCE_CLOSE_COOLDOWN_MS = 2 * 60_000;
// Keyed by the trade row itself (not user+token): a position split into chunks has several rows
// with the same token, and each must be force-closed.
const forceCloseStartedAt = new Map<Trade, number>();
// Rows that left bookkeeping.trades (fully sold) are never queried again, so drop their entries here.
function pruneForceCloseMap(): void {
    for (const t of Array.from(forceCloseStartedAt.keys())) {
        if (!bookkeeping.trades.includes(t)) forceCloseStartedAt.delete(t);
    }
}
function forceCloseActive(trade: Trade): boolean {
    const startedAt = forceCloseStartedAt.get(trade);
    if (startedAt === undefined) return false;
    if (!bookkeeping.trades.includes(trade) || Date.now() - startedAt > FORCE_CLOSE_COOLDOWN_MS) {
        forceCloseStartedAt.delete(trade);
        return false;
    }
    return true;
}
// Short-leg guard key, shared by the breach handler and the expiry sweep.
function shortCloseKey(t: { user: string; token: any }): string {
    return `${t.user}:${t.token}:short`;
}

// Cancels any resting limit sell for the trade, then sells what is left. Returns false when it
// skipped because a force-close for this trade is already underway.
async function forceCloseTrade(trade: Trade): Promise<boolean> {
    pruneForceCloseMap();
    if (forceCloseActive(trade)) {
        Log.log(`[order] forceCloseTrade: skipped ${trade.tsym} (${trade.user}) - a force-close is already in progress; will be retried by the next sweep once it expires`);
        return false;
    }
    forceCloseStartedAt.set(trade, Date.now());
    try {
        const executor = getBrokerExecutor(trade.user, trade.broker);
        // Quantity BEFORE the cancel: the pending-order poller may book a fill (shrinking
        // trade.quantity) while the cancel is in flight, and cancelAnyRestingLimitSell's
        // filledQty would then be subtracted a second time. The smaller of the two views is
        // correct in both orderings (fill booked during the cancel, or not yet booked).
        const quantityBefore = trade.quantity;
        const { filledQty: alreadyFilledQty } = await cancelAnyRestingLimitSell(executor, trade.user, trade.tsym);
        const remainingQty = Math.min(trade.quantity, quantityBefore - alreadyFilledQty);
        if (remainingQty <= 0) {
            // Key stays held (bounded by the cooldown) so the next sweep does not sell a position whose fill is not booked yet.
            Log.log(`[order] forceCloseTrade: ${trade.tsym} (${trade.user}) fully covered by already-filled sells - nothing to sell`);
            return true;
        } // see cancelAnyRestingLimitSell's comment - would double-sell
        // Trade has no `exchange` field - inferred from tsym (SENSEX = BFO).
        const exchange: 'NFO' | 'BFO' = exchangeForTsym(trade.tsym);
        await squareOffAutoChunked(executor, trade.user, trade.tsym, remainingQty, exchange);
        return true;
    } catch (e) {
        forceCloseStartedAt.delete(trade);
        throw e;
    }
}

// Last traded price per contract, read from the broker's own positions at call time (the daily-drawdown's fallback price). Not
// trade.lastTradePrice: that is only refreshed by live ticks for watched trades, and a row restored by reconcile (or any unwatched row)
// still holds its COST there. Keyed by the tsym bookkeeping uses for that broker. Throws when the broker's positions cannot be read.
async function brokerLastPrices(broker: string): Promise<Map<string, number>> {
    const client = brokerClientFor(broker);
    if (!client) throw new Error(`brokerLastPrices: no client for broker '${broker}'`);
    const raw: any = await client.getPositions();
    const prices = new Map<string, number>();
    const add = (tsym: unknown, price: unknown) => {
        const p = Number(price);
        if (typeof tsym === 'string' && Number.isFinite(p) && p > 0) prices.set(tsym, p);
    };
    if (broker === 'kite') {
        for (const r of raw?.net ?? []) add(r.tradingsymbol, r.last_price);
    } else if (broker === 'breeze') {
        for (const r of Array.isArray(raw) ? raw : []) add(breezeTsym(String(r.stock_code), String(r.expiry_date), r.strike_price, String(r.right).toLowerCase().startsWith('p') ? 'PE' : 'CE'), r.ltp);
    } else if (broker === 'prism') {
        // Shoonya position-book rows: tsym / lp (last price). The generic branch below reads tradingSymbol / ltp and never matched them,
        // so every prism position came back "no live price for this contract in the broker positions - not sold".
        for (const r of Array.isArray(raw) ? raw : []) add(r.tsym, r.lp);
    } else {
        for (const r of Array.isArray(raw) ? raw : []) add(r.tradingSymbol ?? r.tradingsymbol, r.ltp ?? r.last_price);
    }
    return prices;
}

// Lock-profits (POST /order/lock-profits and the combinedMaxProfit monitor): order/lockProfits.ts sells every open long of a strategy or a
// listed frontend user at the live tick price. Before anything is cancelled or sold: a disabled strategy takes no action at all, so with every
// strategy disabled nothing can buy behind the lock. The caller disables them in config.yml first; re-read it here so the lock never runs on a
// stale copy.
async function lockProfits(brokerArg: string | undefined, skipScalps = false): Promise<LockProfitsResult> {
    configService.reloadNow();
    const stillEnabled = (configService.getConfig().strategies || []).filter((st: any) => st.enabled && st.type !== FRONTEND_STRATEGY_TYPE).map((st: any) => st.userId || st.type);
    if (stillEnabled.length > 0) throw new Error(`lockProfits: strategies still enabled in config.yml (${stillEnabled.join(', ')}) - refusing to sell while they can buy (use POST /order/lock-profits, which disables them)`);
    await waitForReconcile();
    syncPositionSubscriptions(bookkeeping.trades);
    const deps = liveLockDeps();
    // A combined-limit trip leaves the scalps alone: they are outside the limits (util/scalpUser.ts).
    return runLockProfits(skipScalps ? { ...deps, covers: (user) => !isScalpUser(user) && deps.covers(user) } : deps, brokerArg);
}

// Read-only strike+right -> contract lookup, dispatched per-broker to each broker's own
// contract master. Used by ButterflyStrategy to resolve all 4 of its legs before placing
// anything. ant's findNearestExpiryOption returns `exch` (renamed to `exchange` here for a
// uniform return shape across all 4 brokers). Prism's contract master carries no exchange
// field at all - hardcoded here, same as the 'BFO' fallback below.
async function resolveOptionContractForBroker(
    broker: BrokerName,
    index: 'NIFTY' | 'SENSEX',
    strike: number,
    right: 'CE' | 'PE',
    skipNearestExpiryDay?: boolean,
    expiryOffset?: number
): Promise<{ tsym: string; token: string; exchange: 'NFO' | 'BFO' }> {
    return getExecutorByBroker(broker).resolveContract(index, strike, right, skipNearestExpiryDay, expiryOffset);
}

// Force-closes one ButterflyStrategy short leg (bookkeeping.shortTrades entry) via
// buy-to-close - used by the drawdown-breach and expiry-day safety nets, which otherwise
// only ever iterate bookkeeping.trades (long-only) and would leave a short leg completely
// unprotected. `shortTrade.broker` is always set by recordShortFill's callers; exchange is
// inferred from tsym, mirroring the same SENSEX/BFO convention used elsewhere in this file
// (onFill, resolveOptionContractForBroker) since Trade carries no exchange field of its own.
async function buyToCloseShortLegForUser(user: string, shortTrade: Trade): Promise<void> {
    const broker = shortTrade.broker;
    const exchange: 'NFO' | 'BFO' = exchangeForTsym(shortTrade.tsym);
    if (!broker) throw new Error(`buyToCloseShortLegForUser: missing broker for ${shortTrade.tsym}`);
    await getExecutorByBroker(broker).buyToClose(user, shortTrade.tsym, shortTrade.token, shortTrade.quantity, exchange);
}

// Every sell/close path sizes itself off bookkeeping.trades, so it must not read it mid-reconcile.
async function waitForReconcile(): Promise<void> {
    if (reconcileInFlight) await reconcileInFlight;
}

// Picks the executor for a position by the broker that actually holds it (trade.broker), not the user's
// default: a strategy pseudo-user can hold the same tsym on several brokers. Falls back to the per-user
// default when the rows are absent or span more than one broker (ambiguous).
function executorForPosition(userId: string, tsym: string): BrokerExecutor {
    const brokers = new Set(bookkeeping.trades.filter((t) => t.user === userId && t.tsym === tsym).map((t) => t.broker).filter(Boolean));
    return brokers.size === 1 ? getBrokerExecutor(userId, Array.from(brokers)[0]) : getBrokerExecutor(userId);
}

// Squares off EVERY open row behind a token (a token can map to several rows: one per broker), each through its
// own broker, instead of closing only the first match. `quantity`, when given, is spread across the rows in order.
// `broker` limits it to that broker's row(s). A user on several brokers has independent legs: one broker's failed sell must not stop
// the others from being sold, so every row is attempted and the failures are reported together afterwards.
async function squareOffByToken(userId: string, token: any, quantity: number | undefined, exchange: any, only?: 'ant', broker?: string): Promise<Trade | { error: string }> {
    return squareOffRows(userId, bookkeeping.trades.filter((t) => t.token === String(token) && t.user === userId && (!only || t.broker === only) && (!broker || (t.broker ?? 'kite') === broker)),
        `token ${token}`, quantity, exchange, only);
}

async function squareOffRows(userId: string, rows: Trade[], label: string, quantity: number | undefined, exchange: any, only?: 'ant'): Promise<Trade | { error: string }> {
    if (rows.length === 0) return { error: `No open trade found for ${label}` };
    let remaining = quantity ?? Number.POSITIVE_INFINITY;
    const results: Trade[] = [];
    const failures: string[] = [];
    for (const row of rows) {
        if (!(remaining > 0)) break;
        // The sells below are awaited one by one: re-check the row is still open and use its CURRENT quantity.
        if (!bookkeeping.trades.includes(row) || !(row.quantity > 0)) continue;
        const q = Math.min(row.quantity, remaining);
        const ex = exchange ?? (exchangeForTsym(row.tsym));
        try {
            const done = only === 'ant'
                ? await antExecutor.squareOffOnAnt(userId, row.tsym, q, ex)
                : await squareOffAutoChunked(getBrokerExecutor(userId, row.broker), userId, row.tsym, q, ex);
            results.push(done);
            remaining -= q;
        } catch (e: any) {
            if (rows.length === 1) throw e;
            failures.push(`${row.broker ?? 'kite'}: ${e?.message ?? e}`);
        }
    }
    if (failures.length > 0) return { error: `Square-off of ${label} failed on ${failures.join('; ')}${results.length ? ` (sold on ${results.map((r) => r.broker ?? 'kite').join(', ')})` : ''}` };
    if (results.length === 0) return { error: `Open trade(s) for ${label} were already closed` };
    if (results.length === 1) return results[0];
    return Object.assign(new Trade(), results[0], { quantity: results.reduce((sum, r) => sum + (r.quantity || 0), 0) });
}

// Request types retired in favour of the generic Bare family with an explicit broker. Translated here so a strategies process still
// running the previous build (the orchestrator restarts children independently) keeps working across a deploy.
function upgradeLegacyRequest(req: OrderRequest): OrderRequest {
    const p = req.payload ?? {};
    switch (req.type as string) {
        case 'antBuyContractBare':
            return { ...req, type: 'buyContractBare', payload: { tradingSymbol: p.tradingSymbol, instrumentToken: p.instrumentId, quantity: p.quantity, exchange: p.exchange, broker: 'ant' } };
        case 'antCancelOrderBare':
            return { ...req, type: 'cancelOrderBare', payload: { orderId: p.orderId, broker: 'ant' } };
        case 'antPlaceLimitBuyBare':
            return { ...req, type: 'placeLimitBuyBare', payload: { tradingSymbol: p.tradingSymbol, instrumentToken: p.instrumentId, quantity: p.quantity, price: p.price, exchange: p.exchange, broker: 'ant' } };
        default:
            return req;
    }
}

// One frontend buy on ONE broker (the user's only broker, or one leg of a fan-out). `mirrored` = hand the buy to the admin mirror (mirror.ts);
// a fan-out leg is never mirrored (the multi-broker account is the admin's own, and the admin never mirrors).
async function manualBuyOnOneBroker(req: OrderRequest, manualBuyBroker: string, mirrored: boolean): Promise<OrderResponse> {
    const { broker: _ignored, ...payload } = req.payload ?? {};
    const legReq: OrderRequest = { ...req, payload: { ...payload, broker: manualBuyBroker } };
    const estimatedValue = payload.price && payload.quantity ? payload.price * payload.quantity : undefined;
    return await placeOrderWithPendingGuard(legReq, estimatedValue, () => {
        if (payload.limitPrice !== undefined && manualBuyBroker !== 'kite') throw new Error(`a limit entry is supported on Kite only (this buy is on ${manualBuyBroker})`);
        // mirror: a frontend user's buy is copied by the admin (mirror.ts; settings.mirrorPercentage). If the user's own order then
        // fails, the admin's matching quantity is taken back so it does not sit open without the user's.
        const started: Array<{ leg: MirrorLeg; done: Promise<void> | void }> = [];
        // userPending: while the user's own buy still waits for its fill, an admin order that fills first is not "the user sold meanwhile".
        const mirror: MirrorHook | undefined = mirrored ? (leg) => { leg.userPending = true; const done = startMirrorBuy(leg); started.push({ leg, done }); return done; } : undefined;
        const buy = manualBuyBroker === 'ant'
            ? antExecutor.manualBuyOnAnt({ userId: req.userId, ...payload, mirror })
            : manualBuyBroker === 'breeze'
                ? manualBuyOnBreeze({ userId: req.userId, ...payload, mirror })
                : manualBuyOnKite({ userId: req.userId, ...payload, mirror });
        return buy.catch((e) => { for (const s of started) undoMirrorBuy(s.leg, s.done, e?.partial ? Number(e.filledQuantity) || 0 : 0); throw e; })
            .finally(() => { for (const s of started) s.leg.userPending = false; });
    });
}

// A multi-broker user's frontend buy: the same order placed independently on every broker (own sizing, own limits, own fills, own
// target/stop), all at once. A leg that fails does not undo the others. The reply is ok when at least one leg is in; `results` has every leg.
async function manualBuyFanOut(req: OrderRequest, brokers: string[]): Promise<OrderResponse> {
    if (req.payload?.limitPrice !== undefined) return { kind: 'response', id: req.id, ok: false, error: 'a limit entry is not supported when the user trades on several brokers' };
    const settled = await Promise.allSettled(brokers.map((b) => manualBuyOnOneBroker(req, b, false)));
    const results = settled.map((s, i) => {
        const broker = brokers[i];
        if (s.status === 'rejected') return { broker, ok: false as const, error: String(s.reason?.message ?? s.reason) };
        return s.value.ok ? { broker, ok: true as const, result: s.value.result } : { broker, ok: false as const, error: s.value.error };
    });
    for (const r of results) Log.log(`[order] fan-out buy for ${req.userId} on ${r.broker}: ${r.ok ? 'placed' : `FAILED - ${r.error}`}`);
    if (!results.some((r) => r.ok)) return { kind: 'response', id: req.id, ok: false, error: results.map((r) => `${r.broker}: ${(r as any).error}`).join('; ') };
    return { kind: 'response', id: req.id, ok: true, result: { fanOut: true, results } };
}

// A Beginner's market buy names no strike: the entry strike, or the first one farther out of the money at which settings.beginnerBuy's amount
// still buys the minimum quantity, picked once for every broker (the Flash Trade buttons of a Beginner send the direction only).
async function withBeginnerStrike(req: OrderRequest): Promise<OrderRequest> {
    const p = req.payload ?? {};
    if (p.contract || p.strikePrice || p.quantity != null || !p.right || !bookkeeping.isBeginnerBuyer(req.userId)) return req;
    const index = p.index === 'SENSEX' ? 'SENSEX' : 'NIFTY';
    const optionType = p.right === CALL ? 'CE' : 'PE';
    const ant = AntContractMaster.getInstance();
    const entry = ant.entryStrike(await getSpotLtp(index), optionType, index);
    const buy = beginnerBuy(configService.getConfig().settings as any);
    const strikePrice = await pickBeginnerStrike(entry, optionType, AntContractMaster.STRIKE_STEP[index], buy,
        (strike) => Number(ant.findATMOption(strike, optionType, index).lotSize),
        // The user is waiting on this click: one quick retry, not the sizing backoff.
        (strike) => antExecutor.estimateOptionPrice(index, strike, optionType, [1500]));
    if (strikePrice !== null) return { ...req, payload: { ...p, strikePrice } };
    throw Object.assign(new Error(`No ${index} ${optionType} strike where Rs ${buy.investmentAmount} buys ${buy.minQuantity} could be priced - not placed`), { orderNotPlaced: true });
}

// A frontend buy at the clicked price, on every broker of the user (each independent, like the market buy; only a single-broker buy is mirrored).
async function manualBuyLocked(req: OrderRequest): Promise<OrderResponse> {
    await waitForReconcile();
    const userBrokers = bookkeeping.getUserBrokers(req.userId);
    const explicit = normalizeBrokerName(req.payload?.broker);
    if (explicit && !userBrokers.includes(explicit as any)) return { kind: 'response', id: req.id, ok: false, error: `${NOT_PLACED_TAG} broker '${explicit}' is not one of this user's brokers (${userBrokers.join(', ')})` };
    const brokers: string[] = explicit ? [explicit] : userBrokers;
    const { broker: _ignored, ...payload } = req.payload ?? {};
    const gate = <T>(fn: () => Promise<T>): Promise<T> => withUserGate(req.userId, fn);
    const settled = await Promise.allSettled(brokers.map((b) => lockedBuyOnBroker(req.userId, payload, b, brokers.length === 1, gate)));
    // One broker: its error goes back as it is (with its placed / may-be-live flags).
    if (brokers.length === 1 && settled[0].status === 'rejected') throw settled[0].reason;
    const results = settled.map((s, i) => s.status === 'fulfilled'
        ? { ok: true as const, ...(s.value as LockedBuyResult) }
        : { ok: false as const, broker: brokers[i], error: String(s.reason?.message ?? s.reason) });
    for (const [i, s] of settled.entries()) if (s.status === 'rejected') Log.log(`[order] limit buy for ${req.userId} on ${brokers[i]} FAILED:`, s.reason);
    if (!results.some((r) => r.ok)) return { kind: 'response', id: req.id, ok: false, error: results.map((r) => `${r.broker}: ${r.error}`).join('; ') };
    return { kind: 'response', id: req.id, ok: true, result: { results } };
}

export async function handleRequest(req: OrderRequest): Promise<OrderResponse> {
    req = upgradeLegacyRequest(req);
    try {
        // Accept legacy broker names (e.g. 'zerodha') from any caller before anything dispatches on them.
        if (req.payload && typeof (req.payload as any).broker === 'string') (req.payload as any).broker = normalizeBrokerName((req.payload as any).broker);
        switch (req.type) {
            case 'canPlaceOrder':
                // See reconcileInFlight's comment on 'openTrades' below - a
                // canPlaceOrder check reading bookkeeping.trades mid-reconcile
                // could approve a duplicate entry for a position that's still
                // being restored.
                if (reconcileInFlight) await reconcileInFlight;
                return { kind: 'response', id: req.id, ok: true, result: await bookkeeping.canPlaceOrder(req.userId) };

            case 'buyIndex': {
                return await placeOrderWithPendingGuard(req, undefined, () => {
                    const broker = bookkeeping.getUserBroker(req.userId);
                    if (broker === 'ant') return antExecutor.buyIndexOnAnt({ userId: req.userId, ...req.payload });
                    // Only the ANT path sizes a buy from maxInvestment.
                    if (req.payload.maxInvestment !== undefined) throw Object.assign(new Error(`buyIndex by maxInvestment is supported on ant only, not ${broker}`), { orderNotPlaced: true });
                    if (broker === 'breeze') return buyIndexOnBreeze({ userId: req.userId, ...req.payload });
                    return buyIndexOnKite({ userId: req.userId, ...req.payload });
                });
            }

            case 'squareOff': {
                // /prism/squareoff historically took a broker `token`, not a
                // trading symbol - resolve it against the live position so
                // callers can keep passing whatever token /openTrades gave them
                // (Kite's instrumentToken now, not the old Prism/ANT token
                // space, but the same "look up by what the client already has"
                // shape).
                // See reconcileInFlight's comment on 'openTrades' below - a
                // squareOff resolving/sizing itself from bookkeeping.trades
                // mid-reconcile could miss or mis-size the trade it's trying
                // to close.
                await waitForReconcile();
                const { quantity, exchange, token } = req.payload;
                const tsym = payloadTradingSymbol(req.payload);
                // `broker` (optional): only that broker's leg. Without it, every broker holding the contract is sold, each independently.
                const onlyBroker = normalizeBrokerName(req.payload?.broker) || undefined;
                if (!tsym && token) {
                    const byToken = await squareOffByToken(req.userId, token, quantity, exchange, undefined, onlyBroker);
                    if ('error' in byToken) return { kind: 'response', id: req.id, ok: false, error: byToken.error };
                    return { kind: 'response', id: req.id, ok: true, result: byToken };
                }
                const heldRows = bookkeeping.trades.filter((t) => t.user === req.userId && t.tsym === tsym && (!onlyBroker || (t.broker ?? 'kite') === onlyBroker));
                if ((bookkeeping.getUserBrokers(req.userId).length > 1 && new Set(heldRows.map((t) => t.broker ?? 'kite')).size > 1) || (onlyBroker && heldRows.length > 0)) {
                    const byRows = await squareOffRows(req.userId, heldRows, tsym, quantity, exchange);
                    if ('error' in byRows) return { kind: 'response', id: req.id, ok: false, error: byRows.error };
                    return { kind: 'response', id: req.id, ok: true, result: byRows };
                }
                // Above one freeze order (a split frontend buy) the position is sold in freeze-sized chunks.
                const trade = await squareOffAutoChunked(executorForPosition(req.userId, tsym), req.userId, tsym, quantity, exchange);
                return { kind: 'response', id: req.id, ok: true, result: trade };
            }



            // Broker-agnostic freeze-quantity-chunked buy/squareoff (see
            // chunkedOrder.ts) - BulkPcrStrategy's use case (13975 qty, over
            // NIFTY's 1755 exchange freeze cap). Breeze and Kite are wired
            // up; the getBrokerExecutor(...) dispatch already makes extending
            // to other brokers additive, not a rewrite.
            case 'chunkedBuyIndex': {
                const executor = getBrokerExecutor(req.userId, req.payload.broker);
                const resolved = await resolveChunkedContract(executor, req);
                if ('error' in resolved) return { kind: 'response', id: req.id, ok: false, error: resolved.error };
                const { contract, estimatedPrice, quantity } = resolved;
                const estimatedOrderValue = quantity * estimatedPrice;

                return await placeOrderWithPendingGuard(req, estimatedOrderValue, async () => {
                    const result = await buyChunked(
                        executor,
                        {
                            userId: req.userId,
                            tradingSymbol: contract.tradingSymbol,
                            brokerToken: contract.orderToken,
                            quantity,
                            exchange: contract.exchange,
                            driftCancelPoints: contract.supportsDriftCancel ? req.payload.driftCancelPoints : undefined,
                        },
                        req.payload.freezeQuantity
                    );
                    return { tsym: contract.tradingSymbol, token: contract.token, ...(contract.feedToken !== undefined ? { feedToken: contract.feedToken } : {}), ...result };
                });
            }

            case 'chunkedSquareOff': {
                // See reconcileInFlight's comment on 'openTrades' below -
                // squareOffChunked's underlying executor.squareOff resolves
                // from bookkeeping.trades same as the plain 'squareOff' case,
                // and (unlike breezeSquareOff's live-broker fallback) throws
                // outright on a miss, so a position genuinely open at the
                // broker could otherwise be reported as needing manual
                // review purely because reconcile hadn't finished yet.
                if (reconcileInFlight) await reconcileInFlight;
                const executor = getBrokerExecutor(req.userId, req.payload.broker);
                const tsym = payloadTradingSymbol(req.payload);
                const result = await squareOffChunked(executor, req.userId, tsym, req.payload.quantity, exchangeForTsym(tsym), req.payload.freezeQuantity);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'chunkedSquareOffLimit': {
                // Same reasoning as 'chunkedSquareOff' above - this is
                // BulkPcrStrategy's actual target-hit exit path.
                if (reconcileInFlight) await reconcileInFlight;
                const executor = getBrokerExecutor(req.userId, req.payload.broker);
                const tsym = payloadTradingSymbol(req.payload);
                const exch = exchangeForTsym(tsym);
                const locked = req.payload.locked === true; // a max-profit trip's locked-price sell: re-placed by the order side if it is cancelled (order/lockedSells.ts)
                const brokerName = req.payload.broker ?? 'kite';
                let result;
                try {
                    result = await squareOffLimitChunked(executor, req.userId, tsym, req.payload.instrumentId, req.payload.quantity, exch, req.payload.price, req.payload.freezeQuantity);
                } catch (e: any) {
                    if (locked && Array.isArray(e?.orderIds) && e.orderIds.length > 0) await recordLockedSells(req.userId, brokerName, tsym, String(req.payload.instrumentId), exch, req.payload.price, e.orderIds);
                    throw e;
                }
                if (locked) await recordLockedSells(req.userId, brokerName, tsym, String(req.payload.instrumentId), exch, req.payload.price, result.orderIds);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'lockProfits': {
                const { broker, skipScalps } = (req.payload ?? {}) as { broker?: string; skipScalps?: boolean };
                const result = await lockProfits(broker, skipScalps === true);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'getLiveQuantity': {
                const { broker, tradingSymbol } = req.payload as { broker: string; tradingSymbol: string };
                const result = await getExecutorByBroker(broker, 'getLiveQuantity').getLiveQuantity(tradingSymbol);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'contractHolders': {
                const { broker, tradingSymbol } = req.payload as { broker: string; tradingSymbol: string };
                if (reconcileInFlight) await reconcileInFlight; // the books must have settled before they are compared with the broker
                const live = await getExecutorByBroker(broker, 'getLiveQuantity').getLiveQuantity(tradingSymbol);
                const byUser: Record<string, number> = {};
                for (const t of bookkeeping.trades) {
                    if (t.tsym !== tradingSymbol || (t.broker ?? 'kite') !== broker) continue;
                    const q = Number(t.quantity);
                    if (q > 0) byUser[t.user] = (byUser[t.user] ?? 0) + q;
                }
                return { kind: 'response', id: req.id, ok: true, result: { live, byUser } };
            }

            case 'bookAdoptedBuy': {
                const { broker, tradingSymbol, token, quantity, price } = req.payload as { broker: string; tradingSymbol: string; token: string; quantity: number; price: number };
                if (reconcileInFlight) await reconcileInFlight;
                const result = await bookkeeping.bookAdoptedBuy({ user: req.userId, broker: normalizeBrokerName(broker) as any, tradingSymbol, token: String(token), quantity: Number(quantity), fallbackPrice: Number(price) });
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'getPendingSells': {
                // Broker-uniform: dispatch to whichever tracker owns this broker's pending
                // orders, filter to SELL generically here (not per-tracker) since all four
                // trackers already share the same {quantity, action, ...} shape.
                // An unknown broker throws rather than answering "nothing resting": callers read an empty list as safe to place another exit.
                // `locked`: a locked-price sell (a max-profit trip's or lock profits'), which nothing may move lower.
                const result = getExecutorByBroker(req.payload.broker, 'getPendingSells').findPendingOrders(req.userId, req.payload.tradingSymbol).filter((o) => o.action === 'Sell')
                    .map((o) => ({ ...o, locked: isLockedSell(req.payload.broker ?? 'kite', o.orderId) || Number((o as { lockPrice?: number }).lockPrice) > 0 }));
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'getPendingBuys': {
                const result = getExecutorByBroker(req.payload.broker, 'getPendingBuys').findPendingOrders(req.userId, req.payload.tradingSymbol).filter((o) => o.action === 'Buy');
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'antPlaceCoverOrder': {
                return await placeOrderWithPendingGuard(req, undefined, () =>
                    antExecutor.placeCoverOrderForGapScreener(
                        req.userId,
                        req.payload.tradingSymbol,
                        req.payload.instrumentId,
                        req.payload.quantity,
                        req.payload.exchange,
                        req.payload.completeStop,
                    ),
                );
            }

            // See orderProtocol.ts's comment on these two request types - ANT-
            // specific, not broker-generic, because TopStockOptionsOpeningGapStrategy
            // (the only caller) runs in the `strategies` process and needs these
            // to actually execute inside `order`, where antExecutor.ts's
            // singletons live.
            case 'antBuyTargetOnly': {
                const { tradingSymbol, instrumentId, quantity, exchange, targetAmount, marketProtectionPercent, product } = req.payload;
                // No pre-trade option LTP any more, so no value estimate (same as 'buyIndex').
                return await placeOrderWithPendingGuard(req, undefined, () =>
                    antExecutor.enterPosition(req.userId, tradingSymbol, instrumentId, quantity, exchange, 0, 0, 'target-only', undefined,
                        { targetAmount, marketProtectionPercent: String(marketProtectionPercent), product }),
                );
            }

            case 'antPlaceLimitSellBare': {
                await waitForReconcile();
                const { tradingSymbol, instrumentId, quantity, price, exchange, product } = req.payload;
                const result = await withSellLock('ant', req.userId, tradingSymbol, () => antExecutor.placeLimitSellBareOnAnt(req.userId, tradingSymbol, instrumentId, quantity, price, exchange, product));
                return { kind: 'response', id: req.id, ok: true, result };
            }

            // Broker-parameterized counterpart of 'antPlaceLimitSellBare' - used by
            // TopStockOptionsOpeningGapStrategy's kite/breeze legs, which (unlike
            // ant's antBuyTargetOnly) have no broker-side target computation, so the
            // strategy itself sizes the target and places its own resting sell here.
            // Mechanically identical to each broker's existing bare limit-sell
            // primitive (already used by brokerExecutors.ts's squareOffLimit) - just
            // dispatched by an explicit `broker` field instead of a per-user default.
            case 'brokerPlaceLimitSellBare': {
                await waitForReconcile();
                const { broker, tradingSymbol, instrumentToken, quantity, price, exchange } = req.payload;
                const result = await getExecutorByBroker(broker, 'brokerPlaceLimitSellBare').squareOffLimit(req.userId, tradingSymbol, instrumentToken, quantity, exchange, price);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            // Cancels any resting limit sell(s) for this tsym ahead of a hand-off to
            // the hedge tree (BulkPcrStrategy, ANT-only) or a plain invalidation-close
            // (HourlyStrategy, kite/ant/breeze) - same closure the drawdown-breach/
            // expiry-squareoff paths below use. Dispatched via the caller-supplied
            // broker rather than hardcoded to 'ant': HourlyStrategy runs kite/ant/
            // breeze legs, and forcing a non-ant position's cancel onto the ANT
            // executor would miss the real resting order entirely, letting the
            // market force-close double-sell.
            case 'cancelRestingLimitSells': {
                const executor = getBrokerExecutor(req.userId, req.payload.broker);
                const result = await cancelAnyRestingLimitSell(executor, req.userId, payloadTradingSymbol(req.payload));
                return { kind: 'response', id: req.id, ok: true, result };
            }

            // Buy-side counterpart (BulkPcrStrategy's resting re-buy): cancels every resting limit BUY for this tsym on this broker.
            case 'cancelRestingLimitBuys': {
                const executor = getBrokerExecutor(req.userId, req.payload.broker);
                const result = await cancelAnyRestingLimitSell(executor, req.userId, payloadTradingSymbol(req.payload), 'Buy');
                return { kind: 'response', id: req.id, ok: true, result };
            }

            // ButterflyStrategy's narrow sell-to-open exception (see Kite.ts's
            // NEVER-SHORT GUARD comment) - the only two IPC cases allowed to open a
            // short position, reachable only from ButterflyStrategy's own code path.
            // Routed through placeOrderWithPendingGuard like every other real-money entry
            // in this file (reconcileInFlight wait + canPlaceOrder loss/lot/investment check +
            // markPending/releasePending dedup) - found on review: this and 'butterflyBuyLeg'
            // below were the only two entry paths in this file that bypassed it entirely.
            case 'butterflySellToOpen': {
                const { broker, tradingSymbol, instrumentToken, quantity, exchange } = req.payload;
                return await placeOrderWithPendingGuard(req, undefined, () =>
                    getExecutorByBroker(broker, 'butterflySellToOpen').enterShort(req.userId, tradingSymbol, instrumentToken, quantity, exchange),
                );
            }

            // Long-side (buy-to-open) leg, explicit-broker dispatch - see orderProtocol.ts's
            // comment on why this can't reuse 'buyContract'
            // directly for a strategy that runs several brokers' legs concurrently. Mechanically
            // identical to each broker's existing "bare" long-entry primitive; records via the
            // normal recordFill (this is an ordinary long, not a short). Routed through
            // placeOrderWithPendingGuard - see 'butterflySellToOpen' comment above.
            case 'butterflyBuyLeg': {
                const { broker, tradingSymbol, instrumentToken, quantity, exchange } = req.payload;
                return await placeOrderWithPendingGuard(req, undefined, () =>
                    getExecutorByBroker(broker, 'butterflyBuyLeg').marketBuy(req.userId, tradingSymbol, instrumentToken, quantity, exchange),
                );
            }

            // Long-side (sell-to-close) leg, explicit-broker dispatch - closes a position
            // opened by 'butterflyBuyLeg'. Mechanically identical to each broker's existing
            // "bare" square-off primitive; records via the normal recordFill.
            case 'butterflyCloseLeg': {
                await waitForReconcile();
                const { broker, tradingSymbol, instrumentToken, quantity, exchange } = req.payload;
                const result = await getExecutorByBroker(broker, 'butterflyCloseLeg').marketSell(req.userId, tradingSymbol, instrumentToken, quantity, exchange);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'butterflyBuyToClose': {
                await waitForReconcile();
                const { broker, tradingSymbol, instrumentToken, exchange } = req.payload;
                const result = await getExecutorByBroker(broker, 'butterflyBuyToClose').buyToClose(req.userId, tradingSymbol, instrumentToken, req.payload.quantity, exchange);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            // Read-only strike+right -> contract lookup, dispatched per-broker to each
            // broker's own contract master. Used by ButterflyStrategy to resolve all 4 of
            // its legs before placing anything.
            case 'resolveOptionContract': {
                const { broker, index, strike, right, skipNearestExpiryDay, expiryOffset } = req.payload;
                const result = await resolveOptionContractForBroker(broker, index, strike, right, skipNearestExpiryDay, expiryOffset);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            // The stop of a calculated-stop strategy (order/stopSell.ts): the open quantity rests as a limit sell at `price`. Idempotent.
            case 'restStopSell': {
                await waitForReconcile();
                const { broker, tradingSymbol, price } = req.payload;
                const result = await restStopSell(req.userId, normalizeBrokerName(broker) as any, tradingSymbol, price);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'attachProtection': {
                await waitForReconcile();
                const { broker, tradingSymbol, targetPrice, stopLossPrice } = req.payload;
                const result = await attachProtection(req.userId, normalizeBrokerName(broker) as any, tradingSymbol, targetPrice, stopLossPrice);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'cancelProtection': {
                await waitForReconcile();
                const result = await cancelProtection(req.userId, normalizeBrokerName(req.payload.broker) as any, req.payload.tradingSymbol);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            // ANT ScripDetails quote; the token is the ANT common token every broker's Trade.token carries.
            case 'markPrices':
                return { kind: 'response', id: req.id, ok: true, result: await markPrices(req.payload.rows) };

            case 'getOptionLtp': {
                const result = await ANT.getInstance().getScripQuote(req.payload.exchange, req.payload.token);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'getOrderPrice': {
                const { tradingSymbol, token, exchange, side, broker } = req.payload;
                const result = await getOrderPrice({ side, tsym: tradingSymbol, token: String(token), exchange, broker: normalizeBrokerName(broker) || bookkeeping.getUserBroker(req.userId) });
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'paperBook':
                return { kind: 'response', id: req.id, ok: true, result: paperBookSnapshot() };

            case 'buyContract': {
                const estimatedValue = req.payload.price && req.payload.quantity ? req.payload.price * req.payload.quantity : undefined;
                return await placeOrderWithPendingGuard(req, estimatedValue, () =>
                    prismExecutor.buyContract(req.userId, req.payload.contract, req.payload.quantity, req.payload.price),
                );
            }

            case 'sellContract': {
                await waitForReconcile();
                const result = await prismExecutor.sellContract(req.userId, req.payload.contract, req.payload.quantity, req.payload.price);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'getContractByPriceRange': {
                const result = await prismExecutor.getContractByPriceRange(req.payload.right);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'equityOrder': {
                const { broker, symbol, qty, side, price } = req.payload;
                const orderId = await placeEquityDelivery(broker, { symbol, qty: Number(qty), side, amo: false, price });
                Log.log(`[order] equity ${side} ${qty} ${symbol} on ${broker} for ${req.userId}: order ${orderId}`);
                return { kind: 'response', id: req.id, ok: true, result: { orderId } };
            }

            case 'getToken': {
                const result = await prismExecutor.getToken(req.payload.contract);
                return { kind: 'response', id: req.id, ok: true, result };
            }


            case 'stats':
                return {
                    kind: 'response',
                    id: req.id,
                    ok: true,
                    result: {
                        trades: bookkeeping.trades,
                        // ButterflyStrategy's short legs (SellToOpen) live in a separate ledger -
                        // see bookkeeping.recordShortFill's own comment on why. Exposed here so
                        // the position dashboard/trades API doesn't silently omit them - found on
                        // review: they were otherwise invisible everywhere `trades` is read.
                        shortTrades: bookkeeping.shortTrades,
                        closedTrades: bookkeeping.closedTrades,
                        userPnL: Object.fromEntries(bookkeeping.userPnL),
                        // Sell fills parked for an unusable price (not booked, position still open in memory) - see bookkeeping.recordFill.
                        unresolvedFills: { count: bookkeeping.getUnresolvedFills().length, entries: bookkeeping.getUnresolvedFills() },
                    },
                };

            case 'manualBuy': {
                const userBrokers = bookkeeping.getUserBrokers(req.userId);
                const explicit = normalizeBrokerName(req.payload?.broker);
                if (explicit && !userBrokers.includes(explicit as any)) return { kind: 'response', id: req.id, ok: false, error: `broker '${explicit}' is not one of this user's brokers (${userBrokers.join(', ')})` };
                if (!explicit && userBrokers.length > 1) return await manualBuyFanOut(await withBeginnerStrike(req), userBrokers);
                return await manualBuyOnOneBroker(await withBeginnerStrike(req), explicit || userBrokers[0], true);
            }

            case 'manualBuyLocked':
                return await manualBuyLocked(req);

            case 'squareOffLocked': {
                await waitForReconcile();
                const { token, broker, price, quantity } = req.payload;
                const result = await squareOffAtPrice(req.userId, { token: String(token), broker: normalizeBrokerName(broker) || undefined, price, quantity });
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'cancelUserOrder': {
                const result = await cancelLockedOrder(req.userId, normalizeBrokerName(req.payload.broker), String(req.payload.orderId), 'cancelled by the user');
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'userOrderState':
                return { kind: 'response', id: req.id, ok: true, result: userOrderState() };

            case 'setTargetStopLoss': {
                await setTargetStopLoss(req.userId, req.payload.token, req.payload.target, req.payload.completeStop, normalizeBrokerName(req.payload?.broker) || undefined);
                await mirrorSetTargetStopLoss(req.userId, req.payload.token, req.payload.target, req.payload.completeStop);
                return { kind: 'response', id: req.id, ok: true };
            }

            case 'reloadSession': {
                // Each broker reload is isolated: one throwing (e.g. a corrupt session file) must not skip the others,
                // in particular the ANT order-notify reconnect that fill pushes depend on.
                const failedReloads: string[] = [];
                const safely = (name: string, fn: () => void) => { try { fn(); } catch (e) { failedReloads.push(name); Log.log(`[order] reloadSession: ${name} failed (continuing with the others):`, e); } };
                safely('kite', () => Kite.getInstance().reloadSession());
                safely('prism', () => NorenRestApi.reloadToken());
                safely('ant', () => ANT.getInstance().reloadSession());
                safely('ant order-notify', () => connectAntOrderNotifyIfSessionValid('reloadSession'));
                safely('breeze', () => Breeze.getInstance().reloadSession());
                connectBreezeOrderNotifyIfSessionValid('reloadSession').catch((e) => Log.log('[order] connectBreezeOrderNotifyIfSessionValid failed:', e));
                if (failedReloads.length > 0) return { kind: 'response', id: req.id, ok: false, error: `reloadSession: ${failedReloads.join(', ')} failed to reload (others succeeded)` };
                // Broker-position reconciliation is NOT run here any more - a
                // login no longer triggers it. It's an explicit step, invoked
                // via the 'reconcileBrokerPositions' IPC case (POST /reconcile
                // in server.ts), once the user has checked for open positions.
                return { kind: 'response', id: req.id, ok: true };
            }

            // Live config-reload, called from server.ts's POST /config after every
            // save - re-reads each strategy's broker/maxInvestment/useGTT from
            // config.yml into bookkeeping's settings cache. Safe to call anytime:
            // it only rewrites settings, never touches live trade/position state.
            case 'reloadUserLimits': {
                await loadUserLimits();
                return { kind: 'response', id: req.id, ok: true, result: null };
            }



            case 'updateUserSettings': {
                bookkeeping.updateUserSettings(req.userId, req.payload);
                return { kind: 'response', id: req.id, ok: true };
            }
            case 'setBrokerInvestmentCap': {
                bookkeeping.setBrokerInvestmentCap(req.userId, normalizeBrokerName(req.payload.broker), Number(req.payload.cap));
                return { kind: 'response', id: req.id, ok: true };
            }
            case 'brokerSessions': {
                const valid = (check: () => Promise<boolean>) => check().then((v) => v === true).catch(() => false);
                const [kite, ant, breeze, prism] = await Promise.all([
                    valid(() => Kite.getInstance().hasValidSession()),
                    valid(() => ANT.getInstance().hasValidSession()),
                    valid(() => Breeze.getInstance().hasValidSession()),
                    valid(() => Prism.getInstance().hasValidSession()),
                ]);
                return { kind: 'response', id: req.id, ok: true, result: { kite, ant, breeze, prism } };
            }

            // Rebuild the open trades from Mongo alone (the strategies process asks at startup; no broker is read, no login is needed). Joins the
            // startup restore when it is still running; a failed one (Mongo not ready yet) is run again here.
            case 'restoreFromMongo': {
                try {
                    if (mongoRestoreRun) {
                        const first = await mongoRestoreRun;
                        if (first.ok) return { kind: 'response', id: req.id, ok: true, result: first };
                    }
                    const result = await runMongoRestore('requested');
                    return { kind: 'response', id: req.id, ok: true, result };
                } catch (e: any) {
                    return { kind: 'response', id: req.id, ok: false, error: e?.message ?? String(e) };
                }
            }

            // Explicit broker -> Mongo sync (the end-of-day repair, on demand) - POST /reconcile in routes/admin.ts
            // invokes this first, then `strategies`' reconcile (which depends on
            // the restored bookkeeping.trades). Runs at any time.
            case 'eodSync': {
                try {
                    const reports = await runEodRepairNow('on demand');
                    return { kind: 'response', id: req.id, ok: true, result: reports };
                } catch (e: any) {
                    Log.log('[order] eodSync failed:', e);
                    return { kind: 'response', id: req.id, ok: false, error: e?.message ?? String(e) };
                }
            }

            case 'reconcileBrokerPositions': {
                try {
                    // POST /reconcile: the same broker -> Mongo repair as the end-of-day job; the per-broker ok flags are what the route needs.
                    const reports = await runEodRepairNow('manual (POST /reconcile)');
                    const result = Object.fromEntries(Object.entries(reports).map(([b, r]) => [b, r.ok]));
                    return { kind: 'response', id: req.id, ok: true, result };
                } catch (e: any) {
                    Log.log('[order] reconcileBrokerPositions failed:', e);
                    return { kind: 'response', id: req.id, ok: false, error: e?.message ?? String(e) };
                }
            }

            case 'platformSells': {
                if (reconcileInFlight) await reconcileInFlight;
                const b = req.payload?.broker === 'paper' ? 'paper' : normalizeBrokerName(req.payload?.broker ?? 'kite');
                return { kind: 'response', id: req.id, ok: true, result: await bookkeeping.platformSells(req.userId, b as any, String(req.payload?.tradingSymbol ?? ''), req.payload?.since ? String(req.payload.since) : undefined) };
            }

            case 'openTrades':
                // See reconcileInFlight's comment - waits out a broker-position
                // reconcile still in progress so the caller (e.g.
                // BulkPcrStrategy.reconcile() in the `strategies` process)
                // never reads bookkeeping.trades mid-reconcile.
                if (reconcileInFlight) await reconcileInFlight;
                return { kind: 'response', id: req.id, ok: true, result: bookkeeping.getOpenTrades(req.userId) };





            // Bare execution path shared by ContinuousStrategy/SupportResistanceStrategy's
            // LegManager - broker-resolved per userId (a strategy's pseudo-user id), the
            // same convention buyIndex/manualBuy/squareOff already use for real users. See
            // bookkeeping.getUserBroker (populated from each strategy's own config.yml
            // `broker` field via loadUserLimits below).
            case 'buyContractBare': {
                const estimatedValue = req.payload.price && req.payload.quantity ? req.payload.price * req.payload.quantity : undefined;
                return await placeOrderWithPendingGuard(req, estimatedValue, () =>
                    marketBuyBareChunked(getBrokerExecutor(req.userId, req.payload.broker), req.userId, req.payload.tradingSymbol, req.payload.instrumentToken, req.payload.quantity, req.payload.exchange, undefined, req.payload.maxCost, req.payload.limitPrice, req.payload.hedgeMarket === true),
                );
            }


            case 'placeLimitBuyBare': {
                const estimatedValue = req.payload.price && req.payload.quantity ? req.payload.price * req.payload.quantity : undefined;
                return await placeOrderWithPendingGuard(req, estimatedValue, () => {
                    const executor = getBrokerExecutor(req.userId, req.payload.broker);
                    return executor.placeLimitBuy(req.userId, req.payload.tradingSymbol, req.payload.instrumentToken, req.payload.quantity, req.payload.price, req.payload.exchange);
                });
            }

            case 'cancelOrderBare': {
                await getBrokerExecutor(req.userId, req.payload.broker).cancelOrder(req.payload.orderId, req.payload.exchange);
                return { kind: 'response', id: req.id, ok: true, result: undefined };
            }

            case 'getContractByPriceRangeBare': {
                const executor = getBrokerExecutor(req.userId, req.payload.broker);
                const excludeStrikes = new Set<number>(req.payload.excludeStrikes || []);
                const result = await executor.getContractByPriceRange(req.payload.underlyingLtp, req.payload.optionType, req.payload.index, req.payload.minPremium, excludeStrikes, req.payload.skipNearestExpiryDay, req.payload.maxPremium);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'getPCR': {
                const result = await ANT.getInstance().getOptionChainPCR(req.payload.underlying, req.payload.spot, req.payload.window);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            case 'getATMTokens': {
                const result = antExecutor.getATMTokens(req.payload.niftyLtp, req.payload.index);
                return { kind: 'response', id: req.id, ok: true, result };
            }

            default:
                return { kind: 'response', id: req.id, ok: false, error: `Unknown request type: ${(req as any).type}` };
        }
    } catch (e: any) {
        // A buy that did not fill in its wait is an expected outcome the strategy settles itself (cancel, re-check, retry): one WARN line, no stack.
        if (/did not fill within timeout/.test(String(e?.message))) Log.log(`[order] WARN: ${req.type}: ${e.message}`);
        else Log.log('[order] Request failed:', req.type, e);
        // [NOT_PLACED] marks a definite refusal (nothing reached the broker), so a strategy can safely
        // re-arm; any other failure (timeout, transport error) is ambiguous - the order may be live - and must not be retried blind.
        const message = e?.message ?? String(e);
        // Structured flags only, and never when part of the request already filled (a chunked run that lost a later chunk).
        const definite = !!(e?.orderNotPlaced || e?.notPlaced) && !e?.partial && !(Number(e?.filledQuantity) > 0);
        const mayBeLive = !definite && !!(e?.orderMayBeLive || e?.fillStateUnknown);
        // Set by a fill wait only when the broker confirmed the order over with nothing filled.
        const notFilled = !definite && !mayBeLive && !!e?.nothingFilled && !e?.partial && !(Number(e?.filledQuantity) > 0);
        return { kind: 'response', id: req.id, ok: false, error: `${definite ? NOT_PLACED_TAG + ' ' : ''}${notFilled ? NOT_FILLED_TAG + ' ' : ''}${mayBeLive ? ORDER_MAY_BE_LIVE_TAG + ' ' : ''}${message}` };
    }
}

// Config-derived per-strategy settings only (no Mongo user preload). Hooked to
// configService.onChange so a hand edit of config.yml reaches the cache with
// no manual sync; must not call reloadNow() (the hook fires from a reload).
// Serialised: each pass awaits Mongo per strategy, so two overlapping passes (rapid config edits) could finish out
// of order and leave the OLDER config's settings in the cache. Overlapping calls coalesce into one trailing rerun.
let applyLimitsRunning: Promise<void> | null = null;
let applyLimitsRerun = false;
async function applyConfigStrategyLimits(): Promise<void> {
    if (applyLimitsRunning) {
        applyLimitsRerun = true;
        return applyLimitsRunning;
    }
    applyLimitsRunning = (async () => {
        try {
            do {
                applyLimitsRerun = false;
                await applyConfigStrategyLimitsOnce();
            } while (applyLimitsRerun);
        } finally {
            applyLimitsRunning = null;
        }
    })();
    return applyLimitsRunning;
}

async function applyConfigStrategyLimitsOnce() {
    for (const cfg of configService.getInstances()) {
        const userId = cfg.userId || cfg.type;
        const mongoUser = await getUser(userId).catch(() => null);
        const brokers = configuredBrokersOf(cfg);
        bookkeeping.updateUserSettings(userId, {
            lossLimit: mongoUser?.lossLimit ?? USER_LOSS_LIMIT,
            lotLimit: mongoUser?.lotLimit ?? mongoUser?.lotCount ?? DEFAULT_LOT_LIMIT,
            maxInvestment: resolveMaxInvestment(cfg as any),
            // Per broker (own amount for each configured broker), not one pooled cap: see investmentForBroker.
            maxInvestmentByBroker: Object.fromEntries(brokers.map((b) => [b, investmentForBroker(cfg as any, b)])),
            // A block trading several brokers in one instance has its lot limit counted per broker too (bookkeeping.limitScope), never pooled.
            ...(brokers.length > 1 ? { brokers } : {}),
            useGTT: cfg.useGTT ?? mongoUser?.useGTT ?? true,
            broker: normalizeBrokerName((cfg as any).broker ?? (mongoUser as any)?.broker ?? 'kite') as any,
        });
    }
}

async function loadUserLimits() {
    configService.reloadNow(); // reload now rather than wait on the watcher's debounce
    await applyConfigStrategyLimits();

    // Real Mongo users are otherwise only synced into this cache reactively
    // (login/create/settings-save - see server.ts) - never at order-process
    // startup. Preload everyone here too, so a restart doesn't silently drop
    // an already-logged-in user back to hardcoded defaults (e.g.
    // accountCapital=0) until they take one of those actions again.
    const users = await getAllUsers().catch(() => []);
    for (const user of users) {
        bookkeeping.updateUserSettings(user.email, {
            lossLimit: user.lossLimit,
            weeklyLossLimit: user.weeklyLossLimit,
            perTradeLossLimit: user.perTradeLossLimit,
            maxProfit: user.maxProfit,
            maxTrades: user.maxTrades,
            lotLimit: user.lotLimit ?? user.lotCount,
            investmentMode: user.investmentMode,
            accountCapital: user.accountCapital ?? user.investmentAmount,
            useGTT: user.useGTT,
            broker: user.broker,
            brokers: user.brokers,
            perOrderCap: user.perOrderCap,
            strategyCapital: user.strategyCapital ?? user.allottedCapital,
            manualTarget: user.manualTarget,
            manualCompleteStop: user.manualCompleteStop,
            accountClosed: user.accountClosed,
            proficiencyLevel: user.proficiencyLevel,
            contractor: user.role === 'contractor',
        });
    }
}

// Broker-position reconciliation is an explicit, operator-triggered step (the
// 'reconcileBrokerPositions' IPC case, reached via POST /reconcile in routes/admin.ts). DEPRECATED since 2026-11-11: POST /reconcile and the end-of-day job
// run OrderBookkeeping.eodRepairBroker instead; this broker-driven reader set is only kept for one week of clean end-of-day runs, then deleted.
// - it does NOT run at process startup or on every broker login any more. The
// user checks for open positions and then invokes it.
//
// Set for the duration of a reconcile - awaited by the 'openTrades'/
// 'canPlaceOrder'/'squareOff' IPC handlers above so a concurrent reader can't
// observe bookkeeping.trades mid-reconcile and wrongly conclude nothing is open
// (or approve a duplicate entry). null once nothing is in flight.
let reconcileInFlight: Promise<void> | null = null;

// A row restored from Mongo alone carries its cost as the last price until a tick arrives (none does while its strategy is disabled): it is priced
// from a tick or an ANT quote (spaced calls, markPrice.ts), so open P&L and a GTT placed for it do not read the position as flat.
async function seedRestoredPrices(): Promise<void> {
    const rows = bookkeeping.trades.filter((t) => t.token && t.lastTradePrice === t.price);
    if (rows.length === 0) return;
    const marks = await markPrices(rows.map((t) => ({ user: t.user, tsym: t.tsym, token: t.token, price: t.price, lastTradePrice: t.lastTradePrice })), 5_000 + rows.length * 2_000);
    marks.forEach((m, i) => { if (m.live && m.price > 0 && rows[i].lastTradePrice === rows[i].price) rows[i].lastTradePrice = m.price; });
}

// The startup restore from Mongo (see startOrderProcess) and any later 'restoreFromMongo' run. It takes the reconcileInFlight gate so
// openTrades / canPlaceOrder / squareOff wait for it instead of reading `trades` half-built.
let mongoRestoreRun: Promise<MongoRestoreResult> | null = null;
function runMongoRestore(context: string): Promise<MongoRestoreResult> {
    const run = bookkeeping.restoreOpenTradesFromMongo({ incremental: true }).then((r) => {
        exitMonitor.reconcileFromTrades(bookkeeping.trades);
        Log.log(`[order] restore from Mongo (${context}): ${r.ok ? `ok, ${r.restored} trade(s)` : `FAILED - ${r.error}`}`);
        void seedRestoredPrices().catch((e) => Log.log('[order] pricing the restored positions failed (they show their cost until a tick):', e?.message ?? e));
        return r;
    });
    mongoRestoreRun = run;
    const gate = run.then(() => undefined, () => undefined).finally(() => { if (reconcileInFlight === gate) reconcileInFlight = null; });
    reconcileInFlight = gate;
    return run;
}

// True while a trailing coalesced reconcile has been requested but not yet
// started - see startReconcile's comment.
let reconcileQueued = false;

// Per-broker outcome of the most recent completed reconcile, returned to the
// POST /reconcile caller. true only when that broker's positions were actually
// fetched and restored. Informational only - nothing is gated on it.
type ReconcilableBroker = BrokerName;
const lastReconcileResult: Record<ReconcilableBroker, boolean> = { kite: false, ant: false, breeze: false, prism: false, paper: false };

// A Shoonya (prism) login is only required when an enabled strategy trades on prism; otherwise prism counts as reconciled (nothing to restore).
function prismInUse(): boolean {
    return (configService.getConfig().strategies ?? []).some((e: any) => e?.enabled === true && configuredBrokersOf(e).includes('prism'));
}

async function reconcileAllBrokersOnce(logContext: string): Promise<void> {
    Log.log(`[order] Running broker-position reconciliation (${logContext})`);
    const [kite, ant, breeze, prism] = await Promise.all([
        bookkeeping.reconcileKitePositions().catch((e) => { Log.log('[order] reconcileKitePositions failed:', e); return false; }),
        bookkeeping.reconcileAntPositions().catch((e) => { Log.log('[order] reconcileAntPositions failed:', e); return false; }),
        bookkeeping.reconcileBreezePositions().catch((e) => { Log.log('[order] reconcileBreezePositions failed:', e); return false; }),
        // Prism is always tried: with no enabled strategy on it the old code skipped it, so a held Prism position was never restored (2026-11-11: the
        // 390 Prism 25400CE was invisible to bookkeeping after a restart with every strategy disabled). A missing login only fails the reconcile when a
        // strategy that is enabled trades on prism.
        prismInUse()
            ? bookkeeping.reconcilePrismPositions().catch((e) => { Log.log('[order] reconcilePrismPositions failed:', e); return false; })
            : bookkeeping.reconcilePrismPositions().then(() => true).catch((e) => { Log.log('[order] reconcilePrismPositions (prism not in use) failed:', e); return true; }),
    ]);
    lastReconcileResult.kite = kite;
    lastReconcileResult.ant = ant;
    lastReconcileResult.breeze = breeze;
    lastReconcileResult.prism = prism;
    exitMonitor.reconcileFromTrades(bookkeeping.trades);
}

// Runs all the broker reconciles (kite, ant, breeze, and prism when a strategy uses it) and tracks them via reconcileInFlight.
// Coalesces overlapping triggers: a call that arrives while one is already in
// flight can't start its own Promise.all (whichever finished first would null
// reconcileInFlight while the other is still running). Instead exactly one
// trailing run is queued to start right after the current one finishes, since
// it may have been triggered by a session that changed mid-run.
function startReconcile(logContext: string): void {
    if (reconcileInFlight) {
        reconcileQueued = true;
        Log.log(`[order] Reconcile already in flight - queuing one trailing run for ${logContext}`);
        return;
    }
    reconcileInFlight = (async () => {
        try {
            await reconcileAllBrokersOnce(logContext);
            while (reconcileQueued) {
                reconcileQueued = false;
                await reconcileAllBrokersOnce('trailing, coalesced');
            }
        } catch (e) {
            // Must not leave reconcileInFlight rejected/set: every buy, square-off and canPlaceOrder awaits it.
            reconcileQueued = false;
            Log.log(`[order] ALERT: reconcile (${logContext}) threw - clearing the in-flight gate so trading is not wedged:`, e);
        } finally {
            reconcileInFlight = null;
        }
    })();
}

// ---- End-of-day broker -> Mongo sync ----
// One run at a time; a caller that arrives while one is in flight joins it. Brokers are repaired one after the other (the Mongo-only restore inside
// eodRepairBroker is shared). Takes the reconcileInFlight gate so openTrades / canPlaceOrder / squareOff wait for the books to settle. It places no
// order; strategies are not told, they read Mongo at their next restart / POST /reconcile.
const EOD_BROKERS = ['kite', 'ant', 'breeze', 'prism'] as const;
let eodRun: Promise<Record<string, EodBrokerReport>> | null = null;

async function loadEodMarker(): Promise<{ brokers?: Record<string, { ok?: boolean; afterClose?: boolean }> } | null> {
    try {
        return await Mongo.getInstance()?.db.collection('eodReconcileRuns').findOne({ _id: localDayKey() as any }) ?? null;
    } catch { return null; }
}

// readOnlyFills (the automatic re-read for a parked Sell, intraday): no implied-price flat closes and no eodReconcileRuns marker, so it can neither book a guess nor
// overwrite today's EOD marker.
function runEodRepair(context: string, brokers: readonly (typeof EOD_BROKERS)[number][] = EOD_BROKERS, readOnlyFills = false): Promise<Record<string, EodBrokerReport>> {
    if (eodRun) return eodRun;
    const run = (async () => {
        Log.log(`[order] End-of-day sync starting (${context}) for ${brokers.join(', ')}`);
        const reports: Record<string, EodBrokerReport> = {};
        for (const b of brokers) {
            reports[b] = await bookkeeping.eodRepairBroker(b, { skipImpliedCloses: readOnlyFills });
            const r = reports[b];
            Log.log(`[order] EOD sync ${b}: ${r.ok ? 'ok' : 'FAILED'}${r.skipped ? ` (${r.skipped})` : ''}${r.error ? ` - ${r.error}` : ''}; booked ${r.bookedFills} fill(s) from the broker's own fills and ${r.bookedFlat} flat close(s) at an implied price; wrote ${r.repairedClosed} missing closed trade(s) from the fills; ${r.mismatches.length} unattributed difference(s)`);
        }
        // Order book: let the pending-limit-order trackers resolve what the brokers now say (they already poll every 15 s; this is one more pass).
        for (const name of TRACKER_BROKERS) await TRACKERS[name].poll().catch((e: any) => Log.log(`[order] EOD sync: pending ${name} order poll failed:`, e?.message ?? e));
        exitMonitor.reconcileFromTrades(bookkeeping.trades);
        // The sync may have booked or repaired fills: store the open contracts again from a full pass, for the next restart.
        if (!readOnlyFills) {
            const r = await bookkeeping.restoreOpenTradesFromMongo({ snapshotOnly: true });
            if (!r.ok) Log.log(`[order] ALERT: EOD sync: the open-contracts snapshot was not rebuilt: ${r.error}`);
        }
        if (!readOnlyFills) try {
            const set: Record<string, unknown> = { updatedAt: new Date() };
            // afterClose: only a run made at/after the EOD sync time counts as "the EOD sync is done" - an intraday /reconcile or `npm run sync` must not stop the scheduled one.
            const afterClose = isPastTime(effectiveEodReconcileTime(), '15:45');
            for (const [b, r] of Object.entries(reports)) set[`brokers.${b}`] = { ok: r.ok, afterClose, at: new Date(), skipped: r.skipped ?? null, error: r.error ?? null, bookedFills: r.bookedFills, bookedFlat: r.bookedFlat, repairedClosed: r.repairedClosed, mismatches: r.mismatches };
            await Mongo.getInstance()?.db.collection('eodReconcileRuns').updateOne({ _id: localDayKey() as any }, { $set: set }, { upsert: true });
        } catch (e: any) {
            Log.log('[order] EOD sync: could not store the run report in Mongo (eodReconcileRuns):', e?.message ?? e);
        }
        return reports;
    })();
    eodRun = run;
    const gate = run.then(() => undefined, () => undefined).finally(() => { eodRun = null; if (reconcileInFlight === gate) reconcileInFlight = null; });
    reconcileInFlight = gate;
    return run;
}

// On-demand / POST /sync / POST /reconcile: runs at any time of day (user's rule, 2026-11-12: no 09:10 gate on the sync).
async function runEodRepairNow(context: string): Promise<Record<string, EodBrokerReport>> {
    if (reconcileInFlight && !eodRun) await reconcileInFlight;
    return runEodRepair(context);
}

// A Sell parked for an unusable price (bookkeeping.recordFill) asks for the broker's trade book to be re-read: the same broker repair as POST /sync
// (runEodRepair), for that one broker, at most one per broker per 60 s, never concurrent with another sync (it waits for the in-flight one).
const UNRESOLVED_SYNC_MIN_GAP_MS = 60_000;
const unresolvedSyncLastAt = new Map<string, number>();
const unresolvedSyncPending = new Set<string>();
function requestUnresolvedSellSync(broker: string, tsym: string): void {
    const b = (EOD_BROKERS as readonly string[]).includes(broker) ? broker as (typeof EOD_BROKERS)[number] : null;
    if (!b) { Log.log(`[order] unresolved Sell ${tsym}: broker '${broker}' has no trade-book sync - needs a manual look`); return; }
    if (unresolvedSyncPending.has(b) || Date.now() - (unresolvedSyncLastAt.get(b) ?? 0) < UNRESOLVED_SYNC_MIN_GAP_MS) return;
    unresolvedSyncPending.add(b);
    unresolvedSyncLastAt.set(b, Date.now());
    (async () => {
        try {
            while (reconcileInFlight || eodRun) await (eodRun ?? reconcileInFlight)?.catch(() => undefined);
            Log.log(`[order] unresolved Sell on ${b} (${tsym}): re-reading the broker trade book`);
            await runEodRepair(`unresolved Sell fill ${tsym}`, [b], true);
        } catch (e: any) {
            Log.log(`[order] ALERT: sync for unresolved Sell on ${b} failed:`, e?.message ?? e);
        } finally { unresolvedSyncPending.delete(b); }
    })();
}
bookkeeping.setUnresolvedSellHandler(requestUnresolvedSellSync);

// Every 5 minutes, only while a parked Sell exists: repeat the ALERT for entries older than 15 min and ask for another (debounced) sync.
function unresolvedFillsTick(): void {
    const open = bookkeeping.getUnresolvedFills();
    if (open.length === 0) return;
    bookkeeping.alertStaleUnresolvedFills();
    for (const f of open) requestUnresolvedSellSync(f.broker ?? 'kite', f.tsym);
}

// Scheduled once per trading day after settings.eodReconcileTime (default 15:45): runs the brokers whose report is not ok in today's
// `eodReconcileRuns` marker, retried every 5 minutes until 23:30. The marker is in Mongo, so a restart neither repeats nor loses it.
let lastEodAttemptAt = 0;
async function eodReconcileTick(): Promise<void> {
    const weekday = new Date().getDay();
    if (weekday === 0 || weekday === 6) return;
    if (!isPastTime(effectiveEodReconcileTime(), '15:45') || isPastTime('23:30')) return;
    if (eodRun || reconcileInFlight) return;
    if (Date.now() - lastEodAttemptAt < 5 * 60_000) return;
    const marker = await loadEodMarker();
    const pending = EOD_BROKERS.filter((b) => marker?.brokers?.[b]?.ok !== true || marker?.brokers?.[b]?.afterClose !== true);
    if (pending.length === 0) return;
    lastEodAttemptAt = Date.now();
    await runEodRepair('scheduled, after the close', pending);
}

// Explicit reconcile, reached via the 'reconcileBrokerPositions' IPC case.
// Refused before 09:10: pre-market broker responses are incomplete/stale (see
// marketHours.isPastReconcileTime). Resolves only once the run - including any
// trailing coalesced run - has completed, and returns the per-broker outcome.
async function runBrokerReconcileNow(logContext: string): Promise<Record<ReconcilableBroker, boolean>> {
    if (!isPastReconcileTime()) {
        throw new Error('broker-position reconciliation refused before 09:10 - broker responses are pre-market and incomplete; retry after 09:10');
    }
    startReconcile(logContext);
    await reconcileInFlight;
    return { ...lastReconcileResult };
}

// Only useGTT=false trades ever end up in exitMonitor's watch list (see
// kiteExecutor.finalizeEntry), so this is a no-op for the GTT-brokered
// majority of trades - most ticks arriving here simply have no matching entry.
async function onTick(tick: any) {
    if (tick.type === 'option') {
        const quote = Object.assign(new OptionQuote(), tick.quote) as OptionQuote;
        priceBook.record(tick.source ?? DEFAULT_FEED_SOURCE, quote.token, quote.ltp); // the prices lock profits sells at
        onRestingTick(quote);
        await exitMonitor.handleOptionTick(quote);
        await onPaperTick(quote); // resting paper-broker sells fill on a crossing tick (in-memory book)
    }
}

const ownSocket = ownSocketTracker(); // see ipc/ownSocket.ts

const cancelWaitedBuy: WaitedBuyCanceller = (broker, userId, orderId, exchange) => getBrokerExecutor(userId, broker).cancelOrder(orderId, exchange);

const POSITION_SUBSCRIPTION_SYNC_MS = 5000;
let positionSubscriptionTimer: NodeJS.Timeout | undefined;

export async function startOrderProcess() {
    // Warm every broker's contract master before the IPC socket accepts requests, so the first
    // order inside a trading window doesn't pay the file parse. Breeze's Security Master is
    // downloaded by scripts/download-all-masters.sh (after-close), never by the platform.
    verifyMasterFiles(); // a missing required master stops the start here, naming every missing file
    AntContractMaster.getInstance().preload({ bfo: true });
    KiteContractMaster.getInstance().preload();
    PrismContractMaster.getInstance().preload();
    BreezeContractMaster.getInstance().preload();

    await Mongo.init().catch((e) => Log.log('[order] Mongo.init failed (continuing without persistence):', e));
    // Bounded wait: normally done in well under a second, but a slow build on a large collection must not hold the order process back.
    await Promise.race([ensureOrderIndexes(), new Promise<void>((r) => setTimeout(r, 15_000))]);
    await loadUserLimits().catch((e) => Log.log('[order] startup: loadUserLimits failed (continuing with defaults; reloadUserLimits can retry):', e));
    configService.onChange(() => {
        applyConfigStrategyLimits().catch((e) => Log.log(`[order] config-change limit refresh failed: ${e?.message ?? e}`));
    });
    // bookkeeping.closedTrades is in-memory only - reload today's realized
    // trades from Mongo so /closedtrades and /positionstream don't go blank
    // on every restart even though nothing was actually lost (see
    // loadClosedTradesFromMongo's comment).
    await bookkeeping.loadClosedTradesFromMongo().catch((e) => Log.log('[order] startup: loadClosedTradesFromMongo failed (continuing):', e));
    // Open positions are restored from Mongo alone, here, with no broker read and no login (user's design, 2026-11-11). Mongo is kept equal to
    // the brokers by the end-of-day sync and `npm run sync`, not by the restart. The strategies process then restores its own state from them.
    await runMongoRestore('startup').catch((e) => Log.log('[order] startup: restore from Mongo threw:', e));
    await restorePaperBook().catch((e) => Log.log('[order] startup: restoring the paper book failed (continuing):', e));
    bookkeeping.enableForeignSellWatch(); // from here on a non-platform sell event / own booking / refusal / poll may trigger the booking
    exitMonitor.reconcileFromTrades(bookkeeping.trades);

    // Restore any resting root-refill limit orders tracked before this restart,
    // so the pollPendingLimitOrders interval below can pick up a fill (or
    // cancellation) that happened while this process was down instead of
    // silently orphaning it - see pendingLimitOrders.ts's header comment.
    // Each guarded: one Mongo hiccup here must not keep the IPC server from ever starting (process would exit).
    await loadLockedSellsFromMongo().catch((e) => Log.log('[order] startup: restoring locked sells failed (continuing):', e));
    for (const name of TRACKER_BROKERS) {
        await TRACKERS[name].load().catch((e) => Log.log(`[order] startup: restoring pending ${name} limit orders failed (continuing):`, e));
    }
    await loadLockedEntries().catch((e) => Log.log('[order] startup: restoring the resting locked-price buys failed (continuing):', e));
    await loadKeptGttSells().catch((e) => Log.log('[order] startup: restoring the own-lot sells beside copies failed (continuing):', e));
    await loadUserExits().catch((e) => Log.log('[order] startup: restoring the resting square-off sells failed (continuing):', e));
    // Resting sells left behind by a close made outside the platform (the trackers must be restored first).
    await startRestingSellTrims((broker, order, token, quantity) =>
        trackerCancelListener(broker)(order.userId, order.tradingSymbol, token, quantity, order.exchange, 'Sell', broker, order.orderId, 'CANCELLED'))
        .catch((e) => Log.log('[order] startup: resting-sell trim failed (retried):', e));

    // cancelAnyRestingLimitSell is now module-scoped (see its definition above
    // handleRequest) so both this drawdown-breach handler and
    // handleRequest's 'cancelRestingLimitSells' IPC case (BulkPcrStrategy's
    // hedge hand-off) can call it.

    // Auto-squareoff on daily/weekly drawdown breach (see bookkeeping.ts's
    // drawdownState (daily/weekly), checked after every
    // closing trade) - closes a snapshot of the user's remaining open
    // positions through their configured broker. Each squareoff's own Sell
    // fill re-enters this same check, which is safe: it only ever acts on
    // trades still open at that moment, so it converges once none are left.
    // Routed via getBrokerExecutor (same dispatch case 'squareOff' uses) rather
    // than a hand-rolled ant/else-kite branch, so a breeze-routed position
    // (e.g. ContinuousStrategy with config.yml broker: breeze) doesn't get
    // misrouted to a Kite square-off call for a symbol it never bought there.
    // Trade has no `exchange` field, so it's inferred from tsym - same
    // SENSEX/BFO convention used everywhere else in this file (onFill,
    // resolveOptionContractForBroker, buyToCloseShortLegForUser) since
    // BulkPcrStrategy's SENSEX/BFO support means not every trade here is NFO.
    //
    // Resolved via trade.broker (falling back to the per-user default only
    // when a trade has none) rather than getBrokerExecutor(user) alone -
    // bookkeeping.getUserBroker(user) only ever resolves one broker per user
    // and can never return 'prism', so a BulkPcrStrategy position opened on
    // ant/prism (BulkPcrAutoStartStrategy's multi-broker fan-out) would
    // otherwise force-close against whatever stale single broker the user's
    // settings/config.yml happen to say, missing the real resting order
    // entirely - the same "stuck position with no exit" failure mode this
    // project already took a live loss from.
    // In-flight guard for short-leg buy-to-close, shared by the breach handler and the expiry sweep.
    const expirySquareOffInFlight = new Set<string>();
    bookkeeping.onDrawdownBreach(async (user) => {
        // A buy still resting at a clicked price must not fill after the breach (not awaited: the exits below must not wait for it).
        for (const o of pendingLockedOrders().filter((p) => p.userId === user && p.action === 'Buy')) {
            void cancelLockedOrder(user, o.broker, o.orderId, 'drawdown limit breached').catch((e) => Log.log('[order] drawdown breach: cancelling the resting buy failed for', o.tsym, e));
        }
        // Nor a buy an executor is still waiting on (it can rest for BUY_FILL_WAIT).
        void cancelWaitedBuysOf(user, cancelWaitedBuy, 'drawdown limit breached').catch((e) => Log.log('[order] drawdown breach: cancelling the waiting buys failed for', user, e));
        for (const trade of bookkeeping.trades.filter((t) => t.user === user)) {
            try {
                await forceCloseTrade(trade);
            } catch (e) {
                Log.log('[order] Auto-squareoff on drawdown breach failed for', trade.tsym, e);
            }
        }
        // ButterflyStrategy's short legs are NOT in bookkeeping.trades (separate ledger - see
        // bookkeeping.recordShortFill) and were otherwise never force-closed by a drawdown
        // breach - found on review: a user breaching their loss limit would ride an open short
        // leg completely uncovered. Buy-to-close, not squareOff (a short reduces via a BUY).
        for (const shortTrade of bookkeeping.shortTrades.filter((t) => t.user === user)) {
            // Same key as the expiry sweep below, so overlapping breach events and the sweep cannot double-buy-to-close.
            const key = shortCloseKey(shortTrade);
            if (expirySquareOffInFlight.has(key)) {
                Log.log('[order] Drawdown buy-to-close skipped for', shortTrade.tsym, '- one is already in flight');
                continue;
            }
            expirySquareOffInFlight.add(key);
            try {
                await buyToCloseShortLegForUser(user, shortTrade);
            } catch (e) {
                Log.log('[order] Auto-buy-to-close on drawdown breach failed for', shortTrade.tsym, e);
            } finally {
                expirySquareOffInFlight.delete(key);
            }
        }
    });

    startRestingWatch();
    connectAntOrderNotifyIfSessionValid('startup');
    connectBreezeOrderNotifyIfSessionValid('startup').catch((e) => Log.log('[order] connectBreezeOrderNotifyIfSessionValid failed:', e));

    // Today's daily-drawdown latches are restored once at startup (not awaited: a failed read is logged and the
    // realized check still applies). Then the daily drawdown is re-evaluated every 10s for users with open positions,
    // since open P&L moves between fills (maxloss.md B4.3).
    bookkeeping.loadDrawdownLatches().catch((e) => Log.log('[order] loadDrawdownLatches failed:', e));

    // Re-entrancy-guarded: a poll slower than its interval must not overlap itself (double-booking, double notifies).
    const guardedInterval = (name: string, fn: () => Promise<unknown>, ms: number) => {
        let running = false;
        setInterval(() => {
            if (running) return;
            running = true;
            fn().catch((e) => Log.log(`[order] ${name} failed:`, e)).finally(() => { running = false; });
        }, ms);
    };
    guardedInterval('evaluateOpenDrawdowns', () => bookkeeping.evaluateOpenDrawdowns(), 10_000);
    guardedInterval('pollGttFills', pollGttFills, 60_000);
    guardedInterval('reconcileManualSells', reconcileManualSells, 60_000); // kite: the 'not placed by this platform' ALERT only (the booking is the watch below)
    // Safety poll of the non-platform-sell booking, all four brokers, ONLY for a broker whose lots the platform holds (flat = nothing scheduled, no call).
    // Each check reads the broker's positions once (the trade book only when the platform holds more than the broker) and the watch lets one check run
    // per (broker, contract) per 15 s and one per broker at a time, so it can never exceed a few reads a minute per broker.
    guardedInterval('pollForeignSells', async () => bookkeeping.pollForeignSells(), 15_000);
    guardedInterval('sweepRestingSellTrims', () => sweepRestingSellTrims(), 15_000);
    // The broker -> Mongo sync is an END-OF-DAY job (user's design, 2026-11-11), not a periodic one: it runs once after the close (eodReconcileTick) and
    // on demand (`npm run sync` -> POST /sync). No broker is read intraday for it.
    guardedInterval('eodReconcile', eodReconcileTick, 60_000);
    guardedInterval('unresolvedFillsTick', async () => unresolvedFillsTick(), 5 * 60_000);
    guardedInterval('sweepUserExits', () => sweepUserExits(), 4_000); // puts a position's GTT back once its square-off sell is gone
    guardedInterval('sweepPartialBuys', () => sweepPartialBuys(), 5_000); // a partly filled locked-price buy is cut so its fill is booked and protected
    guardedInterval('sweepWaitedBuys', () => sweepWaitedBuys(cancelWaitedBuy), 5_000); // a waited entry buy orphaned by a restart / failed cancel, or overtaken by EOD / the global max profit
    for (const name of TRACKER_BROKERS) guardedInterval(`pollPending${name === 'kite' ? '' : name[0].toUpperCase() + name.slice(1)}LimitOrders`, () => TRACKERS[name].poll(), 15_000);
    // Force-close every open position by 3:15pm on NIFTY's weekly expiry day
    // (Tuesday) - see isPastExpirySquareOffTime's comment. Polled rather than
    // event-driven since there's no fill/tick event marking "expiry day
    // deadline reached". expirySquareOffInFlight guards against re-submitting
    // a squareoff for the same open position on the next tick before its
    // Sell fill has removed it from bookkeeping.trades; a failed attempt is
    // simply retried on the next tick since the trade is still open.
    setInterval(() => {
        const niftyExpiry = isPastExpirySquareOffTime();
        const sensexExpiry = !niftyExpiry && isPastSensexExpirySquareOffTime(); // on a SENSEX expiry day only SENSEX contracts are swept
        if (!niftyExpiry && !sensexExpiry) return;
        for (const trade of bookkeeping.trades.slice()) {
            if (sensexExpiry && !String(trade.tsym ?? '').toUpperCase().startsWith('SENSEX')) continue;
            // Shares forceCloseTrade's in-flight guard with the drawdown-breach handler.
            forceCloseTrade(trade)
                .catch((e) => Log.log('[order] Expiry-day auto-squareoff failed for', trade.tsym, e));
        }
        // ButterflyStrategy's short legs are NOT in bookkeeping.trades - see the
        // drawdown-breach handler's identical comment above for why this sweep must also
        // separately cover bookkeeping.shortTrades, or a SellToOpen leg still open at the
        // 3:15pm expiry deadline would ride uncovered with nothing to force-close it.
        for (const shortTrade of bookkeeping.shortTrades) {
            if (sensexExpiry && !String(shortTrade.tsym ?? '').toUpperCase().startsWith('SENSEX')) continue;
            const key = shortCloseKey(shortTrade);
            if (expirySquareOffInFlight.has(key)) continue;
            expirySquareOffInFlight.add(key);
            buyToCloseShortLegForUser(shortTrade.user, shortTrade)
                .catch((e) => Log.log('[order] Expiry-day auto-buy-to-close failed for', shortTrade.tsym, e))
                .finally(() => expirySquareOffInFlight.delete(key));
        }
    }, 60_000);

    // Ticks for exitMonitor's useGTT=false watches arrive over the data socket (the same link the strategies side uses).
    DataLink.getInstance().onTick((tick) => {
        onTick(tick).catch((e) => Log.log('[order] Failed to handle a tick:', e));
    });
    DataLink.getInstance().connect();
    // Every open position's contract ticks (lock profits prices from the ticks): synced on each fill and every few seconds.
    bookkeeping.onFill(() => syncPositionSubscriptions(bookkeeping.trades));
    positionSubscriptionTimer = setInterval(() => {
        try { syncPositionSubscriptions(bookkeeping.trades); } catch (e) { Log.log('[order] position tick subscriptions failed:', e); }
    }, POSITION_SUBSCRIPTION_SYNC_MS);

    if (fs.existsSync(ORDER_SOCKET_PATH)) fs.unlinkSync(ORDER_SOCKET_PATH);

    const server = net.createServer((socket) => {
        clients.add(socket);
        Log.log('[order] Client connected, total:', clients.size);

        readJsonLines(
            socket,
            async (msg) => {
                if (msg.kind === 'request') {
                    const response = await handleRequest(msg as OrderRequest);
                    writeJsonLine(socket, response);
                }
            },
            (line, err) => Log.log('[order] Failed to parse client message:', line, err)
        );

        socket.on('close', () => {
            clients.delete(socket);
            Log.log('[order] Client disconnected, total:', clients.size);
        });
        socket.on('error', (e) => Log.log('[order] Client socket error:', e));
    });

    server.listen(ORDER_SOCKET_PATH, () => {
        ownSocket.record(ORDER_SOCKET_PATH);
        Log.log('[order] Listening on', ORDER_SOCKET_PATH);
    });
}

export function stopOrderProcess(): void {
    if (positionSubscriptionTimer) clearInterval(positionSubscriptionTimer);
    ownSocket.unlink(ORDER_SOCKET_PATH);
}

// Exits only after the fills just booked are in Mongo (bounded): see OrderBookkeeping.drainPendingWrites.
export async function drainOrderWrites(): Promise<void> {
    try { await bookkeeping.drainPendingWrites(); } catch { /* exit anyway */ }
}

// Standalone entry (the old two-process topology, still useful for debugging `order` alone). The merged process starts it from
// tradingProcess.ts instead.
if (require.main === module) {
    startOrderProcess().catch((e) => {
        Log.log('[order] Fatal startup error:', e);
        process.exit(1);
    });

    process.on('SIGTERM', () => {
        stopOrderProcess();
        void drainOrderWrites().finally(() => process.exit(0));
    });
}
