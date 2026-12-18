/**
 * BACKTEST ONLY (registered by run.ts in place of AddOnStopSimpleContinuousStrategy; the live platform never loads it): AddOnStop with optional risk rules,
 * each switched on by a config key (all absent = exactly the live strategy). Used by scripts/claude/addonstop-variants.sh.
 *   maxLegsPerContract  no add when the contract already has this many open legs
 *   maxOpenQty          no add when the open quantity (CE + PE) plus the add would exceed this
 *   readdCooldownMinutes after a stop-out, no add to that contract for this long; ends early when an opposite-side leg books a profit
 *   stopTighten         a hedge / add leg closing at a profit moves the stop of every open opposite leg up by this many points (cumulative, never closer than 5 below entry)
 *   (trailPoints is part of the production AddOnStop strategy itself since 2026-12-18)
 */
import OrderClient from '../../processes/strategies/OrderClient';
import { INDEX_LOT_SIZE } from '../../constants';
import { SimpleLeg, opposite } from '../../strategy/ContinuousHedgeBase';
import AddOnStopSimpleContinuousStrategy from '../../strategy/AddOnStopSimpleContinuousStrategy';
import { ExitReason } from '../../strategy/legExit';

const MIN_STOP_POINTS = 5;

export default class AddOnStopVariant extends AddOnStopSimpleContinuousStrategy {
    private cooldownUntil = new Map<string, { until: number; right: SimpleLeg['right'] }>(); // tsym -> no add before
    private tightened = new Map<string, number>(); // leg id -> points its stop was moved up

    // The config type and the backtest's SUPPORTED list know this class under the live name.
    getClassName(): string { return 'AddOnStopSimpleContinuousStrategy'; }

    private num(key: string): number {
        const v = Number((this.cfg() as any)?.[key]);
        return Number.isFinite(v) && v > 0 ? v : 0;
    }

    protected addAllowed(trigger: SimpleLeg, open: SimpleLeg): boolean {
        if (!super.addAllowed(trigger, open)) return false;
        const maxLegs = this.num('maxLegsPerContract');
        if (maxLegs > 0 && this.openLegs().filter((l) => l.tsym === open.tsym).length >= maxLegs) return false;
        const maxQty = this.num('maxOpenQty');
        if (maxQty > 0) {
            const wanted = Math.floor(Number(this.cfg()?.initialQuantity) / INDEX_LOT_SIZE.NIFTY) * INDEX_LOT_SIZE.NIFTY;
            const held = this.openLegs().reduce((a, l) => a + this.remaining(l), 0);
            if (held + wanted > maxQty) return false;
        }
        const cd = this.cooldownUntil.get(open.tsym);
        if (cd && Date.now() < cd.until) return false;
        return true;
    }

    protected restartStepsAfterStop(stopped: SimpleLeg): void {
        const avgSell = stopped.soldQty > 0 ? stopped.soldValue / stopped.soldQty : stopped.entry;
        const byStop = !!stopped.stopExit && avgSell < stopped.entry;
        const profit = avgSell > stopped.entry;
        super.restartStepsAfterStop(stopped);
        const cooldown = this.num('readdCooldownMinutes');
        if (cooldown > 0) {
            if (byStop) this.cooldownUntil.set(stopped.tsym, { until: Date.now() + cooldown * 60_000, right: stopped.right });
            if (profit) for (const [tsym, c] of this.cooldownUntil) if (c.right === opposite(stopped.right)) this.cooldownUntil.delete(tsym);
        }
        const tighten = this.num('stopTighten');
        if (tighten > 0 && profit && stopped.role === 'hedge') {
            for (const l of this.openLegs()) if (l.right !== stopped.right) this.tightened.set(l.id, (this.tightened.get(l.id) ?? 0) + tighten);
        }
    }

    protected completeStopDistance(leg: SimpleLeg): number {
        const base = super.completeStopDistance(leg);
        const t = this.tightened.get(leg.id) ?? 0;
        return base > 0 && t > 0 ? Math.max(MIN_STOP_POINTS, base - t) : base;
    }

    protected exitReason(leg: SimpleLeg, ltp: number): ExitReason | undefined {
        const why = super.exitReason(leg, ltp);
        // The mock broker's market sell takes the lot of this entry (several legs of one contract hold the same quantity).
        if (why) void (OrderClient.getInstance() as any).setSellHint(this.userId, leg.entry);
        return why;
    }
}
