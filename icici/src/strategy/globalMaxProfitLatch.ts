import Mongo from '../tools/mongo';
import configService from '../prism/ConfigService';
import Log from '../util/Log';
import { localDayKey } from './dayKey';

// Durable day latch of the GLOBAL maxProfit (config.yml settings.maxProfit, one rupee value for every broker) for strategies that have no profit stop of
// their own. One doc per (strategy userId, broker, day) in strategyLatches with ownerType 'GlobalMaxProfit', so it survives a restart and is
// readable by the order process, which refuses every new buy of a latched strategy+broker (bookkeeping.canPlaceOrder). The writer is the
// monitor in processes/strategies/globalMaxProfit.ts; Strategy.reset() (admin reset) and the monitor's automatic release (resetTrip.ts) clear it.
// A cleared doc is kept: `baseline` is the day P&L the next trip is measured from (without it the monitor would trip again on the same profit),
// `rebase` asks the monitor to take it on its next cycle, `flatSince` is the automatic release's wait.
export const GLOBAL_MAX_PROFIT_OWNER = 'GlobalMaxProfit';

// The paper broker has no global max-profit latch at all: it is never latched, never written, never read (the monitor skips it).

// Strategy types no max-profit limit applies to (user's rule 2026-11-27), neither a block maxProfit nor settings.maxProfit: the monitor never
// judges them (no trip, no lock sell, no latch) and a latch row stored for one is not read (no entry block, no cancel of a resting buy).
// settings.combinedMaxProfit is a separate platform-wide limit and still counts them.
export const NO_MAX_PROFIT_TYPES: ReadonlySet<string> = new Set(['RecommendationStrategy']);

// Is `userId` the instance id of a configured block of such a type?
export function isMaxProfitExempt(userId: string): boolean {
    try {
        return configService.getInstances().some((c) => (c.userId || c.type) === userId && NO_MAX_PROFIT_TYPES.has(c.type));
    } catch (e) {
        Log.log(`[GlobalMaxProfit] could not read the configured strategies for ${userId} (treated as under the limit):`, e);
        return false;
    }
}

export async function latchGlobalMaxProfit(userId: string, broker: string, info: { pnl: number; cap: number }): Promise<boolean> {
    if (broker === 'paper') return true; // nothing to persist: a paper broker is never latched
    const key = { ownerType: GLOBAL_MAX_PROFIT_OWNER, userId, scope: broker, day: localDayKey() };
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const col = Mongo.getInstance()?.db.collection('strategyLatches');
            if (!col) throw new Error('Mongo not connected');
            await col.updateOne(key, { $set: { maxProfitTripped: true, pnl: info.pnl, cap: info.cap, flatSince: null, updatedAt: new Date() } }, { upsert: true });
            cache.set(`${userId}|${broker}`, { at: Date.now(), latched: true });
            return true;
        } catch (e) {
            if (attempt === 2) Log.log(`[GlobalMaxProfit] ALERT: could not persist the latch for ${userId} (${broker}):`, e);
        }
    }
    return false;
}

export async function clearGlobalMaxProfit(userId: string): Promise<void> {
    try {
        const col = Mongo.getInstance()?.db.collection('strategyLatches');
        if (col) await col.updateMany({ ownerType: GLOBAL_MAX_PROFIT_OWNER, userId, day: localDayKey() },
            { $set: { maxProfitTripped: false, rebase: true, flatSince: null, updatedAt: new Date() } });
    } catch (e) {
        Log.log(`[GlobalMaxProfit] latch clear for ${userId} failed (continuing):`, e);
    }
    for (const k of [...cache.keys()]) if (k.startsWith(`${userId}|`)) cache.delete(k);
}

const CACHE_MS = 3000;
const cache = new Map<string, { at: number; latched: boolean }>();

// Is `userId` latched today on `broker` (any broker when omitted)? A failed read answers false (not latched): the latch only protects
// profit, and a Mongo blip must not stop a strategy from trading; the monitor re-asserts the latch on its next cycle.
export async function isGlobalMaxProfitLatched(userId: string, broker?: string): Promise<boolean> {
    const k = `${userId}|${broker ?? '*'}`;
    if (broker === 'paper' || isMaxProfitExempt(userId)) return false;
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.latched;
    let latched = false;
    try {
        const col = Mongo.getInstance()?.db.collection('strategyLatches');
        if (col) {
            const q: any = { ownerType: GLOBAL_MAX_PROFIT_OWNER, userId, day: localDayKey(), maxProfitTripped: true };
            if (broker) q.scope = broker;
            latched = !!(await col.findOne(q));
        }
    } catch (e) {
        Log.log(`[GlobalMaxProfit] latch read for ${userId} failed (treated as not latched):`, e);
    }
    cache.set(k, { at: Date.now(), latched });
    return latched;
}

export interface GlobalProfitState { latched: boolean; baseline: number; flatSince?: number; rebase: boolean }

// Today's latch docs of `userId` by broker. null = unreadable (the monitor then judges nothing for it this cycle: without the baseline it could
// trip again on profit already released).
export async function globalMaxProfitStates(userId: string): Promise<Map<string, GlobalProfitState> | null> {
    if (isMaxProfitExempt(userId)) return new Map();
    try {
        const col = Mongo.getInstance()?.db.collection('strategyLatches');
        if (!col) return null;
        const docs = await col.find({ ownerType: GLOBAL_MAX_PROFIT_OWNER, userId, day: localDayKey() }).toArray();
        return new Map(docs.filter((d: any) => String(d.scope) !== 'paper').map((d: any) => [String(d.scope), {
            latched: d.maxProfitTripped === true,
            baseline: Number.isFinite(Number(d.baseline)) ? Number(d.baseline) : 0,
            flatSince: typeof d.flatSince === 'number' ? d.flatSince : undefined,
            rebase: d.rebase === true,
        }]));
    } catch (e) {
        Log.log(`[GlobalMaxProfit] latch state read for ${userId} failed:`, e);
        return null;
    }
}

// Updates one existing latch doc (baseline, wait, release). False = not written.
export async function saveGlobalMaxProfitState(userId: string, broker: string, set: { maxProfitTripped?: boolean; baseline?: number; flatSince?: number | null; rebase?: boolean }): Promise<boolean> {
    try {
        const col = Mongo.getInstance()?.db.collection('strategyLatches');
        if (!col) return false;
        await col.updateOne({ ownerType: GLOBAL_MAX_PROFIT_OWNER, userId, scope: broker, day: localDayKey() }, { $set: { ...set, updatedAt: new Date() } });
        cache.delete(`${userId}|${broker}`);
        cache.delete(`${userId}|*`);
        return true;
    } catch (e) {
        Log.log(`[GlobalMaxProfit] ALERT: could not update the latch of ${userId} (${broker}):`, e);
        return false;
    }
}
