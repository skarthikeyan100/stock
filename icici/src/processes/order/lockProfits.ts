import Log from '../../util/Log';
import { Trade } from '../../model/model';
import { normalizeBrokerName } from '../../util/brokerName';
import { exchangeForTsym } from '../../util/underlyings';
import { isRealUser } from '../../util/realUser';
import { ADMIN_EMAILS } from '../../util/adminEmails';
import type { CopyBook } from '../../util/copyTrades';
import { runUrgentOrderWrites, isRateLimited } from '../../util/brokerOrderQueue';
import { sleep } from '../../util/sleep';
import { BrokerExecutor, OrderAlreadyFilledError, OptionExchange } from './BrokerExecutor';
import { squareOffLimitChunked } from './chunkedOrder';
import { isLockedBroker } from './lockedOrders';

// Lock-profits (POST /order/lock-profits and the combinedMaxProfit monitor): sells every open long of a COVERED owner (every strategy, and
// the admin listed on the FrontendStrategy block, its own trades only and never a mirrored copy; util/frontendUsers.ts, util/copyTrades.ts) with a LIMIT sell at the LOCKED PRICE: the live tick price
// (priceBook.ts) at the moment of the lock, rounded up to the tick. The sell is never moved lower, so it cannot fill below what was locked; it
// is fine for it not to fill (user's rule 2026-11-30). Sells go out under the position's OWNING user, so each fill books through the normal
// recordFill -> onFill -> strategy.updateTrade path.
//  - Every position runs on its own, all started at once: one broker's slow or silent API delays no other, and the writes go through the
//    urgent lane of the broker order queue (concurrent, per-broker rate limit). All prices are read in that same instant.
//  - A resting sell at another price, higher or lower, is MODIFIED to the locked price (one write). Refused: it is cancelled (with the fill
//    re-check) and the quantity that no longer rests is placed. Quantity with no resting sell is placed. What is placed is always open
//    quantity minus what the pending tracker still holds as resting, so nothing is ever sold twice.
//  - The call returns as soon as every position rests at its locked price (or is sold). What could not be sent is retried ONCE, at the same
//    price, after roundMs - never more, so a rate limit (429) is not hit harder (user's rule 2026-11-30). A rate-limited modify is not
//    followed by a cancel. A position with no live price waits for one (no broker call) up to durationMs and sells nothing until then.
//  - A resting lock sell keeps its price on a repeat call (the mark is stored on the pending order, so across a restart too): quantity that
//    does not rest is sold at that same price. Only when no lock sell rests does a call lock at the price of that moment.
//  - A position not resting at its locked price at the end is reported (partial / failed) and ALERTed.
// Before this (2026-11-30): one price read for all brokers, then 13 positions one after another over 40 s; three limits were behind the market
// when they reached the broker and rested unfilled.
export const LOCK_TIMINGS = { roundMs: 2000, durationMs: 30_000, graceMs: 5000 };
const MAX_SENDS = 2; // the first send and one retry

export interface LockOrder { orderId: string; userId: string; tradingSymbol: string; quantity: number; action: 'Buy' | 'Sell'; exchange: OptionExchange; price?: number; lockPrice?: number }
export type LockExecutor = Pick<BrokerExecutor, 'brokerName' | 'findPendingOrders' | 'modifyLimitSell' | 'cancelOrder' | 'squareOffLimit'>;
export interface NotCovered { broker: string; tsym: string; quantity: number }

export interface LockDeps {
    timings?: typeof LOCK_TIMINGS;
    /** Reads which orders are the admin's mirrored copies; called once before anything is sold. Absent: there are none. */
    copies?(): Promise<CopyBook>;
    /** Runs the sells of a contract that also holds a copy, so their fills are booked against the own lots. */
    ownOnly?<T>(user: string, fn: () => Promise<T>): Promise<T>;
    markOwnOnly?(broker: string, orderId: string): void;
    /** True when the position's exit is a broker GTT that covers it as a whole. */
    hasGtt?(row: Trade): boolean;
    /** Sells `quantity` own lots of a position under a GTT that also holds `copyQty` of mirrored copy, which keeps a GTT of its own. */
    sellBesideCopy?(user: string, row: Trade, price: number, quantity: number, copyQty: number): Promise<{ orderIds: string[]; placedQuantity: number; error?: string }>;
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
    /** Marks a resting sell as a lock sell at `price` (stored with the pending order). */
    markLocked(broker: string, orderId: string, price: number): void;
    /** Open longs at the brokers that no covered platform position accounts for (broker-app trades, other users): listed, never sold. */
    notCovered(brokers: string[]): Promise<{ positions: NotCovered[]; errors: string[] }>;
}

