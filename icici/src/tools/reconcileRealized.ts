/**
 * `scripts/strategy-status.sh reconcile`: per broker and per contract, whether the platform's books agree with the broker's fills: sell value - buy value of the
 * platform's own fills (plus the cost of its open lots) against the platform's closedTrades realized, printing every contract that differs by more than 1.5
 * rupees x lots with the likely cause. Orders the platform did not place (the user's own trades in the broker's app) are left out except the quantity the
 * platform booked from them. The same test as the end-of-day sync (util/realizedReconcile.ts).
 * A contract traded on an earlier day is compared over its WHOLE LIFE (every closedTrades row since it was last flat, against all of the book's days) when the
 * broker's trade book still lists every one of those fills; else it is named as NOT checked.
 * READ-ONLY: GETs the platform's own routes (/broker/<b>/trades, /strategyPnl) and reads Mongo (Trade, orderOwners); writes nothing.
 * Usage: node dist/tools/reconcileRealized.js [port]
 * Exit code 0 always (it is a report); the last line says how many contracts differ.
 */
import http from 'http';
import { MongoClient } from 'mongodb';
import { breezeTsym } from '../breeze/BreezeContractMaster';
import { timedFillsFromKite, timedFillsFromAnt, parseBrokerTime } from '../processes/order/timedFills';
import { platformShareOfFills, openCostByContract, brokerImpliedRealized, platformRealizedByContract, compareRealized, likelyCause, type BookFill, type RealizedDiff } from '../util/realizedReconcile';
import { orderKey } from '../util/orderKey';
import { collapseFillsByOrderId } from '../processes/order/fillNetting';
import AntContractMaster from '../ant/AntContractMaster';

const BROKERS = ['kite', 'ant', 'prism', 'breeze'] as const;
const IST = 330 * 60000;
const istDay = (ms: number) => new Date(ms + IST).toISOString().slice(0, 10);

function get(port: number, path: string): Promise<any> {
    return new Promise((resolve) => {
        const req = http.get({ host: 'localhost', port, path, timeout: 25000 }, (res) => {
            let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
        });
        req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); });
    });
}

let masterLoaded = false;
function antMaster(): AntContractMaster { const m = AntContractMaster.getInstance(); if (!masterLoaded) { m.preload({ bfo: true }); masterLoaded = true; } return m; }
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

export type DayFill = BookFill & { day?: string };

// The broker's trade-book rows of the IST day `day` as fills (oldest first for breeze: its book lists newest first, a row has a date only).
// `day` null = every day the book lists, each fill carrying its `day`.
export function fillsFromBook(broker: string, rows: any[], day: string | null): DayFill[] | null {
    const wanted = (d: string) => day === null || d === day;
    const dated = (d: string) => (day === null ? { day: d } : {});
    if (broker === 'kite') return timedFillsFromKite(rows).fills.filter((f) => wanted(istDay(f.at))).map((f) => ({ tsym: f.tsym, action: f.action, qty: f.qty, price: f.price, orderId: f.orderId, at: f.at, ...dated(istDay(f.at)) }));
    if (broker === 'ant') {
        const book = timedFillsFromAnt(rows);
        if (book.untimed.length > 0) return null;
        // The ANT trade book's tradingSymbol is the UNDERLYING ('NIFTY'): the contract is the instrument id (token), resolved through the contract master.
        const tsymOf = (f: { tsym: string; token?: string }) => (f.token ? antMaster().findByToken(f.token)?.tradingSymbol : undefined) ?? f.tsym;
        return book.fills.filter((f) => wanted(istDay(f.at))).map((f) => ({ tsym: tsymOf(f), action: f.action, qty: f.qty, price: f.price, orderId: f.orderId, at: f.at, ...dated(istDay(f.at)) }));
    }
    if (broker === 'prism') {
        const out: DayFill[] = [];
        for (const r of rows) {
            const at = parseBrokerTime(r.fltm);
            if (at == null || !wanted(istDay(at)) || !(num(r.flqty) > 0)) continue;
            out.push({ tsym: String(r.tsym), action: r.trantype === 'S' ? 'Sell' : 'Buy', qty: num(r.flqty), price: num(r.flprc), orderId: String(r.norenordno), at, ...dated(istDay(at)) });
        }
        return out;
    }
    // breeze: trade_date is a date only ('25-Nov-2026'); the list is newest first, so reverse it and number the rows to keep the order.
    const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const dayOfRow = (d: string) => { const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(String(d)); return m ? `${m[3]}-${String(MON.indexOf(m[2].toLowerCase()) + 1).padStart(2, '0')}-${m[1]}` : ''; };
    const out: DayFill[] = [];
    [...rows].reverse().forEach((r, i) => {
        if (!wanted(dayOfRow(r.trade_date))) return;
        const optionType = r.right === 'Call' ? 'CE' : r.right === 'Put' ? 'PE' : '';
        if (!optionType || (r.action !== 'Buy' && r.action !== 'Sell')) return;
        out.push({ tsym: breezeTsym(String(r.stock_code), String(r.expiry_date), r.strike_price, optionType as 'CE' | 'PE'), action: r.action, qty: num(r.quantity), price: num(r.average_cost), orderId: String(r.order_id), at: i, ...dated(dayOfRow(r.trade_date)) });
    });
    return out;
}

