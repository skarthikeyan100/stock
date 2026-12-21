/**
 * Per-user risk limits (src/levelLimits.ts effectiveLimits): the user's own value, else the global settings.levelRules percent of capital.
 * Run: npx ts-node src/test/effectiveLimits.test.ts
 */
import { effectiveLimits } from '../levelLimits';

let failed = false;
function assert(cond: boolean, msg: string) { console.log(`  ${cond ? 'PASS' : 'FAIL'}: ${msg}`); if (!cond) { failed = true; process.exitCode = 1; } }

const g = effectiveLimits({}, 'beginner', 100000, {});
assert(g.dailyLoss === 15000 && g.weeklyLoss === 30000 && g.perTradeLoss === 10000 && g.maxProfit === 15000 && g.maxTrades === 5, 'no override: the global percent of capital, 5 trades');
const adv = effectiveLimits({}, 'advanced', 200000, {});
assert(adv.dailyLoss === 30000 && adv.maxProfit === 30000, 'advanced capital moves the defaults');
const o = effectiveLimits({ lossLimit: 5000, weeklyLossLimit: 12000, perTradeLossLimit: 2000, maxProfit: 7000, maxTrades: 1000 }, 'beginner', 100000, {});
assert(o.dailyLoss === 5000 && o.weeklyLoss === 12000 && o.perTradeLoss === 2000 && o.maxProfit === 7000 && o.maxTrades === 1000, 'overrides win');
const noCap = effectiveLimits({}, 'beginner', undefined, {});
assert(noCap.dailyLoss === 0 && noCap.maxTrades === 5, 'no override and no capital: 0 rupees (nothing to hold to), trades still 5');
const cfg = effectiveLimits({}, 'beginner', 100000, { levelRules: { beginner: { maxDailyProfitPercent: '20%', maxTradesPerDay: 5 } } });
assert(cfg.maxProfit === 20000 && cfg.maxTrades === 5, 'config levelRules keys flow in');
const bad = effectiveLimits({ lossLimit: 0, maxTrades: 2.5 as any, maxProfit: -1 }, 'beginner', 100000, {});
assert(bad.dailyLoss === 15000 && bad.maxTrades === 5 && bad.maxProfit === 15000, 'a zero, negative or fractional override is ignored');

if (!failed) console.log('ALL PASS');
process.exit(process.exitCode ?? 0);
