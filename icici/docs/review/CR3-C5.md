# CR3 C5 - Breeze executor, client, Breeze pending tracker

Status: DONE 2026-12-01. Diffs of `order/breezeExecutor.ts`, `breeze/Breeze.ts`, `order/breezePendingLimitOrders.ts` read in full, including the latest
commits (463ca7c..2e0779d region: TLS restore, `requireBreezeSession`, unsettled square-off sell, missing-record alert); the square-off loop read in full.

## Findings

### C5-1 (med, CONFIRMED) Fills of an unsettled square-off sell are never booked
`order/breezeExecutor.ts:178-188` (`settleUnsettledSell`, 0492860): once the earlier order reads as closed, or after cancelling it, the record is simply
deleted; no `recordFill` is made for what it filled. The order is on no tracker. State: a square-off sell would not cancel and could not be read (the usual
reason is that it was filling); the next square-off finds it closed with 130 filled. Outcome: the 130 stay open in the books, the never-short guard then
clamps or refuses every later exit of them ("nothing sellable"), the strategy is never told, and the price is lost (the end-of-day sync can only book a flat
contract at an implied price). If a partial of the same order had been booked in the "still resting" branch, the rest cannot be booked at all (C6-1 class).

### C5-2 (low, PLAUSIBLE) Only `squareOffOnBreeze` looks at the unsettled sell
`placeLimitSellBareOnBreeze` (lock profits, max-profit trip sell, stop sell, target sell, page square-off) counts resting sells from the pending tracker only
(`breezeExecutor.ts:1015-1022`), so it can place a second sell for lots the unsettled order may still sell. The live position only drops once that order
fills. The record is also in memory only, so a restart removes the guard.

## Older than the range, noticed while reading
`marketSellBareOnBreeze` (`breezeExecutor.ts:898-917`) sells without the never-short guard. Only caller today: `butterflyCloseLeg` (ButterflyStrategy is
disabled).

## Known (open-review-items)
Item 88 (an unreadable live position lets the guard pass the request through), item 61.

## Checked, no defect found
`breezeconnect` TLS override undone right after its one `require` (it is set only at load time and nowhere else requires the library);
`requireBreezeSession` marks a refusal "not placed" only on paths that call it before any order call; session check retried once;
`classifyBreezeOrderRecord` states; modify-order request signed like cancel; buy wait with the order on the pending list; no-record alert throttle.
