// Replays one day (or section) through the real ExpiryStrategy (NIFTY block) with a mock broker.
// Run from a directory holding a copy of dist/ and config.yml, with MOCK_BROKER=true and CONFIG_PATH set.
// Usage: node section-expiry-backtest.js <csvDir> <points> [--verbose] [--index=SENSEX] [--stop=<points>] [--invest=<rupees>] [--pcr-from-oi | --no-pcr]
// target = points; completeStop = --stop (default: points). --index picks the Expiry-<INDEX> block (default NIFTY); --invest overrides maxInvestment (and drops the per-broker overrides).
// Fill model: buy and sell limits fill on a later tick that reaches them; PCR and tbq/tsq are the latest stored values. Open
// positions are marked at the last tick. No broker-side protection (the strategy's tick stop is used). No slippage.
const fs = require('fs'), path = require('path');
const { parse } = require('csv-parse/sync');
const dist = (m) => require(path.resolve('dist', m));
const [csv, points] = process.argv.slice(2);
const opt = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1];
const INDEX = opt('index') || 'NIFTY', STOP = opt('stop') || points, INVEST = opt('invest');
const NO_PCR = process.argv.includes('--no-pcr'); // PCR dropped: the PCR leg of the entry/stop signal just mirrors the order-book surplus side (surplus alone decides)
const PCR_FROM_OI = process.argv.includes('--pcr-from-oi'); // no stored PCR for the index (SENSEX): PCR = sum put OI / sum call OI of the strikes in the ticks (an approximation of the live PCR)
const VERBOSE = process.argv.includes('--verbose');
const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [fakeNow])); }
    static now() { return fakeNow; }
}
const read = (f) => parse(fs.readFileSync(path.join(csv, f), 'utf8'), { columns: true, skip_empty_lines: true });
const num = (v) => (v === '' || v === undefined ? undefined : Number(v));
const drain = () => new Promise((r) => setImmediate(r));
const WARMUP_MS = 60_000; // option prices must exist before the first entry (live asks the broker for them)

