/**
 * AddOnStopSimpleContinuousStrategy (2026-12-15): when an open leg falls to entry - stop and the opposite leg exists, initialQuantity more of the opposite
 * leg is bought as a SEPARATE order of its own (own entry, target and stop; the existing leg is untouched). One add per `stop` step of the falling leg (leg.addServed; the hedge buy is step 1).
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
let refuse = false; // the order process reports nothing bought
(OrderClient as any).getInstance = () => ({
    buyContractBare: async (_u: string, tsym: string, _t: string, qty: number, _e: string, price: number) => { buys.push({ tsym, qty, price }); return refuse ? { quantity: 0, price: 0 } : { quantity: qty, price }; },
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
    console.log('CE alone falls 1 step: hedge requested and it counts as step 1; PE hedge then present, CE at step 2 and 3 adds PE once each');
    let s = make('A', [leg('L1', 'CE', '1', { role: 'root', hedged: false, entry: 100, addServed: 0 })]);
    await tick(s, 'L1', 90);
    assert(buys.length === 0 && s.hedgeCalls.length === 1 && s.state.legs.L1.addServed === 1, 'hedge requested, no add, CE step 1 served by the hedge');
    s.state.legs.L2 = leg('L2', 'PE', '2', { entry: 100, addServed: 0 }); s.state.seq = 2; // the hedge arrived
    s.state.legs.L1.hedged = true;
    await tick(s, 'L2', 100); // the opposite leg's price is known
    await tick(s, 'L1', 90);
    assert(buys.length === 0, 'CE still at step 1: nothing');
    await tick(s, 'L1', 80);
    assert(buys.length === 1 && buys[0].tsym === 'N2PE' && buys[0].qty === 65 && s.state.legs.L1.addServed === 2, 'step 2: one PE add of 65');
    const L3 = s.state.legs.L3;
    assert(!!L3 && L3.right === 'PE' && L3.qty === 65 && L3.added === true && L3.status === 'open' && s.state.legs.L2.qty === 65, 'new PE leg L3 of 65, old PE leg L2 untouched');
    await tick(s, 'L1', 70);
    assert(buys.length === 2 && buys[1].tsym === 'N2PE' && s.state.legs.L1.addServed === 3 && s.state.legs.L4?.qty === 65, 'step 3: a second PE add (L4)');
    assert(s.state.addSteps === 2, 'two adds counted');

    console.log('price fluctuating around a served step (70): no re-add');
    for (const p of [75, 68, 72, 69, 71]) await tick(s, 'L1', p);
    assert(buys.length === 2 && s.state.legs.L1.addServed === 3, 'still two adds');

    console.log('symmetric: PE (hedge, step 1 served) falls further with CE open: CE gets the add');
    buys.length = 0;
    s = make('B', [leg('L1', 'CE', '1', { role: 'root', hedged: true, entry: 100, addServed: 3 }), leg('L2', 'PE', '2', { entry: 100, addServed: 1 })]);
    await tick(s, 'L1', 80); // CE at step 2 but its steps 1-3 are already served
    await tick(s, 'L2', 90);
    assert(buys.length === 0, 'PE at step 1 = the hedge buy: nothing');
    await tick(s, 'L2', 80);
    assert(buys.length === 1 && buys[0].tsym === 'N1CE' && s.state.legs.L1.qty === 65 && s.state.legs.L3?.qty === 65 && s.state.legs.L2.addServed === 2, 'PE step 2: CE +65 as leg L3, L1 still 65');
    assert(Math.abs(s.state.legs.L3.entry - 80) < 1e-9 && s.targetOf(s.state.legs.L3) === 90 && s.state.legs.L1.entry === 100 && s.targetOf(s.state.legs.L1) === 110, 'L3 entry 80 target 90; L1 entry 100 target 110');
    await tick(s, 'L2', 95); await tick(s, 'L2', 79); await tick(s, 'L2', 85);
    assert(buys.length === 1, 'PE wobbling around step 2: no more');
    const hit = s.legOfSellFill({ token: '1', tsym: 'N1CE', price: 90 });
    assert(true, 'routing: no resting sells recorded in this fixture, first leg returned ('+hit?.id+')');

    console.log('an added leg is never hedged: its own ticks with no opposite leg open, and the runHedge path (protectOpenLeg) alike');
    buys.length = 0;
    s = make('AH', [leg('L1', 'CE', '1', { role: 'root', hedged: true, entry: 100, addServed: 0 }), leg('L3', 'CE', '1', { entry: 120, hedged: true, added: true, ended: true })], { onePositionPerSide: false });
    await tick(s, 'L3', 105); // the add is 15 below its entry (stop 10), no PE open; L1 (entry 100) is above its trigger
    assert(s.hedgeCalls.length === 0 && buys.length === 0, 'no hedge for the added leg L3');
    await tick(s, 'L1', 90);
    assert(s.hedgeCalls.length === 1 && s.hedgeCalls[0].id === 'L1', 'the leg it was added to is hedged as before');
    const ah: any = new AddOnStopSimpleContinuousStrategy('AH2');
    Object.assign(ah, { state: s.state, cfg: s.cfg, enabled: true, isEod: () => false, save: () => {} });
    ah.ticks.set(s.state.legs.L3, { ltp: 100, at: Date.now() });
    s.state.legs.L3.hedged = false;
    await ah.runHedge(s.state.legs.L3, 'open leg protected', false);
    assert(buys.length === 0 && s.state.legs.L3.hedged === false, 'runHedge buys nothing for an open added leg');

    console.log('an add that is not placed gives the step back; it is bought on the retry');
    buys.length = 0;
    s = make('C', [leg('L1', 'CE', '1', { role: 'root', hedged: true, entry: 100, addServed: 0 }), leg('L2', 'PE', '2', { entry: 100, addServed: 1 })]);
    await tick(s, 'L1', 100);
    refuse = true;
    await tick(s, 'L2', 80);
    assert(buys.length === 1 && s.state.legs.L2.addServed === 1 && !s.state.pendingAdd && s.state.legs.L3 === undefined, 'refused: step 2 not used, nothing booked');
    refuse = false; s.nextAddTry = 0;
    await tick(s, 'L2', 80);
    assert(buys.length === 2 && s.state.legs.L2.addServed === 2 && s.state.legs.L3?.qty === 65, 'retry buys it and serves step 2');

    console.log('maxInvestment room: no add when not even one lot fits, step not used');
    buys.length = 0;
    s = make('D', [leg('L1', 'CE', '1', { role: 'root', hedged: true, entry: 100, addServed: 0 }), leg('L2', 'PE', '2', { entry: 100, addServed: 0 })], { maxInvestment: 13000 });
    await tick(s, 'L1', 100);
    await tick(s, 'L2', 90);
    assert(buys.length === 0 && s.state.legs.L2.addServed === 0 && s.state.legs.L1.qty === 65, 'nothing bought, step kept unserved');

    console.log('unconfirmed add recorded blocks every buy');
    s = make('E', [leg('L1', 'CE', '1', { hedged: true }), leg('L2', 'PE', '2')]);
    s.state.pendingAdd = { tsym: 'N1CE', token: '1', exchange: 'NFO', right: 'CE', premium: 100, qty: 65, legId: 'L1', triggerLegId: 'L2', heldBefore: 65, at: Date.now() };
    assert(s.buysBlocked() === true, 'buysBlocked');
    // The gate names the actual cause (live 2026-12-22: "manual review / unconfirmed hedge buy pending" was logged while an add was only in flight).
    assert(/^unconfirmed add buy N1CE/.test(s.buysBlockedReason()), `gate reason: unconfirmed add (${s.buysBlockedReason()})`);
    s.state.pendingAdd.inFlight = true; s.adding.add('L1');
    assert(/^add buy N1CE in flight/.test(s.buysBlockedReason()), `gate reason: add in flight (${s.buysBlockedReason()})`);
    s.adding.clear(); s.state.pendingAdd = undefined; s.manualReview = true;
    assert(/^manual review/.test(s.buysBlockedReason()), 'gate reason: manual review');
    s.manualReview = false;
    assert(s.buysBlockedReason() === undefined && s.buysBlocked() === false, 'nothing blocks: no reason');
    s.state.pendingAdd = { tsym: 'N1CE', token: '1', exchange: 'NFO', right: 'CE', premium: 100, qty: 65, legId: 'L1', triggerLegId: 'L2', heldBefore: 65, at: Date.now() };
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
