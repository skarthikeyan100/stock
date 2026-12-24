/**
 * RangeBreakoutStrategy against a stubbed OrderClient (no broker, no order process), on a test clock.
 * Run: npx tsc, then: node ./dist/test/rangeBreakoutStrategy.test.js
 */
import * as fs from 'fs';
import OrderClient from '../processes/strategies/OrderClient';
import RangeBreakoutStrategy from '../strategy/RangeBreakoutStrategy';
import configService from '../prism/ConfigService';
import { settingFor } from '../prism/configVocabulary';
import { validateConfigFile } from '../prism/configValidation';
import { NO_MAX_PROFIT_TYPES } from '../strategy/globalMaxProfitLatch';
(configService.getConfig().settings as any).eodCloseTime = '23:59';
(configService.getConfig().settings as any).completeStop = 5; // the global key: this strategy must not read it

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

let calls: { fn: string; args: any[] }[] = [];
const fake: any = new Proxy({}, {
    get: (_t, fn: string) => async (...args: any[]) => {
        calls.push({ fn, args });
        switch (fn) {
            case 'resolveOptionContract': return { tsym: `NIFTY${args[1].strike}${args[1].right}`, token: `${args[1].right}-T`, exchange: 'NFO' };
            case 'placeLimitBuyBare': return { orderId: 'B1' };
            case 'getOrderPrice': return { price: 100, bid: 100, ask: 100, ltp: 100, spread: 0 };
            default: return {};
        }
    },
});
(OrderClient as any).getInstance = () => fake;

const block = (userId: string, extra: any = {}) => ({ type: 'RangeBreakoutStrategy', userId, enabled: true, rangeMinutes: 30, stop: 20, target: 20, maxInvestment: 100000, brokers: ['kite'], ...extra });
const at = (hhmm: string, seconds = 0) => { const [h, m] = hhmm.split(':').map(Number); const d = new Date(); d.setHours(h, m, seconds, 0); return d.getTime(); };
const stateFile = (userId: string) => `/tmp/range-breakout-test-${userId}-${process.pid}.json`;

function make(userId: string, extra: any = {}): any {
    const cfg = block(userId, extra);
    const s: any = new RangeBreakoutStrategy(userId);
    s.enabled = true;
    s.cfg = () => cfg;
    s.setting = (key: string) => settingFor(cfg, configService.getConfig().settings as any, key);
    s.stateFile = () => stateFile(userId);
    s.clock = at('09:15');
    s.now = () => s.clock;
    return s;
}
async function tick(s: any, hhmm: string, ltp: number, seconds = 0) {
    s.clock = at(hhmm, seconds);
    await s.processNiftyQuote({ ltp, prevClose: 22000 });
}
// One tick a minute from `from` up to but excluding `to`, alternating between low and high.
async function watch(s: any, from: string, to: string, low = 22000, high = 22060) {
    let i = 0;
    for (let t = at(from); t < at(to); t += 60_000, i++) {
        s.clock = t;
        await s.processNiftyQuote({ ltp: i % 2 ? high : low, prevClose: 22000 });
    }
}
const buys = () => calls.filter((c) => c.fn === 'placeLimitBuyBare');

