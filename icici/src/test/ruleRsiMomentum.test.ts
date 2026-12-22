/**
 * RSI_p_hi_lo_MOM (RuleBasedStrategy): Wilder RSI above hi -> UP (buy CE), below lo -> DOWN (buy PE), from the live builder's RSI value.
 * Run: node ./dist/test/ruleRsiMomentum.test.js
 */
import { parseRuleIndicator, ruleSignal } from '../strategy/ruleIndicators';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}
const throws = (name: string) => { try { parseRuleIndicator(name); return false; } catch { return true; } };

const ind = parseRuleIndicator('RSI_14_60_40_MOM');
const results = (value: number) => ({ rsi: [{ period: 5, overbought: 70, oversold: 30, value: 50 }, { period: 14, overbought: 70, oversold: 30, value }] });
assert(ruleSignal(ind, results(61)) === 'UP', 'above 60 is UP');
assert(ruleSignal(ind, results(39)) === 'DOWN', 'below 40 is DOWN');
assert(ruleSignal(ind, results(60)) === 'NEUTRAL' && ruleSignal(ind, results(40)) === 'NEUTRAL', 'at or between the levels is NEUTRAL');
assert(ruleSignal(ind, { rsi: [] }) === null, 'no value for the period is null');
assert(throws('RSI_28_60_40_MOM'), 'a period the builder does not compute is rejected');
assert(throws('RSI_14_40_60_MOM'), 'upper level below the lower is rejected');
assert(throws('RSI_14_60_40'), 'the plain form still needs a computed threshold pair');
