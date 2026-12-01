// Same-day check that the platform's books agree with each broker's fills, per broker and per contract (pure, no I/O).
//
// Why: a fill the platform dropped (live 2026-11-25: an ANT buy whose Noren-style order id equalled an earlier Prism order's id) leaves the strategy's own
// books right but the platform's per-broker closedTrades short of the broker's, and nothing said so until a person compared the books by hand.
// This module is the comparison. It is used by the platform's end-of-day sync (bookkeeping.collectRealizedMismatches -> an ALERT line per contract) and by
// `scripts/strategy-status.sh reconcile` (src/tools/reconcileRealized.ts, read-only), so both print the same figures.
//
// The test (2026-12-01) is the cash identity over the PLATFORM'S fills: sell value - buy value = platform realized - cost of the open lots. It holds however
// buys are paired with sells, so a pairing difference (the broker's day average / FIFO against the platform's own pairing) is not a gap, while a dropped,
// duplicated or mis-priced booking is. The user's own orders at the broker (not placed by this platform) are left out, except the quantity the platform booked
// from them (a manual sell that took platform lots).
import { INDEX_LOT_SIZE } from '../constants';

export interface BookFill { tsym: string; action: 'Buy' | 'Sell'; qty: number; price: number; orderId?: string; at?: number }

export const RUPEES_PER_LOT_TOLERANCE = 1.5;

// The platform's share of a broker's fills: an order the platform placed counts in full; any other order (the user's own trade in the broker's app) counts
// only for the quantity the platform booked from it (`bookedQty`, a manual sell that took platform lots) and not at all when it booked nothing.
export function platformShareOfFills(fills: BookFill[], isPlatformPlaced: (orderId: string) => boolean, bookedQty: (action: 'Buy' | 'Sell', orderId: string) => number): BookFill[] {
    const left = new Map<string, number>();
    const out: BookFill[] = [];
    for (const f of fills) {
        if (!(f.qty > 0)) continue;
        const id = String(f.orderId ?? '');
        if (!id || isPlatformPlaced(id)) { out.push(f); continue; }
        const k = `${f.action}|${id}`;
        const rest = left.get(k) ?? bookedQty(f.action, id);
        const qty = Math.min(f.qty, Math.max(0, rest));
        left.set(k, rest - qty);
        if (qty > 0) out.push({ ...f, qty });
    }
    return out;
}

export interface OpenLot { tsym: string; quantity: number; price: number; short?: boolean }

// What the platform's open lots cost, per contract (a short lot counts negative: it brought money in).
export function openCostByContract(lots: OpenLot[]): Map<string, number> {
    const out = new Map<string, number>();
    for (const l of lots) out.set(l.tsym, (out.get(l.tsym) ?? 0) + (l.short ? -1 : 1) * (Number(l.quantity) || 0) * (Number(l.price) || 0));
    return out;
}

// The realized P&L the broker's fills imply for the platform, per contract: sell value - buy value + cost of what is still open.
export function brokerImpliedRealized(share: BookFill[], platformMap: Map<string, number>, openCost: Map<string, number>): Map<string, number> {
    const cash = new Map<string, number>();
    for (const f of share) cash.set(f.tsym, (cash.get(f.tsym) ?? 0) + (f.action === 'Sell' ? 1 : -1) * f.qty * f.price);
    const out = new Map<string, number>();
    for (const tsym of new Set<string>([...cash.keys(), ...platformMap.keys()])) out.set(tsym, (cash.get(tsym) ?? 0) + (openCost.get(tsym) ?? 0));
    return out;
}

export function lotSizeOfTsym(tsym: string): number {
    if (/^NIFTY(?!BANK)/i.test(tsym)) return INDEX_LOT_SIZE.NIFTY;
    if (/^SENSEX/i.test(tsym)) return INDEX_LOT_SIZE.SENSEX;
    return 1;
}

export interface PlatformClosedRow { tsym: string; realizedPnL: number; quantity: number }
export function platformRealizedByContract(rows: PlatformClosedRow[]): Map<string, number> {
    const out = new Map<string, number>();
    for (const r of rows) out.set(r.tsym, (out.get(r.tsym) ?? 0) + (Number(r.realizedPnL) || 0));
    return out;
}

export interface RealizedDiff {
    broker: string; tsym: string; brokerRealized: number; platformRealized: number; diff: number; tolerance: number;
    cause: string;
}

// Contracts where the platform's realized differs from the broker-implied one by more than `tolerancePerLot` x lots (lots = the contract's traded quantity / its lot
// size, at least 1). `qtyOf` = traded quantity per contract (sold quantity is enough). `explain` supplies the likely cause (default: generic).
export function compareRealized(
    broker: string,
    brokerMap: Map<string, number>,
    platformMap: Map<string, number>,
    qtyOf: (tsym: string) => number,
    explain: (tsym: string, diff: number) => string = () => 'the platform books and the broker fills disagree',
    tolerancePerLot = RUPEES_PER_LOT_TOLERANCE,
): RealizedDiff[] {
    const out: RealizedDiff[] = [];
    const contracts = new Set<string>([...brokerMap.keys(), ...platformMap.keys()]);
    for (const tsym of [...contracts].sort()) {
        const b = brokerMap.get(tsym) ?? 0, p = platformMap.get(tsym) ?? 0;
        const lots = Math.max(1, Math.round(qtyOf(tsym) / lotSizeOfTsym(tsym)));
        const tol = tolerancePerLot * lots;
        const diff = p - b;
        if (Math.abs(diff) > tol) out.push({ broker, tsym, brokerRealized: +b.toFixed(2), platformRealized: +p.toFixed(2), diff: +diff.toFixed(2), tolerance: +tol.toFixed(2), cause: explain(tsym, diff) });
    }
    return out;
}

// The likely cause of one contract's gap from what is stored. Pure: the caller reads the evidence.
//  brokerFills: the broker's day fills of the contract; stored: `${action}|${brokerOrderKey}` of every raw Trade doc of the broker; keyOf: the composite key;
//  otherBrokerIds: raw order ids of these fills that ALSO exist on another broker's raw docs (an id collision); closedSellKeys: order keys of the contract's
//  Sell fills that have a closedTrades row (null = not known); storedSells: the contract's Sell fills in Trade ('Sell|<key>' present in `stored`).
export function likelyCause(
    brokerFills: BookFill[], stored: Set<string>, keyOf: (orderId: string) => string, otherBrokerIds: Set<string>, diff: number,
    sellsWithoutClosedRow: string[],
): string {
    const missing = brokerFills.filter((f) => f.orderId && !stored.has(`${f.action}|${keyOf(f.orderId)}`));
    if (missing.length > 0) {
        const ids = [...new Set(missing.map((f) => `${f.action} ${f.orderId}`))].join(', ');
        const coll = missing.filter((f) => otherBrokerIds.has(String(f.orderId)));
        return coll.length > 0
            ? `broker fill(s) ${ids} have no raw Trade doc and the same order id exists on another broker: an order-id collision dropped the fill`
            : `broker fill(s) ${ids} have no raw Trade doc: never booked (run the sync)`;
    }
    if (sellsWithoutClosedRow.length > 0) return `Sell fill(s) ${sellsWithoutClosedRow.join(', ')} are stored but have no closedTrades row (run the sync: repairedClosed)`;
    return diff < 0
        ? 'every platform fill is stored, but the books show less than the fills\' cash: a sell booked short or at another price, or open lots valued above their buys'
        : 'every platform fill is stored, but the books show more than the fills\' cash: a booking was duplicated or booked at another price';
}
