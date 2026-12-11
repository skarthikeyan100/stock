import { roundToTick } from '../util/tick';
import { toPercentNumber } from '../prism/percentConfig';

// Stop price for a filled LimitEntryStrategy leg, shared by NiftyChange and MomentumAtFixedTime.
//   completeStop: "10%"  - stop = average fill * (1 - 10%). A value of 100% or more is ignored (a 100% stop would sit at zero and never trigger).
//   completeStop: 8      - stop = average fill - 8 points
//                          'none' (or omitted) = no stop from this key; maxLossPerLeg still applies.
//   maxLossPerLeg: 15000  - optional rupee cap per leg: the stop is never further than this loss
// undefined = no stop configured (a resting target sell only). The result is never below 0.05.
export function entryStopPrice(cfg: any, avg: number, filledQty: number): number | undefined {
    const raw = cfg?.completeStop;
    const isPercent = typeof raw === 'string' && raw.trim().endsWith('%');
    const pct = isPercent ? toPercentNumber(raw) : null;
    const points = isPercent ? NaN : Number(raw);
    const cap = Number(cfg?.maxLossPerLeg);
    const hasPct = pct != null && pct > 0 && pct < 100;
    if (!hasPct && !(points > 0) && !(cap > 0)) return undefined;
    let stop = hasPct ? avg * (1 - pct! / 100) : points > 0 ? avg - points : 0;
    if (cap > 0 && filledQty > 0) stop = Math.max(stop, avg - cap / filledQty);
    return Math.max(roundToTick(stop), 0.05);
}

// The minimum |Nifty move| (points) a slot needs before it may trade; 0 / unset = any non-zero move.
export function minMovePoints(cfg: any): number {
    const n = Number(cfg?.minMovePoints);
    return Number.isFinite(n) && n > 0 ? n : 0;
}
