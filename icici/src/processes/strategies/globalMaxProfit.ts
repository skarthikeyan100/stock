import { isPermanentRejection } from '../../util/brokerRetry';
import Log from '../../util/Log';
import configService from '../../prism/ConfigService';
import { configuredBrokersOf } from '../../util/brokerName';
import { isWithinTradingWindow } from '../../util/marketHours';
import { isOpenedToday } from '../../util/openedToday';
import { effectiveMaxProfit } from '../../strategy/effectiveMaxProfit';
import { clearPrice, LockLeg, tripSellPrice, keepTripSell, TripGuard, isNonTransientRejection, MAX_NON_TRANSIENT } from '../../strategy/maxProfitLock';
import { latchGlobalMaxProfit, globalMaxProfitStates, saveGlobalMaxProfitState, GlobalProfitState, NO_MAX_PROFIT_TYPES } from '../../strategy/globalMaxProfitLatch';
import { resetTripEnabled, stepResetTrip, hasRestingOrders, RELEASE_MESSAGE, profitLockoutText } from '../../strategy/resetTrip';
import { isPastEodClose } from '../../util/eodClose';
import { NonFiniteAlert } from '../../strategy/finiteGuard';
import OrderClient from './OrderClient';
import { markPrice } from './markPrice';
import { restingByContract, cappedMarks } from './restingMarks';
import type { RestingSell } from '../../strategy/restingCover';
import type { Strategy } from '../../strategy/strategy';

// The GLOBAL maxProfit (config.yml settings.maxProfit: one number of rupees, the same for every broker) for every strategy that has no profit stop of its own, per strategy
// instance per broker. Strategies that DO have one (below) read the same setting themselves (effectiveMaxProfit), so they are skipped here, as are the types under no
// max-profit limit at all (NO_MAX_PROFIT_TYPES: RecommendationStrategy).
// Same behaviour as SimpleContinuousStrategy: judged on day P&L (realized + open positions marked at the live price, trades opened today), a
// trip LOCKS the cap - every open position of that strategy on that broker gets one limit sell at the price that makes the total equal the cap
// (never the live bid) - and no new buy of that strategy on that broker is placed for the rest of the day (the latch is durable in Mongo, see
// globalMaxProfitLatch.ts, and enforced by the order process in bookkeeping.canPlaceOrder). A disabled strategy is never touched.
// With settings.resetTripEnabled the latch is released once the scope has been flat for 10 minutes (resetTrip.ts); the next trip is measured from
// the day P&L at that moment (`baseline`).
const OWN_MAX_PROFIT = new Set([
    'ContinuousStrategy', 'SupportResistanceStrategy', 'BulkPcrStrategy', 'BulkPcrAutoStartStrategy', 'SimpleContinuousStrategy', 'ScaledHedgedStrategy', 'ExperimentalScaledStrategy',
]);
// Strategy types whose block `maxProfit` is an AMOUNT IN RUPEES (per broker, same unit as the global cap): it replaces settings.maxProfit for that
// block. For every other type a numeric block maxProfit is a percent of maxInvestment (configValidation), never read here as rupees.
const RUPEE_BLOCK_MAX_PROFIT = new Set(['ExpiryStrategy']);
// Cap of one instance in rupees: the block's own positive number when the type takes a rupee block value, else settings.maxProfit (through
// effectiveMaxProfit). A '%' string, 0, a negative or a non-number block value is not a rupee cap: the global value applies, as before.
export function capForBlock(cfg: { type?: string; maxProfit?: unknown } | undefined | null): number {
    const own = cfg && RUPEE_BLOCK_MAX_PROFIT.has(String(cfg.type)) && typeof cfg.maxProfit === 'number' && Number.isFinite(cfg.maxProfit) && cfg.maxProfit > 0 ? cfg.maxProfit : undefined;
    return effectiveMaxProfit(own);
}
const INTERVAL_MS = 5000;
const REPRICE_AFTER_MS = 20_000;

const placed = new Map<string, { qty: number; price: number; at: number }>(); // key user|broker|tsym: the trip sell this monitor rests
const lockFloor = new Map<string, number>(); // same key: the highest trip price rested since the trip; a later trip sell is never placed below it
const tripGuard = new TripGuard(); // backoff of refused trip sells (in memory throttle only)
let running = false;