(async () => {
    console.log('RangeBreakoutStrategy');

    console.log('  the range is collected from the first tick');
    let s = make('RB-up');
    calls = [];
    await tick(s, '09:08', 25000); // pre-open: not part of the range
    await watch(s, '09:15', '09:44');
    await tick(s, '09:44', 22100);
    assert(buys().length === 0, 'no trade before 30 minutes from the first tick, even above the range');

    console.log('  inside the range: no trade; above: CE');
    s = make('RB-ce');
    calls = [];
    await watch(s, '09:15', '09:45');
    await tick(s, '09:45', 22060);
    await tick(s, '09:45', 22000, 1);
    assert(buys().length === 0, 'the high and the low themselves are inside the range');
    await tick(s, '09:45', 22061, 2);
    assert(buys().length === 1 && buys()[0].args[1] === 'NIFTY22050CE', `one tick above the high buys the ATM CE (got ${buys()[0]?.args[1]})`);
    assert(buys()[0]?.args[3] === 975, `sized from maxInvestment: 975 at 100 (got ${buys()[0]?.args[3]})`);

    console.log('  one position at a time, then again after it is sold');
    await watch(s, '09:46', '10:30', 22100, 22200);
    await tick(s, '10:30', 22500);
    assert(buys().length === 1, 'no second buy while the first is open');
    const sold = () => Object.assign(s.state.legs.kite, { status: 'closed', filledQty: 975, soldQty: 975 });
    sold();
    await tick(s, '10:30', 22150, 5);
    assert(buys().length === 1, 'inside the last 30 minutes at the time of the sale: no trade');
    await tick(s, '10:30', 22099, 10);
    assert(buys().length === 2 && buys()[1].args[1] === 'NIFTY22100PE', `a break of the last 30 minutes buys again at once (got ${buys()[1]?.args[1]})`);

    console.log('  restart with a position open');
    s = make('RB-ce');
    await watch(s, '11:00', '11:30');
    await tick(s, '11:30', 22100);
    assert(buys().length === 2, 'no second position after a restart');

    console.log('  an entry that filled nothing');
    s = make('RB-unfilled');
    calls = [];
    await watch(s, '09:15', '09:45');
    await tick(s, '09:45', 22100);
    Object.assign(s.state.legs.kite, { status: 'cancelled', entryCancelled: true });
    await tick(s, '09:47', 22200);
    assert(buys().length === 2, 'cancelled unfilled: the next break buys');
    Object.assign(s.state.legs.kite, { status: 'failed' });
    await tick(s, '09:49', 22300);
    assert(buys().length === 2, 'refused by the broker: no more entries that day (no order on every tick)');

    console.log('  below the range: PE');
    s = make('RB-pe');
    calls = [];
    await watch(s, '09:15', '09:45');
    await tick(s, '09:45', 21999);
    assert(buys().length === 1 && buys()[0].args[1] === 'NIFTY22000PE', `one tick below the low buys the ATM PE (got ${buys()[0]?.args[1]})`);

    console.log('  the window rolls');
    s = make('RB-roll');
    calls = [];
    await watch(s, '10:00', '10:30', 21000, 23000);
    await watch(s, '10:30', '11:00');
    assert(buys().length === 0, 'inside while the wide minutes are in the window');
    await tick(s, '11:00', 22061);
    assert(buys().length === 1, 'the wide minutes older than 30 are out of the range');

    console.log('  a gap in the ticks starts the collection again');
    s = make('RB-gap');
    calls = [];
    await watch(s, '10:00', '10:20');
    await tick(s, '10:40', 22100);
    assert(buys().length === 0, 'no trade on a range with a hole in it');

    console.log('  no entry from 15:00');
    s = make('RB-late');
    calls = [];
    await watch(s, '14:30', '15:00');
    await tick(s, '15:00', 22100);
    assert(buys().length === 0, 'breakout at 15:00 is not traded');

    console.log('  maxNumberOfTrades');
    s = make('RB-max', { maxNumberOfTrades: 1 });
    calls = [];
    await watch(s, '09:15', '09:45');
    await tick(s, '09:45', 22100);
    Object.assign(s.state.legs.kite, { status: 'cancelled', entryCancelled: true });
    await tick(s, '09:47', 22200);
    await tick(s, '09:47', 22210, 1);
    assert(buys().length === 2, 'an entry that filled nothing is not a trade');
    Object.assign(s.state.legs.kite, { status: 'closed', filledQty: 975, soldQty: 975 });
    await tick(s, '09:49', 22300);
    assert(buys().length === 2, 'limit of 1 reached: no further buy that day');
    s = make('RB-max', { maxNumberOfTrades: 1 });
    await watch(s, '10:00', '10:30');
    await tick(s, '10:30', 22100);
    assert(buys().length === 2, 'the count survives a restart');

    s = make('RB-two', { maxNumberOfTrades: 2 });
    calls = [];
    await watch(s, '09:15', '09:45');
    for (const [hhmm, ltp] of [['09:45', 22100], ['09:47', 22200], ['09:49', 22300]] as [string, number][]) {
        await tick(s, hhmm, ltp);
        Object.assign(s.state.legs.kite, { status: 'closed', filledQty: 975, soldQty: 975 });
    }
    assert(buys().length === 2, `limit of 2: two trades (got ${buys().length})`);

    console.log('  rangeWidth');
    for (const [id, high, traded] of [['RB-narrow', 22034, 0], ['RB-exact', 22035, 0], ['RB-wide', 22036, 1]] as [string, number, number][]) {
        s = make(id, { rangeWidth: 35 });
        calls = [];
        await watch(s, '09:15', '09:45', 22000, high);
        await tick(s, '09:45', 22100);
        assert(buys().length === traded, `range ${high - 22000} wide with rangeWidth 35: ${traded ? 'traded' : 'no trade'}`);
    }

    console.log('  stop and target');
    s = make('RB-stop');
    assert(s.exitFor(100).stop === 80 && s.exitFor(100).target === 120, 'stop 20 points under the fill, target 20 above it');

    console.log('  config');
    assert(validateConfigFile({ settings: {}, strategies: [block('RB-cfg')] }).length === 0, `the block is valid (${validateConfigFile({ settings: {}, strategies: [block('RB-cfg')] }).join('; ')})`);
    assert(validateConfigFile({ settings: {}, strategies: [block('RB-cfg', { rangeMinutes: 0 })] }).length === 1, 'rangeMinutes must be positive');
    assert(validateConfigFile({ settings: {}, strategies: [block('RB-cfg', { maxNumberOfTrades: 1 })] }).length === 0, 'maxNumberOfTrades 1 is valid');
    for (const bad of [0, 1.5, '1']) assert(validateConfigFile({ settings: {}, strategies: [block('RB-cfg', { maxNumberOfTrades: bad })] }).length === 1, `maxNumberOfTrades ${JSON.stringify(bad)} is refused`);
    assert(validateConfigFile({ settings: {}, strategies: [block('RB-cfg', { rangeWidth: 35 })] }).length === 0, 'rangeWidth 35 is valid');
    for (const bad of [-1, '35']) assert(validateConfigFile({ settings: {}, strategies: [block('RB-cfg', { rangeWidth: bad })] }).length === 1, `rangeWidth ${JSON.stringify(bad)} is refused`);
    assert(NO_MAX_PROFIT_TYPES.has('RangeBreakoutStrategy'), 'no max-profit limit: neither settings.maxProfit nor a block value locks before the target');

    for (const id of ['RB-up', 'RB-ce', 'RB-unfilled', 'RB-pe', 'RB-roll', 'RB-gap', 'RB-late', 'RB-stop', 'RB-max', 'RB-two', 'RB-narrow', 'RB-exact', 'RB-wide']) fs.rmSync(stateFile(id), { force: true });
    process.exit(process.exitCode ?? 0);
})();
