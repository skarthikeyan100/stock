# CR3 C8 - strategies-process monitors: global / combined max profit, marks, order client, latches, trip helpers

Status: DONE 2026-12-01. Read: `combinedMaxProfit.ts`, `globalMaxProfit.ts`, `markPrice.ts`, `restingMarks.ts`, `duplicateFill.ts` (full);
diffs of `strategiesProcess.ts`, `OrderClient.ts`, `globalMaxProfitLatch.ts`, `effectiveMaxProfit.ts`, `maxProfitLock.ts`, `finiteGuard.ts`,
`PnlStop.ts`, `resetTrip.ts`.

## Findings

### C8-1 (med, CONFIRMED) A combined-limit trip is marked done even when positions were not locked, leaving them open with every strategy disabled
`processes/strategies/combinedMaxProfit.ts:85-87` sets `locked: true` whenever `disableAllAndLockProfits` returns, without looking at
`res.lock.positions`. `order/lockProfits.ts:230-262` returns normally with `status: 'failed' | 'partial'` for a contract with no tick in 30 s, a refused or
rate-limited sell, an ANT bracket row, or a broker that did not answer (at most one retry, by design). State: `settings.combinedMaxProfit` trips, one
broker refuses its sells. Outcome: that broker's positions stay open, their strategies are disabled (no stop, hedge or end-of-day close runs), nothing
retries because the latch says locked, and the only notice is the log ALERT. The documented retry covers only a call that threw.

## Checked, no defect found
Latch written before anything is sold; legacy latch name honoured; resting-sell cap read before the snapshot; unusable prices kept out of totals;
trip sell never moved lower, stop sells left alone; release after 10 flat minutes with baseline; re-enable reconcile blocks ticks until loaded; fill
de-duplication keyed by broker; buy request timeouts outlast the 5-minute fill wait; new read-only request types in the reconcile allow-list.

## Known (open-review-items)
Items 152, 182.
