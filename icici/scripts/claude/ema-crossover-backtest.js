// Replays EmaCrossoverStrategy over the backup days with a mock broker, plus a backtest-level day max profit / max loss.
// Run from a directory holding a copy of dist/ and config.yml (ema-crossover-backtest.sh does), MOCK_BROKER=true, CONFIG_PATH set.
// Usage: node ema-crossover-backtest.js <backupsDir> <maxProfit> <maxLoss> [Dec-18,Dec-17] [--verbose]
// Fill model: buy limit at the best-bid proxy (last price), fills on a later tick at or below it; resting sell fills at its limit; market
// closes at the last price; no slippage. Candles are 1-minute bars built from the NIFTY ticks (tools/ReplayCandles).
// Day limits (the strategy has no maxLoss of its own; the platform's maxProfit is a separate monitor): after every tick, day P&L (realized +
// unrealized) >= +maxProfit or <= -maxLoss closes the open position at the last price, cancels a resting entry and blocks further entries.
const fs = require('fs'), path = require('path');
const dist = (m) => require(path.resolve('dist', m));
const [baseDir, MAX_PROFIT, MAX_LOSS, daysArg] = process.argv.slice(2).map((v, i) => (i === 1 || i === 2 ? Number(v) : v));
const VERBOSE = process.argv.includes('--verbose');
const U = dist('tools/backtestCsvUtils');
const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [fakeNow])); }
    static now() { return fakeNow; }
}

