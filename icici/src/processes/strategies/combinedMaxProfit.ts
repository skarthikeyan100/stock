import Log from '../../util/Log';
import Mongo from '../../tools/mongo';
import configService from '../../prism/ConfigService';
import { isWithinTradingWindow } from '../../util/marketHours';
import { isOpenedToday } from '../../util/openedToday';
import { localDayKey } from '../../strategy/dayKey';
import { frontendUsers, isLockOwner } from '../../util/frontendUsers';
import { NonFiniteAlert } from '../../strategy/finiteGuard';
import { disableAllAndLockProfits } from '../lockAllProfits';
import type { LockProfitsResult } from '../order/lockProfits';
import OrderClient from './OrderClient';
import { markPrice } from './markPrice';
import { restingByContract, cappedMarks } from './restingMarks';
import type { RestingSell } from '../../strategy/restingCover';
import { loadCopyBook, ownStats } from '../../util/copyTrades';
import { isScalpUser } from '../../util/scalpUser';

// settings.combinedMaxProfit (rupees, optional, absent = off): when the COMBINED day P&L of every strategy on every real broker (realized + open positions at
// the last tick price, markPrice.ts, trades opened today; the paper broker is not counted) reaches it, the lock-profits action runs once - every strategy is disabled in
// config.yml and every open long of a strategy is limit-sold at its locked price (disableAllAndLockProfits, the same code as POST /order/lock-profits).
// The admin listed on the FrontendStrategy block counts as a strategy: the realized and open P&L of the admin's OWN trades is counted (never
// the mirrored copies of other users' trades booked under the admin's email, util/copyTrades.ts) and the lock sells those. Every other real user's
// trades (util/realUser.ts) are no part of it: not counted, not sold, their resting orders not cancelled.
// One trip per day, durable in Mongo (strategyLatches, ownerType 'CombinedMaxProfit'): re-enabling strategies afterwards does not trip it again
// the same day. A trip whose lock failed, or left anything open (leftUnlocked; stored on the latch as `unlocked`), keeps `locked` false and is retried
// every cycle - which disables the strategies again - until nothing is left or the setting is removed.
export const COMBINED_MAX_PROFIT_OWNER = 'CombinedMaxProfit';
// The ownerType written before the rename of 2026-11-27: a day's trip stored under it still counts (read and marked locked, never newly written),
// so a restart onto the new name cannot re-arm the limit.
export const LEGACY_COMBINED_MAX_PROFIT_OWNER = 'OverAllMaxProfit';
const INTERVAL_MS = 60_000; // one check a minute (user's rule 2026-11-25)
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const nonFiniteAlert = new NonFiniteAlert();
let running = false;

