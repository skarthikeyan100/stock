/**
 * SimpleContinuousStrategy tick guard (2026-12-02): an open leg whose `hedged` flag is set, with no open leg of the opposite right and no hedge buy in
 * flight, is hedged on the next tick - whatever the flag says (a hedge sell the strategy missed, e.g. filled while it was disabled, leaves the flag set).
 * A leg that was never hedged is left to the adverse-move rule.
 * Run: npx tsc, then: node ./dist/test/simpleContinuousTickHedge.test.js
 */
import fs from 'fs';
import SimpleContinuousStrategy from '../strategy/SimpleContinuousStrategy';
import { localDayKey } from '../strategy/dayKey';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

const leg = (id: string, right: 'CE' | 'PE', token: string, extra: any = {}) => ({
    id, tsym: `N${token}${right}`, token, exchange: 'NFO', strike: 25900, right, role: 'hedge', entry: 130, qty: 130, soldQty: 0, soldValue: 0,
    hedged: false, status: 'open', sellQty: 1, sellPrice: 140, ...extra,
});

function make(id: string, legs: any[]) {
    const s: any = new SimpleContinuousStrategy(id);
    const file = `/tmp/tick-hedge-test-${id}-${process.pid}.json`;
    fs.writeFileSync(file, JSON.stringify({ day: localDayKey(), legs: Object.fromEntries(legs.map((l) => [l.id, l])), seq: legs.length, pnlStarted: true, realizedPnl: 0, profitTripped: false }));
    s.stateFile = () => file;
    s.watch = () => {}; s.unwatch = () => {};
    s.save = () => {};
    s.hedgeCalls = [] as any[];
    s.hedge = async (l: any, reason: string) => { s.hedgeCalls.push({ id: l.id, reason, hedgedAtCall: l.hedged }); };
    s.ensureLoaded();
    return s;
}

(async () => {
    console.log('root flagged hedged, its PE hedge sell was missed (no PE open): hedge on the tick');
    let s = make('A', [leg('L1', 'CE', '1', { role: 'root', hedged: true, entry: 130 }), leg('L2', 'PE', '2', { status: 'closed', hedged: false })]);
    await s.legTick(s.state.legs.L1, 120);
    assert(s.hedgeCalls.length === 1 && s.hedgeCalls[0].id === 'L1', 'one hedge on the flagged leg');
    assert(s.hedgeCalls[0].reason === 'no hedged leg on tick' && s.hedgeCalls[0].hedgedAtCall === false, 'flag cleared before the hedge is placed');

    console.log('flagged leg with an open opposite leg: no hedge');
    s = make('B', [leg('L1', 'CE', '1', { role: 'root', hedged: true }), leg('L2', 'PE', '2')]);
    await s.legTick(s.state.legs.L1, 120);
    assert(s.hedgeCalls.length === 0, 'open PE is the hedge');

    console.log('never-hedged leg above the adverse level: no hedge');
    s = make('C', [leg('L1', 'CE', '1', { role: 'root', hedged: false, entry: 130 })]);
    await s.legTick(s.state.legs.L1, 125);
    assert(s.hedgeCalls.length === 0, 'the adverse-move rule has not fired (125 > 120)');

    console.log('never-hedged leg that is adverse: the adverse rule hedges it (once)');
    s = make('D', [leg('L1', 'CE', '1', { role: 'root', hedged: false, entry: 130 })]);
    await s.legTick(s.state.legs.L1, 119);
    assert(s.hedgeCalls.length === 1 && s.hedgeCalls[0].reason === 'adverse move', 'adverse move hedge');

    console.log('flagged leg whose hedge buy is in flight: no second hedge');
    s = make('E', [leg('L1', 'CE', '1', { role: 'root', hedged: true })]);
    s.pendingSides.add('PE');
    await s.legTick(s.state.legs.L1, 120);
    assert(s.hedgeCalls.length === 0, 'PE side has a buy in flight');

    console.log('flagged leg with noFunds: no retry');
    s = make('F', [leg('L1', 'CE', '1', { role: 'root', hedged: true, noFunds: true })]);
    await s.legTick(s.state.legs.L1, 120);
    assert(s.hedgeCalls.length === 0, 'noFunds leg is never retried');

    for (const f of fs.readdirSync('/tmp')) if (f.startsWith('tick-hedge-test-') && f.endsWith(`-${process.pid}.json`)) fs.unlinkSync(`/tmp/${f}`);
    process.exit(process.exitCode ?? 0);
})();
