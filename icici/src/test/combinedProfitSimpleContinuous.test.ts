/**
 * CombinedProfitSimpleContinuousStrategy: no resting targets, the hedge is double the leg it protects, and the legs are sold together once the
 * cycle's P&L reaches `cycleProfit`; then a fresh root may form.
 * Run: npx tsc, then: node ./dist/test/combinedProfitSimpleContinuous.test.js
 */
import fs from 'fs';
import CombinedProfit from '../strategy/CombinedProfitSimpleContinuousStrategy';
import { localDayKey } from '../strategy/dayKey';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

const leg = (id: string, right: 'CE' | 'PE', token: string, extra: any = {}) => ({
    id, tsym: `N${token}${right}`, token, exchange: 'NFO', strike: 25900, right, role: 'root', entry: 100, qty: 65, soldQty: 0, soldValue: 0,
    hedged: false, status: 'open', sellQty: 0, sellPrice: 0, ...extra,
});

function make(id: string, legs: any[]) {
    const s: any = new CombinedProfit(id);
    const file = `/tmp/combined-profit-test-${id}-${process.pid}.json`;
    fs.writeFileSync(file, JSON.stringify({ day: localDayKey(), legs: Object.fromEntries(legs.map((l) => [l.id, l])), seq: legs.length, pnlStarted: true, realizedPnl: 0, profitTripped: false }));
    s.stateFile = () => file;
    s.cfg = () => ({ stop: 10, cycleProfit: 1000, completeStop: 50 });
    s.watch = () => {}; s.unwatch = () => {}; s.save = () => {};
    Object.defineProperty(s, 'enabled', { value: true });
    s.isStopped = () => false;
    s.exitCalls = [] as string[];
    s.exits.run = async (_h: any, l: any) => { s.exitCalls.push(l.id); };
    s.hedge = async () => {};
    s.ensureLoaded();
    return s;
}
const tick = (s: any, token: string, ltp: number) => s.processOptionQuote({ token, ltp });

(async () => {
    console.log('no resting sell, no stop loss, hedge double, one leg per side');
    let s = make('A', [leg('L1', 'CE', '1')]);
    await s.placeSell(s.state.legs.L1);
    assert(s.state.legs.L1.sellQty === 0, 'nothing rests');
    assert(s.completeStopDistance(s.state.legs.L1) === 0, 'completeStop ignored');
    assert(s.hedgeQuantity(s.state.legs.L1) === 130, 'hedge of 65 is 130');
    assert(s.onePerSide() === true, 'one leg per side');

    console.log('CE alone: sold only once it has made 1000');
    await tick(s, '1', 115); // +975
    assert(s.exitCalls.length === 0, '975 < 1000');
    await tick(s, '1', 115.4); // +1001
    assert(s.exitCalls.join() === 'L1' && s.state.legs.L1.rootExit === true, 'root sold');

    console.log('root recovered: it is sold alone, the other leg becomes root and 2 x of it is bought at once');
    s = make('R', [leg('L1', 'PE', '1', { entry: 167.4, hedged: true }), leg('L2', 'CE', '2', { role: 'hedge', qty: 130, entry: 178 })]);
    await tick(s, '2', 120);
    await tick(s, '1', 183); // +1014 on the root alone, the pair is far below 1000
    assert(s.exitCalls.join() === 'L1' && !s.state.cycleClosing, 'only the root is sold');
    const bought: any[] = [];
    s.hedge = async (l: any) => { bought.push([l.id, s.hedgeQuantity(l), s.hedgePriceMet(l)]); };
    Object.assign(s.state.legs.L1, { status: 'closed', soldQty: 65, soldValue: 65 * 183 });
    await s.afterLegClosed(s.state.legs.L1);
    assert(s.state.legs.L2.role === 'root' && s.state.legs.L1.restarted === true && s.rootTaken() === true, 'CE is the root');
    assert(JSON.stringify(bought) === '[["L2",260,true]]', '260 PE at once, no stop condition');

    console.log('the combined rule does not apply while the root is winning');
    s = make('W', [leg('L1', 'CE', '1', { hedged: true }), leg('L2', 'PE', '2', { role: 'hedge', qty: 130 })]);
    await tick(s, '1', 105); // root +325
    await tick(s, '2', 110); // combined 1625
    assert(s.exitCalls.length === 0, 'neither rule fires');

    console.log('CE + PE: combined P&L decides, both are sold');
    s = make('B', [leg('L1', 'CE', '1', { hedged: true }), leg('L2', 'PE', '2', { role: 'hedge', qty: 130, entry: 100 })]);
    await tick(s, '2', 120); // PE +2600, CE not yet ticked
    assert(s.exitCalls.length === 0, 'no exit while a leg has no price');
    await tick(s, '1', 70); // -1950 + 2600 = 650
    assert(s.exitCalls.length === 0, '650 < 1000');
    await tick(s, '2', 123); // -1950 + 2990 = 1040
    assert(s.exitCalls.sort().join() === 'L1,L2', 'both sold');

    console.log('the fresh cycle counts from the realized total');
    for (const l of Object.values<any>(s.state.legs)) { l.status = 'closed'; l.soldQty = l.qty; l.soldValue = l.qty * 100; }
    s.state.realizedPnl = 1040;
    await s.afterLegClosed(s.state.legs.L2);
    assert(s.state.cycleClosing === false && s.state.cycleBase === 1040, 'base moved, cycle over');
    assert(s.rootTaken() === false, 'a new root may be bought');
    assert(s.cycleProfitNow() === 0, 'new cycle starts at 0');

    console.log('a root is bought with no target configured');
    s = make('C', []);
    s.cfg = () => ({ stop: 10, cycleProfit: 1000, initialQuantity: 65, maxInvestment: 100000, maxProfit: 5000, entryUsesPcr: false, startTime: '00:00' });
    s.isTimeInRange = () => true; s.buysBlockedReason = () => undefined; s.stateLoaded = true; // the wall clock must not gate the test
    let entered = 0;
    s.enterRoot = async () => { entered++; };
    await s.processNiftyQuote({ ltp: 25900 });
    assert(entered === 1, 'entry is not blocked by the missing target');

    for (const f of fs.readdirSync('/tmp')) if (f.startsWith('combined-profit-test-') && f.endsWith(`-${process.pid}.json`)) fs.unlinkSync(`/tmp/${f}`);
    process.exit(process.exitCode ?? 0);
})();
