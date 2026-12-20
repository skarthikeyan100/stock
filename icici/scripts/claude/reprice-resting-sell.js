// Move one strategy leg's resting sell to a new price through the order process: cancel, then place for the same quantity.
// Nothing is placed if the cancel failed or anything filled during it. The strategy's state file keeps the old price.
// usage: node scripts/claude/reprice-resting-sell.js <userId> <broker> <tradingSymbol> <token> <quantity> <price> [--place-only|--cancel-only]
// --cancel-only: the strategy itself re-places the cancelled sell from its next tick, at its current target.
require('dotenv').config();
const O = require('../../dist/processes/strategies/OrderClient').default;
const [userId, broker, tradingSymbol, instrumentId, qty, price, flag] = process.argv.slice(2);
const c = O.getInstance(); c.connect();
setTimeout(async () => {
    try {
        if (flag !== '--place-only') {
            const x = await c.cancelRestingLimitSells(userId, { tradingSymbol, broker });
            console.log('cancel', JSON.stringify(x));
            if (x.cancelFailed || x.filledQty > 0) process.exit(1);
        }
        if (flag === '--cancel-only') process.exit(0);
        const r = await c.chunkedSquareOffLimit(userId, { tradingSymbol, instrumentId, quantity: Number(qty), price: Number(price), broker });
        console.log('placed', JSON.stringify(r));
        process.exit(0);
    } catch (e) { console.log('ERR', e.message); process.exit(1); }
}, 3000);
