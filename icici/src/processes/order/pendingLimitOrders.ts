import Log from '../../util/Log';
import Kite from '../../kite/Kite';
import { isPastMarketClose } from '../../util/marketHours';
import { PendingOrder, PendingOrderTracker } from './pendingOrderTracker';

// Kite limit orders placed via placeLimitBuyBareOnKite (kiteExecutor.ts) - ContinuousStrategy's target-hit re-entries -
// and, since 2026-09-22, via placeLimitSellBareOnKite - BulkPcrStrategy's target-hit exit, which needs a resting SELL leg
// instead of a blind market order. `action` distinguishes the two so a fill is recorded as the right side. No automatic
// timeout - a resting order polls indefinitely unless explicitly cancelled (see untrackPendingLimitOrder, used by
// ContinuousStrategy's root-refill drift-cancel check). The loop itself lives in pendingOrderTracker.ts.
//
// The Mongo mirror exists so a process restart can't silently orphan a resting order's eventual fill (live incident
// 2026-09-01: a root-refill filled ~45min after placement across an order-process restart, was never recorded, and left a
// 65-lot position open at the broker with zero app-side tracking).
interface PendingLimitOrder extends PendingOrder {
    instrumentToken: string;
}

// One getOrders() call per tick (every order's latest state) instead of a getOrderHistory call per pending order: N resting chunks
// would otherwise cost N REST calls every 15s, the pattern that already hit a broker rate limit. An order missing from the snapshot
// (very new, or the list is truncated) falls back to its own history.
type KiteOrderRow = { order_id: string; status: string; average_price: number; filled_quantity: number };
// When the account-wide list could not be read, orders missing from it are looked up one by one - at most HISTORY_FALLBACKS_PER_TICK of them
// (a failing list is often a rate limit, which N more calls would only worsen); the rest wait for the next tick.
interface KiteSnapshot { orders: Map<string, KiteOrderRow>; historyBudget: number }
const HISTORY_FALLBACKS_PER_TICK = 5;
const tracker = new PendingOrderTracker<PendingLimitOrder, KiteSnapshot, 'kite'>({
    broker: 'kite',
    collection: 'pendingLimitOrders',
    label: 'Kite',
    bookAtAnyPrice: true,
    tokenOf: (order) => order.instrumentToken,
    ready: () => Kite.getInstance().hasValidSession(),
    notReadyCause: () => Kite.getInstance().lastSessionError,
    fetchSnapshot: async (): Promise<KiteSnapshot> => {
        try {
            const orders: KiteOrderRow[] = await Kite.getInstance().getKiteConnect().getOrders() as any;
            return { orders: new Map(orders.map((o) => [String(o.order_id), o])), historyBudget: Number.POSITIVE_INFINITY };
        } catch (e) {
            // The account-wide list failing must not blind every order: a few are looked up by their own history this tick.
            Log.log(`[order] pending Kite orders: getOrders failed - falling back to per-order history for up to ${HISTORY_FALLBACKS_PER_TICK} orders this tick:`, e);
            return { orders: new Map<string, KiteOrderRow>(), historyBudget: HISTORY_FALLBACKS_PER_TICK };
        }
    },
    statusOf: async (order, snapshot) => {
        let latest: KiteOrderRow | undefined = snapshot.orders.get(order.orderId);
        if (!latest) {
            if (snapshot.historyBudget <= 0) return { status: 'PENDING' };
            snapshot.historyBudget--;
            let history: KiteOrderRow[];
            try {
                history = await Kite.getInstance().getKiteConnect().getOrderHistory(order.orderId) as any;
            } catch (e: any) {
                // Kite keeps only the current trading day's orders. An id that is in neither today's list nor its own history is a
                // previous day's order (restored from Mongo after a restart): it can no longer rest, so polling it forever only
                // errors every tick. Untracked as CANCELLED without notifying listeners; whether it filled before is the next
                // reconcile()'s to find (positions are loaded from the broker there).
                if (/Couldn't find that `?order_id`?/i.test(String(e?.message ?? e))) {
                    Log.log(`[order] ALERT: Kite order ${order.orderId} (${order.tradingSymbol}, ${order.userId}, ${order.action} ${order.quantity}) is unknown to Kite (a previous day's order) - untracked; run POST /reconcile if a fill of it may be unbooked`);
                    return { status: 'CANCELLED', skipListener: true };
                }
                throw e;
            }
            latest = history[history.length - 1];
        }
        if (!latest) return { status: 'PENDING' };
        // Kite Connect has no separate "EXPIRED" status - an unfilled DAY order the exchange auto-cancels at EOD comes back as
        // plain 'CANCELLED', indistinguishable from a same-day manual cancel. Re-placing after the close fails and drives the
        // position into phase='error' every EOD (live incident 2026-09-24), so a CANCELLED after the close is deferred to the next
        // morning's reconcile(). A manual cancel landing that late is rare and deferring is always safe.
        return {
            status: latest.status,
            fillPrice: latest.average_price,
            filledQuantity: Number(latest.filled_quantity ?? 0),
            skipListener: latest.status === 'CANCELLED' && isPastMarketClose(),
        };
    },
    fromDoc: (row) => ({
        orderId: row.orderId,
        userId: row.userId,
        tradingSymbol: row.tradingSymbol,
        instrumentToken: row.token ?? row.instrumentToken,
        quantity: row.quantity,
        ...(row.price > 0 ? { price: row.price } : {}),
        exchange: row.exchange,
        action: row.action ?? 'Buy', // pre-2026-09-22 rows predate this field - all were Buy
    }),
});

export const onCancelled = tracker.onCancelled;
export const onTracked = tracker.onTracked;
export const checkNow = tracker.checkNow;
// Used to cancel a resting SELL leg before a force-close path (EOD expiry-day squareoff, drawdown-breach auto-squareoff -
// both in orderProcess.ts) also market-sells the same still-open quantity, which would otherwise double-sell it.
export const findPendingOrdersForSymbol = tracker.find;
export const allPendingOrders = tracker.all;
// True while this order is tracked for its owner's fill booking (restored from Mongo after a restart).
export const isTrackedPendingOrder = (orderId: string): boolean => tracker.get(orderId) !== undefined;
export const trackPendingLimitOrder = tracker.track;
export const setPendingLimitOrderPrice = tracker.setPrice;
export const setPendingLimitOrderLock = tracker.setLocked;
export const setPendingLimitOrderStop = tracker.setStop;
export const stopPriceOfOrder = tracker.stopPriceOf;
// Called after an explicit cancel (cancelOrderOnKite) so the poll doesn't keep polling an order we just told the broker to drop.
export const untrackPendingLimitOrder = tracker.untrack;
export const beginCancelOfPendingLimitOrders = tracker.beginCancel;
export const endCancelOfPendingLimitOrders = tracker.endCancel;
export const silenceListenersOfPendingLimitOrders = tracker.silenceListeners;
export const loadPendingLimitOrdersFromMongo = tracker.loadFromMongo;
export const pollPendingLimitOrders = tracker.poll;
// A buy an executor waits for (see PendingOrderTracker.awaitBuy).
export const awaitKiteBuy = tracker.awaitBuy;
export const isHeldKiteOrder = tracker.isHeld;
