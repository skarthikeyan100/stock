// DoubledOnceSimpleContinuous: a hedge is always 2 x the quantity of the leg it protects, whatever the step (Stepped grows by step).
import assert from 'assert';
import SteppedSimpleContinuousStrategy from '../strategy/SteppedSimpleContinuousStrategy';
import DoubledOnceSimpleContinuousStrategy from '../strategy/DoubledOnceSimpleContinuousStrategy';

const sizes = (Cls: any): number[] => {
    const s: any = new Cls('Test');
    return [1, 2, 3, 4].map((step) => s.stepMultiple(step) * 65);
};

assert.deepStrictEqual(sizes(SteppedSimpleContinuousStrategy), [130, 260, 390, 520]);
assert.deepStrictEqual(sizes(DoubledOnceSimpleContinuousStrategy), [130, 130, 130, 130]); // x the protected leg's quantity (65 here)
const d: any = new DoubledOnceSimpleContinuousStrategy('Test');
for (const step of [1, 2, 3, 4, 7]) assert.strictEqual(d.stepMultiple(step) * 130, 260); // CE 130 -> PE 260, every time
for (const step of [1, 2, 3]) assert.strictEqual(d.stepMultiple(step) * 260, 520); // PE 260 left open -> CE 520
assert.strictEqual(d.unitQuantity(), 0);
assert.strictEqual(d.name, 'DoubledOnceSimpleContinuousStrategy');
console.log('doubledOnceSimpleContinuous: OK');
process.exit(0);
