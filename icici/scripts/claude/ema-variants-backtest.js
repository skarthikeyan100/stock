// Six isolated EmaCrossover variants, run side by side in one streaming pass over each backup day: EMA 5/13 cross alone, or normSlope 0.2 alone, on 1 / 2 / 5-minute candles.
// The real EmaCrossoverStrategy does the entries and exits; only its signal function is swapped per variant (scratch copy of dist/).
// Each variant has its own userId, orders and positions; the market data is shared. The CSVs are read once, line by line.
// Exits: the variant's own signal, target / completeStop from settings, end of data. No day limits, no charges, no slippage.
// Run by ema-variants-backtest.sh: node ema-variants-backtest.js <backupsDir> <out.html>
const fs = require('fs'), path = require('path');
const dist = (m) => require(path.resolve('dist', m));
const [baseDir, OUT] = process.argv.slice(2);
const U = dist('tools/backtestCsvUtils');
const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [fakeNow])); }
    static now() { return fakeNow; }
}
const BASE = { fastEmaPeriod: 5, slowEmaPeriod: 13, atrPeriod: 14, slopeLookback: 3, minNormSlope: 0.2, decelRatio: 0.5, lastEntryTime: '15:00' };
const settings = dist('prism/ConfigService').default.getConfig().settings;
const START = String(settings.entryStartTime || '09:15');
const START_MIN = Number(START.split(':')[0]) * 60 + Number(START.split(':')[1]);

const sig = (action, normSlope, reason) => ({ action, normSlope, reason });
const slopeAt = (series, i, cfg) => (series.emaSlow[i] - series.emaSlow[i - cfg.slopeLookback]) / series.atr[i];
const SIGNALS = {
    // 5/13 cross only: enter on a fresh cross, exit on the opposite cross.
    cross: (candles, series, state, cfg) => {
        const i = candles.length - 1;
        const up = series.emaFast[i - 1] <= series.emaSlow[i - 1] && series.emaFast[i] > series.emaSlow[i];
        const down = series.emaFast[i - 1] >= series.emaSlow[i - 1] && series.emaFast[i] < series.emaSlow[i];
        if (state.inPosition) return (state.inPosition === 'LONG' ? down : up) ? sig('TIGHTEN_OR_EXIT', 0, 'opposite cross') : sig('HOLD', 0, 'hold');
        return up ? sig('ENTER_LONG', 0, 'cross up') : down ? sig('ENTER_SHORT', 0, 'cross down') : sig('NO_TRADE', 0, 'no cross');
    },
    // normSlope only: enter when it moves through +-minNormSlope, exit when it falls back inside minNormSlope * decelRatio.
    slope: (candles, series, state, cfg) => {
        const i = candles.length - 1, now = slopeAt(series, i, cfg), prev = slopeAt(series, i - 1, cfg), t = cfg.minNormSlope;
        if (!Number.isFinite(now) || !Number.isFinite(prev)) return sig('NO_TRADE', 0, 'warming up');
        if (state.inPosition) {
            const faded = state.inPosition === 'LONG' ? now < t * cfg.decelRatio : now > -t * cfg.decelRatio;
            return faded ? sig('TIGHTEN_OR_EXIT', now, 'slope faded') : sig('HOLD', now, 'hold');
        }
        if (now >= t && prev < t) return sig('ENTER_LONG', now, 'slope up');
        if (now <= -t && prev > -t) return sig('ENTER_SHORT', now, 'slope down');
        return sig('NO_TRADE', now, 'no threshold crossing');
    },
};
const VARIANTS = [];
for (const [kind, name] of [['cross', '5/13 EMA cross'], ['slope', 'normSlope 0.2']])
    for (const minutes of [1, 2, 5]) VARIANTS.push({ kind, minutes, name: `${name}, ${minutes} min` });

// Rows of a CSV, read in 1 MB pieces so a day is never held in memory.
function* lines(file) {
    const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(1 << 20);
    let rest = '', n;
    try {
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
            const parts = (rest + buf.toString('latin1', 0, n)).split('\n');
            rest = parts.pop();
            yield* parts;
        }
        if (rest) yield rest;
    } finally { fs.closeSync(fd); }
}

// NIFTY rows of a backup CSV as ticks. No field holds a comma, so a plain split is enough.
function* niftyRows(file) {
    let col = null;
    for (const line of lines(file)) {
        if (col && !line.includes('"NIFTY"')) continue;
        const f = line.trim().split(',').map((x) => (x[0] === '"' ? x.slice(1, -1) : x));
        if (!col) { col = Object.fromEntries(f.map((name, i) => [name, i])); continue; }
        if (f[col.index] !== 'NIFTY') continue;
        const t = { ltp: Number(f[col.ltp]), ltt: Number(f[col.ltt]) * 1000 };
        if (col.strike !== undefined) { t.strike = Number(f[col.strike]); t.optionType = f[col.optionType]; t.tsym = f[col.tsym]; }
        yield t;
    }
}

