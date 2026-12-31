// WeeklyStraddleStrategy (config.yml block) over backup days, each day treated as expiry day: the straddle is bought at 10:00 and everything is
// closed the same day (straddle 15:15, unsold scalps 15:24). Scalps: +2 target, 10-point stop. Contracts are the backup's (its current expiry), not real expiry-day ones.
// Run through weekly-straddle-backtest.sh. Gross of charges; a scalp's resting sell fills when a tick touches it.
const fs = require('fs'), path = require('path');
const { runDay } = require('./streaming-backtest');

const iso = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const hm = (ms) => new Date(ms).toTimeString().slice(0, 5);
const sum = (ts) => ts.reduce((s, t) => s + t.pnl, 0);
const atClose = (t) => t.why !== 'target' && hm(t.exitAt) >= '15:24';
const stopped = (t) => t.why !== 'target' && !atClose(t);

(async () => {
    const [base, ...only] = process.argv.slice(2);
    const Strategy = require(path.resolve('dist/strategy/WeeklyStraddleStrategy')).default;
    const variant = {
        userId: 'WS-backtest', holdsOwn: true, extraBooks: ['-Scalp'], overrides: {},
        setup: (s) => {
            let state = null;
            s.loaded = true;
            s.readState = async () => state;
            s.writeState = async (d) => { state = d; };
            // Every day is expiry day: enter on any weekday, sell the same day. (An expiry two days out passes the strategy's own entry check.)
            s.expiryMsOf = () => Date.now() + 7 * 86400000;
            s.entryDue = () => { const d = new Date(); return d.getHours() >= 10; };
            const enter = s.enter.bind(s);
            s.enter = async (today, strike) => { await enter(today, strike); s.state.exitDay = iso(Date.now()); };
        },
    };
    const days = (only.length ? only : fs.readdirSync(base)).filter((d) => fs.existsSync(path.join(base, d, 'csv/OptionQuote.csv')));
    const rows = [];
    for (const day of days) {
        const r = await runDay({ day, niftyFile: path.join(base, day, 'csv/Quote.csv'), optionFile: path.join(base, day, 'csv/OptionQuote.csv'), strategyType: 'WeeklyStraddleStrategy', Strategy, variants: [variant] });
        if (!r) continue;
        const v = r.variants[0];
        rows.push({ day, from: r.from, to: r.to, straddle: v.trades, scalps: v.extra[0], alerts: v.alerts });
    }
    rows.sort((a, b) => a.from - b.from);
    console.log('day     data          straddle(exit)              straddle P&L  scalps  hit  scalp P&L   total');
    for (const r of rows) {
        const how = [...new Set(r.straddle.map((t) => `${hm(t.exitAt)}`))].join(',');
        const hits = r.scalps.filter((t) => t.why === 'target').length;
        console.log(`${r.day}  ${hm(r.from)}-${hm(r.to)}  ${`${r.straddle.length} legs out ${how}`.padEnd(26)} ${sum(r.straddle).toFixed(0).padStart(12)} ${String(r.scalps.length).padStart(7)} ${String(hits).padStart(4)} ${sum(r.scalps).toFixed(0).padStart(10)} ${(sum(r.straddle) + sum(r.scalps)).toFixed(0).padStart(7)}`);
    }
    const all = rows.flatMap((r) => r.scalps), st = rows.flatMap((r) => r.straddle);
    const hit = all.filter((t) => t.why === 'target'), stops = all.filter(stopped), closed = all.filter(atClose);
    console.log(`\ndays ${rows.length}; straddle P&L ${sum(st).toFixed(0)}; scalps ${all.length} (${hit.length} hit +2: ${sum(hit).toFixed(0)}, ${stops.length} stopped: ${sum(stops).toFixed(0)}, ${closed.length} sold at the close: ${sum(closed).toFixed(0)}), scalp P&L ${sum(all).toFixed(0)}; total ${(sum(st) + sum(all)).toFixed(0)}`);
    console.log(`scalp turnover (buy + sell) ${all.reduce((s, t) => s + (t.entry + t.exit) * t.qty, 0).toFixed(0)}`);
    console.log('\nscalps stopped or sold at the close:');
    for (const r of rows) for (const t of r.scalps.filter((x) => x.why !== 'target')) console.log(`  ${r.day} ${hm(t.entryAt)} ${t.tsym} ${t.qty} @ ${t.entry} -> ${t.exit} at ${hm(t.exitAt)}: ${t.pnl.toFixed(0)}`);
    const alerts = rows.flatMap((r) => r.alerts.map((a) => `${r.day} ${a}`));
    if (alerts.length) console.log(`\nalerts (${alerts.length}):\n${alerts.slice(0, 15).join('\n')}`);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
