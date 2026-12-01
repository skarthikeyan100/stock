# CR3 C9 - SimpleContinuous and shared chain helpers

Status: DONE 2026-12-01. Read: `strategy/SimpleContinuousStrategy.ts` (full diff, 4 parts), `unconfirmedBuy.ts`, `platformSells.ts` (diffs),
`legExit.ts`, `chainFollowUp.ts`, `dayRollover.ts`, `restingCover.ts`, `insufficientFunds.ts` (full).

## Findings

### C9-1 (med, CONFIRMED) A root buy whose outcome is unknown loses its persisted record, so a restart can buy a second root
`strategy/SimpleContinuousStrategy.ts:611-648`: `openRoot` records `state.pendingRoot` before the buy "so a restart settles this order instead of buying a
second root", but when `resolveUnconfirmedBuy` returns `unknown` it only sets the in-memory `manualReview` and returns, and the `finally` block clears
`pendingRoot`. The hedge path keeps `pendingHedge` for exactly this case. State: root buy times out, the cancel fails (it may be resting). Outcome after a
restart (or a reset): no record, no `manualReview`, no root leg, so the next Nifty tick buys another root while the first may still fill; the first one's
fill is ignored by the strategy (a Buy event) until a later reconcile adopts it. The order side's waited-buy sweep cancels the earlier order only after
its 5-minute wait. The same code is in ScaledHedged and ExperimentalScaled (see CR3-C10).

## Checked, no defect found
Stop-loss / sell-drift exit (one exit out per leg, cancel before sell, fill-event wait); follow-up detached from the fill queue with booking synchronous;
late or duplicate sell events by order id; lost follow-up detection (platform-sold leaves only, not after a stop or reset); pending hedge settle and
adoption; insufficient-funds stop; trip sell never lower; day-rollover carry-over (read-only, one ALERT); auto release re-arm.

## Known (open-review-items)
Items 117, 149, 152, 185(c).
