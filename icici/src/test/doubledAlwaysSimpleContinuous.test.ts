// DoubledAlwaysSimpleContinuous: successive hedges against the same open leg double every time (Stepped grows by step).
import assert from 'assert';
import SteppedSimpleContinuousStrategy from '../strategy/SteppedSimpleContinuousStrategy';
import DoubledAlwaysSimpleContinuousStrategy from '../strategy/DoubledAlwaysSimpleContinuousStrategy';
import { MAX_HEDGE_STEP } from '../strategy/SteppedSimpleContinuousStrategy';

const sizes = (Cls: any): number[] => {
    const s: any = new Cls('Test');
    return [1, 2, 3, 4].map((step) => s.stepMultiple(step) * 65);
};

assert.deepStrictEqual(sizes(SteppedSimpleContinuousStrategy), [130, 260, 390, 520]); // the multiples only; the step is capped at maxHedgeStep()
assert.deepStrictEqual(sizes(DoubledAlwaysSimpleContinuousStrategy), [130, 260, 520, 1040]); // 2x, 4x, 8x, 16x as multiples; capped at step 3 by maxHedgeStep()
const d: any = new DoubledAlwaysSimpleContinuousStrategy('Test');
assert.strictEqual(MAX_HEDGE_STEP, 3);
assert.strictEqual(d.maxHedgeStep(), 3);
assert.strictEqual(d.stepMultiple(d.maxHedgeStep()) * 65, 520); // the largest hedge: 8x
assert.strictEqual(new SteppedSimpleContinuousStrategy('Test')['stepMultiple'](new SteppedSimpleContinuousStrategy('Test')['maxHedgeStep']()) * 65, 390); // Stepped: 6x
assert.strictEqual(d.name, 'DoubledAlwaysSimpleContinuousStrategy');
console.log('doubledAlwaysSimpleContinuous: OK');
process.exit(0);