export function combinedMaxProfit(settings?: Record<string, any> | null): number {
    const v = (settings ?? (configService.getConfig().settings as any))?.combinedMaxProfit;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

const counted = (listed: Set<string>) => (t: any) => isLockOwner(t.user, listed) && !isScalpUser(t.user) && String(t.broker || 'kite') !== 'paper' && isOpenedToday(t.entryTime);
export const countedOpen = (stats: { trades: any[] }, listed: Set<string>) => stats.trades.filter((t) => counted(listed)(t)
    && num(t.quantity) > 0 && Number.isFinite(Number(t.price)) && Number(t.price) > 0);

// `resting` (the contracts' resting sells) values the quantity they cover at no more than their price (restingMarks.ts).
export async function combinedPnl(stats: { trades: any[]; closedTrades: any[] }, resting?: Map<string, RestingSell[]>, listed: Set<string> = frontendUsers(configService.getConfig().strategies)): Promise<number> {
    const open = countedOpen(stats, listed);
    const realized = stats.closedTrades.filter(counted(listed)).reduce((s, t) => s + num(t.realizedPnL), 0) + open.reduce((s, t) => s + num(t.realizedPnL), 0);
    // Tick price first; a throttled live quote only for a row no strategy here has a tick for (markPrice.ts).
    const marks = new Map<any, number>();
    for (const t of open) marks.set(t, await markPrice(t));
    const values = resting ? cappedMarks(open, marks, resting) : marks;
    return realized + open.reduce((s, t) => s + (values.get(t)! - num(t.price)) * num(t.quantity), 0);
}

/** The order process's stats without the admin's mirrored copy trades (util/copyTrades.ts). Throws when they cannot be told apart. */
export const countedStats = async (orderClient: OrderClient) => ownStats(await orderClient.stats(), await loadCopyBook(Mongo.getInstance()?.db));

/** Which resting sells are mirrored copies: they are left out of the resting-sell valuation. */
export const copySellTest = async () => (await loadCopyBook(Mongo.getInstance()?.db)).isCopyOrder;

const latchKey = () => ({ ownerType: COMBINED_MAX_PROFIT_OWNER, userId: 'ALL', scope: 'all', day: localDayKey() });
// Today's trip under either name.
export const trippedLatchFilter = () => ({ ...latchKey(), ownerType: { $in: [COMBINED_MAX_PROFIT_OWNER, LEGACY_COMBINED_MAX_PROFIT_OWNER] }, tripped: true });

async function readLatch(): Promise<{ locked: boolean } | null> {
    const col = Mongo.getInstance()?.db.collection('strategyLatches');
    if (!col) throw new Error('Mongo not connected');
    const doc: any = await col.findOne(trippedLatchFilter());
    return doc ? { locked: doc.locked === true } : null;
}

// What a lock left open: a position neither sold nor resting at its locked price, and a resting buy that filled first or could not be cancelled.
// Not waited for: a position whose exit is held at the broker (it cannot be locked) and paper positions.
export function leftUnlocked(lock: LockProfitsResult | undefined): string[] {
    if (!lock || !Array.isArray(lock.positions)) return ['the order process returned no lock result'];
    return [
        ...lock.positions.filter((p) => (p.status === 'failed' || p.status === 'partial') && !p.exitAtBroker && p.broker !== 'paper')
            .map((p) => `${p.tsym} (${p.user}, ${p.broker}) ${p.status}`),
        ...(lock.cancelledBuys ?? []).filter((b) => (b.error || Number(b.filledQty) > 0) && b.broker !== 'paper')
            .map((b) => `resting buy ${b.orderId} ${b.tsym} (${b.user}, ${b.broker}) ${b.error ? 'not cancelled' : 'had filled'}`),
    ];
}

export async function checkCombinedMaxProfit(orderClient: OrderClient): Promise<void> {
    if (running || !isWithinTradingWindow()) return;
    const cap = combinedMaxProfit();
    if (!(cap > 0)) return;
    running = true;
    try {
        const latch = await readLatch();
        if (!latch) {
            const stats = await countedStats(orderClient);
            let total = await combinedPnl(stats);
            // About to trip: judged again with the quantity covered by a resting sell valued at no more than its price (the sells are read first, then a fresh snapshot).
            if (Number.isFinite(total) && total >= cap) {
                const resting = await restingByContract(countedOpen(stats, frontendUsers(configService.getConfig().strategies)), await copySellTest());
                total = await combinedPnl(await countedStats(orderClient), resting);
            }
            if (!Number.isFinite(total)) { nonFiniteAlert.report('combined:total', `[CombinedMaxProfit] total is ${String(total)} - NOT tripping`); return; }
            if (!(total >= cap)) return;
            const col = Mongo.getInstance()?.db.collection('strategyLatches');
            if (!col) throw new Error('Mongo not connected');
            await col.updateOne(latchKey(), { $set: { tripped: true, locked: false, pnl: total, cap, updatedAt: new Date() } }, { upsert: true }); // durable before anything is sold
            Log.log(`[CombinedMaxProfit] TRIPPED - combined total=${Math.round(total)} threshold=${cap} - disabling every strategy and locking profits`);
        } else if (latch.locked) return;
        const res = await disableAllAndLockProfits(orderClient, { skipScalps: true });
        const col = Mongo.getInstance()?.db.collection('strategyLatches');
        const unlocked = leftUnlocked(res.lock);
        await col?.updateOne(trippedLatchFilter(), { $set: { locked: unlocked.length === 0, unlocked, updatedAt: new Date() } });
        if (unlocked.length) Log.log(`[CombinedMaxProfit] ALERT: lock-profits left ${unlocked.length} item(s) open, tried again next cycle (the strategies stay disabled): ${unlocked.join('; ')}`);
        else Log.log(`[CombinedMaxProfit] lock-profits done: disabled ${res.disabledStrategies.length} strategies, locked P&L ${Math.round(num(res.lock?.totalLockedPnl))}`);
    } catch (e) {
        Log.log('[CombinedMaxProfit] ALERT: cycle failed (retried next cycle):', e);
    } finally {
        running = false;
    }
}

export function startCombinedMaxProfitMonitor(): void {
    const client = OrderClient.getInstance();
    setInterval(() => { void checkCombinedMaxProfit(client); }, INTERVAL_MS).unref?.();
}
