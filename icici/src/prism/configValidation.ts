// Server-side validation for POST /config, run before ConfigService writes
// the posted flat config to disk. See docs/archive/plans/bugs/bug-12-config-no-server-validation.md
// for the full investigation behind the field lists and the grandfathering
// behavior in validateFlatConfig.

import { validHHMM } from '../tradingHours';
import { FRONTEND_STRATEGY_TYPE } from '../util/frontendUsers';
import { PERCENT_KEYS, toPercentNumber } from './percentConfig';
import { isBrokerName } from '../util/brokerName';
import { exitValueError, timeoutValueError } from '../strategy/exitRules';
import { parseRuleIndicator } from '../strategy/ruleIndicators';
import { INDEX_LOT_SIZE } from '../constants';

function isNum(v: any): v is number {
    return typeof v === 'number' && Number.isFinite(v);
}

// Fields that must never be negative wherever they appear (in `settings` or
// in any single strategy's flat block). See the plan's field table for the
// evidence behind each one.
const NON_NEGATIVE_FIELDS: string[] = [
    'lossLimit', 'lotLimit', 'maxInvestment',
    'target', 'stop', 'completeStop', 'targetPrice', 'completeStopPrice', 'entryPrice', 'manualTarget', 'manualCompleteStop', 'coverOrderCompleteStop',
    'minPrice', 'maxPrice', 'trailingDistance',
    'cooldownSeconds', 'lossCooldownSeconds', 'profitCooldownSeconds',
    'hedgeTargetStep', 'hedgeReduceMinSurplus', 'hedgeReduceSurplusRatio', 'maxHedgeQuantity', 'hedgeRangeMinutes', 'hedgeTrailDistance', 'hedgeTargetFraction', 'postAverageTargetDistance', 'minPremium', 'refillCancelDistance',
    'pointsThreshold', 'accelerationThreshold', 'numberOfDatapointsReceived',
    'maxHoldTimeMinutes', 'gapReversalThreshold',
    'averageThreshold', 'threshold', 'loopCount', 'activateIntermittentCount',
    'maxIterationCount', 'minMovementPoints', 'minMovePoints', 'maxLegsPerSide', 'stackRecoveryPoints', 'skipNearestExpiryOnExpiryDay', 'onePositionPerSide', 'upDownSampleMinutes',
];

// Order/lot-size fields - zero or negative is meaningless as an order quantity.
// spawnQuantityMode is included here too: it's now a flat hedge-spawn quantity
// multiplier (see ContinuousStrategy.ts's trySpawnLevel), and while the runtime
// code itself falls back to 1 for a <=0/non-numeric value (defense-in-depth),
// this admin-facing save-time validator should reject such a value outright
// rather than silently accepting one that would just be overridden anyway.
const POSITIVE_QUANTITY_FIELDS: string[] = [
    'quantity', 'orderQuantity', 'initialQuantity', 'incrementQuantity', 'spawnQuantityMode',
];

// Documented "size from maxInvestment headroom instead of a fixed quantity"
// sentinel (see bookkeeping.resolveMaxInvestmentQuantity's own comment and
// HourlyStrategy.tryEnter) - deliberately the SAME value (-1) for every
// strategy type listed here, not a different magic number per type, so
// arming one doesn't require remembering which type uses which value. A
// strategy TYPE's own `quantity` field is allowed to be exactly this value
// instead of the normal ">0" rule below. Keyed by strategy type (the
// `label` this validator is called with for a strategy block), not a
// blanket "any negative quantity is fine" exception, so a genuine typo/
// garbage value (e.g. -3, or -1 on a type that never implemented this
// convention) still gets rejected.
const QUANTITY_SENTINEL_VALUE = -1;
const QUANTITY_SENTINEL_TYPES = ['BulkPcrStrategy', 'BulkPcrAutoStartStrategy', 'HourlyStrategy'];

// Percent-of-profit / drawdown fields, constrained to a sane 0-100 range.
const PERCENT_FIELDS: string[] = [
    'maxDailyDrawdownPercent', 'maxWeeklyDrawdownPercent', 'mirrorPercentage',
];

// Stop levels that must be strictly positive. 0 for maxProfit/maxLoss would
// trip on the first tick; 0 for a drawdown limit would block every zero-P&L
// day. "Disabled" is expressed by removing the key instead.
const PERCENT_POSITIVE_FIELDS: string[] = [
    'maxProfit', 'maxLoss', 'maxLossPerDay', 'maxLossPerTrade', 'maxLossPerOrder', 'maxDailyDrawdownPercent', 'maxWeeklyDrawdownPercent',
];

// Must be non-negative (0 is allowed).
const PERCENT_NON_NEGATIVE_FIELDS: string[] = ['marketProtectionPercent'];

const HEDGE_TYPES = ['SimpleContinuousStrategy', 'SizedByNeedSimpleContinuousStrategy', 'SteppedSimpleContinuousStrategy', 'DoubledOnceSimpleContinuousStrategy', 'DoubledAlwaysSimpleContinuousStrategy', 'AddOnStopSimpleContinuousStrategy', 'CombinedProfitSimpleContinuousStrategy', 'ScaledHedgedStrategy', 'ProposedScaledStrategy'];
// ContinuousStrategy family and BulkPcr: their old slDistance was the hedge / averaging trigger (now `stop`), not a full stop.
const STOP_DISTANCE_TYPES = ['ContinuousStrategy', 'SupportResistanceStrategy', 'BulkPcrStrategy', 'BulkPcrAutoStartStrategy'];
// Types whose target / stop / completeStop are plain option points: a "N%" would read as NaN and silently drop the exit.
const POINTS_ONLY_TYPES = [...HEDGE_TYPES, 'AveragingStrategy', 'MartingaleStrategy', ...STOP_DISTANCE_TYPES, 'SentimentStrategy', 'GapStrategy', 'HourlyStrategy', 'GoodMorningStrategy', 'TargetReachStrategy', 'ButterflyStrategy'];

// Keys renamed to the target / stop / completeStop vocabulary: a file that still carries one is refused (it would be ignored, silently).
function renamedKeyErrors(label: string, obj: Record<string, any>): string[] {
    const settings = label === 'settings';
    const stopDistance = STOP_DISTANCE_TYPES.includes(label);
    const points = settings ? 'manualCompleteStop' : 'completeStop';
    const renames: Record<string, string> = {
        priceDiff: 'target and stop (the same value in both keeps today\'s behaviour)',
        slDistance: stopDistance ? 'stop' : 'completeStop',
        squareOffDistance: 'completeStop',
        targetDistance: 'target',
        targetPoints: settings ? 'manualTarget' : 'target',
        targetPriceDiff: settings ? 'manualTarget' : 'target',
        stopLossPoints: points,
        stopLossPriceDiff: points,
        stopLossPrice: 'completeStop',
        stopLossPercent: 'completeStop (a "N%" string)',
        stopLoss: label === 'RecommendationStrategy' ? 'completeStopPrice' : 'completeStop',
        coverOrderStopLossPoints: 'coverOrderCompleteStop',
    };
    if (label === 'TargetReachStrategy') renames.targetPrice = 'entryPrice';
    else if (['SentimentStrategy', 'GapStrategy', 'HourlyStrategy'].includes(label)) renames.targetPrice = 'target';
    return Object.entries(renames)
        .filter(([old]) => obj[old] !== undefined)
        .map(([old, now]) => `${label}.${old} was renamed to ${now} - rename the key`);
}

