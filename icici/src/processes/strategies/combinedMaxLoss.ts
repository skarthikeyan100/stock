import Log from '../../util/Log';
import Mongo from '../../tools/mongo';
import configService from '../../prism/ConfigService';
import { isWithinTradingWindow } from '../../util/marketHours';
import { localDayKey } from '../../strategy/dayKey';
import { frontendUsers } from '../../util/frontendUsers';
import { NonFiniteAlert } from '../../strategy/finiteGuard';
import { disableAllAndLockProfits } from '../lockAllProfits';
import OrderClient from './OrderClient';
import { restingByContract } from './restingMarks';
import { combinedPnl, copySellTest, countedOpen, countedStats, leftUnlocked } from './combinedMaxProfit';

// settings.combinedMaxLoss (rupees, optional, absent = off): the mirror of settings.combinedMaxProfit. When the COMBINED day P&L of every strategy on every
// real broker (the same sum as combinedMaxProfit.ts combinedPnl) reaches -combinedMaxLoss, the lock-profits action runs once: every strategy is disabled in
// config.yml and every open long of a strategy is limit-sold at its locked price (disableAllAndLockProfits, the same code as POST /order/lock-profits and the
// combinedMaxProfit monitor). Same counting, same frontend-user rules, same resting-sell valuation and the same one-trip-per-day latch in Mongo
// (strategyLatches, ownerType 'CombinedMaxLoss'). A trip whose lock left anything open keeps `locked` false and is retried every cycle until nothing is left.
export const COMBINED_MAX_LOSS_OWNER = 'CombinedMaxLoss';
const INTERVAL_MS = 60_000; // one check a minute, as combinedMaxProfit
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const nonFiniteAlert = new NonFiniteAlert();
let running = false;

export function combinedMaxLoss(settings?: Record<string, any> | null): number {
    const v = (settings ?? (configService.getConfig().settings as any))?.combinedMaxLoss;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

const latchKey = () => ({ ownerType: COMBINED_MAX_LOSS_OWNER, userId: 'ALL', scope: 'all', day: localDayKey() });
// Today's trip of the loss limit.
export const trippedLossLatchFilter = () => ({ ...latchKey(), tripped: true });

async function readLatch(): Promise<{ locked: boolean } | null> {
    const col = Mongo.getInstance()?.db.collection('strategyLatches');
    if (!col) throw new Error('Mongo not connected');
    const doc: any = await col.findOne(trippedLossLatchFilter());
    return doc ? { locked: doc.locked === true } : null;
}

export async function checkCombinedMaxLoss(orderClient: OrderClient): Promise<void> {
    if (running || !isWithinTradingWindow()) return;
    const cap = combinedMaxLoss();
    if (!(cap > 0)) return;
    running = true;
    try {
        const latch = await readLatch();
        if (!latch) {
            const stats = await countedStats(orderClient);
            let total = await combinedPnl(stats);
            // About to trip: judged again with the quantity covered by a resting sell valued at no more than its price (as combinedMaxProfit).
            if (Number.isFinite(total) && total <= -cap) {
                const resting = await restingByContract(countedOpen(stats, frontendUsers(configService.getConfig().strategies)), await copySellTest());
                total = await combinedPnl(await countedStats(orderClient), resting);
            }
            if (!Number.isFinite(total)) { nonFiniteAlert.report('combinedLoss:total', `[CombinedMaxLoss] total is ${String(total)} - NOT tripping`); return; }
            if (!(total <= -cap)) return;
            const col = Mongo.getInstance()?.db.collection('strategyLatches');
            if (!col) throw new Error('Mongo not connected');
            await col.updateOne(latchKey(), { $set: { tripped: true, locked: false, pnl: total, cap: -cap, updatedAt: new Date() } }, { upsert: true }); // durable before anything is sold
            Log.log(`[CombinedMaxLoss] TRIPPED - combined total=${Math.round(total)} threshold=${-cap} - disabling every strategy and locking positions`);
        } else if (latch.locked) return;
        const res = await disableAllAndLockProfits(orderClient, { skipScalps: true });
        const col = Mongo.getInstance()?.db.collection('strategyLatches');
        const unlocked = leftUnlocked(res.lock);
        await col?.updateOne(trippedLossLatchFilter(), { $set: { locked: unlocked.length === 0, unlocked, updatedAt: new Date() } });
        if (unlocked.length) Log.log(`[CombinedMaxLoss] ALERT: lock-profits left ${unlocked.length} item(s) open, tried again next cycle (the strategies stay disabled): ${unlocked.join('; ')}`);
        else Log.log(`[CombinedMaxLoss] lock-profits done: disabled ${res.disabledStrategies.length} strategies, locked P&L ${Math.round(num(res.lock?.totalLockedPnl))}`);
    } catch (e) {
        Log.log('[CombinedMaxLoss] ALERT: cycle failed (retried next cycle):', e);
    } finally {
        running = false;
    }
}

export function startCombinedMaxLossMonitor(): void {
    const client = OrderClient.getInstance();
    setInterval(() => { void checkCombinedMaxLoss(client); }, INTERVAL_MS).unref?.();
}
