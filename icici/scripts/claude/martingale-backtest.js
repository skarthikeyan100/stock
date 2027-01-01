// MartingaleStrategy (config.yml block) over backup days, one day at a time: nothing is carried over, whatever is held at END is sold at the
// last price (backtest only; live carries it). PCR is the latest Pcr.csv row at or before the tick (none yet = no entry).
// Run through martingale-backtest.sh. END=HH:mm (default settings.eodCloseTime, else 15:25). Gross of charges, no slippage.
const fs = require('fs'), path = require('path');
const { runDay } = require('./streaming-backtest');

const hm = (ms) => new Date(ms).toTimeString().slice(0, 5);
const sum = (ts) => ts.reduce((s, t) => s + t.pnl, 0);
const minutes = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };

(async () => {
    const [base, ...only] = process.argv.slice(2);
    const Strategy = require(path.resolve('dist/strategy/MartingaleStrategy')).default;
    const { loadPcr } = require(path.resolve('dist/tools/backtestCsvUtils'));
    const config = require(path.resolve('dist/prism/ConfigService')).default.getConfig();
    const end = minutes(process.env.END || config.settings.eodCloseTime || '15:25');
    const days = (only.length ? only : fs.readdirSync(base)).filter((d) => ['Quote', 'OptionQuote', 'Pcr'].every((f) => fs.existsSync(path.join(base, d, `csv/${f}.csv`))));
    const rows = [];
    for (const day of days) {
        const pcr = loadPcr(path.join(base, day, 'csv/Pcr.csv'));
        let buys = [], stored = null;
        const variant = {
            userId: 'M-backtest', holdsOwn: true, overrides: {},
            setup: (s, { ctx, price, sell }) => {
                s.loaded = true;
                s.readState = async () => stored;
                s.writeState = async (d) => { stored = d; };
                s.expiryMsOf = () => Date.now() + 7 * 86400000; // no carry, so expiry never comes into it
                s.selection.getDirectionByPcr = async () => {
                    let v = null;
                    for (const r of pcr) { if (r.at > Date.now()) break; v = r.pcr; }
                    return { pcr: v, side: v === null ? null : v > 1 ? 'PE' : 'CE' };
                };
                const booked = s.booked.bind(s);
                s.booked = (c, got, px) => { buys.push({ tsym: c.tsym, add: c.pending.heldBefore > 0, held: c.pending.heldBefore + got, cost: got * px }); booked(c, got, px); };
                s.dayRealized = async () => sum(ctx.trades);
                const sellAll = s.sellAll.bind(s);
                s.sellAll = (c) => { ctx.closeWhy.set(c.tsym, 'maxProfit'); return sellAll(c); };
                let closed = false;
                // Ticks reach the strategy from 09:15 to END; the first tick at or after END sells what is held.
                const open = async () => {
                    const d = new Date(), at = d.getHours() * 60 + d.getMinutes();
                    if (at >= end && !closed) {
                        closed = true;
                        ctx.sells.clear();
                        for (const [tsym, h] of [...ctx.held]) await sell(tsym, h.qty, price(h.token), 'day end');
                    }
                    return !closed && at >= 9 * 60 + 15;
                };
                for (const name of ['processNiftyQuote', 'processOptionQuote']) {
                    const handle = s[name].bind(s);
                    s[name] = async (q) => { if (await open()) { await handle(q); await s.work; } };
                }
            },
        };
        const r = await runDay({ day, niftyFile: path.join(base, day, 'csv/Quote.csv'), optionFile: path.join(base, day, 'csv/OptionQuote.csv'), strategyType: 'MartingaleStrategy', Strategy, variants: [variant] });
        if (!r) continue;
        rows.push({ day, from: r.from, to: r.to, trades: r.variants[0].trades, alerts: r.variants[0].alerts, buys });
    }
    rows.sort((a, b) => a.from - b.from);
    console.log(`end time ${Math.floor(end / 60)}:${String(end % 60).padStart(2, '0')}\n`);
    console.log('day     data          cycles  adds  max held  max investment  target P&L  maxProfit P&L  day-end P&L     total  cumulative');
    let running = 0, maxInvestment = 0;
    for (const r of rows) {
        const hit = r.trades.filter((t) => t.why === 'target'), capped = r.trades.filter((t) => t.why === 'maxProfit'), left = r.trades.filter((t) => t.why !== 'target' && t.why !== 'maxProfit');
        let cost = 0, peak = 0, held = 0;
        for (const b of r.buys) { cost = b.add ? cost + b.cost : b.cost; peak = Math.max(peak, cost); held = Math.max(held, b.held); }
        const cycles = r.buys.filter((b) => !b.add).length;
        maxInvestment = Math.max(maxInvestment, peak);
        running += sum(r.trades);
        console.log(`${r.day}  ${hm(r.from)}-${hm(r.to)} ${String(cycles).padStart(7)} ${String(r.buys.length - cycles).padStart(5)} ${String(held).padStart(9)} ${peak.toFixed(0).padStart(15)} ${sum(hit).toFixed(0).padStart(11)} ${sum(capped).toFixed(0).padStart(14)} ${sum(left).toFixed(0).padStart(12)} ${sum(r.trades).toFixed(0).padStart(9)} ${running.toFixed(0).padStart(11)}`);
    }
    const all = rows.flatMap((r) => r.trades);
    console.log(`\ndays ${rows.length}; total P&L ${sum(all).toFixed(0)}; turnover (buy + sell) ${all.reduce((s, t) => s + (t.entry + t.exit) * t.qty, 0).toFixed(0)}`);
    console.log(`max investment in one cycle ${maxInvestment.toFixed(0)}`);
    console.log('\nsold at day end:');
    for (const r of rows) for (const t of r.trades.filter((x) => x.why !== 'target' && x.why !== 'maxProfit')) console.log(`  ${r.day} ${t.tsym} ${t.qty} @ ${t.entry.toFixed(2)} -> ${t.exit} at ${hm(t.exitAt)}: ${t.pnl.toFixed(0)}`);
    const alerts = rows.flatMap((r) => r.alerts.map((a) => `${r.day} ${a}`));
    const kinds = new Map();
    for (const a of alerts) { const k = a.replace(/ \d\d:\d\d:\d\d \[[^\]]*\]/, "").replace(/\d+(\.\d+)?(?=\s|\)|$)/g, "N"); kinds.set(k, (kinds.get(k) || 0) + 1); }
    if (kinds.size) console.log(`\nalerts by day (${alerts.length}):\n${[...kinds].map(([k, n]) => `  ${n} x ${k}`).join("\n")}`);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
