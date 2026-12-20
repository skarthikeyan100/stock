// One-off repair (2026-12-07): Prism sell 26120700107133 (65 NIFTY08DEC26C25750 @ 133) is SimpleContinuousStrategy-Prism's own resting sell but was
// booked as 'Default'; the sync then closed the same lots again at an estimated 124.50. Moves the real fill to the strategy, writes its closed trade and
// removes the estimated Sell / closed trade / ledger row (copies kept in a JSON backup beside Mongo's rows on stdout). Dry run unless --apply.
const path = require('path');
const { MongoClient } = require(path.join(__dirname, '../../node_modules/mongodb'));
const { randomUUID } = require('crypto');
const orderId = '26120700107133', buyId = '26120700107110', user = 'SimpleContinuousStrategy-Prism', broker = 'prism', tsym = 'NIFTY08DEC26C25750';
(async () => {
    const c = await MongoClient.connect(process.env.MONGO_URL || 'mongodb://localhost:27017', { useUnifiedTopology: true });
    const db = c.db('stocks');
    try {
        const buy = await db.collection('Trade').findOne({ broker, brokerOrderId: buyId, user, action: 'Buy' });
        const sell = await db.collection('Trade').findOne({ broker, brokerOrderId: orderId, user: 'Default', action: 'Sell' });
        const est = await db.collection('Trade').find({ broker, tsym, user, action: 'Sell', brokerOrderId: /^BROKER-SYNC-/ }).toArray();
        const owner = await db.collection('orderOwners').findOne({ broker, orderId });
        if (!buy || !sell || est.length !== 1 || owner?.user !== user || await db.collection('closedTrades').countDocuments({ broker, sellOrderId: orderId })) throw new Error('refused: the rows are not in the expected state');
        const estId = est[0].brokerOrderId;
        const estClosed = await db.collection('closedTrades').find({ broker, sellOrderId: estId }).toArray();
        const estOwner = await db.collection('orderOwners').find({ broker, orderId: estId }).toArray();
        const closed = { _id: randomUUID(), user, tsym, token: buy.token, quantity: sell.quantity, entryPrice: buy.price, exitPrice: sell.price, realizedPnL: (sell.price - buy.price) * sell.quantity, entryTime: buy.entryTime, exitTime: sell.entryTime, broker, createdAt: new Date(), sellOrderId: orderId, brokerOrderKey: `${broker}:${orderId}` };
        console.log(JSON.stringify({ before: { sell, estimatedSell: est[0], estimatedClosed: estClosed, estimatedOwner: estOwner }, write: closed }, null, 1));
        if (!process.argv.includes('--apply')) return console.log('dry run');
        await db.collection('Trade').updateOne({ _id: sell._id }, { $set: { user, token: buy.token } });
        await db.collection('Trade').deleteOne({ _id: est[0]._id });
        await db.collection('closedTrades').deleteMany({ broker, sellOrderId: estId });
        await db.collection('orderOwners').deleteMany({ broker, orderId: estId });
        await db.collection('closedTrades').insertOne(closed);
        console.log('applied');
    } finally { await c.close(); }
})().catch((e) => { console.error(e.message); process.exit(1); });
