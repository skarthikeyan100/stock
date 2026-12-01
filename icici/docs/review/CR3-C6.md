# CR3 C6 - Prism executor, generic pending tracker, broker retry / order queue / fill-wait helpers

Status: DONE 2026-12-01. Read: `order/pendingOrderTracker.ts` (full), `order/prismExecutor.ts` (diff and sell / buy / cancel / square-off paths),
`order/pendingPrismLimitOrders.ts`, `order/pendingTrackers.ts`, `prism.ts`, `prism/RestAPI.ts`, `util/brokerRetry.ts` (full), `util/brokerOrderQueue.ts`,
`util/fillWait.ts`, `util/notPlaced.ts` (diffs).

## Findings

### C6-1 (high, CONFIRMED by code path) An order booked partially and kept on the pending list: later fills are dropped, and the next Prism square-off sells too little
`bookkeeping.recordFill` dedupes on `<broker>:<orderId>` (`order/bookkeeping.ts:1383-1394`), so one order id books once. Several paths book a partial fill
under the order id and leave the order on the poller:
- `order/prismExecutor.ts:129-134` (sell; added by 7ad22a6, 2026-12-01): books the partial, then `trackPendingPrismLimitOrder` with the remainder.
- `order/prismExecutor.ts:297-317` (buy, cancel failed): books the partial, stays tracked.
- `order/breezeExecutor.ts:1182-1198` (manual buy, "livePartial") and the Kite buy partial with a failed timeout cancel (`kite/Kite.ts:579-586`).
- `order/antExecutor.ts:937-955` (older than the range).

State for the Prism sell: sell 300, 200 fill, the cancel call fails. 200 are booked (open 100); the order is tracked with quantity 100.
1. Any later fill of that order is booked by the poller under the same id and dropped ("already processed"): the lots stay open in the books for good,
   and the EOD repair skips them because the key is already in Mongo (`bookkeeping.ts:2921`).
2. The next square-off (stop, EOD) calls `cancelRestingSellsAheadOfExit`; the cancel re-check reports the order's cumulative fill (200,
   `prismExecutor.ts:520-523`), which `BrokerExecutor.ts:199` subtracts from the open quantity although it is already booked:
   `min(100, 100, 100 - 200) < 0` -> "nothing left to sell" and a zero-quantity COMPLETE sell is returned (`prismExecutor.ts:448-451`). Nothing is
   sold. The in-app exit monitor treats it as done and drops its watch (`exitMonitor.ts:372-373`); a LimitEntry strategy leaves `leg.closing` true for
   ever (`strategy/LimitEntryStrategy.ts:1234-1242`), so the stop and the end-of-day close never run again. 100 lots stay open and unprotected.
   With 100 of 300 booked the same arithmetic sells 100 of the 200 open.
For the buys: the later-filled lots are held at the broker but absent from the books, with no target / stop and no exit.
The new test `src/test/prismUnsettledSell.test.ts` covers only a sell with nothing filled.

### C6-2 (med, PLAUSIBLE) A broker pause raised by one bad order delays other positions' exit retries by up to 5 minutes
`util/brokerRetry.ts:123-144`: two permanent-classified failures on a broker with no accepted order between them pause that broker for every
`BrokerRetry` in the process; `due()` then lets one waiting key through per 5 min (1 min only after the EOD close). The in-app stop retry
(`order/exitMonitor.ts:347`) and the strategy stop / close retries are held even when their own failure was a timeout. The permanent pattern includes
`InputException`, `invalid quantity|symbol`, and "session not active" - which `requireBreezeSession` also raises when the session check failed twice for a
network reason (`order/breezeExecutor.ts:155`, `breeze/Breeze.ts:427-454`). First attempts are not held and any accepted order lifts the pause. Open item
187 records the module as not reviewed.

## Known (open-review-items)
Item 35 (two booking flows in the tracker), 176(d) (a restart mid-wait books a buy without target / stop).

## Checked, no defect found
Tracker poll / cancel / silence ordering, `awaitBuy` untrack rules, quiet orders, stop-sell and lock marks persisted after the placement write, urgent
order lane limits, fill-wait timeouts against the IPC timeout, Prism ANT-quote fallback for exits, cover-order sell refusal.
