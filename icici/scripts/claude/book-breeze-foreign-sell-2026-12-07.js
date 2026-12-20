// One-off repair (2026-12-07): books 65 NIFTY08DEC2625700PE of non-platform Breeze sell 202612072300008009 @ 82 against SimpleContinuousStrategy-Breeze
// (orderOwners, Trade, closedTrades, as the platform books a foreign sell). Dry run unless --apply. Refuses if anything is already booked.
const path = require('path');
const { MongoClient } = require(path.join(__dirname, '../../node_modules/mongodb'));
const { randomUUID } = require('crypto');
const orderId = '202612072300008009', user = 'SimpleContinuousStrategy-Breeze', broker = 'breeze', tsym = 'NIFTY08DEC2625700PE';
(async () => {
    const c = await MongoClient.connect(process.env.MONGO_URL || 'mongodb://localhost:27017', { useUnifiedTopology: true });
    const db = c.db('stocks');
    try {
        const fills = await db.collection('Trade').find({ broker, tsym, user }).toArray();
        const open = fills.reduce((s, f) => s + (f.action === 'Buy' ? 1 : -1) * Number(f.quantity), 0);
        const booked = await db.collection('Trade').countDocuments({ broker, brokerOrderId: orderId })
            + await db.collection('closedTrades').countDocuments({ broker, sellOrderId: orderId })
            + await db.collection('orderOwners').countDocuments({ broker, orderId });
        if (open !== 65 || booked !== 0) throw new Error(`refused: open=${open}, rows already holding the order=${booked}`);
        const buy = fills.find((f) => f.brokerOrderId === '202612043800006701');
        const now = new Date(), key = `${broker}:${orderId}`, price = 82, quantity = 65;
        const owner = { orderId, user, broker, brokerOrderKey: key, at: now, foreign: true };
        const sell = { user, open: true, tsym, token: buy.token, quantity, price, action: 'Sell', status: 'COMPLETE', broker, brokerOrderId: orderId, entryTime: now, brokerOrderKey: key };
        const closed = { _id: randomUUID(), user, tsym, token: buy.token, quantity, entryPrice: buy.price, exitPrice: price, realizedPnL: (price - buy.price) * quantity, entryTime: buy.entryTime, exitTime: now, broker, createdAt: now, sellOrderId: orderId, brokerOrderKey: key };
        console.log(JSON.stringify({ owner, sell, closed }, null, 1));
        if (!process.argv.includes('--apply')) return console.log('dry run');
        await db.collection('orderOwners').insertOne(owner);
        await db.collection('Trade').insertOne(sell);
        await db.collection('closedTrades').insertOne(closed);
        console.log('applied');
    } finally { await c.close(); }
})().catch((e) => { console.error(e.message); process.exit(1); });