export interface LockProfitsEntry {
    user: string; broker: string; tsym: string;
    quantity: number;          // open when the lock started
    entryAvg: number;
    limitPrice: number | null; // the locked price (null: nothing was locked)
    filledQuantity: number;
    restingQuantity: number;   // resting at the locked price
    lockedPnl: number | null;  // (limitPrice - entryAvg) over the filled and resting quantity
    orderIds: string[];
    status: 'filled' | 'resting' | 'partial' | 'failed';
    exitAtBroker?: boolean;    // every lot's exit is held at the broker (ANT bracket, Prism cover order): the lock cannot take it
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
    // The admin's mirrored copies are never sold or cancelled (util/copyTrades.ts). If they cannot be read, the admin is left alone entirely.
    let book: CopyBook | undefined;
    let bookError: string | undefined;
    try { book = await deps.copies?.(); }
    catch (e) { bookError = `mirrored copy trades could not be told apart: ${message(e)}`; Log.log(`[order] ALERT: lockProfits: ${bookError} - the admin's positions are not sold`); }
    const open = () => deps.rows().filter((t) => t.quantity > 0 && deps.covers(t.user));
    const SUPPORTED = ['kite', 'ant', 'breeze', 'prism', 'paper'];
    for (const b of requested ?? []) if (!SUPPORTED.includes(b)) throw new Error(`lockProfits: unsupported broker '${b}'`);
    const brokers = requested ?? Array.from(new Set([
        ...open().map(brokerOf),
        ...SUPPORTED.filter((b) => deps.pendingOrders(b).some((o) => o.action === 'Buy' && deps.covers(o.userId))),
    ]));
    const unknownOwner = (user: string) => bookError !== undefined && ADMIN_EMAILS.includes(user.toLowerCase());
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
            for (const order of deps.pendingOrders(b).filter((o) => o.action === 'Buy' && deps.covers(o.userId) && !unknownOwner(o.userId) && !book?.isCopyOrder(b, o.orderId))) {
                const entry: LockProfitsResult['cancelledBuys'][number] = { broker: b, user: order.userId, tsym: order.tradingSymbol, orderId: order.orderId };
                result.cancelledBuys.push(entry);
                work.push(bounded(timings, (async () => deps.executor(order.userId, b).cancelOrder(order.orderId, order.exchange))())
                    .then((answered) => { if (!answered) entry.error = 'the broker did not answer the cancel in time'; })
                    .catch((e) => { if (e instanceof OrderAlreadyFilledError) entry.filledQty = e.filledQuantity; else entry.error = message(e); }));
            }
        }
        for (const [key, rows] of groups) {
            const [user, broker, tsym] = key.split('|');
            const copy = book?.contract(user, broker, tsym);
            const copyQty = copy?.copyQty ?? 0;
            const held = rows.reduce((s, t) => s + t.quantity, 0);
            if (!unknownOwner(user) && held <= copyQty) continue; // all of it is a mirrored copy: not ours to lock, its own exits stay
            if (unknownOwner(user)) {
                result.positions.push({ user, broker, tsym, quantity: held, entryAvg: rows[0].price, limitPrice: null, filledQuantity: 0, restingQuantity: 0, lockedPnl: null, orderIds: [], status: 'failed', note: bookError });
                continue;
            }
            const position = { user, broker, tsym, rows, copyQty, ownPrice: copy?.ownPrice };
            const isCopySell = (orderId: string) => !!book?.isCopyOrder(broker, orderId);
            const lock = () => lockPosition(deps, timings, inTurn, position, isCopySell, result);
            work.push(copyQty > 0 && deps.ownOnly ? deps.ownOnly(user, lock) : lock());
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
        if (p.status === 'partial' || p.status === 'failed') Log.log(`[order] ALERT: lockProfits: ${p.tsym} (${p.user}, ${p.broker}) is NOT locked in full: ${p.quantity - p.filledQuantity} open, ${p.restingQuantity} resting at ${p.limitPrice ?? 'no locked price'}${p.note ? ` - ${p.note}` : ''}`);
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

// copyQty: the part of the position that is a mirrored copy, never sold.
interface Position { user: string; broker: string; tsym: string; rows: Trade[]; copyQty: number; ownPrice?: number }

async function lockPosition(deps: LockDeps, timings: typeof LOCK_TIMINGS, inTurn: <T>(key: string, fn: () => Promise<T>) => Promise<T>, p: Position, isCopySell: (orderId: string) => boolean, result: LockProfitsResult): Promise<void> {
    const { user, broker, tsym, rows, copyQty } = p;
    const held = rows.reduce((s, t) => s + t.quantity, 0);
    const quantity = held - copyQty;
    const entryAvg = copyQty > 0 && p.ownPrice ? p.ownPrice : rows.reduce((s, t) => s + t.price * t.quantity, 0) / held;
    const entry: LockProfitsEntry = { user, broker, tsym, quantity, entryAvg, limitPrice: null, filledQuantity: 0, restingQuantity: 0, lockedPnl: null, orderIds: [], status: 'failed' };
    result.positions.push(entry);
    const openQuantity = () => Math.max(0, deps.rows().filter((t) => t.user === user && brokerOf(t) === broker && t.tsym === tsym && t.quantity > 0).reduce((s, t) => s + t.quantity, 0) - copyQty);
    let note: string | undefined;
    let ex: LockExecutor | undefined;
    type Resting = { orderId: string; quantity: number; exchange: OptionExchange; price?: number; lockPrice?: number };
    const sells = () => (ex ? ex.findPendingOrders(user, tsym).filter((o) => o.action === 'Sell' && !isCopySell((o as Resting).orderId)) as Resting[] : []);
    let locked: number | undefined; // the locked price: set once, never moved
    const lockedOrder = (orderId: string) => { if (!entry.orderIds.includes(orderId)) entry.orderIds.push(orderId); deps.markLocked(broker, orderId, locked!); if (copyQty > 0) deps.markOwnOnly?.(broker, orderId); };

    // Brings a resting sell to the locked price.
    const toLockedPrice = async (o: Resting): Promise<void> => {
        try {
            await ex!.modifyLimitSell(user, tsym, o.orderId, o.quantity, locked!, o.exchange);
            Log.log(`[order] lockProfits: LOCK SELL ${tsym} [${user}] ${broker} qty=${o.quantity} @${locked} (resting sell ${o.orderId} moved to the locked price)`);
            lockedOrder(o.orderId);
            if (isRealUser(user)) await deps.noteUserReprice(user, broker, tsym, o.orderId, locked!).catch((e) => Log.log(`[order] lockProfits: could not record the new price of ${tsym} (${user}):`, e));
        } catch (e) {
            if (!sells().some((s) => s.orderId === o.orderId)) return; // filled and booked meanwhile
            if (isRateLimited(e)) { note = `rate limited by the broker, resting sell ${o.orderId} was not moved: ${message(e)}`; return; } // a cancel now would only add to it
            Log.log(`[order] lockProfits: could not move ${o.orderId} ${tsym} (${user}, ${broker}) to ${locked}, cancelling it:`, message(e));
            try {
                await ex!.cancelOrder(o.orderId, o.exchange); // untracks it: its quantity is placed below
            } catch (ce) {
                // Filled: it stays tracked until the fill is booked, so its quantity is not placed again. Otherwise it may still rest.
                if (!(ce instanceof OrderAlreadyFilledError)) note = `resting sell ${o.orderId} could not be moved to the locked price or cancelled: ${message(ce)}`;
            }
        }
    };
    const unrestedQuantity = () => openQuantity() - sells().reduce((s, o) => s + o.quantity, 0);

    const round = async (): Promise<void> => {
        note = undefined;
        for (const o of sells()) if (o.price === locked) lockedOrder(o.orderId);
        await Promise.all(sells().filter((o) => o.price !== locked).map(toLockedPrice));
        await inTurn(`${broker}|${tsym}`, async () => {
            const unrested = unrestedQuantity();
            if (!(unrested > 0)) return;
            const row = rows.find((t) => t.quantity > 0) ?? rows[0];
            // A user's position goes through their own sell path (GTT, exit monitor, ANT product), which cancels whatever rests first, so it
            // is asked for the whole open quantity.
            // (That path would also cancel a resting sell of a mirrored copy: then nothing more is placed.)
            const userPath = isRealUser(user) && isLockedBroker(broker);
            if (userPath && ex!.findPendingOrders(user, tsym).some((o) => o.action === 'Sell' && isCopySell((o as Resting).orderId))) { note = 'a sell of the mirrored copy is resting - tried again on the next lock'; return; }
            const wanted = userPath && !(copyQty > 0 && deps.hasGtt?.(row)) ? openQuantity() : unrested;
            const underGtt = copyQty > 0 && broker === 'kite' && !!deps.sellBesideCopy && !!deps.hasGtt?.(row);
            const placed: { orderIds: string[]; placedQuantity: number; error?: string } = underGtt
                ? await deps.sellBesideCopy!(user, row, locked!, unrested, copyQty)
                : userPath
                ? await deps.placeUserSell(user, row, locked!, wanted)
                : await squareOffLimitChunked(ex!, user, tsym, String(row.token), wanted, exchangeForTsym(tsym), locked!);
            for (const id of placed.orderIds) lockedOrder(id);
            if (placed.placedQuantity > 0) Log.log(`[order] lockProfits: LOCK SELL ${tsym} [${user}] ${broker} qty=${placed.placedQuantity} @${locked} (limit sell placed at the locked price)`);
            if (placed.error) note = placed.error;
            else if (placed.placedQuantity < wanted) note = `only ${placed.placedQuantity}/${wanted} placed (never-short guard)`;
        });
    };
    const settled = () => openQuantity() <= 0 || (unrestedQuantity() <= 0 && sells().every((o) => o.price === locked));

    const loop = async (): Promise<void> => {
        ex = deps.executor(user, broker);
        const heldAtBroker = (t: Trade) => (broker === 'ant' && !!t.antOrderNo) || (broker === 'prism' && !!t.prismCoverOrderNo);
        if (rows.some(heldAtBroker)) {
            entry.exitAtBroker = rows.every(heldAtBroker);
            note = `${broker === 'ant' ? 'ANT bracket' : 'Prism cover-order'} position: its exit lives at the broker, so it is not covered`;
            return;
        }
        const started = Date.now();
        let sends = 0;
        // An earlier lock whose sell still rests keeps its price: a repeat call never lowers it.
        const earlier = sells().filter((o) => o.lockPrice !== undefined && o.price === o.lockPrice).map((o) => o.lockPrice!);
        if (earlier.length) locked = Math.max(...earlier);
        while (openQuantity() > 0) {
            locked = locked ?? deps.sellPrice(rows.find((t) => t.quantity > 0) ?? rows[0]);
            if (locked === undefined) note = 'no live price for this contract - nothing sent';
            else {
                sends++;
                try { await round(); }
                catch (e) { note = message(e); Log.log(`[order] lockProfits: ${tsym} (${user}, ${broker}) at ${locked} failed${sends < MAX_SENDS ? ', retried once' : ''}:`, e); }
                if (settled() || sends >= MAX_SENDS) return;
            }
            if (sends === 0 && Date.now() - started >= timings.durationMs) return; // no price came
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
    let resting = 0, elsewhere = 0;
    try {
        for (const o of sells()) { if (locked !== undefined && o.price === locked) resting += o.quantity; else elsewhere += o.quantity; }
    } catch (e) { note = note ?? message(e); }
    resting = Math.min(left, resting);
    entry.filledQuantity = Math.max(0, quantity - left);
    entry.restingQuantity = resting;
    entry.status = left <= 0 ? 'filled' : resting >= left && elsewhere === 0 ? 'resting' : resting > 0 || entry.filledQuantity > 0 ? 'partial' : 'failed';
    if (entry.status === 'partial' || entry.status === 'failed') entry.note = note;
    if (locked !== undefined && entry.filledQuantity + resting > 0) {
        entry.limitPrice = locked;
        entry.lockedPnl = Math.round((locked - entryAvg) * (entry.filledQuantity + resting) * 100) / 100;
    }
}