// maxInvestment may be quoted in YAML ("100000"): a plain numeric string is
// accepted and converted to a number. Anything else (e.g. "1,00,000") is left
// as-is so validation rejects it.
const START_TIME_BLOCKS = ['SimpleContinuousStrategy', 'SteppedSimpleContinuousStrategy', 'DoubledOnceSimpleContinuousStrategy', 'DoubledAlwaysSimpleContinuousStrategy', 'SizedByNeedSimpleContinuousStrategy', 'AddOnStopSimpleContinuousStrategy', 'CombinedProfitSimpleContinuousStrategy', 'ScaledHedgedStrategy'];

export function coerceMaxInvestment(v: unknown): unknown {
    if (typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v)) return Number(v);
    return v;
}

/**
 * Single-field range checks for one flat config object (either the
 * top-level `settings` object, or one strategy's flat block, e.g.
 * `flat.goodMorningStrategy`). Pure function - no I/O, no reference to
 * currently-persisted config. Returns an array of error strings; empty
 * array means valid.
 */
export function validateNumericRanges(label: string, obj: Record<string, any>): string[] {
    const errors: string[] = [];
    if (!obj || typeof obj !== 'object') return errors;

    // GoodMorning keeps its trade values per index: each sub-block gets the same checks as a flat block.
    if (label === 'GoodMorningStrategy') {
        for (const index of ['nifty', 'sensex']) {
            if (!obj[index]) continue;
            errors.push(...validateNumericRanges(label, obj[index]));
        }
    }

    // settings.maxProfit: the global cap in rupees, ONE positive number for every broker (each strategy on each broker is judged separately).
    if (label === 'settings' && obj.maxProfit !== undefined && obj.maxProfit !== null) {
        const m = obj.maxProfit;
        if (!(typeof m === 'number' && Number.isFinite(m) && m > 0)) {
            errors.push(`settings.maxProfit must be a positive number of rupees, e.g. 5000 (got ${JSON.stringify(m)}); a map, list, string, percent, 0 or negative value is not allowed, remove the key for no global cap`);
        }
    }

    // settings.combinedMaxProfit: combined cap in rupees over every strategy; reaching it runs lock-profits. One positive number; remove the key for none.
    if (label === 'settings' && obj.combinedMaxProfit !== undefined && obj.combinedMaxProfit !== null) {
        const m = obj.combinedMaxProfit;
        if (!(typeof m === 'number' && Number.isFinite(m) && m > 0)) errors.push(`settings.combinedMaxProfit must be a positive number of rupees, e.g. 20000 (got ${JSON.stringify(m)}); remove the key for no combined cap`);
    }
    // settings.combinedMaxLoss: the same for the combined loss limit (a positive number of rupees; the trip is at minus this).
    if (label === 'settings' && obj.combinedMaxLoss !== undefined && obj.combinedMaxLoss !== null) {
        const m = obj.combinedMaxLoss;
        if (!(typeof m === 'number' && Number.isFinite(m) && m > 0)) errors.push(`settings.combinedMaxLoss must be a positive number of rupees, e.g. 50000 (got ${JSON.stringify(m)}); remove the key for no combined loss limit`);
    }

    // An old or misspelled profit-limit key (overAllMaxProfit, combinedMaxprofit, maxProfitCombined ...) would switch the limit off without a word.
    if (label === 'settings') {
        for (const key of Object.keys(obj)) {
            if (/max_?profit|profit_?max/i.test(key) && key !== 'maxProfit' && key !== 'combinedMaxProfit') errors.push(`settings.${key} is not a known key - the profit limits are settings.maxProfit (per strategy and broker) and settings.combinedMaxProfit`);
        }
    }

    // settings.resetTripEnabled: global only, type-checked only. It is no longer read: a max-profit latch is never released automatically (reset on demand).
    if (obj.resetTripEnabled !== undefined && obj.resetTripEnabled !== null) {
        if (label !== 'settings') errors.push(`${label}.resetTripEnabled is a global setting - move it to settings.resetTripEnabled`);
        else if (typeof obj.resetTripEnabled !== 'boolean') errors.push(`settings.resetTripEnabled must be true or false (got ${JSON.stringify(obj.resetTripEnabled)})`);
    }

    // settings.tradingWindow / settings.maxTradesPerHour: when and how often a non-admin frontend user may start a trade (src/tradingHours.ts).
    if (label === 'settings' && obj.tradingWindow !== undefined && obj.tradingWindow !== null) {
        const w = obj.tradingWindow;
        if (typeof w !== 'object' || Array.isArray(w) || !validHHMM(w.start) || !validHHMM(w.end)) errors.push("settings.tradingWindow must be { start: 'HH:MM', end: 'HH:MM' } (IST, 24-hour)");
        else if (w.start >= w.end) errors.push('settings.tradingWindow.start must be earlier than end');
    }
    if (label === 'settings' && obj.maxTradesPerHour !== undefined && obj.maxTradesPerHour !== null && !(Number.isInteger(obj.maxTradesPerHour) && obj.maxTradesPerHour > 0)) errors.push('settings.maxTradesPerHour must be a positive whole number');

    // settings.beginnerBuy: the rupees one Beginner buy may use and the fewest shares it may buy (src/beginnerBuy.ts).
    if (label === 'settings' && obj.beginnerBuy !== undefined && obj.beginnerBuy !== null) {
        const b = obj.beginnerBuy;
        const positive = (v: unknown) => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v > 0);
        if (typeof b !== 'object' || Array.isArray(b) || !positive(b.investmentAmount) || !positive(b.minQuantity)) errors.push('settings.beginnerBuy must be { investmentAmount: rupees, minQuantity: shares }, both positive numbers');
    }

    // settings.levelRules: per proficiency level (beginner / advanced) the daily, weekly and per-trade loss limits (percent), the starting capital (rupees) and the profit share (percent).
    if (label === 'settings' && obj.levelRules !== undefined && obj.levelRules !== null) {
        const lr = obj.levelRules;
        if (typeof lr !== 'object' || Array.isArray(lr)) errors.push('settings.levelRules must be a map of beginner / advanced');
        else for (const [lv, rules] of Object.entries<any>(lr)) {
            if (lv !== 'beginner' && lv !== 'advanced') { errors.push(`settings.levelRules.${lv} is not a known level (beginner, advanced)`); continue; }
            if (!rules || typeof rules !== 'object' || Array.isArray(rules)) { errors.push(`settings.levelRules.${lv} must be a map`); continue; }
            for (const k of ['maxDailyDrawdownPercent', 'maxWeeklyDrawdownPercent', 'maxLossPerTradePercent', 'maxDailyProfitPercent']) {
                if (rules[k] === undefined) continue;
                const n = toPercentNumber(rules[k]);
                if (n === null || !(n > 0)) errors.push(`settings.levelRules.${lv}.${k} must be a positive percent, e.g. 25%`);
            }
            if (rules.maxTradesPerDay !== undefined && !(Number.isInteger(rules.maxTradesPerDay) && rules.maxTradesPerDay > 0)) errors.push(`settings.levelRules.${lv}.maxTradesPerDay must be a positive whole number`);
            if (rules.capital !== undefined && !(typeof rules.capital === 'number' && Number.isFinite(rules.capital) && rules.capital > 0)) errors.push(`settings.levelRules.${lv}.capital must be a positive number of rupees`);
            if (rules.profitSplitPercent !== undefined && !(typeof rules.profitSplitPercent === 'number' && Number.isFinite(rules.profitSplitPercent) && rules.profitSplitPercent > 0 && rules.profitSplitPercent <= 100)) errors.push(`settings.levelRules.${lv}.profitSplitPercent must be a number above 0 and at most 100`);
        }
    }
    // Global exits (settings) and per-strategy overrides share the same value format; an absent key is not an error here.
    errors.push(...renamedKeyErrors(label, obj));
    if (POINTS_ONLY_TYPES.includes(label) || label === 'NiftyChangeStrategy') {
        // NiftyChange alone may give completeStop as "N%" (entryStop.ts); ContinuousStrategy / SupportResistance have no way to switch it off.
        for (const key of ['target', 'stop', ...(label === 'NiftyChangeStrategy' ? [] : ['completeStop'])]) {
            const v = obj[key];
            const noneOk = key === 'completeStop' && !STOP_DISTANCE_TYPES.includes(label);
            if (typeof v === 'string' && (v.includes('%') || (v.trim().toLowerCase() === 'none' && !noneOk))) errors.push(`${label}.${key} must be a number of option points (got ${JSON.stringify(v)})`);
        }
    }
    for (const which of ['target', 'completeStop'] as const) {
        const err = exitValueError(label, which, obj[which]);
        if (err) errors.push(err);
    }
    // RuleBased only: the timeout is a global setting too (settings.maxHoldTimeMinutes, 'none' = no timeout). Other strategies keep their own.
    if (label === 'RuleBasedStrategy' || label === 'settings') {
        const terr = timeoutValueError(label, obj.maxHoldTimeMinutes);
        if (terr) errors.push(terr);
    }
    // RuleBased: every listed indicator must be one the live stats builder computes, else the rule could never agree.
    if (label === 'RuleBasedStrategy' && obj.indicators !== undefined) {
        const names = (Array.isArray(obj.indicators) ? obj.indicators : [obj.indicators])
            .flatMap((item: unknown) => String(item).split(',')).map((n: string) => n.trim()).filter((n: string) => n.length > 0);
        if (names.length === 0) errors.push(`${label}.indicators must list at least one indicator`);
        for (const name of names) {
            try { parseRuleIndicator(name); } catch (e: any) { errors.push(`${label}.indicators: ${e?.message ?? e}`); }
        }
    }

    for (const field of NON_NEGATIVE_FIELDS) {
        if (isNum(obj[field]) && obj[field] < 0) {
            errors.push(`${label}.${field} must be >= 0 (got ${obj[field]})`);
        }
    }

    for (const field of POSITIVE_QUANTITY_FIELDS) {
        if (isNum(obj[field]) && obj[field] <= 0) {
            if (field === 'quantity' && obj[field] === QUANTITY_SENTINEL_VALUE && QUANTITY_SENTINEL_TYPES.includes(label)) continue;
            // SimpleContinuous sizes its root from maxInvestment when initialQuantity is 0 (ContinuousHedgeBase.openRoot).
            if (field === 'initialQuantity' && obj[field] === 0 && label === 'SimpleContinuousStrategy') continue;
            errors.push(`${label}.${field} must be > 0 (got ${obj[field]})`);
        }
    }

    // Percent fields accept a number or "N%" (see percentConfig.ts). A value
    // that is present but unparseable is an error rather than silently skipped.
    for (const field of PERCENT_KEYS) {
        if (obj[field] == null) continue;
        if (field === 'maxProfit' && label === 'settings') continue; // a single rupee number, validated above
        const n = toPercentNumber(obj[field]);
        if (n === null) {
            errors.push(`${label}.${field} must be a number, optionally with a % sign (got ${JSON.stringify(obj[field])})`);
        }
    }
    for (const field of PERCENT_FIELDS) {
        const n = toPercentNumber(obj[field]);
        if (n !== null && (n < 0 || n > 100)) {
            errors.push(`${label}.${field} must be between 0 and 100 (got ${obj[field]})`);
        }
    }
    for (const field of PERCENT_POSITIVE_FIELDS) {
        const n = toPercentNumber(obj[field]);
        // BulkPcr alone treats 0 as "no limit" for its two stop caps (PnlStop); a negative cap is still invalid.
        const zeroMeansOff = label === 'BulkPcrStrategy' && (field === 'maxLossPerOrder' || field === 'maxProfit');
        if (n !== null && (zeroMeansOff ? n < 0 : n <= 0)) {
            errors.push(zeroMeansOff
                ? `${label}.${field} must be >= 0 (0 = no limit; got ${obj[field]})`
                : `${label}.${field} must be > 0 (got ${obj[field]}); remove the key to disable it`);
        }
    }
    for (const field of PERCENT_NON_NEGATIVE_FIELDS) {
        const n = toPercentNumber(obj[field]);
        if (n !== null && n < 0) {
            errors.push(`${label}.${field} must be >= 0 (got ${obj[field]})`);
        }
    }

    // maxInvestment is the base every % stop is computed against. A non-numeric
    // value (e.g. "1,00,000") would make the thresholds NaN and silently
    // disable them, so it must be a positive number when present.
    // The old names were renamed to maxInvestment (2026-11-04): refuse a file that still carries them rather than ignore the cap.
    if (obj.maxExposure !== undefined) errors.push(`${label}.maxExposure was renamed to maxInvestment - rename the key (same meaning: per broker)`);
    if (obj.maxExposureByBroker !== undefined) errors.push(`${label}.maxExposureByBroker was renamed to maxInvestmentByBroker - rename the key`);
    const maxInv = coerceMaxInvestment(obj.maxInvestment);
    if (obj.maxInvestment != null && !(isNum(maxInv) && maxInv > 0)) {
        errors.push(`${label}.maxInvestment must be a number > 0 (got ${JSON.stringify(obj.maxInvestment)})`);
    }
    // Per-broker amount override (any strategy): a map of known broker -> number > 0.
    if (obj.maxInvestmentByBroker != null) {
        const m = obj.maxInvestmentByBroker;
        if (typeof m !== 'object' || Array.isArray(m)) {
            errors.push(`${label}.maxInvestmentByBroker must be a mapping of broker -> amount`);
        } else {
            for (const [name, cap] of Object.entries(m)) {
                if (!isBrokerName(name)) errors.push(`${label}.maxInvestmentByBroker has an unknown broker '${name}'`);
                const n = coerceMaxInvestment(cap);
                if (!(isNum(n) && n > 0)) errors.push(`${label}.maxInvestmentByBroker.${name} must be a number > 0 (got ${JSON.stringify(cap)})`);
            }
        }
    }
    // A BulkPcr loss stop is a percent of maxInvestment: with no usable base it could never trip, so refuse the file.
    // Scoped to BulkPcr only - other strategies fall back to a default base and must keep loading as they do today.
    // maxLossPerTrade was replaced by maxLossPerOrder and is ignored at runtime: a file that still carries only the old
    // key would run with no loss stop at all, so refuse it. Likewise a hedge trail needs the per-order cap as its backstop
    // (the trail limit never sells below the entry).
    if (label === 'BulkPcrStrategy') {
        const orderCapOn = obj.maxLossPerOrder != null && toPercentNumber(obj.maxLossPerOrder) !== 0;
        if (obj.maxLossPerTrade != null && toPercentNumber(obj.maxLossPerTrade) !== 0 && !orderCapOn) {
            errors.push(`${label}.maxLossPerTrade was replaced by maxLossPerOrder - rename it (the old key is ignored)`);
        }
        if (isNum(obj.hedgeTrailDistance) && obj.hedgeTrailDistance > 0 && !orderCapOn) {
            errors.push(`${label}.hedgeTrailDistance needs maxLossPerOrder (> 0) as its loss backstop`);
        }
    }
    if (label === 'BulkPcrStrategy' && obj.maxLossPerOrder != null && !(isNum(maxInv) && maxInv > 0)) {
        errors.push(`${label}.maxLossPerOrder needs a usable maxInvestment (> 0) - the percent is taken of it`);
    }

    // eodCloseTime is one global setting (settings.eodCloseTime), read as 'HH:mm'; isPastTime falls back to the strategy's default on
    // anything else, which would silently move the end-of-day close to a time the operator did not write. A strategy block that still
    // carries the key would be ignored, so it is rejected rather than left as a silent no-op.
    if (obj.eodCloseTime != null) {
        if (label !== 'settings') {
            errors.push(`${label}.eodCloseTime is now a global setting - move it to settings.eodCloseTime and remove it from the strategy block (the strategy-level key is ignored)`);
        } else if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(obj.eodCloseTime))) {
            errors.push(`${label}.eodCloseTime must be 'HH:mm' (24-hour), got ${JSON.stringify(obj.eodCloseTime)}`);
        }
    }

    // startTime: per-block 'HH:mm' (24-hour), the earliest new root of the SimpleContinuous family and ScaledHedgedStrategy; overrides settings.entryStartTime.
    if (obj.startTime != null && START_TIME_BLOCKS.includes(label) && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(obj.startTime))) {
        errors.push(`${label}.startTime must be 'HH:mm' (24-hour), got ${JSON.stringify(obj.startTime)}`);
    }

    // entryStartTime: global only ('HH:mm', 24-hour): earliest new entry for ScaledHedgedStrategy, DoubledOnceSimpleContinuousStrategy (new root) and HighLowStrategy.
    if (obj.entryStartTime != null) {
        if (label !== 'settings') {
            errors.push(`${label}.entryStartTime is a global setting - move it to settings.entryStartTime`);
        } else if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(obj.entryStartTime))) {
            errors.push(`${label}.entryStartTime must be 'HH:mm' (24-hour), got ${JSON.stringify(obj.entryStartTime)}`);
        }
    }

    // eodReconcileTime: global only ('HH:mm', 24-hour); the end-of-day sync books what the brokers did during the day, so it must not be set before
    // the 15:30 close.
    if (obj.eodReconcileTime != null) {
        if (label !== 'settings') {
            errors.push(`${label}.eodReconcileTime is a global setting - move it to settings.eodReconcileTime`);
        } else if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(obj.eodReconcileTime))) {
            errors.push(`${label}.eodReconcileTime must be 'HH:mm' (24-hour), got ${JSON.stringify(obj.eodReconcileTime)}`);
        } else if (String(obj.eodReconcileTime) < '15:30') {
            errors.push(`${label}.eodReconcileTime must be at or after the 15:30 market close, got ${JSON.stringify(obj.eodReconcileTime)}`);
        }
    }

    // eodEmailTestRecipient: one plain address; a list or a malformed value would send the test emails nowhere.
    if (obj.eodEmailTestRecipient != null) {
        if (label !== 'settings') errors.push(`${label}.eodEmailTestRecipient is a global setting - move it to settings`);
        else if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(String(obj.eodEmailTestRecipient))) errors.push(`${label}.eodEmailTestRecipient must be one email address, got ${JSON.stringify(obj.eodEmailTestRecipient)}`);
    }

    if (isNum(obj.minPrice) && isNum(obj.maxPrice) && obj.minPrice > obj.maxPrice) {
        errors.push(`${label}.minPrice (${obj.minPrice}) must be <= ${label}.maxPrice (${obj.maxPrice})`);
    }

    return errors;
}

