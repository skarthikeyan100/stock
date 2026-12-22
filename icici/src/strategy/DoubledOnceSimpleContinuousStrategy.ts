import SteppedSimpleContinuousStrategy,{ MAX_HEDGE_STEP } from './SteppedSimpleContinuousStrategy';
import { SimpleLeg,HEDGE_MULTIPLIER } from './ContinuousHedgeBase';

// DoubledOnceSimpleContinuousStrategy: SteppedSimpleContinuousStrategy with ONE change to the size of a hedge (2026-12-16, user's rule): a hedge is
// DOUBLE the quantity of the open leg it protects, once, and stays that size for as long as it protects that leg. There are no growing steps
// (until 2026-12-16 the hedge of an open leg doubled with each step: 130, 260, 520, 1040).
//   CE root 130 -> its hedge PE is 260; the PE closes at a profit -> the next hedge of the CE is again 260;
//   the CE closes at a profit with the PE (260) still open -> the PE is now the leg to protect, so its hedge CE is 520.
// The quantity of the leg being protected is the base (not initialQuantity), so after a completeStop or a reset the size is not restarted at initialQuantity
// either: the ladder those set (ladderQty) is cleared again. A follow-up with no open leg to protect is 2 x the closed leg, at most 6 x initialQuantity
// (2026-12-22, as Stepped). Everything else is inherited: maxHedgeQuantity / maxInvestment trim, targets, stops, max profit.
// Config type: DoubledOnceSimpleContinuousStrategy. Its state file is .DoubledOnceSimpleContinuousStrategy.<userId>.json.
export default class DoubledOnceSimpleContinuousStrategy extends SteppedSimpleContinuousStrategy {

    name = 'DoubledOnceSimpleContinuousStrategy';


    // Every step is the same size: 2 x the protected leg's quantity.
    protected stepMultiple(_step: number): number {
        return 2;
    }


    // 0 = the open leg's own quantity is the unit of the size (not initialQuantity).
    protected unitQuantity(): number {
        return 0;
    }


    // A follow-up with no open leg to protect (2 x the closed leg) is capped at 6 x initialQuantity, as in SteppedSimpleContinuousStrategy (unitQuantity 0
    // takes the step cap away, and without this each loss-closed leg's follow-up doubled the last: 260, 520, 1040, ...). No initialQuantity = no cap.
    protected followUpCap(): number {
        const initial = super.unitQuantity();
        return initial > 0 ? HEDGE_MULTIPLIER * MAX_HEDGE_STEP * initial : Infinity;
    }


    protected restartStepsAfterStop(stopped: SimpleLeg): void {
        super.restartStepsAfterStop(stopped);
        this.clearLadders();
    }


    protected restartLadderAfterReset(leg: SimpleLeg): void {
        super.restartLadderAfterReset(leg);
        leg.ladderQty = undefined;
    }


    private clearLadders(): void {
        for (const leg of this.openLegs()) leg.ladderQty = undefined;
        this.save();
    }
}
