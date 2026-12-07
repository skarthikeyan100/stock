import Log from '../../util/Log';
import Mongo from '../../tools/mongo';
import bookkeeping from './bookkeeping';
import { OptionExchange, OrderAlreadyFilledError } from './BrokerExecutor';
import { getBrokerExecutor } from './brokerExecutors';
import { TRACKERS } from './pendingTrackers';
import type { TrackerBroker } from './pendingOrderTracker';

// A sell made outside the platform that took the platform's lots leaves the platform's own resting sell(s) live for quantity that is no longer
// held: filled later, it opens a short (live 2026-12-07 NIFTY26D0825700CE: manual sell 10:20:38, the resting 139.05 sell still filled 10:23:57).
// Once such a close is booked, every resting sell of that user's contract is cancelled when together they exceed what is still held (all of them:
// the strategies re-place a leg's whole remainder on any cancel), and the cancel is reported like a broker-side one for the quantity still held,
// so the remainder is protected again. The work item is durable (Mongo) and retried until the cancels go through.

const COLLECTION = 'restingSellTrims';
const SETTLE_MS = 10_000; // a marked item whose booking has not asked for the run yet is left alone by the timer this long
const today = () => new Date().toLocaleDateString('en-CA');
const col = () => Mongo.getInstance()?.db?.collection(COLLECTION);

export interface TrimItem { broker: TrackerBroker; userId: string; tsym: string; day: string; readyAt: number }
export type CancelReporter = (broker: TrackerBroker, order: { orderId: string; userId: string; tradingSymbol: string; exchange: OptionExchange }, token: string, quantity: number) => void;

const items = new Map<string, TrimItem>();
const running = new Set<string>();
const alerted = new Set<string>();
let report: CancelReporter | undefined; // unset until the pending-order trackers are restored: nothing runs before that

const keyOf = (i: { broker: string; userId: string; tsym: string }) => `${i.broker}|${i.userId}|${i.tsym}`;

/** Called before the close is booked, so a restart in between does not lose the work. */
export async function markRestingSellTrim(broker: TrackerBroker, userId: string, tsym: string): Promise<void> {
    const item: TrimItem = { broker, userId, tsym, day: today(), readyAt: Date.now() + SETTLE_MS };
    items.set(keyOf(item), item);
    try { await col()?.replaceOne({ broker, userId, tsym }, { ...item }, { upsert: true }); } catch (e) { Log.log(`[order] ${COLLECTION}: Mongo persist failed for ${tsym} (${userId}):`, e); }
}

export async function startRestingSellTrims(reporter: CancelReporter): Promise<void> {
    report = reporter;
    const rows: any[] = (await col()?.find({}).toArray()) ?? [];
    for (const r of rows) items.set(keyOf(r), { broker: r.broker, userId: r.userId, tsym: r.tsym, day: r.day, readyAt: 0 });
    await sweepRestingSellTrims();
}

export async function sweepRestingSellTrims(): Promise<void> {
    for (const item of Array.from(items.values())) {
        if (item.readyAt <= Date.now()) await runRestingSellTrim(item.broker, item.userId, item.tsym);
    }
}

async function done(key: string, item: TrimItem): Promise<void> {
    if (items.get(key) !== item) return; // marked again meanwhile
    items.delete(key);
    alerted.delete(key);
    try { await col()?.deleteOne({ broker: item.broker, userId: item.userId, tsym: item.tsym }); } catch (e) { Log.log(`[order] ${COLLECTION}: Mongo delete failed for ${item.tsym}:`, e); }
}

export async function runRestingSellTrim(broker: TrackerBroker, userId: string, tsym: string): Promise<void> {
    const key = keyOf({ broker, userId, tsym });
    const item = items.get(key);
    if (!item || !report || running.has(key)) return;
    running.add(key);
    try {
        if (item.day !== today() || broker === 'paper') return await done(key, item); // day orders: nothing of an earlier day rests
        const resting = TRACKERS[broker].all().filter((o) => o.userId === userId && o.tradingSymbol === tsym && o.action === 'Sell');
        const rows = bookkeeping.trades.filter((t) => t.broker === broker && t.user === userId && t.tsym === tsym && Number(t.quantity) > 0);
        const held = rows.reduce((s, t) => s + Number(t.quantity), 0);
        const restingQty = resting.reduce((s, o) => s + Number(o.quantity), 0);
        if (restingQty <= held) return await done(key, item);
        Log.log(`[order] ALERT: ${tsym} (${broker}, ${userId}) has ${restingQty} resting to sell but holds only ${held} after a close made outside the platform - cancelling the resting sell(s)`);
        const executor = getBrokerExecutor(userId, broker);
        const cancelled: { order: (typeof resting)[number]; unfilled: number; stopPrice?: number }[] = [];
        let racedFill = 0;
        let failed = false;
        for (const order of resting) {
            const stopPrice = TRACKERS[broker].stopPriceOf?.(order.orderId);
            try {
                await executor.cancelOrder(order.orderId, order.exchange);
                cancelled.push({ order, unfilled: Number(order.quantity), stopPrice });
                Log.log(`[order] cancelled resting sell ${order.orderId} of ${tsym} (${userId}) - its lots were sold outside the platform`);
            } catch (e) {
                if (e instanceof OrderAlreadyFilledError) {
                    racedFill += e.filledQuantity;
                    cancelled.push({ order, unfilled: Math.max(0, Number(order.quantity) - e.filledQuantity), stopPrice });
                    if (e.filledQuantity > held) Log.log(`[order] ALERT: resting sell ${order.orderId} of ${tsym} (${userId}) had already filled ${e.filledQuantity} against ${held} held - the account may be short, check the broker position`);
                } else {
                    failed = true;
                    if (!alerted.has(key)) {
                        alerted.add(key);
                        Log.log(`[order] ALERT: could not cancel resting sell ${order.orderId} of ${tsym} (${broker}, ${userId}) whose lots were sold outside the platform - if it fills the account goes short; retrying:`, e);
                    }
                }
            }
        }
        // What is still held and no longer covered: reported as cancelled so its owner (strategy, stop sell, locked sell) places the sell again.
        let left = Math.max(0, held - racedFill);
        const token = String(rows[0]?.token ?? '');
        let stopReported = false;
        for (const c of cancelled) {
            const q = Math.min(c.unfilled, left);
            if (q <= 0) continue;
            left -= q;
            if (c.stopPrice !== undefined) { if (stopReported) continue; stopReported = true; } // one stop sell covers the whole position
            report(broker, c.order, token, q);
        }
        if (!failed) await done(key, item);
    } catch (e) {
        Log.log(`[order] resting-sell trim of ${tsym} (${broker}, ${userId}) failed (retried):`, e);
    } finally {
        running.delete(key);
    }
}
