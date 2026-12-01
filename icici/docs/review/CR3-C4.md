# CR3 C4 - ANT executor, client, contract master, ANT pending tracker

Status: DONE 2026-12-01. Diffs of `order/antExecutor.ts`, `ant/ANT.ts`, `ant/AntContractMaster.ts`, `order/pendingAntLimitOrders.ts` read in full.

## Findings
No new defect found in the changed code.

## Cross-references
- C6-1: `order/antExecutor.ts:937-955` (older than the range) books the trade-book quantity under the order id and re-tracks the order "to book the
  rest"; the later booking is dropped by the order-id dedupe.
- C2-1 applies to ANT positions restored at startup.

## Checked
Buy fill wait (push, then REST polling to the 5-minute deadline) and cancel / trade-book settlement after it; unconfirmed plain buys left on the pending
poller, bracket / cover parents excluded; manual ANT buys no longer brackets with the latest levels on the open row; limit sell refused beside a bracket;
buy-to-close settlement; empty-positions envelope (EC920 / EC926) only; modify-order request.
