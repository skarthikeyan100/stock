import Log from '../../util/Log';
import Kite from '../../kite/Kite';
import Mongo from '../../tools/mongo';
import { roundToTick } from '../../util/tick';
import bookkeeping from './bookkeeping';
import * as exitMonitor from './exitMonitor';
import { exchangeForTsym } from '../../util/underlyings';
import { persistGttTriggerId, persistExitLevels, isGttGoneError, gttIdsOf, settleGtts } from './kiteExecutor';
import { usesCalculatedStop } from '../../util/calculatedStop';
import { withGttSellLock, kiteSellBusy, modifyPositionGtts, uncoveredByGtts, placeSplitGtts, addGttIds } from './gttRelease';
import { defaultFreezeQty } from './chunkedOrder';
import type { BrokerName } from '../../util/brokerName';

// Attaches an absolute target / stop-loss to a position that is ALREADY open (a filled limit buy), unlike finalizeEntry which runs
// at entry. Used by RecommendationStrategy. Mirrors kiteExecutor.setTargetStopLoss: finds the open row in bookkeeping, sets its
// prices, and arms the broker-side exit where the broker has one.
//   kite  - two-leg GTT (OCO), exitMonitor watch-only for live P&L; if the GTT call fails, in-app exitMonitor takes over.
//   ant   - no post-fill bracket/cover exists (a BO/cover must be the entry order), so the in-app exitMonitor owns the exit.
//   other - refused; the caller falls back to its own tick-driven stop.
// Returns how the position is protected.
export type ProtectionMode = 'gtt' | 'exitMonitor';

export async function attachProtection(
    userId: string,
    broker: BrokerName,
    tradingSymbol: string,
    targetPrice: number,
    stopLossPrice: number,
): Promise<{ mode: ProtectionMode; gttTriggerId?: number }> {
    if (broker !== 'kite' && broker !== 'ant') {
        throw new Error(`attachProtection: no post-fill target/stop-loss primitive for ${broker}`);
    }
    const trade = bookkeeping.trades.find((t) => t.tsym === tradingSymbol && t.user === userId && (t.broker ?? 'kite') === broker);
    if (!trade) throw new Error(`attachProtection: no open ${broker} trade for ${tradingSymbol} (${userId})`);
    if (!trade.token) throw new Error(`attachProtection: ${tradingSymbol} has no token - exit could not be monitored`);

    const target = roundToTick(targetPrice);
    const stop = roundToTick(stopLossPrice);
    const entry = trade.price;
    if (!(stop > 0) || !(stop < entry) || !(entry < target)) {
        throw new Error(`attachProtection: need 0 < stopLoss < entry < target (stopLoss=${stop}, entry=${entry}, target=${target})`);
    }
    const exchange = exchangeForTsym(tradingSymbol);
    trade.targetPrice = target;
    trade.stopLossPrice = stop;
    trade.targetPoints = roundToTick(target - entry);
    // Kept on the Buy document: after a restart the restored position must carry these levels so the in-app monitor holds the stop again (a limit
    // buy's fill document has none of its own), and a stop sell already resting is recognised.
    persistExitLevels(trade);

    if (broker === 'kite' && bookkeeping.getUserUseGTT(userId)) {
        // Under the lock every platform sell takes: none can be placed between the check and the new GTT.
        const gttTriggerId = await withGttSellLock(userId, trade.tsym, async () => {
            // A sell resting or in flight for the position owns its quantity: a GTT beside it could sell it twice.
            if (kiteSellBusy(userId, trade.tsym) || !bookkeeping.trades.includes(trade)) return undefined;
            try {
                // Already GTT-protected (an earlier lot, a repeated call): a further GTT over the whole quantity would make them add up to more
                // than is held, so the existing ones take the new levels. A position above the freeze quantity is covered by several GTTs: the
                // part no GTT covers yet (a later lot) gets its own.
                const covered = gttIdsOf(trade).length > 0;
                if (covered) await modifyPositionGtts(userId, trade, target, stop);
                const uncovered = !covered ? trade.quantity : trade.quantity > defaultFreezeQty(trade.tsym, exchange) ? await uncoveredByGtts(trade) : 0;
                if (uncovered > 0) {
                    addGttIds(trade, await placeSplitGtts({ tsym: trade.tsym, exchange, quantity: uncovered, entry, targetPoints: target - entry, stopPoints: entry - stop, last: entry, stopAtTrigger: usesCalculatedStop(userId) }));
                    persistGttTriggerId(trade); // the Buy document was inserted before this GTT existed; a restart must learn its id
                    if (covered) trade.hardStopPrice = undefined; // the whole position is at the broker again
                }
                exitMonitor.registerTrade(trade, exchange, 'kite', true);
                return trade.gttTriggerId;
            } catch (e: any) {
                if (e?.liveGttIds?.length) { addGttIds(trade, e.liveGttIds); persistGttTriggerId(trade); }
                // Earlier GTTs left at their old levels keep the monitor watch-only: the new stop is held as its hard stop.
                if (gttIdsOf(trade).length > 0) trade.hardStopPrice = Math.max(trade.hardStopPrice ?? 0, stop);
                Log.log(`[order] attachProtection: GTT placement failed for ${tradingSymbol} (${userId}) - falling back to in-app target/SL monitoring:`, e);
                return undefined;
            }
        });
        if (gttTriggerId !== undefined) {
            bookkeeping.notifyTargetStopLossChanged();
            return { mode: 'gtt', gttTriggerId };
        }
    }
    exitMonitor.registerTrade(trade, exchange, broker);
    bookkeeping.notifyTargetStopLossChanged();
    return { mode: 'exitMonitor' };
}

