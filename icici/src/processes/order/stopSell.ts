import Log from '../../util/Log';
import { Trade } from '../../model/model';
import { roundToTick } from '../../util/tick';
import { exchangeForTsym } from '../../util/underlyings';
import { markNotPlaced } from '../../util/notPlaced';
import { acquireKeyLock } from '../../util/keyedLock';
import { isPastEodClose } from '../../util/eodClose';
import { isPastMarketClose } from '../../util/marketHours';
import { sleep } from '../../util/sleep';
import { BrokerRetry, errorText } from '../../util/brokerRetry';
import type { BrokerName } from '../../util/brokerName';
import bookkeeping from './bookkeeping';
import { BrokerExecutor, OrderAlreadyFilledError, OptionExchange, waitUntilNotResting, withSellLock } from './BrokerExecutor';
import { squareOffLimitChunked } from './chunkedOrder';
import { getExecutorByBroker } from './brokerExecutors';
import { TRACKERS } from './pendingTrackers';
import { releaseGttsForSell, watchInApp, withGttSellLock } from './gttRelease';
import { placeLimitSellBareOnAnt } from './antExecutor';

// The stop exit of a calculated-stop strategy (util/calculatedStop.ts): the open quantity of one position rests as limit sells at the given stop
// price until it fills. The price is never taken from the market and a resting stop sell is never moved; a price that gaps below it just leaves
// the order open. restStopSell is idempotent, so every caller (the in-app exit monitor, the strategy's tick stop, a restart, a later fill) may
// call it again: what already rests as a stop sell, or at a price no higher than the stop (a lower lock sell), counts as covering and is left
// alone; any other resting sell (the target sell) is cancelled first, and only the uncovered quantity is placed. The orders are on the broker's
// pending tracker with the persisted `stop` mark, so their fills are booked as usual, a restart recognises them, and the end-of-day close, a
// force-close and lock profits cancel / move them like any resting sell.

export interface RestStopResult { price: number; openQuantity: number; restingQuantity: number; placedQuantity: number; orderIds: string[] }

type Resting = { orderId: string; action: 'Buy' | 'Sell'; quantity: number; exchange: OptionExchange; price?: number; stop?: boolean };

const rowsOf = (userId: string, broker: string, tsym: string): Trade[] =>
    bookkeeping.trades.filter((t) => t.user === userId && t.tsym === tsym && (t.broker ?? 'kite') === broker && t.quantity > 0);
const openOf = (userId: string, broker: string, tsym: string): number => rowsOf(userId, broker, tsym).reduce((s, t) => s + t.quantity, 0);

