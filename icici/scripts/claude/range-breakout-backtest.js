// Replays the real RangeBreakoutStrategy (config.yml block) over the backup days with the streaming engine (mock broker) and writes a day-wise HTML report.
// Run by range-breakout-backtest.sh: node range-breakout-backtest.js <backupsDir> <out.html>
const fs = require('fs'), path = require('path');
const dist = (m) => require(path.resolve('dist', m));
const [baseDir, OUT] = process.argv.slice(2);
const U = dist('tools/backtestCsvUtils');
const RealDate = Date;
const { runDay } = require('./streaming-backtest');
const block = dist('prism/ConfigService').default.getConfig().strategies.find((s) => s.type === 'RangeBreakoutStrategy');

const ist = (t) => new RealDate(t + 19800000).toISOString().slice(11, 19);
const sum = (a) => a.reduce((s, x) => s + x.pnl, 0);
const rs = (v) => `<td class="${v > 0 ? 'p' : v < 0 ? 'n' : ''}">${Math.round(v).toLocaleString('en-IN')}</td>`;
const table = (head, rows) => `<div class="w"><table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.join('')}</table></div>`;
const kind = (why) => (why === 'target' ? 'target' : /stop/i.test(why) ? 'stop' : 'other');

async function main() {
    const MONTH = { Nov: 11, Dec: 12 };
    const key = (d) => MONTH[d.slice(0, 3)] * 100 + Number(d.slice(4));
    const days = [];
    for (const d of U.discoverDayFolders(baseDir).sort((a, b) => key(a.day) - key(b.day))) {
        // The backup holds only some strikes. A missing one refuses the entry and ends the strategy's day: not a real "no trade", so it is reported.
        let cut = '';
        const setup = () => {
            const Log = dist('util/Log').default, log = Log.log;
            Log.log = (...a) => { const m = a.map(String).join(' '); const hit = m.match(/could not start entry: no ticks for (\S+)/); if (hit && !cut) cut = `${new Date().toTimeString().slice(0, 5)} (no data for ${hit[1]})`; log(...a); };
        };
        const out = await runDay({ ...d, strategyType: 'RangeBreakoutStrategy', Strategy: dist('strategy/RangeBreakoutStrategy').default, variants: [{ userId: 'RangeBreakout-BT', overrides: {}, setup }] });
        if (!out) { console.log(`${d.day}: no ticks - skipped`); continue; }
        const r = out.variants[0];
        let run = 0, low = 0, high = 0;
        for (const t of r.trades) { run += t.pnl; low = Math.min(low, run); high = Math.max(high, run); }
        days.push({ cut, day: d.day, from: ist(out.from), to: ist(out.to), trades: r.trades, alerts: r.alerts, pnl: sum(r.trades), low, high });
        const by = (k) => r.trades.filter((t) => kind(t.why) === k).length;
        console.log(`${d.day} ${ist(out.from)}-${ist(out.to)} trades=${r.trades.length} target=${by('target')} stop=${by('stop')} other=${by('other')} pnl=${sum(r.trades).toFixed(0)} low=${low.toFixed(0)} high=${high.toFixed(0)} alerts=${r.alerts.length}${cut ? ' CUT ' + cut : ''}`);
        for (const a of r.alerts.slice(0, 3)) console.log('   ' + a.slice(0, 220));
    }
    console.log(`DAYS ${days.length}: profitable ${days.filter((d) => d.pnl > 0).length}, losing ${days.filter((d) => d.pnl < 0).length}, no trade ${days.filter((d) => !d.trades.length).length}, cut short by missing option data ${days.filter((d) => d.cut).length}`);
    const dayRows = days.map((d) => `<tr><td>${d.day}</td><td>${d.from} - ${d.to}</td><td>${d.trades.length}</td>${['target', 'stop', 'other'].map((k) => `<td>${d.trades.filter((t) => kind(t.why) === k).length}</td>`).join('')}${rs(d.pnl)}${rs(d.low)}${rs(d.high)}<td>${d.cut || '-'}</td></tr>`);
    const details = days.map((d) => { let c = 0; const rows = d.trades.map((t) => { c += t.pnl; return `<tr><td>${t.tsym}</td><td>${ist(t.entryAt)}</td><td>${t.entry.toFixed(2)}</td><td>${ist(t.exitAt)}</td><td>${t.exit.toFixed(2)}</td><td>${t.qty}</td>${rs(t.pnl)}${rs(c)}<td>${t.why}</td></tr>`; });
        return `<details><summary>${d.day}: ${d.trades.length} trades, ${Math.round(d.pnl).toLocaleString('en-IN')}</summary>${table(['Contract', 'Buy time', 'Buy', 'Sell time', 'Sell', 'Qty', 'P&L', 'Day running', 'Exit'], rows)}${d.alerts.length ? `<p>Alerts: ${d.alerts.map((a) => a.replace(/</g, '&lt;')).join('<br>')}</p>` : ''}</details>`; });
    fs.writeFileSync(OUT, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>RangeBreakout backtest</title><style>
body{font:14px system-ui,sans-serif;margin:24px;color:#1a1a1a}table{border-collapse:collapse;margin:8px 0 20px}th,td{border:1px solid #ccc;padding:4px 8px;text-align:right}th{background:#f2f2f2}td:first-child,th:first-child{text-align:left}.p{color:#0a7a2f}.n{color:#b3261e}.w{overflow-x:auto}summary{cursor:pointer;margin:8px 0;font-weight:600}</style></head><body>
<h1>RangeBreakoutStrategy backtest: ${days.length} backup days</h1>
<p>Range ${block.rangeMinutes} min, target ${block.target}, stop ${block.stop} points, maxInvestment ${block.maxInvestment}. Profitable days ${days.filter((d) => d.pnl > 0).length}, losing days ${days.filter((d) => d.pnl < 0).length}. Gross rupees: <b>no brokerage, taxes or slippage</b>. combinedMaxLoss is not applied. The backups hold only some strikes: a day marked "Stopped early" wanted one that is missing and traded no further, so its result is incomplete.</p>
<h2>By day</h2>${table(['Day', 'NIFTY ticks', 'Trades', 'Target', 'Stop', 'Other', 'P&L', 'Lowest running', 'Highest running', 'Stopped early'], dayRows)}
<h2>Trades</h2>${details.join('')}
<p>Fills: limit buy at the last price, filled on a later tick at or below it (5 minute entry timeout); target fills at its limit; stop and end of data at the last price.</p></body></html>`);
    console.log('wrote ' + OUT);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
