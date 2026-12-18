// DoubledAlwaysSimpleContinuous: successive hedges against the same open leg double every time (Stepped grows by step).
import assert from 'assert';
import SteppedSimpleContinuousStrategy from '../strategy/SteppedSimpleContinuousStrategy';
import DoubledAlwaysSimpleContinuousStrategy from '../strategy/DoubledAlwaysSimpleContinuousStrategy';
import { MAX_HEDGE_STEP } from '../strategy/SteppedSimpleContinuousStrategy';

const sizes = (Cls: any): number[] => {
    const s: any = new Cls('Test');
    return [1, 2, 3, 4].map((step) => s.stepMultiple(step) * 65);
};

assert.deepStrictEqual(sizes(SteppedSimpleContinuousStrategy), [130, 260, 390, 520]);
assert.deepStrictEqual(sizes(DoubledAlwaysSimpleContinuousStrategy), [130, 260, 520, 1040]); // 2x, 4x, 8x, 16x
const d: any = new DoubledAlwaysSimpleContinuousStrategy('Test');
assert.strictEqual(d.stepMultiple(MAX_HEDGE_STEP) * 65, 1040); // the largest hedge: the step is capped at MAX_HEDGE_STEP by the caller
assert.strictEqual(d.name, 'DoubledAlwaysSimpleContinuousStrategy');
console.log('doubledAlwaysSimpleContinuous: OK');
process.exit(0);
