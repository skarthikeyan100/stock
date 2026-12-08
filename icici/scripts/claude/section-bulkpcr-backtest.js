// Replays one day (or section) through the real BulkPcrAutoStartStrategy arming the real BulkPcrStrategy (NIFTY blocks).
// Run like section-limitentry-backtest.js. Usage: node section-bulkpcr-backtest.js <csvDir> [--verbose]
// Fill model: market buys/sells fill at the LTP; resting buys/sells fill at their limit; entry strike as the order process picks
// it (ATM shifted OTM by days to expiry); investment cap per broker. No slippage, margin or order rejection.
const fs = require('fs'), path = require('path');
const { parse } = require('csv-parse/sync');
const dist = (m) => require(path.resolve('dist', m));
const csv = process.argv[2];
const VERBOSE = process.argv.includes('--verbose');
const LOT = 65;

const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [fakeNow])); }
    static now() { return fakeNow; }
}
const read = (f) => parse(fs.readFileSync(path.join(csv, f), 'utf8'), { columns: true, skip_empty_lines: true });

async function main() {
    const nifty = read('Quote.csv').filter((r) => r.index === 'NIFTY').map((r) => ({ ltp: Number(r.ltp), at: Number(r.ltt) * 1000 })).sort((a, b) => a.at - b.at);
    const options = read('OptionQuote.csv').filter((r) => r.index === 'NIFTY')
        .map((r) => ({ key: `${r.strike}_${r.optionType}`, tsym: r.tsym, ltp: Number(r.ltp), at: Number(r.ltt) * 1000 })).sort((a, b) => a.at - b.at);
    const pcr = read('Pcr.csv').filter((r) => r.index === 'NIFTY' && r.pcr !== '')
        .map((r) => ({ at: RealDate.parse(r.fetchedAt.replace(' ', 'T') + '+05:30'), v: Number(r.pcr) })).sort((a, b) => a.at - b.at);
    const contracts = new Map();
    for (const o of options) if (!contracts.has(o.key)) contracts.set(o.key, { tsym: o.tsym, token: `OPT_${o.key}` });

    fakeNow = nifty[0].at - 1000;
    global.Date = FakeDate;
    // Long timers (loss / profit cooldowns) run on tick time; short waits run at once.
    const timers = [];
    global.setTimeout = (fn, ms = 0, ...a) => {
        if (ms < 30000) { setImmediate(fn, ...a); return { unref() {} }; }
        const t = { at: fakeNow + ms, fn, unref() {} };
        timers.push(t);
        return t;
    };
    global.clearTimeout = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };

    // Empty in-memory stand-in for Mongo (never the live database): BulkPcr keeps brokers closed when its lockouts cannot be read.
    const cursor = { toArray: async () => [], sort() { return this; }, limit() { return this; } };
    const collection = new Proxy({}, { get: (_t, m) => (m === 'find' || m === 'aggregate' ? () => cursor : async () => (m === 'findOne' ? null : {})) });
    dist('tools/mongo').default.instance = { db: { collection: () => collection } };
    const configService = dist('prism/ConfigService').default;
    const registry = dist('strategy/strategies').default;
    const { tradingDaysToExpiry, shiftedStrike, otmSteps } = dist('util/expiryOffset');
    const Target = dist('strategy/BulkPcrStrategy').default;
    const AutoStart = dist('strategy/BulkPcrAutoStartStrategy').default;
    const targetCfg = configService.findInstanceConfig('BulkPcrStrategy', 'BulkPcr-NIFTY');
    const autoCfg = configService.findInstanceConfig('BulkPcrAutoStartStrategy', 'BulkPcrAutoStart-NIFTY');
    autoCfg.enabled = true;
    targetCfg.enabled = false;
    const target = new Target('BulkPcr-NIFTY');
    const auto = new AutoStart('BulkPcrAutoStart-NIFTY');
    target.enabled = false;
    target.stateLoaded = true;
    auto.enabled = true;
    auto.stateLoaded = true;
    auto.armedSlotsFile = path.resolve('.section-bulkpcr-armed.json');
    fs.rmSync(auto.armedSlotsFile, { force: true });
    configService.writeConfig = () => {};
    registry.getByUserId = (id) => (id === 'BulkPcr-NIFTY' ? target : undefined);
    registry.syncFromConfig = () => { target.enabled = targetCfg.enabled === true; };

    const latest = new Map(), buys = new Map(), sells = new Map(), held = new Map(), caps = {};
    let realized = 0, seq = 0, entries = 0, capital = 0;
    const byTsym = (tsym) => [...contracts].find(([, c]) => c.tsym === tsym);
    const ltpOf = (tsym) => latest.get(byTsym(tsym)[0]);
    const open = () => [...held.values()].reduce((s, h) => s + h.qty * h.avg, 0);
    const bought = (tsym, qty, px) => {
        const h = held.get(tsym) || { qty: 0, avg: 0 };
        h.avg = (h.avg * h.qty + px * qty) / (h.qty + qty);
        h.qty += qty;
        held.set(tsym, h);
        entries++;
        capital = Math.max(capital, open());
    };
    const sold = (tsym, qty, px) => {
        const h = held.get(tsym);
        if (!h || h.qty < qty) throw new Error(`sell of ${qty} ${tsym} exceeds the ${h ? h.qty : 0} held`);
        realized += (px - h.avg) * qty;
        h.qty -= qty;
        if (h.qty === 0) held.delete(tsym);
    };
    const cancel = (book, tsym) => { for (const [id, o] of book) if (o.tsym === tsym) book.delete(id); return { filledQty: 0, cancelFailed: false }; };
    const client = {
        getPCR: async () => { let v = null; for (const r of pcr) { if (r.at > fakeNow) break; v = r.v; } if (v === null) throw new Error('no PCR yet'); return v; },
        setBrokerInvestmentCap: async (_u, broker, cap) => { caps[broker] = cap; },
        chunkedBuyIndex: async (_u, p) => {
            const type = p.right === dist('constants').CALL ? 'CE' : 'PE';
            const atm = Math.round(p.niftyLtp / 50) * 50;
            const m = /^NIFTY(\d\d)([A-Z]{3})(\d\d)/.exec(contracts.values().next().value.tsym);
            const expiry = RealDate.parse(`${m[1]} ${m[2]} 20${m[3]} UTC`);
            let strike = atm;
            for (let s = otmSteps(tradingDaysToExpiry(expiry)); s > 0; s--) {
                if (latest.has(`${shiftedStrike(atm, type, 50, s)}_${type}`)) { strike = shiftedStrike(atm, type, 50, s); break; }
            }
            const key = `${strike}_${type}`, px = latest.get(key);
            if (!px) throw new Error(`chunkedBuyIndex: no price for ${key}`);
            let qty = p.quantity;
            if (qty === -1) {
                const cap = caps[p.broker] ?? targetCfg.maxInvestmentByBroker?.[p.broker] ?? targetCfg.maxInvestment;
                qty = Math.max(0, Math.floor((cap - open()) / (px * LOT))) * LOT;
                if (!qty) throw new Error('chunkedBuyIndex: quantity=-1 but no available investment headroom to size an order from');
            }
            const c = contracts.get(key);
            bought(c.tsym, qty, px);
            return { tsym: c.tsym, token: c.token, quantity: qty, avgPrice: px };
        },
        buyContractBare: async (_u, tsym, _token, qty) => { const px = ltpOf(tsym); bought(tsym, qty, px); return { tsym, quantity: qty, price: px }; },
        placeLimitBuyBare: async (_u, tsym, _token, qty, price, _e, broker) => { const orderId = `B${++seq}`; buys.set(orderId, { tsym, qty, price, broker }); return { orderId }; },
        chunkedSquareOffLimit: async (_u, p) => { const id = `L${++seq}`; sells.set(id, { tsym: p.tradingSymbol, qty: p.quantity, price: p.price, broker: p.broker, marketable: ltpOf(p.tradingSymbol) >= p.price }); return { quantity: p.quantity, orderIds: [id] }; },
        chunkedSquareOff: async (_u, p) => { sold(p.tradingSymbol, p.quantity, ltpOf(p.tradingSymbol)); return { quantity: p.quantity }; },
        cancelRestingLimitBuys: async (_u, p) => cancel(buys, p.tradingSymbol),
        cancelRestingLimitSells: async (_u, p) => cancel(sells, p.tradingSymbol),
        getPendingSells: async (_u, _b, tsym) => [...sells.values()].filter((s) => s.tsym === tsym),
        getLiveQuantity: async (_u, _b, tsym) => held.get(tsym)?.qty ?? 0,
        getOpenTrades: async () => [],
    };
    dist('processes/strategies/OrderClient').default.getInstance = () => client;
    const router = dist('processes/strategies/tokenRouter');
    router.watchTokenOnSource = () => {};
    router.unwatchTokenOnSource = () => {};
    dist('strategy/globalMaxProfitLatch').isGlobalMaxProfitLatched = async () => false;
    const Log = dist('util/Log').default;
    Log.log = (...a) => { if (VERBOSE) console.error(new FakeDate().toTimeString().slice(0, 8), ...a.map((x) => (x instanceof Error ? x.message : x))); };

    const settle = () => new Promise((r) => setImmediate(r));
    let i = 0, j = 0;
    while (i < nifty.length || j < options.length) {
        const n = nifty[i], o = options[j];
        const isIndex = o === undefined || (n !== undefined && n.at <= o.at);
        fakeNow = isIndex ? n.at : o.at;
        for (const t of timers.filter((t) => t.at <= fakeNow)) { global.clearTimeout(t); await t.fn(); await settle(); }
        if (isIndex) {
            const q = { ltp: n.ltp, token: 'NIFTY', ltt: String(n.at / 1000), prevClose: n.ltp };
            await auto.processNiftyQuote(q);
            await target.processNiftyQuote(q);
            i++;
            continue;
        }
        j++;
        const c = contracts.get(o.key);
        if (!(o.ltp > 0)) continue;
        latest.set(o.key, o.ltp);
        for (const [id, b] of buys) {
            if (b.tsym !== c.tsym || o.ltp > b.price) continue;
            buys.delete(id);
            bought(b.tsym, b.qty, b.price);
            await target.updateTrade({ tsym: b.tsym, broker: b.broker, action: 'Buy', quantity: b.qty, price: b.price, brokerOrderId: id });
        }
        for (const [id, s] of sells) {
            if (s.tsym !== c.tsym || o.ltp < s.price) continue;
            sells.delete(id);
            const px = s.marketable ? o.ltp : s.price;
            sold(s.tsym, s.qty, px);
            await target.updateTrade({ tsym: s.tsym, broker: s.broker, action: 'Sell', quantity: s.qty, price: px, brokerOrderId: id });
        }
        const quote = { token: c.token, ltp: o.ltp, ltt: String(o.at / 1000) };
        if (target.enabled && target.canHandleOptionQuote(quote)) await target.processOptionQuote(quote);
    }
    let unrealized = 0;
    for (const [tsym, h] of held) unrealized += (ltpOf(tsym) - h.avg) * h.qty;
    console.log(`RESULT net=${(realized + unrealized).toFixed(2)} trades=${entries} capital=${Math.round(capital)}`);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
