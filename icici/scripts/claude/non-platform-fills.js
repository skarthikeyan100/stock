// Today's fills of orders the platform did not place, per broker, contract and side, plus each broker's cash (sell value - buy value) over ALL fills.
// READ-ONLY: GETs /broker/<b>/trades from the running platform and reads Mongo (stocks.orderOwners). Broker trade books hold today only.
// Usage (from the repo root, processes running, dist/ built): node scripts/claude/non-platform-fills.js [port]
const path = require('path');
const root = path.resolve(__dirname, '../..');
const { MongoClient } = require(path.join(root, 'node_modules/mongodb'));
const { fillsFromBook } = require(path.join(root, 'dist/tools/reconcileRealized.js'));

const port = Number(process.argv[2]) || 3000;
const day = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); // IST
const get = async (p) => (await fetch(`http://localhost:${port}${p}`, { signal: AbortSignal.timeout(30000) })).json();

async function main() {
    const mongo = await MongoClient.connect(process.env.MONGO_URL || 'mongodb://localhost:27017', { useUnifiedTopology: true, serverSelectionTimeoutMS: 4000 });
    const db = mongo.db('stocks');
    for (const broker of ['kite', 'ant', 'prism', 'breeze']) {
        const book = await get(`/broker/${broker}/trades`).catch(() => null);
        const fills = book && book.success === true && Array.isArray(book.trades) ? fillsFromBook(broker, book.trades, day) : null;
        if (!fills) { console.log(`== ${broker}: ERROR: trade book unavailable or unreadable`); continue; }
        const ids = [...new Set(fills.map((f) => f.orderId))];
        const owners = await db.collection('orderOwners').find({ orderId: { $in: ids } }).toArray();
        // `foreign` = the platform booked the order but did not place it
        const placed = new Set(), foreign = new Set();
        for (const o of owners) { if (o.broker && o.broker !== broker) continue; (o.foreign === true ? foreign : placed).add(String(o.orderId)); }
        const manual = fills.filter((f) => !placed.has(f.orderId) || foreign.has(f.orderId));
        console.log(`== ${broker}: ${fills.length} fills, ${ids.length} orders, ${new Set(manual.map((f) => f.orderId)).size} non-platform orders`);
        const rows = new Map();
        for (const f of manual) {
            const k = `${f.tsym} ${f.action}`;
            if (!rows.has(k)) rows.set(k, { qty: 0, value: 0, orders: new Set(), times: [] });
            const r = rows.get(k);
            r.qty += f.qty; r.value += f.qty * f.price; r.orders.add(f.orderId);
            // breeze rows carry a date only: fillsFromBook numbers them instead of timing them
            if (f.at > 1e9) r.times.push(f.at);
        }
        const hm = (t) => new Date(t + 330 * 60000).toISOString().slice(11, 19);
        for (const [k, r] of [...rows].sort()) {
            const when = r.times.length ? ` ${hm(Math.min(...r.times))}-${hm(Math.max(...r.times))}` : '';
            console.log(`  ${k.padEnd(34)} orders ${r.orders.size}  qty ${r.qty}  avg ${(r.value / r.qty).toFixed(2)}  value ${r.value.toFixed(2)}${when}`);
        }
        const net = new Map();
        let cash = 0;
        for (const f of fills) {
            const sign = f.action === 'Buy' ? 1 : -1;
            net.set(f.tsym, (net.get(f.tsym) || 0) + sign * f.qty);
            cash -= sign * f.qty * f.price;
        }
        for (const [tsym, q] of net) if (q !== 0) console.log(`  unequal today (open or carried over): ${tsym} bought - sold = ${q}`);
        console.log(`  cash, all fills (sell - buy): ${cash.toFixed(2)}`);
    }
    await mongo.close();
}

// The imported platform module keeps the process alive: exit explicitly.
main().then(() => process.exit(0)).catch((e) => { console.log('ERROR:', e.message || e); process.exit(1); });
