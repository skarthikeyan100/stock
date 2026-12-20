// Read-only: resting orders and GTTs at Kite and Prism (Shoonya). Needs dist/ built and valid sessions. Run from the repo root.
const path = require('path');
require('dotenv').config();
const dist = p => require(path.resolve(__dirname, '../../dist', p));
const pick = m => m.default || m.Prism || m.Kite || m;
const done = /^(COMPLETE|CANCELLED|CANCELED|REJECTED)$/i;

(async () => {
    try {
        const kite = pick(dist('kite/Kite')).getInstance();
        await new Promise(r => setTimeout(r, 1000));
        const open = (await kite.getKiteConnect().getOrders()).filter(o => !done.test(o.status));
        console.log('KITE open orders:', open.length);
        for (const o of open) console.log(' ', o.tradingsymbol, o.transaction_type, o.quantity, o.price, o.status);
        const gtts = (await kite.getGTTs()).filter(g => g.status === 'active');
        console.log('KITE active GTTs:', gtts.length);
        for (const g of gtts) console.log(' ', g.condition.tradingsymbol, g.condition.trigger_values, g.orders.map(o => `${o.transaction_type} ${o.quantity}@${o.price}`));
    } catch (e) { console.log('KITE: could not read -', e.message); }
    try {
        const api = dist('prism/RestAPI').default || dist('prism/RestAPI');
        const prism = pick(dist('prism')).getInstance();
        (api.reloadToken ? api : prism).reloadToken?.();
        await new Promise(r => setTimeout(r, 1000));
        const open = (await prism.getOrderBook()).filter(o => !done.test(o.status));
        console.log('PRISM open orders:', open.length);
        for (const o of open) console.log(' ', o.tsym, o.trantype, o.qty, o.prc, o.status);
    } catch (e) { console.log('PRISM: could not read -', e.message); }
    process.exit(0);
})();
