// Replays one day (or section) through the real OptimizedTradeStrategy or MomentumAtFixedTimeStrategy with a mock broker.
// Run from a directory holding a copy of dist/ (section-backtest.js does), with MOCK_BROKER=true and CONFIG_PATH set.
// Usage: node section-limitentry-backtest.js <OptimizedTrade|MomentumAtFixedTime> <csvDir> [--verbose] [--requirePcr]
// --requirePcr (a what-if, not live behaviour): the order-book side must also match PCR (> 1 = PE, else CE).
// Fill model: buy limit at the LTP, fills on a later tick at or below it; resting sell fills at its limit; market closes at the
// LTP; order-book surplus is the contract's latest stored tbq/tsq. Open positions are marked at the last tick. No slippage.
const fs = require('fs'), path = require('path');
const { parse } = require('csv-parse/sync');
const dist = (m) => require(path.resolve('dist', m));
const [name, csv] = process.argv.slice(2);
const VERBOSE = process.argv.includes('--verbose');
const REQUIRE_PCR = process.argv.includes('--requirePcr');

const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [fakeNow])); }
    static now() { return fakeNow; }
}
const read = (f) => parse(fs.readFileSync(path.join(csv, f), 'utf8'), { columns: true, skip_empty_lines: true });
const numOrUndef = (v) => (v === '' || v === undefined ? undefined : Number(v));

async function main() {
    const nifty = read('Quote.csv').filter((r) => r.index === 'NIFTY').map((r) => ({ ltp: Number(r.ltp), at: Number(r.ltt) * 1000 })).sort((a, b) => a.at - b.at);
    const options = read('OptionQuote.csv').filter((r) => r.index === 'NIFTY')
        .map((r) => ({ key: `${r.strike}_${r.optionType}`, tsym: r.tsym, ltp: Number(r.ltp), at: Number(r.ltt) * 1000, tbq: numOrUndef(r.tbq), tsq: numOrUndef(r.tsq) }))
        .sort((a, b) => a.at - b.at);
    const pcr = read('Pcr.csv').filter((r) => r.index === 'NIFTY' && r.pcr !== '')
        .map((r) => ({ at: RealDate.parse(r.fetchedAt.replace(' ', 'T') + '+05:30'), v: Number(r.pcr) })).sort((a, b) => a.at - b.at);
    const contracts = new Map();
    for (const o of options) if (!contracts.has(o.key)) contracts.set(o.key, { tsym: o.tsym, token: `OPT_${o.key}`, exchange: 'NFO' });

    fakeNow = nifty[0].at - 1000;
    global.Date = FakeDate;
    const configService = dist('prism/ConfigService').default;
    const { settingFor } = dist('prism/configVocabulary');
    const Strategy = dist(`strategy/${name}Strategy`).default;
    const config = configService.getConfig();
    const block = config.strategies.find((s) => s.type === `${name}Strategy`);
    const cfg = { ...block, userId: `${name}-Backtest`, enabled: true };
    const broker = String((cfg.brokers && cfg.brokers[0]) || 'kite');
    cfg.brokers = [broker];
    Strategy.processStartedAt = require('moment')();
    const strategy = new Strategy(cfg.userId);
    if (name === 'OptimizedTrade') { const ReplayCandles = dist('tools/ReplayCandles').default; new ReplayCandles().attach(strategy); }
    strategy.enabled = true;
    strategy.stateLoaded = true;
    strategy.cfg = () => cfg;
    strategy.setting = (k) => settingFor(cfg, config.settings, k);
    const stateFile = path.resolve(`.${name}.section-backtest.json`);
    strategy.stateFile = () => stateFile;
    fs.rmSync(stateFile, { force: true });

    const latest = new Map(), depth = new Map(), buys = new Map(), sells = new Map(), held = new Map();
    let realized = 0, seq = 0, entries = 0, capital = 0;
    const price = (token) => latest.get(token.slice(4));
    const tokenOf = (tsym) => [...contracts.values()].find((c) => c.tsym === tsym).token;
    let pcrRefused = 0;
    strategy.momentum.readDepth = async (_s, tokens) => {
        if (!tokens.every((t) => depth.has(t))) return null;
        const read = new Map(tokens.map((t) => [t, depth.get(t)]));
        if (REQUIRE_PCR) {
            const surplus = (side) => { const d = read.get(tokens.find((t) => t.endsWith(`_${side}`))); return d.tbq - d.tsq; };
            const bookSide = surplus('CE') > surplus('PE') ? 'CE' : 'PE';
            const v = await client.getPCR();
            // Refused slots look like "no depth" to the strategy: no trade, and the slot is used up as in any other skip.
            if (v === null || bookSide !== (v > 1 ? 'PE' : 'CE')) { pcrRefused++; return null; }
        }
        return read;
    };
    const sell = async (tsym, qty, px) => {
        const h = held.get(tsym);
        if (!h) throw new Error(`nothing held of ${tsym}`);
        const q = Math.min(qty, h.qty);
        realized += (px - h.avg) * q;
        h.qty -= q;
        if (h.qty === 0) held.delete(tsym);
        await strategy.updateTrade({ tsym, broker, action: 'Sell', quantity: q, price: px, brokerOrderId: `S${++seq}` });
    };
    const cancel = (book, tsym) => { for (const [id, o] of book) if (o.tsym === tsym) book.delete(id); return { filledQty: 0, cancelFailed: false }; };
    const client = {
        getPCR: async () => { let v = null; for (const r of pcr) { if (r.at > fakeNow) break; v = r.v; } return v; },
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
        chunkedSquareOff: async (_u, p) => { await sell(p.tradingSymbol, p.quantity, price(tokenOf(p.tradingSymbol))); return { quantity: p.quantity }; },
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
            await strategy.processNiftyQuote({ ltp: n.ltp, token: 'NIFTY', ltt: String(n.at / 1000), prevClose: n.ltp });
            i++;
            continue;
        }
        j++;
        fakeNow = o.at;
        const c = contracts.get(o.key);
        if (o.ltp > 0) latest.set(o.key, o.ltp);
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
            await strategy.updateTrade({ tsym: s.tsym, broker, action: 'Sell', quantity: s.qty, price: s.limit, brokerOrderId: id });
            const h = held.get(s.tsym);
            if (h) { realized += (s.limit - h.avg) * s.qty; h.qty -= s.qty; if (h.qty <= 0) held.delete(s.tsym); }
        }
        const quote = { token: c.token, ltp: o.ltp, ltt: String(o.at / 1000) };
        if (strategy.canHandleOptionQuote(quote)) await strategy.processOptionQuote(quote);
    }
    let unrealized = 0;
    for (const h of held.values()) unrealized += (price(h.token) - h.avg) * h.qty;
    console.log(`RESULT net=${(realized + unrealized).toFixed(2)} trades=${entries} capital=${Math.round(capital)} pcrRefused=${pcrRefused}`);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
