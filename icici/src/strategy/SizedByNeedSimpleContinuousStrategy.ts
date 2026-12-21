import { INDEX_LOT_SIZE } from '../constants';
import { HEDGE_MULTIPLIER,SimpleLeg } from './ContinuousHedgeBase';
import SteppedSimpleContinuousStrategy from './SteppedSimpleContinuousStrategy';

// SizedByNeedSimpleContinuousStrategy: SteppedSimpleContinuousStrategy with one change: the hedge of an open leg is sized by what still needs recovering.
//   need = open loss of the leg + goal (initialQuantity x target) - realized P&L of the leg's closed hedges
//   quantity = need / target, rounded up to whole lots, at most the step's size (2 x step x initialQuantity)
// An open leg whose need is 0 or less gets no hedge; its ticks are checked again. There is no step-down (removed from the Stepped family 2026-12-21).
// A follow-up of a CLOSED leg has no price condition: while an opposite leg is open it buys at least one lot.
// The initialQuantity buy after a completeStop and a follow-up with no open leg are unchanged.
// Config type: SizedByNeedSimpleContinuousStrategy. Its state file is .SizedByNeedSimpleContinuousStrategy.<userId>.json.
export default class SizedByNeedSimpleContinuousStrategy extends SteppedSimpleContinuousStrategy {

    name = 'SizedByNeedSimpleContinuousStrategy';


    // Unchanged by the 2026-12-18 Stepped limit of 3: this strategy keeps its 4 steps.
    protected maxHedgeStep(): number {
        return 4;
    }


    // Rupees the next hedge of the open leg `x` still has to earn; 0 or less = its closed hedges already cover its loss and the goal.
    protected needOf(x: SimpleLeg): number {
        const price = this.ticks.get(x)?.ltp ?? x.lastLtp ?? x.entry;
        const openLoss = Math.max(0, x.entry - price) * this.remaining(x);
        const goal = (this.unitQuantity() || x.qty) * this.targetGap();
        const banked = Object.values(this.state.legs).filter((l) => l.parentId === x.id && l.soldQty > 0).reduce((sum, l) => sum + l.soldValue - l.entry * l.soldQty, 0);
        return openLoss + goal - banked;
    }


    protected hedgePriceMet(leg: SimpleLeg): boolean {
        return super.hedgePriceMet(leg) && (this.restartBuy(leg) !== undefined || this.needOf(leg) > 0);
    }


    protected steppedHedgeQty(x: SimpleLeg, full: number, _limit: number = Infinity): number {
        const lot = INDEX_LOT_SIZE.NIFTY;
        const need = this.needOf(x);
        const lots = Math.max(1, Math.ceil(need / this.targetGap() / lot - 1e-9));
        return Math.min(full, lots * lot);
    }


    protected hedgeSizeNote(open: SimpleLeg): string {
        const restart = this.restartBuy(open);
        if (restart !== undefined) return `ladder quantity ${restart}`;
        const step = this.hedgeStepOf(open);
        const full = HEDGE_MULTIPLIER * step * (this.unitQuantity() || open.qty);
        return `step ${step}, ${this.steppedHedgeQty(open, full)} by need ${Math.round(this.needOf(open))} before any limit`;
    }
}
