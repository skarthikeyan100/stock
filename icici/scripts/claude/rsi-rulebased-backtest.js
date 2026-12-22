// RuleBasedStrategy with a momentum RSI rule: at a candle close, Wilder RSI > 60 buys CE, RSI < 40 buys PE. Candles 1, 2, 3, 5 min x period 14, 28,
// each with two exit sets, side by side in one streaming pass per backup day (streaming-backtest.js). The real strategy class makes the entries and
// exits; only its signal, contract pick and order calls are swapped. Candles are today's only, aligned to 09:15. Gross, 1 lot, no slippage.
// Run by rsi-rulebased-backtest.sh: node rsi-rulebased-backtest.js <backupsDir> <out.html>
const fs = require('fs'), path = require('path');
const dist = (m) => require(path.resolve('dist', m));
const [baseDir, OUT] = process.argv.slice(2);
const U = dist('tools/backtestCsvUtils');
const RealDate = Date;
const { runDay } = require('./streaming-backtest');
const settings = dist('prism/ConfigService').default.getConfig().settings;
const minPremium = Number(settings.minPrice) || 1;
const QTY = 65, UPPER = 60, LOWER = 40;
const EXITS = [
    { name: 'target 10, no stop, 60 min (RuleBased block)', target: 10, completeStop: 'none' },
    { name: 'target 10, stop 20, 60 min (settings)', target: 10, completeStop: 20 },
];
const VARIANTS = [];
const skipped = {}; // day -> signals with no recorded contract near the money
let today = '';
for (const exit of EXITS) for (const period of [14, 28]) for (const minutes of [1, 2, 3, 5]) VARIANTS.push({ exit, period, minutes, name: `RSI ${period}, ${minutes} min` });

const RUNS = VARIANTS.map((v, k) => ({
    userId: `RuleBased-V${k + 1}`,
    overrides: { indicators: ['RSI_14_70_30'], quantity: QTY, target: v.exit.target, completeStop: v.exit.completeStop, maxHoldTimeMinutes: 60 },
    setup: (strategy, h) => {
        const { calcRSI } = dist('lib/indicators');
        const builder = dist('processes/strategies/niftyStatsBuilder').createStatsBuilder(v.minutes * 60, { aligned: true, originSeconds: 13500 % (v.minutes * 60) });
        strategy.getConfig = () => ({ enabled: true, broker: h.ctx.broker, indicators: ['RSI_14_70_30'], quantity: QTY, logEnabled: false, requireAllIndicators: true });
        strategy.isTimeInRange = () => { const d = new Date(), m = d.getHours() * 60 + d.getMinutes(); return m >= 600 && m < 900; };
        strategy.getIndicatorSignal = () => {
            const r = calcRSI(builder.closes(), v.period, UPPER, LOWER);
            return !r ? null : r.value > UPPER ? 'UP' : r.value < LOWER ? 'DOWN' : 'NEUTRAL';
        };
        let pending = null;
        const executeTrade = strategy.executeTrade.bind(strategy);
        strategy.executeTrade = (...a) => (pending = executeTrade(...a));
        // ATM first, then deeper in the money until the premium reaches settings.minPrice.
        strategy.pickEntry = async (right) => {
            const type = right === dist('constants').CALL ? 'CE' : 'PE', atm = Math.round(strategy.lastNiftyLtp / 50) * 50;
            for (let i = 0; i <= 4; i++) {
                const c = h.contractAt(atm + (type === 'CE' ? -50 : 50) * i, type);
                const premium = c && h.price(c.token);
                if (premium >= minPremium) return { tsym: c.tsym, token: c.token, exchange: 'NFO', premium };
            }
            skipped[today] = (skipped[today] || 0) + 1;
            return null;
        };
        // Market buy: filled at the contract's last price.
        let seq = 0;
        strategy.buyEntry = async (e, qty) => {
            h.ctx.held.set(e.tsym, { qty, avg: e.premium, token: e.token, at: Date.now() });
            await strategy.updateTrade({ tsym: e.tsym, broker: h.ctx.broker, action: 'Buy', quantity: qty, price: e.premium, brokerOrderId: `M${++seq}` });
            return { quantity: qty, price: e.premium };
        };
        strategy.sellPosition = async (_broker, tsym, qty, px) => h.sell(tsym, qty, px, strategy.contract.exitReason);
        const onNifty = strategy.processNiftyQuote;
        strategy.processNiftyQuote = async (q) => {
            await onNifty.call(strategy, q);
            const r = builder.record(Number(q.ltp), Number(q.ltt));
            if (r) strategy.receive(r.oldStats, r.newStats);
            if (pending) { await pending; pending = null; }
        };
    },
}));

