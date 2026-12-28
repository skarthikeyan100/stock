/**
 * AverageSkewStrategy against a stubbed OrderClient (no broker, no order process), on a test clock.
 * Run: npx tsc, then: node ./dist/test/averageSkewStrategy.test.js
 */
import * as fs from 'fs';
import OrderClient from '../processes/strategies/OrderClient';
import AverageSkewStrategy from '../strategy/AverageSkewStrategy';
import configService from '../prism/ConfigService';
import { settingFor } from '../prism/configVocabulary';
import { validateConfigFile } from '../prism/configValidation';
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

const block = (userId: string, extra: any = {}) => ({ type: 'AverageSkewStrategy', userId, enabled: true, periodMinutes: 30, stop: 10, target: 10, quantity: 65, brokers: ['kite'], ...extra });
const at = (hhmm: string, seconds = 0) => { const [h, m] = hhmm.split(':').map(Number); const d = new Date(); d.setHours(h, m, seconds, 0); return d.getTime(); };
const stateFile = (userId: string) => `/tmp/average-skew-test-${userId}-${process.pid}.json`;

function make(userId: string, extra: any = {}): any {
    const cfg = block(userId, extra);
    const s: any = new AverageSkewStrategy(userId);
    s.enabled = true;
    s.cfg = () => cfg;
    s.setting = (key: string) => settingFor(cfg, configService.getConfig().settings as any, key);
    s.stateFile = () => stateFile(userId);
    s.clock = at('09:15');
    s.now = () => s.clock;
    s.surplus = undefined; // undefined = agrees with whatever the skew says
    s.selection.getDirectionBySurplus = async () => ({ side: s.surplus !== undefined ? s.surplus : s.lastDiff, ce: 1, pe: 1 });
    return s;
}
async function tick(s: any, hhmm: string, ltp: number, seconds = 0) {
    s.clock = at(hhmm, seconds);
    await s.processNiftyQuote({ ltp, prevClose: 22000 });
}
// One tick a minute from 09:15 for 30 minutes, then the first tick of 09:45.
async function period(s: any, prices: number[]) {
    s.lastDiff = prices[29] > prices[0] ? 'CE' : 'PE';
    for (let i = 0; i < 30; i++) {
        s.clock = at('09:15') + i * 60_000;
        await s.processNiftyQuote({ ltp: prices[i], prevClose: 22000 });
    }
    await tick(s, '09:45', prices[29]);
}
const buys = () => calls.filter((c) => c.fn === 'placeLimitBuyBare');
// 30 prices from `open` to `close` that sit at `mid` in between.
const shape = (open: number, mid: number, close: number, other = mid) => [open, other, ...Array(27).fill(mid), close];

(async () => {
    console.log('AverageSkewStrategy');
    const cases: [string, number[], string | null][] = [
        ['falling, avg near the low: PE', shape(22100, 22010, 22000), 'PE'],
        ['rising, avg near the high: CE', shape(22000, 22090, 22100), 'CE'],
        ['falling, avg near the high: none', shape(22100, 22090, 22000), null],
        ['rising, avg near the low: none', shape(22000, 22010, 22100), null],
        ['falling, avg in the middle: none', shape(22100, 22050, 22000), null],
        ['flat (close = open): none', shape(22000, 22000, 22000, 22100), null],
    ];
    const ids: string[] = [];
    for (let i = 0; i < cases.length; i++) {
        const [name, prices, right] = cases[i];
        ids.push(`AS-${i}`);
        const s = make(`AS-${i}`);
        calls = [];
        await period(s, prices);
        assert(right ? buys().length === 1 && buys()[0].args[1].endsWith(right) : buys().length === 0, `${name} (got ${buys()[0]?.args[1] ?? 'no buy'})`);
    }

    console.log('  order-book surplus');
    for (const [i, surplus] of ['CE', null].entries()) {
        ids.push(`AS-surplus${i}`);
        const t = make(`AS-surplus${i}`);
        t.surplus = surplus;
        calls = [];
        await period(t, shape(22100, 22010, 22000));
        assert(buys().length === 0, `skew PE, surplus ${surplus ?? 'none'}: no buy`);
    }

    console.log('  the 40% line');
    for (const [i, [mid, traded]] of ([[22037, 1], [22045, 0]] as [number, number][]).entries()) {
        ids.push(`AS-band${i}`);
        const t = make(`AS-band${i}`);
        calls = [];
        await period(t, shape(22100, mid, 22000));
        assert(buys().length === traded, `falling, avg about ${mid - 22000}% up the range: ${traded ? 'PE' : 'none'}`);
    }

    console.log('  not before the period is complete');
    let s = make('AS-early');
    calls = [];
    for (let i = 0; i < 29; i++) await tick(s, `09:${15 + i}`, i ? 22010 : 22100);
    assert(buys().length === 0, 'no trade inside the first 30 minutes');

    console.log('  maxNumberOfTrades and one position at a time');
    s = make('AS-max', { maxNumberOfTrades: 1 });
    calls = [];
    await period(s, shape(22100, 22010, 22000));
    await tick(s, '09:46', 22000);
    assert(buys().length === 1, 'no second buy while the first is open');
    Object.assign(s.state.legs.kite, { status: 'closed', filledQty: 65, soldQty: 65 });
    await tick(s, '09:47', 22000);
    assert(buys().length === 1, 'limit of 1 reached');

    console.log('  quantity and three trades');
    s = make('AS-three', { maxNumberOfTrades: 3 });
    calls = [];
    await period(s, [...Array(5).fill(22100), ...Array(24).fill(22010), 22000]); // the high stays in the period for the next minutes
    for (let minute = 46; minute < 50; minute++) {
        Object.assign(s.state.legs.kite, { status: 'closed', filledQty: 65, soldQty: 65 });
        await tick(s, `09:${minute}`, 22000);
    }
    assert(buys().length === 3, `limit of 3: three trades (got ${buys().length})`);
    assert(buys().every((c) => c.args[3] === 65), `every buy is 65 (got ${buys().map((c) => c.args[3]).join(',')})`);
    ids.push('AS-three');

    console.log('  stop and target');
    assert(s.exitFor(100).stop === 90 && s.exitFor(100).target === 110, 'stop and target 10 points');

    console.log('  config');
    const errors = (extra: any) => validateConfigFile({ settings: {}, strategies: [block('AS-cfg', extra)] });
    assert(errors({}).length === 0, `the block is valid (${errors({}).join('; ')})`);
    assert(errors({ periodMinutes: 0 }).length === 1, 'periodMinutes must be positive');
    for (const bad of [0, 100, '65']) assert(errors({ quantity: bad }).some((e: string) => e.includes('quantity')), `quantity ${JSON.stringify(bad)} is refused`);
    assert(errors({ maxInvestment: 100000 }).length === 1, 'maxInvestment is refused');

    for (const id of [...ids, 'AS-early', 'AS-max']) fs.rmSync(stateFile(id), { force: true });
    process.exit(process.exitCode ?? 0);
})();
