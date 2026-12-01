# CR3 summary - third-round full review (report only)

Date 2026-12-01. Range `52d6366..53e3d8e` (151 commits, includes 0637868). Findings: **high 1, medium 6, low 19**. All 17 chunks DONE (scope and limits
below). Nothing was changed but files under `docs/review/`. None of the numbered findings is listed in `open-review-items.md` ("Known" items are noted in
the chunk files). Paths are under `icici/src/` unless they start with `frontend/` or `.`. `npx tsc --noEmit -p .` passes; no test, process or broker call
was run, so "CONFIRMED" means confirmed by reading the code.

## Fixed 2026-12-01 (after this review)
C6-1, C5-1, C8-1, C9-1 / C10-1 and C11-2, on the user's request. C5-2 is fixed with C5-1 (the unsettled Breeze sell is on the pending list, persisted), and
the C1-3 partial paths no longer book a tracked sell. C1-7 (a sync booking part of a still-resting sell) is NOT fixed and now also applies to the sells the
C6-1 / C5-1 changes leave unbooked while they rest. The other findings are open. The fixes have not run live and have not been reviewed.

## High

**C6-1 (CONFIRMED) A partly booked order that stays tracked loses its later fills, and the next Prism square-off sells too little or nothing.**
Fills are deduped by `<broker>:<orderId>` (`processes/order/bookkeeping.ts:1383-1394`), but several paths book a partial under the order id and keep the
order on the poller (`processes/order/prismExecutor.ts:129-134`, added 2026-12-01 by 7ad22a6; `:297-317`; `breezeExecutor.ts:1182-1198`;
`kite/Kite.ts:579-586`; older `antExecutor.ts:937-955`). Prism sell 300, 200 fill, cancel fails: 200 booked, 100 open. Later fills are dropped. The next
stop / end-of-day square-off subtracts the cumulative 200 from the open 100 (`BrokerExecutor.ts:199`), returns a zero-quantity success
(`prismExecutor.ts:448-451`), the exit monitor drops its watch (`exitMonitor.ts:372-373`) and a LimitEntry leg stays `closing` for good
(`strategy/LimitEntryStrategy.ts:1234-1242`): 100 lots open and unprotected.

## Medium

**C8-1 (CONFIRMED) The combined profit limit is marked done although positions were not sold.** `processes/strategies/combinedMaxProfit.ts:85-87` sets
`locked: true` whatever the per-position results of `processes/order/lockProfits.ts:230-262` are. A broker that refuses or does not answer leaves its
positions open, every strategy disabled (no stop or end-of-day close) and no retry; only a log ALERT.

**C9-1 / C10-1 (CONFIRMED) An unknown root buy loses its persisted record.** `strategy/SimpleContinuousStrategy.ts:611-648`: the `finally` clears
`pendingRoot` after an `unknown` result. After a restart or reset a second root can be bought while the first may still fill. Same code in
ScaledHedged and ExperimentalScaled.

**C5-1 (CONFIRMED) Fills of an unsettled Breeze square-off sell are never booked.** `processes/order/breezeExecutor.ts:178-188` (0492860) deletes the
record once the order reads closed, or after cancelling it, without booking what it filled: the lots stay open in the books and later exits of them are
clamped or refused.

**C1-7 (CONFIRMED, older than the range) A sync during a partly filled resting sell loses the rest.** `processes/order/bookkeeping.ts:2947-2970` books the
partial under the order id; the completed fill is then ignored and the end-of-day repair skips it.

**C11-1 (CONFIRMED behaviour, may be intended) A failing stop-loss is retried up to 5 minutes apart** (was at most 60 s):
`processes/order/exitMonitor.ts:347`, `strategy/LimitEntryStrategy.ts:1198-1226`, `strategy/legExit.ts:82,125`, `strategy/LegManager.ts:268`. Please
confirm the cap is wanted for stops (open item 187: not reviewed).

**C6-2 (PLAUSIBLE) One bad order can delay other positions' exit retries.** `util/brokerRetry.ts:123-144`: two permanent-classified failures pause the
broker for every retrying key, one per 5 minutes; a twice-failed Breeze session check counts although the cause may be the network.

## Low

1. **C3-1** A GTT that fired during another sell, with its order still unfilled, is neither retried nor recorded as the platform's: it can rest beside the
   other sell (`processes/order/bookkeeping.ts:1756-1760`, `kiteExecutor.ts:1408-1413`). ALERTed once. CONFIRMED.
2. **C5-2** Only `squareOffOnBreeze` looks at the unsettled sell, which is held in memory only; other Breeze sells can duplicate it
   (`breezeExecutor.ts:1015-1022`). PLAUSIBLE.
3. **C10-2** ScaledHedged / ExperimentalScaled: a closed leg whose unknown hedge turns out cancelled is not retried until a reconcile
   (`strategy/ScaledHedgedStrategy.ts`, unknown branch / `settlePendingHedges`). CONFIRMED, older line.