export async function restStopSell(userId: string, broker: BrokerName, tsym: string, stopPrice: number): Promise<RestStopResult> {
    const price = roundToTick(stopPrice);
    if (!(price > 0)) throw markNotPlaced(new Error(`stop sell of ${tsym} (${userId}): invalid stop price ${stopPrice}`));
    const release = await acquireKeyLock(`stopsell:${broker}:${userId}:${tsym}`);
    const busyKey = `${broker}:${userId}:${tsym}`;
    let claimed = false;
    let gttRemoved = false;
    let done = false;
    try {
        // One exit operation per position at a time (shared with the square-off paths): the caller retries.
        if (bookkeeping.pendingSquareOffs.has(busyKey)) throw markNotPlaced(new Error(`An exit of ${tsym} is already in progress for ${userId}`));
        bookkeeping.pendingSquareOffs.add(busyKey);
        claimed = true;
        const ex = getExecutorByBroker(broker, 'restStopSell');
        // No GTT may stay live beside the sell. One that already fired is booked, or its open order put on the pending tracker, first.
        if (broker === 'kite') gttRemoved = await withGttSellLock(userId, tsym, () => releaseGttsForSell(userId, tsym));
        const open = () => openOf(userId, broker, tsym);
        const sells = () => (ex.findPendingOrders(userId, tsym) as Resting[]).filter((o) => o.action === 'Sell');
        const covers = (o: Resting) => o.stop === true || (o.price !== undefined && o.price > 0 && o.price <= price + 0.025);
        const restingQuantity = () => sells().reduce((s, o) => s + o.quantity, 0);
        const result = (placedQuantity: number, orderIds: string[]): RestStopResult => ({ price, openQuantity: open(), restingQuantity: restingQuantity(), placedQuantity, orderIds });
        if (!(open() > 0)) { done = true; return result(0, []); }

        const raced: string[] = [];
        for (const o of sells().filter((s) => !covers(s))) {
            try {
                await ex.cancelOrder(o.orderId, o.exchange);
                Log.log(`[order] stop sell of ${tsym} (${userId}, ${broker}): cancelled the resting sell ${o.orderId}${o.price ? ' @ ' + o.price : ''}`);
            } catch (e) {
                if (!(e instanceof OrderAlreadyFilledError)) throw e; // state of that sell unknown: selling now could sell twice
                raced.push(o.orderId);
            }
        }
        if (raced.length > 0) {
            void TRACKERS[broker].poll().catch((e) => Log.log(`[order] stop sell: poll of ${broker} failed:`, e));
            await waitUntilNotResting(sells, raced, `${tsym} (${userId})`);
        }
        if (sells().some((s) => !covers(s))) throw new Error(`stop sell of ${tsym} (${userId}): another sell is still counted as resting (fill not booked yet)`);

        const wanted = open() - restingQuantity();
        let placed = 0;
        let orderIds: string[] = [];
        if (wanted > 0) {
            const row = rowsOf(userId, broker, tsym)[0];
            if (!row?.token) throw markNotPlaced(new Error(`stop sell of ${tsym} (${userId}): the position has no instrument token`));
            // Each order is marked as soon as it is placed: a poll between two freeze chunks must already know it is a stop sell.
            const marking: Pick<BrokerExecutor, 'brokerName' | 'squareOffLimit'> = {
                brokerName: ex.brokerName,
                squareOffLimit: async (u, t, token, quantity, exchange, limit) => {
                    // An ANT exit must be placed under the entry's product, or it opens a new position instead of closing.
                    const r = broker === 'ant' && row.product
                        ? await withSellLock('ant', u, t, () => placeLimitSellBareOnAnt(u, t, token, quantity, limit, exchange as 'NFO' | 'BFO', row.product))
                        : await ex.squareOffLimit(u, t, token, quantity, exchange, limit);
                    TRACKERS[broker].setStop?.(r.orderId, limit);
                    return r;
                },
            };
            const r = await squareOffLimitChunked(marking, userId, tsym, String(row.token), wanted, exchangeForTsym(tsym), price);
            placed = r.placedQuantity;
            orderIds = r.orderIds;
            Log.log(`[order] STOP SELL ${tsym} (${userId}, ${broker}): limit sell of ${placed} @ ${price} placed (${orderIds.join(',')}) - rests until filled, not re-priced`);
        }
        if (restingQuantity() < open()) throw new Error(`stop sell of ${tsym} (${userId}): only ${restingQuantity()} of ${open()} rests at the broker`);
        done = true;
        return result(placed, orderIds);
    } finally {
        // What a removed GTT no longer protects and nothing rests for goes to the in-app monitor.
        if (gttRemoved && !done) watchInApp(userId, tsym);
        if (claimed) bookkeeping.pendingSquareOffs.delete(busyKey);
        release();
    }
}

const keeping = new Set<string>();
const keepRetry = new BrokerRetry();
const lastDeath = new Map<string, number>();
const DEATH_STREAK_MS = 10 * 60_000; // a stop sell that rested this long starts the back-off afresh
export const keepWait = { stepMs: 5_000 };

// The broker cancelled or rejected a stop sell (the platform's own cancels never come here): it is placed again at the same price, with the shared
// back-off and broker pause (util/brokerRetry.ts), until it rests, the position is gone, or the end-of-day close is due.
export async function keepStopSellResting(userId: string, broker: BrokerName, tsym: string, price: number, why: string): Promise<void> {
    const key = `${broker}:${userId}:${tsym}`;
    if (keeping.has(key)) return;
    keeping.add(key);
    try {
        if (Date.now() - (lastDeath.get(key) ?? 0) > DEATH_STREAK_MS) keepRetry.forget(key);
        let error: unknown = why;
        for (;;) {
            if (!(openOf(userId, broker, tsym) > 0)) return;
            lastDeath.set(key, Date.now());
            const f = keepRetry.fail(broker, key, error);
            if (f.log) Log.log(`[order] ${f.alert ? 'ALERT: ' : ''}stop sell of ${tsym} (${userId}, ${broker}) @ ${price} is not resting (${errorText(error)}, time ${f.n}) - placing it again at the same price`);
            do {
                await sleep(keepWait.stepMs);
                if (isPastEodClose() || isPastMarketClose() || !(openOf(userId, broker, tsym) > 0)) return;
            } while (!keepRetry.due(key));
            try {
                await restStopSell(userId, broker, tsym, price);
                return;
            } catch (e) {
                error = e;
            }
        }
    } finally {
        keeping.delete(key);
    }
}
