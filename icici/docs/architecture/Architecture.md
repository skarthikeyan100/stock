# Process Architecture

Kept out of `CLAUDE.md` on purpose (that file is loaded on every prompt). Read this when touching `src/orchestrator.ts`, `src/processes/*`, or when proposing to merge/split processes.

## Overview

`npm run processes` runs `tsc -w` and `dist/orchestrator.js` side by side (`package.json`). The orchestrator spawns four sibling processes, wires their stdio, and restarts **only the child whose compiled output changed**. The orchestrator itself is never restarted by `tsc -w`, so a save never tears down every child at once. That is the point of the split. Logs go to `logs/orchestrator-YYYY-MM-DD.log` (per day, append-only across restarts; `orchestrator.log` is a symlink to today's file) via `scripts/orchestrator-log.sh`.

## Crash respawner give-up policy

(`src/orchestratorPolicy.ts`, decided by the user 2026-11-24.) The orchestrator respawns a crashed child, but gives up on it after repeated quick crashes or failed spawns: **10** for the other roles (`data`, `frontend`), **2** for `trading`. `trading` is deliberately strict so it does not retry continuously while it keeps being rejected or crashing. This means two early failures in a row (for example Mongo or a broker unreachable at startup) leave `trading` down for the day: no strategies or orders run until a code change (which resets the counters) or an orchestrator restart. An ALERT line is logged to the orchestrator log when it gives up. Raise `MAX_QUICK_CRASHES_TRADING` if a longer retry window is wanted.

## Broker naming

Exactly four real brokers are supported, plus the internal `paper` broker (2026-11-17: in-memory fills for strategies only, nothing in Mongo, no login; `src/processes/order/paperExecutor.ts`, see `docs/guides/strategies.md`). Use only the canonical name in code, config, Mongo, API, UI and docs.

| Use | Never use |
|---|---|
| `ant` | AliceBlue, Alice Blue |
| `kite` | Zerodha |
| `breeze` | ICICI, ICICI Direct (as a broker name) |
| `prism` | Shoonya |
| `paper` | (none: not a real broker) |

Legacy names are accepted on read only, through `normalizeBrokerName()` in `src/util/brokerName.ts`
(config lists, user settings, IPC and API parameters). Writers always emit the canonical name.
`config.yml` may still say `zerodha`; it is normalised on load. One-off Mongo migration:
`node scripts/migrate-broker-names.js` (idempotent, `--dry-run` supported). External names that keep
the vendor spelling: the `kiteconnect` package and its fields, `api.kite.trade`, `zerodha.com` URLs.

## Processes

Three processes since 2026-10-29 (review decision 2 merged `order` and `strategies`; decisions 3 and 4 keep `frontend` and `data` apart).

| Process | Entry | Owns |
|---|---|---|
| `data` | `src/processes/dataProcess.ts` | The tick feed: the Prism capture's local tick socket (`~/later/data`, `/tmp/prism-ticks.sock`) via `src/prism/CaptureFeed.ts` and `PrismDataStream` (every tick for every broker; ANT and Breeze do orders and order notifications only; `ALERT: no NIFTY tick` after 10 s of silence in 09:15-15:30). Serves ticks, and takes subscribe / unsubscribe / reconnect commands, on `DATA_IPC_SOCKET` (default `/tmp/icici-data.sock`, `DataServer`). **Never restarted automatically** (decision 5): a crash raises an alert and an operator restarts the run outside market hours. Also asks the Prism capture (`~/later/data`) to record each subscribed contract (`data/PrismSubscribe`); its ticks are discarded. |
| `trading` | `src/processes/tradingProcess.ts` | `order` + `strategies` in one process. Order side (`orderProcess.ts`): the only code that places, cancels and exits broker orders (ANT, Kite, Breeze, Prism executors in `processes/order/`), per-user bookkeeping and P&L, chunked orders, pending limit orders, order-notify streams, `exitMonitor.ts`. Strategy side (`strategiesProcess.ts`): strategy logic (`src/strategy/`), tick routing (`tokenRouter`), candle / stats builders. Strategies call the order side in-process (`OrderClient.useLocalServer`); it still serves `ORDER_IPC_SOCKET` and `STRATEGIES_IPC_SOCKET` for `frontend`. On start it restores open positions from Mongo alone (no broker read, no login) and then every strategy's state (`startupReconcile`, `Strategy.stateLoaded`); a reconcile never places an order (`OrderClient.withNoOrders`). Mongo is kept equal to the brokers by the end-of-day sync (15:45, `settings.eodReconcileTime`) and `npm run sync`. |
| `frontend` | `src/server.ts` (`dist/server.js`) | Express REST + SSE API, auth, OAuth callbacks, config endpoints, serves the static React bundle from `public/`. Relays to `trading` over its two sockets and takes ticks from `data`. |

`orderProcess.ts` and `strategiesProcess.ts` still start standalone (`node dist/processes/orderProcess.js`) for debugging the old two-process topology; the orchestrator does not use that.

## Wiring

```
   data  ── DATA_IPC_SOCKET ──►  trading   (ticks in; subscribe / unsubscribe out, via ipc/DataLink)
                          └───►  frontend  (ticks in; reconnect out)

   frontend ──► trading   ORDER_IPC_SOCKET, STRATEGIES_IPC_SOCKET
```

Subscriptions are reference-counted twice: per owner inside a process (`DataLink`: the strategy router and the exit monitor) and per client inside `data` (`DataServer`: a token stays subscribed while any client holds it, and a client's holds are released when its connection closes). A client replays what it holds whenever it (re)connects, so a restarted `data` needs no resync step. Protocol helpers live in `src/ipc/` (`jsonLines.ts`, `orderProtocol.ts`, `strategiesProtocol.ts`, `dataProtocol.ts`, `DataLink.ts`, `feedSource.ts`).

## Why they are separate

- **`data` apart from `trading`.** `data` holds the tick feed (the Prism capture socket). A `trading` restart, which is routine in dev, never drops the feed, and a feed crash never takes order execution with it.
- **`frontend` apart from `trading`.** It holds the Express API, OAuth callbacks, salaries, KYC and OCR, the most change-prone code. A UI or salary bug, or a restart of it, cannot stop trading.
- **Orders and strategies together.** One startup sequence (preflight, restore from Mongo, then ticks) and plain in-process calls instead of an IPC hop. The old reason for the split, "a strategy restart must not orphan an in-flight order", is now covered by the startup restore (open positions rebuilt from Mongo, then each strategy's no-order `reconcile()`) rather than by a process boundary, so restarting `trading` with open positions still needs care. The restore skips expired contracts and unknown contracts whose stored Buys are all sold; only a contract the master does not know that still has open lots raises an ALERT.
- **Network quirks are scoped per process.** Kite and ANT allow only IPv4 for order placement; Breeze's registered static IP is the IPv6 address. Forcing IPv4 process-wide broke Breeze (tried 2026-09-25), so `installIpv4OnlyHostOverride()` (`processes/order/kiteDns.ts`) is applied only in `trading` and `data`, only for specific hostnames.

## Restart matrix

Each child watches its own entry/dir plus shared dirs under `dist/` (`HOT_RESTART=false` disables all of this). Debounce 300 ms. `data` is not watched at all.

| Child restarts when these change | Effect of the restart |
|---|---|
| `trading`: `processes/order`, `orderProcess.js`, `strategy`, `processes/strategies`, `strategiesProcess.js`, `tradingProcess.js`, `ant`, `kite`, `breeze`, `model`, `util`, `prism`, `tools`, `ipc`, `lib` | Order-notify streams, exit monitor and all strategy state restart; the startup reconcile rebuilds legs from the brokers' open positions. Per-user `sessionPnL` resets to 0 (not resynced from Mongo, see `docs/archive/analysis/Analysis.md`). **Avoid with open positions.** |
| `frontend`: `server.js`, `ant`, `kite`, `breeze`, `model`, `util`, `prism`, `tools`, `ipc`, `middleware`, `lib` | API and SSE clients reconnect. Broker connections untouched. |

Shared dirs (`ant`, `model`, `util`, `prism`, `tools`, `ipc`) restart `trading` and `frontend` together. Edit them with that in mind.

## Gotchas

- **stdout/stderr are plain logs** in every process now (the stdout tick pipes and the `console.log = console.error` redirects are gone). Ticks and feed commands only travel over the sockets above.
- **Frontend has two meanings.** The React app (`frontend/src/`) builds into `public/` with `cd frontend && npm run build` and needs no process restart. The `frontend` *process* is `server.ts`; backend edits there do need a restart.
- `npm run server` starts only the frontend-equivalent process. It cannot exercise orders or streaming.
- **Prism can answer an option quote with the NIFTY index quote** (2026-11-19, 2026-12-01). `getStockOptionQuote` refuses a reply for another instrument; a Prism exit that has no usable Prism quote is priced from ANT's quote of the same contract (best bid, `prismExecutor.sellContract`).

## Decision record: merging into fewer processes (2026-10-25, superseded 2026-10-29)

Superseded: on 2026-10-29 the user decided `order` and `strategies` merge into `trading`, `frontend` and `data` stay separate. The 2026-10-25 record follows for the reasoning behind keeping those two apart.


Proposal: two processes, `strategies` and "others". Rejected as stated, because `frontend` would share a process with `data` and `order`, so every `server.ts` / route edit would drop the broker WebSockets and order monitors.

| Option | Verdict |
|---|---|
| Keep four processes | **Recommended.** IPC code already exists and works. |
| Three: `strategies`, `frontend`, `core` (data + order) | Possible. Removes the data-to-order subscribe hop, but ties tick-feed restarts to order-code edits and needs the IPv4/Breeze IP handling re-checked. |
| Two: `strategies` + everything else | Only viable if `server.ts` is rarely edited during market hours, or its hot-restart is turned off. |

Revisit if the IPC layer becomes a real maintenance or latency problem.


## Research portal (2026-11-16)

Where the portal's code runs, so a restart or a hot-restart is predictable:

| Piece | Process | Notes |
|---|---|---|
| Invites, acceptance, `/owner/*`, `/contractor/*`, `/recommendations`, `/forecast`, statements, the contractor guard | `frontend` (`server.ts`) | Editing these restarts `frontend` only. The guard (`src/contractors/guard.ts`) is an `app.use` before every route and acts only on `role: 'contractor'`. |
| Forecast engine (`src/forecast/engine.ts`): latest NIFTY, 1-minute candles, the 1-per-second tick store, the future's depth, both filters, scoring every 30 s | `frontend` | It reads the same ticks as the SSE streams (`DataLink.onTick`) and asks `data` for the NIFTY future's depth feed (`subscribeDepth`). Not in `trading`, so a trading restart does not lose it; a `frontend` restart rebuilds the candles from the stored ticks. |
| Orders | `trading` (order process, the same `manualBuy` as Search & Buy) | No strategy block is involved (the per-contractor `Recommendation-S..`/`Forecast-S..` slot pool was removed 2026-11-16). An approved recommendation, or a Beginner forecast that passed both filters, is placed as a normal user order under the contractor's own user id (their email): `src/contractors/order.ts` -> `manualBuy` a recommendation rests as a limit buy at the recommended price with its target/stop attached on the fill (`order/entryExits.ts`), a forecast buys at once; sized from `forecast.orders.maxInvestment` (`bookkeeping.resolveContractorQuantity`); the admin mirrors contractors like any user. |
| `data` | additive only | `PrismDataStream.onFutTick` also carries `tbq`/`tsq` on the `fut` tick when the depth feed is subscribed. Nothing else reads them. |

Data flow of a Beginner forecast: `POST /forecast` -> record (write-once) -> both filters -> `decisions` row -> (only if `forecast.orders.enabled`) arm the slot block -> `RecommendationStrategy` places the order. Nothing in the response tells the contractor whether or how it was used. An Advanced recommendation waits as PENDING until the owner approves it on `/console` (persistent pop-up), which arms the slot the same way.

## Adding a strategy: registration, candles, contracts (2026-11-16)

**How a strategy gets registered** (all of these, for a new type `FooStrategy`):
- `src/strategy/StrategyFactory.ts`: `STRATEGY_REGISTRY.set('FooStrategy', FooStrategy)` (type name -> class; the constructor takes the `userId`). `createStrategy` sets `enabled` from the block.
- `src/util/strategyInstances.ts`: a type in `MULTI_BROKER_TYPES` is ONE instance that fans out over `brokers:` itself (per-broker legs inside its state); any other type is expanded in
  memory into `<id>`, `<id>-ANT`, `<id>-Breeze` instances. The LimitEntry family (Recommendation, NiftyChange, MomentumAtFixedTime, NextWeek, Breakout, GammaBurst) is multi-broker, one cycle across all brokers.
- `src/prism/configValidation.ts`: per-type required keys (`requiredByType`, the global target/stop list, the fixed-`quantity` NIFTY-lot check). Only enabled blocks are validated.
- `config.yml`: a block with `type`, `enabled`, `userId`, `brokers: [...]`. Blocks are never deleted, only disabled. Global keys under `settings` apply unless the block sets its own.
- `enabled` is the one switch and is enforced centrally (`strategiesProcess.ts` / `tokenRouter.ts`): a disabled strategy gets no ticks, fills or cancellations. A new strategy gets it for free.
- Ticks: `strategiesProcess.onTick` calls `processNiftyQuote` (and `receive` with the shared 300 s stats). Option ticks reach a strategy through `tokenRouter`: it must hold the token
  (`registerTrade`, or `watchTokenOnSource('ant', token, this, exchange)` for a contract it only watches) and `canHandleOptionQuote` must accept the quote before `processOptionQuote` runs.
- `reconcile()` (startup and `POST /reconcile`) runs inside `OrderClient.withNoOrders`: it rebuilds state and never places, cancels or modifies an order. Exits and entries start from ticks and
  housekeeping. Class chain: `Strategy` -> `LimitEntryStrategy` (legs, persisted state, fills, entry timeout, EOD close) -> `CandleEntryStrategy` (fixed quantity, target/stop) -> the strategy.
- The global `settings.maxProfit` needs no per-strategy code: `processes/strategies/globalMaxProfit.ts` judges every strategy that has no profit stop of its own (`RecommendationStrategy` is under no max-profit limit) and latches in Mongo; the
  order process then refuses its buys. A block-level `maxProfit` is not read for those strategies.

**Is there a candle builder?** Yes, for NIFTY index ticks: `src/processes/strategies/niftyStatsBuilder.ts`, `createStatsBuilder(bucketSeconds, { aligned: true })`, built on `lib/candle-builder.ts`.
`record(ltp, ltt)` returns `{ oldStats, newStats }` only when a candle CLOSES (`newStats` = the closed candle with `open/high/low/close/candleTime`; the tick that closes it belongs to the next
candle). `closes()` returns closes only, so a strategy that needs OHLC keeps its own array (see `NextWeekStrategy.liveToday`); `seed(candles)` preloads history (Yahoo `^NSEI` via
`lib/yahooCandles.ts`, cached in Mongo, today's own candles in `candles15Live`). `strategiesProcess` keeps one shared 300 s builder and hands its closes to `receive()`; the LimitEntry family does not
use it and builds its own (`NextWeek`/`Breakout`: 900 s, aligned to 09:15; `GammaBurst`: 120 s on the 09:15 grid via `originSeconds`, its own Mongo `candles2Live`). `decision.ts` is NOT a live candle source (only `/replay` instantiates it). There is no candle builder for option prices:

**How an option contract is selected:** the strategy picks a strike and side, `OrderClient.resolveOptionContract(userId, { broker, index, strike, right, skipNearestExpiryDay, expiryOffset })`
returns `{ tsym, token, exchange }` for that broker (nearest expiry; `expiryOffset: 1` = the next one). The LimitEntry strategies use `atmStrike(ltp) = round(ltp / 50) * 50` of the last NIFTY tick,
via `LimitEntryStrategy.startCycle`, which resolves the contract per broker, takes the entry price from `getOptionLtp` (a LIMIT buy at the prevailing LTP), sizes it (`quantity` for the Candle family,
a rupee budget for the others), splits it at the freeze quantity and persists the leg BEFORE the order goes out. The expiry-day skip (`skipNearestExpiryOnExpiryDay`, `skipNearestExpiryOnEve`) is a
global setting a block can override (`util/expirySkip.ts`); an explicit `expiryOffset` is never bumped. The half-days-to-expiry OTM shift (`AntContractMaster.entryStrike`) applies only to spot-index buys
(`chunkedBuyIndex`), not to these strategies, which pass an explicit strike.

### Demo subscribe lease limitation
`/demo/subscribe` holds are leased for 30 minutes and refreshed only while an IP that subscribed the token (counted per IP, removed when it unsubscribes) has a `/demo/optionstream` open (`src/routes/demoLease.ts`). A client whose subscribe and stream calls come from different IPs (IPv4/IPv6, mobile network switch) is not recognised as a holder and loses its tokens when the lease lapses while streaming. A per-client id shared by both calls would fix it but needs a frontend change.

## Order ids are per broker: the composite order key

(`src/util/orderKey.ts`.) Broker order ids are unique only within a broker. ANT and Shoonya/Prism both issue Noren-style numbers, so the same id string can appear on both. Every dedupe set, ownership ledger, registry and lookup therefore uses the one composite key `<broker>:<orderId>` (for example `ant:26112500161991`), produced only by `orderKey()`; a bare id is never a key.
- **In memory:** fill dedupe (`processedFillIds`, `pendingFillInserts`, `bookedFillIds`), parked Sells, the GTT exit registry, the owner ledger cache, the locked-sell ledger, the order-to-user map, the strategies' duplicate-delivery guard and resting-buy reservations (broker-scoped release) all key on it. Per-broker structures (each broker's own pending-order tracker and Mongo `pending*LimitOrders` collection, a strategy instance, which trades one broker) cannot collide and keep their raw ids.
- **In Mongo:** `Trade`, `closedTrades` and `orderOwners` documents keep the raw id (`brokerOrderId`, `sellOrderId`, `orderId`) and carry `brokerOrderKey` (a closed-trade row's key is its Sell's; `buyOrderKey` for a short-first row), indexed. `orderIdFilter(broker, id)` is the one lookup: a keyed document matches on the key, a document written before the key existed matches on broker plus raw id, and neither ever matches another broker. `scripts/migrate-broker-order-keys.js` backfills old documents (dry run by default).
- **Collision log:** the first time one id string is seen from a second broker in a day, one INFO line names both brokers (`noteOrderId`).
- **Lock profits (2026-11-30):** `order/lockProfits.ts` sells every strategy long and the longs of the frontend users listed on the `FrontendStrategy` block: one independent run per position, all started at once, a limit sell at the locked price (the live tick price rounded up, `order/priceBook.ts`, every open position's contract subscribed on the ANT feed), never moved lower and allowed to stay unfilled, resting sells modified in place, writes in the broker order queue's urgent lane (per-broker rate limit). Details: `docs/architecture/API.md`.
- **Same-day proof:** the 15:45 EOD sync checks, per broker and contract, that the platform's books agree with the broker's fills (`src/util/realizedReconcile.ts`): sell value - buy value of the platform's own fills = closed-trade realized - cost of the open lots, whatever the pairing of buys and sells. Orders the platform did not place (the user's manual trades) are left out except the quantity booked from them. A contract that differs by more than 1.5 rupees x lots logs a `realizedGap` ALERT with the likely cause; `scripts/strategy-status.sh reconcile` prints the same comparison on demand.
- **Own fills in flight:** a platform sell the broker already shows filled but the platform has not booked yet (a tracked resting sell, or an order of this process not processed) counts towards the shortfall of the foreign-sell check, so it raises no `platform holds N, broker net 0` ALERT and books nothing.

## Unbooked (parked) Sells

(`src/processes/order/bookkeeping.ts`, `src/processes/orderProcess.ts`; review of 2026-11-24.) A Sell fill whose price is unusable (0, negative, NaN) is not booked. It is parked in `unresolvedFills`, listed by `getUnresolvedFills()` (also in the order-process `stats`), and the position stays open in memory.
- **Persistence:** every parked entry is also written to the Mongo collection `unresolvedSells` (`_id` = the composite order key `<broker>:<orderId>`, or `broker|user|tsym|noid|qty` for a fill without an order id; rows written with the bare id or the interim `broker|id` form are re-keyed on restore) and deleted when the entry is cleared. A restart does not read any broker, so without this a restart would lose the entry. `restoreUnresolvedSells()` runs at the end of `restoreOpenTradesFromMongo` and reloads an entry only if it is from today and the broker/user/contract still has an open row; others are deleted. The alert time is not stored, so an entry older than 15 minutes can alert once right after a restart.
- **Alert and sync:** `unresolvedFillsTick` (every 5 min, `guardedInterval`) repeats an ALERT every 15 min per entry older than 15 min and asks for a broker re-read, at most one per broker per 60 s and never concurrent with another sync. That automatic re-read is read-only for fills: it passes `skipImpliedCloses` to `eodRepairBroker` (no flat closes at an implied price) and writes no `eodReconcileRuns` marker. Only the scheduled EOD sync and the user's `POST /sync` may book implied-price closes.
- **When an entry clears:** only when this process has verifiably booked that Sell into a tracked row (a priced redelivery, the foreign-sell sync or the EOD sync, via `markSellBooked`; `bookedFillIds` is that proof, Sell ids only, not pruned). A Sell that reduced no tracked row clears nothing. A restart restore and the "already stored in Mongo" return never clear an entry. When unsure the entry stays: an extra alert is acceptable, a lost one is not. A redelivery of an already-booked Sell with a bad price is ignored, not parked again.
- **Known limits:** two unpriced Sells of the same size on one contract with no order id collapse into one entry (nothing on the event tells them apart). The map holds at most 200 entries and logs an ALERT when it evicts the oldest.

## Backtest harness (2026-12-08)

Offline replay of stored ticks. No broker or live process is involved.

**Data:** `~/later/data/backups/<Mon-DD>/csv/{Quote,OptionQuote,Pcr}.csv`. `OptionQuote.csv` carries `tbq`/`tsq` (order-book totals).

**Tools** (`src/tools/`, run from `dist/` with `MOCK_BROKER=true`). Each drives the real strategy class against a mock OrderClient, except RuleBased:

| Tool | Strategy |
|---|---|
| `SimpleContinuousBacktest`, `DoubledOnceSimpleContinuousBacktest` | same-named strategies |
| `ScaledHedgedBacktest` (and `ProposedScaledBacktest`) | same-named; settings copied from the SimpleContinuous block |
| `ContinuousStrategyBacktest`, `SupportResistanceStrategyBacktest` | same-named |
| `HighLowBacktest` | HighLow, one day per run |
| `RuleBlockBacktest` | the configured RuleBased block (`ruleBacktest/engine.ts` simulation, checked against the real class) |
| `RuleBasedBacktest` | indicator/exit sweep |

Shared loaders and the mock client: `src/tools/backtestCsvUtils.ts`. Parameter sweeps: `scripts/backtest-sweep/BacktestSweep.js`.

**By market section** (`scripts/claude/`), S1 09:15-11:00, S2 11:00-13:30, S3 13:30-15:30:
1. `python3 scripts/claude/section-split.py` writes one backup tree per section under `~/.cache/icici-sections/`.
2. `node scripts/claude/section-backtest.js [results.jsonl] [TOOL,...]` runs every tool per section and day from private copies of `dist/`.
3. `section-limitentry-backtest.js` (OptimizedTrade, MomentumAtFixedTime) and `section-bulkpcr-backtest.js` (BulkPcrAutoStart + BulkPcr) are the replays for strategies with no tool in `src/tools/`.
4. `section-market.py` (NIFTY range, volatility, reversals) and `section-report.py` (`docs/reports/backtest-by-section.md`).

Each section run starts flat and cold; positions open at its end are marked at the last price.

**Limits:** no slippage, spread, brokerage, margin or rejections. Contracts are keyed by strike and right, so two expiries of a strike collide. `MOCK_BROKER` skips the live entry-time gates. `ContinuousStrategyBacktest` forces CALL, stubs PCR and uses wall-clock cooldowns. The older mock mode (`docs/guides/RUN_MOCK_MODE.md`) calls a route that no longer exists.

**Editing `src/tools/` restarts live processes:** the orchestrator watches `dist/tools`, so with `tsc -w` running, a save restarts trading and frontend (suppressed during market hours).