export interface ReconcileInput {
    broker: string; fills: BookFill[] | null; platformRows: any[]; openRows?: any[]; storedKeys?: Set<string>; otherBrokerIds?: Set<string>; storedSellQty?: Map<string, number>;
    // Which orders are the platform's own, and the quantity stored per `${side}|${orderId}`. Absent (no Mongo evidence): every fill counts as the platform's.
    ownership?: { placed: (orderId: string) => boolean; bookedQty: (action: 'Buy' | 'Sell', orderId: string) => number };
    wholeLife?: Set<string>; // contracts compared over their whole life instead (wholeLifeDiff)
}

export interface LifeInput {
    broker: string; tsym: string;
    docs: any[]; // every stored Buy / Sell fill (`Trade`) of this broker and contract, oldest first, one per order id
    fills: DayFill[]; // the book's fills of the contract, every day it lists (fillsFromBook(broker, rows, null))
    closedRows: any[]; // every closedTrades row of this broker and contract
    openRows: any[];
    placed: (orderId: string) => boolean;
}

// Pure: one contract over its whole life. The life starts at the earliest stored fill, made while flat, from which the book still lists every stored fill
// (null = the book does not reach back that far). A book fill from those days with no stored doc counts too, so a dropped fill shows.
export function wholeLifeDiff(inp: LifeInput): { diffs: RealizedDiff[] } | null {
    const inBook = new Set(inp.fills.map((f) => String(f.orderId)));
    const signed = (d: any) => (d.action === 'Buy' ? 1 : -1) * num(d.quantity);
    let net = 0, start = -1;
    for (let i = 0; i < inp.docs.length; i++) {
        if (net === 0 && start < 0) start = i;
        if (!inBook.has(String(inp.docs[i].brokerOrderId))) start = -1;
        net += signed(inp.docs[i]);
    }
    if (start < 0) return null;
    const life = inp.docs.slice(start);
    const earlier = new Set(inp.docs.slice(0, start).map((d) => String(d.brokerOrderId)));
    const mine = new Set(life.map((d) => String(d.brokerOrderId)));
    const from = new Date(life[0].entryTime).getTime();
    const booked = (action: 'Buy' | 'Sell', id: string) => life.filter((d) => d.action === action && String(d.brokerOrderId) === id).reduce((a, d) => a + num(d.quantity), 0);
    const share = platformShareOfFills(inp.fills.filter((f) => !earlier.has(String(f.orderId)) && (mine.has(String(f.orderId)) || String(f.day) >= istDay(from))), inp.placed, booked);
    const platformMap = platformRealizedByContract(inp.closedRows.filter((r) => new Date(r.bookedAt ?? r.exitTime).getTime() >= from - 5000).map((r) => ({ tsym: inp.tsym, realizedPnL: num(r.realizedPnL), quantity: num(r.quantity) })));
    const openCost = openCostByContract(inp.openRows.map((r) => ({ tsym: inp.tsym, quantity: num(r.quantity), price: num(r.price) })));
    const qty = share.filter((f) => f.action === 'Sell').reduce((a, f) => a + f.qty, 0);
    return { diffs: compareRealized(inp.broker, brokerImpliedRealized(share, platformMap, openCost), platformMap, () => qty,
        () => `whole life since ${istDay(from)}: the closedTrades rows do not add up to the broker fills' cash`) };
}

