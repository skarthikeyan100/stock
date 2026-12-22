/**
 * GoodMorning: decides once per index per day, in the snapshotTime minute, from quote.prevClose.
 * Run: npx tsc, then: node ./dist/test/goodMorningStrategy.test.js
 */
import GoodMorningStrategy from '../strategy/GoodMorningStrategy';
import OrderClient from '../processes/strategies/OrderClient';
import moment from 'moment';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

(async () => {
    const buys: any[] = [];
    (OrderClient.getInstance() as any).buyIndex = async (_user: string, req: any) => { buys.push(req); return { tsym: 'X', price: 1 }; };

    const claimed = new Set<string>(); // stands in for the Mongo collection, shared across "restarts"
    const make = (time = moment().format('HH:mm')) => {
        const s = new GoodMorningStrategy('GoodMorningStrategy') as any;
        s.enabled = true;
        s.instanceConfig = () => ({
            snapshotTime: time,
            nifty: { quantity: 65, target: 10, completeStop: 10, minMovementPoints: 10 },
            sensex: { quantity: 200, target: 30, completeStop: 30, minMovementPoints: 30 },
        });
        s.claimDay = async (index: string, day: string) => !claimed.has(index + day) && !!claimed.add(index + day);
        return s;
    };

    await make('00:00').processNiftyQuote({ ltp: 24300, prevClose: 24200 });
    assert(buys.length === 0, 'no buy outside the configured minute');

    const s = make();
    await s.processNiftyQuote({ ltp: 24300 });
    assert(buys.length === 0 && claimed.size === 0, 'a tick without prevClose decides nothing');

    await Promise.all([s.processNiftyQuote({ ltp: 24300, prevClose: 24200 }), s.processNiftyQuote({ ltp: 24301, prevClose: 24200 })]);
    assert(buys.length === 1 && buys[0].index === 'NIFTY' && buys[0].quantity === 65, 'one NIFTY buy for concurrent ticks');

    await s.processSensexQuote({ ltp: 79900, prevClose: 80000 });
    assert(buys.length === 2 && buys[1].index === 'SENSEX' && buys[1].right !== buys[0].right && buys[1].quantity === 200, 'SENSEX down buys the other right');

    await make().processNiftyQuote({ ltp: 24100, prevClose: 24200 });
    assert(buys.length === 2, 'a restarted instance does not trade again the same day');

    claimed.clear();
    const flat = make();
    await flat.processNiftyQuote({ ltp: 24205, prevClose: 24200 });
    await flat.processNiftyQuote({ ltp: 24300, prevClose: 24200 });
    assert(buys.length === 2, 'a move below the threshold ends the day');
    process.exit(process.exitCode ?? 0);
})();
