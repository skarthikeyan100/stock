import Log from '../../util/Log';
import { Trade } from '../../model/model';
import { normalizeBrokerName } from '../../util/brokerName';
import { exchangeForTsym } from '../../util/underlyings';
import { isRealUser } from '../../util/realUser';
import { runUrgentOrderWrites } from '../../util/brokerOrderQueue';
import { sleep } from '../../util/sleep';
import { BrokerExecutor, OrderAlreadyFilledError, OptionExchange } from './BrokerExecutor';
import { squareOffLimitChunked } from './chunkedOrder';
import { isLockedBroker } from './lockedOrders';

// Lock-profits (POST /order/lock-profits and the combinedMaxProfit monitor): sells every open long of a COVERED owner (every strategy, and
// the frontend users listed on the FrontendStrategy block; util/frontendUsers.ts) as a marketable LIMIT sell at the live tick price
// (priceBook.ts), and keeps re-pricing what does not fill. Sells go out under the position's OWNING user, so each fill books through the
// normal recordFill -> onFill -> strategy.updateTrade path.
//  - Every position runs on its own, all started at once: one broker's slow or silent API delays no other, and the writes go through the
//    urgent lane of the broker order queue (concurrent, per-broker rate limit).
//  - A resting sell is MODIFIED to the lock price (one write). Refused: it is cancelled (with the fill re-check) and the quantity that no
//    longer rests is placed. Quantity with no resting sell is placed. What is placed is always open quantity minus what the pending tracker
//    still holds as resting, so nothing is ever sold twice.
//  - Re-price loop: every roundMs until durationMs, a resting sell above the current price comes down to it. A price that rose leaves the sell
//    alone (it is marketable). A position with no live price waits for one and sells nothing until then.
//  - A position still open at the end is reported (resting / partial / failed) and ALERTed.
// Before this (2026-11-30): one price read for all brokers, then 13 positions one after another over 40 s; three limits were behind the market
// when they reached the broker and rested unfilled with the strategies, so their stops, switched off.
export const LOCK_TIMINGS = { roundMs: 2000, durationMs: 30_000, graceMs: 5000 };

export interface LockOrder { orderId: string; userId: string; tradingSymbol: string; quantity: number; action: 'Buy' | 'Sell'; exchange: OptionExchange; price?: number }
export type LockExecutor = Pick<BrokerExecutor, 'brokerName' | 'findPendingOrders' | 'modifyLimitSell' | 'cancelOrder' | 'squareOffLimit'>;
export interface NotCovered { broker: string; tsym: string; quantity: number }

export interface LockDeps {
    timings?: typeof LOCK_TIMINGS;
    /** The open position rows (the live array of the order process's books: a booked fill shrinks them). */
    rows(): Trade[];
    /** Whose positions and resting buys the lock takes. */
    covers(user: string): boolean;
    /** Every resting limit order the pending trackers hold for the broker. */
    pendingOrders(broker: string): LockOrder[];
    /** Throws on a broker that is not supported. */
    executor(user: string, broker: string): LockExecutor;
    /** The live sell price of the row's contract, undefined without one. */
    sellPrice(row: Trade): number | undefined;
    /** A frontend user's position with nothing resting: sold with the care of their own square-off (Kite GTT removed, exit monitor, ANT product). */
    placeUserSell(user: string, row: Trade, price: number, quantity: number): Promise<{ orderIds: string[]; placedQuantity: number; error?: string }>;
    /** Keeps the record of a user's resting sell in step with its new price. */
    noteUserReprice(user: string, broker: string, tsym: string, orderId: string, price: number): Promise<void>;
    /** Open longs at the brokers that no covered platform position accounts for (broker-app trades, other users): listed, never sold. */
    notCovered(brokers: string[]): Promise<{ positions: NotCovered[]; errors: string[] }>;
}

