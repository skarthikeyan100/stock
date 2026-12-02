/**
 * Step-based stop distance (legExit.ts stepStopDistance) used by ScaledHedgedStrategy and ExperimentalScaledStrategy.
 * slDistance 50, initialQuantity 130, step (priceDiff) 10: 130 -> 50, 260 -> 40, 390 -> 30, 520 -> 20, 650 -> 10, never below the step.
 * Run: npx tsc, then: node ./dist/test/stepStop.test.js
 */
import assert from 'assert';
import { stepStopDistance } from '../strategy/legExit';

const cases: Array<[number, number]> = [[130, 50], [195, 50], [260, 40], [390, 30], [455, 30], [520, 20], [650, 10], [780, 10], [1300, 10]];
for (const [qty, want] of cases) {
    const got = stepStopDistance(qty, 130, 50, 10);
    assert.strictEqual(got, want, `qty ${qty}: stop ${got}, expected ${want}`);
    console.log(`PASS: qty ${qty} -> stop ${want}`);
}
assert.strictEqual(stepStopDistance(260, 130, 0, 10), 0, 'slDistance absent / 0: no stop');
assert.strictEqual(stepStopDistance(260, 0, 50, 10), 0, 'no initialQuantity: no stop');
assert.strictEqual(stepStopDistance(0, 130, 50, 10), 0, 'no quantity: no stop');
console.log('ALL TESTS PASSED');
