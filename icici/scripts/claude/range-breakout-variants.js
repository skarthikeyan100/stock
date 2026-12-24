// Backtest-only variants of RangeBreakoutStrategy, side by side over the backup days that are not cut short by missing strikes. The live
// strategy is untouched: the variants live in the subclass below. Run: RB_JS=range-breakout-variants.js scripts/claude/range-breakout-backtest.sh [out.html]
const fs = require('fs'), path = require('path');
const dist = (m) => require(path.resolve('dist', m));
const [baseDir, OUT] = process.argv.slice(2);
const U = dist('tools/backtestCsvUtils');
const RealDate = Date;
const { runDay } = require('./streaming-backtest');
const Base = dist('strategy/RangeBreakoutStrategy').default;
const { investmentForBroker } = dist('prism/configVocabulary');
const { localDayKey } = dist('strategy/dayKey');

const DAYS = (process.env.RB_DAYS || 'Dec-07,Dec-09,Dec-14,Dec-15,Dec-16,Dec-18,Dec-21').split(',');
const VARIANTS = [
    { id: 'base', name: 'Current (20/20)', o: {} },
    { id: 'close', name: '1-minute close outside', o: { confirmClose: true } },
    { id: 'beyond', name: '5 points beyond the range', o: { minBeyond: 5 } },
    { id: 'stops', name: 'Stop for the day after 2 losses', o: { maxLosses: 2 } },
    { id: 'rr', name: 'Target 30, stop 20', o: { target: 30 } },
    { id: 't4', name: 'Target 4, no stop', o: { target: 4, stop: 'none' } },
];

class Variant extends Base {
    constructor(userId) {
        super(userId);
        this.minutes = new Map(); // epoch minute -> { high, low, close }
        this.counted = new Set();
        this.losses = 0;
        this.worstOpen = 0;
    }

    async onNiftyTick(quote) {
        const cfg = this.cfg(), ltp = Number(quote.ltp), window = cfg.rangeMinutes, now = this.now(), date = new Date(now);
        const dayMinute = date.getHours() * 60 + date.getMinutes();
        if (!(ltp > 0) || dayMinute < 9 * 60 + 15 || dayMinute >= 15 * 60) return;
        const minute = Math.floor(now / 60000);
        if (this.since !== null && (minute - this.lastMinute > 2 || minute < this.lastMinute)) { this.minutes.clear(); this.since = null; }
        if (this.since === null) this.since = now;
        this.lastMinute = minute;
        const bar = this.minutes.get(minute);
        this.minutes.set(minute, { high: Math.max(ltp, bar ? bar.high : ltp), low: Math.min(ltp, bar ? bar.low : ltp), close: ltp });
        for (const old of this.minutes.keys()) if (old < minute - window - 1) this.minutes.delete(old);
        if (now - this.since < window * 60000) return;

        for (const leg of this.legs()) {
            const id = `${leg.broker}|${leg.placedAt}`;
            if (leg.filledQty > 0 && leg.soldQty >= leg.filledQty && !this.counted.has(id)) { this.counted.add(id); if (leg.soldValue < leg.boughtValue) this.losses++; }
        }
        if (this.legs().some((l) => this.isActive(l) || this.entryOpen(l))) return;
        if (cfg.maxLosses && this.losses >= cfg.maxLosses) return;
        const today = localDayKey(date);
        const entries = this.state.keys.filter((k) => k.startsWith(today)).length;
        if (entries > 0 && (this.legs().length === 0 || this.legs().some((l) => l.status === 'failed'))) return;

        // Current rule: this tick against the minutes before it. confirmClose: the last completed minute's close against the minutes before that one.
        const judged = cfg.confirmClose ? minute - 1 : minute;
        const price = cfg.confirmClose ? (this.minutes.get(judged) || {}).close : ltp;
        const range = [...this.minutes].filter(([at]) => at < judged && at >= judged - window).map(([, b]) => b);
        if (price === undefined || range.length === 0) return;
        const beyond = cfg.minBeyond || 0;
        const high = Math.max(...range.map((b) => b.high)), low = Math.min(...range.map((b) => b.low));
        const right = price > high + beyond ? 'CE' : price < low - beyond ? 'PE' : null;
        if (!right) return;
        const key = `${today} range ${entries + 1}`;
        this.markCycle(key);
        await this.startCycle(key, { index: 'NIFTY', strike: this.atmStrike(ltp), right }, (b) => investmentForBroker(cfg, b), undefined);
    }

    canHandleOptionQuote(quote) {
        return this.legs().some((l) => l.token === String(quote.token) && l.soldQty < l.filledQty) || super.canHandleOptionQuote(quote);
    }

    async processOptionQuote(quote) {
        for (const l of this.legs()) {
            if (l.token === String(quote.token) && l.soldQty < l.filledQty && quote.ltp > 0) this.worstOpen = Math.min(this.worstOpen, (quote.ltp - this.avgPrice(l)) * (l.filledQty - l.soldQty));
        }
        return super.processOptionQuote(quote);
    }
}