export interface LockProfitsEntry {
    user: string; broker: string; tsym: string;
    quantity: number;          // open when the lock started
    entryAvg: number;
    limitPrice: number | null; // the price of the last sell sent or re-priced
    filledQuantity: number;
    restingQuantity: number;
    lockedPnl: number | null;  // (limitPrice - entryAvg) over the filled and resting quantity
    orderIds: string[];
    status: 'filled' | 'resting' | 'partial' | 'failed';
    note?: string;
}
export interface LockProfitsResult {
    brokers: string[];
    positions: LockProfitsEntry[];
    cancelledBuys: { broker: string; user: string; tsym: string; orderId: string; filledQty?: number; error?: string }[];
    totalLockedPnl: number;
    notCovered: NotCovered[];
    notCoveredErrors: string[];
}

const message = (e: any): string => e?.message ?? String(e);
const brokerOf = (t: Trade): string => normalizeBrokerName(t.broker || 'kite'); // a row with no broker is a Kite row everywhere else

// One lock at a time: a call made while another is running waits for it, then runs its own on what is still open.
let inFlight: Promise<LockProfitsResult> | null = null;
export async function runLockProfits(deps: LockDeps, brokerArg?: string): Promise<LockProfitsResult> {
    while (inFlight) await inFlight.catch(() => undefined);
    const run = lockOnce(deps, brokerArg).finally(() => { if (inFlight === run) inFlight = null; });
    inFlight = run;
    return run;
}

async function lockOnce(deps: LockDeps, brokerArg?: string): Promise<LockProfitsResult> {
    const timings = deps.timings ?? LOCK_TIMINGS;
    const requested = brokerArg ? [normalizeBrokerName(brokerArg)] : undefined;
    const open = () => deps.rows().filter((t) => t.quantity > 0 && deps.covers(t.user));
    const SUPPORTED = ['kite', 'ant', 'breeze', 'prism', 'paper'];
    for (const b of requested ?? []) if (!SUPPORTED.includes(b)) throw new Error(`lockProfits: unsupported broker '${b}'`);
    const brokers = requested ?? Array.from(new Set([
        ...open().map(brokerOf),
        ...SUPPORTED.filter((b) => deps.pendingOrders(b).some((o) => o.action === 'Buy' && deps.covers(o.userId))),
    ]));
    const result: LockProfitsResult = { brokers, positions: [], cancelledBuys: [], totalLockedPnl: 0, notCovered: [], notCoveredErrors: [] };

    const groups = new Map<string, Trade[]>();
    for (const t of open()) {
        const b = brokerOf(t);
        if (!brokers.includes(b)) continue;
        const key = `${t.user}|${b}|${t.tsym}`;
        groups.set(key, [...(groups.get(key) ?? []), t]);
    }
    // New placements on one broker + contract go one after another: the never-short guard of a second owner must see the first one's sell.
    const placing = new Map<string, Promise<unknown>>();
    const inTurn = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
        const next = (placing.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
        placing.set(key, next);
        return next;
    };

    await runUrgentOrderWrites(async () => {
        const work: Promise<unknown>[] = [];
        // Resting buys of covered owners (a refill that fills after the lock reopens exposure), sent beside the sells, not ahead of them.
        for (const b of brokers) {
            for (const order of deps.pendingOrders(b).filter((o) => o.action === 'Buy' && deps.covers(o.userId))) {
                const entry: LockProfitsResult['cancelledBuys'][number] = { broker: b, user: order.userId, tsym: order.tradingSymbol, orderId: order.orderId };
                result.cancelledBuys.push(entry);
                work.push(bounded(timings, (async () => deps.executor(order.userId, b).cancelOrder(order.orderId, order.exchange))())
                    .then((answered) => { if (!answered) entry.error = 'the broker did not answer the cancel in time'; })
                    .catch((e) => { if (e instanceof OrderAlreadyFilledError) entry.filledQty = e.filledQuantity; else entry.error = message(e); }));
            }
        }
        for (const [key, rows] of groups) {
            const [user, broker, tsym] = key.split('|');
            work.push(lockPosition(deps, timings, inTurn, { user, broker, tsym, rows }, result));
        }
        await Promise.all(work);
    });

    try {
        const nc = await deps.notCovered(requested ?? SUPPORTED.filter((b) => b !== 'paper')); // every broker, also one with nothing of ours open
        result.notCovered = nc.positions;
        result.notCoveredErrors = nc.errors;
    } catch (e) {
        result.notCoveredErrors = [message(e)];
    }
    result.totalLockedPnl = Math.round(result.positions.reduce((s, p) => s + (p.lockedPnl ?? 0), 0) * 100) / 100;
    const count = (s: LockProfitsEntry['status']) => result.positions.filter((p) => p.status === s).length;
    Log.log(`[order] lockProfits: ${result.positions.length} position(s) on ${brokers.join(',') || 'no broker'}: ${count('filled')} filled, ${count('resting')} resting, ${count('partial')} partial, ${count('failed')} failed; total locked P&L ${result.totalLockedPnl}`);
    for (const p of result.positions) {
        if (p.status !== 'filled') Log.log(`[order] ALERT: lockProfits: ${p.tsym} (${p.user}, ${p.broker}) is NOT sold yet: ${p.quantity - p.filledQuantity} open, ${p.restingQuantity} resting at ${p.limitPrice ?? 'its earlier price'}${p.note ? ` - ${p.note}` : ''}`);
    }
    if (result.notCovered.length) Log.log(`[order] ALERT: lockProfits: open at the broker and NOT covered by the lock: ${result.notCovered.map((n) => `${n.broker} ${n.tsym} x${n.quantity}`).join(', ')}`);
    return result;
}

