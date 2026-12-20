import { seededEMA } from './indicators';

// EMA crossover with an ATR-normalised slope gate (ported from emacrossover.md). Pure: no platform imports.
//   Entry:  closed-candle fast/slow EMA cross AND the slow EMA's slope over `slopeLookback` bars, divided by ATR, at least `minNormSlope` in that direction.
//   Exit:   the opposite cross, or the slope falling below `minNormSlope * decelRatio` (in the position's direction).

export interface Candle {
    timestamp: string;
    open: number;
    high: number;
    low: number;
    close: number;
}

export type SignalAction = 'ENTER_LONG' | 'ENTER_SHORT' | 'HOLD' | 'TIGHTEN_OR_EXIT' | 'NO_TRADE';

export interface EmaCrossoverConfig {
    fastEmaPeriod: number;
    slowEmaPeriod: number;
    atrPeriod: number;
    slopeLookback: number;
    minNormSlope: number;
    decelRatio: number;
}

export interface EmaCrossoverState {
    inPosition: 'LONG' | 'SHORT' | null;
}

export interface IndicatorSeries {
    emaFast: number[];
    emaSlow: number[];
    atr: number[];
}

export interface EmaCrossoverSignal { action: SignalAction; normSlope: number; reason: string }

export const DEFAULT_EMA_CROSSOVER_CONFIG: EmaCrossoverConfig = {
    fastEmaPeriod: 5, slowEmaPeriod: 13, atrPeriod: 14, slopeLookback: 3, minNormSlope: 0.2, decelRatio: 0.5,
};

// Wilder ATR aligned with the candles: NaN until `period` true ranges exist (index period - 1 is their simple average).
export function wilderAtr(candles: readonly Candle[], period: number): number[] {
    const out = new Array<number>(candles.length).fill(NaN);
    if (candles.length < period || period < 1) return out;
    const tr = candles.map((c, i) => i === 0
        ? c.high - c.low
        : Math.max(c.high - c.low, Math.abs(c.high - candles[i - 1].close), Math.abs(c.low - candles[i - 1].close)));
    let atr = tr.slice(0, period).reduce((s, v) => s + v, 0) / period;
    out[period - 1] = atr;
    for (let i = period; i < candles.length; i++) {
        atr = (atr * (period - 1) + tr[i]) / period;
        out[i] = atr;
    }
    return out;
}

export function buildSeries(candles: readonly Candle[], cfg: EmaCrossoverConfig): IndicatorSeries {
    const closes = candles.map((c) => c.close);
    if (closes.length === 0) return { emaFast: [], emaSlow: [], atr: [] };
    return { emaFast: seededEMA(closes, cfg.fastEmaPeriod), emaSlow: seededEMA(closes, cfg.slowEmaPeriod), atr: wilderAtr(candles, cfg.atrPeriod) };
}

export function evaluateNiftyEmaSlope(
    candles: readonly Candle[],
    series: IndicatorSeries,
    state: EmaCrossoverState,
    cfg: EmaCrossoverConfig,
): EmaCrossoverSignal {
    const i = candles.length - 1;
    const lookbackIdx = i - cfg.slopeLookback;

    if (i < 1 || lookbackIdx < 0) return { action: 'NO_TRADE', normSlope: 0, reason: 'Insufficient bar history' };

    const atrNow = series.atr[i];
    if (!Number.isFinite(atrNow) || atrNow <= 0) return { action: 'NO_TRADE', normSlope: 0, reason: 'Invalid ATR' };

    const slowDelta = series.emaSlow[i] - series.emaSlow[lookbackIdx];
    const normSlope = slowDelta / atrNow;

    const prevFast = series.emaFast[i - 1];
    const prevSlow = series.emaSlow[i - 1];
    const currFast = series.emaFast[i];
    const currSlow = series.emaSlow[i];

    const crossedUp = prevFast <= prevSlow && currFast > currSlow;
    const crossedDown = prevFast >= prevSlow && currFast < currSlow;

    if (state.inPosition === 'LONG') {
        const decelerated = normSlope < cfg.minNormSlope * cfg.decelRatio;
        if (crossedDown || decelerated) {
            return { action: 'TIGHTEN_OR_EXIT', normSlope, reason: crossedDown ? '5/13 crossed down' : 'Slope decelerated below threshold' };
        }
        return { action: 'HOLD', normSlope, reason: 'Long trend intact' };
    }

    if (state.inPosition === 'SHORT') {
        const decelerated = normSlope > -cfg.minNormSlope * cfg.decelRatio;
        if (crossedUp || decelerated) {
            return { action: 'TIGHTEN_OR_EXIT', normSlope, reason: crossedUp ? '5/13 crossed up' : 'Slope decelerated above -threshold' };
        }
        return { action: 'HOLD', normSlope, reason: 'Short trend intact' };
    }

    if (crossedUp && normSlope >= cfg.minNormSlope) return { action: 'ENTER_LONG', normSlope, reason: 'Bullish cross + slope gate passed' };
    if (crossedDown && normSlope <= -cfg.minNormSlope) return { action: 'ENTER_SHORT', normSlope, reason: 'Bearish cross + slope gate passed' };

    return { action: 'NO_TRADE', normSlope, reason: Math.abs(normSlope) < cfg.minNormSlope ? 'Inside no-trade slope zone' : 'No fresh cross' };
}