async function runDay(day, niftyFile, optionFile, pcrFile) {
    const nifty = U.loadNiftyTicks(niftyFile), options = U.loadNiftyOptionTicks(optionFile);
    const pcr = U.loadPcr(pcrFile);
    const dirMap = U.buildContractDirectory(options);
    fakeNow = nifty[0].ltt - 1000;
    global.Date = FakeDate;
    const configService = dist('prism/ConfigService').default;
    const { settingFor } = dist('prism/configVocabulary');
    const Strategy = dist('strategy/EmaCrossoverStrategy').default;
    const config = configService.getConfig();
    const block = config.strategies.find((s) => s.type === 'EmaCrossoverStrategy');
    const cfg = { ...block, userId: 'EmaCrossover-Backtest', enabled: true };
    if (process.env.EMA_SET) Object.assign(cfg, JSON.parse(process.env.EMA_SET)); // e.g. EMA_SET='{"fastEmaPeriod":9,"slowEmaPeriod":21}'
    const broker = String((cfg.brokers && cfg.brokers[0]) || 'kite');
    cfg.brokers = [broker];
    Strategy.processStartedAt = require('moment')();
    const strategy = new Strategy(cfg.userId);
    const ReplayCandles = dist('tools/ReplayCandles').default;
    const rc = new ReplayCandles();
    strategy.candleSource = rc;
    const handle = strategy.processNiftyQuote.bind(strategy);
    strategy.processNiftyQuote = (q) => { rc.record(Number(q.ltp), Number(q.ltt)); return handle(q); };
    strategy.enabled = true; strategy.stateLoaded = true;
    strategy.cfg = () => cfg;
    strategy.setting = (k) => settingFor(cfg, config.settings, k);
    const stateFile = path.resolve('.EmaCrossover.backtest.json');
    strategy.stateFile = () => stateFile;
    fs.rmSync(stateFile, { force: true });

    const latest = new Map(), buys = new Map(), sells = new Map(), held = new Map();
    const trades = [];
    let realized = 0, seq = 0, blocked = null;
    const price = (token) => latest.get(token.slice(4));
    const contractByTsym = (t) => [...dirMap.values()].find((c) => c.tsym === t);
    const sell = async (tsym, qty, px, why) => {
        const h = held.get(tsym);
        if (!h) throw new Error(`nothing held of ${tsym}`);
        const q = Math.min(qty, h.qty);
        realized += (px - h.avg) * q;
        trades.push({ tsym, entryAt: h.at, exitAt: fakeNow, entry: h.avg, exit: px, qty: q, pnl: (px - h.avg) * q, why });
        h.qty -= q;
        if (h.qty === 0) held.delete(tsym);
        await strategy.updateTrade({ tsym, broker, action: 'Sell', quantity: q, price: px, brokerOrderId: `S${++seq}` });
    };
    const cancel = (book, tsym) => { for (const [id, o] of book) if (o.tsym === tsym) book.delete(id); return { filledQty: 0, cancelFailed: false }; };
    const pcrAt = () => { let v = null; for (const r of pcr) { if (r.at > fakeNow) break; v = r.pcr; } return v; };
    const client = {
        getPCR: async () => pcrAt(),
        resolveOptionContract: async (_u, p) => {
            const c = dirMap.get(U.contractKey(p.strike, p.right));
            if (!c) throw new Error(`no ticks for ${p.strike}${p.right}`);
            return c;
        },
        getOrderPrice: async (_u, p) => ({ price: price(p.token) }),
        getOptionLtp: async (_u, p) => price(p.token),
        placeLimitBuyBare: async (_u, tsym, token, qty, limit) => {
            if (blocked) throw new Error('entries blocked by the day limit');
            const orderId = `B${++seq}`; buys.set(orderId, { tsym, token, qty, limit, at: fakeNow }); return { orderId };
        },
        brokerPlaceLimitSellBare: async (_u, p) => { const orderId = `L${++seq}`; sells.set(orderId, { tsym: p.tradingSymbol, qty: p.quantity, limit: p.price }); return { orderId }; },
        attachProtection: async () => { throw new Error('no broker-side protection in the backtest'); },
        cancelProtection: async () => ({}),
        cancelRestingLimitBuys: async (_u, p) => cancel(buys, p.tradingSymbol),
        cancelRestingLimitSells: async (_u, p) => cancel(sells, p.tradingSymbol),
        chunkedSquareOff: async (_u, p) => { await sell(p.tradingSymbol, p.quantity, price(contractByTsym(p.tradingSymbol).token), 'market close'); return { quantity: p.quantity }; },
        getOpenTrades: async () => [],
        stats: async () => ({}),
    };
    dist('processes/strategies/OrderClient').default.getInstance = () => client;
    const router = dist('processes/strategies/tokenRouter');
    router.watchTokenOnSource = () => {}; router.unwatchTokenOnSource = () => {};
    dist('strategy/globalMaxProfitLatch').isGlobalMaxProfitLatched = async () => false;
    const Log = dist('util/Log').default;
    const lines = [];
    Log.log = (...a) => { const m = a.map((x) => (x instanceof Error ? x.message : typeof x === 'object' ? JSON.stringify(x) : x)).join(' '); lines.push(`${new FakeDate().toTimeString().slice(0, 8)} ${m}`); };

    const dayPnl = () => { let u = 0; for (const h of held.values()) u += (price(h.token) - h.avg) * h.qty; return realized + u; };
    let maxOpen = 0, i = 0, j = 0;
    while (i < nifty.length || j < options.length) {
        const n = nifty[i], o = options[j];
        if (o === undefined || (n !== undefined && n.ltt <= o.ltt)) {
            fakeNow = n.ltt;
            await strategy.processNiftyQuote({ ltp: n.ltp, token: 'NIFTY', ltt: String(n.ltt / 1000), prevClose: n.ltp });
            i++; continue;
        }
        j++;
        fakeNow = o.ltt;
        const key = U.contractKey(o.strike, o.optionType), c = dirMap.get(key);
        if (!c || c.tsym !== o.tsym) continue;
        if (o.ltp > 0) latest.set(key, o.ltp);
        for (const [id, b] of buys) {
            if (b.token !== c.token || !(o.ltp > 0 && o.ltp <= b.limit)) continue;
            buys.delete(id);
            const h = held.get(b.tsym) || { qty: 0, avg: 0, token: b.token, at: fakeNow };
            h.avg = (h.avg * h.qty + b.limit * b.qty) / (h.qty + b.qty); h.qty += b.qty;
            held.set(b.tsym, h);
            maxOpen = Math.max(maxOpen, [...held.values()].reduce((s, x) => s + x.qty * x.avg, 0));
            await strategy.updateTrade({ tsym: b.tsym, broker, action: 'Buy', quantity: b.qty, price: b.limit, brokerOrderId: id });
        }
        for (const [id, s] of sells) {
            if (s.tsym !== c.tsym || !(o.ltp >= s.limit)) continue;
            sells.delete(id);
            const h = held.get(s.tsym);
            if (h) { realized += (s.limit - h.avg) * s.qty; trades.push({ tsym: s.tsym, entryAt: h.at, exitAt: fakeNow, entry: h.avg, exit: s.limit, qty: s.qty, pnl: (s.limit - h.avg) * s.qty, why: 'target' }); h.qty -= s.qty; if (h.qty <= 0) held.delete(s.tsym); }
            await strategy.updateTrade({ tsym: s.tsym, broker, action: 'Sell', quantity: s.qty, price: s.limit, brokerOrderId: id });
        }
        const quote = { token: c.token, ltp: o.ltp, ltt: String(o.ltt / 1000) };
        if (strategy.canHandleOptionQuote(quote)) await strategy.processOptionQuote(quote);
        if (!blocked) {
            const p = dayPnl();
            if (p >= MAX_PROFIT || p <= -MAX_LOSS) {
                blocked = p >= MAX_PROFIT ? `max profit (${p.toFixed(0)})` : `max loss (${p.toFixed(0)})`;
                for (const t of [...held.keys()]) { const h = held.get(t); for (const [id, s] of sells) if (s.tsym === t) sells.delete(id); await sell(t, h.qty, price(h.token), blocked); }
                buys.clear();
                strategy.enabled = false;
            }
        }
    }
    let unrealized = 0;
    for (const h of held.values()) unrealized += (price(h.token) - h.avg) * h.qty;
    global.Date = RealDate;
    fs.rmSync(stateFile, { force: true });
    return { day, trades, realized, unrealized, blocked, maxOpen, lines, open: [...held.entries()].map(([t, h]) => `${t} qty=${h.qty} avg=${h.avg.toFixed(2)}`) };
}