// The files are nearly in time order (a few rows 1 s late): hold rows back HOLD_MS and release them sorted, file order on a tie.
const HOLD_MS = 60000;
function* inTimeOrder(rows, file) {
    let pending = [], head = 0, newest = 0, released = 0;
    for (const t of rows) {
        if (t.ltt < released) throw new Error(`${file}: a row is more than ${HOLD_MS / 1000}s out of order`);
        let i = pending.length;
        while (i > head && pending[i - 1].ltt > t.ltt) i--;
        if (i === pending.length) pending.push(t); else pending.splice(i, 0, t);
        newest = Math.max(newest, t.ltt);
        while (head < pending.length && pending[head].ltt <= newest - HOLD_MS) { released = pending[head].ltt; yield pending[head++]; }
        if (head > 4096) { pending = pending.slice(head); head = 0; }
    }
    while (head < pending.length) yield pending[head++];
}

async function runDay(day, niftyFile, optionFile) {
    const niftyIt = inTimeOrder(niftyRows(niftyFile), niftyFile), optionIt = inTimeOrder(niftyRows(optionFile), optionFile);
    let n = niftyIt.next().value, o = optionIt.next().value;
    if (!n || !o) return null;
    const first = n.ltt;
    let last = n.ltt;
    fakeNow = n.ltt - 1000;
    global.Date = FakeDate;
    const configService = dist('prism/ConfigService').default;
    const { settingFor } = dist('prism/configVocabulary');
    const Strategy = dist('strategy/EmaCrossoverStrategy').default;
    const ReplayCandles = dist('tools/ReplayCandles').default;
    const config = configService.getConfig();
    const block = config.strategies.find((s) => s.type === 'EmaCrossoverStrategy');

    dist('lib/emaCrossover').evaluateNiftyEmaSlope = (candles, series, state, cfg) => SIGNALS[cfg.kind](candles, series, state, cfg);
    // MOCK_BROKER bypasses settings.entryStartTime; apply it as live would.
    dist('util/entryStart').isBeforeEntryStart = () => { const d = new FakeDate(); return d.getHours() * 60 + d.getMinutes() < START_MIN; };

    // Market data, shared by every variant. A contract is known from its first tick on.
    const latest = new Map(), dirMap = new Map(), byTsym = new Map();
    const price = (token) => latest.get(token.slice(4));
    const users = new Map();
    let seq = 0;

    const sell = async (ctx, tsym, qty, px, why) => {
        const h = ctx.held.get(tsym);
        if (!h) throw new Error(`nothing held of ${tsym}`);
        const q = Math.min(qty, h.qty);
        ctx.trades.push({ tsym, entryAt: h.at, exitAt: fakeNow, entry: h.avg, exit: px, qty: q, pnl: (px - h.avg) * q, why });
        h.qty -= q;
        if (h.qty === 0) ctx.held.delete(tsym);
        await ctx.strategy.updateTrade({ tsym, broker: ctx.broker, action: 'Sell', quantity: q, price: px, brokerOrderId: `S${++seq}` });
    };
    const cancel = (book, tsym) => { for (const [id, x] of book) if (x.tsym === tsym) book.delete(id); return { filledQty: 0, cancelFailed: false }; };
    // One client for all variants; every call carries the strategy's userId, which picks that variant's books.
    const client = {
        getPCR: async () => null,
        resolveOptionContract: async (_u, p) => {
            const c = dirMap.get(U.contractKey(p.strike, p.right));
            if (!c) throw new Error(`no ticks for ${p.strike}${p.right}`);
            return c;
        },
        getOrderPrice: async (_u, p) => ({ price: price(p.token) }),
        getOptionLtp: async (_u, p) => price(p.token),
        placeLimitBuyBare: async (u, tsym, token, qty, limit) => { const orderId = `B${++seq}`; users.get(u).buys.set(orderId, { tsym, token, qty, limit }); return { orderId }; },
        brokerPlaceLimitSellBare: async (u, p) => { const orderId = `L${++seq}`; users.get(u).sells.set(orderId, { tsym: p.tradingSymbol, qty: p.quantity, limit: p.price }); return { orderId }; },
        attachProtection: async () => { throw new Error('no broker-side protection in the backtest'); },
        cancelProtection: async () => ({}),
        cancelRestingLimitBuys: async (u, p) => cancel(users.get(u).buys, p.tradingSymbol),
        cancelRestingLimitSells: async (u, p) => cancel(users.get(u).sells, p.tradingSymbol),
        chunkedSquareOff: async (u, p) => { const ctx = users.get(u); await sell(ctx, p.tradingSymbol, p.quantity, price(byTsym.get(p.tradingSymbol).token), ctx.closeWhy.get(p.tradingSymbol) || 'market close'); return { quantity: p.quantity }; },
        getOpenTrades: async () => [],
        stats: async () => ({}),
    };
    dist('processes/strategies/OrderClient').default.getInstance = () => client;
    const router = dist('processes/strategies/tokenRouter');
    router.watchTokenOnSource = () => {}; router.unwatchTokenOnSource = () => {};
    dist('strategy/globalMaxProfitLatch').isGlobalMaxProfitLatched = async () => false;
    const Log = dist('util/Log').default;
    Log.log = (...a) => {
        const m = a.map((x) => (x instanceof Error ? x.message : typeof x === 'object' ? JSON.stringify(x) : x)).join(' ');
        if (!m.includes('ALERT')) return;
        for (const [u, ctx] of users) if (m.includes(`:${u}]`)) ctx.alerts.push(`${new FakeDate().toTimeString().slice(0, 8)} ${m}`);
    };

    Strategy.processStartedAt = require('moment')();
    const all = VARIANTS.map((variant, k) => {
        const userId = `EmaCrossover-V${k + 1}`;
        const cfg = { ...block, userId, enabled: true, ...BASE, candleMinutes: variant.minutes };
        const broker = String((cfg.brokers && cfg.brokers[0]) || 'kite');
        cfg.brokers = [broker];
        const strategy = new Strategy(userId);
        const rc = new ReplayCandles();
        strategy.candleSource = rc;
        const handle = strategy.processNiftyQuote.bind(strategy);
        strategy.processNiftyQuote = (q) => { rc.record(Number(q.ltp), Number(q.ltt)); return handle(q); };
        const onClosed = strategy.onCandleClosed.bind(strategy);
        strategy.onCandleClosed = (candles, start, label, params, ltp) => onClosed(candles, start, label, { ...params, kind: variant.kind }, ltp);
        strategy.enabled = true; strategy.stateLoaded = true;
        strategy.cfg = () => cfg;
        strategy.setting = (key) => settingFor(cfg, config.settings, key);
        const stateFile = path.resolve(`.${userId}.backtest.json`);
        strategy.stateFile = () => stateFile;
        fs.rmSync(stateFile, { force: true });
        const ctx = { strategy, broker, stateFile, buys: new Map(), sells: new Map(), held: new Map(), closeWhy: new Map(), trades: [], alerts: [] };
        // A stop loss and a signal exit both go out as the same market close: remember why the strategy asked for it.
        const closeLeg = strategy.closeLeg.bind(strategy);
        strategy.closeLeg = (leg, why) => { ctx.closeWhy.set(leg.tsym, why); return closeLeg(leg, why); };
        // Backup symbols read ...C25750 / ...P25650, but the strategy tells CE from PE by a CE/PE suffix (as Kite symbols have):
        // take the right from the contract instead, or it never sees its own position and no signal exit fires.
        strategy.position = () => {
            const held = strategy.legs().filter((l) => strategy.isActive(l)).map((l) => byTsym.get(l.tsym).optionType);
            return held.includes('CE') ? 'LONG' : held.includes('PE') ? 'SHORT' : null;
        };
        users.set(userId, ctx);
        return ctx;
    });

    while (n || o) {
        if (!o || (n && n.ltt <= o.ltt)) {
            const tick = n;
            n = niftyIt.next().value;
            fakeNow = last = tick.ltt;
            for (const ctx of all) await ctx.strategy.processNiftyQuote({ ltp: tick.ltp, token: 'NIFTY', ltt: String(tick.ltt / 1000), prevClose: tick.ltp });
            continue;
        }
        const tick = o;
        o = optionIt.next().value;
        fakeNow = tick.ltt;
        const key = U.contractKey(tick.strike, tick.optionType);
        let c = dirMap.get(key);
        if (!c) {
            c = { token: `OPT_${key}`, tsym: tick.tsym, strike: tick.strike, optionType: tick.optionType, exchange: 'NFO' };
            dirMap.set(key, c);
            byTsym.set(c.tsym, c);
        }
        if (c.tsym !== tick.tsym) continue;
        if (tick.ltp > 0) latest.set(key, tick.ltp);
        for (const ctx of all) {
            for (const [id, b] of ctx.buys) {
                if (b.token !== c.token || !(tick.ltp > 0 && tick.ltp <= b.limit)) continue;
                ctx.buys.delete(id);
                const h = ctx.held.get(b.tsym) || { qty: 0, avg: 0, token: b.token, at: fakeNow };
                h.avg = (h.avg * h.qty + b.limit * b.qty) / (h.qty + b.qty); h.qty += b.qty;
                ctx.held.set(b.tsym, h);
                await ctx.strategy.updateTrade({ tsym: b.tsym, broker: ctx.broker, action: 'Buy', quantity: b.qty, price: b.limit, brokerOrderId: id });
            }
            for (const [id, s] of ctx.sells) {
                if (s.tsym !== c.tsym || !(tick.ltp >= s.limit)) continue;
                ctx.sells.delete(id);
                const h = ctx.held.get(s.tsym);
                if (h) { ctx.trades.push({ tsym: s.tsym, entryAt: h.at, exitAt: fakeNow, entry: h.avg, exit: s.limit, qty: s.qty, pnl: (s.limit - h.avg) * s.qty, why: 'target' }); h.qty -= s.qty; if (h.qty <= 0) ctx.held.delete(s.tsym); }
                await ctx.strategy.updateTrade({ tsym: s.tsym, broker: ctx.broker, action: 'Sell', quantity: s.qty, price: s.limit, brokerOrderId: id });
            }
            const quote = { token: c.token, ltp: tick.ltp, ltt: String(tick.ltt / 1000) };
            if (ctx.strategy.canHandleOptionQuote(quote)) await ctx.strategy.processOptionQuote(quote);
        }
    }
    // Anything still held when the stored ticks end is closed at its last price.
    for (const ctx of all) {
        for (const t of [...ctx.held.keys()]) { const h = ctx.held.get(t); ctx.sells.clear(); await sell(ctx, t, h.qty, price(h.token), 'end of data'); }
        fs.rmSync(ctx.stateFile, { force: true });
    }
    global.Date = RealDate;
    return { from: first, to: last, variants: all.map((ctx) => ({ day, trades: ctx.trades, alerts: ctx.alerts })) };
}