// Pure: one broker's differences with causes (tested without a network).
export function reconcileBroker(inp: ReconcileInput, day: string): { diffs: RealizedDiff[]; note?: string } {
    if (!inp.fills) return { diffs: [], note: 'trade book unreadable or rows without a fill time: not compared' };
    const dayStart = new Date(`${day}T00:00:00+05:30`).getTime();
    const rows = inp.platformRows.filter((r) => r.exitTime && istDay(new Date(r.exitTime).getTime()) === day);
    const openRows = inp.openRows ?? [];
    const before = (at: unknown) => !!at && new Date(at as any).getTime() < dayStart;
    const whole = inp.wholeLife ?? new Set<string>();
    const carried = new Set([...[...rows, ...openRows].filter((r) => before(r.entryTime)).map((r) => String(r.tsym)), ...whole]);
    const platformMap = platformRealizedByContract(rows.filter((r) => !carried.has(String(r.tsym))));
    const own = inp.ownership;
    const all = inp.fills.filter((f) => !carried.has(f.tsym));
    const fills = own ? platformShareOfFills(all, own.placed, own.bookedQty) : all;
    const openCost = openCostByContract(openRows.map((r) => ({ tsym: String(r.tsym), quantity: num(r.quantity), price: num(r.price) })));
    const qtyOf = (tsym: string) => fills.filter((f) => f.tsym === tsym && f.action === 'Sell').reduce((a, f) => a + f.qty, 0) || fills.filter((f) => f.tsym === tsym).reduce((a, f) => a + f.qty, 0);
    const stored = inp.storedKeys ?? new Set<string>();
    const diffs = compareRealized(inp.broker, brokerImpliedRealized(fills, platformMap, openCost), platformMap, qtyOf, (tsym, diff) => {
        const mine = fills.filter((f) => f.tsym === tsym);
        const closedQty = rows.filter((r) => String(r.tsym) === tsym).reduce((a, r) => a + num(r.quantity), 0);
        const storedSell = inp.storedSellQty?.get(tsym);
        const noRow = storedSell != null && storedSell > closedQty ? [`stored sell qty ${storedSell} > closed qty ${closedQty}`] : [];
        if (!inp.storedKeys) return diff < 0 ? 'platform lower than the broker (Mongo evidence unavailable)' : 'platform higher than the broker (Mongo evidence unavailable)';
        return likelyCause(mine, stored, (id) => orderKey(inp.broker, id), inp.otherBrokerIds ?? new Set(), diff, noRow);
    });
    const unchecked = [...carried].filter((t) => !whole.has(t));
    return { diffs, note: unchecked.length ? `${unchecked.length} contract(s) carried from an earlier day NOT checked (the trade book does not cover their whole life): ${unchecked.join(', ')}` : undefined };
}

