/**
 * ExpiryStrategy against a stubbed OrderClient, tokenRouter and global-latch (no broker, no Mongo, no network).
 * Run: npx tsc, then: node ./dist/test/expiryStrategy.test.js
 */
import '../util/tz';
import OrderClient from '../processes/strategies/OrderClient';
import ExpiryStrategy from '../strategy/ExpiryStrategy';
import configService from '../prism/ConfigService';
import { settingFor } from '../prism/configVocabulary';
const tokenRouter = require('../processes/strategies/tokenRouter');
const latch = require('../strategy/globalMaxProfitLatch');
const settings = configService.getConfig().settings as any;
settings.eodCloseTime = '23:59';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

let calls: { fn: string; args: any[] }[] = [];
let optionLtp = 100;
let signal: 'CE' | 'PE' | null = 'CE'; // what the order book favours
const fake: any = new Proxy({}, {
    get: (_t, fn: string) => async (...args: any[]) => {
        calls.push({ fn, args });
        switch (fn) {
            case 'resolveOptionContract': return { tsym: `NIFTY${args[1].strike}${args[1].right}`, token: `${args[1].right}-T`, exchange: 'NFO' };
            case 'placeLimitBuyBare': return { orderId: `B${calls.filter((c) => c.fn === 'placeLimitBuyBare').length}` };
            case 'getOptionLtp': return optionLtp;
            case 'getOrderPrice': return { price: optionLtp, bid: optionLtp, ask: optionLtp, ltp: optionLtp, spread: 0 };
            case 'attachProtection': return { mode: 'gtt' };
            case 'restStopSell': return { restingQuantity: 65, placedQuantity: 65 };
            case 'getPendingSells': return []; // no calculated-stop sell resting
            case 'cancelRestingLimitSells': return { cancelFailed: false, filledQty: 0 };
            case 'cancelRestingLimitBuys': return { cancelFailed: false, filledQty: 0 };
            default: return {};
        }
    },
});
(OrderClient as any).getInstance = () => fake;
const watched = new Set<string>();
tokenRouter.watchTokenOnSource = (_s: string, token: string) => { watched.add(token); };
tokenRouter.unwatchTokenOnSource = (_s: string, token: string) => { watched.delete(token); };
const latchedBrokers = new Set<string>();
latch.isGlobalMaxProfitLatched = async (_u: string, broker?: string) => !!broker && latchedBrokers.has(broker);

const count = (fn: string) => calls.filter((c) => c.fn === fn).length;
const buys = () => calls.filter((c) => c.fn === 'placeLimitBuyBare');
const resolves = () => calls.filter((c) => c.fn === 'resolveOptionContract' && c.args[1].broker !== 'ant').map((c) => c.args[1]);

let tickSeq = 0;
const nifty = (s: any, ltp = 23500) => s.processNiftyQuote({ ltp, ltt: String(1_700_000_000 + (tickSeq++)), prevClose: 23400 });
const opt = (s: any, token: string, ltp: number) => s.processOptionQuote({ token, ltp });
const trade = (s: any, tsym: string, action: 'Buy' | 'Sell', price: number, brokerOrderId: string, broker = 'kite') =>
    s.updateTrade({ tsym, broker, action, quantity: 65, price, brokerOrderId });

const files: string[] = [];
let timeOpen = true; // stands in for the TimeWindow (Strategy.isTimeInRange, 10:00-15:00)
function make(userId: string, extra: any = {}): any {
    const cfg: any = { type: 'ExpiryStrategy', userId, right: 'CE', maxInvestment: 6600, target: 10, completeStop: 10, driftPoints: 10, brokers: ['kite'], index: 'NIFTY', ...extra };
    const s: any = new ExpiryStrategy(userId);
    s.enabled = true;
    s.momentum.readDepth = async (_s: any, tokens: string[]) => new Map(tokens.map((t) => [t, { tbq: signal && t.startsWith(signal) ? 200 : 50, tsq: 100 }]));
    s.isTimeInRange = () => timeOpen;
    s.cfg = () => cfg;
    s.setting = (key: string) => settingFor(cfg, settings, key);
    const file = `/tmp/expiry-test-${userId}-${process.pid}.json`;
    files.push(file);
    s.stateFile = () => file;
    return s;
}

