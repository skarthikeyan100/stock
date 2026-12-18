/**
 * AveragingStrategy (2026-12-15): one leg, no hedge; every fall of stepDistances[k] below the LAST BUY price buys again (double: 130, 260, ... / same: 65),
 * blended into the average; maxLoss (rupees) closes everything.
 * Run: npx tsc, then: node ./dist/test/averagingStrategy.test.js
 */
import fs from 'fs';
import AveragingStrategy from '../strategy/AveragingStrategy';
import OrderClient from '../processes/strategies/OrderClient';
import { localDayKey } from '../strategy/dayKey';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

let buys: any[] = [];
let buyError: any = null;
(OrderClient as any).getInstance = () => ({
    buyContractBare: async (_u: string, tsym: string, _t: string, qty: number, _e: string, price: number) => { if (buyError) throw buyError; buys.push({ tsym, qty, price }); return { quantity: qty, price }; },
});

const leg = (extra: any = {}) => ({
    id: 'L1', tsym: 'N1CE', token: '1', exchange: 'NFO', strike: 25900, right: 'CE', role: 'root', entry: 1000, qty: 65, soldQty: 0, soldValue: 0,
    hedged: true, status: 'open', sellQty: 65, sellPrice: 1010, ...extra,
});

function make(id: string, cfg: any = {}, extra: any = {}, state: any = {}) {
    const s: any = new AveragingStrategy(id);
    const file = `/tmp/averaging-test-${id}-${process.pid}.json`;
    fs.writeFileSync(file, JSON.stringify({ day: localDayKey(), legs: { L1: leg(extra) }, seq: 1, pnlStarted: true, realizedPnl: 0, profitTripped: false, ...state }));
    s.stateFile = () => file;
    s.cfg = () => ({ target: 10, initialQuantity: 65, stepDistances: [50, 40, 30, 20, 10], addQuantityMode: 'double', maxInvestment: 1e9, maxProfit: 100000, maxLoss: 5000, ...cfg });
    s.watch = () => {}; s.unwatch = () => {};
    s.enabled = true;
    s.isEod = () => false;
    s.exitReason = () => undefined;
    s.closed = [] as string[];
    s.closeAllLegs = async (label: string) => { s.closed.push(label); };
    s.ensureLoaded();
    return s;
}
const tick = async (s: any, ltp: number) => { for (const l of Object.values<any>(s.state.legs).filter((x) => x.status === 'open')) { l.lastLtp = ltp; s.ticks.set(l, { ltp, at: Date.now() }); } for (const l of Object.values<any>(s.state.legs).filter((x) => x.status === 'open')) await s.legTick(l, ltp); }; // every open leg of the contract, as processOptionQuote does

