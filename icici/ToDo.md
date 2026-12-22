# ToDo

This file is a snapshot of pending/in-progress work, kept current by hand (there is no SessionEnd hook any more). It reflects current state, not a historical log. Resolved items are removed. Open code-review findings live in `open-review-items.md`; open bugs in `docs/status/bugs.md`.


## Open decisions / unfinished work

- **WeeklyMomentumStrategy (2026-12-12, guide `docs/guides/momentum-weekly.md`):** ships `enabled: false`. The equity delivery order fields for Kite, ANT, Breeze and Prism are not live-verified: before enabling, test each broker with one share and check its order book. `investment` is per broker; a stock above its share of it gets quantity 0.
- **First live check of service candles (2026-12-08).** HighLow and OptimizedTrade read candles only from the data service (`later/data`, port 4000), which must be running; not live-verified. Compare a few candles in the HighLow log with the chart, and see that a just-closed candle arrives within the 8 s wait.
- **No ANT bracket on manual buys (2026-11-27, item 184 in `open-review-items.md`; the server half loaded at the 2026-12-01 22:34 start):** the platform watches target / stop itself; no stop rests at AliceBlue. Not live-verified.
- **Trading page: one card after Buy, editable target / stop (2026-11-27, item 183 in `open-review-items.md`; the page is deployed, the server half loaded at the 2026-12-01 22:34 start):** not seen in a browser, not live-verified. First-live check: one card after a buy; Edit a stop, confirm it (and a Kite GTT) changes.
- **Broker tags and order error text on the trading page name a broker to admins only (2026-11-27, deployed):** not seen in a browser.
- **Trading page declutter (2026-11-27, item 181 in `open-review-items.md`):** success panels, button prices, Pending orders card, re-price, market selling and the square-off confirmation removed; not seen in a browser, not live-verified.

