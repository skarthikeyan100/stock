// The admin's OWN trades vs the mirrored copies of other users' trades booked under the admin's email (processes/order/mirror.ts).
// Everything counted or sold as the FrontendStrategy (status, settings.combinedMaxProfit / combinedMaxLoss, lock profits) takes the own
// part only (user's rule 2026-12-24).
//  - A copy order is durable: its orderOwners row carries `copyOf` (the copied user), written when the mirror places it (orderOwners.ts).
//    A lock-profits sell of a position that also holds a copy carries `ownOnly`.
//  - Attribution is per lot from the raw fill docs (`Trade`), in time order: a Sell of the mirror (copyOf) takes copy lots first, an
//    `ownOnly` sell takes own lots first, every other sell (GTT / target / stop fill, manual square-off) takes the oldest lot (FIFO).
// Contracts no copy touches are left exactly as the platform booked them.
import { ADMIN_EMAILS } from './adminEmails';
import { isOpenedToday } from './openedToday';

export const ORDER_OWNERS = 'orderOwners';
export const COPY_GTTS = 'copyGtts'; // GTTs that hold a copy's quantity alone (processes/order/splitSell.ts)
const LOOKBACK_MS = 40 * 86_400_000; // option contracts expire within this; older copy orders have nothing open

export interface Fill { action: string; quantity: number; price: number; brokerOrderId?: string; bookedBefore?: number; entryTime?: Date | string; token?: string; strategy?: string }
export interface OwnPiece { quantity: number; entryPrice: number; exitPrice: number; entryTime: any; exitTime: any; sellOrderId: string }
export interface Contract {
    ownQty: number; ownPrice: number; ownEntryTime: any;
    copyQty: number;
    /** Own quantity closed by sells of today (IST). */
    closed: OwnPiece[];
    /** Every sell of today with its own part (quantity 0: copy lots only). */
    sells: OwnPiece[];
    /** A copy lot is open, or was closed today: the platform's rows of the contract hold copy quantity. */
    mixed: boolean;
    user: string; broker: string; tsym: string; token: string;
}
export interface CopyBook {
    contract(user: string, broker: string | undefined, tsym: string): Contract | undefined;
    isCopyOrder(broker: string, orderId: string): boolean;
    contracts(): Contract[];
}

const keyOf = (user: unknown, broker: unknown, tsym: unknown) => `${String(user).toLowerCase()}|${String(broker || 'kite')}|${tsym}`;

/** Splits one admin contract's fills (any order) into own and copy lots. Pure. */
export function attribute(fills: Fill[], isCopy: (orderId: string) => boolean, isOwnOnly: (orderId: string) => boolean, now: number = Date.now()) {
    const seen = new Set<string>();
    const lots: { quantity: number; price: number; copy: boolean; time: any }[] = [];
    const sells: OwnPiece[] = [];
    let copyClosedToday = false;
    const at = (f: Fill) => new Date(f.entryTime as any).getTime() || 0;
    for (const f of [...fills].sort((a, b) => at(a) - at(b))) {
        const id = String(f.brokerOrderId ?? '');
        if (id) { // the same booking stored twice counts once; the rest of a partly booked order carries bookedBefore
            const k = `${id}|${f.action}|${Number(f.bookedBefore) || 0}`;
            if (seen.has(k)) continue;
            seen.add(k);
        }
        let q = Number(f.quantity);
        if (!(q > 0)) continue;
        if (f.action === 'Buy') { lots.push({ quantity: q, price: Number(f.price) || 0, copy: !!id && isCopy(id), time: f.entryTime }); continue; }
        if (f.action !== 'Sell') continue;
        const first = id && isCopy(id) ? true : id && isOwnOnly(id) ? false : undefined;
        const order = first === undefined ? lots : [...lots.filter((l) => l.copy === first), ...lots.filter((l) => l.copy !== first)];
        let own = 0, value = 0, ownTime: any;
        for (const lot of order) {
            if (q <= 0) break;
            const n = Math.min(q, lot.quantity);
            if (!(n > 0)) continue;
            lot.quantity -= n;
            q -= n;
            if (lot.copy) { if (isOpenedToday(lot.time, now)) copyClosedToday = true; }
            else { own += n; value += n * lot.price; ownTime = ownTime ?? lot.time; }
        }
        if (isOpenedToday(f.entryTime, now)) sells.push({ quantity: own, entryPrice: own > 0 ? value / own : 0, exitPrice: Number(f.price) || 0, entryTime: ownTime, exitTime: f.entryTime, sellOrderId: id });
    }
    const open = lots.filter((l) => !l.copy && l.quantity > 0);
    const ownQty = open.reduce((s, l) => s + l.quantity, 0);
    const copyQty = lots.filter((l) => l.copy).reduce((s, l) => s + l.quantity, 0);
    return {
        ownQty, copyQty, sells, closed: sells.filter((s) => s.quantity > 0), mixed: copyQty > 0 || copyClosedToday,
        ownPrice: ownQty > 0 ? open.reduce((s, l) => s + l.quantity * l.price, 0) / ownQty : 0, ownEntryTime: open[0]?.time,
    };
}