const ist = (t) => new RealDate(t + 19800000).toISOString().slice(11, 19);
const sum = (a) => a.reduce((s, x) => s + x.pnl, 0);
const n = (v) => Math.round(v).toLocaleString('en-IN');
const rs = (v) => `<td class="${v > 0 ? 'p' : v < 0 ? 'n' : ''}">${n(v)}</td>`;
const table = (head, rows) => `<div class="w"><table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.join('')}</table></div>`;

async function main() {
    const folders = DAYS.map((day) => U.discoverDayFolders(baseDir).find((d) => d.day === day));
    const results = VARIANTS.map(() => []);
    for (const d of folders) {
        const built = new Map(), cut = new Map();
        const out = await runDay({ ...d, strategyType: 'RangeBreakoutStrategy', Strategy: Variant, variants: VARIANTS.map((v) => ({
            userId: `RB-${v.id}`, overrides: v.o,
            setup: (strategy) => {
                built.set(v.id, strategy);
                if (built.size > 1) return;
                const Log = dist('util/Log').default, log = Log.log;
                Log.log = (...a) => { const m = a.map(String).join(' '); const hit = m.match(/RangeBreakout:RB-(\w+)\].*could not start entry: no ticks for (\S+)/); if (hit && !cut.has(hit[1])) cut.set(hit[1], `${new Date().toTimeString().slice(0, 5)} ${hit[2]}`); log(...a); };
            },
        })) });
        out.variants.forEach((r, i) => {
            const v = VARIANTS[i];
            const row = { day: d.day, trades: r.trades, pnl: sum(r.trades), worstOpen: built.get(v.id).worstOpen, cut: cut.get(v.id) || '' };
            results[i].push(row);
            console.log(`${d.day} ${v.name}: trades=${r.trades.length} wins=${r.trades.filter((t) => t.pnl > 0).length} pnl=${row.pnl.toFixed(0)} worstOpen=${row.worstOpen.toFixed(0)} worstTrade=${Math.min(0, ...r.trades.map((t) => t.pnl)).toFixed(0)}${row.cut ? ' CUT ' + row.cut : ''}`);
        });
    }
    const stats = VARIANTS.map((v, i) => {
        const trades = results[i].flatMap((r) => r.trades);
        return { v, i, up: results[i].filter((r) => r.pnl > 0).length, down: results[i].filter((r) => r.pnl < 0).length, cut: results[i].filter((r) => r.cut).length,
            trades: trades.length, wins: trades.filter((t) => t.pnl > 0).length, worstOpen: Math.min(...results[i].map((r) => r.worstOpen)) };
    }).sort((a, b) => b.up - a.up || a.down - b.down);
    for (const s of stats) console.log(`SUMMARY ${s.v.name}: profitable=${s.up} losing=${s.down} trades=${s.trades} wins=${s.wins} worstOpen=${s.worstOpen.toFixed(0)} cut=${s.cut}`);
    const summary = stats.map((s) => `<tr><td>${s.v.name}</td><td>${s.up}</td><td>${s.down}</td><td>${s.trades}</td><td>${s.wins}</td>${rs(s.worstOpen)}<td>${s.cut}</td></tr>`);
    const dayRows = DAYS.map((day, x) => `<tr><td>${day}</td>${stats.map((s) => { const r = results[s.i][x]; return `${rs(r.pnl)}<td>${r.trades.length}${r.cut ? ' (cut ' + r.cut + ')' : ''}</td>`; }).join('')}</tr>`);
    const details = stats.map((s) => `<details><summary>${s.v.name}</summary>${table(['Day', 'Contract', 'Buy time', 'Buy', 'Sell time', 'Sell', 'Qty', 'P&L', 'Day running', 'Exit'], results[s.i].flatMap((r) => { let c = 0; return r.trades.map((t) => { c += t.pnl; return `<tr><td>${r.day}</td><td>${t.tsym}</td><td>${ist(t.entryAt)}</td><td>${t.entry.toFixed(2)}</td><td>${ist(t.exitAt)}</td><td>${t.exit.toFixed(2)}</td><td>${t.qty}</td>${rs(t.pnl)}${rs(c)}<td>${t.why}</td></tr>`; }); }))}</details>`);
    fs.writeFileSync(OUT, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>RangeBreakout variants</title><style>
body{font:14px system-ui,sans-serif;margin:24px;color:#1a1a1a}table{border-collapse:collapse;margin:8px 0 20px}th,td{border:1px solid #ccc;padding:4px 8px;text-align:right}th{background:#f2f2f2}td:first-child,th:first-child{text-align:left}.p{color:#0a7a2f}.n{color:#b3261e}.w{overflow-x:auto}summary{cursor:pointer;margin:8px 0;font-weight:600}</style></head><body>
<h1>RangeBreakout variants: ${DAYS.length} days</h1><p>Each variant changes one thing from the current settings (30-minute range, target 20, stop 20). Ranked by profitable days. Gross rupees: <b>no brokerage, taxes or slippage</b>; combinedMaxLoss not applied.</p>
<h2>Summary</h2>${table(['Variant', 'Profitable days', 'Losing days', 'Trades', 'Winning trades', 'Worst open loss', 'Days cut short'], summary)}
<h2>By day (P&L, trades)</h2>${table(['Day', ...stats.flatMap((s) => [s.v.name, 'n'])], dayRows)}<h2>Trades</h2>${details.join('')}</body></html>`);
    console.log('wrote ' + OUT);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
