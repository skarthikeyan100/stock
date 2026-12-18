// The hedge of an open leg is sized by what is still to be recovered (14 Dec's PE 25800 prices).
import assert from 'assert';
import SizedByNeedSimpleContinuousStrategy from '../strategy/SizedByNeedSimpleContinuousStrategy';

const s: any = new SizedByNeedSimpleContinuousStrategy('Test');
s.cfg = () => ({ initialQuantity: 65, target: 10, stop: 10 });
const x: any = { id: 'L1', right: 'PE', entry: 98.85, qty: 130, soldQty: 0, soldValue: 0, status: 'open' };
const child = (id: string, qty: number, points: number) => ({ id, parentId: 'L1', right: 'CE', entry: 100, qty, soldQty: qty, soldValue: (100 + points) * qty, status: 'closed' });
const at = (ltp: number, ...kids: any[]) => {
    s.state.legs = Object.fromEntries([x, ...kids].map((l) => [l.id, l]));
    s.ticks.set(x, { ltp, at: Date.now() });
};
const qty = (full: number) => s.steppedHedgeQty(x, full);

at(88.55);
assert.strictEqual(qty(130), 130, 'step 1 is capped at the step size');
at(77.4, child('L2', 130, 10));
assert.strictEqual(qty(260), 260, 'step 2');
at(72.35, child('L2', 130, 10), child('L3', 260, 8));
assert.strictEqual(qty(390), 130, 'step 3 buys only what is needed');
at(70.3, child('L2', 130, 10), child('L3', 260, 8), child('L4', 130, 6));
assert.strictEqual(qty(520), 65, 'step 4');
assert(s.hedgePriceMet(x), 'still needs recovering');
at(87.85, child('L2', 130, 10), child('L3', 260, 8));
assert(s.needOf(x) < 0 && !s.hedgePriceMet(x), 'covered: nothing is bought');
console.log('sizedByNeedSimpleContinuous: OK');
process.exit(0);
