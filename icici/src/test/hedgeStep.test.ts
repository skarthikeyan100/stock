/**
 * Hedge-level stepping of the four continuous hedge strategies (ContinuousHedgeBase): each level above 1 takes hedgeStepPoints off the target
 * and adds it to the stop. The level is how many priceDiff the protected leg is below its entry when the hedge is bought.
 * Run: npx tsc, then: node ./dist/test/hedgeStep.test.js
 */
import SimpleContinuousStrategy from '../strategy/SimpleContinuousStrategy';
import DoubledSimpleContinuousStrategy from '../strategy/DoubledSimpleContinuousStrategy';
import ScaledHedgedStrategy from '../strategy/ScaledHedgedStrategy';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

for (const Cls of [SimpleContinuousStrategy, DoubledSimpleContinuousStrategy, ScaledHedgedStrategy] as any[]) {
    console.log(Cls.name);
    const cfg: any = { initialQuantity: 65, priceDiff: 10, slDistance: 10, hedgeStepPoints: 2 };
    const s: any = new Cls('STEP');
    s.cfg = () => cfg;
    const leg = (hedgeLevel?: number, qty = 65) => ({ tsym: 'X', entry: 100, qty, soldQty: 0, sellPrice: 0, hedgeLevel });
    const got = [undefined, 1, 2, 3, 9].map((n) => `${s.targetOf(leg(n)) - 100}/${s.stopDistance(leg(n))}`).join(' ');
    assert(got === '10/10 10/10 8/12 6/14 2/26', `target/stop by level, target floored at 2 (got ${got})`);
    assert(s.targetOf(leg(1, 260)) === 110 && s.stopDistance(leg(1, 260)) === 10, 'quantity does not move target or stop');
    assert(!s.exitReason(leg(2), 89) && s.exitReason(leg(2), 88)?.label === 'STOP LOSS', 'level 2 stops at -12');
    assert(s.hedgeLevelFor({ entry: 100, lastLtp: 90 }) === 1 && s.hedgeLevelFor({ entry: 100, lastLtp: 80 }) === 2 && s.hedgeLevelFor({ entry: 100, lastLtp: 69 }) === 3, 'level = priceDiff steps of the protected leg');
    cfg.hedgeStepPoints = 0;
    assert(s.targetOf(leg(3)) === 110 && s.stopDistance(leg(3)) === 10, 'no hedgeStepPoints: no stepping');
    cfg.slDistance = 0;
    cfg.hedgeStepPoints = 2;
    assert(s.stopDistance(leg(3)) === 0, 'no slDistance: no stop');
}
setTimeout(() => process.exit(process.exitCode ?? 0), 100);