async function main() {
    const nifty = read('Quote.csv').filter((r) => r.index === INDEX).map((r) => ({ ltp: Number(r.ltp), at: r.ltt * 1000 })).sort((a, b) => a.at - b.at);
    const options = read('OptionQuote.csv').filter((r) => r.index === INDEX)
        .map((r) => ({ key: `${r.strike}_${r.optionType}`, tsym: r.tsym, ltp: Number(r.ltp), at: r.ltt * 1000, tbq: num(r.tbq), tsq: num(r.tsq), oi: num(r.oi), right: r.optionType }))
        .sort((a, b) => a.at - b.at);
    const pcr = read('Pcr.csv').filter((r) => r.index === INDEX && r.pcr !== '')
        .map((r) => ({ at: RealDate.parse(r.fetchedAt.replace(' ', 'T') + '+05:30'), v: Number(r.pcr) })).sort((a, b) => a.at - b.at);
    const contracts = new Map();
    for (const o of options) if (!contracts.has(o.key)) contracts.set(o.key, { tsym: o.tsym, token: `OPT_${o.key}`, exchange: 'NFO' });

    fakeNow = nifty[0].at - 1000;
    global.Date = FakeDate;
    const configService = dist('prism/ConfigService').default;
    const { settingFor } = dist('prism/configVocabulary');
    const Strategy = dist('strategy/ExpiryStrategy').default;
    const config = configService.getConfig();
    const block = config.strategies.find((s) => s.userId === `Expiry-${INDEX}`);
    const broker = INDEX === 'NIFTY' ? block.brokers[0] : 'kite'; // the SENSEX block lists paper; the mock broker accepts any name
    const cfg = { ...block, userId: 'Expiry-Backtest', enabled: true, brokers: [broker], target: Number(points), completeStop: Number(STOP) };
    if (INVEST) { cfg.maxInvestment = Number(INVEST); delete cfg.maxInvestmentByBroker; }
    const strategy = new Strategy(cfg.userId);
    strategy.enabled = true;
    strategy.cfg = () => cfg;
    strategy.setting = (k) => settingFor(cfg, config.settings, k);
    strategy.isTimeInRange = () => { const h = new FakeDate().getHours(); return h >= 10 && h < 15; };
    if (NO_PCR) {
        const sel = strategy.selection, bySurplus = sel.getDirectionBySurplus.bind(sel);
        sel.getDirectionByPcr = async (index, spot) => ({ side: (await bySurplus(index, spot, strategy.strikeStep(), strategy.skipNearestExpiryDay())).side, pcr: null });
    }
    const stateFile = path.resolve(`.expiry-${INDEX}-${points}.section-backtest.json`);
    strategy.stateFile = () => stateFile;
    fs.rmSync(stateFile, { force: true });

    const oiLatest = new Map(), latest = new Map(), depth = new Map(), buys = new Map(), sells = new Map(), held = new Map();
    let realized = 0, seq = 0, entries = 0, capital = 0, wins = 0, losses = 0;
    const price = (token) => latest.get(token.slice(4));
    const contractOf = (tsym) => [...contracts.values()].find((c) => c.tsym === tsym);
    if (strategy.momentum) strategy.momentum.readDepth = async (_s, tokens) => (tokens.every((t) => depth.has(t)) ? new Map(tokens.map((t) => [t, depth.get(t)])) : null);
    const sold = async (tsym, qty, px, id) => {
        const h = held.get(tsym);
        if (!h) return;
        const q = Math.min(qty, h.qty);
        realized += (px - h.avg) * q;
        if (px >= h.avg) wins++; else losses++;
        h.qty -= q;
        if (h.qty === 0) held.delete(tsym);
        await strategy.updateTrade({ tsym, broker, action: 'Sell', quantity: q, price: px, brokerOrderId: id });
    };
    const cancel = (book, tsym) => { for (const [id, o] of book) if (o.tsym === tsym) book.delete(id); return { filledQty: 0, cancelFailed: false }; };
    const client = {
        getPCR: async () => {
            if (PCR_FROM_OI) { let ce = 0, pe = 0; for (const [k, v] of oiLatest) { if (k.endsWith('_CE')) ce += v; else pe += v; } return ce > 0 && pe > 0 ? pe / ce : null; } let v = null; for (const r of pcr) { if (r.at > fakeNow) break; v = r.v; } return v; },
        resolveOptionContract: async (_u, p) => {
            const c = contracts.get(`${p.strike}_${p.right}`);
            if (!c) throw new Error(`no ticks for ${p.strike}${p.right}`);
            return c;
        },
        getOrderPrice: async (_u, p) => ({ price: price(p.token) }),
        getOptionLtp: async (_u, p) => price(p.token),
        placeLimitBuyBare: async (_u, tsym, token, qty, limit) => { const orderId = `B${++seq}`; buys.set(orderId, { tsym, token, qty, limit }); return { orderId }; },
        brokerPlaceLimitSellBare: async (_u, p) => { const orderId = `L${++seq}`; sells.set(orderId, { tsym: p.tradingSymbol, qty: p.quantity, limit: p.price }); return { orderId }; },
        attachProtection: async () => { throw new Error('no broker-side protection in the backtest'); },
        cancelProtection: async () => ({}),
        cancelRestingLimitBuys: async (_u, p) => cancel(buys, p.tradingSymbol),
        cancelRestingLimitSells: async (_u, p) => cancel(sells, p.tradingSymbol),
        getPendingSells: async (_u, _b, tsym) => [...sells.values()].filter((o) => o.tsym === tsym).map((o) => ({ quantity: o.qty, price: o.limit, stop: o.stop })),
        restStopSell: async (_u, p) => {
            const h = held.get(p.tradingSymbol);
            cancel(sells, p.tradingSymbol);
            if (h) sells.set(`X${++seq}`, { tsym: p.tradingSymbol, qty: h.qty, limit: p.price, stop: true });
            return { restingQuantity: h ? h.qty : 0, placedQuantity: h ? h.qty : 0 };
        },
        getOpenTrades: async () => [],
        stats: async () => ({}),
    };
    dist('processes/strategies/OrderClient').default.getInstance = () => client;
    const router = dist('processes/strategies/tokenRouter');
    router.watchTokenOnSource = () => {};
    router.unwatchTokenOnSource = () => {};
    dist('strategy/globalMaxProfitLatch').isGlobalMaxProfitLatched = async () => false;
    const Log = dist('util/Log').default;
    Log.log = (...a) => { if (VERBOSE) console.error(new FakeDate().toTimeString().slice(0, 8), ...a.map((x) => (x instanceof Error ? x.message : x))); };

    let i = 0, j = 0;
    while (i < nifty.length || j < options.length) {
        const n = nifty[i], o = options[j];
        if (o === undefined || (n !== undefined && n.at <= o.at)) {
            fakeNow = n.at;
            if (n.at >= nifty[0].at + WARMUP_MS) await (INDEX === 'NIFTY' ? strategy.processNiftyQuote : strategy.processSensexQuote).call(strategy, { ltp: n.ltp, token: INDEX, ltt: String(n.at / 1000), prevClose: n.ltp });
            await drain();
            i++;
            continue;
        }
        j++;
        fakeNow = o.at;
        const c = contracts.get(o.key);
        if (o.ltp > 0) latest.set(o.key, o.ltp);
        if (o.oi > 0) oiLatest.set(o.key, o.oi);
        if (o.tbq !== undefined && o.tsq !== undefined) depth.set(c.token, { tbq: o.tbq, tsq: o.tsq });
        for (const [id, b] of buys) {
            if (b.token !== c.token || !(o.ltp > 0 && o.ltp <= b.limit)) continue;
            buys.delete(id);
            const h = held.get(b.tsym) || { qty: 0, avg: 0, token: b.token };
            h.avg = (h.avg * h.qty + b.limit * b.qty) / (h.qty + b.qty);
            h.qty += b.qty;
            held.set(b.tsym, h);
            entries++;
            capital = Math.max(capital, [...held.values()].reduce((s, x) => s + x.qty * x.avg, 0));
            await strategy.updateTrade({ tsym: b.tsym, broker, action: 'Buy', quantity: b.qty, price: b.limit, brokerOrderId: id });
        }
        for (const [id, s] of sells) {
            if (s.tsym !== c.tsym || !(o.ltp >= s.limit)) continue;
            sells.delete(id);
            await sold(s.tsym, s.qty, s.limit, id);
        }
        const quote = { token: c.token, ltp: o.ltp, ltt: String(o.at / 1000) };
        if (strategy.canHandleOptionQuote(quote)) await strategy.processOptionQuote(quote);
        await drain();
    }
    let unrealized = 0;
    for (const h of held.values()) unrealized += (price(h.token) - h.avg) * h.qty;
    console.log(`RESULT net=${(realized + unrealized).toFixed(2)} trades=${entries} wins=${wins} losses=${losses} open=${Math.round(unrealized)} capital=${Math.round(capital)}`);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