/**
 * Validates a whole parsed config file (or the same shape about to be written
 * by POST /config). Used by ConfigService.loadConfig - an invalid file is
 * rejected, never traded on - and by POST /config before it writes, so a save
 * that the reload would reject is refused up front. Percent values may be
 * "N" or "N%". Disabled strategy blocks are not checked: a stale value in a
 * block that is not running must not stop the process from starting.
 * Returns an array of errors; empty means valid.
 */
export function validateConfigFile(parsed: any): string[] {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return ['config is empty or is not a mapping'];
    }
    if (!parsed.settings || typeof parsed.settings !== 'object') {
        return ['settings block is required'];
    }
    if (parsed.strategies !== undefined && parsed.strategies !== null && !Array.isArray(parsed.strategies)) {
        return ['strategies must be a list'];
    }

    const errors = validateNumericRanges('settings', parsed.settings);
    for (const [old, now] of [['targetPoints', 'target'], ['stopLossPoints', 'completeStop']]) {
        if (parsed.forecast?.orders?.[old] !== undefined) errors.push(`forecast.orders.${old} was renamed to ${now} - rename the key`);
    }
    if ((parsed.strategies || []).filter((s: any) => s?.type === FRONTEND_STRATEGY_TYPE).length > 1) errors.push('FrontendStrategy: only one block is allowed (list every user in its users)');
    for (const s of parsed.strategies || []) {
        if (!s || typeof s !== 'object' || typeof s.type !== 'string') {
            errors.push('every strategies entry needs a string type');
            continue;
        }
        // Only `users` is read from this block (util/frontendUsers.ts), whatever else it carries, enabled included.
        if (s.type === FRONTEND_STRATEGY_TYPE) {
            if (!Array.isArray(s.users) || s.users.length === 0 || s.users.some((u: any) => typeof u !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(u.trim()))) errors.push(`FrontendStrategy.users must be a non-empty list of user emails (got ${JSON.stringify(s.users)})`);
            continue;
        }
        if (s.enabled === false) continue;
        errors.push(...validateNumericRanges(s.type, s));
        // Every strategy names its brokers explicitly; the single-broker key is removed.
        if (s.broker !== undefined) errors.push(`${s.type}${s.userId ? ':' + s.userId : ''}: the broker key is REMOVED - use brokers: [...]`);
        if (!Array.isArray(s.brokers) || s.brokers.length === 0) errors.push(`${s.type}${s.userId ? ':' + s.userId : ''}.brokers is required (a non-empty list, e.g. [kite])`);
        else for (const b of s.brokers) if (!isBrokerName(b)) errors.push(`${s.type}${s.userId ? ':' + s.userId : ''}.brokers has an unknown broker ${JSON.stringify(b)}`);
        if (s.type === 'BulkPcrStrategy') {
            // Required, not defaulted at the read site: a missing quantity once fell back to a hidden size that bought about 215 lots.
            for (const field of ['quantity', 'target', 'stop']) {
                if (!isNum(s[field])) errors.push(`${s.type}.${field} is required for an enabled strategy (got ${JSON.stringify(s[field])})`);
            }
            if (s.index !== 'NIFTY' && s.index !== 'SENSEX') errors.push(`${s.type}.index must be NIFTY or SENSEX (got ${JSON.stringify(s.index)})`);
        }
        // Same reasoning for the other strategies that size a live order from their own config: a missing quantity used to fall back to a
        // hidden 65 (a NIFTY lot) - wrong for a SENSEX Butterfly (lot 20) and for any size the operator never chose.
        const requiredByType: Record<string, string[]> = { HourlyStrategy: ['quantity'], ButterflyStrategy: ['quantity', 'target', 'completeStop'], SimpleContinuousStrategy: ['initialQuantity', 'maxInvestment', 'target', 'stop'], SizedByNeedSimpleContinuousStrategy: ['initialQuantity', 'maxInvestment', 'target', 'stop'], SteppedSimpleContinuousStrategy: ['initialQuantity', 'maxInvestment', 'target', 'stop'], DoubledOnceSimpleContinuousStrategy: ['initialQuantity', 'maxInvestment', 'target', 'stop'], DoubledAlwaysSimpleContinuousStrategy: ['initialQuantity', 'maxInvestment', 'target', 'stop'], AddOnStopSimpleContinuousStrategy: ['initialQuantity', 'maxInvestment', 'target', 'stop'], CombinedProfitSimpleContinuousStrategy: ['initialQuantity', 'maxInvestment', 'stop', 'cycleProfit'], AveragingStrategy: ['initialQuantity', 'maxInvestment', 'target', 'maxLoss'], ScaledHedgedStrategy: ['initialQuantity', 'maxInvestment', 'target', 'stop'] };
        // Strategies that take their target and stop from the global exits: each must be set in the block or in settings (a value or 'none').
        // An absent key is refused rather than read as "no stop" (strategies/exitRules.ts).
        if (s.type === 'RuleBasedStrategy' || s.type === 'MomentumAtFixedTimeStrategy' || s.type === 'OptimizedTradeStrategy' || s.type === 'NextWeekStrategy' || s.type === 'BreakoutStrategy' || s.type === 'EmaCrossoverStrategy' || s.type === 'HighLowStrategy' || (s.type === 'ExpiryStrategy' || s.type === 'ExpiryRocStrategy')) {
            for (const key of ['target', 'completeStop', ...(s.type === 'RuleBasedStrategy' ? ['maxHoldTimeMinutes'] : [])]) {
                const set = (o: any) => o?.[key] !== undefined && o?.[key] !== null;
                if (!set(s) && !set(parsed.settings)) errors.push(`${s.type}.${key} is not set in the block or in settings (give a value, or 'none')`);
            }
        }
        if (s.type === 'RangeBreakoutStrategy' || s.type === 'AverageSkewStrategy') {
            if (s.type === 'RangeBreakoutStrategy') {
                if (!isNum(s.maxInvestment)) errors.push(`${s.type}.maxInvestment is required for an enabled strategy`);
            } else {
                // Fixed quantity per broker, never a rupee budget.
                if (s.maxInvestment !== undefined) errors.push(`${s.type}.maxInvestment is not used - size with quantity`);
                if (!(isNum(s.quantity) && s.quantity > 0 && Number.isInteger(s.quantity) && s.quantity % INDEX_LOT_SIZE.NIFTY === 0)) errors.push(`${s.type}.quantity must be a positive multiple of the NIFTY lot size ${INDEX_LOT_SIZE.NIFTY} (per broker; got ${JSON.stringify(s.quantity)})`);
            }
            for (const key of ['target', 'stop']) if (!(isNum(s[key]) && s[key] > 0)) errors.push(`${s.type}.${key} must be a positive number of points (got ${JSON.stringify(s[key])})`);
            const minutesKey = s.type === 'AverageSkewStrategy' ? 'periodMinutes' : 'rangeMinutes';
            if (!(isNum(s[minutesKey]) && Number.isInteger(s[minutesKey]) && s[minutesKey] > 0)) errors.push(`${s.type}.${minutesKey} must be a positive whole number of minutes (got ${JSON.stringify(s[minutesKey])})`);
            if (s.maxNumberOfTrades !== undefined && !(Number.isInteger(s.maxNumberOfTrades) && s.maxNumberOfTrades > 0)) errors.push(`${s.type}.maxNumberOfTrades must be a positive whole number (got ${JSON.stringify(s.maxNumberOfTrades)})`);
            if (s.rangeWidth !== undefined && !(isNum(s.rangeWidth) && s.rangeWidth >= 0)) errors.push(`${s.type}.rangeWidth must be a number of points, 0 or more (got ${JSON.stringify(s.rangeWidth)})`);
        }
        if (s.type === 'MomentumAtFixedTimeStrategy') {
            // Sized at runtime from maxInvestment (per broker); a quantity key is not read and must not be set.
            if (s.quantity !== undefined) errors.push(`${s.type}.quantity is not used - size with maxInvestment (per broker)`);
            if (!isNum(s.maxInvestment)) errors.push(`${s.type}.maxInvestment is required for an enabled strategy`);
            if (!Array.isArray(s.times) || s.times.some((t: any) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(t)))) errors.push(`${s.type}.times must be a list of HH:mm times`);
            // No-gain timeout: minutes after the entry, or 'none' / absent for off. A typo must not silently disable it.
            if (s.noGainTimeoutMinutes !== undefined && s.noGainTimeoutMinutes !== null && s.noGainTimeoutMinutes !== 'none' && !(isNum(s.noGainTimeoutMinutes) && s.noGainTimeoutMinutes > 0)) errors.push(`${s.type}.noGainTimeoutMinutes must be a positive number of minutes or 'none' (got ${JSON.stringify(s.noGainTimeoutMinutes)})`);
        }
        if (s.type === 'OptimizedTradeStrategy') {
            // Sized at runtime from maxInvestment (per broker); a quantity key is not read and must not be set.
            if (s.quantity !== undefined) errors.push(`${s.type}.quantity is not used - size with maxInvestment (per broker)`);
            if (!isNum(s.maxInvestment)) errors.push(`${s.type}.maxInvestment is required for an enabled strategy`);
            for (const key of ['firstSlot', 'lastSlot']) {
                if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(s[key]))) errors.push(`${s.type}.${key} must be an HH:mm time (got ${JSON.stringify(s[key])})`);
            }
            if (!Number.isInteger(s.slotMinutes) || !(s.slotMinutes > 0)) errors.push(`${s.type}.slotMinutes must be a positive whole number of minutes (got ${JSON.stringify(s.slotMinutes)})`);
            if (!isNum(s.momentumThreshold) || !(s.momentumThreshold >= 0)) errors.push(`${s.type}.momentumThreshold must be a number of points, 0 or more (got ${JSON.stringify(s.momentumThreshold)})`);
            if (s.noGainTimeoutMinutes !== undefined) errors.push(`${s.type}.noGainTimeoutMinutes is not supported - exits come from target / completeStop`);
            if (s.index !== undefined && s.index !== 'NIFTY') errors.push(`${s.type}.index must be NIFTY (got ${JSON.stringify(s.index)})`);
            // Candle condition (optional): absent = off. candleDuration = candle length in whole minutes; bodyDominance / closeLocation = HighLow's percentages.
            if (s.candleDuration !== undefined && s.candleDuration !== null && !(isNum(s.candleDuration) && Number.isInteger(s.candleDuration) && s.candleDuration >= 1 && s.candleDuration <= 375)) errors.push(`${s.type}.candleDuration must be a whole number of minutes from 1 to 375 (got ${JSON.stringify(s.candleDuration)})`);
            for (const key of ['bodyDominance', 'closeLocation']) if (s[key] !== undefined && s[key] !== null && !(isNum(s[key]) && s[key] >= 0 && s[key] <= 100)) errors.push(`${s.type}.${key} must be a percentage from 0 to 100 (got ${JSON.stringify(s[key])})`);
        }
        if (s.type === 'NextWeekStrategy' || s.type === 'BreakoutStrategy' || s.type === 'EmaCrossoverStrategy') {
            // A fixed quantity per broker (whole lots), not a rupee budget.
            if (!isNum(s.quantity) || !(s.quantity > 0) || !Number.isInteger(s.quantity) || s.quantity % INDEX_LOT_SIZE.NIFTY !== 0) errors.push(`${s.type}.quantity must be a positive multiple of the NIFTY lot size ${INDEX_LOT_SIZE.NIFTY} (per broker; got ${JSON.stringify(s.quantity)})`);
            if (s.index !== undefined && s.index !== 'NIFTY') errors.push(`${s.type}.index must be NIFTY (got ${JSON.stringify(s.index)})`);
        }
        if (s.type === 'EmaCrossoverStrategy') {
            // Optional indicator parameters (absent = the default in lib/emaCrossover.ts).
            for (const key of ['candleMinutes', 'fastEmaPeriod', 'slowEmaPeriod', 'atrPeriod', 'slopeLookback']) {
                if (s[key] !== undefined && s[key] !== null && !(isNum(s[key]) && Number.isInteger(s[key]) && s[key] >= 1 && (key !== 'candleMinutes' || s[key] <= 375))) errors.push(`${s.type}.${key} must be a whole number >= 1${key === 'candleMinutes' ? ' and <= 375' : ''} (got ${JSON.stringify(s[key])})`);
            }
            if ((s.fastEmaPeriod ?? 5) >= (s.slowEmaPeriod ?? 13)) errors.push(`${s.type}.fastEmaPeriod must be below slowEmaPeriod`);
            if (s.minNormSlope !== undefined && s.minNormSlope !== null && !(isNum(s.minNormSlope) && s.minNormSlope > 0)) errors.push(`${s.type}.minNormSlope must be a number above 0 (got ${JSON.stringify(s.minNormSlope)})`);
            if (s.decelRatio !== undefined && s.decelRatio !== null && !(isNum(s.decelRatio) && s.decelRatio > 0 && s.decelRatio <= 1)) errors.push(`${s.type}.decelRatio must be a number above 0 and at most 1 (got ${JSON.stringify(s.decelRatio)})`);
        }
        if (s.type === 'RecommendationStrategy') {
            // repeat / reverse: after a target only; an absent key is false.
            for (const key of ['repeat', 'reverse']) if (s[key] !== undefined && s[key] !== null && typeof s[key] !== 'boolean') errors.push(`${s.type}.${key} must be true or false (got ${JSON.stringify(s[key])})`);
        }
        if (s.type === 'MartingaleStrategy') {
            if (!(isNum(s.initialQuantity) && s.initialQuantity > 0 && s.initialQuantity % INDEX_LOT_SIZE.NIFTY === 0)) errors.push(`${s.type}.initialQuantity must be a positive multiple of the NIFTY lot size ${INDEX_LOT_SIZE.NIFTY} (got ${JSON.stringify(s.initialQuantity)})`);
            for (const key of ['maxPremium', 'stop', 'lowStop', 'target', 'minTarget']) if (!(isNum(s[key]) && s[key] > 0)) errors.push(`${s.type}.${key} must be a positive number of points (got ${JSON.stringify(s[key])})`);
            if (!(isNum(s.targetStep) && s.targetStep >= 0)) errors.push(`${s.type}.targetStep must be a number of points, 0 or more (got ${JSON.stringify(s.targetStep)})`);
            if (!(isNum(s.stopCount) && Number.isInteger(s.stopCount) && s.stopCount > 0)) errors.push(`${s.type}.stopCount must be a positive whole number (got ${JSON.stringify(s.stopCount)})`);
            if (!(isNum(s.addInterval) && s.addInterval >= 0)) errors.push(`${s.type}.addInterval must be a number of minutes, 0 or more (got ${JSON.stringify(s.addInterval)})`);
        }
        if (s.type === 'WeeklyStraddleStrategy') {
            if (!(isNum(s.quantity) && s.quantity > 0 && Number.isInteger(s.quantity) && s.quantity % INDEX_LOT_SIZE.NIFTY === 0)) errors.push(`${s.type}.quantity must be a positive multiple of the NIFTY lot size ${INDEX_LOT_SIZE.NIFTY} (per broker per leg; got ${JSON.stringify(s.quantity)})`);
            if (!(isNum(s.targetPercent) && s.targetPercent > 0)) errors.push(`${s.type}.targetPercent must be a positive number (got ${JSON.stringify(s.targetPercent)})`);
            if (s.scalpAmount !== undefined && !(isNum(s.scalpAmount) && s.scalpAmount >= 0)) errors.push(`${s.type}.scalpAmount must be 0 (off) or a positive number of rupees (got ${JSON.stringify(s.scalpAmount)})`);
        }
        if (s.type === 'HighLowStrategy') {
            // Exactly one sizing key: a fixed quantity (whole lots) or a rupee budget (maxInvestment, per broker).
            const hasQty = s.quantity !== undefined && s.quantity !== null;
            const hasAmt = s.maxInvestment !== undefined && s.maxInvestment !== null;
            if (hasQty === hasAmt) errors.push(`${s.type} needs exactly one of quantity or maxInvestment (the investment amount per broker)`);
            else if (hasQty && (!isNum(s.quantity) || !(s.quantity > 0) || !Number.isInteger(s.quantity) || s.quantity % INDEX_LOT_SIZE.NIFTY !== 0)) errors.push(`${s.type}.quantity must be a positive multiple of the NIFTY lot size ${INDEX_LOT_SIZE.NIFTY} (per broker; got ${JSON.stringify(s.quantity)})`);
            else if (hasAmt && (!isNum(s.maxInvestment) || !(s.maxInvestment > 0))) errors.push(`${s.type}.maxInvestment must be a positive number of rupees (got ${JSON.stringify(s.maxInvestment)})`);
            if (s.index !== undefined && s.index !== 'NIFTY') errors.push(`${s.type}.index must be NIFTY (got ${JSON.stringify(s.index)})`);
            if (s.lastEntryTime !== undefined && (typeof s.lastEntryTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.lastEntryTime))) errors.push(`${s.type}.lastEntryTime must be HH:mm (got ${JSON.stringify(s.lastEntryTime)})`);
            if (s.candleMinutes !== undefined && !(isNum(s.candleMinutes) && Number.isInteger(s.candleMinutes) && s.candleMinutes >= 1 && s.candleMinutes <= 375)) errors.push(`${s.type}.candleMinutes must be a whole number of minutes from 1 to 375 (got ${JSON.stringify(s.candleMinutes)})`);
            for (const key of ['higherHighLow', 'confirmCandle']) if (s[key] !== undefined && s[key] !== null && typeof s[key] !== 'boolean') errors.push(`${s.type}.${key} must be true or false (got ${JSON.stringify(s[key])})`);
            for (const key of ['bodyDominance', 'closeLocation']) if (s[key] !== undefined && !(isNum(s[key]) && s[key] >= 0 && s[key] <= 100)) errors.push(`${s.type}.${key} must be a percentage from 0 to 100 (got ${JSON.stringify(s[key])})`);
            for (const key of ['target', 'completeStop']) {
                const v = s[key] !== undefined && s[key] !== null ? s[key] : parsed.settings?.[key];
                if (typeof v === 'string' && v.trim().toLowerCase() === 'none') errors.push(`${s.type}.${key} must not be 'none' (the strategy needs both a target and a stop)`);
            }
        }
        if ((s.type === 'ExpiryStrategy' || s.type === 'ExpiryRocStrategy')) {
            if (s.entryEndTime !== undefined && (typeof s.entryEndTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.entryEndTime))) errors.push(`${s.type}.entryEndTime must be HH:mm (got ${JSON.stringify(s.entryEndTime)})`);
            // Sized from the rupee budget per broker, never a fixed quantity. It re-enters on every target / stop / drift, so it needs a real target AND stop.
            if (s.quantity !== undefined) errors.push(`${s.type}.quantity is not used - size with maxInvestment (per broker)`);
            if (!isNum(s.maxInvestment) || !(s.maxInvestment > 0)) errors.push(`${s.type}.maxInvestment is required for an enabled strategy (the rupee budget per broker, e.g. 100000)`);
            if (s.right !== 'CE' && s.right !== 'PE') errors.push(`${s.type}.right must be CE or PE (got ${JSON.stringify(s.right)})`);
            if (!isNum(s.driftPoints) || !(s.driftPoints > 0)) errors.push(`${s.type}.driftPoints must be a positive number of option points (got ${JSON.stringify(s.driftPoints)})`);
            if (s.index !== undefined && s.index !== 'NIFTY' && s.index !== 'SENSEX') errors.push(`${s.type}.index must be NIFTY or SENSEX (got ${JSON.stringify(s.index)})`);
            if (s.type === 'ExpiryRocStrategy') {
                for (const key of ['rocSeconds', 'rocThreshold']) if (!isNum(s[key]) || !(s[key] > 0)) errors.push(`${s.type}.${key} must be a positive number (got ${JSON.stringify(s[key])})`);
            }
            for (const key of ['target', 'completeStop']) {
                const v = s[key] !== undefined && s[key] !== null ? s[key] : parsed.settings?.[key];
                if (typeof v === 'string' && v.trim().toLowerCase() === 'none') errors.push(`${s.type}.${key} must not be 'none' (the strategy needs both a target and a stop)`);
            }
        }
        if ((s.type === 'ExpiryStrategy' || s.type === 'ExpiryRocStrategy') && s.maxProfitableTrades !== undefined && s.maxProfitableTrades !== null && !(isNum(s.maxProfitableTrades) && Number.isInteger(s.maxProfitableTrades) && s.maxProfitableTrades >= -1)) {
            errors.push(`${s.type}.maxProfitableTrades must be a positive whole number, or -1 / 0 for no limit (got ${JSON.stringify(s.maxProfitableTrades)})`);
        }
        if (s.type === 'ExpiryStrategy' && s.maxLossTrades !== undefined && s.maxLossTrades !== null && !(isNum(s.maxLossTrades) && Number.isInteger(s.maxLossTrades) && s.maxLossTrades >= -1)) {
            errors.push(`${s.type}.maxLossTrades must be a positive whole number, or -1 / 0 for no limit (got ${JSON.stringify(s.maxLossTrades)})`);
        }
        if (s.type === 'GammaBurstStrategy') {
            // Sized from the rupee budget per broker (maxInvestment / maxInvestmentByBroker), never a fixed quantity.
            if (s.quantity !== undefined) errors.push(`${s.type}.quantity is not used - size with maxInvestment (per broker)`);
            if (!isNum(s.maxInvestment) || !(s.maxInvestment > 0)) errors.push(`${s.type}.maxInvestment is required for an enabled strategy (the rupee budget per broker, e.g. 100000)`);
            // Trades the expiry it is given (this week) on its own expiry day only: the index is fixed.
            if (s.index !== undefined && s.index !== 'NIFTY') errors.push(`${s.type}.index must be NIFTY (got ${JSON.stringify(s.index)})`);
            if (s.lastEntryTime !== undefined && (typeof s.lastEntryTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.lastEntryTime))) errors.push(`${s.type}.lastEntryTime must be HH:mm (got ${JSON.stringify(s.lastEntryTime)})`);
            if (s.candleMinutes !== undefined && !(isNum(s.candleMinutes) && Number.isInteger(s.candleMinutes) && s.candleMinutes >= 1 && s.candleMinutes <= 375)) errors.push(`${s.type}.candleMinutes must be a whole number of minutes from 1 to 375 (got ${JSON.stringify(s.candleMinutes)})`);
            // The target comes from the block or settings (a points value); the stop (a value or 'none') must be written ON THE BLOCK,
            // because a global settings.completeStop would otherwise be inherited silently.
            const targetRaw = s.target !== undefined && s.target !== null ? s.target : parsed.settings?.target;
            if (targetRaw === undefined || targetRaw === null) errors.push(`${s.type}.target is not set in the block or in settings (give points, e.g. 2)`);
            else if (exitValueError(`${s.type}`, 'target', targetRaw)) errors.push(exitValueError(`${s.type}`, 'target', targetRaw) as string);
            else if (typeof targetRaw === 'string' && targetRaw.trim().toLowerCase() === 'none') errors.push(`${s.type}.target must be a value: this strategy takes its profit at the target (got 'none')`);
            if (s.completeStop === undefined || s.completeStop === null) errors.push(`${s.type}.completeStop must be set on this block (points, "N%" or 'none')`);
            else if (exitValueError(`${s.type}`, 'completeStop', s.completeStop)) errors.push(exitValueError(`${s.type}`, 'completeStop', s.completeStop) as string);
            if (s.maxProfitableTrades !== undefined && s.maxProfitableTrades !== null && !(isNum(s.maxProfitableTrades) && Number.isInteger(s.maxProfitableTrades) && s.maxProfitableTrades >= 0)) errors.push(`${s.type}.maxProfitableTrades must be a positive whole number, or 0 for no limit (got ${JSON.stringify(s.maxProfitableTrades)})`);
        }
        // maxProfit is an AMOUNT in rupees for SimpleContinuous (the other strategies' maxProfit is a percent of maxInvestment): a '%' string
        // or a non-positive number is rejected, and the key is required (no default in code).
        if ((s.type === 'SimpleContinuousStrategy' || s.type === 'SizedByNeedSimpleContinuousStrategy' || s.type === 'SteppedSimpleContinuousStrategy' || s.type === 'DoubledOnceSimpleContinuousStrategy' || s.type === 'DoubledAlwaysSimpleContinuousStrategy' || s.type === 'AddOnStopSimpleContinuousStrategy' || s.type === 'CombinedProfitSimpleContinuousStrategy' || s.type === 'AveragingStrategy' || s.type === 'ScaledHedgedStrategy' || (s.type === 'ExpiryStrategy' || s.type === 'ExpiryRocStrategy')) && s.maxProfit !== undefined && !(typeof s.maxProfit === 'number' && Number.isFinite(s.maxProfit) && s.maxProfit > 0)) {
            errors.push(`${s.type}.maxProfit must be a positive number of rupees, not a percent (got ${JSON.stringify(s.maxProfit)})`);
        }
        // (ExpiryStrategy: the block's maxProfit is the rupee cap the global monitor uses instead of settings.maxProfit; optional there.)
        // Their maxProfit is the block's own value, or else settings.maxProfit (one number of rupees) must be set: one error per block.
        if ((s.type === 'SimpleContinuousStrategy' || s.type === 'SizedByNeedSimpleContinuousStrategy' || s.type === 'SteppedSimpleContinuousStrategy' || s.type === 'DoubledOnceSimpleContinuousStrategy' || s.type === 'DoubledAlwaysSimpleContinuousStrategy' || s.type === 'AddOnStopSimpleContinuousStrategy' || s.type === 'CombinedProfitSimpleContinuousStrategy' || s.type === 'AveragingStrategy' || s.type === 'ScaledHedgedStrategy') && s.maxProfit === undefined) {
            const g = parsed.settings?.maxProfit;
            if (!(typeof g === 'number' && Number.isFinite(g) && g > 0)) errors.push(`${s.type}.maxProfit is not set in the block and settings.maxProfit is not a positive number of rupees`);
        }
        // maxHedgeQuantity: 0 / absent = no limit. Anything else below one lot would be ignored at runtime, so it is refused.
        if ((s.type === 'SizedByNeedSimpleContinuousStrategy' || s.type === 'SteppedSimpleContinuousStrategy' || s.type === 'DoubledOnceSimpleContinuousStrategy' || s.type === 'DoubledAlwaysSimpleContinuousStrategy' || s.type === 'CombinedProfitSimpleContinuousStrategy') && s.maxHedgeQuantity !== undefined && s.maxHedgeQuantity !== null && s.maxHedgeQuantity !== 0 && !(isNum(s.maxHedgeQuantity) && s.maxHedgeQuantity >= INDEX_LOT_SIZE.NIFTY)) {
            errors.push(`${s.type}.maxHedgeQuantity must be 0 or a quantity of at least one lot (${INDEX_LOT_SIZE.NIFTY}) (got ${JSON.stringify(s.maxHedgeQuantity)})`);
        }
        // trailPoints (points): trailing exit instead of the resting sell (src/strategy/TrailExit.ts). Absent = off; not read by Averaging / ScaledHedged, so it is refused there.
        if (s.trailPoints !== undefined && s.trailPoints !== null) {
            if (!['SimpleContinuousStrategy', 'SizedByNeedSimpleContinuousStrategy', 'SteppedSimpleContinuousStrategy', 'DoubledOnceSimpleContinuousStrategy', 'DoubledAlwaysSimpleContinuousStrategy', 'AddOnStopSimpleContinuousStrategy'].includes(s.type)) errors.push(`${s.type}.trailPoints is not supported by this strategy type`);
            else if (!(isNum(s.trailPoints) && s.trailPoints > 0)) errors.push(`${s.type}.trailPoints must be a positive number of option points (got ${JSON.stringify(s.trailPoints)})`);
        }
        // sellDrift (points): a leg is sold at market once its resting sell is that far above its price. Absent = off; a typo must not silently disable it.
        if ((s.type === 'SimpleContinuousStrategy' || s.type === 'SizedByNeedSimpleContinuousStrategy' || s.type === 'SteppedSimpleContinuousStrategy' || s.type === 'DoubledOnceSimpleContinuousStrategy' || s.type === 'DoubledAlwaysSimpleContinuousStrategy' || s.type === 'AddOnStopSimpleContinuousStrategy' || s.type === 'CombinedProfitSimpleContinuousStrategy' || s.type === 'AveragingStrategy' || s.type === 'ScaledHedgedStrategy') && s.sellDrift !== undefined && s.sellDrift !== null && !(isNum(s.sellDrift) && s.sellDrift > 0)) {
            errors.push(`${s.type}.sellDrift must be a positive number of option points (got ${JSON.stringify(s.sellDrift)})`);
        }
        // entryUsesPcr: absent / true = the root entry needs PCR too; false = the order-book surplus alone. Only the continuous hedge types read it.
        if (s.entryUsesPcr !== undefined && s.entryUsesPcr !== null) {
            if (s.type !== 'SimpleContinuousStrategy' && s.type !== 'SizedByNeedSimpleContinuousStrategy' && s.type !== 'SteppedSimpleContinuousStrategy' && s.type !== 'DoubledOnceSimpleContinuousStrategy' && s.type !== 'DoubledAlwaysSimpleContinuousStrategy' && s.type !== 'AddOnStopSimpleContinuousStrategy' && s.type !== 'CombinedProfitSimpleContinuousStrategy' && s.type !== 'AveragingStrategy' && s.type !== 'ScaledHedgedStrategy') errors.push(`${s.type}.entryUsesPcr is read only by the continuous hedge strategies (SimpleContinuous, SizedByNeed, Stepped, Doubled, ScaledHedged) - remove it`);
            else if (typeof s.entryUsesPcr !== 'boolean') errors.push(`${s.type}.entryUsesPcr must be true or false (got ${JSON.stringify(s.entryUsesPcr)})`);
        }
        // grid (default false = off): fixes the LIMIT PRICE of a hedge / follow-up buy the strategy has already decided on: the first buy of the right plus multiples of `stop`
        // (ContinuousHedgeBase gridLimit). It never decides when to buy. The Averaging ladder has its own step distances, so `grid: true` is refused there.
        if (s.grid !== undefined && s.grid !== null) {
            const gridTypes = ['SimpleContinuousStrategy', 'SizedByNeedSimpleContinuousStrategy', 'SteppedSimpleContinuousStrategy', 'DoubledOnceSimpleContinuousStrategy', 'DoubledAlwaysSimpleContinuousStrategy', 'AddOnStopSimpleContinuousStrategy', 'CombinedProfitSimpleContinuousStrategy', 'ScaledHedgedStrategy'];
            if (typeof s.grid !== 'boolean') errors.push(`${s.type}.grid must be true or false (got ${JSON.stringify(s.grid)})`);
            else if (s.grid === true && !gridTypes.includes(s.type)) errors.push(`${s.type}.grid is read only by SimpleContinuous, SizedByNeed, Stepped, Doubled, ModifiedDoubled, AddOnStop and ScaledHedged - remove it`);
            else if (s.grid === true && !(isNum(s.stop) && s.stop > 0)) errors.push(`${s.type}.grid needs stop > 0 (the grid spacing) (got stop ${JSON.stringify(s.stop)})`);
        }
        if (s.type === 'AveragingStrategy') {
            // The ladder (see AveragingStrategy.ts): stepDistances is required, maxLoss is rupees.
            if (!(Array.isArray(s.stepDistances) && s.stepDistances.length > 0 && s.stepDistances.every((n: unknown) => isNum(n) && (n as number) > 0))) errors.push(`${s.type}.stepDistances must be a non-empty list of positive option points, e.g. [50, 40, 30, 20, 10] (got ${JSON.stringify(s.stepDistances)})`);
            if (s.addQuantityMode !== undefined && s.addQuantityMode !== null && s.addQuantityMode !== 'same' && s.addQuantityMode !== 'double') errors.push(`${s.type}.addQuantityMode must be 'same' or 'double' (got ${JSON.stringify(s.addQuantityMode)})`);
            if (s.maxLoss !== undefined && !(typeof s.maxLoss === 'number' && Number.isFinite(s.maxLoss) && s.maxLoss > 0)) errors.push(`${s.type}.maxLoss must be a positive number of rupees, not a percent (got ${JSON.stringify(s.maxLoss)})`);
        }
        for (const field of requiredByType[s.type] ?? []) {
            if (!isNum(s[field])) errors.push(`${s.type}.${field} is required for an enabled strategy (got ${JSON.stringify(s[field])})`);
        }
    }
    return errors;
}

/**
 * Full-payload validator for POST /config. `flat` is the request body;
 * `current` is the currently-persisted config in the same flat shape
 * (ConfigService.configToFlat()'s return value), fetched by the caller
 * BEFORE writing. Runs range checks on every object. `target` and the stop
 * fields are independent: neither is compared with the other.
 */
export function validateFlatConfig(flat: Record<string, any>, current: Record<string, any>): string[] {
    const errors: string[] = [];
    if (!flat || typeof flat !== 'object') {
        return ['Request body must be a JSON object'];
    }

    if (flat.settings) {
        errors.push(...validateNumericRanges('settings', flat.settings));
    }

    for (const key of Object.keys(flat)) {
        if (key === 'settings') continue;
        const incoming = flat[key];
        if (!incoming || typeof incoming !== 'object') continue;

        // Label by the block's strategy type (not the flat key) so type-keyed rules (quantity sentinel, BulkPcr) apply.
        const label = typeof incoming.type === 'string' ? incoming.type : key;
        errors.push(...validateNumericRanges(label, incoming));
    }

    return errors;
}
