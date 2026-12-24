import Log from '../../util/Log';
import Mongo from '../../tools/mongo';
import Kite from '../../kite/Kite';
import { Trade } from '../../model/model';
import { exchangeForTsym } from '../../util/underlyings';
import { usesCalculatedStop } from '../../util/calculatedStop';
import { splitIntoFreezeQtyChunks } from '../../util/quantityChunks';
import { COPY_GTTS, ORDER_OWNERS } from '../../util/copyTrades';
import bookkeeping from './bookkeeping';
import * as exitMonitor from './exitMonitor';
import { defaultFreezeQty, throttleOrderPlacement } from './chunkedOrder';
import { gttIdsOf, persistGttTriggerId, isReprotecting, kiteOwnerCap } from './kiteExecutor';
import { removeGtts, placeSplitGtts, addGttIds, coverWithGtts, watchInApp, withGttSellLock, saveExitRecord } from './gttRelease';
import { findPendingOrdersForSymbol, trackPendingLimitOrder } from './pendingLimitOrders';
import { registerLockedOrder, kickPoll } from './lockedOrders';

// Lock profits on a Kite position that holds the admin's own lots AND a mirrored copy under one GTT: only the own lots are sold.
//  1. The position's GTTs are deleted and confirmed gone (the in-app monitor is the exit meanwhile).
//  2. A GTT for exactly the COPY quantity is placed at the position's stop / target.
//  3. The own quantity is rested as a limit sell at the locked price. GTT quantity + resting quantity = held, so nothing can be sold twice.
// While the sell rests the own lots have the in-app hard stop; its booking leaves the copy's GTT alive (bookkeeping.keepGttsOn). If it dies
// unfilled, lockedSquareOff.sweepUserExits covers the own lots by GTT again (exit record `split`). Any failed step puts the whole position
// back under GTT, or under the in-app monitor, and ALERTs.

export interface SplitResult { orderIds: string[]; placedQuantity: number; error?: string }

