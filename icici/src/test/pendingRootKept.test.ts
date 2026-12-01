/**
 * A root buy whose outcome is unknown keeps its persisted record, so a restart or reset cannot buy a second root: the record is settled against
 * the broker later. SimpleContinuous, ScaledHedged and ExperimentalScaled, against a stubbed OrderClient (no broker).
 * Run: npx tsc, then: node ./dist/test/pendingRootKept.test.js
 */
import fs from 'fs';
import OrderClient from '../processes/strategies/OrderClient';
import AntContractMaster from '../ant/AntContractMaster';
import SimpleContinuousStrategy from '../strategy/SimpleContinuousStrategy';
import ScaledHedgedStrategy from '../strategy/ScaledHedgedStrategy';
import ExperimentalScaledStrategy from '../strategy/ExperimentalScaledStrategy';
import configService from '../prism/ConfigService';
import { settingFor } from '../prism/configVocabulary';
(configService.getConfig().settings as any).eodCloseTime = '23:59';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

let buyError = 'order IPC request timed out';
let buys = 0;
const fake: any = new Proxy({}, {
    get: (_t, fn: string) => async (...args: any[]) => {
        switch (fn) {
            case 'getContractByPriceRangeBare': return { tradingSymbol: `N23900${args[2]}`, antToken: `${args[2]}23900`, exchange: 'NFO', strike: 23900, premium: 100, instrumentToken: 1, lotSize: 65 };
            case 'buyContractBare': buys++; throw new Error(buyError);
            case 'getPendingBuys': return [];
            case 'getPendingSells': return [];
            default: return {};
        }
    },
});
(OrderClient as any).getInstance = () => fake;
(AntContractMaster as any).getInstance = () => ({ entryStrike: () => 23900, findByToken: () => undefined });

let n = 0;
function make(Strategy: any) {
    const cfg: any = { type: Strategy.name, userId: `PR-${++n}`, initialQuantity: 65, maxInvestment: 200000, priceDiff: 10, maxProfit: 20000, brokers: ['kite'] };
    const s: any = new Strategy(cfg.userId);
    const file = `/tmp/pending-root-test-${cfg.userId}-${process.pid}.json`;
    s.enabled = true; s.stateLoaded = true;
    s.cfg = () => cfg;
    s.setting = (key: string) => settingFor(cfg, configService.getConfig().settings as any, key);
    s.stateFile = () => file;
    s.watch = () => {}; s.unwatch = () => {}; s.isEod = () => false; s.ensureLoaded = () => {};
    s.setPair = function (pair: any) { this.state.pair = pair; };
    s.placeSell = async () => {};
    s.isTimeInRange = () => true; s.direction = async () => 'CE';
    s.state = { day: 'x', legs: {}, seq: 0, pnlStarted: true, realizedPnl: 0, profitTripped: false };
    s.lastNiftyLtp = 23900;
    return s;
}
const stored = (s: any) => JSON.parse(fs.readFileSync(s.stateFile(), 'utf8'));

(async () => {
    for (const Strategy of [SimpleContinuousStrategy, ScaledHedgedStrategy, ExperimentalScaledStrategy]) {
        console.log(Strategy.name);
        buys = 0;
        buyError = 'order IPC request timed out';
        const s = make(Strategy);
        s.resolveUnconfirmedBuy = async () => ({ kind: 'unknown', why: 'the resting buy could not be cancelled' });
        await s.openRoot('CE', 23900, 65, 200000);
        assert(buys === 1 && s.state.pendingRoot?.tsym === 'N23900CE' && stored(s).pendingRoot?.tsym === 'N23900CE', 'unknown outcome: the root buy stays recorded, also on disk');
        s.reset();
        assert(stored(s).pendingRoot?.tsym === 'N23900CE', 'a reset keeps the record');
        await s.processNiftyQuote({ ltp: 23900 } as any);
        assert(buys === 1, 'no second root is bought while it is unsettled');
        s.resolveUnconfirmedBuy = async () => ({ kind: 'filled', qty: 65, price: 101 });
        s.lastRootSettle = 0;
        await s.settlePendingRoot();
        const legs: any[] = Object.values(s.state.legs);
        assert(legs.length === 1 && legs[0].qty === 65 && legs[0].role === 'root' && !s.state.pendingRoot && !stored(s).pendingRoot, 'once the broker shows it filled it is adopted as the root');

        buyError = '[NOT_PLACED] refused';
        const r = make(Strategy);
        await r.openRoot('CE', 23900, 65, 200000);
        assert(!r.state.pendingRoot && !stored(r).pendingRoot, 'a buy that was definitely not placed leaves no record');
    }
    console.log(process.exitCode === 1 ? 'SOME TESTS FAILED' : 'ALL TESTS PASSED');
    process.exit(process.exitCode ?? 0);
})();
