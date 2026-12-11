/**
 * ExpiryRocStrategy (rate-of-change entry) against a stubbed OrderClient, tokenRouter and global latch (no broker, no Mongo, no network).
 * Run: npx tsc, then: node ./dist/test/expiryRocStrategy.test.js
 */
import '../util/tz';
import OrderClient from '../processes/strategies/OrderClient';
import ExpiryRocStrategy from '../strategy/ExpiryRocStrategy';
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
const fake: any = new Proxy({}, {
    get: (_t, fn: string) => async (...args: any[]) => {
        calls.push({ fn, args });
        switch (fn) {
            case 'resolveOptionContract': return { tsym: `${args[1].index}${args[1].strike}${args[1].right}`, token: `${args[1].right}-T`, exchange: args[1].index === 'SENSEX' ? 'BFO' : 'NFO' };
            case 'placeLimitBuyBare': return { orderId: `B${calls.filter((c) => c.fn === 'placeLimitBuyBare').length}` };
            case 'getOptionLtp': return 100;
            case 'getOrderPrice': return { price: 100, bid: 100, ask: 100, ltp: 100, spread: 0 };
            case 'attachProtection': return { mode: 'gtt' };
            case 'getPendingSells': return [];
            case 'cancelRestingLimitSells': return { cancelFailed: false, filledQty: 0 };
            case 'cancelRestingLimitBuys': return { cancelFailed: false, filledQty: 0 };
            default: return {};
        }
    },
});
(OrderClient as any).getInstance = () => fake;
tokenRouter.watchTokenOnSource = () => {};
tokenRouter.unwatchTokenOnSource = () => {};
latch.isGlobalMaxProfitLatched = async () => false;

const buys = () => calls.filter((c) => c.fn === 'placeLimitBuyBare');
const resolves = () => calls.filter((c) => c.fn === 'resolveOptionContract').map((c) => c.args[1]);

const RealNow = Date.now;
let clock = 1_700_000_000_000;
Date.now = () => clock;
const files: string[] = [];
function make(userId: string, extra: any = {}): any {
    const cfg: any = { type: 'ExpiryRocStrategy', userId, right: 'CE', rocSeconds: 60, rocThreshold: 8, maxInvestment: 13000, target: 10, completeStop: 10, driftPoints: 10, brokers: ['kite'], index: 'NIFTY', ...extra };
    const s: any = new ExpiryRocStrategy(userId);
    s.enabled = true;
    s.isTimeInRange = () => true;
    s.cfg = () => cfg;
    s.setting = (key: string) => settingFor(cfg, settings, key);
    const file = `/tmp/expiryroc-test-${userId}-${process.pid}.json`;
    files.push(file);
    s.stateFile = () => file;
    return s;
}
// One index tick per second from `from` to `to` (linear), through the handler of the block's index.
async function run(s: any, index: 'NIFTY' | 'SENSEX', from: number, to: number, seconds: number) {
    for (let i = 0; i <= seconds; i++) {
        clock += 1000;
        const ltp = from + ((to - from) * i) / seconds;
        const q = { ltp, ltt: String(Math.floor(clock / 1000)), prevClose: from };
        if (index === 'SENSEX') await s.processSensexQuote(q); else await s.processNiftyQuote(q);
    }
}

(async () => {
    console.log('ExpiryRocStrategy');

    console.log('  a move below the threshold buys nothing');
    calls = [];
    let s = make('ROC-flat');
    await run(s, 'NIFTY', 23500, 23504, 120);
    assert(buys().length === 0, `4 points in 120 s with threshold 8: no buy (got ${buys().length})`);

    console.log('  an up move above the threshold buys the ATM CE');
    calls = [];
    s = make('ROC-up');
    await run(s, 'NIFTY', 23500, 23500, 70);
    assert(buys().length === 0, 'flat market: no buy');
    await run(s, 'NIFTY', 23500, 23520, 60);
    assert(buys().length === 1 && resolves()[0].right === 'CE', `a rise of 20 points in 60 s buys one CE (got ${JSON.stringify(resolves())})`);
    assert(resolves()[0].strike % 50 === 0 && Math.abs(resolves()[0].strike - 23520) <= 50, `ATM strike near the spot (got ${resolves()[0]?.strike})`);
    assert(buys()[0].args[3] === 130, `13000 / (100 x 65) = 2 lots = 130 (got ${buys()[0]?.args[3]})`);

    console.log('  a down move above the threshold buys the PE');
    calls = [];
    s = make('ROC-down');
    await run(s, 'NIFTY', 23500, 23500, 70);
    await run(s, 'NIFTY', 23500, 23480, 60);
    assert(buys().length === 1 && resolves()[0].right === 'PE', `a fall of 20 points in 60 s buys one PE (got ${JSON.stringify(resolves())})`);

    console.log('  a SENSEX block is driven by SENSEX ticks only, ATM step 100');
    calls = [];
    s = make('ROC-sensex', { index: 'SENSEX', rocThreshold: 20 });
    await run(s, 'NIFTY', 83000, 83100, 70);
    assert(buys().length === 0, 'NIFTY ticks do not drive a SENSEX block');
    await run(s, 'SENSEX', 83600, 83600, 70);
    await run(s, 'SENSEX', 83600, 83660, 60);
    assert(buys().length === 1 && resolves()[0].right === 'CE' && resolves()[0].index === 'SENSEX' && resolves()[0].strike % 100 === 0, `SENSEX +60 in 60 s buys one CE on a 100 strike (got ${JSON.stringify(resolves())})`);

    console.log('  one position at a time: a continuing move does not buy again while the leg is open');
    const before = buys().length;
    await run(s, 'SENSEX', 83660, 83800, 60);
    assert(buys().length === before, 'no second buy while the first is open');

    for (const f of files) { try { require('fs').unlinkSync(f); } catch { /* none */ } }
    Date.now = RealNow;
    process.exit(process.exitCode ?? 0);
})();
