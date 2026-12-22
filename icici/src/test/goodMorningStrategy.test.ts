/**
 * GoodMorning: decides once per index per day, in the snapshotTime minute, from quote.prevClose.
 * Run: npx tsc, then: node ./dist/test/goodMorningStrategy.test.js
 */
import GoodMorningStrategy from '../strategy/GoodMorningStrategy';
import OrderClient from '../processes/strategies/OrderClient';
import { expandStrategyInstances } from '../util/strategyInstances';
import { ordersForBudget } from '../util/buyBudget';
import moment from 'moment';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

(async () => {
    const buys: any[] = [];
    (OrderClient.getInstance() as any).buyIndex = async (_user: string, req: any) => { buys.push(req); return { tsym: 'X', price: 1 }; };

    const claimed = new Set<string>(); // stands in for the Mongo collection, shared across "restarts"
    const block = (time: string) => ({
        type: 'GoodMorningStrategy', enabled: true, brokers: ['ant'], snapshotTime: time, maxInvestment: 50000,
        nifty: { target: 10, completeStop: 10, minMovementPoints: 10 },
        sensex: { target: 30, completeStop: 30, minMovementPoints: 30 },
    });
    const instances = expandStrategyInstances([block('10:00')] as any[]) as any[];
    assert(instances.map((c) => c.userId).join() === 'GoodMorningStrategy-ANT,GoodMorningStrategy-SENSEX-ANT', 'one block gives one userId per index');
    assert(instances[1].target === 30 && instances[1].index === 'SENSEX', 'each instance carries its own index values');

    const make = (index = 'NIFTY', time = moment().format('HH:mm')) => {
        const cfg = expandStrategyInstances([block(time)] as any[]).find((c: any) => c.index === index) as any;
        const s = new GoodMorningStrategy(cfg.userId) as any;
        s.enabled = true;
        s.instanceConfig = () => cfg;
        s.claimDay = async (i: string, day: string) => !claimed.has(i + day) && !!claimed.add(i + day);
        return s;
    };

    await make('NIFTY', '00:00').processNiftyQuote({ ltp: 24300, prevClose: 24200 });
    assert(buys.length === 0, 'no buy outside the configured minute');

    const s = make();
    await s.processNiftyQuote({ ltp: 24300 });
    assert(buys.length === 0 && claimed.size === 0, 'a tick without prevClose decides nothing');

    await Promise.all([s.processNiftyQuote({ ltp: 24300, prevClose: 24200 }), s.processNiftyQuote({ ltp: 24301, prevClose: 24200 })]);
    assert(buys.length === 1 && buys[0].index === 'NIFTY' && buys[0].maxInvestment === 50000, 'one NIFTY buy for concurrent ticks');

    await s.processSensexQuote({ ltp: 79900, prevClose: 80000 });
    assert(buys.length === 1, 'the NIFTY instance ignores SENSEX ticks');
    await make('SENSEX').processSensexQuote({ ltp: 79900, prevClose: 80000 });
    assert(buys.length === 2 && buys[1].index === 'SENSEX' && buys[1].right !== buys[0].right && buys[1].maxInvestment === 50000, 'SENSEX down buys the other right');

    await make().processNiftyQuote({ ltp: 24100, prevClose: 24200 });
    assert(buys.length === 2, 'a restarted instance does not trade again the same day');

    claimed.clear();
    const flat = make();
    await flat.processNiftyQuote({ ltp: 24205, prevClose: 24200 });
    await flat.processNiftyQuote({ ltp: 24300, prevClose: 24200 });
    assert(buys.length === 2, 'a move below the threshold ends the day');
    assert(ordersForBudget(50000, 150, 65, 1755).join() === '325', 'one order within the freeze quantity');
    assert(ordersForBudget(50000, 10, 65, 1755).join() === '1755,1755,1430', 'split above the freeze quantity, nothing dropped');
    assert(ordersForBudget(50000, 1000, 65, 1755).length === 0, 'no order when one lot does not fit');
    process.exit(process.exitCode ?? 0);
})();