// The kiteconnect SDK rejects with a plain object {status, message, error_type} (the HTTP status is not kept): the broker's own message for a
// missing trigger, or statusText 'Not Found' with error_type NetworkException when the 404 has no JSON body. Network failures ('No response
// from server...'), 429, auth and 5xx messages never match, so they still count as a failed delete. The exact broker wording for an already
// triggered/removed GTT is not verified against a live response: the match is deliberately limited to "not found"-style messages.
export const isGttGone = (e: any): boolean => isGttGoneError(e);

// Removes whatever attachProtection armed on a position (the Kite GTT, the in-app exitMonitor watch) so the caller can close it
// by hand without a trigger firing later against a flat account. Idempotent; a GTT delete failure throws (the trigger may be live).
export async function cancelProtection(
    userId: string,
    broker: BrokerName,
    tradingSymbol: string,
): Promise<{ gttDeleted: boolean }> {
    const trade = bookkeeping.trades.find((t) => t.tsym === tradingSymbol && t.user === userId && (t.broker ?? 'kite') === broker);
    if (!trade) return { gttDeleted: false };
    // A calculated-stop GTT that has fired may have left its sell resting: it goes on the pending tracker first, so the caller's cancel reaches it.
    if (broker === 'kite' && usesCalculatedStop(userId) && gttIdsOf(trade).length > 0) {
        try { await settleGtts(tradingSymbol); } catch (e) { Log.log(`[order] cancelProtection: could not check the GTT of ${tradingSymbol} (${userId}) for a fired order:`, e); }
    }
    let gttDeleted = false;
    // The row's primary GTT plus the GTTs of later buys merged into it (extraGttTriggerIds): every one is live at Kite and must go with the exit watch.
    const ids = [trade.gttTriggerId, ...(trade.extraGttTriggerIds ?? [])].filter((id): id is number => id != null);
    const deleted: number[] = [];
    let deleteError: unknown;
    for (const id of ids) {
        try {
            await Kite.getInstance().deleteGTT(id);
            deleted.push(id);
            gttDeleted = true;
        } catch (e) {
            // Already triggered/removed at Kite: nothing left to cancel, so forget the id like a successful delete (keeping it made every
            // later cancelProtection throw and dropExit unable to replace the exit).
            if (isGttGone(e)) { deleted.push(id); Log.log(`[order] cancelProtection: GTT ${id} of ${tradingSymbol} (${userId}) is already gone at Kite - forgetting it`); }
            else deleteError = deleteError ?? e;
        }
    }
    if (deleted.length > 0) {
        // Forget only the ids actually deleted: a GTT whose delete failed is still live and keeps its persisted id.
        if (trade.gttTriggerId != null && deleted.includes(trade.gttTriggerId)) trade.gttTriggerId = undefined as any;
        const remaining = (trade.extraGttTriggerIds ?? []).filter((x) => !deleted.includes(x));
        trade.extraGttTriggerIds = remaining.length > 0 ? remaining : undefined;
        // The Buy document keeps the id written by persistGttTriggerId: forget it there too, or a restart restores the deleted GTT, the GTT
        // poll finds it missing and falls back to an in-app watch that re-arms the exits the caller just cancelled.
        try {
            await Mongo.getInstance()?.db.collection('Trade').updateMany({ tsym: trade.tsym, user: trade.user, action: 'Buy', gttTriggerId: { $in: deleted } }, { $unset: { gttTriggerId: '' } });
            await Mongo.getInstance()?.db.collection('Trade').updateMany({ tsym: trade.tsym, user: trade.user, action: 'Buy', extraGttTriggerIds: { $in: deleted } }, { $pull: { extraGttTriggerIds: { $in: deleted } } } as any);
        } catch (e) { Log.log(`[order] cancelProtection: could not clear the stored GTT id of ${tradingSymbol} (${userId}):`, e); }
    }
    // Drop the in-app watch and refresh the target/SL view BEFORE surfacing a delete failure: the caller is told to stop, and a monitor left
    // registered with the old exits would race its own exit. A GTT whose delete failed is still live at Kite and keeps its persisted id.
    if (trade.token && (broker === 'kite' || broker === 'ant')) exitMonitor.unregisterTrade(userId, trade.token, broker);
    // The levels go with the protection, or a restart would arm the cancelled target / stop again. A calculated stop is the position's exit until it
    // is sold (order/stopSell.ts reads it back after a restart), so it is kept.
    if (!deleteError && !usesCalculatedStop(userId)) {
        trade.targetPrice = undefined as any;
        trade.stopLossPrice = undefined as any;
        try {
            await Mongo.getInstance()?.db.collection('Trade').updateMany({ tsym: trade.tsym, user: trade.user, action: 'Buy', ...(broker === 'kite' ? { $or: [{ broker: 'kite' }, { broker: { $exists: false } }] } : { broker }) }, { $unset: { targetPrice: '', stopLossPrice: '' } });
        } catch (e) { Log.log(`[order] cancelProtection: could not clear the stored target / stop of ${tradingSymbol} (${userId}):`, e); }
    }
    bookkeeping.notifyTargetStopLossChanged();
    if (deleteError) throw deleteError; // a GTT may still be live: the caller must know (its id was kept)
    return { gttDeleted };
}