const nonFiniteAlert = new NonFiniteAlert();
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

// An open row is valued by markPrice (tick price first, a throttled live quote only when no tick exists, then the stored price / cost): see markPrice.ts.
const markOf = markPrice;

// The day P&L of one strategy instance on one broker from a stats snapshot. `resting` (the contracts' resting sells) lowers what an open position
// counts at to no more than the price of the sells covering it; `values` is what each row counts at, `marks` its live price.
async function valuationOf(userId: string, broker: string, stats: { trades: any[]; closedTrades: any[] }, resting?: Map<string, RestingSell[]>) {
    const mine = (t: any) => t.user === userId && String(t.broker || 'kite') === broker && isOpenedToday(t.entryTime);
    // A trade whose price or quantity is not a positive finite number cannot be valued (num() would turn it into 0 and book a fake profit of
    // mark x qty): it is left out of the total and of the lock, and alerted once per 10 min. A non-finite realizedPnL counts 0 (under-counts: safe).
    const badTrades = stats.trades.filter((t) => mine(t) && num(t.quantity) > 0 && !(Number.isFinite(Number(t.price)) && Number(t.price) > 0));
    if (badTrades.length) nonFiniteAlert.report(`${userId}|${broker}:trades`, `[GlobalMaxProfit] ${userId} ${broker}: open trade(s) with an unusable price skipped from the max-profit total: ${badTrades.map((t) => `${t.tsym} price=${String(t.price)}`).join('; ')}`);
    const open = stats.trades.filter((t) => mine(t) && num(t.quantity) > 0 && Number.isFinite(Number(t.price)) && Number(t.price) > 0);
    const badRealized = [...stats.closedTrades.filter(mine), ...open].filter((t) => t.realizedPnL != null && !Number.isFinite(Number(t.realizedPnL)));
    if (badRealized.length) nonFiniteAlert.report(`${userId}|${broker}:realized`, `[GlobalMaxProfit] ${userId} ${broker}: trade(s) with a non-numeric realizedPnL counted as 0: ${badRealized.map((t) => `${t.tsym} realizedPnL=${String(t.realizedPnL)}`).join('; ')}`);
    let realized = stats.closedTrades.filter(mine).reduce((s, t) => s + num(t.realizedPnL), 0);
    realized += open.reduce((s, t) => s + num(t.realizedPnL), 0); // partial exits of a still-open trade
    const marks = new Map<any, number>();
    for (const t of open) marks.set(t, await markOf(t));
    const values = resting ? cappedMarks(open, marks, resting) : marks;
    const unrealized = open.reduce((s, t) => s + (values.get(t)! - num(t.price)) * num(t.quantity), 0);
    return { open, realized, marks, values, total: realized + unrealized };
}

const todaysRows = (userId: string, broker: string, stats: { trades: any[]; closedTrades: any[] }) => {
    const mine = (t: any) => t.user === userId && String(t.broker || 'kite') === broker && isOpenedToday(t.entryTime);
    return { open: stats.trades.filter((t) => mine(t) && num(t.quantity) > 0), all: [...stats.trades, ...stats.closedTrades].filter(mine) };
};

// Forgets the trip sells of a released scope, so the next trip starts clean.
function forgetTripSells(userId: string, broker: string, tsyms: string[]): void {
    for (const key of new Set([...placed.keys(), ...tsyms.map((t) => `${userId}|${broker}|${t}`)])) {
        if (!key.startsWith(`${userId}|${broker}|`)) continue;
        placed.delete(key);
        lockFloor.delete(key);
        tripGuard.forget(key);
    }
}

// An admin reset cleared the latch: the next trip is measured from the day P&L now.
export async function rebaseAfterReset(userId: string, broker: string, stats: { trades: any[]; closedTrades: any[] }): Promise<void> {
    const { total } = await valuationOf(userId, broker, stats);
    if (!Number.isFinite(total)) return;
    if (!(await saveGlobalMaxProfitState(userId, broker, { baseline: total, rebase: false }))) return;
    forgetTripSells(userId, broker, todaysRows(userId, broker, stats).all.map((t) => String(t.tsym)));
    Log.log(`[GlobalMaxProfit] ${userId} ${broker}: reset - counting restarts at zero (day P&L so far ${Math.round(total)})`);
}

