# CR3 C1 - order bookkeeping, owners, order keys, realized reconcile, never-short, locked sells, mirror

Status: DONE 2026-12-01. Range `52d6366..53e3d8e`. Paths are under `icici/`.
Files covered (all 8 of the chunk): `bookkeeping.ts` (full diff read), `orderOwners.ts`, `neverShortClass.ts`, `lockedSells.ts`, `mirror.ts` (diffs read),
`orderKey.ts`, `realizedReconcile.ts`, `tools/reconcileRealized.ts` (full files read). Callers of the broker-scoped APIs checked by grep.
Findings 1-9 first came from a `/code-review high` sub-run whose file list was not recorded; each was then checked against the code (result below).

## Findings

### C1-1 (low, CONFIRMED) A restored ANT bracket row never gets the loss-budget hard stop
`src/processes/order/bookkeeping.ts:3473` calls `capRestoredStop(trade)` before `trade.antOrderNo` (:3479) and `trade.strategy` (:3482) are assigned. State:
a restart restores an ANT bracket position whose stored stop is looser than the loss budget. Outcome: `stopLossPrice` is raised on screen, `hardStopPrice`
is not set (the `if (trade.antOrderNo)` branch is dead), the exit monitor registers the bracket watch-only, and no platform sell happens at the shown stop.
The strategy exclusion in `capRestoredStop` is also never applied at this point (`lossBudgetFor` already excludes strategy pseudo-users). Exposure is small:
manual ANT buys are no longer brackets (open item 184) and the budget applies to real users only.

### C1-2 (see CR3-C3) A GTT that fired during another sell is lost if its order is not COMPLETE
Verified from the Kite side; written up in `CR3-C3.md`.

### C1-3 (low, CONFIRMED) Booked partial quantity of a still-tracked order is subtracted from a shortfall twice
`src/processes/order/bookkeeping.ts:2575-2580`: `unbookedOwn` returns true for every id in `resting` without the `processedFillIds` / stored-key checks of the
other branch. An order that stays tracked after its partial fill was booked (see C6-1: Prism, Breeze, ANT partial paths) is listed in the trade book with
that quantity, so `x.shortfall` is reduced by lots the books already removed. Outcome: a sell made outside the platform of up to that quantity is hidden
until the order leaves the pending list.

### C1-4 (low, CONFIRMED) Some book/broker mismatches are classed 'already-resting' (no ALERT, no repair)
`src/processes/order/neverShortClass.ts:34-36`: `free <= 0 && ownResting > 0` returns `already-resting, real:false` without looking at `ownHeld`. State: the book
holds 130, the broker 65 (65 sold outside), a 65 sell of the owner rests; a second 65 sell is refused with no ALERT and `explainRefusal` (the repair trigger)
is skipped (`BrokerExecutor.ts:130`). On Kite the value passed as `ownResting` is the whole account's open sells (see CR3-C3), which widens it to other owners.

### C1-5 (low, CONFIRMED) `status reconcile` prints "RECONCILE OK" when brokers were not compared
`src/tools/reconcileRealized.ts:137,148,151`: an unavailable trade book `continue`s and an unreadable/untimed book returns no diffs; neither raises `total`, so
the last line is "RECONCILE OK: every contract agrees". With the platform logged out of every broker the report says OK.

### C1-6 (low, CONFIRMED, not reachable for platform trading) BANKNIFTY / stock tolerance is per unit, not per lot
`src/util/realizedReconcile.ts:55-59`: `lotSizeOfTsym` returns 1 for anything but NIFTY/SENSEX, so `tol = 1.5 x quantity` rupees. The platform trades
NIFTY/SENSEX only today; stock options (TopStock, disabled) would be affected.

### C1-7 (med, CONFIRMED, older than the range) A sync during a partly filled resting sell loses the rest of that order
`src/processes/order/bookkeeping.ts:2947-2970`: `readBrokerFills` sums the fills so far; for a still-tracked sell the new "live" branch calls `recordFill(ev)`,
which claims the order id with only the partial quantity. The poller's later booking of the completed order is dropped ("already processed"), and the EOD
repair skips it because `Sell|<key>` now exists in Mongo (`:2921`, `:2565`). Triggers: the parked-Sell re-read (`orderProcess.requestUnresolvedSellSync`,
intraday), `POST /sync`, the 15:45 sync. Outcome: position left open in the books for lots the broker sold; only a `realizedGap` / never-short line shows it.
Same class as C6-1.

### C1-8 (low, PLAUSIBLE) False `realizedGap` for ANT when a trade row has no fill time
`bookkeeping.ts:2993-2996`: untimed rows are left out of `todays`, only Breeze is skipped. Whether ANT ever omits the time is not verified (`reconcileRealized.ts`
does refuse an ANT book with untimed rows, so the two paths disagree).

### C1-9 (low, CONFIRMED) False gap in `status reconcile` for a contract with an open short leg
`src/tools/reconcileRealized.ts:94,117`: open lots come from `/strategyPnl?detail=1`, built from `stats.trades` (long rows only); the in-process check
(`collectRealizedMismatches`) includes `shortTrades`. Shorts come only from ButterflyStrategy.

## Checked, no defect found
`orderOwners.ts` (broker-scoped ledger, index migration order), `lockedSells.ts` (keys by broker+id), `mirror.ts` (`userPending`), `orderKey.ts`,
fill dedupe keys in `recordFill` / `recordShortFill`, reservation release by broker, parked-Sell persistence and restore.
