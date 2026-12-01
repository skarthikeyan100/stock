# CR3 C3 - Kite executor, client, GTT release, Kite pending tracker

Status: DONE 2026-12-01. `order/kiteExecutor.ts`, `kite/Kite.ts`, `order/pendingLimitOrders.ts` (diffs read, surrounding code where needed),
`order/gttRelease.ts` (read in full).

## Findings

### C3-1 (low, CONFIRMED) A GTT that fired during another sell is not retried when its order is still unfilled (was C1-2)
`order/bookkeeping.ts:1756-1760` calls `bookOrphan` after the GTT id was already taken off the row. In `order/kiteExecutor.ts:1408-1413` (`bookFiredGtt`) an
orphan skips the hand-over to the pending tracker and, with no COMPLETE sell yet, logs "will retry" and returns false. Nothing retries (no row holds the
id) and the order id is not registered as the platform's own (`markGttExit` is reached only with a fill). State: a platform sell and a GTT trigger race and
the GTT's limit order is still resting. Outcome: the order stays live at Kite beside the platform's sell (it can short the account); a later fill is seen as
a sell made outside the platform, or not at all. An ALERT ("gtt-and-exit-both-sold") is written, so a person is told once.

## Cross-references
- C1-4: `kite/Kite.ts:422` passes the account-wide open sells as `ownResting` to `classifyRefusal`, so a sell blocked by another owner's resting sell is
  classed `already-resting` (no ALERT, no repair).
- C6-1: a Kite buy whose timeout cancel fails after a partial fill books the partial under the order id and stays tracked; later fills are dropped.

## Checked, no defect found
GTT delete-and-confirm before every platform sell and the in-app takeover; GTT split above the freeze quantity (all or nothing, live parts kept); sizing of
several GTTs of one position; extra GTT triggers booked; loss-budget re-protection (no second live exit, hard stop while replacing); `setTargetStopLoss`
rollback on a refused GTT change; buy fill wait with the order on the pending list from placement; owner cap in the never-short guard.
