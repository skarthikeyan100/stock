// Resets every strategy instance of a type through the strategies process (clears the max-profit latch, re-arms the day's roots).
// Needs `npm run processes` running. Usage: node scripts/claude/reset-strategy.js <StrategyType> [userId]
require('dotenv').config({ quiet: true });
const C = require('../../dist/ipc/StrategiesClient').default;
const [type, userId] = process.argv.slice(2);
if (!type) { console.log('usage: <StrategyType> [userId]'); process.exit(2); }
const c = C.getInstance(); c.connect();
setTimeout(async () => {
    try { console.log(JSON.stringify(await c.reset(type, userId ? { userId } : {}))); } catch (e) { console.log('ERR', e.message); process.exit(1); }
    process.exit(0);
}, 1500);