- **Breeze 429 (2026-11-24):** a proxy HTML 429 page is still not treated as not-placed (the rest of the second R01-R15 review is committed, a2c8f10 and later).
- **Test runner (2026-11-23).** `scripts/test-autoexit.js` ends tests kept alive only by the config watchers. Cleaner fix: `.unref()` `FSEventWrap` (`ConfigService.ts:230`) and `StatWatcher` (`config.ts:83`).
- **Automatic ANT contract-master refresh (2026-11-18).** `data/ant/{NFO,BFO,NSE}_contract.json` are only refreshed by running `scripts/download-all-masters.sh` (now in trader.md pre-market step 4). Decide whether to also refresh them at start-up in `AntContractMaster` like `KiteContractMaster.refreshAtStartup`. See `open-review-items.md`.
- **One config-driven sell strategy for the trailing exits (2026-11-16).** The BulkPcr hedge trail (`hedgeTrailDistance`, `TrailStop.ts`, inside `BulkPcrStrategy`) and the half-at-target + trail exit (`halfTrail.ts` + `LimitEntryStrategy.placeHalfTrailExit`, currently switched on by no strategy since MandW was removed) are two separate mechanisms. Cover both in `config.yml` as a single sell strategy (one block shape: target / stop / half fraction / trail distance) that any strategy can use, instead of per-strategy keys; then move BulkPcr and the `LimitEntryStrategy` family onto it.
- **Reconcile runs once per process.** It now runs at start-up (`strategiesProcess.startupReconcile`, retried until every broker can be read) but still only once per process lifetime. The `isPastMarketClose()` deferrals in `BulkPcrStrategy.reconcile()` assume "the next restart will pick this up", so an exit deferred past close can sit unprotected until a later restart. Decide on a periodic/scheduled reconcile trigger.
- **Rename `targetPrice` to `targetPoints` in the other strategy blocks, only where it is a points offset.** Done for `MomentumAtFixedTimeStrategy` only (2026-11-04). Still on `targetPrice`: `HourlyStrategy` (config + `cfg().targetPrice`), `GapStrategy` (`targetPoints: config.targetPrice`), `SentimentStrategy` (`getConfig().targetPrice`, offset). `TargetReachStrategy` and `RecommendationStrategy` use `targetPrice` as an absolute price trigger, so they must keep the name or get a different key. Check each one's meaning before renaming.
- **Armed-slot gate for BulkPcr entry.** `BulkPcrStrategy.enabled` persists in `config.yml` and arming writes `true`; a restart with it still `true` can enter on any tick in the 10:00-15:00 window with no slot. The entry gate should also require an armed slot for today.
- **`onOrderCancelled` margin-shortfall fast-fail** never fired during the 2026-10-21 duplicate-sell rejections: `notification.rejectReason` was empty although the raw broker message had `rejreason`. Find where the field is dropped between the order-notify stream and `BulkPcrStrategy.onOrderCancelled`. Also confirm REST `/orders/history` really returns `rejreason`/`remarks` (confirmed only on the WS push).
- **Audit other strategies for the "open position in broker+Mongo but no persisted state" reconcile gap**: `ContinuousStrategy.reconcile()`, `TopStockOptionsOpeningGapStrategy`, and any other strategy with its own recovery logic. A restart between "buy filled" and "exit placed" should pick the position up from `getOpenTrades`/Mongo `Trade` docs. (Butterfly/Hourly were covered by the 2026-10-26 fixes; the rest are not.)
- **`SupportResistanceStrategy` held-duration filter (407-651s)** was promoted on explicit instruction, ahead of the 5-days-of-data bar. 7 days of backtest data now exist: decide keep/adjust/widen.
- **`config.yml` `maxProfit: 100`** on both ContinuousStrategy and SupportResistanceStrategy is left over from a diagnostic backtest; decide the real intended value (both strategies are `enabled: false`).
- **tsc -w restarts all four processes** when only `src/strategy/ContinuousStrategy.ts` is edited, because `src/tools/ContinuousStrategyBacktest.ts` imports it and `src/tools/` is a shared watched dir. Decide: move the backtests out of `src/tools/` or accept the extra restarts.
- **`resolveUnconfirmedAntBuy`** re-implements `cancelOrderWithFillRecheck`'s logic and the `getOrderStatus`/`getFillPrice` poll loops duplicate retry structure; consolidate. Add tests for the resolver's partial/cancel branches (`antExecutorFillFallback.test.ts` covers only the no-fill path).
- **`enterPosition` timeout mismatch:** it can take ~120s (waitForFill 60s + getFillPrice 60s + resolver) but `ORDER_IPC_TIMEOUT_MS` defaults to 90s, so the strategy can time out while the executor is still running.
- **Fallback exit price** in BulkPcr's quote-fallback path is only alerted after 60s, not re-priced; re-pricing is a product decision.
- **Gap screener `0.5%`/`1%` columns** (`gap_screener_option_quote.csv`): blocked on a source for the option's intraday high. Test AliceBlue's historical-candle endpoint (`.../chart/history`) with this account's OAuth bearer token via a new `ANT.getHistoricalCandles` (own `axios.create()`); if it works, use it and backfill 2026-09-09; otherwise fall back to the stock's `1st15m High`/`Low`.
- **`coverOrderEnabled` (GapStrategy block)**: do not flip to `true` on a real account before live-testing `ANT.placeCoverOrder` (small quantity, market hours): response shape, whether `orderComplexity: 'CO'` is accepted, whether MARKET is rejected for CO (needs the LTP+1% limit workaround), and that `exitBracketOrder(orderNo, 'CO')` closes it.
- **`BreezeStream.ts`** and its `/breeze/connect` + `/breeze/stream` debug endpoint use the SDK's structured-params `subscribeFeeds` path, which throws because `stockScriptDictList` is never populated (`Breeze.ts` deliberately skips the SDK's `generateSession()`); `BreezeDataStream.ts` (the real path) uses the `stockToken` form. Low priority: fix or delete the debug endpoint.
- **Why `code-review` did not catch the 2026-10-27 BulkPcr/ContinuousStrategy collision, and what to change.** Two strategies traded the same Kite contracts (`NIFTY26OCT22750PE`, `22800CE`) on one account. A BulkPcr sell was booked to ContinuousStrategy's leg by `reconcileManualSells` (`kiteExecutor.ts`, matched fills by contract name, not order id), and a restart re-booked it under BulkPcr too; the next `/reconcile` over-restored a Kite put and sold ContinuousStrategy's 390 puts. Reasons the review missed it: (1) the 2026-10-26 full-project review (commits `8d53d62`, `5a9bb87`, `6edbf4e`, `189a6e8`; remaining items in `open-review-items.md`) DID cover `kiteExecutor.ts` and the bookkeeping, and none of its listed findings mention order-id vs contract-name attribution in `reconcileManualSells` (its only `kiteExecutor.ts` item is the copy-pasted Trade-building lambda). The function even carries a comment about "two rows for the same tsym (different users on this one Kite account)", so the multi-user case was considered but only half-handled: it stopped one sell being claimed twice per pass, not a sell being claimed by the wrong user. A function-by-function pass judges each piece against its own comment and does not ask what else can produce that fill; the repo does not show what that review examined for this function, so check the review's own output before assuming it was skipped; (2) every strategy and bookkeeping path was reviewed and tested for ONE strategy at a time, with a unique contract, so "two strategies, one contract, one broker account" was never exercised (`src/test/bookkeeping*.test.ts` all use a single user); (3) the bug needed a runtime ordering (the manual-sell poll winning against the owner's own fill poller, then a restart clearing the in-memory `processedFillIds`), which a diff read does not show; (4) today's fixes themselves (`bfb5fbd`, `1afcc80`, `e38a976`) were committed without a review pass, because the `monitor-bulkpcr` skill step says not to run `code-review` there and `monitor-continuous` copied that. Pending: run `code-review` on the four fixes plus the uncommitted order-id reconcile change (`fillNetting.ts`, `orderOwners.ts`, `bookkeeping.ts` `recordFill`/`restoreOpenTradesForTsym`); add an integration test with two users on one tsym/broker (partial sells, restart in the middle); give review runs on order/bookkeeping/reconcile changes an explicit checklist ("who else can touch this contract/order id?", "what survives a restart?"); decide whether the monitor skills should allow a review pass before a fix is committed during live trading; and add a startup guard that refuses to enable two strategies on the same index/expiry/broker unless their contracts are kept apart.
- **Breeze cover order / GTT for `RecommendationStrategy`** (kept as-is for now: Breeze uses a resting target sell + a tick-driven stop in the strategy; kite = GTT, ant = in-app exitMonitor). Neither `breezeconnect` 1.0.29 nor 1.0.31 has a GTT method, so it needs a raw signed `POST https://api.icicidirect.com/breezeapi/api/v1/gttorder` (as `Breeze.cancelOrder` does with `generateHeaders`). Open API questions, answer with a live 1-lot test: `gtt_type: "cover_oco"` is a fresh order + target + stoploss legs (the entry becomes part of the GTT, so fill tracking changes - like ANT's bracket entry); no documented post-fill two-sell OCO; the modify sample says `"ocox"` but the table says `"cover_oco"`; all legs must be LIMIT. Then add `Breeze.placeGtt` and a breeze branch in `src/processes/order/attachProtection.ts` (or a Breeze bracket entry). Also in `open-review-items.md` #61.


## 2026-12-16 carry-over

- **`grid: true` is set on every SimpleContinuous variant block (7 blocks, all `enabled: false`); the grid code loads at the next `npm run processes`.** First live day 2026-12-17: watch the first grid level end to end (item 234 in `open-review-items.md`). Enable SimpleContinuous and AddOnStop for Kite and Breeze after login, sync and status.
- **Max-profit latch persistence** (item 236) is unverified.
- **Prism book quote path for Breeze:** `prismBook.ts` is untracked; confirm the log shows `Breeze quote source ... prism ticks` more often than `ANT REST`.
- **Uncommitted code from 2026-12-16** (`prismBook.ts`, AddOnStop add-leg fix, pending-price card, Breeze logging, Kite sell fix, grid) is in the working tree, not committed: commit by path when the user says so.


## 2026-12-17 carry-over

- **Resting target sell at buy fill for web buys** (Kite and Breeze, item 240): user's main concern, awaiting the go-ahead.
- **Tomorrow:** all strategies are disabled; after login, sync and status enable SimpleContinuous and DoubledOnceSimpleContinuous on kite and breeze if wanted (initialQuantity 65, target 10, stop 10, completeStop 50).
- **Uncommitted:** today's fixes (cost basis, overnight carry, SENSEX change, Kite exit speed, scripts, trader.md commands) are in the working tree with earlier uncommitted work; commit by path when the user asks.

## Live verification still pending (code is committed and `tsc`-clean)

- **Prism option quote guard (2026-11-19):** `Prism.getStockOptionQuote` now rejects a GetQuotes reply whose `tsym` is not the requested contract (or lp outside its circuit band) with one retry, then throws; `_placeOrderWithForce` refuses a price above half the strike. Root cause of the 10:00 index-price orders (two NFO GetQuotes replies came back as the NIFTY index quote) is not visible in the log because the request token is redacted; after the next trading-process restart watch for `[Prism.getStockOptionQuote] attempt N rejected` to see how often the broker replies with the wrong instrument.
- **Per-broker order queue (2026-11-18):** after the next trading-process restart, fire two orders on one broker at once (e.g. a max-profit trip over several legs, or two Breeze strategies on one tick) and confirm in the log that the broker calls are at least 1 s apart, one at a time, and that no 429 appears; see `open-review-items.md` for the limits.
- **ContinuousStrategy on ANT and Breeze** (instances `ContinuousStrategy-ANT`/`-Breeze`, created by adding the broker to `brokers:` of the single Continuous block): live dry-run (`dryRun: true`) per broker; ANT-specific: `placeLimitBuyBare` with `broker: ant` (root refill) books its fill under the owning user via `pollPendingAntLimitOrders`, `[HEDGE_UNCONFIRMED]` sets `manualReview` and blocks new buys, `pickContract` picks the same strikes as Kite. Do not run an instance on the same broker as `BulkPcr-NIFTY` until the order-id reconcile change is committed and verified.
- **Breeze:** a partial-fill square-off on a small position (bookkeeping ends with the correct remaining quantity; `squareOffOnBreeze` retry-for-remainder loop; `getBreezeOrderFillInfo` rejected-status gating). Also confirm `BreezeOrderNotifyStream` order-id mapping (a 2026-09-18 live buy fell back to REST polling after a 30s push miss) and a target/SL/max-profit trip driven off the Breeze tick feed.
- **ANT:** `AntOrderNotifyStream` assumptions (`brokerOrderId` equals the push's `norenordno`, heartbeat keeps the socket past ~5 min, fill-price field is `flprc`); `AntDataStream` reconnect-with-backoff (needs a forced socket drop; `ss -K` needs root).
- **Limit-sell exits (2026-09-22):** a restart while a limit sell is resting does not double-sell (`bulkPcrStrategyState` + `reconcile()` `'selling'` branch); the drawdown/expiry force-close cancels a resting sell before its market-style square-off (`cancelAnyRestingLimitSell`); ANT/Breeze limit-sell paths (`placeLimitSellBareOnAnt`, `getOrderStatus`, `pendingAntLimitOrders.ts`).
- **Expiry-day auto-squareoff** (Tuesday >= 15:15, `orderProcess.ts`): dry-run with a small real position by temporarily lowering the day/time gate, then revert.
- **exitMonitor:** `reconcileFromTrades` with a real target/SL-bearing restored trade and a restored ANT bracket/cover trade (watch-only inference via `antOrderNo`/`prismCoverOrderNo`); watch-only mode on a `useGTT=true` manual buy (no `exitMonitor triggering squareoff` line); `ContinuousStrategy` root-refill drift-cancel (`checkRefillDrift` -> `Kite.cancelOrder`) on a real drift; Kite `getFillPrice` auto-cancel on a real fill timeout.
- **Per-user overrides:** a real manual buy with `allottedCapital` and per-user `targetPoints`/`stopLossPoints` set, confirming the resolved values reach `finalizeEntry`; a `ContinuousStrategy` T1 entry showing the per-user allotted-capital skip logs.
- **Lineage:** `legLineage` writes and `reconcile()` two-pass resolution against a real hedge spawn plus restart (check no `reconcile: lineage parent not found` for a leg that should resolve).
- **Auth:** one request from an external client (or via the Cloudflare domain) with no session cookie and a forged `X-User-Id` returns 401; one real Google sign-in round trip; `/broker/ant/positions` and `/broker/prism/positions` against real sessions.
- **Prism (legacy, low priority):** cover-order flow (`product_type: 'H'`, `blprc` as absolute price, `exit_order(orderno,'H')`), `getPositions` field names, and the fact that Prism `hasValidSession()` always returns `true`.
- **`SupportResistanceStrategy`** self-monitored mode: live smoke test with a small quantity before enabling it (`supportResistanceStrategy.enabled` is `false`).
- **Frontend manual pass** in a browser (`npm run dev`): admin Trades/Payments tabs, square-off confirm+error, Allotted Capital and Target/Stop-Loss Pts columns, new leg-manager fields, SSE reconnect after a backend restart, and the 2026-10-26 changes (explicit Save for config, POST-based actions, one-sided target/SL).


## Forecasting contractor portal (added 2026-11-15)

- Regulation: users must not use the trading API directly; our own strategies may. Keep contractor roles fenced from all order/position endpoints.
- Tax implications and tax work (TDS, GST, rates, quarterly export, invoice tax fields): discuss and build next; agreements' section 8 untouched until then.
- Review trail: `docs/specs/SPEC-forecast-contractor-portal-v2.md` and `docs/specs/SPEC-differences.md` are with the other reviewer; open items are in section 4 of the differences file.
- Business agreement v1.1 (and Individual section 3/5 wording) redline needs approval before PDFs are regenerated.
- NSE holiday list upkeep (`forecast.holidays`) and SEBI Registration No. verification process.
- Frontend cleanup left on purpose: `TermsAndConditionsPage.tsx` and `PrivacyPolicyPage.tsx` are no longer routed (the old trading-platform wording) but carry uncommitted edits of yours, so they were not deleted; `DemoTradingContext.tsx`, `demo/demoFeed.ts`, `public/demo-ticks.txt`, `DemoHelpTip` stay because `OrderEntry`/`PositionCard` (admin trading) still import them. Delete when convenient.
- Forecast engine: orders are OFF (`forecast.orders.enabled: false`). Before switching them on: check the ANT depth feed delivers `tbq`/`tsq` for the NIFTY future (the engine subscribes to it), set `forecast.holidays`, fees (`forecast.fees`), `noNewAfter`, `maxOpenPositions`, `dailyLossLimit`; the 15:15 expiry-day square-off of forecast positions is NOT built (strategies close at `settings.eodCloseTime`).
- Fee statements are gross-only in `contractorStatements`; Mark PAID / approve are locked for real contractors until `forecast.taxPhaseComplete: true` (set it when the tax work is done). PDF statements are not built (CSV only); invoice taxable-value / GST fields wait for the tax phase.
- Run `npm run contractor-email -- --dry-run` after the first trading day to check the daily email; the welcome email is sent at acceptance.


## Two strategies on one Breeze contract (2026-11-18)

- Open (117): a fill delivered while a strategy is disabled is not in its realizedPnl (ScaledHedged-Breeze L5, +650); the trader decides.


## status net vs status discrepancy (2026-11-23)

- Optional, when the user agrees: `node scripts/repair-closed-trades.js` (dry run) then `node scripts/repair-closed-trades.js --apply` corrects today's 5 already-written rows (ant +50.70, prism -2.60, breeze -1.95); restart the order process afterwards so its in-memory rows match Mongo.


## Live checks carried over from TODO.md (2026-08)

- **`scripts/login.sh` live OTP run for all 3 brokers:** the ANT, Kite and Breeze OTP-step selectors are found by a generic OTP-field match and are not confirmed; confirm the session files get written and `order`/`data` pick them up.
- **ANT connect after login:** `/ant/callback` only writes `.ant_session.json`; `data` picks up a later fresh login only through `/ant/connect` (reconnect command). Test it explicitly after a fresh `/ant/login`.
- **GoodMorningStrategy** live end-to-end trading-day test through `OrderClient` -> `order` -> Zerodha (buy + GTT), including the 30-minute retry window (`RETRY_MINUTES`, capped at 14:45) and a `GoodMorningStrategy.ts` edit taking effect without a restart.
- **Never exercised live:** a small real order through `manualBuy`/`buyIndex` with the GTT `trigger_id` captured; `/prism/settarget` modifying that GTT; `/positionstream` push on a real fill/close; `data` auto-reconnect after a forced websocket drop; `/niftystream` and `/optionstream` ticks in market hours; `userToken.txt` path when `npm run processes` runs from a non-repo cwd; GridFS document upload/download; `/strategies?enable=` on the next tick and `/strategies/:type/reset`; Kite OAuth login picking up a fresh token via `reloadSession`.


## All strategies (carried over from pending.md, 2026-11-16)

- **One broker rule for every strategy.** A block with `brokers: [...]` is ONE strategy and each broker in it acts independently (own cycle, legs, state, latch, retries, refusals; `quantity` / `maxInvestment` per broker). Today ten types handle the list inside one strategy (BulkPcr, BulkPcrAutoStart, Hourly, Butterfly, TopStock, Recommendation, NiftyChange, MomentumAtFixedTime, NextWeek, Breakout, GammaBurst) and the rest (Continuous, SupportResistance, Sentiment, RateOfChange, Gap, RuleBased, GoodMorning*, TargetReach) are expanded in memory into one instance per broker (`<id>`, `<id>-ANT`, `<id>-Breeze`). Steps: (1) use the per-broker scope of `LimitEntryStrategy.startCycle(..., [broker])` as the model and move NiftyChange, MomentumAtFixedTime, NextWeek, Breakout, Recommendation and GammaBurst to per-broker cycle keys and state; (2) decide whether the expanded types keep per-broker instances or fold into one (keep the `-ANT` / `-Breeze` ids and state files working if kept); (3) add one test per strategy that two brokers diverge independently.
- **Every strategy can use halfTrail.** `halfTrail.ts` plus the shared engine in `LimitEntryStrategy` (switched on by `trailDistance`) is enabled by no strategy today. Make it available to every strategy that exits on a target, configured like `target` / `stopLoss` (block value, else `settings.trailDistance`; absent = off; not engaged with fewer than 2 lots): (1) NextWeek, Breakout, NiftyChange, MomentumAtFixedTime, Recommendation, GammaBurst (read the key in `trailDistance()` plus a validator rule); (2) strategies with their own exit code (Continuous, SupportResistance, SimpleContinuous, ScaledHedged, Hourly, Butterfly, TopStock, BulkPcr, legacy) need the engine adapted, each with its own partial-fill / chunked-order / restart check; (3) decided per leg, so independent across brokers; (4) add the option to the existing backtest tools first. Related to the "one config-driven sell strategy" item above.


## Loaded by the 2026-11-27 start, live verification pending (details in git history and `open-review-items.md`)

- Trading page: buy / square-off at the clicked price, NIFTY / SENSEX switch
- dist/ left stale by `tsc -w`
- SimpleContinuous stop-loss add (166d3ef) reverted on the user's instruction
- Recommendation: no 5-minute entry cancel, still-pending ALERT instead
- False max-profit trip above a resting sell; status script resting-sell column
- Unconfirmed ANT / Prism entry buy stays on the pending poller; two stale suite failures fixed
- ANT flat account EC920 + day-rollover alerts
- Option tick history `tickHistory`
- Lost follow-up of a closed chain leg + sync-booked resting sell not delivered
- Composite order key `<broker>:<orderId>` + same-day books proof
- Fill dedupe scoped by broker
- Missed stop-loss sell fill / outside-close without P&L
- Per-trade loss budget is an exit, not a size cap
- SimpleContinuous pending hedge record
- False 'hedge buy may be live' latch fix
- Real-only `/strategyPnl`
- Lock-profits restart reconcile
- ExpiryStrategy
- Paper limit buy rests
- RecommendationStrategy `entryTolerance`
- RecommendationStrategy `repeat` / `reverse`
- RecommendationStrategy rebase to fill
- MAX PROFIT trip double sell (2026-11-23): SimpleContinuous / ScaledHedged lockProfitOnLeg no longer cancel-and-replace a resting trip sell whose fill the order side already holds as sold (see ...
- ScaledHedged reset opens root gate (2026-11-23): ScaledHedgedStrategy.reset() re-opens the one-root gate like SimpleContinuous (see open-review-items.md 129)
- Prism trade book (2026-11-23): GET /broker/prism/trades now reads Shoonya /TradeBook (RestAPI.get_tradebook, Prism.getTrades) and fails with 500 instead of returning [] (see ...
- ExpiryStrategy maxProfit 20000 (2026-11-23): Block-level rupee `maxProfit` on ExpiryStrategy is now honoured by the global max-profit monitor (see open-review-items.md 132)
- Paper broker endpoints (2026-11-23): /broker/paper/positions and /trades now read the live paper book over the order IPC ('paperBook'), 500 on a failed read (see open-review-items.md 133)
- Orders priced at the best bid / best offer (2026-11-23): Orders intended as market / LTP orders are priced by one central order-process function (src/processes/order/orderPrice.ts, request `getOrderPrice`): ...
- Fill double-booking and top-up retry storm (2026-11-23): bookkeeping stores a copy of a Buy/SellToOpen fill as the aggregate row (a later same-instant fill no longer inflates the earlier fill's quantity ...
- Breeze cancelled-order terminal fix
- NEVER-SHORT guard, same-contract / GTT root cause

## 2026-12-18 carry-over

- **Enable tomorrow after login, sync and status:** every strategy block is `enabled: false` (SimpleContinuousStrategy disabled 12:44, Doubled/ModifiedDoubled/AddOnStop at 15:30). `trailPoints: 6` is set on Simple, Doubled, ModifiedDoubled and AddOnStop; SimpleContinuousStrategy `initialQuantity` is 260 (maxInvestment per broker still 100000, one 260 leg is about 32,500).
- **First live check next session:** AddOnStop per-step adds at best bid and the 60 s hedge buy rule (items 242, 243 in `open-review-items.md`).
- **Not run:** `src/test/addOnStopSimpleContinuous.test.ts` was rewritten and not run.
- **Reconcile the user's net figure** (40,267 at about 12:50 vs platform 31,040.75 at close; `status net` at close 31,044.00).