// settings.resetTripEnabled: releases a latched scope that has been flat (no open position opened today, no resting order on its contracts) for
// 10 minutes. True on the call that released it; false = still latched.
export async function releaseWhenFlat(userId: string, broker: string, state: GlobalProfitState, stats: { trades: any[]; closedTrades: any[] },
    freshStats: () => Promise<{ trades: any[]; closedTrades: any[] }>): Promise<boolean> {
    if (!resetTripEnabled()) {
        if (state.flatSince !== undefined) await saveGlobalMaxProfitState(userId, broker, { flatSince: null });
        return false;
    }
    if (isPastEodClose()) return false;
    const before = todaysRows(userId, broker, stats);
    const tsyms = before.all.map((t) => String(t.tsym));
    let flat = before.open.length === 0 && !(await hasRestingOrders(userId, broker, tsyms));
    let latest = stats;
    if (flat) { latest = await freshStats(); flat = todaysRows(userId, broker, latest).open.length === 0; } // read after the orders: a fill in between shows here
    const step = stepResetTrip(flat, state.flatSince);
    if (!step.due) {
        if (step.flatSince !== state.flatSince) await saveGlobalMaxProfitState(userId, broker, { flatSince: step.flatSince ?? null });
        return false;
    }
    const { total } = await valuationOf(userId, broker, latest);
    if (!Number.isFinite(total)) return false;
    if (!(await saveGlobalMaxProfitState(userId, broker, { maxProfitTripped: false, baseline: total, flatSince: null, rebase: false }))) return false;
    forgetTripSells(userId, broker, tsyms);
    Log.log(`[GlobalMaxProfit] ${userId} ${broker}: ${RELEASE_MESSAGE} (day P&L so far ${Math.round(total)})`);
    return true;
}

