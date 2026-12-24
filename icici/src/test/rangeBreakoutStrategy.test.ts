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
import { formatPercentFields } from '../prism/percentConfig';
import { capForBlock } from '../processes/strategies/globalMaxProfit';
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

const block = (userId: string, extra: any = {}) => ({ type: 'RangeBreakoutStrategy', userId, enabled: true, rangeMinutes: 30, startTime: '10:00', stop: 20, target: 20, maxInvestment: 100000, maxProfit: 5000, brokers: ['kite'], ...extra });
const at = (hhmm: string, seconds = 0) => { const [h, m] = hhmm.split(':').map(Number); const d = new Date(); d.setHours(h, m, seconds, 0); return d.getTime(); };
const stateFile = (userId: string) => `/tmp/range-breakout-test-${userId}-${process.pid}.json`;

function make(userId: string): any {
    const cfg = block(userId);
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

    console.log('  the range is collected from startTime only');
    let s = make('RB-up');
    calls = [];
    await watch(s, '09:15', '10:00', 21900, 22200); // before startTime: not part of the range
    await watch(s, '10:00', '10:29');
    await tick(s, '10:29', 22100);
    assert(buys().length === 0, 'no trade before 30 minutes from startTime, even above the range');

    console.log('  inside the range: no trade; above: CE');
    s = make('RB-ce');
    calls = [];
    await watch(s, '10:00', '10:30');
    await tick(s, '10:30', 22060);
    await tick(s, '10:30', 22000, 1);
    assert(buys().length === 0, 'the high and the low themselves are inside the range');
    await tick(s, '10:30', 22061, 2);
    assert(buys().length === 1 && buys()[0].args[1] === 'NIFTY22050CE', `one tick above the high buys the ATM CE (got ${buys()[0]?.args[1]})`);
    assert(buys()[0]?.args[3] === 975, `sized from maxInvestment: 975 at 100 (got ${buys()[0]?.args[3]})`);

    console.log('  one trade a day');
    await tick(s, '10:31', 21000);
    assert(buys().length === 1, 'a later breakout the other way does not trade');
    s = make('RB-ce'); // same state file: a restart
    await watch(s, '11:00', '11:30');
    await tick(s, '11:30', 22100);
    assert(buys().length === 1, 'nor after a restart');

    console.log('  below the range: PE');
    s = make('RB-pe');
    calls = [];
    await watch(s, '10:00', '10:30');
    await tick(s, '10:30', 21999);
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

    console.log('  stop and target');
    s = make('RB-stop');
    assert(s.exitFor(100).stop === 80 && s.exitFor(100).target === 120, 'stop 20 points under the fill, target 20 above it');

    console.log('  config');
    assert(validateConfigFile({ settings: {}, strategies: [block('RB-cfg')] }).length === 0, `the block is valid (${validateConfigFile({ settings: {}, strategies: [block('RB-cfg')] }).join('; ')})`);
    assert(validateConfigFile({ settings: {}, strategies: [block('RB-cfg', { rangeMinutes: 0 })] }).length === 1, 'rangeMinutes must be positive');
    assert(formatPercentFields(block('RB-cfg')).maxProfit === 5000, 'a config write keeps maxProfit in rupees');
    assert(capForBlock(block('RB-cfg')) === 5000, 'the block maxProfit is the rupee cap of the profit monitor');

    for (const id of ['RB-up', 'RB-ce', 'RB-pe', 'RB-roll', 'RB-gap', 'RB-late', 'RB-stop']) fs.rmSync(stateFile(id), { force: true });
    process.exit(process.exitCode ?? 0);
})();
