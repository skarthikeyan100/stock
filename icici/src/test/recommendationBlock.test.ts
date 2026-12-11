/**
 * The pure rules of POST /strategies/recommendation (recommendationBlock.ts): no broker, no Mongo, no config file.
 * Run: npx tsc, then: node ./dist/test/recommendationBlock.test.js
 */
import { parseRecommendation, tradeInProgress, recommendationKey } from '../strategy/recommendationBlock';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

console.log('recommendationBlock');
const q = { index: 'NIFTY', right: 'put', strikePrice: '25550', price: '120', targetPoints: '20', stopLossPoints: '20' };
const ok: any = parseRecommendation(q, 5);
assert(!ok.error && ok.values.contract === '25550 PE' && ok.values.index === 'NIFTY', 'contract and index');
assert(ok.values.entryPrice === 120 && ok.values.targetPrice === 140 && ok.values.stopLoss === 100, 'points become prices');
assert((parseRecommendation({ ...q, index: undefined, right: 'call' }, 5) as any).values.index === 'NIFTY', 'index defaults to NIFTY');
assert((parseRecommendation({ ...q, price: '120.1', targetPoints: '20.2', stopLossPoints: '0.1' + '' }, 0) as any).values.targetPrice === 140.3, 'no float noise');
for (const [bad, why] of [
    [{ index: 'BANKNIFTY' }, 'BANKNIFTY'], [{ right: 'CE' }, 'right not call/put'], [{ strikePrice: '25' }, 'short strike'], [{ strikePrice: undefined }, 'no strike'],
    [{ price: 'abc' }, 'price not a number'], [{ targetPoints: '0' }, 'zero target'], [{ stopLossPoints: '-1' }, 'negative stop'],
    [{ stopLossPoints: '120' }, 'stop price 0'], [{ stopLossPoints: '5' }, 'stop not below the order price'], [{ price: ['1', '2'] }, 'repeated parameter'],
] as [object, string][]) {
    assert(!!(parseRecommendation({ ...q, ...bad }, 5) as any).error, `refused: ${why}`);
}

const leg = (o: object) => ({ status: 'filled', qty: 65, filledQty: 65, soldQty: 65, ...o });
const state = (l: object, day = '2026-12-11') => ({ day, keys: [], legs: { kite: l } });
assert(!tradeInProgress(null, '2026-12-11'), 'no state file: none');
assert(!tradeInProgress(state(leg({})), '2026-12-11'), 'bought and sold: none');
assert(!!tradeInProgress(state(leg({ soldQty: 0 })), '2026-12-11'), 'held position');
assert(!!tradeInProgress(state(leg({ status: 'placing', filledQty: 0, soldQty: 0 })), '2026-12-11'), 'placing');
assert(!!tradeInProgress(state(leg({ status: 'resting', filledQty: 0, soldQty: 0 })), '2026-12-11'), 'resting');
assert(!!tradeInProgress(state(leg({ status: 'closed', filledQty: 30, soldQty: 30 })), '2026-12-11'), 'entry rest still open');
assert(!tradeInProgress(state(leg({ status: 'closed', filledQty: 30, soldQty: 30, entryCancelled: true })), '2026-12-11'), 'entry rest cancelled');
assert(!tradeInProgress(state(leg({ status: 'cancelled', filledQty: 0, soldQty: 0 })), '2026-12-11'), 'cancelled unfilled');
assert(!tradeInProgress(state(leg({ status: 'resting' }), '2026-12-10'), '2026-12-11'), "an earlier day's state does not block");
assert(recommendationKey({ contract: '25550 PE', entryPrice: 120, targetPrice: 140, stopLoss: 100, maxInvestment: 100000 }) === '25550 PE|120|140|100|100000|5', 'key as stored in the state file');
