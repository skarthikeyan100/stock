/**
 * `grid: true` fixes only the LIMIT PRICE of a hedge / follow-up buy (ContinuousHedgeBase.gridLimit): the first buy of the right plus multiples of `stop`,
 * at or below the price the buy would have been placed at. It never decides when to buy (no gridTick any more).
 * Run: npx tsc, then: node ./dist/test/gridLimit.test.js
 */
import SimpleContinuousStrategy from '../strategy/SimpleContinuousStrategy';
import SteppedSimpleContinuousStrategy from '../strategy/SteppedSimpleContinuousStrategy';
import DoubledOnceSimpleContinuousStrategy from '../strategy/DoubledOnceSimpleContinuousStrategy';
import DoubledAlwaysSimpleContinuousStrategy from '../strategy/DoubledAlwaysSimpleContinuousStrategy';
import AddOnStopSimpleContinuousStrategy from '../strategy/AddOnStopSimpleContinuousStrategy';
import ScaledHedgedStrategy from '../strategy/ScaledHedgedStrategy';
import AveragingStrategy from '../strategy/AveragingStrategy';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

for (const Cls of [SimpleContinuousStrategy, SteppedSimpleContinuousStrategy, DoubledOnceSimpleContinuousStrategy, DoubledAlwaysSimpleContinuousStrategy, AddOnStopSimpleContinuousStrategy, ScaledHedgedStrategy] as any[]) {
    console.log(Cls.name);
    const cfg: any = { initialQuantity: 65, target: 10, stop: 10, completeStop: 50, grid: true };
    const s: any = new Cls('GRID');
    s.cfg = () => cfg;
    s.state = { legs: {} };
    const leg = (id: string, right: 'CE' | 'PE', entry: number) => ({ id, right, entry, tsym: 'X', qty: 65, status: 'open' });
    assert(s.gridLimit('PE', 113) === undefined, 'a right never bought today has no grid: normal order price');
    s.state.legs = { L1: leg('L1', 'CE', 140), L2: leg('L2', 'PE', 100) };
    assert(s.gridLimit('PE', 113) === 110, 'first PE 100, premium 113 -> limit 110 (not 113)');
    assert(s.gridLimit('PE', 125) === 120, 'premium 125 -> limit 120');
    assert(s.gridLimit('PE', 110) === 110 && s.gridLimit('PE', 100) === 100, 'a premium exactly on a grid price is its own limit');
    assert(s.gridLimit('PE', 95) === 90, 'below the first buy the grid continues in steps of stop: 95 -> 90');
    assert(s.gridLimit('CE', 151) === 150, 'each right has its own grid: first CE 140, premium 151 -> 150');
    s.state.legs.L3 = leg('L3', 'PE', 120); // a later PE leg never moves the grid: the first one does
    assert(s.gridLimit('PE', 133) === 130, 'the grid stays on the FIRST PE leg (100): 133 -> 130');
    cfg.grid = false;
    assert(s.gridLimit('PE', 113) === undefined, 'grid false: normal order price');
    cfg.grid = true; cfg.stop = 0;
    assert(s.gridLimit('PE', 113) === undefined, 'no stop: no grid');
}
console.log('AveragingStrategy');
const avg: any = new (AveragingStrategy as any)('GRID');
avg.cfg = () => ({ grid: true, stop: 10 });
avg.state = { legs: { L1: { id: 'L1', right: 'CE', entry: 100, status: 'open' } } };
assert(avg.gridLimit('CE', 113) === undefined, 'Averaging keeps its own step distances: no grid price');
setTimeout(() => process.exit(process.exitCode ?? 0), 100);
