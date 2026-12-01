/**
 * The combined profit limit is done only when the lock left nothing open: otherwise the trip stays unlocked and is retried every cycle.
 * Mocks only (no config.yml write, no broker call). Run: npx tsc, then: node ./dist/test/combinedMaxProfitRetry.test.js
 */
import * as marketHours from '../util/marketHours';
import Mongo from '../tools/mongo';
import configService from '../prism/ConfigService';
import { checkCombinedMaxProfit } from '../processes/strategies/combinedMaxProfit';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

(marketHours as any).isWithinTradingWindow = () => true;
let latch: any = null;
(Mongo as any).instance = {
    db: {
        collection: () => ({
            findOne: async () => latch,
            updateOne: async (_f: any, u: any) => { latch = { ...(latch ?? {}), ...u.$set }; return {}; },
            find: () => ({ toArray: async () => [] }),
        }),
    },
};
const config: any = { settings: { combinedMaxProfit: 100 }, strategies: [{ type: 'X', userId: 'S1', enabled: true }] };
let writes = 0;
Object.assign(configService as any, { getConfig: () => config, writeConfig: () => { writes++; }, reloadNow: () => undefined });

const position = (status: string, extra: object = {}) => ({ user: 'S1', broker: 'kite', tsym: 'A', status, ...extra });
let result: any = { positions: [], cancelledBuys: [] };
let locks = 0;
const client: any = {
    stats: async () => ({ trades: [], closedTrades: [{ user: 'S1', broker: 'kite', tsym: 'A', realizedPnL: 500, entryTime: new Date() }] }),
    lockProfits: async () => { locks++; return result; },
};
const cycle = () => checkCombinedMaxProfit(client);

(async () => {
    result = { positions: [position('failed'), position('resting')], cancelledBuys: [] };
    await cycle();
    assert(locks === 1 && latch?.tripped === true && latch.locked === false, `a position that could not be sold leaves the trip unlocked (locked=${latch?.locked})`);

    result = { positions: [position('partial')], cancelledBuys: [] };
    await cycle();
    assert(locks === 2 && latch.locked === false, 'it is tried again the next cycle, and a partly locked position is not done either');
    assert(writes === 1, `config.yml is written once, not on every retry (writes ${writes})`);

    result = { positions: [position('resting')], cancelledBuys: [{ broker: 'kite', user: 'S1', tsym: 'A', orderId: 'B1', error: 'refused' }] };
    await cycle();
    assert(locks === 3 && latch.locked === false, 'a resting buy that could not be cancelled keeps the trip unlocked');

    result = { positions: [position('resting'), position('filled')], cancelledBuys: [{ broker: 'kite', user: 'S1', tsym: 'A', orderId: 'B1' }] };
    await cycle();
    await cycle();
    assert(locks === 4 && latch.locked === true, `once everything is sold or resting the trip is done (locks ${locks})`);

    latch = null;
    result = { positions: [position('failed', { exitAtBroker: true })], cancelledBuys: [] };
    await cycle();
    await cycle();
    assert(locks === 5 && latch?.locked === true, 'a position whose exit is held at the broker cannot be locked and is not waited for');

    console.log(process.exitCode === 1 ? 'SOME TESTS FAILED' : 'ALL TESTS PASSED');
    process.exit(process.exitCode ?? 0);
})();
