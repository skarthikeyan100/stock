// `status reset`: today's closed trades bought after each strategy's LAST reset (from the day's orchestrator log). Read-only.
const fs = require('fs');
const path = require('path');
const day = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local (IST)
const log = path.join(__dirname, '..', '..', 'logs', `orchestrator-${day}.log`);
const resets = {};
for (const line of (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').split('\n')) {
    const m = line.match(/^\[(\d\d:\d\d:\d\d)\] \[[\w.]+\] \[([^\]]+)\] Reset via admin request/);
    if (m) resets[m[2]] = m[1];
}
(async () => {
    if (!Object.keys(resets).length) return console.log('No strategy was reset today.');
    const port = process.env.PORT || 3000;
    const rows = await (await fetch(`http://localhost:${port}/strategyPnl?by=broker&opened=today&closed=1`)).json();
    let total = 0;
    for (const [user, at] of Object.entries(resets)) {
        const since = new Date(`${day}T${at}`);
        const mine = rows.filter((r) => (r.user || r.strategy) === user && new Date(r.entryTime) >= since);
        const sum = mine.reduce((a, r) => a + (r.realizedPnL || 0), 0);
        total += sum;
        console.log(`${user}  reset ${at}  closed ${mine.length}  realized ${sum.toFixed(2)}`);
        for (const r of mine) console.log(`  ${new Date(r.entryTime).toTimeString().slice(0, 8)}  ${r.broker}  ${r.tsym}  ${r.quantity}  @${r.entryPrice}  ${(r.realizedPnL || 0).toFixed(2)}`);
    }
    console.log(`TOTAL realized since reset ${total.toFixed(2)}  (closed trades only; open positions are in \`status\`)`);
})().catch((e) => { console.log('ERROR:', e.message); process.exit(1); });
