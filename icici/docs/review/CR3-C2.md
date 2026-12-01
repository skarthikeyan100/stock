# CR3 C2 - order process core: dispatch, executor base, chunked orders, protection, exits, paper, stop sells

Status: DONE 2026-12-01. Read: `orderProcess.ts` (full diff), `BrokerExecutor.ts`, `chunkedOrder.ts`, `attachProtection.ts` (full file),
`entryExits.ts`, `exitMonitor.ts`, `stopSell.ts`, `waitedBuys.ts`, `priceBook.ts` (full), `paperExecutor.ts`, `brokerExecutors.ts`,
`ipc/orderProtocol.ts` (diffs), `processes/lockAllProfits.ts`.

## Findings

### C2-1 (low, CONFIRMED for the first call) The restored-price seeding runs before the trading process can answer its quote call
`orderProcess.ts:1450-1456` starts `seedRestoredPrices()` inside the startup restore. It asks `markPrices` -> `OrderClient.getInstance().getOptionLtp`,
but the merged process wires the in-process handler only after `startOrderProcess()` returns (`processes/tradingProcess.ts:18-21`), and no strategy ticks
exist yet. The first live quote (and each one made before the wiring) is rejected "Not connected to order process" and swallowed
(`strategies/markPrice.ts:52-61`), so those rows keep their cost as the last price - what 4f9edfb set out to fix. With one or two restored positions the
seeding does nothing. It is also not retried.

## The latest commits, checked
- `attachProtection` now stores the levels for every user and `cancelProtection` removes them (except calculated-stop users). All callers of
  `cancelProtection` are strategies; the ones that re-protect call `attachProtection` again, which sets and stores fresh levels; nothing reads the cleared
  levels in between; the GTT-restore sweep skips a row without levels. No defect found.
- Prism / Breeze unsettled-sell guards: see C6-1 and C5-1.
- Settings-key validation: see CR3-C12.

## Cross-references
C6-1 (`emptyExitTrade` makes the exit monitor drop its watch), C6-2 (exit retry held by a broker pause).

## Known (open-review-items)
Items 41, 176, 186 (calculated-stop resting sell not reviewed live), 188.

## Checked, no defect found
Lock-profits entry refuses while a strategy is enabled (FrontendStrategy excluded); drawdown breach cancels resting and waited buys; loss-budget hard stop
on watch-only entries; calculated-stop sell is idempotent, marked before the next chunk, re-placed after a broker cancel; exit retry keys; waited-buy
sweep; per-broker chunk throttle; cancel re-check leaving an unconfirmed order tracked; entry-exit fill/cancel ordering.