async function main() {
    const only = (daysArg || '').split(',').filter(Boolean);
    let tot = 0;
    for (const d of U.discoverDayFolders(baseDir)) {
        if (only.length && !only.includes(d.day)) continue;
        const pcrFile = path.join(path.dirname(d.niftyFile), 'Pcr.csv');
        const r = await runDay(d.day, d.niftyFile, d.optionFile, pcrFile);
        const hhmm = (t) => new RealDate(t + 19800000).toISOString().slice(11, 16);
        console.log(`\n== ${r.day}: trades=${r.trades.length} realized=${r.realized.toFixed(0)} unrealized=${r.unrealized.toFixed(0)} net=${(r.realized + r.unrealized).toFixed(0)} maxOpenCost=${Math.round(r.maxOpen)}${r.blocked ? ` LIMIT: ${r.blocked}` : ''}`);
        for (const t of r.trades) console.log(`   ${t.tsym.padEnd(20)} ${hhmm(t.entryAt)} ${t.entry.toFixed(2).padStart(8)} -> ${hhmm(t.exitAt)} ${t.exit.toFixed(2).padStart(8)} qty=${t.qty} pnl=${t.pnl.toFixed(0).padStart(6)} (${t.why})`);
        for (const o of r.open) console.log(`   OPEN ${o}`);
        if (VERBOSE) for (const l of r.lines) console.log('     ' + l);
        tot += r.realized + r.unrealized;
    }
    console.log(`\nTOTAL net=${tot.toFixed(0)} (maxProfit ${MAX_PROFIT}, maxLoss ${MAX_LOSS})`);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
