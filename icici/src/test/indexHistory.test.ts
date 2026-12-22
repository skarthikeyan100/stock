/**
 * The trading page chart's backfill buffer: one point per second, 10 minutes kept, NIFTY and SENSEX apart.
 * Run: npx tsc, then node ./dist/test/indexHistory.test.js
 */
import { recordIndexTick, indexHistory, clearIndexHistory, HISTORY_MS } from '../routes/indexHistory';

let failed = 0;
function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) { failed++; process.exitCode = 1; }
}

const T0 = 1_766_000_000_000; // a whole second

// One point per second: the last tick of a second wins.
clearIndexHistory();
recordIndexTick('NIFTY', { ltp: 100 }, T0 + 100);
recordIndexTick('NIFTY', { ltp: 101 }, T0 + 900);
recordIndexTick('NIFTY', { ltp: 102 }, T0 + 1000);
let h = indexHistory('NIFTY');
assert(h.length === 2, 'two seconds -> two points');
assert(h[0].t === T0 && h[0].ltp === 101, 'the later tick in a second replaces that second');
assert(h[1].t === T0 + 1000 && h[1].ltp === 102, 'the next second is a new point');

// NIFTY and SENSEX are kept apart.
recordIndexTick('SENSEX', { ltp: 80000 }, T0);
assert(indexHistory('SENSEX').length === 1 && indexHistory('NIFTY').length === 2, 'SENSEX points never land in NIFTY');

// Bad prices and a clock that steps back are ignored.
recordIndexTick('NIFTY', { ltp: 'x' }, T0 + 2000);
recordIndexTick('NIFTY', { ltp: 0 }, T0 + 2000);
recordIndexTick('NIFTY', null, T0 + 2000);
recordIndexTick('NIFTY', { ltp: 99 }, T0 - 5000);
h = indexHistory('NIFTY');
assert(h.length === 2 && h[1].ltp === 102, 'invalid ltp and out-of-order ticks are not recorded');

// A copy is returned.
h[0].ltp = 1;
assert(indexHistory('NIFTY')[0].ltp === 101, 'callers cannot change the buffer');

// 10 minutes kept.
clearIndexHistory();
for (let s = 0; s <= 900; s++) recordIndexTick('NIFTY', { ltp: 100 + s }, T0 + s * 1000);
h = indexHistory('NIFTY');
const last = T0 + 900_000;
assert(h[h.length - 1].t === last, 'the newest point is kept');
assert(h[0].t === last - HISTORY_MS, 'the oldest point is exactly 10 min old');
assert(h.length === 601, `601 points (10 min at 1/s, both ends): ${h.length}`);

console.log(failed ? `\n${failed} FAILED` : '\nALL TESTS PASSED');
process.exit(failed ? 1 : 0);
