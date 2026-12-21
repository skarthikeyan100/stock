// Dumps one IST trading day's Trade fills, closedTrades and legLineage from Mongo into <outdir> as JSON,
// for scripts/trades-summary.py. Usage: node scripts/trades-summary-dump.js YYYY-MM-DD <outdir>
// Reads the compiled output (dist/), so run `npx tsc` first if dist/ is stale.
require('dotenv/config');
const fs = require('fs');
const path = require('path');
const Mongo = require('../dist/tools/mongo').default;

const [date, outDir] = process.argv.slice(2);
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !outDir) {
    console.error('usage: node scripts/trades-summary-dump.js YYYY-MM-DD <outdir>');
    process.exit(2);
}
const from = new Date(`${date}T00:00:00+05:30`);
const to = new Date(from.getTime() + 24 * 3600 * 1000);

(async () => {
    await Mongo.init();
    const db = Mongo.getInstance().db;
    fs.mkdirSync(outDir, { recursive: true });
    const write = (name, rows) => {
        fs.writeFileSync(path.join(outDir, name), JSON.stringify(rows));
        console.log(name, Array.isArray(rows) ? rows.length : Object.keys(rows).length);
    };
    write('closed.json', await db.collection('closedTrades').find({ exitTime: { $gte: from, $lt: to } }).sort({ exitTime: 1 }).toArray());
    write('trade.json', await db.collection('Trade').find({ entryTime: { $gte: from, $lt: to } }).sort({ entryTime: 1 }).toArray());
    write('lineage.json', await db.collection('legLineage').find({ createdAt: { $gte: from, $lt: to } }).sort({ createdAt: 1 }).toArray());
    // The strategies' leg state files (repo root, .<Type>.<userId>.json) of that day: the parent of every hedge, for the "Hedge Of / New Entry" column.
    // A state file of another day (the next morning's rollover) is skipped, so run this on the day.
    const legs = {};
    for (const f of fs.readdirSync(path.join(__dirname, '..'))) {
        const m = /^\.[A-Za-z]+\.(.+)\.json$/.exec(f);
        if (!m) continue;
        try {
            const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'));
            if (d && d.day === date && d.legs && typeof d.legs === 'object') legs[m[1]] = d.legs;
        } catch (e) { /* not a state file */ }
    }
    write('legs.json', legs);
    // Option tick history (when the data process stored it): last price per second of every contract the day's fills traded, keyed by the
    // fill's own tsym, for the unrealized mark in trades-summary.py. No tickHistory for the day = no file = the old fill-based approximation.
    try {
        const { toKey } = require('./ticks-query');
        const tsyms = [...new Set((await db.collection('Trade').find({ entryTime: { $gte: from, $lt: to } }).project({ tsym: 1 }).toArray()).map((r) => r.tsym).filter(Boolean))];
        const out = {};
        for (const tsym of tsyms) {
            const key = toKey(tsym);
            if (!key) continue;
            const rows = await db.collection('tickHistory').find({ key, t: { $gte: from.getTime(), $lt: to.getTime() }, ltp: { $exists: true } }).project({ t: 1, ltp: 1 }).sort({ t: 1 }).toArray();
            const bySec = new Map();
            for (const r of rows) bySec.set(Math.floor(r.t / 1000), r.ltp);
            if (bySec.size) out[tsym] = [...bySec].map(([s, p]) => [s * 1000, p]);
        }
        if (Object.keys(out).length) write('ticks.json', out); else console.log('ticks.json: no tickHistory for this day');
    } catch (e) { console.log('ticks.json skipped:', e.message); }
    process.exit(0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
