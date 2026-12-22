// Read-only: today's full Kite order book (every status), optionally for one tradingsymbol, with a per-status quantity sum.
// Needs dist/ built and a valid Kite session. Usage: node scripts/claude/kite-order-book.js [TRADINGSYMBOL]
const path = require('path');
require('dotenv').config();
const dist = p => require(path.resolve(__dirname, '../../dist', p));
const pick = m => m.default || m.Kite || m;

(async () => {
    try {
        const kite = pick(dist('kite/Kite')).getInstance();
        await new Promise(r => setTimeout(r, 1000));
        const sym = process.argv[2];
        const orders = (await kite.getKiteConnect().getOrders()).filter(o => !sym || o.tradingsymbol === sym)
            .sort((a, b) => new Date(a.order_timestamp) - new Date(b.order_timestamp));
        const sums = {};
        for (const o of orders) {
            const t = new Date(o.order_timestamp).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' });
            console.log(`${t} ${o.order_id} ${o.tradingsymbol} ${o.transaction_type} ${o.order_type} qty=${o.quantity} filled=${o.filled_quantity} px=${o.price} avg=${o.average_price} ${o.status}${o.tag ? ' tag=' + o.tag : ''}`);
            const k = `${o.tradingsymbol} ${o.transaction_type} ${o.status}`;
            sums[k] = (sums[k] || 0) + (o.status === 'COMPLETE' ? o.filled_quantity : o.quantity);
        }
        console.log('--- sums (quantity by symbol/side/status)');
        for (const [k, v] of Object.entries(sums).sort()) console.log(' ', k, v);
    } catch (e) { console.log('KITE: could not read -', e.message); }
    process.exit(0);
})();
