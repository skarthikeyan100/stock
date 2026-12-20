// Sells given quantities of a strategy's contract with an aggressive limit through the order process (chunked, platform path).
// Usage: node scripts/claude/sell-strategy-legs.js <strategyId> <broker> <tsym> <token> <qty> <price>
// Strategy must be disabled first; then run `npm run sync -- --strategies` to book the fills.
require('dotenv').config({ quiet: true });
const OrderClient = require('../../dist/processes/strategies/OrderClient').default;
const [user, broker, tradingSymbol, instrumentId, qty, price] = process.argv.slice(2);
if (!price) { console.log('usage: <strategyId> <broker> <tsym> <token> <qty> <price>'); process.exit(2); }
const c = OrderClient.getInstance();
c.connect();
setTimeout(() => c.chunkedSquareOffLimit(user, { tradingSymbol, instrumentId, quantity: Number(qty), price: Number(price), broker })
    .then((r) => { console.log(user, broker, tradingSymbol, JSON.stringify(r)); process.exit(0); })
    .catch((e) => { console.log('ERR', user, broker, tradingSymbol, e.message); process.exit(1); }), 2000);
