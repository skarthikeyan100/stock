/**
 * Verifies POST /config's server-side validation (src/prism/configValidation.ts)
 * rejects a negative lossLimit, a non-positive quantity, and an inverted
 * completeStop/target pair, while still accepting a valid config
 * update - and that the target/stop-loss cross-field check grandfathers an
 * already-persisted (pre-validation) bad pair left unchanged, but still
 * rejects a request that actively introduces a new bad pair.
 * Run: npm run build (compile), then: node ./dist/test/configValidation.test.js
 */

import { validateNumericRanges, validateTargetVsStopLoss, validateFlatConfig, validateConfigFile } from '../prism/configValidation';
import { toPercentNumber, formatPercentFields, normalizePercentFields, drawdownLimit, drawdownDecision } from '../prism/percentConfig';
import fs from 'fs';
import os from 'os';
import path from 'path';

function assert(condition: boolean, message: string) {
    if (condition) {
        console.log(`  PASS: ${message}`);
    } else {
        console.log(`  FAIL: ${message}`);
        process.exitCode = 1;
    }
}

async function main() {
    // --- negative lossLimit is rejected ---
    const negLossLimitErrors = validateNumericRanges('testStrategy', { lossLimit: -100 });
    assert(negLossLimitErrors.length > 0, `negative lossLimit is rejected (errors: ${JSON.stringify(negLossLimitErrors)})`);

    // --- negative quantity is rejected ---
    const negQuantityErrors = validateNumericRanges('testStrategy', { quantity: -5 });
    assert(negQuantityErrors.length > 0, `negative quantity is rejected (errors: ${JSON.stringify(negQuantityErrors)})`);

    // --- zero quantity is also rejected (must be > 0, not just >= 0) ---
    const zeroQuantityErrors = validateNumericRanges('testStrategy', { quantity: 0 });
    assert(zeroQuantityErrors.length > 0, `zero quantity is rejected (errors: ${JSON.stringify(zeroQuantityErrors)})`);

    // --- completeStop >= target is rejected ---
    const invertedErrors = validateTargetVsStopLoss('GoodMorningStrategy', { target: 10, completeStop: 10 });
    assert(invertedErrors.length > 0, `completeStop >= target (10 >= 10) is rejected (errors: ${JSON.stringify(invertedErrors)})`);

    const invertedErrors2 = validateTargetVsStopLoss('GoodMorningStrategy', { target: 10, completeStop: 15 });
    assert(invertedErrors2.length > 0, `completeStop > target (15 > 10) is rejected (errors: ${JSON.stringify(invertedErrors2)})`);

    // --- a valid config update passes ---
    const validRangeErrors = validateNumericRanges('testStrategy', { lossLimit: 15000, quantity: 65, minPrice: 20, maxPrice: 150 });
    assert(validRangeErrors.length === 0, `a valid range-only config passes (errors: ${JSON.stringify(validRangeErrors)})`);

    const validPairErrors = validateTargetVsStopLoss('GoodMorningStrategy', { target: 10, completeStop: 5 });
    assert(validPairErrors.length === 0, `a valid target > completeStop pair passes (errors: ${JSON.stringify(validPairErrors)})`);

    assert(validateTargetVsStopLoss('settings', { manualTarget: 2, manualCompleteStop: 10 }).length === 1, 'the manual-order defaults are a pair');
    assert(validateTargetVsStopLoss('settings', { target: 10, completeStop: 20 }).length === 0, 'the global exits are not a pair');

    // --- renamed keys are refused, each naming its replacement ---
    for (const [label, key, now] of [
        ['SimpleContinuousStrategy', 'priceDiff', 'target and stop'], ['SimpleContinuousStrategy', 'slDistance', 'completeStop'], ['ContinuousStrategy', 'slDistance', 'stop'],
        ['ContinuousStrategy', 'squareOffDistance', 'completeStop'], ['ContinuousStrategy', 'targetDistance', 'target'], ['BulkPcrStrategy', 'targetPoints', 'target'],
        ['settings', 'targetPoints', 'manualTarget'], ['settings', 'stopLossPriceDiff', 'manualCompleteStop'], ['settings', 'stopLoss', 'completeStop'],
        ['RecommendationStrategy', 'stopLoss', 'completeStopPrice'], ['TargetReachStrategy', 'targetPrice', 'entryPrice'], ['GapStrategy', 'coverOrderStopLossPoints', 'coverOrderCompleteStop'],
    ]) {
        const errors = validateNumericRanges(label, { [key]: 10 });
        assert(errors.some((e) => e.includes(`${label}.${key} was renamed to ${now}`)), `${label}.${key} is refused (${JSON.stringify(errors)})`);
    }
    assert(validateNumericRanges('RecommendationStrategy', { targetPrice: 150, entryPrice: 120, completeStopPrice: 95 }).length === 0, 'the absolute-price keys are accepted');
    assert(validateNumericRanges('SimpleContinuousStrategy', { target: 10, stop: 10, completeStop: '20%' }).length > 0, 'a percent completeStop on a hedge block is refused');
    assert(validateNumericRanges('SimpleContinuousStrategy', { target: 10, stop: 10, completeStop: 'none' }).length === 0, "completeStop 'none' on a hedge block is accepted");

    // --- validateFlatConfig: grandfathers an unchanged legacy bad pair ---
    // Mirrors this repo's actual config.yml today: GoodMorningStrategy has
    // target:10, completeStop:10 (equal, technically invalid) already
    // persisted before this validation existed. Re-posting it UNCHANGED
    // (e.g. the Admin UI's full-object autosave after an unrelated edit
    // elsewhere) must not be blocked.
    const currentFlat = {
        settings: { minPrice: 20, maxPrice: 30000 },
        goodMorningStrategy: { type: 'GoodMorningStrategy', enabled: false, quantity: 65, target: 10, completeStop: 10 },
    };
    const repostUnchanged = validateFlatConfig(currentFlat, currentFlat);
    assert(repostUnchanged.length === 0, `re-posting an unchanged legacy bad target/completeStop pair is grandfathered, not rejected (errors: ${JSON.stringify(repostUnchanged)})`);

    // --- validateFlatConfig: still rejects a NEW bad pair introduced by this request ---
    const newBadPairFlat = {
        settings: { minPrice: 20, maxPrice: 30000 },
        goodMorningStrategy: { type: 'GoodMorningStrategy', enabled: false, quantity: 65, target: 5, completeStop: 10 },
    };
    const rejectedNewChange = validateFlatConfig(newBadPairFlat, currentFlat);
    assert(rejectedNewChange.length > 0, `a request that CHANGES target/completeStop into a bad pair is rejected (errors: ${JSON.stringify(rejectedNewChange)})`);

    // --- validateFlatConfig: a fully valid full-payload update passes cleanly ---
    const validFullFlat = {
        settings: { minPrice: 20, maxPrice: 30000, maxDailyDrawdownPercent: 40 },
        goodMorningStrategy: { type: 'GoodMorningStrategy', enabled: true, quantity: 65, target: 10, completeStop: 5 },
    };
    const validFullErrors = validateFlatConfig(validFullFlat, currentFlat);
    assert(validFullErrors.length === 0, `a fully valid full config payload passes with no errors (errors: ${JSON.stringify(validFullErrors)})`);

    // --- percent fields: "N" and "N%" are both accepted ---
    assert(toPercentNumber(2) === 2 && toPercentNumber('2') === 2 && toPercentNumber('2%') === 2 && toPercentNumber(' 2.5 % ') === 2.5,
        'toPercentNumber accepts 2, "2", "2%" and " 2.5 % "');
    assert(toPercentNumber('abc%') === null && toPercentNumber('2 pct') === null && toPercentNumber(undefined) === null,
        'toPercentNumber returns null for unparseable values');
    const normalized: Record<string, any> = normalizePercentFields({ maxLoss: '6%', target: '10' } as Record<string, any>);
    assert(normalized.maxLoss === 6 && normalized.target === '10',
        'normalizePercentFields converts only percent keys');
    const formatted: Record<string, any> = formatPercentFields({ maxLoss: 6, target: 10 } as Record<string, any>);
    assert(formatted.maxLoss === '6%' && formatted.target === 10,
        'formatPercentFields writes percent keys with % and leaves others alone');
    const rupees: Record<string, any> = formatPercentFields({ type: 'SimpleContinuousStrategy', maxProfit: 20000 } as Record<string, any>);
    assert(rupees.maxProfit === 20000, 'formatPercentFields leaves SimpleContinuousStrategy.maxProfit (rupees) without a % sign');

    const okPercentErrors = validateFlatConfig(
        { settings: { maxWeeklyDrawdownPercent: '40%', maxDailyDrawdownPercent: 25 }, continuousStrategy: { type: 'ContinuousStrategy', maxProfit: '4%', maxLoss: 6 } },
        {});
    assert(okPercentErrors.length === 0, `valid "N" and "N%" percent values pass (errors: ${JSON.stringify(okPercentErrors)})`);

    const badPercentErrors = validateFlatConfig(
        { settings: { maxDailyDrawdownPercent: 'abc%' }, continuousStrategy: { type: 'ContinuousStrategy', maxLoss: '-3%' } },
        {});
    assert(badPercentErrors.length === 2, `an unparseable and a negative percent are both rejected (errors: ${JSON.stringify(badPercentErrors)})`);

    const zeroStopErrors = validateNumericRanges('continuousStrategy', { maxProfit: 0 });
    assert(zeroStopErrors.length === 1, `maxProfit of 0 is rejected - it would trip on the first tick (errors: ${JSON.stringify(zeroStopErrors)})`);

    const outOfRangeErrors = validateNumericRanges('settings', { maxDailyDrawdownPercent: '150%' });
    assert(outOfRangeErrors.length === 1, `maxDailyDrawdownPercent above 100 is rejected (errors: ${JSON.stringify(outOfRangeErrors)})`);

    // --- validateConfigFile: whole-file checks used by the loader and POST /config ---
    assert(validateConfigFile(null).length > 0 && validateConfigFile('x').length > 0,
        'an empty or non-mapping config file is rejected');
    assert(validateConfigFile({ strategies: [] }).length > 0,
        'a config with no settings block is rejected');
    assert(validateConfigFile({ settings: {}, strategies: { type: 'x' } }).length > 0,
        'strategies that is not a list is rejected');
    assert(validateConfigFile({ settings: {}, strategies: [{ type: 'A', enabled: true, brokers: ['kite'], quantity: 0 }] }).length > 0,
        'an enabled strategy with an invalid value is rejected');
    assert(validateConfigFile({ settings: {}, strategies: [{ type: 'A', enabled: false, quantity: 0, maxLoss: 0 }] }).length === 0,
        'a stale invalid value in a DISABLED strategy block does not reject the file');
    assert(validateConfigFile({ settings: {}, strategies: [{ type: 'A', enabled: true, brokers: ['kite'], maxInvestment: '1,00,000' }] }).length > 0,
        'a non-numeric maxInvestment is rejected (would otherwise NaN-disable the stops)');
    // An enabled BulkPcr block must state its own size and distances: a missing quantity once fell back to a hidden live default.
    const bulk = (over: Record<string, any>) => ({ settings: {}, strategies: [{ type: 'BulkPcrStrategy', enabled: true, brokers: ['kite'], quantity: -1, target: 2, stop: 10, index: 'NIFTY', ...over }] });
    assert(validateConfigFile(bulk({})).length === 0, 'an enabled BulkPcr block with quantity/target/stop is accepted');
    for (const missing of ['quantity', 'target', 'stop']) {
        assert(validateConfigFile(bulk({ [missing]: undefined })).some((e) => e.includes(missing)), `an enabled BulkPcr block without ${missing} is rejected`);
    }
    assert(validateConfigFile(bulk({ enabled: false, quantity: undefined, target: undefined, stop: undefined })).length === 0,
        'a disabled BulkPcr block is not required to carry them');
    assert(validateConfigFile(bulk({ index: 'BANKNIFTY' })).some((e) => e.includes('index')), 'an unknown BulkPcr index is rejected, not treated as NIFTY');
    for (const [type, extra] of [['HourlyStrategy', {}], ['ButterflyStrategy', { target: 10, completeStop: 15 }]] as [string, object][]) {
        assert(validateConfigFile({ settings: {}, strategies: [{ type, enabled: true, brokers: ['kite'], quantity: 65, ...extra }] }).length === 0, `an enabled ${type} block with its required fields is accepted`);
        assert(validateConfigFile({ settings: {}, strategies: [{ type, enabled: true, brokers: ['kite'], ...extra }] }).some((e) => e.includes('quantity')), `an enabled ${type} block without quantity is rejected (no hidden default size)`);
        assert(validateConfigFile({ settings: {}, strategies: [{ type, enabled: false }] }).length === 0, `a disabled ${type} block is not required to carry them`);
    }
    assert(validateConfigFile({ settings: { eodCloseTime: '15:10' }, strategies: [{ type: 'A', enabled: true, brokers: ['kite'] }] }).length === 0, "settings.eodCloseTime '15:10' is accepted");
    assert(validateConfigFile({ settings: { eodCloseTime: '3:10pm' }, strategies: [{ type: 'A', enabled: true, brokers: ['kite'] }] }).some((e) => e.includes('eodCloseTime')), "eodCloseTime '3:10pm' is rejected (it would silently fall back to the default)");
    assert(validateConfigFile({ settings: {}, strategies: [{ type: 'A', enabled: true, brokers: ['kite'], eodCloseTime: '15:10' }] }).some((e) => e.includes('global setting')),
        'a strategy-level eodCloseTime is rejected (it is ignored now, so it would be a silent no-op)');
    assert(validateConfigFile({ settings: { maxDailyDrawdownPercent: '0%' }, strategies: [] }).length > 0,
        'a zero drawdown limit is rejected (would block every zero-P&L day)');

    // --- brokers: every ENABLED block names them; settings.maxProfit stands in for SimpleContinuous/ScaledHedged maxProfit ---
    const blk = (over: Record<string, any>, settings: Record<string, any> = {}) => ({ settings, strategies: [{ type: 'A', enabled: true, brokers: ['kite'], ...over }] });
    assert(validateConfigFile(blk({})).length === 0, 'an enabled block with brokers: [kite] is accepted');
    assert(validateConfigFile(blk({ brokers: undefined })).some((e) => e.includes('brokers')), 'an enabled block without brokers is rejected');
    assert(validateConfigFile(blk({ brokers: [] })).some((e) => e.includes('brokers')), 'an enabled block with an empty brokers list is rejected');
    assert(validateConfigFile(blk({ brokers: 'kite' })).some((e) => e.includes('brokers')), 'brokers that is not a list is rejected');
    assert(validateConfigFile(blk({ brokers: ['nosuchbroker'] })).some((e) => e.includes('unknown broker')), 'an unknown broker in brokers is rejected');
    assert(validateConfigFile(blk({ brokers: ['kite'], broker: 'kite' })).some((e) => e.includes('REMOVED')), 'the removed broker: key is rejected');
    assert(validateConfigFile(blk({ enabled: false, brokers: undefined })).length === 0, 'a disabled block without brokers is exempt');
    for (const type of ['SimpleContinuousStrategy', 'ScaledHedgedStrategy']) {
        const sc = (over: Record<string, any>, settings: Record<string, any>) => blk({ type, maxInvestment: 100000, ...over }, settings);
        assert(validateConfigFile(sc({ brokers: ['kite', 'ant'] }, { maxProfit: 5000 })).filter((e) => e.includes('maxProfit')).length === 0,
            `${type} with no own maxProfit is accepted when settings.maxProfit is a number`);
        const none = validateConfigFile(sc({ brokers: ['kite', 'ant'] }, {})).filter((e) => e.includes('maxProfit'));
        assert(none.length === 1 && none[0].includes('settings.maxProfit is not a positive number'),
            `${type} is rejected once (not per broker) with no own maxProfit and no settings.maxProfit`);
        assert(validateConfigFile(sc({ brokers: ['kite', 'ant'], maxProfit: 4000 }, {})).filter((e) => e.includes('maxProfit')).length === 0,
            `${type} with its own maxProfit needs no global cap`);
    }
    for (const key of ['repeat', 'reverse']) {
        assert(validateConfigFile(blk({ type: 'RecommendationStrategy', [key]: true }, {})).every((e) => !e.includes(`${key} must be`)), `RecommendationStrategy.${key}: true is accepted`);
        assert(validateConfigFile(blk({ type: 'RecommendationStrategy', [key]: 'yes' }, {})).some((e) => e.includes(`RecommendationStrategy.${key} must be true or false`)), `RecommendationStrategy.${key}: 'yes' is rejected`);
    }
    {
        const ex = (over: Record<string, any>, settings: Record<string, any> = { target: 10, completeStop: 8 }) => validateConfigFile(blk({ type: 'ExpiryStrategy', right: 'CE', maxInvestment: 100000, driftPoints: 10, ...over }, settings));
        assert(ex({}).length === 0, 'an enabled ExpiryStrategy block with right, maxInvestment, driftPoints and target/completeStop (settings) is accepted');
        assert(ex({ right: undefined }).some((e) => e.includes('right must be CE or PE')), 'ExpiryStrategy without right is rejected');
        assert(ex({ right: 'XX' }).some((e) => e.includes('right must be CE or PE')), 'ExpiryStrategy with right XX is rejected');
        assert(ex({ driftPoints: undefined }).some((e) => e.includes('driftPoints')), 'ExpiryStrategy without driftPoints is rejected');
        assert(ex({ driftPoints: 0 }).some((e) => e.includes('driftPoints')), 'ExpiryStrategy with driftPoints 0 is rejected');
        assert(ex({ maxInvestment: undefined }).some((e) => e.includes('maxInvestment')), 'ExpiryStrategy without maxInvestment is rejected');
        assert(ex({ quantity: 65 }).some((e) => e.includes('quantity is not used')), 'ExpiryStrategy with a quantity key is rejected');
        assert(ex({ index: 'SENSEX' }).length === 0, 'ExpiryStrategy with index SENSEX is accepted');
        assert(ex({ index: 'BANKNIFTY' }).some((e) => e.includes('index must be NIFTY or SENSEX')), 'ExpiryStrategy with an index other than NIFTY/SENSEX is rejected');
        assert(ex({}, {}).some((e) => e.includes('target is not set')) && ex({}, {}).some((e) => e.includes('completeStop is not set')), 'ExpiryStrategy with no target / completeStop anywhere is rejected');
        assert(ex({ completeStop: 'none' }).some((e) => e.includes("completeStop must not be 'none'")), "ExpiryStrategy with completeStop 'none' is rejected");
        assert(ex({ target: 'none' }).some((e) => e.includes("target must not be 'none'")), "ExpiryStrategy with target 'none' is rejected");
        assert(ex({ enabled: false, right: undefined, brokers: undefined }).length === 0, 'a disabled ExpiryStrategy block is exempt');
    }
    assert(validateConfigFile({ settings: { maxProfit: 5000 }, strategies: [] }).length === 0, 'settings.maxProfit as one number of rupees is accepted');
    assert(validateConfigFile({ settings: { maxProfit: 5000, combinedMaxProfit: 20000 }, strategies: [] }).length === 0, 'both profit limits are accepted');
    for (const key of ['overAllMaxProfit', 'combinedMaxprofit', 'max_profit', 'profitMaxCombined']) {
        assert(validateConfigFile({ settings: { [key]: 20000 }, strategies: [] }).some((e) => e.includes(`settings.${key} is not a known key`)), `settings.${key} is rejected: it would switch a limit off silently`);
    }
    for (const bad of [{ kite: 5000 }, [5000], '5000', '5000%', 0, -5]) {
        assert(validateConfigFile({ settings: { maxProfit: bad }, strategies: [] }).some((e) => e.includes('settings.maxProfit must be a positive number of rupees')), `settings.maxProfit = ${JSON.stringify(bad)} is rejected`);
    }

    // --- drawdownLimit: shared default, percent parsing, safe with absent settings ---
    assert(drawdownLimit(undefined, 'maxDailyDrawdownPercent') === 25 && drawdownLimit({}, 'maxWeeklyDrawdownPercent') === 50,
        'drawdownLimit falls back to the shared defaults (25 / 50) when absent');
    assert(drawdownLimit({ maxDailyDrawdownPercent: '10%' }, 'maxDailyDrawdownPercent') === 10,
        'drawdownLimit reads "N%" values');
    assert(drawdownLimit({ maxDailyDrawdownPercent: 0 }, 'maxDailyDrawdownPercent') === 25,
        'a 0% drawdownLimit falls back to the default (0 would count every flat day as a breach)');

    // --- drawdownDecision: the rule behind buy-blocking and liquidation ---
    assert(drawdownDecision(null, 100000, 25) === 'unknown', 'an unreadable ledger is "unknown", never a breach');
    assert(drawdownDecision(0, 100000, 25) === 'ok', 'zero P&L is ok (a 0% limit must not block a flat day)');
    assert(drawdownDecision(-25000, 100000, 25) === 'breached', 'a loss exactly at the limit is breached');
    assert(drawdownDecision(-24999.99, 100000, 25) === 'ok', 'a loss just inside the limit is ok');

    // --- ConfigService.loadConfig: a live reload keeps the previous config when the file is bad ---
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-test-'));
    const cfgPath = path.join(cfgDir, 'config.yml');
    fs.writeFileSync(cfgPath, 'settings:\n  maxDailyDrawdownPercent: 40%\nstrategies: []\n');
    process.env.CONFIG_PATH = cfgPath; // read by ConfigService at import time
    const { default: configService } = await import('../prism/ConfigService');
    assert((configService.getConfig().settings as any).maxDailyDrawdownPercent === 40, 'loadConfig normalises "40%" to 40');

    fs.writeFileSync(cfgPath, 'a: [1');
    configService.reloadNow();
    assert((configService.getConfig().settings as any).maxDailyDrawdownPercent === 40, 'a malformed file on reload keeps the previous config');

    fs.writeFileSync(cfgPath, 'settings:\n  maxDailyDrawdownPercent: 0%\n');
    configService.reloadNow();
    assert((configService.getConfig().settings as any).maxDailyDrawdownPercent === 40, 'an invalid file on reload keeps the previous config');

    // --- settings.entryStartTime: global only, 'HH:mm' ---
    const startErrs = (settings: any, block: any = {}) => validateConfigFile({ settings, strategies: [{ type: 'HighLowStrategy', enabled: true, userId: 'H', brokers: ['kite'], quantity: 130, target: 10, completeStop: 8, ...block }] });
    assert(startErrs({ entryStartTime: '10:00' }).length === 0, "settings.entryStartTime '10:00' is valid");
    assert(startErrs({ entryStartTime: '9:5' }).some((e) => /entryStartTime must be 'HH:mm'/.test(e)), 'a malformed settings.entryStartTime is refused');
    assert(startErrs({}, { entryStartTime: '10:00' }).some((e) => /entryStartTime is a global setting/.test(e)), 'entryStartTime on a strategy block is refused');

    // --- initialQuantity 0: SimpleContinuous sizes its root from maxInvestment; no other strategy, and no negative size ---
    const simple = (type: string, initialQuantity: number) => validateConfigFile({ settings: {}, strategies: [{ type, enabled: true, brokers: ['ant'], initialQuantity, maxInvestment: 50000, target: 10, stop: 10, maxProfit: 10000 }] });
    assert(simple('SimpleContinuousStrategy', 0).length === 0, 'SimpleContinuous initialQuantity 0 (size by maxInvestment) is accepted');
    assert(simple('SimpleContinuousStrategy', -65).some((e) => e.includes('initialQuantity')), 'a negative SimpleContinuous initialQuantity is refused');
    assert(simple('DoubledOnceSimpleContinuousStrategy', 0).some((e) => e.includes('initialQuantity')), 'other strategies still need initialQuantity > 0');

    fs.rmSync(cfgDir, { recursive: true, force: true });

    if (process.exitCode === 1) {
        console.log('SOME TESTS FAILED');
    } else {
        console.log('ALL TESTS PASSED');
    }
}

// ConfigService's fs.watch keeps the event loop alive, so exit explicitly.
main().then(() => process.exit(process.exitCode ?? 0));
