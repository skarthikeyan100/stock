/**
 * Target and stop of the continuous hedge strategies (ContinuousHedgeBase) are fixed: entry + target and entry - completeStop for every leg,
 * whatever its hedge level or quantity (hedge-level stepping removed 2026-12-16).
 * Run: npx tsc, then: node ./dist/test/hedgeStep.test.js
 */
import SimpleContinuousStrategy from '../strategy/SimpleContinuousStrategy';
import SteppedSimpleContinuousStrategy from '../strategy/SteppedSimpleContinuousStrategy';
import ScaledHedgedStrategy from '../strategy/ScaledHedgedStrategy';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

for (const Cls of [SimpleContinuousStrategy, SteppedSimpleContinuousStrategy, ScaledHedgedStrategy] as any[]) {
    console.log(Cls.name);
    const cfg: any = { initialQuantity: 65, target: 10, stop: 10, completeStop: 10, hedgeStepPoints: 2 };
    const s: any = new Cls('STEP');
    s.cfg = () => cfg;
    const leg = (hedgeLevel?: number, qty = 65) => ({ tsym: 'X', entry: 100, qty, soldQty: 0, sellPrice: 0, hedgeLevel });
    const got = [undefined, 1, 2, 3, 9].map((n) => `${s.targetOf(leg(n)) - 100}/${s.completeStopDistance(leg(n))}`).join(' ');
    assert(got === '10/10 10/10 10/10 10/10 10/10', `target/stop are the same at every level, hedgeStepPoints ignored (got ${got})`);
    assert(s.targetOf(leg(1, 260)) === 110 && s.completeStopDistance(leg(1, 260)) === 10, 'quantity does not move target or stop');
    assert(!s.exitReason(leg(2), 91) && s.exitReason(leg(2), 90)?.label === 'STOP LOSS', 'a leg stops at -10 whatever its level');
    assert(s.hedgeLevelFor({ entry: 100, lastLtp: 90 }) === 1 && s.hedgeLevelFor({ entry: 100, lastLtp: 80 }) === 2 && s.hedgeLevelFor({ entry: 100, lastLtp: 69 }) === 3, 'level = `stop` steps of the protected leg (sizes ScaledHedged hedges only)');
    cfg.completeStop = 0;
    assert(s.completeStopDistance(leg(3)) === 0, 'no completeStop: no stop');
}
setTimeout(() => process.exit(process.exitCode ?? 0), 100);
