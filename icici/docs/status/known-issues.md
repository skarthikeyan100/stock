# Known issues

Behaviour that is known and, by the user's decision, left as it is. Open bugs are in `bugs.md`.

## Hedge strategies: follow-up of a leg stopped out before it was hedged (2026-12-11)

Applies to `DoubledOnceSimpleContinuous`, `SimpleContinuous`, `ScaledHedged`.

- **Case:** a leg exits by `completeStop` while not yet hedged, and no opposite leg is open.
- **Behaviour:** the opposite right is bought at once, sized from the stopped quantity (Doubled 2x, SimpleContinuous 1x, ScaledHedged by its level formula), within `maxHedgeQuantity` / `maxInvestment` where the strategy applies them. No PCR contract selection, no restart at `initialQuantity`.
- **Why it is rare:** the hedge normally fires at `stop`, well before `completeStop`. It needs a price gap through both, a refused or unfilled hedge buy (cap, funds), or the platform/strategy being off while the price moved.
- **Related:** if an opposite leg is open, the follow-up is held until that side is free, then bought with no price condition.
- **Decision (user, 2026-12-11):** do not change.
