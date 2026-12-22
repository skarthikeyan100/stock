/**
 * SteppedSimpleContinuousStrategy hedge sizing: 2x the causing leg, cut to what maxInvestment pays for; a hedge the cap
 * blocks does nothing (no buy, no retry). Also the follow-ups of a closed leg, the side check, and the type's registration.
 * Run: npx tsc, then: MOCK_BROKER=true node ./dist/test/doubledSimpleContinuous.test.js
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import SteppedSimpleContinuousStrategy from '../strategy/SteppedSimpleContinuousStrategy';
import OrderClient from '../processes/strategies/OrderClient';
import { localDayKey } from '../strategy/dayKey';
import { createStrategy } from '../strategy/StrategyFactory';
import { validateConfigFile } from '../prism/configValidation';
const legOps = require('../strategy/LegBrokerOps');

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

let picks = 0;
let buys: number[] = [];
legOps.brokerLegOps = () => ({ pickContract: async (_u: string, _l: number, right: string) => { picks++; return { tradingSymbol: `N${right}`, token: `9${right}`, exchange: 'NFO', strike: 25000, premium: 100 }; } });
(OrderClient.getInstance() as any).buyContractBare = async (_u: string, _t: string, _k: string, quantity: number, _e: string, price: number) => { buys.push(quantity); return { quantity, price }; };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubled-test-'));

const closedAt = (price: number, extra: any = {}) => ({ status: 'closed', soldQty: 65, soldValue: 65 * price, sellQty: 0, ...extra });

function make(id: string, maxInvestment: number, extra: any = {}, others: any[] = [], Cls: any = SteppedSimpleContinuousStrategy) {
    const leg = { id: 'L1', tsym: 'NCE', token: '1', exchange: 'NFO', strike: 25000, right: 'CE', role: 'root', entry: 100, qty: 65, soldQty: 0, soldValue: 0, hedged: false, status: 'open', sellQty: 65, sellPrice: 120, ...extra };
    const file = path.join(dir, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ day: localDayKey(), legs: Object.fromEntries([leg, ...others.map((o) => ({ ...leg, ...o }))].map((l) => [l.id, l])), seq: 1 + others.length, pnlStarted: true, realizedPnl: 0, profitTripped: false }));
    const s: any = new Cls(id);
    s.stateFile = () => file;
    s.watch = () => {}; s.unwatch = () => {}; s.placeSell = async () => {};
    s.enabled = true;
    s.isStopped = () => false;
    s.cfg = () => ({ target: 20, stop: 20, maxInvestment, onePositionPerSide: true, maxProfit: 1_000_000, broker: 'paper' });
    s.ensureLoaded();
    // A hedge of an open leg is bought only on a recent tick (updateOptionPrice records it before legTick): record it here too.
    const legTick = s.legTick.bind(s);
    s.legTick = (l: any, ltp: number) => { s.ticks.set(l, { ltp, at: Date.now() }); return legTick(l, ltp); };
    s.lastNiftyLtp = 25000;
    picks = 0; buys = [];
    return s;
}

(async () => {
    console.log('hedge is twice the causing leg');
    let s = make('A', 100_000);
    await s.legTick(s.state.legs.L1, 79);
    assert(buys.join() === '130', `bought 130 (got ${buys})`);

    console.log('hedge is cut to the whole lots under maxInvestment');
    s = make('B', 100_000, { qty: 520 });
    await s.legTick(s.state.legs.L1, 79);
    assert(buys.join() === '455', `52000 invested, 7 lots fit (got ${buys})`);

    console.log('cap blocks the hedge: nothing happens, on this tick or later ones');
    s = make('C', 8_000);
    for (let i = 0; i < 20; i++) await s.legTick(s.state.legs.L1, 79);
    s.lastWaitingHedgeRetry = 0;
    await s.retryWaitingHedges();
    assert(buys.length === 0, 'no buy');
    assert(picks === 1, `one contract lookup (got ${picks})`);
    assert(!s.state.legs.L1.hedgeWaiting && !s.state.legs.L1.pendingHedge, 'nothing left waiting or pending');

    console.log('maxInvestment raised: a blocked leg that still needs its hedge gets it');
    const retry = async (st: any) => { st.lastWaitingHedgeRetry = 0; await st.retryWaitingHedges(); };
    const raise = (st: any) => { const c = st.cfg(); st.cfg = () => ({ ...c, maxInvestment: 100_000 }); };
    s = make('C2', 8_000);
    await s.legTick(s.state.legs.L1, 79);
    raise(s);
    await retry(s);
    assert(buys.length === 0, 'no buy before the leg ticks: its price decides');
    await s.legTick(s.state.legs.L1, 79);
    assert(buys.join() === '130', `still adverse: bought 130 (got ${buys})`);

    s = make('C3', 8_000);
    await s.legTick(s.state.legs.L1, 79);
    raise(s);
    await retry(s);
    await s.legTick(s.state.legs.L1, 95);
    assert(buys.length === 0, 'price recovered: no hedge');

    s = make('C4', 5_000, closedAt(80));
    await s.afterLegClosed(s.state.legs.L1);
    await retry(s);
    assert(buys.length === 0, 'closed leg, same cap: nothing');
    raise(s);
    await retry(s);
    assert(buys.join() === '130', `closed leg with nothing open: bought 130 (got ${buys})`);

    console.log('hedge leg closed at target with nothing else open: no same-side re-buy, the cycle restarts');
    s = make('D', 100_000, closedAt(120, { role: 'hedge' }));
    await s.afterLegClosed(s.state.legs.L1);
    assert(buys.length === 0 && s.state.legs.L1.restarted === true && !s.state.legs.L2, `nothing bought, restarted (got ${buys})`);

    console.log('leg closed at a loss: opposite right, doubled');
    s = make('E', 100_000, closedAt(80));
    await s.afterLegClosed(s.state.legs.L1);
    assert(buys.join() === '130' && s.state.legs.L2?.right === 'PE', `130 PE (got ${buys} ${s.state.legs.L2?.right})`);

    console.log('leg closed at target with one leg open: the open leg is protected, twice ITS quantity');
    s = make('F', 100_000, closedAt(120, { hedged: true }), [{ id: 'L2', right: 'PE', token: '2', tsym: 'NPE2', role: 'hedge', status: 'open', qty: 130, soldQty: 0, soldValue: 0, hedged: false }]);
    s.ticks.set(s.state.legs.L2, { ltp: 79, at: Date.now() });
    await s.afterLegClosed(s.state.legs.L1);
    assert(buys.join() === '260' && s.state.legs.L3?.right === 'CE' && s.state.legs.L3?.parentId === 'L2', `260 CE for L2 (got ${buys})`);

    console.log('leg closed at a loss with an open leg of its right: the follow-up uses up a step of that open leg (header 3c)');
    s = make('F2', 100_000, closedAt(80, { hedged: true }), [{ id: 'L2', right: 'CE', token: '3', tsym: 'NCE3', role: 'hedge', status: 'open', qty: 65, soldQty: 0, soldValue: 0, hedged: false }]);
    s.cfg = () => ({ target: 20, stop: 20, maxInvestment: 100_000, maxProfit: 1_000_000, broker: 'paper' });
    assert(s.hedgeStepOf(s.state.legs.L2) === 1, 'open CE at step 1');
    s.state.legs.L1.hedged = false;
    await s.afterLegClosed(s.state.legs.L1);
    const f2 = s.state.legs.L3;
    assert(buys.join() === '130' && f2?.right === 'PE' && f2?.parentId === 'L1' && f2?.guardId === 'L2', `130 PE, parent L1, step of L2 (got ${buys} ${f2?.right} ${f2?.parentId} ${f2?.guardId})`);
    assert(s.hedgeStepOf(s.state.legs.L2) === 2, `the open CE's next hedge is step 2 (got ${s.hedgeStepOf(s.state.legs.L2)})`);

    console.log('DoubledOnce: a follow-up with no open leg is 2 x the closed leg, at most 6 x initialQuantity');
    const DoubledOnce = require('../strategy/DoubledOnceSimpleContinuousStrategy').default;
    s = make('F3', 1_000_000, closedAt(80, { qty: 520, soldQty: 520, soldValue: 520 * 80 }), [], DoubledOnce);
    s.cfg = () => ({ target: 20, stop: 20, maxInvestment: 1_000_000, initialQuantity: 65, maxProfit: 1_000_000, broker: 'paper' });
    await s.afterLegClosed(s.state.legs.L1);
    assert(buys.join() === '390', `520 closed at a loss: 390, not 1040 (got ${buys})`);
    s = make('F4', 1_000_000, closedAt(80, { qty: 130, soldQty: 130, soldValue: 130 * 80 }), [], DoubledOnce);
    s.cfg = () => ({ target: 20, stop: 20, maxInvestment: 1_000_000, initialQuantity: 65, maxProfit: 1_000_000, broker: 'paper' });
    await s.afterLegClosed(s.state.legs.L1);
    assert(buys.join() === '260', `130 closed at a loss: 260, under the cap (got ${buys})`);

    console.log('root closed at target before any hedge: no buy');
    s = make('G', 100_000, closedAt(120));
    await s.afterLegClosed(s.state.legs.L1);
    assert(buys.length === 0 && s.state.legs.L1.restarted === true, 'marked restarted');

    console.log('hedge side occupied: waits, then bought once the side is free');
    s = make('H', 100_000, {}, [{ id: 'L2', right: 'PE', token: '2', tsym: 'NPE2', hedged: true }]);
    s.ticks.set(s.state.legs.L1, { ltp: 79, at: Date.now() });
    await s.hedge(s.state.legs.L1, 'adverse move');
    assert(buys.length === 0 && s.state.legs.L1.hedgeWaiting === true, 'held back by onePositionPerSide');
    s.state.legs.L2.status = 'closed';
    await s.retryWaitingHedges();
    assert(buys.join() === '130', `bought 130 (got ${buys})`);

    console.log('registered type, with its required keys validated');
    assert(createStrategy({ type: 'SteppedSimpleContinuousStrategy', userId: 'reg' } as any) instanceof SteppedSimpleContinuousStrategy, 'factory creates it');
    const errors = validateConfigFile({ settings: {}, strategies: [{ type: 'SteppedSimpleContinuousStrategy' }] }).join('\n');
    for (const key of ['initialQuantity', 'maxInvestment', 'target', 'stop', 'maxProfit']) assert(errors.includes(key), `missing ${key} is reported`);

    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(process.exitCode ?? 0);
})();
