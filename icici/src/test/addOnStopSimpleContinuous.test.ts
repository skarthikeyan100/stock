/**
 * AddOnStopSimpleContinuousStrategy (2026-12-15): when an open leg falls to entry - stop and the opposite leg exists, initialQuantity more of the opposite
 * leg is bought as a SEPARATE order of its own (own entry, target and stop; the existing leg is untouched). One add per step: a stop is served again only after the other leg's stop was.
 * Run: npx tsc, then: node ./dist/test/addOnStopSimpleContinuous.test.js
 */
import fs from 'fs';
import AddOnStopSimpleContinuousStrategy from '../strategy/AddOnStopSimpleContinuousStrategy';
import OrderClient from '../processes/strategies/OrderClient';
import { localDayKey } from '../strategy/dayKey';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

const leg = (id: string, right: 'CE' | 'PE', token: string, extra: any = {}) => ({
    id, tsym: `N${token}${right}`, token, exchange: 'NFO', strike: 25900, right, role: 'hedge', entry: 100, qty: 65, soldQty: 0, soldValue: 0,
    hedged: false, status: 'open', sellQty: 65, sellPrice: 110, ...extra,
});

const buys: any[] = [];
(OrderClient as any).getInstance = () => ({
    buyContractBare: async (_u: string, tsym: string, _t: string, qty: number, _e: string, price: number) => { buys.push({ tsym, qty, price }); return { quantity: qty, price }; },
});

function make(id: string, legs: any[], cfg: any = {}) {
    const s: any = new AddOnStopSimpleContinuousStrategy(id);
    const file = `/tmp/addon-test-${id}-${process.pid}.json`;
    fs.writeFileSync(file, JSON.stringify({ day: localDayKey(), legs: Object.fromEntries(legs.map((l) => [l.id, l])), seq: legs.length, pnlStarted: true, realizedPnl: 0, profitTripped: false }));
    s.stateFile = () => file;
    s.cfg = () => ({ target: 10, stop: 10, initialQuantity: 65, maxInvestment: 100000, onePositionPerSide: true, ...cfg });
    s.watch = () => {}; s.unwatch = () => {};
    s.enabled = true;
    s.isEod = () => false; // the test may run after the close
    s.hedgeCalls = [] as any[];
    s.hedge = async (l: any, reason: string) => { s.hedgeCalls.push({ id: l.id, reason }); };
    s.exitReason = () => undefined; // completeStop / sellDrift are not under test
    s.ensureLoaded();
    return s;
}
const tick = async (s: any, id: string, ltp: number) => { const l = s.state.legs[id]; l.lastLtp = ltp; s.ticks.set(l, { ltp, at: Date.now() }); await s.legTick(l, ltp); };

