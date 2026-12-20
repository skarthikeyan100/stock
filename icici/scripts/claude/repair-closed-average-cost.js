// Re-prices closedTrades rows whose entry price is not the weighted-average cost of the user's stored fills (the restart-restore FIFO bug fixed 2026-12-17).
// Usage: node scripts/claude/repair-closed-average-cost.js [--apply <backup.json>] [--broker <b>] [--tsym <regex>]
// Without --apply it only lists. --apply writes the old rows to <backup.json> first. Rows are matched to their Sell fill by brokerOrderKey; a contract
// whose rows and Sell fills do not match one for one in quantity, or that is not flat, is listed and left alone.
const fs = require('fs');
const path = require('path');
require(path.join(__dirname, '../../node_modules/dotenv')).config({ path: path.join(__dirname, '../../.env') });
const { MongoClient } = require(path.join(__dirname, '../../node_modules/mongodb'));
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const backup = arg('--apply'), onlyBroker = arg('--broker'), onlyTsym = arg('--tsym');

(async () => {
    const client = await MongoClient.connect(process.env.MONGO_URL || 'mongodb://localhost:27017', { useUnifiedTopology: true });
    const db = client.db('stocks');
    const filter = { shortFirst: { $ne: true }, ...(onlyBroker ? { broker: onlyBroker } : {}), ...(onlyTsym ? { tsym: { $regex: onlyTsym } } : {}) };
    const rows = await db.collection('closedTrades').find(filter).toArray();
    const groups = new Map();
    for (const r of rows) { const k = `${r.broker}|${r.user}|${r.tsym}`; (groups.get(k) || groups.set(k, []).get(k)).push(r); }
    const fixes = [], skipped = [];
    for (const [key, list] of groups) {
        const { broker, user, tsym } = list[0];
        const fills = await db.collection('Trade').find({ broker, user, tsym, action: { $in: ['Buy', 'Sell'] } }).sort({ entryTime: 1 }).toArray();
        let qty = 0, cost = 0, short = false;
        const avgBySell = new Map(), sellQty = new Map(), seen = new Set();
        for (const f of fills) {
            const id = String(f.brokerOrderKey || `${broker}:${f.brokerOrderId}`);
            const q = Number(f.quantity);
            if (seen.has(`${f.action}|${id}|${q}`) || !(q > 0)) continue;
            seen.add(`${f.action}|${id}|${q}`);
            if (f.action === 'Buy') { qty += q; cost += q * Number(f.price); continue; }
            if (q > qty) { short = true; continue; }
            const avg = cost / qty;
            avgBySell.set(id, avg); sellQty.set(id, (sellQty.get(id) || 0) + q);
            qty -= q; cost = qty > 0 ? cost - avg * q : 0;
        }
        const wrong = list.filter((r) => avgBySell.has(r.brokerOrderKey) && Math.abs(avgBySell.get(r.brokerOrderKey) - r.entryPrice) > 0.005);
        if (!wrong.length) continue;
        const rowQty = new Map();
        for (const r of list) rowQty.set(r.brokerOrderKey, (rowQty.get(r.brokerOrderKey) || 0) + r.quantity);
        const oneForOne = !short && qty === 0 && rowQty.size === sellQty.size && [...rowQty].every(([k, q]) => sellQty.get(k) === q);
        if (!oneForOne) { skipped.push(`${key}: ${wrong.length} row(s) differ, but rows and sell fills do not match one for one (or not flat)`); continue; }
        for (const r of wrong) { const entry = avgBySell.get(r.brokerOrderKey); fixes.push({ row: r, entry, pnl: (r.exitPrice - entry) * r.quantity }); }
    }
    const by = new Map();
    for (const f of fixes) {
        const k = `${f.row.broker}|${f.row.user}|${f.row.tsym}`, s = by.get(k) || { n: 0, before: 0, after: 0 };
        s.n++; s.before += f.row.realizedPnL; s.after += f.pnl; by.set(k, s);
        if (onlyTsym) console.log(`${f.row.tsym} ${f.row.quantity} exit ${f.row.exitPrice} entry ${f.row.entryPrice.toFixed(4)} -> ${f.entry.toFixed(4)}  pnl ${f.row.realizedPnL.toFixed(2)} -> ${f.pnl.toFixed(2)}`);
    }
    for (const [k, s] of by) console.log(`${k}: ${s.n} row(s), their pnl ${s.before.toFixed(2)} -> ${s.after.toFixed(2)}`);
    skipped.forEach((s) => console.log('SKIPPED ' + s));
    console.log(`${fixes.length} row(s) to re-price`);
    if (backup && fixes.length) {
        fs.writeFileSync(backup, JSON.stringify(fixes.map((f) => f.row), null, 1), { flag: 'wx' });
        for (const f of fixes) await db.collection('closedTrades').updateOne({ _id: f.row._id }, { $set: { entryPrice: f.entry, realizedPnL: f.pnl, repricedAverageCostAt: new Date() } });
        console.log(`applied; old rows in ${backup}`);
    }
    await client.close();
})();