const ist = (t) => new RealDate(t + 19800000).toISOString().slice(11, 19);
const rs = (v) => `<td class="${v > 0 ? 'p' : v < 0 ? 'n' : ''}">${Math.round(v).toLocaleString('en-IN')}</td>`;
const WHY = { win: 'target', loss: 'stop', timeout: 'timeout' };
const sum = (a) => a.reduce((s, x) => s + x.pnl, 0);
const table = (head, rows) => `<div class="w"><table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.join('')}</table></div>`;

async function main() {
    const MONTH = { Nov: 11, Dec: 12 };
    const key = (d) => MONTH[d.slice(0, 3)] * 100 + Number(d.slice(4));
    const folders = U.discoverDayFolders(baseDir).sort((a, b) => key(a.day) - key(b.day));
    const days = [], results = VARIANTS.map(() => []);
    for (const d of folders) {
        today = d.day;
        const out = await runDay({ ...d, strategyType: 'RuleBasedStrategy', Strategy: dist('strategy/RuleBasedStrategy').default, variants: RUNS });
        if (!out) { console.log(`${d.day}: no ticks - skipped`); continue; }
        days.push({ day: d.day, from: ist(out.from), to: ist(out.to) });
        out.variants.forEach((r, v) => results[v].push(r));
        console.log(`${d.day} done, ${ist(out.from)}-${ist(out.to)}, trades=${out.variants.reduce((s, r) => s + r.trades.length, 0)}, alerts=${out.variants.reduce((s, r) => s + r.alerts.length, 0)}, skipped signals=${skipped[d.day] || 0}`);
    }
    const stats = VARIANTS.map((v, k) => {
        const trades = results[k].flatMap((r) => r.trades), daily = results[k].map((r) => sum(r.trades));
        let run = 0, peak = 0, dd = 0;
        for (const t of trades) { run += t.pnl; peak = Math.max(peak, run); dd = Math.max(dd, peak - run); }
        const s = { n: trades.length, wins: trades.filter((t) => t.pnl > 0).length, total: sum(trades), green: daily.filter((x) => x > 0).length, best: Math.max(...daily), worst: Math.min(...daily), dd,
            ce: sum(trades.filter((t) => / CE$/.test(t.side))), by: (w) => trades.filter((t) => (WHY[t.why] || 'other') === w).length, trades };
        console.log(`SUMMARY [${v.exit.name}] ${v.name}: trades=${s.n} win%=${s.n ? (100 * s.wins / s.n).toFixed(1) : '-'} total=${s.total.toFixed(0)} dd=${dd.toFixed(0)} green=${s.green}/${daily.length} best=${s.best.toFixed(0)} worst=${s.worst.toFixed(0)}`);
        return s;
    });
    const summary = EXITS.map((exit) => `<h3>Exits: ${exit.name}</h3>` + table(['Variant', 'Trades', 'Win %', 'Gross P&L', 'Per trade', 'Green days', 'Best day', 'Worst day', 'Max drawdown', 'Target', 'Stop', 'Timeout', 'Day end'],
        VARIANTS.map((v, k) => [v, stats[k]]).filter(([v]) => v.exit === exit).map(([v, s]) => `<tr><td>${v.name}</td><td>${s.n}</td><td>${s.n ? (100 * s.wins / s.n).toFixed(1) : '-'}%</td>${rs(s.total)}<td>${s.n ? (s.total / s.n).toFixed(0) : '-'}</td><td>${s.green} / ${days.length}</td>${rs(s.best)}${rs(s.worst)}<td>${Math.round(s.dd).toLocaleString('en-IN')}</td><td>${s.by('target')}</td><td>${s.by('stop')}</td><td>${s.by('timeout')}</td><td>${s.by('other')}</td></tr>`))).join('');
    const byDay = EXITS.map((exit) => { const ks = VARIANTS.map((v, k) => k).filter((k) => VARIANTS[k].exit === exit);
        return `<h3>Exits: ${exit.name}</h3>` + table(['Day', 'NIFTY ticks', ...ks.map((k) => VARIANTS[k].name)], days.map((d, x) => `<tr><td>${d.day}</td><td>${d.from} - ${d.to}</td>${ks.map((k) => rs(sum(results[k][x].trades))).join('')}</tr>`)); }).join('');
    const details = VARIANTS.map((v, k) => {
        const rows = results[k].flatMap((r) => { let c = 0; return r.trades.map((t) => { c += t.pnl; return `<tr><td>${r.day}</td><td>${t.tsym}</td><td>${ist(t.entryAt)}</td><td>${t.entry.toFixed(2)}</td><td>${ist(t.exitAt)}</td><td>${t.exit.toFixed(2)}</td><td>${t.qty}</td>${rs(t.pnl)}${rs(c)}<td>${WHY[t.why] || t.why}</td></tr>`; }); });
        return `<details><summary>${v.name}; ${v.exit.name}</summary>${table(['Day', 'Contract', 'Buy time', 'Buy', 'Sell time', 'Sell', 'Qty', 'P&L', 'Day running', 'Exit'], rows)}</details>`;
    }).join('');
    fs.writeFileSync(OUT, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>RuleBased RSI 60/40 backtest</title><style>
body{font:14px system-ui,sans-serif;margin:24px;color:#1a1a1a}table{border-collapse:collapse;margin:8px 0 20px}th,td{border:1px solid #ccc;padding:4px 8px;text-align:right}th{background:#f2f2f2}td:first-child,th:first-child{text-align:left}.p{color:#0a7a2f}.n{color:#b3261e}.w{overflow-x:auto}summary{cursor:pointer;margin:8px 0;font-weight:600}</style></head><body>
<h1>RuleBasedStrategy, RSI 60/40: ${days.length} backup days (${days[0].day} to ${days[days.length - 1].day})</h1>
<p>RSI &gt; 60 buys CE, RSI &lt; 40 buys PE, at a candle close. Gross rupees, 1 lot (65): <b>no brokerage, taxes or slippage</b>. Each variant runs alone.</p>
<h2>Summary</h2>${summary}<h2>By day</h2>${byDay}<h2>Trades</h2>${details}
<h2>Rules used</h2><ul><li>Wilder RSI on today's candles only, aligned to 09:15. RSI 14 needs 15 candles, RSI 28 needs 29 (5 min: first signal about 11:40).</li>
<li>Entries 10:00-15:00, one position at a time; while RSI stays beyond the level the strategy re-enters at the next candle close after an exit.</li>
<li>ATM option (deeper in the money if below ${minPremium}), market fill at its last price. Exits checked on each option tick; anything open is closed at the last stored price.</li>
<li>No day max profit or max loss.</li>
<li>Signals with no recorded option near the money are skipped (all variants together): ${days.map((d) => `${d.day} ${skipped[d.day] || 0}`).join(', ')}.</li></ul></body></html>`);
    console.log('wrote ' + OUT);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
