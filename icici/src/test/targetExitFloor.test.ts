/**
 * A target exit never sells below its target: exitMonitor passes the target as the floor, every chunk of a split square-off gets it,
 * and a stop-loss exit has no floor. Run: npx tsc, then: MOCK_BROKER=true node ./dist/test/targetExitFloor.test.js (from repo root)
 */
import { OptionQuote, Trade } from '../model/model';
import * as exitMonitor from '../processes/order/exitMonitor';
import { squareOffAutoChunked } from '../processes/order/chunkedOrder';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}
const mk = (user: string, token: string, qty: number, broker: any, target?: number, sl?: number): Trade => {
    const t = new Trade();
    t.tsym = `T${token}`; t.token = token; t.quantity = qty; t.price = 100; t.lastTradePrice = 100;
    t.action = 'Buy'; t.status = 'COMPLETE'; t.user = user; t.broker = broker; t.targetPrice = target; t.stopLossPrice = sl;
    return t;
};
const tick = (token: string, ltp: number) => Object.assign(new OptionQuote(), { token, ltp });

async function main() {
    // 1. a target tick hands the target to the exit handler as the floor
    const targetCalls: Array<number | undefined> = [];
    exitMonitor.onExit('kite', async (_t, _e, minSellPrice) => { targetCalls.push(minSellPrice); });
    exitMonitor.registerTrade(mk('TF1', 'TOKF1', 65, 'kite', 41.35, 30.35), 'NFO', 'kite');
    await exitMonitor.handleOptionTick(tick('TOKF1', 41.45));
    assert(targetCalls.length === 1 && targetCalls[0] === 41.35, 'target exit passes the target (41.35) as the sell floor');

    // 2. a stop-loss tick passes no floor
    const stopCalls: Array<number | undefined> = [];
    exitMonitor.onExit('kite', async (_t, _e, minSellPrice) => { stopCalls.push(minSellPrice); });
    exitMonitor.registerTrade(mk('TF2', 'TOKF2', 65, 'kite', 41.35, 30.35), 'NFO', 'kite');
    await exitMonitor.handleOptionTick(tick('TOKF2', 30));
    assert(stopCalls.length === 1 && stopCalls[0] === undefined, 'stop-loss exit has no floor');

    // 3. every chunk of a multi-chunk target exit is sold at or above the target: the floor reaches each chunk's executor call
    const seen: Array<{ qty: number; floor: number | undefined }> = [];
    const executor = {
        brokerName: 'kite' as const,
        squareOff: async (_u: string, _s: string, q: number, _e: string, floor?: number) => {
            seen.push({ qty: q, floor });
            const t = new Trade();
            t.quantity = q; t.price = floor ?? 0;
            return t;
        },
    };
    await squareOffAutoChunked(executor as any, 'TF3', 'NIFTY01DEC2626000CE', 2535, 'NFO', 41.35);
    assert(seen.length >= 2, `a 2535 exit is split into chunks (${seen.length} chunks)`);
    assert(seen.reduce((s, c) => s + c.qty, 0) === 2535, 'the chunks cover the whole 2535 position');
    assert(seen.every((c) => c.floor === 41.35), 'every chunk carries the target floor 41.35');

    // 4. no floor given: the chunks carry none (manual and stop-loss exits unchanged)
    seen.length = 0;
    await squareOffAutoChunked(executor as any, 'TF4', 'NIFTY01DEC2626000CE', 2535, 'NFO');
    assert(seen.length >= 2 && seen.every((c) => c.floor === undefined), 'without a floor no chunk carries one');

    console.log(process.exitCode ? 'SOME TESTS FAILED' : 'ALL TESTS PASSED');
    process.exit(process.exitCode ?? 0);
}
main();
