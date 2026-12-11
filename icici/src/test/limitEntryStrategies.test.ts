/**
 * RecommendationStrategy and NiftyChangeStrategy against a stubbed OrderClient (no broker, no order process).
 * Run: npx tsc, then: node ./dist/test/limitEntryStrategies.test.js
 */
import moment from 'moment';
import OrderClient from '../processes/strategies/OrderClient';
import AntContractMaster from '../ant/AntContractMaster';
import RecommendationStrategy from '../strategy/RecommendationStrategy';
import NiftyChangeStrategy from '../strategy/NiftyChangeStrategy';
import { Trade } from '../model/model';
import configService from '../prism/ConfigService';
// eodCloseTime is a global setting (not a strategy key): 23:59 so the end-of-day close never fires during a test, whatever time it is run.
(configService.getConfig().settings as any).eodCloseTime = '23:59';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

let calls: { fn: string; args: any[] }[] = [];
let attachFails = false;
let optionLtp: number | Error = 118; // within the default entryTolerance (10) of the Recommendation entry 120
const fake: any = new Proxy({}, {
    get: (_t, fn: string) => async (...args: any[]) => {
        calls.push({ fn, args });
        switch (fn) {
            case 'resolveOptionContract': return { tsym: `NIFTY${args[1].strike}${args[1].right}`, token: 'T1', exchange: 'NFO' };
            case 'placeLimitBuyBare': return { orderId: 'B1' };
            case 'brokerPlaceLimitSellBare': return { orderId: 'S1' };
            case 'getOptionLtp': if (optionLtp instanceof Error) throw optionLtp; return optionLtp;
            case 'getOrderPrice': return { price: 100, bid: 100, ask: 100.05, ltp: 100, spread: 0.05 };
            case 'attachProtection': if (attachFails) throw new Error('no protection primitive'); return { mode: 'gtt', gttTriggerId: 7 };
            case 'cancelRestingLimitBuys': case 'cancelRestingLimitSells': return { filledQty: 0, cancelFailed: false };
            default: return {};
        }
    },
});
(OrderClient as any).getInstance = () => fake;
(AntContractMaster as any).getInstance = () => ({ entryStrike: (_ltp: number, right: string) => (right === 'CE' ? 22750 : 22650) });

function make<T>(Cls: new (id: string) => T, cfg: any): any {
    const s: any = new Cls(cfg.userId);
    s.enabled = true;
    s.cfg = () => cfg;
    s.stateFile = () => `/tmp/limit-entry-test-${cfg.userId}-${process.pid}.json`;
    return s;
}
const fill = (tsym: string, action: string, qty: number, price: number, broker = 'kite') =>
    Object.assign(new Trade(), { tsym, action, quantity: qty, price, broker, token: 'T1' });
const last = (fn: string) => calls.filter((c) => c.fn === fn).pop();