(async () => {
    console.log('double: a fall of 50 below the entry (1000) buys 130, then 40 below that buy 260 ... 5 adds, 4095 in all');
    let s = make('A');
    assert(s.maxInvestmentCap() > 0 && s.stopGap() === 50, 'entry gate open (maxInvestment set) and stop = first step');
    await tick(s, 951);
    assert(buys.length === 0, 'no add at 951 (needs <= 950)');
    await tick(s, 950);
    assert(buys.length === 1 && buys[0].qty === 130 && buys[0].tsym === 'N1CE', 'add 1 = 130 on the same contract');
    let l = s.state.legs.L2;
    assert(s.state.legs.L1.qty === 65 && s.state.legs.L1.entry === 1000 && !s.state.legs.L1.reprice, 'the first order is untouched (65 @1000)');
    assert(!!l && l.qty === 130 && l.entry === 950 && l.lastBuy === 950 && l.avgDone === 1 && l.added === true, 'add 1 is its own leg: 130 @950, last buy 950, ladder moved to it');
    await tick(s, 911);
    assert(buys.length === 1, 'no add at 911 (next step is 40 below the LAST BUY 950 = 910, not below the average)');
    await tick(s, 910);
    assert(buys.length === 2 && buys[1].qty === 260, 'add 2 = 260 at 910');
    let last = 910;
    for (const d of [30, 20, 10]) { last -= d; await tick(s, last); }
    assert(buys.map((b) => b.qty).join(',') === '130,260,520,1040,2080', `quantities 130,260,520,1040,2080 (got ${buys.map((b) => b.qty).join(',')})`);
    const open = Object.values<any>(s.state.legs).filter((x) => x.status === 'open');
    assert(open.reduce((n, x) => n + x.qty, 0) === 4095 && open.length === 6 && Math.max(...open.map((x) => x.avgDone ?? 0)) === 5, 'total 4095 in 6 separate legs after 5 adds');
    await tick(s, 100);
    assert(buys.length === 5, 'no sixth add');

    console.log('same: every add is initialQuantity');
    buys = [];
    s = make('B', { addQuantityMode: 'same' });
    await tick(s, 950); await tick(s, 910);
    assert(buys.map((b) => b.qty).join(',') === '65,65', 'adds 65, 65');

    console.log('no hedge: a hedge request buys nothing');
    buys = [];
    s = make('C');
    await s.runHedge(s.state.legs.L1, 'x', false);
    assert(buys.length === 0 && s.needsHedge(s.state.legs.L1) === false, 'no hedge buy, needsHedge false');

    console.log('maxLoss: realized + unrealized <= -maxLoss closes everything and stops the strategy');
    s = make('D', {}, {}, { realizedPnl: -6000 });
    s.state.legs.L1.lastLtp = 1000; s.state.legs.L1.pnlRef = 1000;
    await s.checkMaxProfit();
    assert(s.state.lossTripped === true && s.closed.join() === 'MAX LOSS' && s.isStopped(), 'lossTripped, closeAllLegs(MAX LOSS), stopped');
    await tick(s, 100);
    assert(buys.length === 0, 'no add after the trip');
    s = make('E', {}, {}, { realizedPnl: -4000 });
    s.state.legs.L1.lastLtp = 1000; s.state.legs.L1.pnlRef = 1000;
    await s.checkMaxProfit();
    assert(!s.state.lossTripped && s.closed.length === 0, 'not tripped above -maxLoss');

    console.log('insufficient funds ends the ladder');
    buys = [];
    s = make('F');
    buyError = Object.assign(new Error('Insufficient funds'), { orderNotPlaced: true });
    s.noteBuyError = () => true;
    await tick(s, 950);
    buyError = null;
    assert(s.state.legs.L1.avgDone === 5 && buys.length === 0, 'ladder ended, nothing bought (funds refusal)');
    await tick(s, 100);
    assert(buys.length === 0, 'no retry');

    console.log('maxInvestment: an add is cut to the lots that fit in the free part of it');
    buys = [];
    s = make('I', { maxInvestment: 80000 }); // open cost 65 x 1000 = 65000 -> 15000 free; at 950 that is 15 lots' worth of units = 15 units: not one lot (65)
    await tick(s, 950);
    assert(buys.length === 0 && s.state.legs.L1.avgDone === undefined, 'no room for one lot: nothing bought, step unused');
    s = make('J', { maxInvestment: 120000 }); // 55000 free at 950 -> 57 units: still < 65
    await tick(s, 950);
    assert(buys.length === 0, 'still under one lot');
    s = make('K', { maxInvestment: 160000 }); // 95000 free at 950 = 100 units -> one lot (65) of the wanted 130
    await tick(s, 950);
    assert(buys.length === 1 && buys[0].qty === 65, `add cut from 130 to 65 (got ${buys.map((b) => b.qty).join(',')})`);

    console.log('invalid config: no entry');
    s = make('G', { stepDistances: [] });
    assert(s.maxInvestmentCap() === 0, 'empty ladder -> gate closed');
    s = make('H', { maxLoss: undefined });
    assert(s.maxInvestmentCap() === 0, 'no maxLoss -> gate closed');
    s = make('H2', { maxInvestment: undefined });
    assert(!(s.maxInvestmentCap() > 0), 'no maxInvestment -> gate closed');

    for (const f of fs.readdirSync('/tmp').filter((n) => n.startsWith('averaging-test-'))) fs.unlinkSync(`/tmp/${f}`);
    console.log('averagingStrategy: done');
    process.exit(process.exitCode ?? 0);
})();
