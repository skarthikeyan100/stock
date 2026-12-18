/**
 * trailPoints (src/strategy/TrailExit.ts, hooked in ContinuousHedgeBase): the pure rule, and the hooks on SimpleContinuous and SteppedSimpleContinuous
 * (no resting sell; TRAIL exit once the target was reached; completeStop first; off when absent; refused / ignored for Averaging).
 * Run: npx tsc, then: node ./dist/test/trailExit.test.js   (scripts/claude/isolated-test.sh trailExit)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import TrailExit from '../strategy/TrailExit';
import SimpleContinuousStrategy from '../strategy/SimpleContinuousStrategy';
import SteppedSimpleContinuousStrategy from '../strategy/SteppedSimpleContinuousStrategy';
import AveragingStrategy from '../strategy/AveragingStrategy';
import OrderClient from '../processes/strategies/OrderClient';
import { localDayKey } from '../strategy/dayKey';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

console.log('TrailExit pure rule');
assert(TrailExit.points({ trailPoints: 6 }) === 6 && TrailExit.points({}) === 0 && TrailExit.points({ trailPoints: 0 }) === 0 && TrailExit.points({ trailPoints: 'x' }) === 0 && TrailExit.points(undefined) === 0, 'points: positive number, else 0');
const l: any = { tsym: 'X', entry: 100 };
assert(TrailExit.noteHigh(l, 105, 110) === false && l.peak === 105, 'a high below the target is kept but not saved');
assert(TrailExit.noteHigh(l, 104, 110) === false && l.peak === 105, 'a lower tick does not lower the high');
assert(TrailExit.noteHigh(l, 112, 110) === true && l.peak === 112, 'a high at/above the target asks for a save');
assert(TrailExit.reason(l, 107, 110, 6) === undefined, '5 below the high: no exit');
assert(TrailExit.reason(l, 106, 110, 6)?.label === 'TRAIL', 'exactly 6 below the high: exit');
assert(TrailExit.reason({ tsym: 'X', entry: 100, peak: 108 }, 100, 110, 6) === undefined, 'target never reached: no exit');
assert(TrailExit.reason(l, 100, 110, 0) === undefined, 'trail 0: off');

let placed = 0;
(OrderClient as any).getInstance = () => ({ chunkedSquareOffLimit: async () => { placed++; return {}; } });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-test-'));
const runs: any[] = [];
function make(Cls: any, id: string, cfg: any) {
    const leg = { id: 'L1', tsym: 'NCE', token: '1', exchange: 'NFO', strike: 25000, right: 'CE', role: 'root', entry: 100, qty: 65, soldQty: 0, soldValue: 0, hedged: true, status: 'open', sellQty: 0, sellPrice: 0 };
    const file = path.join(dir, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ day: localDayKey(), legs: { L1: leg }, seq: 1, pnlStarted: true, realizedPnl: 0, profitTripped: false }));
    const s: any = new Cls(id);
    s.stateFile = () => file;
    s.watch = () => {}; s.unwatch = () => {};
    s.enabled = true; s.isStopped = () => false; s.isEod = () => false;
    s.cfg = () => ({ target: 10, stop: 10, completeStop: 50, initialQuantity: 65, maxInvestment: 100000, onePositionPerSide: true, maxProfit: 1_000_000, ...cfg });
    s.hedge = async () => {};
    s.exits.run = async (_h: any, lg: any, why: any) => { runs.push({ id: lg.id, label: why.label }); };
    s.ensureLoaded();
    return s;
}
const tick = async (s: any, ltp: number) => { const lg = s.state.legs.L1; lg.lastLtp = ltp; s.ticks.set(lg, { ltp, at: Date.now() }); await s.legTick(lg, ltp); };

(async () => {
    for (const [name, Cls] of [['SimpleContinuous', SimpleContinuousStrategy], ['SteppedSimpleContinuous', SteppedSimpleContinuousStrategy]] as const) {
        console.log(`${name} with trailPoints 6`);
        placed = 0; runs.length = 0;
        let s = make(Cls, `${name}-T`, { trailPoints: 6 });
        await s.placeSell(s.state.legs.L1);
        assert(placed === 0, 'no resting sell');
        await tick(s, 112);
        assert(s.state.legs.L1.peak === 112 && runs.length === 0, 'high recorded');
        await tick(s, 107);
        assert(runs.length === 0, '5 below the high: held');
        await tick(s, 106);
        assert(runs.length === 1 && runs[0].label === 'TRAIL', '6 below the high: TRAIL exit');
        runs.length = 0;
        s = make(Cls, `${name}-S`, { trailPoints: 6 });
        await tick(s, 112); await tick(s, 50);
        assert(runs.length === 1 && runs[0].label === 'STOP LOSS', 'completeStop wins over the trail');
        runs.length = 0; placed = 0;
        s = make(Cls, `${name}-O`, {});
        await s.placeSell(s.state.legs.L1);
        await tick(s, 115); await tick(s, 100);
        assert(placed === 1 && runs.length === 0 && s.state.legs.L1.peak === undefined, 'without trailPoints: resting sell placed, no peak, no trail exit');
    }
    console.log('Averaging never trails');
    placed = 0; runs.length = 0;
    const a = make(AveragingStrategy, 'AVG', { trailPoints: 6 });
    await a.placeSell(a.state.legs.L1);
    assert(placed === 1 && a.trailPoints() === 0, 'resting sell still placed, trailPoints() is 0');
    console.log('trailExit: done');
    process.exit(process.exitCode ?? 0);
})();