(async () => {
    console.log('RecommendationStrategy');
    assert(JSON.stringify(RecommendationStrategy.parseContract('22750 CE')) === '{"strike":22750,"right":"CE"}', 'parses "22750 CE"');
    assert(RecommendationStrategy.parseContract('22750') === null, 'rejects a contract with no CE/PE');

    const recCfg = { type: 'RecommendationStrategy', userId: 'Rec-test', contract: '22750 CE', entryPrice: 120, targetPrice: 150, completeStopPrice: 95, entryOffset: 5, maxInvestment: 100000, brokers: ['kite'], startTime: '00:00' };
    let rec = make(RecommendationStrategy, recCfg);
    await rec.processNiftyQuote({ ltp: 22700 });
    const buy = last('placeLimitBuyBare');
    assert(!!buy && buy.args[4] === 115, `limit buy at entryPrice - 5 (got ${buy?.args[4]})`);
    assert(buy?.args[3] === 845, `qty = 13 lots of 65 from 100000 at 115 (got ${buy?.args[3]})`);
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(calls.filter((c) => c.fn === 'placeLimitBuyBare').length === 1, 'the same recommendation is not placed twice');

    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 845, 115));
    const att = last('attachProtection');
    assert(att?.args[1].targetPrice === 145 && att?.args[1].stopLossPrice === 90, `target/stop are the entry-120 distances (+30/-25) rebased to the fill 115 (got ${att?.args[1].targetPrice}/${att?.args[1].stopLossPrice})`);
    assert(rec.legs()[0].exitTarget === 145, 'the rebased target is kept on the leg');
    const rb = (e: number, t: number, st: number, avg: number) => RecommendationStrategy.rebaseLevels({ entryPrice: e, targetPrice: t, completeStopPrice: st }, avg);
    assert(rb(130, 150, 110, 123.95).target === 143.95 && rb(130, 150, 110, 123.95).stop === 103.95, 'fill 123.95 on entry 130/150/110 -> 143.95 / 103.95');
    assert(rb(130, 150, 110, 130).target === 150 && rb(130, 150, 110, 130).stop === 110, 'fill equal to entry changes nothing');
    assert(rb(130, 150, 110, 131.1).target === 151.1 && rb(130, 150, 110, 131.1).stop === 111.1, 'fill above entry moves the levels up');
    assert(rb(130, 150, 110, 15).stop === 0.05 && rb(130, 150, 110, 15).stopClamped, 'a stop that would be <= 0 is held at one tick');
    assert(rec.legs()[0].exit === 'gtt', 'leg is protected via GTT');
    await rec.updateTrade(fill('NIFTY22750CE', 'Sell', 845, 150));
    assert(rec.legs()[0].status === 'closed', 'sell fill closes the leg');

    calls = []; attachFails = true;
    rec = make(RecommendationStrategy, { ...recCfg, userId: 'Rec-test-b', brokers: ['breeze'] });
    await rec.processNiftyQuote({ ltp: 22700 });
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 845, 115, 'breeze'));
    const sell = last('brokerPlaceLimitSellBare');
    assert(sell?.args[1].price === 145 && sell?.args[1].quantity === 845, 'no broker protection -> resting sell at target');
    assert(rec.legs()[0].stop === 90 && rec.legs()[0].exit === 'self', 'tick-driven stop armed');
    await rec.processOptionQuote({ token: 'T1', ltp: 89 });
    assert(calls.some((c) => c.fn === 'chunkedSquareOff' && c.args[1].quantity === 845), 'stop hit -> market close of the whole quantity');

    calls = []; attachFails = false;
    rec = make(RecommendationStrategy, { ...recCfg, userId: 'Rec-test-c', completeStopPrice: 116 });
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(!calls.some((c) => c.fn === 'placeLimitBuyBare'), 'stop above the order price is refused');

    calls = [];
    rec = make(RecommendationStrategy, recCfg); rec.enabled = false;
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(calls.length === 0, 'disabled strategy places nothing');


    console.log('RecommendationStrategy entryTolerance');
    const placed = () => calls.filter((c) => c.fn === 'placeLimitBuyBare').length;
    const cfgOf = (id: string, extra: any = {}) => ({ ...recCfg, userId: id, ...extra });
    const setEnabled: string[] = [];
    calls = []; optionLtp = 147.65;
    rec = make(RecommendationStrategy, cfgOf('Rec-t1'));
    rec.disableBlock = async () => { setEnabled.push('t1'); };
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 0, 'LTP 147.65 vs entry 120 (default tolerance 10): not placed');
    assert(rec.cycleStarted(RecommendationStrategy.keyOf(recCfg)) && setEnabled.includes('t1'), 'key recorded and the block is disabled (cycle ended with nothing filled)');
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 0, 'not retried on the next tick');
    calls = []; optionLtp = 92;
    rec = make(RecommendationStrategy, cfgOf('Rec-t2'));
    rec.disableBlock = async () => {};
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 0, 'LTP below the entry by more than the tolerance: not placed');
    calls = []; optionLtp = 130;
    rec = make(RecommendationStrategy, cfgOf('Rec-t3'));
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 1, 'LTP exactly at the tolerance (+10): placed');
    calls = []; optionLtp = 110;
    rec = make(RecommendationStrategy, cfgOf('Rec-t4'));
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 1, 'LTP exactly at the tolerance (-10): placed');
    calls = []; optionLtp = 130.05;
    rec = make(RecommendationStrategy, cfgOf('Rec-t5'));
    rec.disableBlock = async () => {};
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 0, 'LTP 10.05 away: not placed');
    calls = []; optionLtp = 147.65;
    rec = make(RecommendationStrategy, cfgOf('Rec-t6', { entryTolerance: 30 }));
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 1, 'entryTolerance 30 lets LTP 147.65 through');
    calls = []; optionLtp = 100;
    rec = make(RecommendationStrategy, cfgOf('Rec-t7', { entryTolerance: 'abc' }));
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 0, 'a non-numeric entryTolerance is an invalid recommendation: not placed');
    calls = []; optionLtp = new Error('no quote');
    rec = make(RecommendationStrategy, cfgOf('Rec-t8'));
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 1, 'LTP unreadable: placed as before');
    calls = []; optionLtp = 147.65;
    rec = make(RecommendationStrategy, cfgOf('Rec-t9', { brokers: ['kite', 'breeze'] }));
    rec.disableBlock = async () => {};
    await rec.processNiftyQuote({ ltp: 22700 });
    assert(placed() === 0, 'two brokers, LTP far from the entry: neither is placed');
    optionLtp = 118;
    for (const id of ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9']) { try { require('fs').unlinkSync(`/tmp/limit-entry-test-Rec-${id}-${process.pid}.json`); } catch { /* none */ } }

    console.log('NiftyChangeStrategy');
    NiftyChangeStrategy.processStartedAt = moment().subtract(1, 'hour');
    const slot = moment().format('HH:mm');
    const ncCfg = { type: 'NiftyChangeStrategy', userId: 'NC-test', times: [slot], maxInvestment: 100000, limitOffset: 3, target: 5, entryTimeoutMinutes: 5, brokers: ['kite'] };
    calls = [];
    let nc = make(NiftyChangeStrategy, ncCfg);
    await nc.processNiftyQuote({ ltp: 22710, prevClose: 22650 });
    assert(last('resolveOptionContract')?.args[1].right === 'CE', 'Nifty up -> CE');
    const b2 = last('placeLimitBuyBare');
    assert(b2?.args[4] === 100, `limit = the central order price (best bid 100); limitOffset 3 no longer prices the entry (got ${b2?.args[4]})`);
    assert(b2?.args[3] === 975 && b2.args[3] % 65 === 0, `qty = 15 lots from 100000 at 100 (got ${b2?.args[3]})`);
    await nc.updateTrade(fill('NIFTY22750CE', 'Buy', 975, 96.5));
    const t = last('brokerPlaceLimitSellBare');
    assert(t?.args[1].price === 101.5 && t.args[1].quantity === 975, `target sell at fill + 5 (got ${t?.args[1].price})`);

    calls = [];
    nc = make(NiftyChangeStrategy, { ...ncCfg, userId: 'NC-test-b' });
    await nc.processNiftyQuote({ ltp: 22600, prevClose: 22650 });
    assert(last('resolveOptionContract')?.args[1].right === 'PE', 'Nifty down -> PE');

    calls = [];
    nc = make(NiftyChangeStrategy, { ...ncCfg, userId: 'NC-test-c' });
    await nc.processNiftyQuote({ ltp: 22650, prevClose: 22650 });
    assert(!calls.some((c) => c.fn === 'placeLimitBuyBare'), 'flat Nifty -> no trade');

    calls = [];
    NiftyChangeStrategy.processStartedAt = moment().add(1, 'hour');
    nc = make(NiftyChangeStrategy, { ...ncCfg, userId: 'NC-test-d' });
    await nc.processNiftyQuote({ ltp: 22710, prevClose: 22650 });
    assert(!calls.some((c) => c.fn === 'placeLimitBuyBare'), 'slot before process start is not fired');

    console.log('Partial fills are protected as they arrive (R5-9)');
    NiftyChangeStrategy.processStartedAt = moment().subtract(1, 'hour');
    calls = [];
    nc = make(NiftyChangeStrategy, { ...ncCfg, userId: 'NC-test-e', entryTimeoutMinutes: undefined });
    await nc.processNiftyQuote({ ltp: 22710, prevClose: 22650 });
    await nc.updateTrade(fill('NIFTY22750CE', 'Buy', 400, 96.5));
    let sells = calls.filter((c) => c.fn === 'brokerPlaceLimitSellBare');
    assert(sells.length === 1 && sells[0].args[1].quantity === 400, `a 400/975 partial fill gets a 400 resting sell at once (got ${sells.map((c) => c.args[1].quantity)})`);
    await nc.updateTrade(fill('NIFTY22750CE', 'Buy', 575, 96.5));
    sells = calls.filter((c) => c.fn === 'brokerPlaceLimitSellBare');
    assert(sells.length === 2 && sells[1].args[1].quantity === 575, `the later 575 gets its own resting sell (got ${sells.map((c) => c.args[1].quantity)})`);
    assert(nc.legs()[0].exitQty === 975, `the exit now covers all 975 (got ${nc.legs()[0].exitQty})`);

    calls = []; attachFails = false;
    rec = make(RecommendationStrategy, { ...recCfg, userId: 'Rec-test-e' });
    await rec.processNiftyQuote({ ltp: 22700 });
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 400, 115));
    assert(calls.filter((c) => c.fn === 'attachProtection').length === 1, 'GTT attached for the first partial fill');
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 445, 115));
    assert(calls.filter((c) => c.fn === 'cancelProtection').length === 1 && calls.filter((c) => c.fn === 'attachProtection').length === 2, 'the later fill replaces the GTT with one over the whole quantity');
    assert(rec.legs()[0].exit === 'gtt' && rec.legs()[0].exitQty === 845, 'still protected via GTT, covering 845');

    calls = []; attachFails = true;
    rec = make(RecommendationStrategy, { ...recCfg, userId: 'Rec-test-f', brokers: ['breeze'] });
    await rec.processNiftyQuote({ ltp: 22700 });
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 400, 115, 'breeze'));
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 445, 115, 'breeze'));
    sells = calls.filter((c) => c.fn === 'brokerPlaceLimitSellBare');
    assert(sells.length === 2 && sells[0].args[1].quantity === 400 && sells[1].args[1].quantity === 445, 'self-managed exit: resting sell per fill, stop watched for the whole quantity');
    attachFails = false;

    // ---- repeat / reverse ----
    const tokenRouter = require('../processes/strategies/tokenRouter');
    const latch = require('../strategy/globalMaxProfitLatch');
    tokenRouter.watchTokenOnSource = () => {};
    tokenRouter.unwatchTokenOnSource = () => {};
    latch.isGlobalMaxProfitLatched = async () => false;
    const buys = () => calls.filter((c) => c.fn === 'placeLimitBuyBare');
    const sellOf = async (r: any, tsym: string, price: number) => { await r.updateTrade(fill(tsym, 'Sell', 845, price)); };

    console.log('repeat + reverse: target, repeat at the same order price, target, option back at entry, opposite ATM, target, done');
    calls = [];
    rec = make(RecommendationStrategy, { ...recCfg, userId: 'Rec-rr', repeat: true, reverse: true });
    await rec.processNiftyQuote({ ltp: 22700 });
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 845, 115));
    await sellOf(rec, 'NIFTY22750CE', 145);
    assert(buys().length === 2 && buys()[1].args[4] === 115 && buys()[1].args[1] === 'NIFTY22750CE', `repeat: same contract bought again at 115 (buys ${buys().map((c) => c.args[1] + '@' + c.args[4])})`);
    assert(rec.state.rec.stage === 1 && !rec.state.rec.watch, 'stage 1, no watch yet');
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 845, 115));
    await sellOf(rec, 'NIFTY22750CE', 146);
    assert(buys().length === 2 && !!rec.state.rec.watch && rec.state.rec.watch.right === 'CE', 'repeat reached its target: reverse watch armed, nothing bought yet');
    await rec.processOptionQuote({ token: 'T1', ltp: 130 });
    await rec.processNiftyQuote({ ltp: 22724 });
    assert(buys().length === 2, 'option at 130 (above the entry 120): no reverse');
    await rec.processOptionQuote({ token: 'T1', ltp: 120 });
    await rec.processNiftyQuote({ ltp: 22724 });
    assert(buys().length === 3 && buys()[2].args[1] === 'NIFTY22700PE' && buys()[2].args[4] === 100, `option back at 120: opposite right at the ATM strike bought at its LTP (got ${buys()[2]?.args[1]}@${buys()[2]?.args[4]})`);
    assert(rec.state.rec.stage === 2 && !rec.state.rec.watch, 'stage 2');
    await rec.updateTrade(fill('NIFTY22700PE', 'Buy', 1000, 100));
    await rec.updateTrade(fill('NIFTY22700PE', 'Sell', 1000, 131));
    await rec.processNiftyQuote({ ltp: 22724 });
    assert(buys().length === 3, 'the reverse trade ends the strategy: nothing more is bought');

    console.log('repeat only: the repeat ends it; a stop never repeats; defaults unchanged');
    calls = [];
    rec = make(RecommendationStrategy, { ...recCfg, userId: 'Rec-r1', repeat: true });
    await rec.processNiftyQuote({ ltp: 22700 });
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 845, 115));
    await sellOf(rec, 'NIFTY22750CE', 145);
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 845, 115));
    await sellOf(rec, 'NIFTY22750CE', 145);
    assert(buys().length === 2 && !rec.state.rec.watch, 'repeat only: one repeat, no reverse watch');
    calls = [];
    rec = make(RecommendationStrategy, { ...recCfg, userId: 'Rec-r2', repeat: true, reverse: true });
    await rec.processNiftyQuote({ ltp: 22700 });
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 845, 115));
    await sellOf(rec, 'NIFTY22750CE', 90);
    assert(buys().length === 1 && !rec.state.rec.watch, 'stop hit: no repeat, no reverse');
    calls = [];
    rec = make(RecommendationStrategy, { ...recCfg, userId: 'Rec-r3' });
    await rec.processNiftyQuote({ ltp: 22700 });
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 845, 115));
    await sellOf(rec, 'NIFTY22750CE', 145);
    assert(buys().length === 1 && !rec.state.rec.watch, 'repeat/reverse absent (false): target ends the strategy as before');

    console.log('reverse only: watch after the first target');
    calls = [];
    rec = make(RecommendationStrategy, { ...recCfg, userId: 'Rec-v1', reverse: true });
    await rec.processNiftyQuote({ ltp: 22700 });
    await rec.updateTrade(fill('NIFTY22750CE', 'Buy', 845, 115));
    await sellOf(rec, 'NIFTY22750CE', 145);
    assert(buys().length === 1 && !!rec.state.rec.watch, 'reverse only: no repeat, watch armed after the first target');
    await rec.processOptionQuote({ token: 'T1', ltp: 119 });
    await rec.processNiftyQuote({ ltp: 22740 });
    assert(buys().length === 2 && buys()[1].args[1] === 'NIFTY22750PE', `opposite right at the ATM strike (got ${buys()[1]?.args[1]})`);

    console.log('Rest of an entry whose filled part was already sold');
    const partSold = async (userId: string) => {
        calls = [];
        const st = make(RecommendationStrategy, { ...recCfg, userId });
        await st.processNiftyQuote({ ltp: 22700 });
        await st.updateTrade(fill('NIFTY22750CE', 'Buy', 65, 115));
        await st.updateTrade(fill('NIFTY22750CE', 'Sell', 65, 145));
        assert(st.legs()[0].status === 'closed' && !st.legs()[0].entryCancelled, 'part filled and sold: leg closed, the rest of the entry still resting');
        return st;
    };
    let ps = await partSold('Rec-ps1');
    (configService.getConfig().settings as any).eodCloseTime = '00:00';
    ps.lastHousekeeping = 0; // the once-a-second throttle
    await ps.processNiftyQuote({ ltp: 22700 });
    (configService.getConfig().settings as any).eodCloseTime = '23:59';
    assert(calls.filter((c) => c.fn === 'cancelRestingLimitBuys').length === 1, 'end of day: the rest of the entry is cancelled');
    assert(ps.legs()[0].status === 'closed' && ps.legs()[0].entryCancelled === true, 'the leg stays closed');
    ps = await partSold('Rec-ps2');
    calls = [];
    await ps.onOrderCancelled({ action: 'Buy', tradingSymbol: 'NIFTY22750CE', broker: 'kite', orderId: 'B1', reason: 'CANCELLED' });
    assert(ps.legs()[0].status === 'closed' && !calls.some((c) => c.fn === 'attachProtection' || c.fn === 'brokerPlaceLimitSellBare'), 'a broker cancel of the rest does not reopen the sold leg or place an exit');

    for (const id of ['Rec-rr', 'Rec-r1', 'Rec-r2', 'Rec-r3', 'Rec-v1', 'Rec-test', 'Rec-test-b', 'Rec-test-c', 'NC-test', 'NC-test-b', 'NC-test-c', 'NC-test-d', 'NC-test-e', 'Rec-test-e', 'Rec-test-f', 'Rec-ps1', 'Rec-ps2']) {
        try { require('fs').unlinkSync(`/tmp/limit-entry-test-${id}-${process.pid}.json`); } catch { /* none written */ }
    }
    process.exit(process.exitCode ?? 0); // config watcher / singletons keep the loop alive
})();