// `freshStats` re-reads the snapshot after the resting sells (see restingByContract); by default the given one is used.
// `baseline` is the day P&L at the last release / reset: the cap is judged on what was made since.
export async function checkOne(userId: string, broker: string, cap: number, stats: { trades: any[]; closedTrades: any[] }, latchedBrokers: Set<string>,
    freshStats: () => Promise<{ trades: any[]; closedTrades: any[] }> = async () => stats, baseline = 0): Promise<void> {
    let view = await valuationOf(userId, broker, stats);

    if (!latchedBrokers.has(broker)) {
        if (!Number.isFinite(view.total)) { nonFiniteAlert.report(`${userId}|${broker}:total`, `[GlobalMaxProfit] ${userId} ${broker}: total is ${String(view.total)} - NOT tripping`); return; }
        if (!(view.total - baseline >= cap)) return; // the resting sells can only lower the total
        // About to trip: judged again with the quantity covered by a resting sell valued at no more than its price (a price above it is a fill not booked yet).
        const resting = await restingByContract(view.open);
        view = await valuationOf(userId, broker, await freshStats(), resting);
        if (!(Number.isFinite(view.total) && view.total - baseline >= cap)) return;
        if (!(await latchGlobalMaxProfit(userId, broker, { pnl: view.total - baseline, cap }))) return; // not durable: retry next cycle rather than act on a latch that would vanish
        latchedBrokers.add(broker);
        Log.log(`[GlobalMaxProfit] MAX PROFIT TRIPPED - ${userId} on ${broker}: total=${Math.round(view.total - baseline)} threshold=${cap} (realized=${Math.round(view.realized - baseline)}) - locking the cap on ${view.open.length} open position(s), no new orders ${profitLockoutText()}`);
    }
    const { open, marks, values } = view;
    const realized = view.realized - baseline;

    // Latched: every open position of this strategy on this broker rests ONE limit sell at the price that clears the cap.
    const legs = new Map<any, LockLeg>();
    for (const t of open) legs.set(t, { qty: num(t.quantity), soldQty: 0, entry: num(t.price), pnlRef: num(t.price), lastLtp: values.get(t), sellQty: 0, sellPrice: 0 }); // the others count as in the total; the floor below uses the live price
    // `realized` already includes the partial exits of open trades, so the legs carry only their remaining quantity (soldQty 0).
    for (const t of open) {
        const key = `${userId}|${broker}|${t.tsym}`;
        const leg = legs.get(t)!;
        const key2 = key;
        if (!tripGuard.due(key2)) continue; // a refused placement is retried with a growing delay, not every cycle
        const clear = clearPrice(leg, [...legs.values()], realized, cap);
        // Never below the marketable floor (last price less 5%, tightening after a refusal): a clearPrice far under the market is refused by the exchange band.
        let price = Math.max(tripSellPrice(clear, marks.get(t), tripGuard.attempts(key2)), lockFloor.get(key) ?? 0);
        let prev: { qty: number; price: number } | undefined; // the trip sell this pass cancels: put back if its replacement is refused
        try {
            const rec = placed.get(key);
            const instrumentId = String(t.token);
            if (rec) {
                if (tripGuard.exhausted(key2)) continue; // refused by the broker MAX_NON_TRANSIENT times: the resting sell stays, no more cancel/replace
                // The monitor's own trip sell only ever moves up (it is re-placed only when it locks less than the cap). price 0 = adopted, price unknown.
                if (Date.now() - rec.at < REPRICE_AFTER_MS) continue;
                const resting = await OrderClient.getInstance().getPendingSells(userId, broker, t.tsym);
                if (resting.some((p) => p.stop)) continue; // a calculated-stop sell rests now: it is not moved
                if (keepTripSell(rec.price, clear, marks.get(t), lockFloor.get(key))) {
                    if (resting.length === 0) placed.delete(key); // nothing rests any more: placed again next cycle, still not below the floor
                    continue;
                }
                const res = await OrderClient.getInstance().cancelRestingLimitSells(userId, { tradingSymbol: t.tsym, broker: broker as any });
                if (res.cancelFailed) { Log.log(`[GlobalMaxProfit] ${userId} ${broker}: could not cancel the resting sell of ${t.tsym}, retrying`); continue; }
                if (rec.price > 0) prev = { qty: rec.qty, price: rec.price };
                placed.delete(key);
                if (res.filledQty > 0) continue; // part or all sold while cancelling: the next cycle sizes what is really left from fresh stats
            } else {
                // A sell from before a restart of this monitor may still rest (its price is unknown): it is ADOPTED with price 0, which counts as stale, so after
                // REPRICE_AFTER_MS the next cycle cancels every resting sell of the contract (a strategy's own target/stop sell included) and re-places the lock price.
                const pending = await OrderClient.getInstance().getPendingSells(userId, broker, t.tsym);
                // A calculated-stop sell is the position's exit already and is never moved. A locked sell (from before a restart, or lock profits') is
                // adopted at its own price, so it too only ever moves up.
                if (pending.some((p) => p.stop)) continue;
                const locks = pending.filter((p) => p.locked && num(p.price) > 0);
                const covered = pending.reduce((s, p) => s + num(p.quantity), 0) >= num(t.quantity);
                if (locks.length > 0) {
                    const low = Math.min(...locks.map((p) => num(p.price)));
                    lockFloor.set(key, Math.max(low, lockFloor.get(key) ?? 0));
                    price = Math.max(price, low);
                    if (covered) { placed.set(key, { qty: num(t.quantity), price: low, at: Date.now() }); continue; }
                }
                if (covered) { placed.set(key, { qty: num(t.quantity), price: 0, at: Date.now() }); continue; }
            }
            const safe = tripGuard.safeQty(key2);
            const qty = safe !== undefined && safe > 0 && safe < num(t.quantity) ? safe : num(t.quantity); // refused whole once (funds/margin), accepted this much before
            await OrderClient.getInstance().chunkedSquareOffLimit(userId, { tradingSymbol: t.tsym, instrumentId, quantity: qty, price, broker: broker as any, locked: true });
            tripGuard.ok(key2);
            placed.set(key, { qty, price, at: Date.now() });
            lockFloor.set(key, price);
            Log.log(`[GlobalMaxProfit] ${userId} ${broker}: resting sell ${t.tsym} qty=${qty} @${price} (locks ${cap})`);
        } catch (e) {
            const msg = String((e as any)?.message ?? e);
            if (isNonTransientRejection(e) && !isPermanentRejection(e)) {
                const n = tripGuard.failNonTransient(key2, prev?.qty);
                if (n <= MAX_NON_TRANSIENT) Log.log(`[GlobalMaxProfit] ALERT: ${userId} ${broker}: trip sell for ${t.tsym} (${num(t.quantity)} @${price}) REFUSED by the broker, not retryable as is (refusal ${n}/${MAX_NON_TRANSIENT}): ${msg}.` +
                    (tripGuard.exhausted(key2) ? ' No more cancel/replace while a resting sell is in place: manual review required.' : ` Next attempt in 2 min${prev ? ` sized to ${prev.qty}` : ''}.`));
            } else {
                const n = tripGuard.fail(key2, Date.now(), { broker, error: e });
                if (tripGuard.shouldLogFailure(n)) Log.log(`[GlobalMaxProfit] ${isPermanentRejection(e) ? '' : 'ALERT: '}${userId} ${broker}: trip sell for ${t.tsym} @${price} failed (failure ${n}, retried with backoff):`, e);
            }
            // The replacement was refused: put the cancelled trip sell back (same quantity/price, accepted before) so the position keeps an exit. Not when some chunks already rest.
            if (prev && !placed.has(key) && !/after placing [1-9]\d*\//.test(msg)) {
                try {
                    await OrderClient.getInstance().chunkedSquareOffLimit(userId, { tradingSymbol: t.tsym, instrumentId: String(t.token), quantity: Math.min(prev.qty, num(t.quantity)), price: prev.price, broker: broker as any, locked: true });
                    placed.set(key, { qty: Math.min(prev.qty, num(t.quantity)), price: prev.price, at: Date.now() });
                    Log.log(`[GlobalMaxProfit] ${userId} ${broker}: the new trip sell was refused, the previous one for ${t.tsym} was put back (qty=${prev.qty} @${prev.price})`);
                } catch (e2) { Log.log(`[GlobalMaxProfit] ALERT: ${userId} ${broker}: trip sell of ${t.tsym} refused AND the previous resting sell could not be put back - NO resting sell:`, e2); }
            }
        }
    }
}

