// Backtest-only: RangeBreakoutStrategy with a FIXED half-hour range (10:00, 11:00, 12:00) and one trade: the first breakout after the window, up to 15:00.
// Target / stop and size from the config.yml block; the live strategy is untouched. Last column: the live rolling rule.
// RB_TARGET=<points> overrides the target. Run: RB_JS=range-breakout-windows.js scripts/claude/range-breakout-backtest.sh [out.html]
const fs = require('fs'), path = require('path');
const dist = (m) => require(path.resolve('dist', m));
const [baseDir, OUT] = process.argv.slice(2);
const U = dist('tools/backtestCsvUtils');
const RealDate = Date;
const { runDay } = require('./streaming-backtest');
const Base = dist('strategy/RangeBreakoutStrategy').default;
const { investmentForBroker } = dist('prism/configVocabulary');
const { localDayKey } = dist('strategy/dayKey');

const VARIANTS = [
    { id: 'w10', name: '10:00-10:30', o: { windowStart: 600 } },
    { id: 'w11', name: '11:00-11:30', o: { windowStart: 660 } },
    { id: 'w12', name: '12:00-12:30', o: { windowStart: 720 } },
    { id: 'live', name: 'Live rule (rolling 30 min)', o: {} },
];

const TARGET = Number(process.env.RB_TARGET) || 0; // overrides the block's target for every column
if (TARGET) for (const v of VARIANTS) v.o.target = TARGET;

class Variant extends Base {
    async onNiftyTick(quote) {
        const cfg = this.cfg(), start = cfg.windowStart;
        if (start === undefined) return super.onNiftyTick(quote);
        const ltp = Number(quote.ltp), date = new Date(this.now()), at = date.getHours() * 60 + date.getMinutes(), end = start + cfg.rangeMinutes;
        if (!(ltp > 0) || at < start || at >= 15 * 60) return;
        if (at < end) {
            if (!this.range) this.range = { first: at, last: at, high: ltp, low: ltp };
            const r = this.range;
            if (at - r.last > 2) r.gap = true;
            r.last = at; r.high = Math.max(r.high, ltp); r.low = Math.min(r.low, ltp);
            return;
        }
        const r = this.range;
        if (!r || r.gap || r.first > start + 2 || r.last < end - 2) return; // no complete window: no range
        if (this.legs().some((l) => this.isActive(l) || this.entryOpen(l))) return;
        const today = localDayKey(date);
        const entries = this.state.keys.filter((k) => k.startsWith(today)).length;
        if (entries > 0 && (this.legs().length === 0 || this.legs().some((l) => l.status === 'failed' || l.filledQty > 0))) return;
        const right = ltp > r.high ? 'CE' : ltp < r.low ? 'PE' : null;
        if (!right) return;
        const key = `${today} range ${entries + 1}`;
        this.markCycle(key);
        await this.startCycle(key, { index: 'NIFTY', strike: this.atmStrike(ltp), right }, (b) => investmentForBroker(cfg, b), undefined);
    }
}

const ist = (t) => new RealDate(t + 19800000).toISOString().slice(11, 19);
const sum = (a) => a.reduce((s, x) => s + x.pnl, 0);
const rs = (v) => `<td class="${v > 0 ? 'p' : v < 0 ? 'n' : ''}">${Math.round(v).toLocaleString('en-IN')}</td>`;
const table = (head, rows) => `<div class="w"><table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.join('')}</table></div>`;
const kind = (why) => (why === 'target' ? 'target' : /stop/i.test(why) ? 'stop' : 'other');

