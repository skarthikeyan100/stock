// Isolated EmaCrossover variants (see VARIANTS), run side by side in one streaming pass over each backup day: an EMA cross alone, or normSlope alone.
// The real EmaCrossoverStrategy does the entries and exits; only its signal function is swapped per variant (scratch copy of dist/).
// The pass over the ticks, the mock broker and the fills are in streaming-backtest.js.
// Exits: the variant's own signal, target / completeStop from settings, end of data. No day limits, no charges, no slippage.
// Run by ema-variants-backtest.sh: node ema-variants-backtest.js <backupsDir> <out.html>
const fs = require('fs'), path = require('path');
const dist = (m) => require(path.resolve('dist', m));
const [baseDir, OUT] = process.argv.slice(2);
const U = dist('tools/backtestCsvUtils');
const RealDate = Date;
const { runDay } = require('./streaming-backtest');
const BASE = { fastEmaPeriod: 5, slowEmaPeriod: 13, atrPeriod: 14, slopeLookback: 3, minNormSlope: 0.2, decelRatio: 0.5, lastEntryTime: '15:00' };
const settings = dist('prism/ConfigService').default.getConfig().settings;
const START = String(settings.entryStartTime || '09:15');
const START_MIN = Number(START.split(':')[0]) * 60 + Number(START.split(':')[1]);

