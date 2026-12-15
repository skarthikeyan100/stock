/**
 * The Beginner / Advanced comparison table (src/levelTable.ts): the rows of GET /level-rules.
 * Run: npx tsc && node ./dist/test/levelTable.test.js
 */
import { levelTableRows, buildLevelRulesPayload } from '../levelTable';

let failed = false;
function assert(cond: boolean, msg: string) { console.log(`  ${cond ? 'PASS' : 'FAIL'}: ${msg}`); if (!cond) { failed = true; process.exitCode = 1; } }

const rows = levelTableRows({ manualTarget: 2, manualCompleteStop: 10 });
const byLabel = (l: string) => rows.find((r) => r.label === l);
assert(rows.map((r) => r.label).join('|') === ['Flash Trade', 'Search & Buy', 'Target & stop-loss', 'Max loss on one trade', 'Position sizing', 'Trades per day', 'Capital', 'Daily loss limit', 'Weekly loss limit', 'Becoming Advanced', 'Can switch back?'].join('|'), 'the 11 rows, in order (no profit share: employees are salaried)');
assert(byLabel('Daily loss limit')?.beginner === '15% (₹15,000)' && byLabel('Daily loss limit')?.advanced === '15% (₹30,000)', 'daily limit: percent and rupees of each level\'s own capital');
assert(byLabel('Weekly loss limit')?.beginner === '30% (₹30,000)' && byLabel('Weekly loss limit')?.advanced === '30% (₹60,000)', 'weekly limit');
assert(byLabel('Capital')?.beginner === '₹1,00,000' && (byLabel('Capital')?.advanced ?? '').startsWith('₹2,00,000'), 'capital 1L / 2L (Indian digit grouping)');
assert(byLabel('Target & stop-loss')?.beginner === 'Fixed (target 2, stop-loss 10 points)', 'beginner target/stop shows the global defaults');
assert(byLabel('Search & Buy')?.beginner === 'No' && (byLabel('Search & Buy')?.advanced ?? '').includes('stock options') && (byLabel('Search & Buy')?.advanced ?? '').includes('SENSEX'), 'Search & Buy: no / index incl. SENSEX and stock options');
assert(byLabel('Trades per day')?.beginner === '3' && byLabel('Trades per day')?.advanced === '3', 'trades per day come from levelRules.maxTradesPerDay');
assert(byLabel('Can switch back?')?.advanced === 'No' && byLabel('Becoming Advanced')?.beginner === 'Request it and an admin approves', 'permanent; request only (no GSTIN path)');
const custom = levelTableRows({ levelRules: { advanced: { capital: 300000 } } });
assert(custom.find((r) => r.label === 'Daily loss limit')?.advanced === '15% (₹45,000)', 'config overrides flow into the table');

const payload = buildLevelRulesPayload({ manualTarget: 2, manualCompleteStop: 10 });
assert(payload.rows.length === 11 && !JSON.stringify(payload).includes('profit') && payload.limits.advanced.daily === 15 && payload.limits.advanced.weekly === 30 && payload.limits.beginner.perTrade === 10 && payload.limits.beginner.capital === 100000 && payload.limits.advanced.capital === 200000, 'GET /level-rules payload: the rows plus each level\'s daily / weekly / per-trade percent and capital');

if (!failed) console.log('ALL PASS');
process.exit(process.exitCode ?? 0);