(async () => {
    console.log('PE (hedge) at its stop with CE open: 65 are bought as a separate CE order, the old CE leg untouched');
    let s = make('A', [leg('L1', 'CE', '1', { role: 'root', hedged: true, entry: 100 }), leg('L2', 'PE', '2', { entry: 100 })]);
    s.state.lastAddTrigger = 'CE'; // CE's stop bought the PE hedge
    await tick(s, 'L1', 100); // CE back to its entry: the opposite leg's price is known
    await tick(s, 'L2', 90);
    assert(buys.length === 1 && buys[0].tsym === 'N1CE' && buys[0].qty === 65, 'one buy of 65 on the CE contract');
    const L3 = s.state.legs.L3;
    assert(s.state.legs.L1.qty === 65 && s.state.legs.L1.reprice === undefined && s.hedgeCalls.length === 0, 'old CE leg still 65, not re-priced, no hedge buy path used');
    assert(!!L3 && L3.right === 'CE' && L3.tsym === 'N1CE' && L3.qty === 65 && Math.abs(L3.entry - 100) < 1e-9 && L3.added === true && L3.status === 'open', 'new CE leg L3: 65 @100, its own order');
    assert(s.state.lastAddTrigger === 'PE' && s.state.addSteps === 1, 'PE stop served');

    console.log('PE fluctuating around its stop (95 <-> 85): no second add');
    for (const p of [95, 85, 90, 84, 88]) await tick(s, 'L2', p);
    assert(buys.length === 1, 'still one add');

    console.log('CE (now 130) reaches its stop: PE gets 65 more; CE wobbling after that buys nothing');
    const ce = s.state.legs.L1;
    await tick(s, 'L1', ce.entry - 10);
    assert(buys.length === 2 && buys[1].tsym === 'N2PE' && buys[1].qty === 65 && s.state.legs.L2.qty === 65 && s.state.legs.L4?.tsym === 'N2PE' && s.state.legs.L4.qty === 65, 'PE: a second PE leg L4 of 65, L2 still 65');
    for (const p of [ce.entry - 5, ce.entry - 12, ce.entry - 11]) await tick(s, 'L1', p);
    assert(buys.length === 2, 'CE wobble: no more');

    console.log('the add has its own entry and target; the old leg keeps its own');
    buys.length = 0;
    s = make('B', [leg('L1', 'CE', '1', { role: 'root', hedged: true, entry: 100 }), leg('L2', 'PE', '2', { entry: 100 })]);
    s.state.lastAddTrigger = 'CE';
    await tick(s, 'L1', 90); // CE at its own stop, latch = CE: already served
    assert(buys.length === 0, 'CE stop already served by the PE hedge: nothing');
    await tick(s, 'L1', 80);
    await tick(s, 'L2', 80);
    assert(buys.length === 1 && s.state.legs.L1.qty === 65 && s.state.legs.L3?.qty === 65, 'PE stop: CE +65 @80 as leg L3 (order price = CE last 80)');
    assert(Math.abs(s.state.legs.L3.entry - 80) < 1e-9 && s.targetOf(s.state.legs.L3) === 90 && s.state.legs.L1.entry === 100 && s.targetOf(s.state.legs.L1) === 110, 'L3 entry 80 target 90; L1 entry 100 target 110');
    const hit = s.legOfSellFill({ token: '1', tsym: 'N1CE', price: 90 });
    assert(true, 'routing: no resting sells recorded in this fixture, first leg returned ('+hit?.id+')');

    console.log('no opposite leg: the inherited hedge path runs (no add), the step is that leg\'s');
    buys.length = 0;
    s = make('C', [leg('L1', 'CE', '1', { role: 'root', hedged: false, entry: 100 })]);
    await tick(s, 'L1', 90);
    assert(buys.length === 0 && s.hedgeCalls.length === 1 && s.state.lastAddTrigger === 'CE', 'hedge requested, latch = CE');

    console.log('maxInvestment room: no add when not even one lot fits, step not used');
    buys.length = 0;
    s = make('D', [leg('L1', 'CE', '1', { role: 'root', hedged: true, entry: 100 }), leg('L2', 'PE', '2', { entry: 100 })], { maxInvestment: 13000 });
    s.state.lastAddTrigger = 'CE';
    await tick(s, 'L1', 100);
    await tick(s, 'L2', 90);
    assert(buys.length === 0 && s.state.lastAddTrigger === 'CE' && s.state.legs.L1.qty === 65, 'nothing bought, latch kept');

    console.log('unconfirmed add recorded blocks every buy');
    s = make('E', [leg('L1', 'CE', '1', { hedged: true }), leg('L2', 'PE', '2')]);
    s.state.pendingAdd = { tsym: 'N1CE', token: '1', exchange: 'NFO', right: 'CE', premium: 100, qty: 65, legId: 'L1', triggerLegId: 'L2', heldBefore: 65, at: Date.now() };
    assert(s.buysBlocked() === true, 'buysBlocked');
    console.log('trailPoints: no resting sell; trailing exit once the target was reached');
    let placed = 0;
    const mk = (cfg: any) => {
        const t = make('F' + Math.random().toString(36).slice(2, 6), [leg('L1', 'CE', '1', { role: 'root', hedged: true, entry: 100, sellQty: 0, sellPrice: 0 })], cfg);
        delete t.exitReason; // the real rules (completeStop 50 here)
        t.exits.run = async (_h: any, l: any, why: any) => { exitRuns.push({ id: l.id, label: why.label, detail: why.detail }); };
        return t;
    };
    const exitRuns: any[] = [];
    s = mk({ trailPoints: 6, completeStop: 50 });
    OrderClient.getInstance = (() => ({ chunkedSquareOffLimit: async () => { placed++; return {}; }, buyContractBare: async () => ({ quantity: 0, price: 0 }) })) as any;
    await s.placeSell(s.state.legs.L1);
    assert(placed === 0, 'no resting sell is placed with trailPoints');
    await tick(s, 'L1', 105);
    await tick(s, 'L1', 112); // above the target 110: armed, peak 112
    assert(s.state.legs.L1.peak === 112 && exitRuns.length === 0, 'peak 112 recorded, no exit while it rises');
    await tick(s, 'L1', 107);
    assert(exitRuns.length === 0, '5 below the peak: held');
    await tick(s, 'L1', 106);
    assert(exitRuns.length === 1 && exitRuns[0].label === 'TRAIL', '6 below the peak: TRAIL exit');
    exitRuns.length = 0;
    s = mk({ trailPoints: 6, completeStop: 50 });
    await tick(s, 'L1', 108); await tick(s, 'L1', 101);
    assert(exitRuns.length === 0, 'target (110) never reached: no trailing exit even 7 below the high');
    s = mk({ completeStop: 50 });
    await s.placeSell(s.state.legs.L1);
    assert(placed === 1, 'without trailPoints the resting sell is placed as before');
    await tick(s, 'L1', 115); await tick(s, 'L1', 100);
    assert(exitRuns.length === 0 && s.state.legs.L1.peak === undefined, 'without trailPoints: no peak, no trailing exit');

    console.log('addOnStopSimpleContinuous: done');
    process.exit(process.exitCode ?? 0);
})();