const sig = (action, normSlope, reason) => ({ action, normSlope, reason });
const slopeAt = (series, i, cfg) => (series.emaSlow[i] - series.emaSlow[i - cfg.slopeLookback]) / series.atr[i];
const SIGNALS = {
    // Cross only: enter on a fresh cross, exit on the opposite cross.
    cross: (candles, series, state, cfg) => {
        const i = candles.length - 1;
        const up = series.emaFast[i - 1] <= series.emaSlow[i - 1] && series.emaFast[i] > series.emaSlow[i];
        const down = series.emaFast[i - 1] >= series.emaSlow[i - 1] && series.emaFast[i] < series.emaSlow[i];
        if (state.inPosition) return (state.inPosition === 'LONG' ? down : up) ? sig('TIGHTEN_OR_EXIT', 0, 'opposite cross') : sig('HOLD', 0, 'hold');
        return up ? sig('ENTER_LONG', 0, 'cross up') : down ? sig('ENTER_SHORT', 0, 'cross down') : sig('NO_TRADE', 0, 'no cross');
    },
    // Both agree: 9 EMA above the 21 EMA AND the slow (50) EMA's normSlope >= minNormSlope (mirrored for short). Enter on the candle where they
    // first agree, exit when either stops agreeing (9 EMA back across the 21, or the slope inside minNormSlope * decelRatio).
    both: (candles, series, state, cfg) => {
        const i = candles.length - 1, t = cfg.minNormSlope;
        const mid = dist('lib/emaCrossover').buildSeries(candles, { ...cfg, slowEmaPeriod: 21 }).emaSlow;
        const dirAt = (k) => {
            const slope = slopeAt(series, k, cfg);
            return series.emaFast[k] > mid[k] && slope >= t ? 1 : series.emaFast[k] < mid[k] && slope <= -t ? -1 : 0;
        };
        const slope = slopeAt(series, i, cfg);
        if (state.inPosition) {
            const long = state.inPosition === 'LONG';
            const gone = long ? series.emaFast[i] < mid[i] || slope < t * cfg.decelRatio : series.emaFast[i] > mid[i] || slope > -t * cfg.decelRatio;
            return gone ? sig('TIGHTEN_OR_EXIT', slope, 'no longer agree') : sig('HOLD', slope, 'hold');
        }
        const now = dirAt(i), prev = dirAt(i - 1);
        if (now === 0 || now === prev) return sig('NO_TRADE', slope, 'no new agreement');
        return sig(now > 0 ? 'ENTER_LONG' : 'ENTER_SHORT', slope, 'both agree');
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
for (const [kind, name, periods, sizes, extra] of [
    ['cross', '9/21 EMA cross', '9/21', [1, 3, 5], { fastEmaPeriod: 9, slowEmaPeriod: 21 }],
    ['slope', 'normSlope 0.05 (50 EMA)', '50', [1, 2, 3], { slowEmaPeriod: 50, minNormSlope: 0.05 }],
    ['both', '9/21 cross + normSlope 0.05 (50 EMA)', '', [3], { fastEmaPeriod: 9, slowEmaPeriod: 50, minNormSlope: 0.05 }],
]) for (const minutes of sizes) VARIANTS.push({ kind, minutes, extra, name: `${name}, ${minutes} min` });

// EMA_TARGET / EMA_STOP (option points) override settings.target / completeStop; EMA_ONLY ("9/21 EMA cross, 3 min;...") picks variants.
const TARGET = Number(process.env.EMA_TARGET || settings.target), STOP = Number(process.env.EMA_STOP || settings.completeStop);
if (process.env.EMA_ONLY) {
    const want = process.env.EMA_ONLY.split(';');
    const picked = VARIANTS.filter((v) => want.includes(v.name));
    if (picked.length !== want.length) throw new Error(`unknown variant in EMA_ONLY: ${process.env.EMA_ONLY}`);
    VARIANTS.splice(0, VARIANTS.length, ...picked);
}

// The variants as streaming-backtest.js takes them: each swaps only the strategy's signal function (dispatched on cfg.kind).
dist('lib/emaCrossover').evaluateNiftyEmaSlope = (candles, series, state, cfg) => SIGNALS[cfg.kind](candles, series, state, cfg);
const RUNS = VARIANTS.map((variant, k) => ({
    userId: `EmaCrossover-V${k + 1}`,
    overrides: { ...BASE, ...variant.extra, candleMinutes: variant.minutes, target: TARGET, completeStop: STOP },
    setup: (strategy, { contractOf }) => {
        const onClosed = strategy.onCandleClosed.bind(strategy);
        strategy.onCandleClosed = (candles, start, label, params, ltp) => onClosed(candles, start, label, { ...params, kind: variant.kind }, ltp);
        // Backup symbols read ...C25750 / ...P25650, but the strategy tells CE from PE by a CE/PE suffix (as Kite symbols have):
        // take the right from the contract instead, or it never sees its own position and no signal exit fires.
        strategy.position = () => {
            const held = strategy.legs().filter((l) => strategy.isActive(l)).map((l) => contractOf(l.tsym).optionType);
            return held.includes('CE') ? 'LONG' : held.includes('PE') ? 'SHORT' : null;
        };
    },
}));

const ist = (t) => new RealDate(t + 19800000).toISOString().slice(11, 19);
const rs = (v) => `<td class="${v > 0 ? 'p' : v < 0 ? 'n' : ''}">${Math.round(v).toLocaleString('en-IN')}</td>`;
// Signal exits carry the signal's reason followed by the candle, e.g. "opposite cross (10:35-10:40)".
const kindOf = (why) => (why === 'target' || why === 'stop loss' ? why : /^(opposite cross|slope faded|no longer agree)/.test(why) ? 'signal' : 'other');
const sum = (a) => a.reduce((s, x) => s + x.pnl, 0);
const table = (head, rows) => `<div class="w"><table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.join('')}</table></div>`;

async function main() {
    const MONTH = { Nov: 11, Dec: 12 };
    const key = (d) => MONTH[d.slice(0, 3)] * 100 + Number(d.slice(4));
    const folders = U.discoverDayFolders(baseDir).sort((a, b) => key(a.day) - key(b.day));
    const days = [], results = VARIANTS.map(() => []);
    for (const d of folders) {
        const t0 = process.hrtime.bigint();
        const out = await runDay({ ...d, strategyType: 'EmaCrossoverStrategy', Strategy: dist('strategy/EmaCrossoverStrategy').default, variants: RUNS });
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
<p><b>Cheap expiry options:</b> when the buy fills at or below ${STOP} points, the strategy cannot place its exit (the stop would be below zero). Such a trade has no target or stop and leaves only on the signal or end of day. Affected trades: ${results.map((r, k) => `${VARIANTS[k].name}: ${r.flatMap((d) => d.trades).filter((t) => t.entry <= STOP).length}`).join('; ')}.</p>
<h2>By day (P&L, trades)</h2>${table(['Day', 'NIFTY ticks', ...VARIANTS.flatMap((v) => [v.name, 'n'])], dayRows)}
<h2>Trades</h2>${details.join('')}
<h2>Rules used</h2><ul>
<li><b>9/21 EMA cross:</b> buy ATM CE on a fresh cross up, ATM PE on a cross down, no slope filter; signal exit on the opposite cross. Needs 24 candles of today (first signal 1 min 09:39, 3 min 10:27, 5 min 11:15).</li>
<li><b>normSlope 0.05:</b> (50 EMA now - 50 EMA 3 candles ago) / ATR(14). Buy CE when it moves up through +0.05, PE when it moves down through -0.05; signal exit when it falls back inside 0.025. Needs 53 candles of today (1 min 10:08, 2 min 11:01, 3 min 11:54).</li>
<li><b>Both agree:</b> buy when the 9/21 direction and the 50 EMA normSlope (0.05) first point the same way; signal exit when either stops agreeing. Needs 53 candles of today.</li>
<li>All: target +${TARGET}, stop -${STOP} option points, no entry before ${START} or from 15:00, one position at a time, today's candles only. No day max profit or max loss.</li>
<li>Fills: limit buy at the last price, filled on a later tick at or below it (5 minute entry timeout); target fills at its limit; other exits at the last price.</li></ul></body></html>`);
    console.log('wrote ' + OUT);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