/** Reads the copy orders and the admin fills of their contracts. Throws without Mongo: a caller must not take "unknown" for "no copies". */
export async function loadCopyBook(db: any, now: number = Date.now()): Promise<CopyBook> {
    if (!db) throw new Error('Mongo not connected - mirrored copy trades cannot be told apart');
    const marked: any[] = await db.collection(ORDER_OWNERS).find({ at: { $gte: new Date(now - LOOKBACK_MS) }, $or: [{ copyOf: { $exists: true } }, { ownOnly: true }] }).toArray();
    const orderKey = (broker: unknown, id: unknown) => `${String(broker || 'kite')}|${id}`;
    const copies = new Set(marked.filter((r) => r.copyOf).map((r) => orderKey(r.broker, r.orderId)));
    const ownOnly = new Set(marked.filter((r) => r.ownOnly).map((r) => orderKey(r.broker, r.orderId)));
    const contracts = new Map<string, Contract>();
    const ids = marked.filter((r) => r.copyOf).map((r) => String(r.orderId));
    if (ids.length > 0) {
        const docs: any[] = await db.collection('Trade').find({ brokerOrderId: { $in: ids }, action: 'Buy', user: { $in: ADMIN_EMAILS } }).toArray();
        for (const d of docs) {
            const broker = String(d.broker || 'kite');
            const key = keyOf(d.user, broker, d.tsym);
            if (!copies.has(orderKey(broker, d.brokerOrderId)) || contracts.has(key)) continue;
            const fills: any[] = await db.collection('Trade').find({ user: d.user, tsym: d.tsym, action: { $in: ['Buy', 'Sell'] }, broker: broker === 'kite' ? { $in: ['kite', null] } : broker }).toArray();
            const a = attribute(fills, (id) => copies.has(orderKey(broker, id)), (id) => ownOnly.has(orderKey(broker, id)), now);
            contracts.set(key, { ...a, user: d.user, broker, tsym: d.tsym, token: String(d.token ?? '') });
        }
    }
    return {
        contract: (user, broker, tsym) => contracts.get(keyOf(user, broker, tsym)),
        isCopyOrder: (broker, orderId) => copies.has(orderKey(broker, orderId)),
        contracts: () => [...contracts.values()],
    };
}

/** The order process's stats with the admin's rows of every mixed contract replaced by the own part only. Unchanged when no copy is involved. */
export function ownStats<S extends { trades: any[]; closedTrades: any[] }>(stats: S, book: CopyBook, now: number = Date.now()): S {
    const mixed = book.contracts().filter((c) => c.mixed);
    if (mixed.length === 0) return stats;
    const isMixed = (t: any) => !!book.contract(t.user, t.broker, t.tsym)?.mixed;
    const used = new Set<Contract>();
    const trades: any[] = [];
    for (const t of stats.trades) {
        const c = book.contract(t.user, t.broker, t.tsym);
        if (!c?.mixed) { trades.push(t); continue; }
        if (used.has(c)) continue;
        used.add(c);
        const held = stats.trades.filter((x) => keyOf(x.user, x.broker, x.tsym) === keyOf(t.user, t.broker, t.tsym)).reduce((s, x) => s + Number(x.quantity), 0);
        const quantity = Math.min(c.ownQty, Math.max(0, held));
        if (quantity > 0) trades.push({ ...t, quantity, price: c.ownPrice, entryTime: c.ownEntryTime, realizedPnL: undefined });
    }
    const closedTrades = stats.closedTrades.filter((t) => !isMixed(t) || !isOpenedToday(t.exitTime, now));
    for (const c of mixed) {
        for (const p of c.closed) {
            closedTrades.push({
                user: c.user, broker: c.broker, tsym: c.tsym, token: c.token, quantity: p.quantity, price: p.entryPrice, entryPrice: p.entryPrice, exitPrice: p.exitPrice,
                realizedPnL: (p.exitPrice - p.entryPrice) * p.quantity, entryTime: p.entryTime, exitTime: p.exitTime, sellOrderId: p.sellOrderId,
            });
        }
    }
    return { ...stats, trades, closedTrades };
}

/**
 * The trading page's rows of an admin: an open row of a mixed contract gets `pnlQuantity` / `pnlPrice` (the own lots) and `copyQuantity`;
 * a closed row of today gets the own part as `realizedPnL` (0 for a sell of copy lots only) and `copyQuantity`. Rows stay listed.
 */
export function markCopies(rows: any[], book: CopyBook, now: number = Date.now()): any[] {
    const used = new Set<OwnPiece>();
    const ms = (v: any) => new Date(v).getTime();
    return rows.map((t) => {
        const c = book.contract(t.user, t.broker, t.tsym);
        if (!c?.mixed) return t;
        if (t.open !== false) {
            const pnlQuantity = Math.min(c.ownQty, Number(t.quantity));
            return { ...t, pnlQuantity, pnlPrice: c.ownPrice, copyQuantity: Number(t.quantity) - pnlQuantity };
        }
        if (!isOpenedToday(t.exitTime, now)) return t;
        // The sell of this row: by its order id, else (a row booked in this run carries none) the sell booked nearest to it in time.
        const gap = (p: OwnPiece) => Math.abs(ms(p.exitTime) - ms(t.exitTime));
        const piece = t.sellOrderId
            ? c.sells.find((p) => !used.has(p) && p.sellOrderId === String(t.sellOrderId))
            : c.sells.filter((p) => !used.has(p) && gap(p) < 2000).sort((a, b) => gap(a) - gap(b))[0];
        if (piece) used.add(piece);
        const own = piece?.quantity ?? 0;
        return { ...t, realizedPnL: piece && own > 0 ? (piece.exitPrice - piece.entryPrice) * own : 0, copyQuantity: Math.max(0, Number(t.quantity) - own) };
    });
}
