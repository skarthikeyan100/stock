import SteppedSimpleContinuousStrategy from './SteppedSimpleContinuousStrategy';

// DoubledAlwaysSimpleContinuousStrategy: SteppedSimpleContinuousStrategy with ONE change to the size of a hedge (2026-12-18, user's rule): each successive
// hedge bought against the same open leg is DOUBLE the previous one, from initialQuantity x 2, up to step 4 (Stepped's limit, MAX_HEDGE_STEP).
//   CE root 65 stops -> PE hedge 130 (2x); the PE closes at a profit -> the next hedge of the CE is 260 (4x); closes -> 520 (8x); closes -> 1040 (16x), and 1040 after that.
// Stepped grows 130, 260, 390, 520 (2 x step); this is 2 ^ step. The step counting (child legs of the open leg, stepBase), the completeStop / reset restart at
// initialQuantity, maxHedgeQuantity / maxInvestment trim and step-down are all inherited.
// The sibling DoubledOnceSimpleContinuousStrategy keeps the hedge at 2 x the protected leg instead.
// Config type: DoubledAlwaysSimpleContinuousStrategy. Its state file is .DoubledAlwaysSimpleContinuousStrategy.<userId>.json.
export default class DoubledAlwaysSimpleContinuousStrategy extends SteppedSimpleContinuousStrategy {

    name = 'DoubledAlwaysSimpleContinuousStrategy';


    // Step 1..4 -> 2, 4, 8, 16 x initialQuantity.
    protected stepMultiple(step: number): number {
        return 2 ** step;
    }
}