const ist = (t) => new RealDate(t + 19800000).toISOString().slice(11, 19);
const rs = (v) => `<td class="${v > 0 ? 'p' : v < 0 ? 'n' : ''}">${Math.round(v).toLocaleString('en-IN')}</td>`;
// Signal exits carry the signal's reason followed by the candle, e.g. "opposite cross (10:35-10:40)".
const kindOf = (why) => (why === 'target' || why === 'stop loss' ? why : /^(opposite cross|slope faded)/.test(why) ? 'signal' : 'other');
const sum = (a) => a.reduce((s, x) => s + x.pnl, 0);
const table = (head, rows) => `<div class="w"><table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.join('')}</table></div>`;

async function main() {
    const MONTH = { Nov: 11, Dec: 12 };
    const key = (d) => MONTH[d.slice(0, 3)] * 100 + Number(d.slice(4));
    const folders = U.discoverDayFolders(baseDir).sort((a, b) => key(a.day) - key(b.day));
    const days = [], results = VARIANTS.map(() => []);
    for (const d of folders) {
        const t0 = process.hrtime.bigint();
        const out = await runDay(d.day, d.niftyFile, d.optionFile);
        if (!out) { console.log(`${d.day}: no ticks - skipped`); continue; }
        days.push({ day: d.day, from: ist(out.from), to: ist(out.to) });
        out.variants.forEach((r, v) => {
            results[v].push(r);
            console.log(`${d.day} ${VARIANTS[v].name}: trades=${r.trades.length} pnl=${sum(r.trades).toFixed(0)} alerts=${r.alerts.length}`);
        });
        console.log(`${d.day} done in ${(Number(process.hrtime.bigint() - t0) / 1e9).toFixed(1)}s, rss ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`);
    }
    const summary = VARIANTS.map((v, k) => {
        const trades = results[k].flatMap((r) => r.trades), daily = results[k].map((r) => sum(r.trades));
        let run = 0, peak = 0, dd = 0;
        for (const t of trades) { run += t.pnl; peak = Math.max(peak, run); dd = Math.max(dd, peak - run); }
        const by = (w) => trades.filter((t) => kindOf(t.why) === w).length;
        const wins = trades.filter((t) => t.pnl > 0).length, total = sum(trades);
        console.log(`SUMMARY ${v.name}: trades=${trades.length} wins=${wins} total=${total.toFixed(0)} dd=${dd.toFixed(0)} greenDays=${daily.filter((x) => x > 0).length}/${daily.length}`);
        return `<tr><td>${v.name}</td><td>${trades.length}</td><td>${trades.length ? (100 * wins / trades.length).toFixed(1) : '-'}%</td>${rs(total)}<td>${trades.length ? (total / trades.length).toFixed(0) : '-'}</td><td>${daily.filter((x) => x > 0).length} / ${daily.length}</td>${rs(Math.max(...daily))}${rs(Math.min(...daily))}<td>${Math.round(dd).toLocaleString('en-IN')}</td><td>${by('target')}</td><td>${by('stop loss')}</td><td>${by('signal')}</td><td>${by('other')}</td></tr>`;
    });
    const dayRows = days.map((d, x) => `<tr><td>${d.day}</td><td>${d.from} - ${d.to}</td>${results.map((r) => `${rs(sum(r[x].trades))}<td>${r[x].trades.length}</td>`).join('')}</tr>`);
    const details = VARIANTS.map((v, k) => {
        const rows = results[k].flatMap((r) => { let c = 0; return r.trades.slice().sort((a, b) => a.entryAt - b.entryAt).map((t) => { c += t.pnl; return `<tr><td>${r.day}</td><td>${t.tsym}</td><td>${ist(t.entryAt)}</td><td>${t.entry.toFixed(2)}</td><td>${ist(t.exitAt)}</td><td>${t.exit.toFixed(2)}</td><td>${t.qty}</td>${rs(t.pnl)}${rs(c)}<td>${t.why}</td></tr>`; }); });
        return `<details><summary>${v.name}</summary>${table(['Day', 'Contract', 'Buy time', 'Buy', 'Sell time', 'Sell', 'Qty', 'P&L', 'Day running', 'Exit'], rows)}</details>`;
    });
    fs.writeFileSync(OUT, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>EMA crossover variants backtest</title><style>
body{font:14px system-ui,sans-serif;margin:24px;color:#1a1a1a}table{border-collapse:collapse;margin:8px 0 20px}th,td{border:1px solid #ccc;padding:4px 8px;text-align:right}th{background:#f2f2f2}td:first-child,th:first-child{text-align:left}.p{color:#0a7a2f}.n{color:#b3261e}.w{overflow-x:auto}summary{cursor:pointer;margin:8px 0;font-weight:600}</style></head><body>
<h1>EMA crossover variants: ${days.length} backup days (${days[0].day} to ${days[days.length - 1].day})</h1>
<p>Each variant runs alone. P&L is gross rupees for 1 lot (65): <b>no brokerage, taxes or slippage</b>.</p>
<h2>Summary</h2>${table(['Variant', 'Trades', 'Win %', 'Gross P&L', 'Per trade', 'Green days', 'Best day', 'Worst day', 'Max drawdown', 'Target exits', 'Stop exits', 'Signal exits', 'Other (end of day / data)'], summary)}
<p><b>Cheap expiry options:</b> when the buy fills below ${settings.completeStop} points, the strategy cannot place its exit (the stop would be below zero). Such a trade has no target or stop and leaves only on the signal or end of day. Affected trades: ${results.map((r, k) => `${VARIANTS[k].name}: ${r.flatMap((d) => d.trades).filter((t) => t.entry <= settings.completeStop).length}`).join('; ')}.</p>
<h2>By day (P&L, trades)</h2>${table(['Day', 'NIFTY ticks', ...VARIANTS.flatMap((v) => [v.name, 'n'])], dayRows)}
<h2>Trades</h2>${details.join('')}
<h2>Rules used</h2><ul>
<li><b>5/13 EMA cross:</b> buy ATM CE on a fresh cross up, ATM PE on a cross down, no slope filter; signal exit on the opposite cross.</li>
<li><b>normSlope 0.2:</b> (13 EMA now - 13 EMA 3 candles ago) / ATR(14). Buy CE when it moves up through +0.2, PE when it moves down through -0.2, no cross needed; signal exit when it falls back inside 0.1.</li>
<li>Both: target +${settings.target}, stop -${settings.completeStop} option points (settings), no entry before ${START} or from 15:00, one position at a time, 16-candle warm-up from 09:15. No day max profit or max loss.</li>
<li>Fills: limit buy at the last price, filled on a later tick at or below it (5 minute entry timeout); target fills at its limit; other exits at the last price.</li></ul></body></html>`);
    console.log('wrote ' + OUT);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