const f2 = (n: number) => (n < 0 ? '-' : '') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function main(): Promise<void> {
    const port = Number(process.argv[2]) || 3000;
    const day = istDay(Date.now());
    const closedAll = await get(port, '/strategyPnl?closed=1&opened=all');
    if (!Array.isArray(closedAll)) { console.log('ERROR: platform /strategyPnl?closed=1 is unreachable or predates the closed-row option'); return; }
    const openAll = await get(port, '/strategyPnl?detail=1&opened=all');
    if (!Array.isArray(openAll)) { console.log('ERROR: platform /strategyPnl?detail=1 (open positions) is unreachable'); return; }
    let mongo: MongoClient | null = null; let db: any = null;
    try { mongo = await MongoClient.connect(process.env.MONGO_URL || 'mongodb://localhost:27017', { useUnifiedTopology: true, serverSelectionTimeoutMS: 4000 } as any); db = mongo.db('stocks'); } catch { db = null; }
    let total = 0, unchecked = 0;
    console.log(`BROKER   CONTRACT                      BROKER IMPLIED  PLATFORM REALIZED       DIFF   TOL  LIKELY CAUSE (${day})`);
    for (const broker of BROKERS) {
        const book = await get(port, `/broker/${broker}/trades`);
        if (!book || book.success !== true || !Array.isArray(book.trades)) { console.log(`${broker.padEnd(8)} ERROR: trade book unavailable`); continue; }
        const fills = fillsFromBook(broker, book.trades, day);
        const platformRows = closedAll.filter((r: any) => String(r.broker) === broker).map((r: any) => ({ tsym: r.tsym, realizedPnL: r.realizedPnL, quantity: r.quantity, entryTime: r.entryTime, exitTime: r.exitTime }));
        const openRows = openAll.filter((r: any) => String(r.broker) === broker);
        let storedKeys: Set<string> | undefined; let other: Set<string> | undefined; let storedSellQty: Map<string, number> | undefined; let ownership: ReconcileInput['ownership'];
        if (db) {
            try {
                const docs = await db.collection('Trade').find({ entryTime: { $gte: new Date(`${day}T00:00:00+05:30`) } }).project({ brokerOrderId: 1, brokerOrderKey: 1, broker: 1, action: 1, tsym: 1, quantity: 1 }).toArray();
                const mine = docs.filter((d: any) => (!d.broker || String(d.broker).toLowerCase() === broker || (broker === 'kite' && /^zerodha$/i.test(String(d.broker)))));
                const sideOf = (a: unknown) => (/^sell/i.test(String(a)) ? 'Sell' : 'Buy');
                const booked = new Map<string, number>();
                for (const d of mine) { const k = `${sideOf(d.action)}|${d.brokerOrderKey ?? orderKey(d.broker ?? broker, d.brokerOrderId)}`; booked.set(k, (booked.get(k) ?? 0) + num(d.quantity)); }
                storedKeys = new Set(booked.keys());
                const ids = new Set((fills ?? []).map((f) => String(f.orderId)));
                other = new Set(docs.filter((d: any) => d.broker && String(d.broker).toLowerCase() !== broker && ids.has(String(d.brokerOrderId))).map((d: any) => String(d.brokerOrderId)));
                storedSellQty = new Map();
                for (const d of mine) if (d.action === 'Sell') storedSellQty.set(String(d.tsym), (storedSellQty.get(String(d.tsym)) ?? 0) + num(d.quantity));
                const ownerRows: any[] = ids.size ? await db.collection('orderOwners').find({ orderId: { $in: [...ids] } }).toArray() : [];
                // The broker's own row answers, else a legacy row without a broker field; `foreign` = the platform booked it but did not place it.
                const placed = new Set<string>(); const notOurs = new Set<string>();
                for (const o of ownerRows) { if (o.broker && String(o.broker) !== broker) continue; (o.foreign === true ? notOurs : placed).add(String(o.orderId)); }
                ownership = { placed: (id) => placed.has(id) && !notOurs.has(id), bookedQty: (action, id) => booked.get(`${action}|${orderKey(broker, id)}`) ?? 0 };
            } catch { /* causes fall back to generic, every fill counts */ }
        }
        // Contracts with a life that began before today: whole-life comparison where the book covers it.
        const wholeLife = new Set<string>();
        const lifeDiffs: RealizedDiff[] = [];
        const allDays = db ? fillsFromBook(broker, book.trades, null) : null;
        if (allDays) {
            const carried = new Set<string>([...platformRows, ...openRows].filter((r: any) => r.entryTime && istDay(new Date(r.entryTime).getTime()) < day).map((r: any) => String(r.tsym)));
            for (const f of allDays) if (String(f.day) < day) carried.add(f.tsym);
            const brokerMatch: any = broker === 'kite' ? { $in: ['kite', /^\s*zerodha\s*$/i] } : broker;
            for (const tsym of carried) {
                const all: any[] = await db.collection('Trade').find({ tsym, broker: brokerMatch, action: { $in: ['Buy', 'Sell'] } }).sort({ entryTime: 1 }).toArray();
                const mine = allDays.filter((f) => f.tsym === tsym);
                const ownerRows: any[] = await db.collection('orderOwners').find({ orderId: { $in: [...mine.map((f) => String(f.orderId)), ...all.map((d) => String(d.brokerOrderId))] } }).toArray();
                const ours = ownerRows.filter((o) => !o.broker || String(o.broker) === broker);
                const owner = new Map<string, string>(ours.filter((o) => o.userId ?? o.user).map((o) => [String(o.orderId), String(o.userId ?? o.user)]));
                const docs = collapseFillsByOrderId(all, (id) => owner.get(id)).fills;
                const notOurs = new Set(ours.filter((o) => o.foreign === true).map((o) => String(o.orderId)));
                const placed = new Set(ours.map((o) => String(o.orderId)));
                const closedRows: any[] = await db.collection('closedTrades').find({ tsym, broker: brokerMatch }).toArray();
                const life = wholeLifeDiff({ broker, tsym, docs, fills: mine, closedRows, openRows: openRows.filter((r: any) => r.tsym === tsym), placed: (id) => placed.has(id) && !notOurs.has(id) });
                if (!life) continue;
                wholeLife.add(tsym);
                lifeDiffs.push(...life.diffs);
            }
        }
        const r = reconcileBroker({ broker, fills, platformRows, openRows, storedKeys, otherBrokerIds: other, storedSellQty, ownership, wholeLife }, day);
        if (r.note) { console.log(`${broker.padEnd(8)} (${r.note})`); unchecked++; }
        if (wholeLife.size) console.log(`${broker.padEnd(8)} (${wholeLife.size} contract(s) checked over their whole life)`);
        r.diffs.push(...lifeDiffs);
        for (const d of r.diffs) { total++; console.log(`${broker.padEnd(8)} ${d.tsym.padEnd(28)} ${f2(d.brokerRealized).padStart(15)} ${f2(d.platformRealized).padStart(18)} ${f2(d.diff).padStart(10)} ${f2(d.tolerance).padStart(5)}  ${d.cause}`); }
        if (!r.diffs.length && fills) console.log(`${broker.padEnd(8)} all contracts agree (platform closedTrades = broker fills' cash + open cost within 1.5 rupees x lots)`);
    }
    console.log(total === 0 ? (unchecked ? '\nRECONCILE OK for the contracts compared; some carried contracts were NOT checked (named above)' : '\nRECONCILE OK: every contract agrees') : `\nRECONCILE: ${total} contract(s) differ - see the likely cause on each line`);
    if (mongo) await mongo.close();
}

if (require.main === module) main().catch((e) => { console.log('ERROR:', e?.message ?? e); }).finally(() => process.exit(0));
