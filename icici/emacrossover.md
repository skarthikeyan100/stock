export interface Candle {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type SignalAction =
  | "ENTER_LONG"
  | "ENTER_SHORT"
  | "HOLD"
  | "TIGHTEN_OR_EXIT"
  | "NO_TRADE";

export interface StrategyConfig {
  fastEmaPeriod: number;     // e.g., 5
  slowEmaPeriod: number;     // e.g., 13
  atrPeriod: number;         // e.g., 14
  slopeLookback: number;     // e.g., 3 bars
  minNormSlope: number;      // e.g., 0.20 (gate threshold k)
  decelRatio: number;        // e.g., 0.50 (exit/tighten if |slope| < k * 0.5)
}

export interface StrategyState {
  inPosition: "LONG" | "SHORT" | null;
}

export interface IndicatorSeries {
  emaFast: number[];         // aligned with candles[i]
  emaSlow: number[];         // aligned with candles[i]
  atr: number[];             // aligned with candles[i]
}

export function evaluateNiftyEmaSlope(
  candles: readonly Candle[],
  series: IndicatorSeries,
  state: StrategyState,
  cfg: StrategyConfig
): { action: SignalAction; normSlope: number; reason: string } {
  const i = candles.length - 1;
  const lookbackIdx = i - cfg.slopeLookback;

  if (i < 1 || lookbackIdx < 0) {
    return { action: "NO_TRADE", normSlope: 0, reason: "Insufficient bar history" };
  }

  const atrNow = series.atr[i];
  if (!Number.isFinite(atrNow) || atrNow <= 0) {
    return { action: "NO_TRADE", normSlope: 0, reason: "Invalid ATR" };
  }

  // Normalized slope of the slow (13) EMA over N closed bars
  const slowDelta = series.emaSlow[i] - series.emaSlow[lookbackIdx];
  const normSlope = slowDelta / atrNow;

  // Closed-candle 5/13 crossover detection
  const prevFast = series.emaFast[i - 1];
  const prevSlow = series.emaSlow[i - 1];
  const currFast = series.emaFast[i];
  const currSlow = series.emaSlow[i];

  const crossedUp = prevFast <= prevSlow && currFast > currSlow;
  const crossedDown = prevFast >= prevSlow && currFast < currSlow;

  // Manage an active position first (slope deceleration or opposing cross)
  if (state.inPosition === "LONG") {
    const decelerated = normSlope < cfg.minNormSlope * cfg.decelRatio;
    if (crossedDown || decelerated) {
      return {
        action: "TIGHTEN_OR_EXIT",
        normSlope,
        reason: crossedDown ? "5/13 crossed down" : "Slope decelerated below threshold",
      };
    }
    return { action: "HOLD", normSlope, reason: "Long trend intact" };
  }

  if (state.inPosition === "SHORT") {
    const decelerated = normSlope > -cfg.minNormSlope * cfg.decelRatio;
    if (crossedUp || decelerated) {
      return {
        action: "TIGHTEN_OR_EXIT",
        normSlope,
        reason: crossedUp ? "5/13 crossed up" : "Slope decelerated above -threshold",
      };
    }
    return { action: "HOLD", normSlope, reason: "Short trend intact" };
  }

  // Entry gating (flat / no-trade zone when |normSlope| < k)
  if (crossedUp && normSlope >= cfg.minNormSlope) {
    return { action: "ENTER_LONG", normSlope, reason: "Bullish cross + slope gate passed" };
  }

  if (crossedDown && normSlope <= -cfg.minNormSlope) {
    return { action: "ENTER_SHORT", normSlope, reason: "Bearish cross + slope gate passed" };
  }

  return {
    action: "NO_TRADE",
    normSlope,
    reason: Math.abs(normSlope) < cfg.minNormSlope ? "Inside no-trade slope zone" : "No fresh cross",
  };
}
