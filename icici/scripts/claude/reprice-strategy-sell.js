// Re-prices a strategy's resting sell to its CURRENT target: cancels it through the order process. The strategy is NOT told of this cancel, so
// run `npm run sync -- --strategies` right after (one contract per call); it then places the new sell. Verify it rests. Usage: node scripts/claude/reprice-strategy-sell.js <strategyId> <broker> <tsym>
require('dotenv').config({ quiet: true });
const OrderClient = require('../../dist/processes/strategies/OrderClient').default;
const [user, broker, tradingSymbol] = process.argv.slice(2);
if (!user || !broker || !tradingSymbol) { console.log('usage: <strategyId> <broker> <tsym>'); process.exit(2); }
const c = OrderClient.getInstance();
c.connect();
setTimeout(() => c.cancelRestingLimitSells(user, { tradingSymbol, broker })
    .then((r) => { console.log(JSON.stringify(r)); process.exit(r.cancelFailed ? 1 : 0); })
    .catch((e) => { console.log('ERR', e.message); process.exit(1); }), 2000);
