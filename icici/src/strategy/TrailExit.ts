// The trailing exit (config `trailPoints`, points, optional; absent / 0 = off), shared by the SimpleContinuous family through ContinuousHedgeBase
// (Simple, Stepped, SizedByNeed, Doubled, ModifiedDoubled, AddOnStop). With it NO resting sell is placed: once a leg has traded at or above its target
// (entry + target) it is sold at market when its price falls `trailPoints` below its highest tick since entry (`leg.peak`). The sell goes through
// legExit.ts (label TRAIL); the completeStop is checked first. Static functions only: the state is the leg's own `peak` (persisted once at/above the target).
import { ExitReason,pointsRule } from './legExit';

export interface TrailLeg { tsym: string; entry: number; peak?: number }

export default class TrailExit {
    // The configured distance: a positive number, else 0 (off).
    static points(cfg: { trailPoints?: unknown } | undefined | null): number {
        return pointsRule(cfg?.trailPoints);
    }

    // Raises the leg's highest tick (it starts at the entry). True when the leg has reached its target, i.e. the new high is worth saving.
    static noteHigh(leg: TrailLeg, ltp: number, targetPrice: number): boolean {
        if (!(ltp > 0) || !(ltp > (leg.peak ?? leg.entry))) return false;
        leg.peak = ltp;
        return ltp >= targetPrice;
    }

    // The exit once the target was reached and the price is `trail` or more below the highest tick.
    static reason(leg: TrailLeg, ltp: number, targetPrice: number, trail: number): ExitReason | undefined {
        const peak = Number(leg.peak);
        if (!(trail > 0) || !(peak > 0) || !(ltp > 0) || peak < targetPrice || ltp > peak - trail + 1e-9) return undefined;
        return { label: 'TRAIL', detail: `${leg.tsym} ${ltp} <= highest ${peak} - trailPoints ${trail} (target ${targetPrice} was reached)` };
    }
}