async function main() {
    const MONTH = { Nov: 11, Dec: 12 };
    const key = (d) => MONTH[d.slice(0, 3)] * 100 + Number(d.slice(4));
    const days = [], results = VARIANTS.map(() => []);
    for (const d of U.discoverDayFolders(baseDir).sort((a, b) => key(a.day) - key(b.day))) {
        const cut = new Map(), built = new Map();
        let hooked = false;
        const out = await runDay({ ...d, strategyType: 'RangeBreakoutStrategy', Strategy: Variant, variants: VARIANTS.map((v) => ({
            userId: `RB-${v.id}`, overrides: v.o,
            setup: (strategy) => {
                built.set(v.id, strategy);
                if (hooked) return;
                hooked = true;
                const Log = dist('util/Log').default, log = Log.log;
                Log.log = (...a) => { const m = a.map(String).join(' '); const hit = m.match(/RangeBreakout:RB-(\w+)\].*could not start entry: no ticks for (\S+)/); if (hit && !cut.has(hit[1])) cut.set(hit[1], `no data for ${hit[2]}`); log(...a); };
            },
        })) });
        if (!out) continue;
        days.push({ day: d.day, to: ist(out.to) });
        out.variants.forEach((r, i) => {
            const row = { day: d.day, trades: r.trades, pnl: sum(r.trades), cut: cut.get(VARIANTS[i].id) || '' };
            const w = built.get(VARIANTS[i].id).range; // fixed windows only: the live rule's range rolls
            row.width = w && !w.gap ? (w.high - w.low).toFixed(2) : '';
            results[i].push(row);
            console.log(`ROW ${d.day} ${VARIANTS[i].name}: width=${row.width} trades=${r.trades.length} pnl=${row.pnl.toFixed(0)} ${r.trades.map((t) => `${ist(t.entryAt)} ${t.why}`).join(', ')}${row.cut ? ' CUT ' + row.cut : ''}`);
        });
    }
    const stats = VARIANTS.map((v, i) => ({ v, i, up: results[i].filter((r) => r.pnl > 0).length, down: results[i].filter((r) => r.pnl < 0).length,
        none: results[i].filter((r) => !r.trades.length && !r.cut).length, cut: results[i].filter((r) => r.cut).length })).sort((a, b) => b.up - a.up || a.down - b.down);
    for (const s of stats) console.log(`SUMMARY ${s.v.name}: profitable=${s.up} losing=${s.down} notrade=${s.none} missingdata=${s.cut}`);
    const summary = stats.map((s) => `<tr><td>${s.v.name}</td><td>${s.up}</td><td>${s.down}</td><td>${s.none}</td><td>${s.cut}</td></tr>`);
    const dayRows = days.map((d, x) => `<tr><td>${d.day}</td><td>${d.to}</td>${stats.map((s) => { const r = results[s.i][x]; return (r.cut ? '<td>missing data</td>' : r.trades.length ? rs(r.pnl) : '<td>no trade</td>') + (s.v.o.windowStart ? `<td>${r.width}</td>` : ''); }).join('')}</tr>`);
    const details = stats.map((s) => `<details><summary>${s.v.name}</summary>${table(['Day', 'Contract', 'Buy time', 'Buy', 'Sell time', 'Sell', 'Qty', 'P&L', 'Exit'], results[s.i].flatMap((r) => r.trades.map((t) => `<tr><td>${r.day}</td><td>${t.tsym}</td><td>${ist(t.entryAt)}</td><td>${t.entry.toFixed(2)}</td><td>${ist(t.exitAt)}</td><td>${t.exit.toFixed(2)}</td><td>${t.qty}</td>${rs(t.pnl)}<td>${t.why}</td></tr>`)))}</details>`);
    fs.writeFileSync(OUT, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>RangeBreakout windows</title><style>
body{font:14px system-ui,sans-serif;margin:24px;color:#1a1a1a}table{border-collapse:collapse;margin:8px 0 20px}th,td{border:1px solid #ccc;padding:4px 8px;text-align:right}th{background:#f2f2f2}td:first-child,th:first-child{text-align:left}.p{color:#0a7a2f}.n{color:#b3261e}.w{overflow-x:auto}summary{cursor:pointer;margin:8px 0;font-weight:600}</style></head><body>
<h1>RangeBreakout: fixed range windows, one trade a day</h1><p>Range from the half hour shown; the one trade is the first breakout after it, up to 15:00. Target ${TARGET || 20}, stop 20. Gross rupees: <b>no brokerage, taxes or slippage</b>.</p>
<h2>Summary</h2>${table(['Window', 'Profitable days', 'Losing days', 'No trade', 'Missing data'], summary)}
<h2>By day (P&L)</h2>${table(['Day', 'Data ends', ...stats.flatMap((s) => s.v.o.windowStart ? [s.v.name, 'Range width'] : [s.v.name])], dayRows)}<h2>Trades</h2>${details.join('')}</body></html>`);
    console.log('wrote ' + OUT);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