// true when `p` settled within the lock's time; false when it is still waiting for its broker (it carries on by itself).
async function bounded(timings: typeof LOCK_TIMINGS, p: Promise<unknown>): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((r) => { timer = setTimeout(() => r(false), timings.durationMs + timings.graceMs); });
    try { return await Promise.race([p.then(() => true), late]); }
    finally { if (timer) clearTimeout(timer); p.catch(() => undefined); }
}

interface Position { user: string; broker: string; tsym: string; rows: Trade[] }

async function lockPosition(deps: LockDeps, timings: typeof LOCK_TIMINGS, inTurn: <T>(key: string, fn: () => Promise<T>) => Promise<T>, p: Position, result: LockProfitsResult): Promise<void> {
    const { user, broker, tsym, rows } = p;
    const quantity = rows.reduce((s, t) => s + t.quantity, 0);
    const entryAvg = rows.reduce((s, t) => s + t.price * t.quantity, 0) / quantity;
    const entry: LockProfitsEntry = { user, broker, tsym, quantity, entryAvg, limitPrice: null, filledQuantity: 0, restingQuantity: 0, lockedPnl: null, orderIds: [], status: 'failed' };
    result.positions.push(entry);
    const openQuantity = () => deps.rows().filter((t) => t.user === user && brokerOf(t) === broker && t.tsym === tsym && t.quantity > 0).reduce((s, t) => s + t.quantity, 0);
    let note: string | undefined;
    let ex: LockExecutor | undefined;
    const sells = () => (ex ? ex.findPendingOrders(user, tsym).filter((o) => o.action === 'Sell') as { orderId: string; quantity: number; exchange: OptionExchange; price?: number }[] : []);
    const used = (orderId: string, price: number) => { if (!entry.orderIds.includes(orderId)) entry.orderIds.push(orderId); entry.limitPrice = price; };

    const reprice = async (o: { orderId: string; quantity: number; exchange: OptionExchange }, price: number): Promise<void> => {
        try {
            await ex!.modifyLimitSell(user, tsym, o.orderId, o.quantity, price, o.exchange);
            used(o.orderId, price);
            if (isRealUser(user)) await deps.noteUserReprice(user, broker, tsym, o.orderId, price).catch((e) => Log.log(`[order] lockProfits: could not record the new price of ${tsym} (${user}):`, e));
        } catch (e) {
            if (!sells().some((s) => s.orderId === o.orderId)) return; // filled and booked meanwhile
            Log.log(`[order] lockProfits: could not re-price ${o.orderId} ${tsym} (${user}, ${broker}) to ${price}, cancelling it:`, message(e));
            try {
                await ex!.cancelOrder(o.orderId, o.exchange); // untracks it: its quantity is placed below
            } catch (ce) {
                // Filled: it stays tracked until the fill is booked, so its quantity is not placed again. Otherwise it may still rest.
                if (!(ce instanceof OrderAlreadyFilledError)) note = `resting sell ${o.orderId} could not be re-priced or cancelled: ${message(ce)}`;
            }
        }
    };

    const round = async (price: number): Promise<void> => {
        note = undefined;
        await Promise.all(sells().filter((o) => o.price === undefined || o.price > price).map((o) => reprice(o, price)));
        await inTurn(`${broker}|${tsym}`, async () => {
            const unrested = openQuantity() - sells().reduce((s, o) => s + o.quantity, 0);
            if (!(unrested > 0)) return;
            const row = rows.find((t) => t.quantity > 0) ?? rows[0];
            // A user's position goes through their own sell path (GTT, exit monitor, ANT product), which cancels whatever rests first, so it
            // is asked for the whole open quantity.
            const userPath = isRealUser(user) && isLockedBroker(broker);
            const wanted = userPath ? openQuantity() : unrested;
            const placed: { orderIds: string[]; placedQuantity: number; error?: string } = userPath
                ? await deps.placeUserSell(user, row, price, wanted)
                : await squareOffLimitChunked(ex!, user, tsym, String(row.token), wanted, exchangeForTsym(tsym), price);
            for (const id of placed.orderIds) used(id, price);
            if (placed.error) note = placed.error;
            else if (placed.placedQuantity < wanted) note = `only ${placed.placedQuantity}/${wanted} placed (never-short guard)`;
        });
    };

    const loop = async (): Promise<void> => {
        ex = deps.executor(user, broker);
        if (broker === 'ant' && rows.some((t) => t.antOrderNo)) { note = 'ANT bracket position: its exit lives at the broker, so it is not covered'; return; }
        const started = Date.now();
        while (openQuantity() > 0) {
            const price = deps.sellPrice(rows.find((t) => t.quantity > 0) ?? rows[0]);
            if (price === undefined) note = 'no live price for this contract - nothing sent';
            else {
                try { await round(price); }
                catch (e) { note = message(e); Log.log(`[order] lockProfits: ${tsym} (${user}, ${broker}) failed, retried until the lock's time is up:`, e); }
            }
            if (Date.now() - started >= timings.durationMs || openQuantity() <= 0) return;
            await sleep(timings.roundMs);
        }
    };

    try {
        if (!(await bounded(timings, loop()))) note = `the broker did not answer in ${Math.round((timings.durationMs + timings.graceMs) / 1000)}s - check its order book`;
    } catch (e) {
        note = message(e);
        Log.log(`[order] lockProfits: ${tsym} (${user}, ${broker}) failed:`, e);
    }
    const left = openQuantity();
    let resting = 0;
    try {
        resting = Math.min(left, sells().reduce((s, o) => s + o.quantity, 0));
        // Nothing was sent because the resting sell was marketable already: it is the lock's price.
        const prices = sells().map((o) => o.price).filter((v): v is number => v !== undefined);
        if (entry.limitPrice === null && resting > 0 && prices.length) { entry.limitPrice = Math.min(...prices); entry.orderIds = sells().map((o) => o.orderId); }
    } catch (e) { note = note ?? message(e); }
    entry.filledQuantity = Math.max(0, quantity - left);
    entry.restingQuantity = resting;
    entry.status = left <= 0 ? 'filled' : resting >= left ? 'resting' : resting > 0 || entry.filledQuantity > 0 ? 'partial' : 'failed';
    if (entry.status !== 'filled') entry.note = note;
    if (entry.limitPrice !== null) entry.lockedPnl = Math.round((entry.limitPrice - entryAvg) * (entry.filledQuantity + resting) * 100) / 100;
}