4. **C11-3** RuleBased never retries a refused exit sell, even one tagged not placed (`strategy/RuleBasedStrategy.ts:105-111`). CONFIRMED, older.
5. **C11-2** `reset()` does not clear LegManager's sell back-off; the line landed in `rollDayIfNeeded` (`strategy/LegManager.ts:765`, `:1818-1856`). CONFIRMED.
6. **C1-3** A booked partial of a still-tracked order is subtracted from a trade-book shortfall twice, hiding an outside sell
   (`processes/order/bookkeeping.ts:2575-2580`). CONFIRMED.
7. **C1-4** A book / broker mismatch with an own sell resting is classed `already-resting`: no ALERT, no repair (`processes/order/neverShortClass.ts:34-36`,
   `kite/Kite.ts:422`). CONFIRMED.
8. **C1-1** A restored ANT bracket row never gets the loss-budget hard stop (`processes/order/bookkeeping.ts:3473` runs before `:3479`). CONFIRMED.
9. **C2-1** Restored-price seeding calls for quotes before the in-process handler is wired (`processes/orderProcess.ts:1450-1456`,
   `processes/tradingProcess.ts:18-21`). CONFIRMED for the first call.
10. **C7-1** The clicked `limitPrice` is not bounded server-side; a far-low price makes a huge quantity in many orders (`routes/trading.ts`
    `/order/buy-locked`, `processes/order/lockedEntry.ts:183-203`). CONFIRMED.
11. **C1-5** `status reconcile` prints OK when brokers were not compared (`tools/reconcileRealized.ts:137,148,151`). CONFIRMED.
12. **C1-9** False gap in `status reconcile` for an open short leg (`tools/reconcileRealized.ts:94,117`). CONFIRMED.
13. **C1-8** Possible false `realizedGap` for ANT rows without a fill time (`processes/order/bookkeeping.ts:2993-2996`). PLAUSIBLE.
14. **C1-6** Reconcile tolerance is per unit for BANKNIFTY / stocks (`util/realizedReconcile.ts:55-59`); not reachable today. CONFIRMED.
15. **C15-2** The page says positions are sized down by the loss limit; since 5657b2b the stop is tightened instead
    (`frontend/src/components/TradingFaq.tsx:22`, `FlashSettingsModal.tsx:83`). CONFIRMED.
16. **C15-1** The page cannot sell without a price younger than 30 s; no market exit (`frontend/src/components/PositionCard.tsx:62-74`). CONFIRMED,
    intended per the code comment.
17. **C13-1** The sign-in address limit trusts `cf-connecting-ip` (`routes/auth.ts:38`). PLAUSIBLE.
18. **C16-1** Three live strategy state files are tracked in git; restoring a same-day copy would forget later legs (`.gitignore:60-68`). CONFIRMED, older.
19. **C14-1** Orchestrator restart lists name deleted files and miss new modules (`orchestrator.ts:320-337`). CONFIRMED.

## CLAUDE.md rules and cleanups
No breach of a CLAUDE.md rule was found in the changed code (`enabled: false`, config block deletion, in-memory operator controls, axios use in ANT code).
Cleanup worth doing: C14-1.

## Uncommitted work
`config.yml` and `CLAUDE.md` read: every strategy disabled, no value wrong against the code (notes in `CR3-C16.md`). State files, as written about 12:40
today: Expiry-NIFTY-2 shows a filled Kite leg (1755 `NIFTY26D0125950CE`, GTT exit) and a resting Prism entry (910 `NIFTY01DEC26C25950`);
Experimental-Scaled-1 shows an open leg (130 `NIFTY26D0126000PE`) with a resting sell. Brokers were not queried; check them, the contracts expire today.

## Coverage
| Chunks | Scope | State |
|---|---|---|
| C1-C12 | order side, brokers, strategies, data / IPC / config | DONE |
| C13-C14 | server, routes, auth, employees, salary, mail | DONE |
| C15-C16 | frontend, scripts, config, worker, .claude files | DONE |
| C17 | tests | DONE, targeted |

Method: changed source was read as diffs, new files mostly in full, with callers and surrounding code where needed; one `/code-review high` sub-run (C1).

Not covered, and why:
- Deleted files (payout / invoice / welcome / upgrade code, templates, tools): removals; only leftover references were checked.
- `offerLetter.ts` letter wording, `employer.ts` constants, `App.css`, `frontend/frontEnd.md`: no trading or security behaviour.
- The 14 documentation files in the range, `data/`, `public/`, data masters, reports, `.claude/settings.local.json`: not code.
- Tests: only changed lines of modified tests, helpers, two safety tests and a resource-use search; most new test bodies were not read; none was run.
- Commit 5864008 (after 53e3d8e: redaction and `scripts/claude/purge-history-secrets.py`): outside the range.
- Frontend not built or run; nothing verified against a broker, Mongo or a live process.