async function runOnce(list: Strategy[]): Promise<void> {
    if (running || !isWithinTradingWindow()) return;
    running = true;
    try {
        const candidates: Array<{ userId: string; brokers: string[]; cap: number }> = [];
        for (const s of list) {
            if (OWN_MAX_PROFIT.has(s.getClassName()) || NO_MAX_PROFIT_TYPES.has(s.getClassName())) continue;
            if (!s.enabled || !s.stateLoaded) continue; // a disabled strategy takes no action of any kind
            const cfg = configService.getInstances().find((c) => (c.userId || c.type) === s.userId);
            if (!cfg || cfg.enabled === false) continue;
            candidates.push({ userId: s.userId, brokers: configuredBrokersOf(cfg), cap: capForBlock(cfg) }); // read from the live config each cycle
        }
        if (candidates.length === 0) return;
        const stats = await OrderClient.getInstance().stats();
        for (const c of candidates) {
            const states = await globalMaxProfitStates(c.userId);
            if (!states) continue; // unreadable: nothing judged or released this cycle
            const latched = new Set([...states].filter(([, s]) => s.latched).map(([b]) => b));
            for (const broker of c.brokers) {
                // No cap (neither the block's own nor the global one): nothing to judge or lock (a latch set earlier today keeps blocking new buys in the order process).
                const cap = c.cap;
                if (!(cap > 0)) continue;
                if (broker === 'paper') continue; // the paper broker has no global max-profit latch
                const state = states.get(broker);
                const fresh = () => OrderClient.getInstance().stats();
                try {
                    if (state?.rebase) { await rebaseAfterReset(c.userId, broker, stats); continue; }
                    if (state?.latched && await releaseWhenFlat(c.userId, broker, state, stats, fresh)) continue;
                    await checkOne(c.userId, broker, cap, stats, latched, fresh, state?.baseline ?? 0);
                } catch (e) { Log.log(`[GlobalMaxProfit] ${c.userId} ${broker} check failed:`, e); }
            }
        }
    } catch (e) {
        Log.log('[GlobalMaxProfit] cycle failed:', e);
    } finally {
        running = false;
    }
}

export function startGlobalMaxProfitMonitor(list: () => Strategy[]): void {
    setInterval(() => { void runOnce(list()); }, INTERVAL_MS).unref?.();
}