(async () => {
    console.log('ExpiryStrategy');

    console.log('  no buy outside the TimeWindow; the pending first entry waits and is placed once it opens');
    calls = []; optionLtp = 100; timeOpen = false;
    let s = make('EX-window');
    await nifty(s);
    await nifty(s);
    assert(buys().length === 0, 'no buy before the TimeWindow opens');
    timeOpen = true;
    await nifty(s);
    assert(buys().length === 1, 'the waiting first entry is placed when the TimeWindow opens');
    timeOpen = true;

    console.log('  first entry the moment it is enabled (no time slot)');
    calls = []; optionLtp = 100;
    s = make('EX-first');
    await nifty(s);
    assert(buys().length === 1 && resolves()[0].right === 'CE' && resolves()[0].strike === 23500, `one CE 23500 order (got ${JSON.stringify(resolves())})`);
    assert(buys()[0].args[3] === 65 && buys()[0].args[4] === 100, 'quantity from maxInvestment (6600 / (100 x 65) = 1 lot = 65) as one limit buy at the option LTP 100');
    assert(resolves()[0].expiryOffset === undefined && resolves()[0].skipNearestExpiryDay === false, 'nearest expiry, also on its own expiry day');
    await nifty(s);
    assert(buys().length === 1, 'no second entry on the next tick (the cycle is persisted)');
    const again = make('EX-first');
    await nifty(again);
    assert(buys().length === 1, 'a restart with the same state file does not place the first entry twice');

    console.log('  sized from maxInvestment (2 lots)');
    calls = [];
    s = make('EX-size', { maxInvestment: 13500 });
    await nifty(s);
    assert(buys()[0]?.args[3] === 130, `13500 / (100 x 65) = 2 lots = 130 (got ${buys()[0]?.args[3]})`);

    console.log('  target hit -> sold, then a new ATM entry from the signal (no re-buy at the old price)');
    calls = [];
    s = make('EX-target');
    await nifty(s);
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B1');
    const prot = calls.find((c) => c.fn === 'attachProtection');
    assert(!!prot && prot.args[1].targetPrice === 110 && prot.args[1].stopLossPrice === 90, 'target 110 / stop 90 attached on the fill');
    await trade(s, 'NIFTY23500CE', 'Sell', 110, 'S1');
    signal = 'PE';
    optionLtp = 80;
    await nifty(s, 23620);
    assert(buys().length === 2 && resolves().at(-1).right === 'PE' && resolves().at(-1).strike === 23600 && buys()[1].args[4] === 80, `PE at the fresh ATM 23600, at its current price (got ${JSON.stringify(resolves().at(-1))})`);

    console.log('  stop hit -> the next entry follows the signal, which may be the same side');
    calls = []; signal = 'CE'; optionLtp = 100;
    s = make('EX-stop');
    await nifty(s);
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B1');
    await trade(s, 'NIFTY23500CE', 'Sell', 90, 'S1');
    await nifty(s, 23620);
    assert(buys().length === 2 && resolves().at(-1).right === 'CE' && resolves().at(-1).strike === 23600, `CE again, fresh ATM (got ${JSON.stringify(resolves().at(-1))})`);

    console.log('  at the stop: sold whatever the signal says, at the LTP when already below the stop');
    calls = []; signal = 'CE';
    s = make('EX-hold');
    await nifty(s);
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B1');
    await opt(s, 'CE-T', 91);
    assert(count('restStopSell') === 0, 'above the stop: held');
    await opt(s, 'CE-T', 89);
    assert(calls.find((c) => c.fn === 'restStopSell')?.args[1].price === 89, 'ltp 89 below the stop 90: a limit sell at 89');

    console.log('  maxLossTrades 2: no more buys after the second losing trade');
    calls = [];
    s = make('EX-loss', { maxLossTrades: 2 });
    await nifty(s);
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B1');
    await trade(s, 'NIFTY23500CE', 'Sell', 90, 'S1');
    await nifty(s);
    assert(buys().length === 2, 'one loss: the next entry is placed');
    await new Promise((r) => setTimeout(r, 5));
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B2');
    await trade(s, 'NIFTY23500CE', 'Sell', 90, 'S2');
    await nifty(s);
    await nifty(s);
    assert(buys().length === 2, `two losses: nothing more (got ${buys().length})`);

    console.log('  drift of an unfilled buy -> cancelled, the next entry comes from the signal');
    calls = [];
    s = make('EX-drift');
    await nifty(s);
    await opt(s, 'CE-T', 110);
    assert(count('cancelRestingLimitBuys') === 0, 'LTP exactly driftPoints above (110 vs 100 + 10): nothing yet');
    await opt(s, 'CE-T', 111);
    assert(count('cancelRestingLimitBuys') === 1, 'LTP 111 > 100 + 10: the unfilled buy is cancelled');
    s.signalAt.clear();
    await nifty(s, 23500);
    assert(buys().length === 2 && resolves().at(-1).right === 'CE', 'a new buy on the side the order book favours');
    await nifty(s, 23500);
    assert(buys().length === 2, 'and only once');

    console.log('  a partly filled buy is not flipped');
    calls = [];
    s = make('EX-partial', { maxInvestment: 13500 });
    await nifty(s);
    await s.updateTrade({ tsym: 'NIFTY23500CE', broker: 'kite', action: 'Buy', quantity: 65, price: 100, brokerOrderId: 'B1' });
    await opt(s, 'CE-T', 125);
    assert(count('cancelRestingLimitBuys') === 0, 'filled 65 of 130: no drift cancel (what filled is protected normally)');

    console.log('  neither target nor stop (manual / end-of-day close) -> nothing more on that broker');
    calls = [];
    s = make('EX-other');
    await nifty(s);
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B1');
    await trade(s, 'NIFTY23500CE', 'Sell', 102, 'S1');
    await nifty(s);
    await nifty(s);
    assert(buys().length === 1, 'sold at 102: no re-entry');

    console.log('  nothing after the end-of-day close');
    calls = [];
    s = make('EX-eod');
    await nifty(s);
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B1');
    await trade(s, 'NIFTY23500CE', 'Sell', 110, 'S1');
    settings.eodCloseTime = '00:00';
    await nifty(s);
    assert(buys().length === 1, 'target hit after the EOD close: no re-buy');
    calls = [];
    s = make('EX-eod2');
    await nifty(s);
    assert(buys().length === 0, 'no first entry after the EOD close');
    settings.eodCloseTime = '23:59';

    console.log('  global max-profit latch is checked before each re-entry (per broker)');
    calls = [];
    s = make('EX-latch');
    await nifty(s);
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B1');
    await trade(s, 'NIFTY23500CE', 'Sell', 90, 'S1');
    latchedBrokers.add('kite');
    await nifty(s);
    assert(buys().length === 1 && !s.state.ex.brokers.kite.pending, 'latched: the next entry is dropped');
    latchedBrokers.clear();

    console.log('  an unfilled entry is taken again from the signal; one lot above the budget waits');
    calls = [];
    s = make('EX-retry');
    await nifty(s);
    await s.onOrderCancelled({ action: 'Buy', tradingSymbol: 'NIFTY23500CE', broker: 'kite', orderId: 'B1', reason: 'cancelled' });
    s.signalAt.clear();
    await nifty(s);
    await nifty(s);
    assert(buys().length === 2, `cancelled with nothing filled: bought again (got ${buys().length})`);
    calls = [];
    s = make('EX-dear', { maxInvestment: 1000 });
    await nifty(s);
    assert(buys().length === 0 && s.state.ex.brokers.kite.pending && !s.state.ex.brokers.kite.seq, 'budget below one lot: no cycle used, still waiting');

    console.log('  brokers act independently (kite and ant)');
    calls = [];
    s = make('EX-two', { brokers: ['kite', 'ant'] });
    await nifty(s);
    assert(buys().length === 2 && buys().map((c) => c.args[6]).join(',') === 'kite,ant', 'the first entry is placed on each broker');
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B1', 'kite');
    await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B2', 'ant');
    await trade(s, 'NIFTY23500CE', 'Sell', 90, 'S1', 'kite');
    await nifty(s, 23500);
    assert(buys().length === 3 && buys()[2].args[6] === 'kite', 'kite stopped: kite alone buys again');
    assert(!s.state.ex.brokers.ant.pending && s.state.legs.ant.soldQty === 0, 'ant is untouched (still holding its CE)');

    console.log('  the side comes from the order-book surplus, not from `right`');
    calls = []; signal = null;
    s = make('EX-pick');
    await nifty(s);
    assert(buys().length === 0, 'no side: nothing bought');
    signal = 'PE'; s.signalAt.clear();
    await nifty(s);
    assert(buys().length === 1 && resolves().at(-1).right === 'PE', 'right CE but the order book says PE: PE bought');
    assert(count('getPCR') === 0, 'PCR is not read');

    console.log('  maxProfitableTrades: no new buy once net profitable trades reach it; -1 = no limit');
    for (const [limit, expected] of [[1, 1], [-1, 2]]) {
        calls = []; signal = 'CE';
        s = make(`EX-max${limit}`, { maxProfitableTrades: limit });
        await nifty(s);
        await trade(s, 'NIFTY23500CE', 'Buy', 100, 'B1');
        await trade(s, 'NIFTY23500CE', 'Sell', 110, 'S1');
        await nifty(s);
        assert(buys().length === expected, `maxProfitableTrades ${limit}: ${expected} buy(s) after one winning trade (got ${buys().length})`);
    }

    console.log('  a disabled strategy does nothing');
    calls = [];
    s = make('EX-off');
    s.enabled = false;
    await nifty(s);
    assert(buys().length === 0, 'no entry');

    console.log('  bad config');
    calls = [];
    s = make('EX-notarget', { target: 'none' });
    await nifty(s);
    assert(buys().length === 0, "target 'none': nothing bought");

    console.log('  SENSEX block: driven by SENSEX ticks only, ATM step 100, BFO');
    calls = []; signal = 'CE';
    s = make('EX-sensex', { index: 'SENSEX' });
    await nifty(s, 23500);
    assert(buys().length === 0, 'a NIFTY tick does not drive a SENSEX block');
    await s.processSensexQuote({ ltp: 81540, ltt: String(1_700_000_000 + (tickSeq++)) });
    assert(buys().length === 1 && resolves()[0].strike === 81500 && resolves()[0].right === 'CE', `SENSEX 81540 -> CE 81500 (got ${JSON.stringify(resolves()[0])})`);
    assert(resolves()[0].index === 'SENSEX', `order resolved on SENSEX (got ${resolves()[0]?.index})`);
    const sensexPe = make('EX-sensex-pe', { index: 'SENSEX', right: 'PE' });
    calls = []; signal = 'PE';
    await sensexPe.processSensexQuote({ ltp: 81551, ltt: String(1_700_000_000 + (tickSeq++)) });
    assert(buys().length === 1 && resolves()[0].strike === 81600 && resolves()[0].right === 'PE', `SENSEX 81551 -> PE 81600 (got ${JSON.stringify(resolves()[0])})`);

    for (const f of files) { try { require('fs').unlinkSync(f); } catch { /* none */ } }
    process.exit(process.exitCode ?? 0);
})();
