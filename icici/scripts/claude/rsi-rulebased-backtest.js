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
// RSI_LEVELS "90/10", RSI_PERIODS "14", RSI_MODES "plain,mom", RSI_STOPS "20" change the run; the defaults are the 60/40 momentum run.
// mom: above the upper level buys CE, below the lower PE (RSI_p_hi_lo_MOM). plain: the reverse (RSI_p_ob_os).
const QTY = 65;
const [UPPER, LOWER] = (process.env.RSI_LEVELS || '60/40').split('/').map(Number);
const PERIODS = (process.env.RSI_PERIODS || '14,28').split(',').map(Number);
const MODES = (process.env.RSI_MODES || 'mom').split(',');
const STOPS = (process.env.RSI_STOPS || 'none,20').split(',');
const indicator = (period, mode) => `RSI_${period}_${UPPER}_${LOWER}${mode === 'mom' ? '_MOM' : ''}`;
const RULE_TEXT = MODES.map((m) => `${indicator(PERIODS[0], m)}: RSI &gt; ${UPPER} buys ${m === 'mom' ? 'CE' : 'PE'}, RSI &lt; ${LOWER} buys ${m === 'mom' ? 'PE' : 'CE'}`).join('. ');
const EXITS = STOPS.map((x) => ({ name: `target 10, ${x === 'none' ? 'no stop' : `stop ${x}`}, 60 min`, target: 10, completeStop: x === 'none' ? 'none' : Number(x) }));
const VARIANTS = [];
for (const exit of EXITS) for (const mode of MODES) for (const period of PERIODS) for (const minutes of [1, 2, 3, 5]) VARIANTS.push({ exit, mode, period, minutes, name: `${indicator(period, mode)}, ${minutes} min` });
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
            const [high, low] = v.mode === 'mom' ? ['UP', 'DOWN'] : ['DOWN', 'UP'];
            return !r ? null : r.value > UPPER ? high : r.value < LOWER ? low : 'NEUTRAL';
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
    // Day-wise only: no P&L is added up across days. Variants (both exit sets together) are ranked by profitable days, then fewest losing days.
    const ranked = VARIANTS.map((v, k) => {
        const daily = results[k].map((r) => ({ n: r.trades.length, pnl: sum(r.trades) }));
        return { k, v, daily, up: daily.filter((d) => d.pnl > 0).length, down: daily.filter((d) => d.pnl < 0).length, none: daily.filter((d) => d.n === 0).length };
    }).sort((a, b) => b.up - a.up || a.down - b.down);
    const exitShort = (e) => (e.completeStop === 'none' ? 'no stop' : `stop ${e.completeStop}`);
    ranked.forEach((r) => console.log(`RANK ${r.v.name}, ${exitShort(r.v.exit)}: profitable=${r.up} losing=${r.down} noTrade=${r.none} | ${r.daily.map((d, x) => `${days[x].day}:${d.pnl.toFixed(0)}(${d.n})`).join(' ')}`));
    const ranking = table(['Variant', 'Exits', 'Profitable days', 'Losing days', 'No-trade days'],
        ranked.map((r) => `<tr><td>${r.v.name}</td><td>${r.v.exit.name}</td><td>${r.up}</td><td>${r.down}</td><td>${r.none}</td></tr>`));
    const byDay = EXITS.map((exit) => { const rows = ranked.filter((r) => r.v.exit === exit);
        return `<h3>Exits: ${exit.name}</h3>` + table(['Day', 'NIFTY ticks', ...rows.map((r) => `${r.v.name} (${r.up} up)`)], days.map((d, x) => `<tr><td>${d.day}</td><td>${d.from} - ${d.to}</td>${rows.map((r) => (r.daily[x].n ? rs(r.daily[x].pnl) : '<td>-</td>')).join('')}</tr>`)); }).join('');
    const details = VARIANTS.map((v, k) => {
        const rows = results[k].flatMap((r) => { let c = 0; return r.trades.map((t) => { c += t.pnl; return `<tr><td>${r.day}</td><td>${t.tsym}</td><td>${ist(t.entryAt)}</td><td>${t.entry.toFixed(2)}</td><td>${ist(t.exitAt)}</td><td>${t.exit.toFixed(2)}</td><td>${t.qty}</td>${rs(t.pnl)}${rs(c)}<td>${WHY[t.why] || t.why}</td></tr>`; }); });
        return `<details><summary>${v.name}; ${v.exit.name}</summary>${table(['Day', 'Contract', 'Buy time', 'Buy', 'Sell time', 'Sell', 'Qty', 'P&L', 'Day running', 'Exit'], rows)}</details>`;
    }).join('');
    fs.writeFileSync(OUT, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>RuleBased RSI ${UPPER}/${LOWER} backtest</title><style>
body{font:14px system-ui,sans-serif;margin:24px;color:#1a1a1a}table{border-collapse:collapse;margin:8px 0 20px}th,td{border:1px solid #ccc;padding:4px 8px;text-align:right}th{background:#f2f2f2}td:first-child,th:first-child{text-align:left}.p{color:#0a7a2f}.n{color:#b3261e}.w{overflow-x:auto}summary{cursor:pointer;margin:8px 0;font-weight:600}</style></head><body>
<h1>RuleBasedStrategy, RSI ${UPPER}/${LOWER}: ${days.length} backup days (${days[0].day} to ${days[days.length - 1].day})</h1>
<p>${RULE_TEXT}. At a candle close. Gross rupees, 1 lot (65): <b>no brokerage, taxes or slippage</b>. Each variant runs alone.</p>
<h2>Ranking by profitable days</h2>${ranking}<h2>P&L by day (- = no trade)</h2>${byDay}<h2>Trades</h2>${details}
<h2>Rules used</h2><ul><li>Wilder RSI on today's candles only, aligned to 09:15. RSI 14 needs 15 candles, RSI 28 needs 29 (5 min: first signal about 11:40).</li>
<li>Entries 10:00-15:00, one position at a time; while RSI stays beyond the level the strategy re-enters at the next candle close after an exit.</li>
<li>ATM option (deeper in the money if below ${minPremium}), market fill at its last price. Exits checked on each option tick; anything open is closed at the last stored price.</li>
<li>No day max profit or max loss.</li>
<li>Signals with no recorded option near the money are skipped (all variants together): ${days.map((d) => `${d.day} ${skipped[d.day] || 0}`).join(', ')}.</li></ul></body></html>`);
    console.log('wrote ' + OUT);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