export async function sellOwnKeepingCopy(userId: string, row: Trade, price: number, wanted: number, copyQty: number): Promise<SplitResult> {
    const tsym = row.tsym;
    const exchange = exchangeForTsym(tsym);
    const key = `kite:${userId}:${tsym}`;
    const result: SplitResult = { orderIds: [], placedQuantity: 0 };
    if (bookkeeping.pendingSquareOffs.has(key) || isReprotecting(userId, tsym)) return { ...result, error: `a sell or a target / stop change of ${tsym} is already in progress` };
    bookkeeping.pendingSquareOffs.add(key);
    let restore = false;
    try {
        await withGttSellLock(userId, tsym, async () => {
            if ((await removeGtts(userId, row, { platformSell: true })) === 'closed') return;
            restore = true;
            if (gttIdsOf(row).length > 0) throw new Error('a GTT of the position has triggered and is not booked yet');
            const stop = Number(row.stopLossPrice);
            const target = Number(row.targetPrice);
            exitMonitor.registerTrade(row, exchange, 'kite', false);
            const resting = findPendingOrdersForSymbol(userId, tsym).filter((o) => o.action === 'Sell').reduce((s, o) => s + Number(o.quantity), 0);
            const held = row.quantity;
            const own = Math.min(wanted, held - copyQty - resting);
            if (!(own > 0)) return;
            const last = price; // the live price the lock was taken at
            if (!(stop > 0 && stop < last && last < target)) throw new Error(`the price ${last} is not between the stop ${stop} and the target ${target}: no GTT can be placed for the copy`);
            const sellable = await Kite.getInstance().getSellableQuantity(tsym);
            if (sellable < held - resting) throw new Error(`Kite shows ${sellable} sellable, the books hold ${held} (${resting} resting)`);
            let ids: number[];
            try {
                ids = await placeSplitGtts({ tsym, exchange, quantity: copyQty, entry: stop, targetPoints: target - stop, stopPoints: 0, last, stopAtTrigger: usesCalculatedStop(userId) });
            } catch (e: any) {
                if (e?.liveGttIds?.length) { addGttIds(row, e.liveGttIds); persistGttTriggerId(row); }
                throw e;
            }
            addGttIds(row, ids);
            persistGttTriggerId(row);
            // Their fills are booked against the copy lots (kiteExecutor.bookFiredGtt).
            await Mongo.getInstance()?.db?.collection(COPY_GTTS).insertMany(ids.map((gttId) => ({ gttId, userId, tsym, at: new Date() })))
                .catch((e) => Log.log(`[order] ALERT: could not record the copy GTT(s) ${ids.join(',')} of ${tsym}:`, e));
            row.hardStopPrice = stop; // the own lots, while their sell rests
            exitMonitor.registerTrade(row, exchange, 'kite', true);
            Log.log(`[order] ${tsym} (${userId}): GTT ${ids.join(', ')} holds the mirrored copy (${copyQty}); selling the own ${own} at ${price}`);
            for (const chunk of splitIntoFreezeQtyChunks(own, defaultFreezeQty(tsym, exchange))) {
                await throttleOrderPlacement('kite');
                const placed = await Kite.getInstance().placeLimitSellOption(tsym, chunk, price, exchange, () => kiteOwnerCap(userId, tsym));
                bookkeeping.keepGttsOn('kite', placed.orderId);
                trackPendingLimitOrder({ orderId: placed.orderId, userId, tradingSymbol: tsym, instrumentToken: String(row.token), quantity: placed.quantity, exchange, action: 'Sell', price });
                registerLockedOrder({ orderId: placed.orderId, broker: 'kite', userId, action: 'Sell', tsym, token: String(row.token), exchange, quantity: placed.quantity, price, placedAt: Date.now() });
                result.orderIds.push(placed.orderId);
                result.placedQuantity += placed.quantity;
                if (placed.quantity < chunk) throw new Error('the never-short guard clamped the sell');
            }
            restore = false;
        });
    } catch (e: any) {
        result.error = e?.message ?? String(e);
        Log.log(`[order] ALERT: lockProfits: selling the own lots of ${tsym} (${userId}) beside a mirrored copy failed after ${result.placedQuantity} of ${wanted}: ${result.error}`);
    } finally {
        bookkeeping.pendingSquareOffs.delete(key);
        // Lets the sweep cover the own lots again if the sell dies.
        if (result.orderIds.length > 0 || restore) {
            await saveExitRecord(userId, 'kite', row, { split: true }, result.orderIds.map((orderId) => ({ orderId, quantity: findPendingOrdersForSymbol(userId, tsym).find((o) => o.orderId === orderId)?.quantity ?? 0, price })))
                .catch((e) => Log.log(`[order] ALERT: could not record the resting sell of ${tsym} (${userId}):`, e));
        }
        kickPoll('kite');
    }
    if (restore) await restoreProtection(userId, row);
    return result;
}

/** Puts GTT(s) on whatever no GTT or resting sell covers; failing that, the in-app monitor holds the stop. */
async function restoreProtection(userId: string, row: Trade): Promise<void> {
    if (!bookkeeping.trades.includes(row) || !(row.quantity > 0)) return;
    try {
        if (await coverWithGtts(userId, row.tsym)) { row.hardStopPrice = undefined; return; }
    } catch (e) {
        Log.log(`[order] ALERT: ${row.tsym} (${userId}): the GTT could not be restored:`, e);
    }
    Log.log(`[order] ALERT: ${row.tsym} (${userId}) is not fully covered by a GTT - the in-app monitor holds its stop`);
    if (gttIdsOf(row).length === 0) { watchInApp(userId, row.tsym); return; }
    if (Number(row.stopLossPrice) > 0) { row.hardStopPrice = row.stopLossPrice; exitMonitor.registerTrade(row, exchangeForTsym(row.tsym), 'kite', true); }
}

/** Startup: a resting own-lots sell placed before the restart still leaves the copy's GTT alive when it fills. */
export async function loadKeptGttSells(): Promise<void> {
    const db = Mongo.getInstance()?.db;
    if (!db) return;
    for (const r of await db.collection(ORDER_OWNERS).find({ ownOnly: true, at: { $gte: new Date(Date.now() - 2 * 86_400_000) } }).toArray()) bookkeeping.keepGttsOn(String(r.broker), String(r.orderId));
}
