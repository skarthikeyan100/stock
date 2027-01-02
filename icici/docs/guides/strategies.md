# Trading Strategies Guide

Every strategy under `src/strategy/` extends the abstract `Strategy` class
(`src/strategy/strategy.ts`) and is instantiated by `StrategyFactory.ts` from
a `config.yml` `strategies:` block (matched by `type`). `src/strategy/strategies.ts`
is the runtime singleton that holds the live list and expands `RuleBasedStrategy`
multi-indicator configs. A strategy only receives ticks, fills and cancellations
when `Strategy.receivesEvents()` is true: `enabled` in `config.yml` (always
mirrored, never cleared in memory), inside the 09:15-15:25 trading window (09:15 = the NSE open; pre-open ticks are indicative and are never delivered) (a clock
test), and `stateLoaded` (set once the startup restore has run for it: positions from Mongo, then its own `reconcile()` inside `OrderClient.withNoOrders`, which never places an
order; see `strategiesProcess.startupReconcile`).
A disabled strategy is told of no fill. Enabling it again (config reload) runs its `reconcile()` first, still placing no order, for the types with `reconcilesOnEnable`
(SimpleContinuous, ScaledHedged and every `LimitEntryStrategy` type): the platform's own sells it missed are booked as normal closes, and it receives
nothing until that has succeeded (retried; `strategiesProcess.reconcileReenabled`, 2026-12-01). The other types still need `POST /reconcile` after being enabled.

**Armable today** (a `config.yml` block exists; all `enabled: false` unless the
operator turns one on): `SentimentStrategy`, `ContinuousStrategy` (three
instances, one per broker), `GapStrategy`,
`RuleBasedStrategy`, `GoodMorningStrategy`,
`SupportResistanceStrategy`, `HourlyStrategy`, `TargetReachStrategy`,
`BulkPcrStrategy` (NIFTY and SENSEX), `BulkPcrAutoStartStrategy` (arms
`BulkPcrStrategy` on a schedule by writing `enabled: true` into `config.yml`),
`TopStockOptionsOpeningGapStrategy`, `ButterflyStrategy` (NIFTY and SENSEX),
`RecommendationStrategy`, `NiftyChangeStrategy`, `MomentumAtFixedTimeStrategy`, `ExpiryStrategy` (all on `LimitEntryStrategy`).
The earlier prototypes (`BiDirectionStrategy`, `DiffStrategy`, `PivotStrategy`,
`HighLotStrategy`, `TestStrategy`, `ORBPrevious`) were deleted in commit `9765032`. `Minutes5Decision` was deleted there too and revived
as `MomentumAtFixedTimeStrategy` (see its section).

**Global settings and per-strategy overrides.** `settings` in config.yml holds only strategy-agnostic values (`minPrice`, `maxPrice`, `manualTarget`, `manualCompleteStop`, `trailingDistance`, `cooldownSeconds`, `logQuotes`, `storeTicks` (data process only: `false` stops the option tick history `tickHistory`; absent or true = on), `maxDailyDrawdownPercent`, `maxWeeklyDrawdownPercent`, `skipNearestExpiryOnEve`, `skipNearestExpiryOnExpiryDay`, `eodCloseTime`). A strategy overrides one by setting the same key on its own block; absent there, the global value is used (`settingFor`, `Strategy.setting(key)`; the legacy strategies' `cooldownSeconds` and the order executors' target/stop points follow this). `maxDailyDrawdownPercent` / `maxWeeklyDrawdownPercent` are account limits for real users only, never applied to a strategy instance (`bookkeeping.isStrategyUser`); strategies have their own stops. The gap-screener cover order keys live on the `GapStrategy` block (`coverOrderEnabled`, `coverOrderUserEmail`, `coverOrderQuantity`, `coverOrderCompleteStop`).

**Entry start time.** `settings.entryStartTime` (`'HH:mm'`, config ships `'10:00'`, global only: a strategy block carrying it is rejected) is the earliest time `ScaledHedgedStrategy`, `SteppedSimpleContinuousStrategy` and `HighLowStrategy` may open a NEW position. ScaledHedged: no root or hedge before it (default `10:00` when the setting is absent; the base 10:00-15:00 window still applies). SteppedSimpleContinuous: no new root before it, including a re-selected root (default `10:00`; hedges are not gated by it; the base window still applies). HighLow: a candle that closes before it takes and holds no signal (so with `candleMinutes: 10` and `confirmCandle`, 10:00 means the first entry is the signal candle closing 10:00 or later, confirmed one candle after); absent = no limit. Exits, EOD close and max-profit never wait for it. Mock/test mode bypasses it. **Per-block `startTime`** (`'HH:mm'`) on `SimpleContinuous`, `Stepped`, `DoubledOnce`, `DoubledAlways`, `SizedByNeed`, `AddOnStop` and `ScaledHedged` blocks overrides the global setting for that block's new root, so copies can start staggered (config ships 10:00 / 10:05 / 10:10 / 10:15 / 10:20 for SimpleContinuous / DoubledAlways / ScaledHedged / Stepped / DoubledOnce); invalid value is rejected by config validation. Code: `src/util/entryStart.ts`.

**End-of-day close time.** `settings.eodCloseTime` (`'HH:mm'`, config ships `'15:50'`) is the one end-of-day close for every strategy (Continuous, SupportResistance, Hourly, SimpleContinuous, Butterfly, BulkPcr, and NiftyChange / MomentumAtFixedTime / Recommendation via `LimitEntryStrategy`), read through `util/eodClose.ts`. Unlike the other global settings it is NOT overridable per strategy: a strategy block that carries `eodCloseTime` is rejected by `configValidation`. When the setting is missing or invalid each strategy falls back to its own default (15:10; BulkPcr and Butterfly 15:15). A time after the trading window (~15:25-15:30) means no end-of-day close happens at all: positions are carried overnight and, outside the window, no strategy is delivered ticks or fills, so they are unmanaged (resting day sells lapse; Kite GTTs persist).

**Profit cooldown.** `profitCooldownSeconds` (Continuous, SupportResistance, BulkPcr; default 0 = locked for the day, the old behaviour) mirrors `lossCooldownSeconds`: after a `maxProfit` trip the lockout is released that many seconds later, once the strategy (or the broker, for BulkPcr) is flat, and the profit target restarts from the P&L at that moment, so the profit that tripped it is not counted again. It survives a restart (Mongo `strategyLatches` for LegManager, the BulkPcr state doc). A BulkPcr loss lockout waits for a pending profit release instead of giving up for the day.

**Target and stop-loss (global, overridable).** `settings.target` and `settings.completeStop` in config.yml are the default exits for every strategy
that uses them (today RuleBasedStrategy and MomentumAtFixedTimeStrategy; the others keep their own, see `open-review-items.md`). Each takes
points (`10`), a percentage of the entry price (`"5%"`), or `none`. A strategy block can set the same key to override the global value, with the
same formats (`completeStop: none` gives a strategy no stop). `settings.maxHoldTimeMinutes` is the same kind of global setting for the timeout (minutes, or `none`), applied to RuleBasedStrategy; it closes winning and losing positions alike. A value absent in both places stops that strategy from trading, with an ALERT: an
unset stop is never read as "no stop". Helper: `src/strategy/exitRules.ts`; validation: `src/prism/configValidation.ts`.

**Expiry-eve filter.** `settings.skipNearestExpiryOnEve: true` (default false) makes every contract master resolve the NEXT expiry on the trading day before the nearest one (`util/expirySkip.ts`); entries and strike-based sell re-resolution both follow it, so one day never mixes two expiries. An explicit expiry/offset is never changed. `settings.skipNearestExpiryOnExpiryDay: true` does the same ON the nearest expiry's own day (ANT's option chain follows it too, via `AntContractMaster.nearestExpiryIndex`); added 2026-11-09 so SimpleContinuous and MomentumAtFixedTime trade next week's contract on expiry day. The setting is the default for every strategy; a strategy block may set the same key (`skipNearestExpiryOnExpiryDay: true|false`) to override it for its own lookups. Underneath, every contract lookup takes an optional `skipNearestExpiryDay` argument (contract masters, `pickContractByPremium`, `BrokerExecutor.resolveContract/getContractByPriceRange`, the `getContractByPriceRangeBare` / `resolveOptionContract` IPCs, `LegBrokerOps.pickContract`): true = next expiry on expiry day, false = never, undefined = the setting; `expiryDayOverrideOf(block)` reads it from a block. Wired in SimpleContinuous, MomentumAtFixedTime (via LimitEntry) and every LegManager strategy; other strategies follow the setting until they pass it. **Breeze honours the argument too, and its tsym carries the expiry (2026-11-09).** A Breeze trading symbol used to be `NIFTY24950CE` with no expiry, so the 09-Nov and the 17-Nov contract of one strike were one key (a restart reconcile mixed them and a strategy bought a second CE). It is now `NIFTY09NOV2624950CE` (`breezeTsym` / `parseBreezeTsym` / `breezeLegacyTsym` in `src/breeze/BreezeContractMaster.ts`; DDMMMYY, upper case; SENSEX stays `SENSEX...`). Every Breeze order path resolves the contract from the tsym's own expiry (`resolveBreezeContract` in `breezeExecutor.ts`); the pick (`getContractByPriceRangeOnBreeze`, `resolveContract`) prices from the ANT chain of the requested expiry (the per-block `skipNearestExpiryOnExpiryDay`). The old expiry-less form is still read everywhere (state and Mongo rows written before the change): it resolves through the leg's ANT token, and the restart reconcile (`reconcileBreezePositions`) matches fills under either spelling and splits them by the position's contract tokens. `getLiveNetQuantity`, `squareOffOnBreeze`, the lock-profits price map and the pending-order trackers are keyed by the exact tsym. Deploy note: restart only when Breeze is flat or the open legs were opened after the change; a leg opened under the old spelling and still open at the restart gets its sell fill booked under the old tsym while the restored row carries the new one.

**BulkPcr 2026-11-02 additions.** `maxRebuysPerSlot` (optional, default unlimited) caps re-buys of a side per cycle; `maxLossPerOrder` is taken of the CONFIGURED cap, not the loss-trip-cut one; the first hedge buy is exempt from the investment cap (as a hedge re-buy is); a hedge top-up re-sizes from the broker's margin message up to 3 times and updates `entryQuantity`.

**Brokers and the per-broker amount (2026-11-02).** Every strategy block takes `brokers: [kite, ant, breeze]`
(default `[kite]`); the single `broker:` key is REMOVED (ConfigService logs a one-time warning and ignores it).
**The amount is per broker:** `maxInvestment` is what EACH listed broker trades with, and
`maxInvestmentByBroker: {ant: 70000}` overrides one broker (helper `investmentForBroker`, `prism/configVocabulary.ts`).
Two ways a block fans out over its brokers:
- `BulkPcr`, `BulkPcrAutoStart`, `Hourly`, `Butterfly`, `TopStock`, `Recommendation`, `NiftyChange`, `MomentumAtFixedTime`, `NextWeek`, `Breakout`, `GammaBurst`, `Expiry` fan out inside one
  instance (`configuredBrokersOf`); the order-side cap is per (user, broker) (`maxInvestmentByBroker`).
- Every other type (Continuous, SupportResistance, Sentiment, Gap, RuleBased, GoodMorning*, TargetReach) is
  expanded in memory into ONE INSTANCE PER BROKER (`util/strategyInstances.ts`, `expandBrokerInstances`): kite keeps the
  base `userId`, the others get `<base>-ANT` / `<base>-Breeze` (so existing Mongo state and trade history carry over;
  RuleBased composes: `RuleBased`, `RuleBased-ANT`). Each child gets a derived internal `broker` (never written to
  config.yml) and `maxInvestment` = its broker's amount, so each broker has its own legs, maxProfit/maxLoss and cooldown.
  Children are independent signal evaluators, so entries on different brokers can differ by seconds. Changing `brokers:`
  needs a restart (a config reload refreshes configs but creates no new instances). Look instances up through
  `configService.getInstances()`, not `getConfig().strategies`, when keying by `userId`.

**`prism` (Shoonya) as a broker (2026-11-04).** `prism` is accepted in `brokers: [...]` of the strategies that trade through the generic
order family: `SimpleContinuousStrategy` (instance id suffix `-Prism`), `NiftyChange`, `MomentumAtFixedTime`, `Recommendation`. Not
`TopStockOptionsOpeningGapStrategy` (its broker union is kite/breeze/ant only; it drops `prism` with an ALERT). Needs a Shoonya login
(`scripts/login.sh prism`) BEFORE the post-login restart: `brokerSessions` now reports `prism`, and one enabled strategy listing it keeps
every strategy idle at startup until that login is valid, same as ant/breeze. Prism positions are restored from Mongo like every other broker's (no
login needed for the restore; the end-of-day sync reads Prism's order book and positions when a Shoonya session is valid). Bare buys
(`marketBuy`) go through `buyOnPrism`: a limit at the option LTP with a polled, cancel-and-recheck fill. Prism has no post-fill
target/stop primitive (`attachProtection` refuses it), so NiftyChange falls back to a resting target sell plus a tick-driven stop.
`PrismContractMaster` carries no lot size, so sizing from a rupee budget uses the NIFTY lot size (65).
A target / stop attached to a filled limit buy (`attachProtection`) is stored on the Buy document, so a restart arms it again;
`cancelProtection` removes it (a calculated stop is kept until sold). LegManager's resting refills and a root refill deferred behind
open nested legs survive a restart. The profit limits are exactly `settings.maxProfit` and `settings.combinedMaxProfit`: any other
max-profit-looking key in `settings` is rejected by the validator.

`ContinuousStrategy`/`SupportResistanceStrategy` pass the derived broker to `brokerLegOps(() => cfg.broker)`; the
`tokenRouter.resolveSource` feed choice reads it too (LegManager strategies always use the ANT feed, since their legs carry
ANT tokens: `Strategy.legTokenFeed`).

## Glossary: target / stop / completeStop (2026-12-11)

One meaning per key across every strategy, `settings`, user settings and the API. Points are measured from the entry unless noted.

| Key | Meaning |
|---|---|
| `target` | profit exit, a resting sell at entry + target (number; `N%` or `none` on the exit-rule strategies and `settings`) |
| `stop` | NOT an exit: the hedge trigger, hedge level step and hedge-size divisor (hedge strategies, ContinuousStrategy family, BulkPcr) |
| `completeStop` | full exit, the loss is booked (number; `N%` or `none` on the exit-rule strategies, NiftyChange and `settings`) |
| `completeStopPrice` | absolute-price full stop (RecommendationStrategy) |
| `entryPrice` | entry price or entry trigger level (Recommendation, TargetReach) |
| `manualTarget`, `manualCompleteStop` | points for manual (trading page) orders: `settings` and the per-user Mongo settings |

The API takes `target` / `completeStop` (points) per order, and `manualTarget` / `manualCompleteStop` for the user's own defaults. The old key names (`priceDiff`, `slDistance`, `squareOffDistance`, `targetDistance`, `targetPoints`, `stopLossPoints`, `stopLoss`, `stopLossPercent`, `stopLossPrice`, `targetPriceDiff`, `stopLossPriceDiff`, `coverOrderStopLossPoints`) are refused in an enabled block and in `settings`.

## Shared infrastructure

### Broker retry back-off and pause (`util/brokerRetry.ts`, 2026-12-01)
One rule for the loops that send a broker order again after a failure: the resting sells, root / hedge buys, price-rule exits (`legExit.ts`), end-of-day closes and max-profit lock sells of the continuous / scaled strategies and the global max-profit monitor; `LegManager` sells; the limit-entry engine (exit placement, top-up, target sell, stop sell, close, entry cancel, ExpiryStrategy entry); the in-app exit monitor; the calculated-stop re-placement.
- Per leg / contract: 10 s, 20 s, 40 s ... capped at 5 min, forgotten on success. Past the end-of-day close a close / exit waits at most 1 min.
- A permanent rejection (static IP, login / session / permission, invalid order parameters) is tried once more. The second in a row on a broker raises ONE `[brokerRetry] ALERT` and pauses that broker's retries until the broker accepts an order placement again (hooks in the four broker clients). Meanwhile one waiting retry per broker is tried every 5 min (every 1 min past the end-of-day close), the longest-waiting first, so the pause cannot deadlock. Timeouts, connection errors and 429 back off but never pause. First attempts are never held back; nothing is given up because of a pause.
- A permanent rejection uses up no exit-placement attempt and no ExpiryStrategy entry retry; an Expiry entry that waited on a paused broker is bought at a fresh ATM best bid, not at the old price. An Expiry entry whose outcome is unknown (not a permanent rejection, not a definite refusal) is no longer bought again: `ALERT`, no further entry that day on that broker.
- A strategy's `reset()` (SimpleContinuous, ScaledHedged, LegManager strategies, limit-entry engine) forgets its back-offs: the next order is a first attempt.
- `reset()` of the continuous-hedge family (SimpleContinuous, SteppedSimpleContinuous and its Doubled / SizedByNeed variants, ScaledHedged) is a NEW START (2026-12-15): P&L / latch / rootNoFunds / manual review / busy / back-off / W-L-T counters cleared; every closed leg is marked `ended` + hedged (kept for P&L, sell ownership and sync matching, but no queued hedge, lost follow-up or stale-hedged rule can ever buy for it); a root closed earlier re-opens the root gate when nothing is open or in flight. Open legs, their resting sells and exit rules are untouched, their hedged flags are kept (no double hedge) and their hedge step count restarts (next hedge is step 1, `stepBase`/`hedgeStep`).
- A square-off sell that could neither be cancelled nor confirmed closed is never sold beside: Breeze holds it in memory and settles it before the next square-off; Prism puts it on its pending list (cancelled first, its fill booked by the poller).
- In memory (a restart clears it). Not on this rule (their own bounded or low-rate retries): locked-sell re-placement, lock profits, ANT exit re-price, Breeze square-off re-price attempts, refill cancel retries, waited-buy cancels, stranded-sell and unconfirmed-buy polls, entry target / stop attach, BulkPcr, Hourly. RateOfChange / Sentiment use only the back-off.
- Late entry fills (limit-entry engine): quantity that fills after the earlier part was sold (a second freeze chunk) re-opens the leg; it gets its exit, or is closed too if the leg was closed at market.

### `strategy.ts` — the `Strategy` base class
- `processNiftyQuote`/`processOptionQuote`/`receive` are abstract — every
  strategy implements its own entry trigger here.
- `canHandleOptionQuote(quote)` (default `false`, `strategy.ts:122-124`) gates
  whether a strategy's `processOptionQuote` gets called at all for a given
  tick — routing happens one level up, not inside the strategy.
- `wantsFutQuotes()` (default `false`) / `processFutQuote(quote)` (default no-op): NIFTY-future ticks (`FutQuote`, price + volume + VWAP) are dispatched
  only to a strategy that returns true (BreakoutStrategy); `strategiesProcess.onTick` handles `tick.type === 'fut'`.
- `addOrder()` / `buyContract()` / `sellContract()` (`strategy.ts:141-180`) —
  generic order helpers most of the legacy (non-config'd) strategies use
  directly; newer strategies go through `OrderClient` singleton methods
  (`buyIndex`, `buyContractBare`, `chunkedBuyIndex`, etc.) instead.
- `toMillis(ltt)` (`strategy.ts:69-74`) — normalizes ANT's tick timestamp
  (epoch **seconds**) to milliseconds by magnitude check. Any strategy
  comparing `quote.ltt` against a millisecond-scale threshold (cooldowns,
  breach-confirm windows) must use this — a raw-seconds comparison silently
  needs ~83 hours to trip a 5-minute throttle (real 2026-09-18 live bug, see
  `ContinuousStrategy.ts:164-169`).
- `isTimeInRange()` default window is 10:00–15:00; several strategies
  override it (`ContinuousStrategy` 09:30–15:00, `GapStrategy` 09:10–09:25).
- Win/loss/timeout counters and `recordOutcome()` (`strategy.ts:84-92`) feed
  the `/strategies` stats endpoint.

### `LegManager.ts` — shared leg/order lifecycle for self-monitored strategies
Extracted 2026-09-11 out of `ContinuousStrategy` so `SupportResistanceStrategy`
could reuse it; each owning strategy constructs its **own private instance**
(not a singleton). Handles the entire "hedge-spawn on loss, average into a
losing leg, refill on target-hit, capital/max-profit circuit breakers" tree
lifecycle so the owning strategy only needs to supply entry-trigger logic.

- **Entry**: `openRootLeg()` (`LegManager.ts:376-414`) — resolves a contract
  via `getContractByPriceRangeBare`, capital-checks
  (`capitalCheck`, `LegManager.ts:242`), buys via `buyContractBare` (single
  order, no freeze-quantity chunking — root/hedge quantities here are small
  lot sizes, not BulkPcr's block size).
- **Exit — target hit**: `onOptionTick()` (`LegManager.ts:424` onward,
  target-hit branch `~449-490`) sells via `sellContractBare` the instant
  `ltp >= target`. Target is `avgPrice + stop` for a never-averaged leg,
  collapsing to `avgPrice + postAverageTargetDistance` (default 1) once the
  leg has absorbed an average-add — unless `marketSentiment` favors the leg's
  own direction, in which case it holds out for the full `stop`
  (`targetFor()`, `LegManager.ts:360-367`). **Tick-driven, no GTT** — a target
  is only detected on the next live option tick for that token.
- **Exit — hard square-off**: separate fixed `completeStop` points of
  adverse move from entry (`~500-517`), checked before the adverse-level
  ladder — also `sellContractBare`.
- **Adverse-level ladder**: 1..`maxLevels` (default 4) adverse moves of
  `stop` each spawn an opposite-direction hedge leg
  (`trySpawnLevel`, `~530-608`, sized off the parent's *current* `totalQuantity`
  × `spawnQuantityMode`) and/or average into the same losing leg
  (`tryAverageLevel`, `~610-653`, mode `same`/`double` via
  `averageQuantityMode`).
- **Refill on target-hit**: a closed leg re-enters a limit buy at its own
  original entry price (`placeRefill`), gated so the tree can't grow
  unbounded — a nested leg only refills while its parent is still an open leg
  (`isParentAlive`), and a refill that drifts `refillCancelDistance` points
  away from its resting price is cancelled outright, no re-price.
- **Circuit breakers** (one-way latches, never reset except via `reset()`):
  `capitalGateTripped` — total exposure (open legs + pending re-entries)
  would exceed `maxInvestment`; `maxProfitTripped` — cumulative realized +
  unrealized P&L crosses `maxProfit`% of `maxInvestment`, at which point
  `closeAllOnMaxProfit` force-sells every open leg; `maxLossTripped` — the
  unrealized P&L of the legs open right now (NOT cumulative: earlier realized
  gains do not offset it, changed 2026-10-28) reaches `-maxLoss`% of
  `maxInvestment`, which closes every open leg and blocks new entries.
- **Restart safety**: `restoreFromOpenTrades()` rebuilds the leg tree from
  broker open trades + a Mongo `legLineage` collection (parent/level/isRoot
  per leg, keyed by a stable `legRef` UUID that survives restarts, unlike the
  in-memory `legId` counter).
- No GTT/bracket is ever placed for LegManager-owned legs — `getMonitorConfig()`
  on the owning strategy returns `null` specifically so the broker-side/exitMonitor
  path never double-manages these positions.

### HourlyStrategy (`HourlyStrategy.ts`)
Multi-timeframe breakout/breakdown off hourly support/resistance, confirmed
on a 10-minute candle close — built from a shared Gemini conversation
("Hourly Nifty Support and Resistance"). Not `LegManager`-based (single
direction, one shot per breakout, no hedge tree) — closer in shape to
a single-signal strategy, but multi-broker like `BulkPcrStrategy`.
**Levels**: resistance = previous clock-hour's high, support = previous
clock-hour's low, snapshotted at every hour rollover from the hour that just
finished (`rollHourIfNeeded`). No level exists for the first hour — gated by
`isTimeInRange()` (10:15–15:00).
**Confirmation**: a fully closed 10-minute candle whose entire body (not
just a wick) closes above resistance (breakout) or below support
(breakdown) sets a pending confirmation; filters fakeouts (`updateTenMinCandle`).
**Entry**: fires on the *open* of the very next 10-minute candle after the
confirming close — never mid-candle, never later (a confirmation more than
one bucket stale is dropped as expired) — gated by `isCooldownElapsed`,
`isSentimentAligned` (reused as the "avoid choppy hours" momentum filter the
source conversation calls for), and `hasOpenPosition()` (at most one open
trade cycle at a time, across hour boundaries).
**Multi-broker**: `brokers: [kite, ant, breeze]` (falls back to legacy
single `broker:`, same convention as `BulkPcrStrategy.configuredBrokers()`)
— the full configured `quantity` is entered independently and in parallel on
every configured broker via `chunkedBuyIndex`, `Promise.allSettled` so one
broker's failure never touches another's.
**Exit — two layers per broker**: (1) a resting LIMIT sell at
`entryAvg + target`, placed right after entry via
`chunkedSquareOffLimit`. (2) **Invalidation**: the stop level is the
confirming candle's own low (CALL) / high (PUT) — if NIFTY crosses back
through it, the breakout failed; every broker's resting sell is cancelled
(`cancelRestingLimitSells`) and whatever remains is market-squared-off
(`chunkedSquareOff`) immediately (`invalidateClose`). `getMonitorConfig()`
returns `null` — self-monitored, no GTT/bracket (Breeze doesn't support
them anyway).
**Recurring**: once every configured broker's position for a cycle reaches
`'done'`, state clears (`afterPositionDone`) so the next qualifying breakout
can trade again — unlike `BulkPcrStrategy`, this does not durably disable
itself after one cycle.
**Restart safety**: deliberately conservative, not a full leg rebuild.
Candle/hourly-level state is process-local and not persisted (same
precedent as `niftyQuoteHistory.ts`/`niftyCandleBuilder.ts` — costs at most
one hour's entries, never a stuck position). Broker *position* state is
persisted to Mongo (`hourlyStrategyState`); `reconcile()` restores it and
checks against the broker's live open trades — closed at the broker while
down is marked `'done'`, still open is flagged `'error'` for manual review
rather than guessing whether the resting sell survived.
**Config keys**: `enabled`, `brokers` (or legacy `broker`), `quantity`,
`targetPrice`, `cooldownSeconds`, `driftCancelPoints`, `logEnabled`.

## Orders reach a broker one at a time, one second apart (2026-11-18)
Every broker write (place, cancel, modify, GTT place/modify/delete, exit) goes through `runOrderWrite` (`src/util/brokerOrderQueue.ts`), called from the lowest level of `Kite.ts`, `ANT.ts`, `Breeze.ts` and `prism/RestAPI.ts`. Per broker: FIFO, one in flight, the next starts `ORDER_GAP_MS` (1000 ms) after the previous call returned (end-to-start). Different brokers do not wait on each other; reads are not queued. A write that waits more than 30 s for its turn is not sent and fails NOT_PLACED; a call that has not returned after 30 s frees the line. A burst therefore delays the last order by about N seconds (stop-loss, max-profit and EOD sells included). Limits: `open-review-items.md`.

Two additions (2026-11-30). **Urgent lane:** writes made inside `runUrgentOrderWrites` (lock profits only) skip the one-second line and go concurrently, each broker limited to its own number per second (kite 10, breeze 10, ant 10, prism 5, the last unverified). The queue never retries; lock profits retries a failed send once. **Chunk throttle:** the one-second spacing between chunk orders (`throttleOrderPlacement`, `order/chunkedOrder.ts`) is per broker (before, one line was shared by all brokers) and is skipped in the urgent lane.

## Max-profit / max-loss trips fail safe on a non-finite P&L (2026-11-13)
Every trip decision (SimpleContinuous / ScaledHedged `checkMaxProfit`, LegManager max-profit and max-loss, BulkPcr `PnlStop`, the global monitor) is `total >= cap` (loss: `pnl <= -threshold`) and only for a **finite** total; never the negation of `<`, which is false for NaN and used to trip (`MAX PROFIT TRIPPED - total=NaN`, closing real legs and latching the day). A leg with an unusable field (non-numeric `lastLtp`, `entry`/`pnlRef` or remaining quantity; a global-monitor trade with no positive price) is **skipped from the total and counts 0**, like a leg with no tick yet, so the good legs still trip correctly when the finite part meets the cap; a non-finite `realizedPnl` makes the total non-finite and nothing trips. Each skip / refusal writes ONE `ALERT` line per strategy per 10 minutes naming the leg(s) and field. Code: `src/strategy/finiteGuard.ts`; tests `src/test/nonFinitePnl.test.ts`.

## Global maxProfit (`settings.maxProfit`, 2026-11-13)
`settings.maxProfit` is ONE positive number of rupees (`maxProfit: 5000`), the same for every broker; absent, 0 or non-positive = no global cap (a map, list, string, percent, 0 or negative value is rejected by the validator). It applies to **every strategy except `RecommendationStrategy`** (last bullet below); the evaluation granularity is each strategy instance on each of its brokers separately: that instance's own P&L on that broker is compared with the one value (a multi-broker block, e.g. `brokers: [kite, ant]`, gets one cap per broker, 5000 each, not 5000 in total, and not a pool shared between strategies). A strategy block's own `maxProfit` overrides it for that strategy (rupees for SimpleContinuous/ScaledHedged, a % of maxInvestment for Continuous/SupportResistance, BulkPcr's own rule; an own 0 means off for BulkPcr). Behaviour is SimpleContinuous's: on a trip the open positions of that strategy on that broker are sold by ONE limit sell each at the price that locks the cap (`clearPrice`, `src/strategy/maxProfitLock.ts`, never the live bid) and no new buy of any kind is placed for the rest of the day. The latch is durable in Mongo (`strategyLatches`, ownerType `GlobalMaxProfit`, per strategy+broker+day): it survives a restart, keeps blocking after the strategy is disabled or the setting removed until `reset()`. The config is read at each call (hot-reload). Code: `src/strategy/effectiveMaxProfit.ts` (the resolver: own value, else the global one).
- **Own latch (read the global value through the resolver):** SimpleContinuous, ScaledHedged (rupees; the block's `maxProfit` is then optional, but the config validator requires one or a positive `settings.maxProfit`, one error per block), Continuous / SupportResistance (`LegManager.checkAndMaybeTripMaxProfit`; the block's own value is a % of `maxInvestment`, the global one is rupees) and BulkPcr (`PnlStop`, per broker).
- **Every other strategy** (Hourly, Butterfly, NiftyChange, MomentumAtFixedTime, NextWeek, Breakout, TopStock, the legacy seven): the monitor `src/processes/strategies/globalMaxProfit.ts` (strategies process, every 5 s inside the trading window, enabled + loaded strategies only) judges the strategy's day P&L on each of its `brokers` (realized + open trades marked at the live price, trades opened today), latches the trip durably in Mongo `strategyLatches` (`ownerType: 'GlobalMaxProfit'`, `src/strategy/globalMaxProfitLatch.ts`) and rests the locking sells, checked every 20 s and only ever moved up (a locked sell already resting is adopted at its price; a contract with a calculated-stop sell resting is left alone). The order process refuses every new buy of a latched strategy+broker (`bookkeeping.canPlaceOrder`). Butterfly's short legs are not counted. A latch set earlier today keeps blocking buys even if the cap is edited or removed; `POST /strategies/<type>/reset` clears it.
- **No max-profit limit at all (2026-11-27): `RecommendationStrategy`** (`NO_MAX_PROFIT_TYPES`, `src/strategy/globalMaxProfitLatch.ts`). Neither `settings.maxProfit` nor a block `maxProfit` applies: the monitor never judges it (no trip, no lock sell, no latch) and a `GlobalMaxProfit` row already stored for its userId is not read (the order process allows its buys, resting buys are not cancelled, repeat / reverse go on). The combined limit below still counts its trades and disables the block.
- **Combined limit (`settings.combinedMaxProfit`, rupees, optional):** a separate platform-wide limit over the strategies: the combined day P&L of every strategy on every real broker (realized + open, trades opened today, paper excluded), checked once a minute; reaching it disables every strategy and limit-sells every open long of a strategy at the locked price (lock-profits), once a day. The frontend users listed on the `FrontendStrategy` block count as a strategy: their P&L is counted and their positions are sold (an admin's mirrored shares are booked under the admin's email, so they are included when the admin is listed). Every other user's trades (any trade booked under an email, `src/util/realUser.ts`) are not counted, and the lock does not sell their positions or cancel their resting orders. The manual actions (`POST /order/lock-profits`, the order socket's `lockProfits`) cover the same owners; how the orders are placed and re-priced: `docs/architecture/API.md`. Latch: `strategyLatches` `{ownerType: 'CombinedMaxProfit', userId: 'ALL', scope: 'all', day}`; a row of the day under the earlier name `OverAllMaxProfit` counts too. Deleting the day's row re-arms it, and the next check counts the whole day's P&L again. The trip is done (`locked`) only when every position is sold or resting at its locked price and no resting buy filled first or stayed uncancelled; otherwise the row lists them in `unlocked` and the action is repeated every minute (disabling the strategies again) until nothing is left or the setting is removed. Positions whose exit is held at the broker (ANT bracket, Prism cover order) and paper positions are not waited for. Code: `src/processes/strategies/combinedMaxProfit.ts`.
- Every strategy block must list `brokers: [...]` (validator: required, known brokers); the single `broker:` key is removed and rejected (`FrontendStrategy` excepted).

## FrontendStrategy
```yaml
  - type: FrontendStrategy
    users:
      - someone@example.com
```
The admin's own frontend trades, treated as one strategy by lock profits, `settings.combinedMaxProfit` and the console's `status` (one `FrontendStrategy` row). Only `users` is read: no `enabled`, `brokers`, `maxProfit` or other key has any effect, no per-strategy or global profit limit applies to it, and lock profits never disables it. One block only; without it no frontend user is sold, counted or shown. The class (`src/strategy/FrontendStrategy.ts`) trades nothing and receives no events; the list is read by `src/util/frontendUsers.ts`.

**Own trades only.** Only an admin account (`ADMIN_EMAILS`) listed in `users` counts (another listed user is ignored), and of it only its own trades: the mirrored copies of other users' trades (`settings.mirrorPercentage`) are booked under the admin's email but are neither counted (`status`, combined profit / loss limit) nor sold or cancelled by lock profits. A copy order is marked `copyOf` on its `orderOwners` row when it is placed (`src/util/copyTrades.ts` splits each contract's fills per lot). Lock profits sells only the own quantity of a contract that also holds a copy; under a Kite GTT it replaces the GTT by one for exactly the copy quantity and rests the own quantity at the locked price (`src/processes/order/splitSell.ts`), with the in-app hard stop for the own lots while that sell rests. The admin's trading page lists copy positions and trades (so they can be acted on) but leaves them out of every P&L figure. Account views (`status users`, `status net`, Admin > Trades, Profile > Trades, drawdown) still include the copies.

## Strategy reference

### BulkPcrStrategy (`BulkPcrStrategy.ts`) — config: `enabled: false` (armed by `BulkPcrAutoStartStrategy`, see below)
**Entry**: one-shot. On the first `NiftyQuote` tick while `enabled` and in
time-range and `phase === 'idle'` (`processNiftyQuote`, `BulkPcrStrategy.ts:140`),
resolves direction either from config `right` (call/put) or, if `'none'`
(default), from PCR (`resolveEntryRight`, `:127`) — PCR > 1 favors PUT, PCR < 1
favors CALL, reusing `ContinuousStrategy`'s formula but with **no recheck
throttle** (fires at most once ever per arming). Phase is flipped to
`'buying'` synchronously *before* the PCR await to close a real 2026-09-21
race (concurrent ticks both seeing `phase='idle'` and firing duplicate buys).
**Sizing**: entry buy is the full configured `quantity` (default 13975 = 215
lots × 65) placed via `chunkedBuyIndex` (`:164`), which auto-splits across
NIFTY's exchange freeze-quantity cap (1755) and only returns once every chunk
fills.
**Exit**: `placeExitSell()` places a resting **LIMIT** sell — chunked via
`chunkedSquareOffLimit` — at `entryAvg + target` immediately once the
buy completes, with no stop-loss and no live-tick confirmation gate (a resting
limit only fills at-or-better than its price). Fills are tallied in
`updateTrade` until the slot's full quantity is sold.
**ANT pair (current design)**: ANT holds up to two slots, one per option side
(`ant_call` / `ant_put`, `slotKey`). A lone ANT slot whose option tick falls
`stop` (config, default 10) below its `entryAvg` opens the opposite side
once, sized to the lone slot's still-open quantity, with its own +2 sell. The
original +2 sell is never cancelled. When a side's +2 sell fully fills while
the other side is still active, that side re-buys (`entryQuantity`, the root's
entry quantity) and rests its +2 again (`onSlotSoldOut`, `buyAndExit`). So
there are never more than two open trades, one per direction. Buys use
`chunkedBuyIndex`, so they split above the freeze quantity. A buy that fills
nothing becomes `'pending'` and is retried off the active side's ticks
(`retryPendingRebuys`, throttled). An ambiguous or partial buy becomes `'error'`
(manual review). The cycle ends when no side is active (`allBrokersFinished`).
**Re-buy is a resting limit, not a market buy**: a re-buy after a +2 fill (not the
first buy, not the hedge-opening buy) is a limit buy of the *same contract* at its
average sold price (`rebuyLimit`, set in `onSlotSoldOut`), split into freeze-quantity
chunks via `placeLimitBuyBare` (`placeRestingRebuy`). The slot sits in phase
`'resting'` (holds nothing, counts as active for the cycle but not as a hedge for
the other side). Fills arrive through `updateTrade` (`onRebuyFill`); once the whole
quantity fills, `completeRebuy` rests the normal +N exit. It rests until it fills, or
the other side is no longer open / the broker is stopped / EOD - then
`settleRestingRebuy` cancels it (`cancelRestingLimitBuys`), reads back what filled from
the broker and exits that part (nothing filled = the side stays out for the cycle).
`sweepRestingRebuys` (run from `finishIfFlat`) triggers that. `reconcile()` settles a
persisted `'resting'` slot the same way on restart.
**Drift re-place**: each tick of the resting contract (`checkRebuyDrift`) compares its LTP with the limit; once it is more than
`driftCancelPoints` (BulkPcrStrategy config, default 10, 0 = off; the same key also cancels the rest of a chunked entry buy that price runs away from, as in Hourly) above it, the limit
would never fill. If the hedge is still needed (the other side is held and its last tick is still below its entry, no stop/EOD)
the limit is cancelled and a new one is rested at the current price for the still-unbought quantity (`replaceRestingRebuy`;
what already filled is carried, not re-bought). No cap on re-places. If the hedge is no longer needed the re-buy is cancelled
and the side stays out (`settleRestingRebuy`).
**EOD (15:15)**: `eodCloseAnt` pulls each open ANT slot's resting sells
(`cancelRestingLimitSells`) and squares off the remainder (`chunkedSquareOff`).
Nothing re-buys after EOD (`eodDone`).
**Restart safety**: `reconcile()` restores each slot from its own persisted
`'selling'`/`'pending'`/`'done'` state. A persisted `'selling'` exit is never
re-placed unless the broker shows it gone (same rule as before). A slot caught
`'buying'` or in `'error'` becomes manual review. A legacy pre-pair `ant` record
is migrated to its side, inferred from the tsym's CE/PE suffix.
**Broker**: `getMonitorConfig()` returns `null` (self-monitored — no
GTT/bracket). Multi-broker fan-out via config `brokers: [...]` (falls back to
the legacy single `broker:` field if `brokers` is empty/absent) — runs each
configured broker's full buy→exit lifecycle independently
(`configuredBrokers()`, `enterOnBroker()`). `BrokerName` supports all four:
`kite`, `breeze`, `ant`, `prism` — `ant`/`prism` support (contract
resolution + pricing branches in `orderProcess.ts`'s `chunkedBuyIndex`, and a
real `squareOffLimit` implementation added for Prism, which previously had
none) was added alongside `BulkPcrAutoStartStrategy` below.
**Config keys** (`config.yml`): `enabled`, `broker` (legacy single-broker
fallback), `brokers` (preferred, multi-broker array), `quantity`,
`target`, `driftCancelPoints`, `right` (`call`/`put`/`none`),
`maxInvestment`, `logEnabled`, `stop` (ANT pair trigger, default 10), `maxLossPerOrder`, `maxProfit`, `hedgeTrailDistance`, `hedgeTargetFraction`.
(`maxLossPerDay` was removed on 2026-10-22, `maxLoss` before it, and `maxLossPerTrade` was replaced by
`maxLossPerOrder` on 2026-10-27. A config still carrying any of them is ignored, with a one-time WARN in the log.)

**Loss stop (`maxLossPerOrder`, optional, ships unset)**: a percent of this block's `maxInvestment`
(`10%` = 10000 on 100000), applied **to each order on its own**: the root leg and the hedge leg each have their own
cap, so with both at the cap the total loss is 2 x the cap. Loss figure of an order = that slot's open quantity marked
at its last live tick. Another side's gain, earlier cycles of the same side (a re-buy is a new order) and partial
fills do not offset it. Once an order reaches `-maxLossPerOrder`, its latch trips (`PnlStop`, a Mongo
`strategyLatches` doc keyed by `ownerType`, `userId`, `scope` = the slot key `<broker>_call` / `<broker>_put`, `day`)
and **that order is closed**: its resting sell is cancelled and its open quantity squared off (`eodSquareOff`). The
broker is **locked out for the rest of the day**: no new buys or re-buys, and `BulkPcrAutoStartStrategy` skips it at
every later slot. The broker's other order is NOT closed: it keeps its resting exit (a `maxProfit` trip still closes
everything). The other broker keeps running. One `ALERT` line is logged.

The lockout survives restarts: it is written to both the `strategyLatches` docs and the strategy's state doc
(`stoppedSlots`, plus `stoppedBrokers`), and reconcile re-applies it (a state doc from before per-order stops has no
`stoppedSlots`; its `stoppedBrokers` then locks both orders). A restored lockout also closes the tripped order and any
pending slot of that broker. If the lockout state cannot be read at all, the broker stays closed (fail-closed) until it can.
Only the admin `POST /strategies/BulkPcrStrategy/reset` clears it, or the local day rollover. The auto-start
re-arm (`reset({ keepStops: true })`) keeps the lockout. The admin reset takes `?userId=BulkPcr-NIFTY` to reset one instance
(default: every instance of the type) and keeps the day's realized P&L unless `?clearPnl=true` (2026-10-30).
No `maxLossPerOrder` (or 0) = off. A `maxLossPerOrder` without a usable `maxInvestment` fails config validation.
**Cooldown and per-broker investment (mandatory BulkPcr keys, added 2026-10-29)**: `maxInvestmentByBroker` (map broker -> rupees; keys may use
an alias such as `zerodha`) is each broker's investment cap, enforced per (strategy, broker) in the order process (`bookkeeping.getUserMaxInvestment(user, broker)`)
and the base of that broker's `maxLossPerOrder`/`maxProfit` percentages. Each `maxLossPerOrder` trip cuts the tripped broker's cap by
`lossInvestmentCut` (cumulative for the day, pushed to the order process by `setBrokerInvestmentCap`, reset at the day rollover or an admin reset) and,
after `lossCooldownSeconds`, releases that broker's loss lockout (`PnlStop.release`, both orders) so the next entry / auto-start slot can use it again;
nothing is re-entered by the release itself. Not released: a `maxProfit` lockout, a broker whose cut cap is <= 0, an unreadable latch, or while the broker
is still opening/closing (checked every 5 s). `lossCooldownSeconds: 0` keeps the lockout for the day. The cut and the release time are in the state doc
(`cutsByBroker`, `lossCooldownUntil`), so a restart resumes the cooldown. Known gap: if only the order process restarts, its cut is lost until the strategy next calls `loadStopLatches` (the next auto-start slot or a reconcile).

**Hedge trail exit (`hedgeTrailDistance`, points, optional, ships unset = off)**: applies to the hedge leg (the side
opened by the `stop` trigger) only; the root leg keeps its fixed `target` resting sell. With it set, the hedge
has **no resting sell**. Its target is `ceil(d * hedgeTargetFraction)` points above its entry (`hedgeTargetFraction` defaults to 0.5, i.e. `ceil(d / 2)`; 1 = the full loss of the leg it covers), where `d` is how far the other leg was below its entry when the hedge buy started (CE bought at 100, hedge opened at 90 -> 5; after that hedge closes, a new one opened with CE at 80 -> 10); `stop` is the fallback if that price is unknown. Reaching the target
only **arms** the trail (`TrailStop.ts`, one instance per slot; nothing is sold). Once armed, the exit level is
`max(entry + target, peak - hedgeTrailDistance)`: it follows the highest tick and never sits below the target. A tick at
or below it fires the exit: a **limit** sell for the open quantity, priced at that tick (so it is marketable) and never
below the entry, placed through the same chunked limit path as every exit. If the price then falls through the limit and
it is still unfilled after 3 s, it is cancelled and re-placed at the current tick (still a limit, never below the entry;
below the entry it just rests, as today's target sell would). The peak is persisted on the position (`trail`) and
survives a restart; a fired exit is persisted as `exitLimitPrice`, so reconcile/cancel re-placements reuse it. The mode (`trailDistance`/`trailTarget`) is fixed on the slot when its exit is set up, so a config change never flips a live hedge. `hedgeTrailDistance` requires `maxLossPerOrder` (validation), since the trail never sells below the entry. A
sold-out hedge re-buys exactly as before (a new cycle, trail reset). The EOD close and a loss/profit lockout close a
trailing hedge the same way as any slot.

**Profit stop (`maxProfit`, optional, ships unset)**: the same percent-of-`maxInvestment` form, but cumulative **per
broker for the whole day**, not per trade. Day P&L = realized over every slot cycle today (`dayRealizedByBroker`) +
open P&L of that broker's selling slots at the last live tick. Once it reaches `+maxProfit`, its own latch trips
(`PnlStop` kind `profit`, scope `<broker>:maxProfit`, field `maxProfitTripped`) and the broker gets the same lockout as
a loss trip: open slots closed at limit, no new buys or re-buys, skipped by `BulkPcrAutoStartStrategy` for the rest of
the day. The day's realized P&L survives a re-arm (`reset({ keepStops: true })`) and is cleared only by the admin
reset or the day rollover; it is persisted as `dayRealizedByBroker` and restored on reconcile. Its lockout is stored as
`profitStoppedBrokers`. A breach is checked on every tick and on every realized slot fill. Keep it above the hedge trigger (`stop` points on the put, about
7,800 at 780 qty), or the hedge has no room under the cap.

**Margin rejections (ANT)**: a margin-rejected buy is never re-sent unchanged. It gets ONE reduced-quantity
attempt (rounded down to whole lots, 5% headroom, from the shortfall the broker reports). If that fails,
or the rejection cannot be parsed, the side is abandoned for this cycle with an `ALERT`. Other "nothing
bought" failures retry at most 3 times with 10s/20s/40s backoff, then abandon. An abandoned hedge is never
reopened in the same cycle, and the other side's resting +N sell is left alone (the loss stops and the EOD
close are the backstop). A root entry rejected for margin is not retried; its slot ends `done` with an `ALERT`.
**`isRunning()`**: exposes `phase === 'running'` externally — used by
`BulkPcrAutoStartStrategy` to decide whether a scheduled re-arm should be
skipped.

### RecommendationStrategy / NiftyChangeStrategy (`RecommendationStrategy.ts`, `NiftyChangeStrategy.ts`, shared engine `LimitEntryStrategy.ts`) — config: `enabled: false`
Two simple limit-entry strategies. Both place a LIMIT buy (`placeLimitBuyBare`) on **every** broker in `brokers:` (each broker buys with its own full `maxInvestment`, not a split), size whole lots from the rupee budget (above one freeze quantity the entry is split into several resting limit buys at the same price, one per freeze-size chunk, tracked per order id), persist their state to `.<Type>.<userId>.json` (a restart never places the same entry twice), cancel an unfilled entry at `settings.eodCloseTime` (and after `entryTimeoutMinutes` when set; **not RecommendationStrategy**, see its bullet) and close a held position at `eodCloseTime` (default 15:10).
- **RecommendationStrategy** — one analyst recommendation per config block: `contract: '22750 CE'`, `entryPrice`, `targetPrice`, `completeStopPrice` (option prices at the recommended entry, kept as distances: `targetPrice - entryPrice` and `entryPrice - completeStop`), `maxInvestment` (per broker), `entryOffset` (default 5), `entryTolerance` (default 10, option-price points: if the contract's LTP read just before the order is MORE than this away from `entryPrice`, above or below, nothing is placed, one `ALERT: <tsym> LTP x is more than <tol> away from the recommended entry <entry> - entry not placed` is logged, and the recommendation ends like an unfilled entry: key used for the day, block written `enabled: false`; exactly at the tolerance still places; an unreadable LTP does not block; changing only the tolerance is not a new recommendation, so after a refusal set a new price or a changed recommendation to try again). Order goes in at `entryPrice - entryOffset`; after the fill the target/stop are **rebased automatically to the quantity-weighted average fill** (target = fill + targetDistance, stop = fill - stopDistance, rounded to the 0.05 tick; entry 130 / target 150 / stop 110 filled at 123.95 gives 143.95 / 103.95; a stop that would be <= 0 is held at one tick with an ALERT) and attached via the `attachProtection` order-process call (`order/attachProtection.ts`): **kite** = two-leg GTT (falls back to the in-app exitMonitor if the GTT call fails), **ant** = in-app exitMonitor (a bracket/cover order must be the entry order itself, it cannot be attached to a filled one), **breeze/other** = resting limit sell at the target + a tick-driven market stop in the strategy. Changing the contract/prices of a block is a new recommendation; the same one is never placed twice in a day. A recommendation that arrives while a trade is still open (order or position) is dropped and never picked up later. When the cycle ends (bought and sold, or the entry cancelled with nothing filled) the block is written `enabled: false` to config.yml, so nothing trades it again. Set a new one with the `recommend` skill (`.claude/skills/recommend/SKILL.md`: `recommend [INDEX] <strike> <CE|PE> <entry> <target> <stop>`). Breeze's REST API does have GTT (`POST /breezeapi/api/v1/gttorder`, `gtt_type: cover_oco`) but it is not wired in yet.
- **NiftyChangeStrategy** — at each `times` slot (BulkPcrAutoStart's rules: once per slot per day, never a slot before process start, 5-minute late window), Nifty's move is `ltp` at this slot − the reference from the live tick: the LTP seen at the previous slot today (held in memory, lost on restart), or the previous close for the day's first slot. A slot with no reference (earlier slot today not recorded) is skipped with an ALERT. The reference is kept in the strategy's state file for the day, so it survives a restart (2026-10-30). With `catchUpMissedSlot: true` the latest slot that came due before a restart (within the 5-minute window) still fires, subject to the same running-position and reference checks; older missed slots are skipped. Up → CE, down → PE, flat → skip. A move smaller than `minMovePoints` (config ships 10; 0/unset = any non-zero move) is skipped, like a flat one (2026-11-04: the 1.95-point 12:40 entry lost). Strike from `AntContractMaster.entryStrike`; limit = option LTP (ANT quote) − `limitOffset` (default 0, i.e. the LTP itself; config ships 0 - a limit below the market filled only on a dip, and all four of 2026-11-04's fills reversed to the stop); on the fill a resting limit sell at fill + `targetPoints` (default 5 in config). Stop loss: `stopLossPercent` (config ships 10%; `none` or omitted = no percentage stop: stop = fill × (1 − 10%) when set) wins over `stopLossPoints` (kept in config, used only when no percent is set; optional `maxLossPerLeg` rupee cap; helper `entryStop.ts`) is attached after the fill with the target via `attachProtection` (kite GTT, ant exitMonitor, breeze resting sell + tick stop); without it only the target sell and the `settings.eodCloseTime` close exist. Skips a slot while the previous slot's position is still open. Config: `times`, `maxInvestment` (per broker), `minMovePoints`, `limitOffset`, `targetPoints`, `stopLossPercent` / `stopLossPoints`, `entryTimeoutMinutes`.
- **RecommendationStrategy pending entry (2026-11-26).** It never cancels an entry on a timer: `entryTimeoutMinutes` (settings or block) is ignored, for the first buy and for the repeat / reverse buys. An unfilled or partly filled order rests until it fills, `eodCloseTime` or a cancel at the broker. 5 minutes after placement each entry order still open (per broker, per freeze chunk) logs `ALERT: entry PENDING <n> min: <broker> <tsym> filled <f>/<qty> @ <price> order <id> - no target/stop on unfilled <n>`; `<f>` is the broker's filled quantity as the pending-order poller last saw it (`getPendingBuys`, `?` when it reports none: Breeze never does), and a second ALERT line says so when a part is filled but not booked. Once per order; repeated only when the filled quantity grows (at once for the first filled quantity, then at most every 5 minutes). Saved in the state file (`pendingAlerts`), so a restart does not repeat it. Nothing for filled, cancelled, rejected or finished entries, or while the block is disabled. Both lines reach `monitor-strategies-alerts.sh` as `!!!` lines. **Protection gap:** target/stop go on booked fills only and the order process books a resting order's fill when it completes or is cancelled, so a part filled while the order stays open has no target/stop (and is in no P&L total) until then; cancelling the rest at the broker books and protects it. Completed freeze chunks are protected as they complete. While an entry is pending, a new recommendation on the block is dropped and a pending repeat / reverse on another broker waits.
- **RecommendationStrategy `repeat` / `reverse`** (booleans, default `false`; pure rules `recommendationCycle.ts`, progress in `state.rec`, saved with the state file). Both act ONLY after a trade that sold at its target (average sell >= the rebased target); a stop, an end-of-day close or an unfilled entry ends the strategy as before. The block stays `enabled: true` until the last stage ends.
  - `repeat: true`: after the first trade's target, buy the same contract again, one LIMIT buy at the same order price (`entryPrice - entryOffset`), same target/stop distances rebased to the fill, sized from `maxInvestment`. That second trade ends the strategy, unless `reverse` is also true.
  - `reverse: true`: after the last target (the first trade when `repeat` is off, the repeat when it is on), wait for the option to fall back to `entryPrice` or below (watched on ticks), then on the next NIFTY tick buy the OPPOSITE right at the ATM strike (NIFTY ltp rounded to 50, nearest expiry) with a limit at that option's LTP, same distances. That trade ends the strategy. A reverse still waiting at the end-of-day close ends the strategy.
  - No max-profit limit stops a re-entry (see "Global maxProfit"). Brokers whose trade did not reach its target drop out of the sequence; the next step starts once every broker's current trade is over (not broker by broker). Validator: both keys must be `true` or `false`.
Test: `node dist/test/limitEntryStrategies.test.js` (stubbed OrderClient), `node dist/test/recommendationCycle.test.js` (pure rules).

### BulkPcrAutoStartStrategy (`BulkPcrAutoStartStrategy.ts`) — config: active, `enabled: true`
Scheduled auto-arm wrapper around `BulkPcrStrategy` — doesn't place any
orders itself, only flips `BulkPcrStrategy`'s own `config.yml` block and
`enabled` flag. At each configured `times` HH:mm slot (default
`['10:35', '11:35', '12:35']`), attempted at most once per day per slot
(mirrors `GoodMorningStrategy`'s snapshot/confirm late-window-skip pattern,
`LATE_WINDOW_MINUTES = 5`):
1. Looks up the live `BulkPcrStrategy` instance via
   `strategies.getByUserId('BulkPcrStrategy')`.
2. If `target.isRunning()`, skips this slot (logs and moves on — the next
   scheduled slot will try again).
3. Otherwise calls `target.reset()` (clears any stale `phase='done'`/
   `positions` from a previous cycle), writes this wrapper's own `quantity`/
   `brokers` onto `BulkPcrStrategy`'s `config.yml` block along with
   `enabled: true`, and calls `strategies.syncFromConfig()` so the live
   instance picks up `enabled` immediately. Every other `BulkPcrStrategy`
   config key (`target`, `driftCancelPoints`, `right`,
   `maxInvestment`, `logEnabled`) is left exactly as already set in its own
   block — only `quantity`/`brokers`/`enabled` are overwritten.
**Config keys** (`config.yml`): `enabled`, `times` (array of `HH:mm`
strings), `quantity`, `brokers` (array, written onto `BulkPcrStrategy`'s own
config when armed), `catchUpMissedSlot` (default off).
**Restart catch-up** (`catchUpMissedSlot: true`, added 2026-10-30): a slot earlier than the process start is normally skipped. With the
flag, the single LATEST slot that came due before the start, and only if it is within 5 minutes, is armed through the normal
`attemptStart` guards: the durable armed-slots record (a slot that already ran is never redone), the target not running or in a broker
error (so no earlier slot is still open), the loss-stop / latched-broker filter, and `enabled`. Older missed slots are skipped for good.
Log line: `CATCH-UP: <slot> slot came due at ...`.
**Stuck error state**: before reporting `STUCK`, an auto-start calls `target.recoverFlatErrors()` - an `error` slot whose contract is flat at
the broker (live quantity 0, no pending sell) is cleared, a possibly-live-remainder latch is not. A `[NOT_PLACED]` refusal (investment cap,
not connected) of a buy is a definite refusal and no longer latches `error`. The STUCK alert is logged once per cause.
**Hedge re-buy and the investment cap**: a BulkPcr re-buy after a +2 target hit (and a hedge top-up) is sent with `hedgeRebuy`, so the order
process skips only the max-investment gate for it (`bookkeeping.canPlaceOrder(..., skipInvestmentCap)`, strategy pseudo-users only).
**Margin-shrunk hedge top-up**: when ANT rejects a hedge buy for margin and the one smaller retry fills, the missing lots are remembered
(`topUpQty`) and bought later on the SAME contract (`topUpSlot`, every 30 s, at most 3 attempts) while the sibling is open: the resting sell
is cancelled (fills booked), the lots bought, and ONE resting sell re-placed for the blended entry. Trailing hedges are not topped up.
**Requires** `BulkPcrStrategy` to be present (even if `enabled: false`) in
`config.yml` — this wrapper only arms an existing instance, it never creates
one.

### ContinuousStrategy (`ContinuousStrategy.ts`)
**Entry ("T1")**: `processNiftyQuote` (`:222`) gates on enabled/time-in-range
(own override: 09:30–15:00)/not-already-ordered/cooldown, then resolves
direction via PCR (`resolveEntryRight`, `:199`), re-checked at most every 5
minutes (`PCR_RECHECK_MS`, `:14`) over a ±300-point window around spot
(`fetchPcrIfDue`, `:170`). If `cfg.momentumEnabled`, `MomentumSignal`
(`MomentumSignal.ts`) can veto an entry if ATM CE/PE order-book imbalance
(tbq/tsq) actively disagrees with PCR's direction (never blocks by itself if
inconclusive). If `cfg.right` is set, PCR must agree with it. On a resolved
direction, opens a root leg via `legManager.openRootLeg()`.
**Sizing**: `initialQuantity` config key, per `LegManager.openRootLeg`.
**Exit**: entirely delegated to `LegManager` (target/adverse-ladder/
square-off/refill — see shared section above); `getMonitorConfig()` returns
`null` (`:278`).
**Broker**: `config.yml` says `broker: breeze`, but unread by code — real
broker is per-user (see gotcha above).
**Restart safety**: `reconcile()` (`:115`) restores open legs from broker
trades via `legManager.restoreFromOpenTrades`.
**Config keys**: `enabled`, `broker` (informational), `initialQuantity`,
`stop`, `completeStop`, `postAverageTargetDistance`, `minPremium`,
`maxInvestment`, `maxProfit`, `spawnQuantityMode`, `averageQuantityMode`,
`right`, `marketSentiment`, `maxLevels`, `cooldownSeconds`,
`refillCancelDistance`, `logEnabled`, `momentumEnabled`, `momentumTimeoutMs`.

### SimpleContinuous strategies: how each sizes its hedge (`initialQuantity` 65)
- **SimpleContinuousStrategy**: the same quantity as the leg that caused it.
- **SteppedSimpleContinuousStrategy**: grows by a fixed amount with each step: 130, 260, 390 (3 steps; SizedByNeed keeps 4).
- **DoubledOnceSimpleContinuousStrategy**: 2 x the quantity of the open leg it protects, the same every time (CE 130 -> PE 260 again and again; CE sold, PE 260 left -> CE 520). `DoubledAlwaysSimpleContinuousStrategy` doubles with every hedge bought against the same open leg: 130, 260, 520 (2, 4, 8 x initialQuantity), stopping at step 3.
- **AddOnStopSimpleContinuousStrategy**: SimpleContinuous that adds `initialQuantity` to the opposite open leg when a leg reaches its stop (one add per step).
- **AveragingStrategy**: one leg, no hedge; buys the same contract again at every fall of a configured step below the last buy price (see its section).
- **SizedByNeedSimpleContinuousStrategy**: only what recovers the open loss plus the goal (65 x `target`) after booked hedge profit, up to the Stepped size.

### Continuous hedge strategies: common rules (2026-12-09)
SimpleContinuous, SteppedSimpleContinuous and ScaledHedged share `src/strategy/ContinuousHedgeBase.ts` (ScaledHedged also `ScaledHedgeBase.ts`). These rules override anything older in the sections below:
- **Entry**: a new root waits for `settings.entryStartTime` (default 10:00). Hedges do not wait.
- **Entry side**: read by `ContractSelection.getContractByPcrAndSurplus` from the order-book surplus (tbq - tsq of the CE at the strike at or above spot and of the PE at the strike at or below it; the larger positive one wins). The strategy forwards option ticks to its `MomentumSignal` for that read, which repeats at most every 5 s. This applies to the first root and to every re-selected root.
  - PCR and the surplus must favour the same side; if they disagree or either is missing there is no entry yet. SimpleContinuous, SteppedSimpleContinuous and ScaledHedged have the block key `entryUsesPcr` (boolean, default `true`): `false` lets the surplus alone pick the side for that block, and PCR is not fetched (a missing or failed reading, equal surpluses or neither positive then means no entry yet). The config validator rejects a non-boolean value, and the key on any other strategy type.
- **No same-side re-buy**: a leg closed at a profit with nothing else live (no other open leg, no buy in flight or waiting) is not re-bought. It is marked `restarted` (as are earlier closed roots), the root gate opens and the entry picks the next root. A same-side buy happens only while the opposite side is open. Applies to every leg, not only a never-hedged root.
- **Hedge trigger**: a leg `stop` below its entry is hedged when no opposite leg is open.
- **Price condition** (`hedgePriceMet`): a hedge for an OPEN leg is bought only while a tick of that leg at most 10 s old is at or below entry - `stop`, whatever asks for it. A leg closed at target while exactly one other leg is open buys nothing for itself: the open leg is protected now if the condition holds, else from its first tick that meets it (`protectOpenLeg`). The same holds when a restart's reconcile finds that close (its follow-up is ended, nothing is queued; SimpleContinuous, AddOnStop and ScaledHedged since 2026-12-22, the Stepped family before).
- **One per side**: `onePositionPerSide` from the strategy block.
- **Target and stop are fixed (2026-12-16)**: every leg sells at `entry + target` and is exited at `entry - completeStop` (no `completeStop` = no stop), whatever its hedge level or quantity. The level-based stepping (`hedgeStepPoints`: target down and stop up per hedge level) is removed, with the re-pricing of a resting sell it needed; a `hedgeStepPoints` left in a config block is ignored. The hedge level (`floor(protected leg's fall / stop)`, at least 1) still sizes the ScaledHedged hedge.
- **Steps restart after a completeStop (2026-12-11, `restartStepsAfterStop`)**: applies when a leg's fill came from the completeStop exit (not `sellDrift`, target, EOD or max profit), once the leg is fully sold. For an open leg of the opposite right, the next hedge is `initialQuantity` instead of the size from that leg; after it SimpleContinuous stays at `initialQuantity`, SteppedSimpleContinuous goes through its steps 1-4 again (130, 260, 390, 520), ScaledHedged goes back to `initialQuantity x (level + 1)`. Its level is counted from its price at the restart (SteppedSimpleContinuous: the `initialQuantity` buy is level 1, then level = step). The price condition, `maxHedgeQuantity` and `maxInvestment` apply as before. Older queued follow-ups of closed legs wanting the freed side are dropped. The exited leg's own follow-up is unchanged. State fields: `ladderQty`, `levelFrom`, `levelReset`, `stopExit`, `stepBase`, `noStepDown`.

### SimpleContinuousStrategy (`SimpleContinuousStrategy.ts`)
**Entry**: ONE root per day: the order-book surplus side, which PCR (>1 PE else CE, re-fetched every 5 min) must agree with (common rules above; `entryUsesPcr: false` drops PCR), at market, gated by **half** of `maxInvestment` (2026-12-14; per broker, `maxInvestmentByBroker` when set), so the other half is left for the hedge; the hedge is not gated by it. The half is applied twice: when the strategy sizes the buy from the contract's premium, and again in the order process at the price the order goes in at (the best bid), which cuts the order to the whole lots that fit, or refuses it when not one does (`util/buyBudget.ts`; ScaledHedged applies it to root and hedge buys alike). `initialQuantity` > 0 (with or without `onePositionPerSide`, which only limits open legs per side) is the most the root buys: it is cut to the whole lots half of `maxInvestment` pays for. When `initialQuantity` <= 0 the root buys as many whole lots as that half pays for at the picked premium, capped at the NIFTY freeze quantity (1755). Not one lot fitting means no root. A re-selected root (after a target close or a `reset`) is sized the same way; a partly filled root is not topped up. The hedge buys the root's filled quantity. After a completeStop restart a hedge is `initialQuantity` when that is > 0, even if the root was cut below it. SteppedSimpleContinuous and ScaledHedged do not halve. After it every order is a hedge. **First order at a profit (2026-11-13):** when the root's sell fills at a profit and no hedge was ever needed (`!hedged`, nothing else open), it does NOT buy the same direction again: the leg is marked `restarted`, the one-root gate opens and the next Nifty tick runs the contract selection (entry side, premium floor, ATM pick) for a fresh root, so a day can hold several roots, one after another. A root that already had its hedge, and every hedge leg, keeps the old rule (profit -> the same right again, loss -> the opposite).
**Exit**: right after each fill a resting limit sell at entry + `target`. Stop loss (`completeStop`, points, optional; absent / 0 = none): a leg at entry - `completeStop` has its resting sell cancelled and the rest sold at market.
**Trailing exit (`trailPoints`, points, optional; absent = off; SimpleContinuous, SizedByNeed, Stepped, DoubledOnce, DoubledAlways and AddOnStop; not Averaging / ScaledHedged, 2026-12-18; `src/strategy/TrailExit.ts`, hooked in `ContinuousHedgeBase`)**: no resting sell is placed. Once a leg has traded at or above entry + `target` it is sold at market when its price falls `trailPoints` below its highest tick since entry (`leg.peak`, saved once at or above the target, so a restart keeps it; a carried leg starts without one). The sell goes through the stop-loss exit path of `legExit.ts` (label `TRAIL`; the completeStop and `sellDrift` are checked first) and is followed up like a profit close. The profit is not capped at the target and depends on ticks (nothing rests at the broker). A non-positive value, or the key on another strategy type, is refused by the config validator.

**Sell drift (`sellDrift`, points, optional; absent = off; SimpleContinuous and ScaledHedged, 2026-12-01)**: when a leg's recorded resting sell price minus the option's price is at least `sellDrift`, the resting sell is cancelled (a failed cancel is retried after 10 s; nothing is sold while it may still rest) and the unsold quantity is sold at market through the same path as the stop loss (`src/strategy/legExit.ts`; whichever rule holds first sells, never twice). The loss is booked by the fill and the leg is followed up like any closed leg: nothing if it was already hedged and the chain is alive, else a hedge (loss: opposite right; profit: same right), also when nothing else is open (the one-root gate does not end the chain). While the sell is out (until its fill is booked, at most 60 s) no resting sell is placed and no other path sells the leg; a restart in between is recovered at reconcile (the follow-up waits for the Nifty-tick retry). A leg with no recorded resting sell price is not matched (its sell is placed first). Not evaluated after the maxProfit trip or EOD, nor while disabled. The distance is from the resting sell, so with `stop` 10 and `sellDrift` 50 the leg is sold 40 below its entry; a `sellDrift` at or below `stop` would sell a leg at or above its entry.
**Stopped leg: no add to the opposite side (reverted on the user's instruction 2026-11-26, source cc8708b).** The 166d3ef follow-up (buy the stopped quantity on the opposite right) is removed: the stop itself buys nothing. The hedge-once chain and the last-leg rule are unchanged (when the stopped leg was the last one open, nothing is waiting or in flight and it was already hedged, the chain continues from it with a new leg of the same quantity on the opposite right). A leg that received an add before the revert went live keeps its blended entry and quantity from the state file.
**Hedge (re-hedged per `stop` step, unlimited chain; 2026-12-04)**: every open leg, root or hedge, is hedged by buying the opposite option at the strike nearest the money (ATM) when it falls to entry - `stop`, again at entry - 2 x `stop`, and so on. Each hedge is sized by the leg's total drop: `initialQuantity + drops x initialQuantity`, whole lots (65 -> 130 -> 195 -> 260 ...). A leg whose sell fills at target buys its opposite option at `initialQuantity` only when no other leg is open; while another leg is open it buys nothing and that leg is hedged at its next step. The hedge leg gets its own resting sell and is hedged in turn. Hedge buys ignore `maxInvestment`.
**No double-up (removed 2026-11-13, user's decision).** A hedge leg's profit sell used to buy its still-open parent's contract again (once per leg); that is gone, as it already was in ScaledHedgedStrategy. Nothing else changed (root sizing, one-time hedge chain, `onePositionPerSide`, `maxProfit` lock, first-order rule, resting sells at entry + `target`, EOD close). **Existing positions**: a state file written before the change keeps its legs as they are: the old fields `doubled` / `doubleDue` are optional and ignored (a leftover `doubleDue: true` triggers no buy), a leg's quantity is whatever the broker holds (e.g. 1170 = 2 x 585 from an earlier double-up; reconcile accepts it, no orphan adoption), its resting sell is kept at the recorded `sellPrice` (a re-placed one rests at the leg's blended entry + `target`, e.g. 154.744 -> 164.75), and the `maxProfit` sum uses its `pnlRef`/entry. A loaded leg places no order at load. Trade reports of earlier days may still show a blended double-up exit.
**maxProfit (2026-11-09).** When this broker's total P&L, CE and PE legs together (realized fills since counting started + each open leg valued from its reference price at its last tick), reaches `maxProfit` rupees, the log prints `MAX PROFIT TRIPPED` (a `!!!` line in the alerts feed), every open leg is closed by a LIMIT sell that locks the cap (2026-11-13; the trip is judged on the last tick, the exit never dumps at the bid: 10:53 the old cancel-and-sell-at-the-bid booked 4732 on a 5044 trip of a 5000 cap). Per leg, `clearPrice` = tick-rounded-up `pnlRef + (cap - realized - the other open legs' gain) / remaining` (other legs counted at their resting-sell price, else their last tick; `src/strategy/maxProfitLock.ts`). **A lock sell never moves lower** (user's rule 2026-12-01; live 10:24:20 a 520 lock sell at 110 was re-placed at 108.95): the trip's own sell (`lockPrice` on the leg, persisted) is cancelled only when it sits below `clearPrice`, and is then raised; one the market fell under stays and may go unfilled. A leg's other resting sell found at the trip (its target) is kept only at `clearPrice`, or above it but at/below the last tick LTP (`keepTripSell`). A sell to be replaced is cancelled (confirmed at the broker: a failed cancel places nothing, a cancel that saw part of it fill places nothing until the next pass sizes what is really left) and one limit sell for the unsold quantity is placed at `tripSellPrice` = max(`clearPrice`, the marketable floor = last tick LTP less 5%, tick-rounded; no tick yet = `clearPrice`), and never below the leg's earlier `lockPrice`; each leg's price counts the others' resting prices; the leg stays open until that fills, so the booked total is at least `maxProfit` whenever it does. **Floor (2026-11-13 14:35).** When other legs already realized more than the cap, `clearPrice` can be far below the market (41 on a 126 leg) and Breeze refused it as outside the exchange price band; a limit sell below the bid fills at the bid anyway. So the sell goes at the floor; the floor is derived from the tick LTP every leg already carries (same for Kite/ANT/Breeze/Prism, no extra quote call). Guarantee: the placed limit is always >= `clearPrice`, so every fill books at least what `clearPrice` assumed and the total stays >= the cap; the cap is a floor on the total, never a target (a fill above the limit books more). A refusal backs off 5/10/20/40/60 s per leg (`TripGuard`, in memory throttle only), logs in full on failures 1, 10, 20..., and tightens the floor buffer 5% -> 2% -> 0 (the LTP, always inside the band). **Fill-event lag.** After a cancel that reported a fill, nothing is placed until the order side's held quantity equals the leg's remaining (the fill events booked), or 60 s pass; a leg the order side holds nothing for is awaited then closed neutral (closeOutside); a 'nothing sellable' refusal on a trip sell with nothing held gets the same 60 s grace, then closes the leg instead of looping an ALERT. The GLOBAL maxProfit monitor (`globalMaxProfit.ts`) uses the same floor, keep rule and backoff. It is re-evaluated from Nifty ticks every 5 s (idempotent: it runs for an already tripped strategy on every Nifty tick pass, no trip event needed, so a restart or a code load re-prices a restored resting sell from the next tick; a reconcile places nothing); a leg still waiting for its reference tick is skipped. There is no automatic drop to the bid: if price falls through `clearPrice` and never returns the leg stays open until the EOD close (which still cancels and sells at the bid). No new root, hedge or resting sell is placed for the rest of the day; the trip is persisted in the state file (`profitTripped`, `realizedPnl`), so a restart stays idle. Counting starts at the first load of a state file that has no `pnlStarted` field, or at `reset()`; a leg that was open then is valued from its first tick after it (`pnlRef`), so earlier P&L does not count. Re-arm: `POST /strategies/SimpleContinuousStrategy/reset` (or delete the day's state file when flat).

**Stacking limits (two modes)**: (1) `onePositionPerSide: true` (flag, default off, ships ON in config.yml, added 2026-11-09): at most one open CE and one open PE at a time (they may coexist). A hedge for a side that already has an open leg (or a hedge buy in flight on it) is not placed: the leg stays un-hedged (`hedgeWaiting`) and is retried from Nifty ticks every 5 s until that side is free, open legs and closed ones alike. `maxLegsPerSide` is ignored in this mode. (2) Without the flag, the older stacking guard (`maxLegsPerSide`, optional, config ships 5): a new leg (hedge) on a side that already has `maxLegsPerSide` open legs waits until Nifty has moved back toward the root by `stackRecoveryPoints` (default 20) from the most adverse Nifty level at which an open leg on that side was bought (`niftyAt`: CE side needs Nifty that far above its lowest, PE side that far below its highest). The leg stays un-hedged (`hedgeWaiting`); an open leg is retried by its own ticks, a closed one from Nifty ticks every 5 s. Adopted legs have no `niftyAt` and never block. Unset = no limit.
**Unconfirmed hedge buy**: a hedge buy that times out is resolved against the broker instead of latching manual review at once: the resting buy is cancelled (`cancelRestingLimitBuys`) and the live quantity read (`getLiveQuantity`). Nothing held -> the hedge flag is cleared and the hedge retried on the next tick; held -> adopted as the hedge leg (price from the broker's open trades) with its resting sell; cancel failed or broker unreadable -> manual review as before. A refused (`[NOT_PLACED]`) buy simply retries.
**Unconfirmed root buy** (SimpleContinuous and ScaledHedged): when the outcome stays unknown after that check, the strategy goes to manual review and keeps the `pendingRoot` record, across a restart or reset too. No root is bought while it exists; it is checked against the broker again from Nifty ticks (nothing held -> dropped; held -> adopted as the root).
**Stranded resting sell (2026-12-22 for SimpleContinuous and its variations; ScaledHedged before)**: a leg the restart's reconcile finds no longer held is closed neutral, and if a resting sell was recorded for it the leg is flagged `cancelSell`. Once the strategy is enabled, a Nifty tick cancels that contract's resting sells (`cancelStrandedSells`, at most once a minute until it goes through), but only when no open leg of the strategy holds the contract: on a shared broker account the sell could otherwise sell another user's lots. A reconcile itself never trades.

**Insufficient funds (2026-11-26)**: a buy the broker refuses for insufficient funds or margin (`insufficientFunds.ts`, matched on the broker's own words) is reported with one `ALERT` and never retried. A hedge: the leg is marked `noFunds`, nothing more is bought for it or for the chain behind it, its resting sell and stop loss stay. A root: `rootNoFunds`, no root for the rest of the day. `reset` re-arms the root (not an open `noFunds` leg). Same rule in ScaledHedgedStrategy. **Rejected hedge buys (2026-12-22)**: a hedge buy is retried only after a network error (timeout, connection, DNS, 429, 5xx: `isNetworkError` in `util/brokerRetry.ts`). Any other refusal (tick size, price band, session, invalid order, ...) gives the hedge up the same way: one `ALERT` "rejected (not a network error) - not retried", the leg marked `noFunds`. Applies to SimpleContinuous, SteppedSimpleContinuous (DoubledOnce / DoubledAlways / SizedByNeed / AddOnStop), ScaledHedged and ProposedScaled; root and add buys keep their own rules. A buy whose outcome was unknown and that the broker shows as cancelled with nothing filled is still retried. Sells are unaffected. Tests: `insufficientFundsNoRetry.test.js`, `insufficientFundsReason.test.js`.
**Overnight carry (2026-12-17; SimpleContinuous and its variations, ScaledHedged)**: on a new day an open leg the order side still holds is taken back as its own leg (own quantity, entry, target, stop; the resting sell is read back, or placed again if it expired), with no alert. No new root is bought while a carried leg is open. A quantity the platform's own sells cover is closed with a plain line (not counted in today's P&L); a quantity neither held nor sold by the platform is ALERTed once. Day P&L starts at zero and values a carried leg from its entry.

**State**: `.SimpleContinuousStrategy.<userId>.json` (per day); `reconcile()` checks it against the broker's open trades and pending sells and adopts unknown positions. EOD close at `settings.eodCloseTime`.
**Backtest**: `npm run backtest:simpleContinuous [-- --allDays <dir> --verbose --maxProfit N --target N --stop N --completeStop N --maxInvestment N]` (`src/tools/SimpleContinuousBacktest.ts`, default dir `~/work/data/backups`, needs `Quote.csv`, `OptionQuote.csv` and `Pcr.csv` per day). Replays ticks through the real class with a broker mock: buys fill at the last tick price, a resting sell fills at its limit on the first tick at or above it, `Date.now()` is the tick time, PCR is the latest `Pcr.csv` row, nothing closes at EOD (open legs are reported at their last price). One simulated broker; optimistic (no slippage or spread).
**Config keys**: `enabled`, `brokers`, `initialQuantity`, `maxInvestment`, `target`, `stop`, optional `completeStop` and `sellDrift`, **`maxProfit`** (an amount in rupees, per broker; required in the block OR as `settings.maxProfit`; no default in code, a non-positive / `%` value is rejected by the config validator and a missing one blocks entries), optional `onePositionPerSide`, `grid` (below), `maxLegsPerSide`, `stackRecoveryPoints`, `entryUsesPcr` (default true; also read by SteppedSimpleContinuous and ScaledHedged); a leg whose sell fills at a profit is always followed by the SAME right (root and hedge legs), an adverse-move hedge or a sell at a loss buys the opposite right (fixed, not configurable). The root premium floor (100) is a constant in the file.
**Hedge buy fill wait (2026-12-18, user's rule).** The 300 s buy fill wait (`settings.entryTimeoutMinutes`, default 5 min) applies to a FRESH buy only (the root, a new cycle). In SimpleContinuous and its variations (Stepped, SizedByNeed, DoubledOnce, DoubledAlways, AddOnStop; Averaging's hedge too, its own add buys keep 300 s) a HEDGE buy (the opposite-right hedge, the same-direction `(target met)` re-buy, the AddOnStop add) waits 30 s (`HEDGE_BUY_FILL_WAIT`, `src/util/fillWait.ts`): the hedge loses its purpose if it waits longer. Unfilled after 30 s the order is cancelled (the broker's book is re-read) and the SAME quantity, less any partial fill the cancel caught, is bought at once at the market (a limit at the best offer: the platform places no true MARKET orders), also waiting at most 30 s; no step is given back and no retry loop follows. A cancel that failed or an unknown fill state is never re-bought (double-buy risk): it goes the unconfirmed-buy route as before. Kite and Breeze (`OrderClient.buyContractBare` `hedgeMarket`, `chunkedOrder.marketBuyBareChunked`); `maxInvestment` is applied to the market order too. After a restart a recorded pending hedge / add is left alone for two 30 s waits (not 300 s) and then settled from the broker. ScaledHedged, ProposedScaled, BulkPcr and every other strategy are unchanged.

**Grid (`grid: true`, 2026-12-16; default `false` = everything above exactly as before)**: for SimpleContinuous and its variations (Stepped, SizedByNeed, DoubledOnce, DoubledAlways, AddOnStop) and ScaledHedged (not Averaging: `grid: true` is refused there by the config validator, as is a `grid` without `stop` > 0). **The grid only fixes the limit price of a buy; it never decides when to buy** (the strategy's own rules do, and DoubledOnce / DoubledAlways / Stepped keep their own sizes). The grid of a right is the entry price of its first leg of the day (the root, or the first hedge of that right) plus multiples of `stop`: first buy 100, `stop` 10 gives 110, 120, 130, ... (and 90, 80 below). A hedge or follow-up buy of that right is placed as a limit buy at the grid price at or below the price it would have been placed at (premium 113: limit 110; premium 125: limit 120), instead of the best bid, so a follow-up lands exactly one grid step from the first buy and not 3 points past it; the larger hedge quantities then still end in profit at the stop. The first buy of a right (the root) has no grid yet and keeps the normal order price. The order waits 60 s for the price to come back to the limit (a hedge buy of the SimpleContinuous family, see **Hedge buy fill wait**): it fills when the market is at or below it; unfilled after that it is cancelled and the same quantity is bought at the market (ScaledHedged keeps the normal buy wait). `maxInvestment` is applied at the limit price. One contract's grid is read from the first leg of the right even if a later buy is another strike.

**Buy fill wait**: every platform buy (a resting grid buy included) waits `settings.entryTimeoutMinutes` for its fill (5 when unset or 0), then is cancelled and the strategy decides again. It is read by all brokers' buys, not only these strategies; a block-level `entryTimeoutMinutes` on a SimpleContinuous block has no effect. The backtest broker rests and cancels limit buys the same way.

### AveragingStrategy (`AveragingStrategy.ts`, 2026-12-15)
One leg and no hedge. The root is the order-book surplus side (`entryUsesPcr` default **false** here: the surplus alone; true adds the PCR agreement) at market, `initialQuantity` (>= 1 lot), with a resting sell at average + `target`. Every time the price falls `stepDistances[k]` points below the **last buy price** (the root's fill, then each add's fill; not the average) the same contract is bought again: `addQuantityMode: double` (default) buys `initialQuantity x 2^(k+1)` (65 -> adds 130, 260, 520, 1040, 2080 = 4095 held after 5 adds), `same` buys `initialQuantity` each time. `stepDistances` (required list of positive points, e.g. `[50, 40, 30, 20, 10]`) sets both the distances and the number of adds; after the last one nothing more is bought. One add per tick; the next step is measured from the new add's fill price. **Each add is its own order (2026-12-16)**: a new leg of the same contract with its own entry, target (entry + `target`), stop (`completeStop` from its own entry) and resting sell; nothing is blended and no resting sell is re-priced. The ladder (`avgDone`, `lastBuy`) moves to the newest add; when that add closes, the leg before it drives the ladder again (so its step can buy again). A buy or sell above the freeze quantity is split by the order process. **`maxInvestment`** (rupees, per broker, required; ships at 200000): the root must fit under it (cut to the whole lots it pays for), and an add is cut to the whole lots that fit in the free part of it (open cost of every open leg); when not one lot fits nothing is bought and the step is tried again 30 s later. With 200000 the full 4095-lot ladder is therefore reached only at premiums of about 48 or less. A block without a valid ladder, `maxLoss`, `maxInvestment` or `initialQuantity` takes no entry. **`maxLoss`** (rupees, required, per broker): realized + unrealized P&L <= -maxLoss closes every leg at market and nothing is ordered until `reset()` (`state.lossTripped`, label `MAX LOSS`); `maxProfit` (rupees, global rule) works as in SimpleContinuous (locked sells). Optional `completeStop` / `sellDrift` (points) as in SimpleContinuous. After the target sell at a profit the contract selection runs again for a new root; after any other close (completeStop, sellDrift) the strategy stays idle for the day. An add refused for insufficient funds is reported once and ends the ladder; an unconfirmed add is recorded (`pendingAdd`) and settled against the broker. State file `.AveragingStrategy.<userId>.json` (`avgDone`, `lastBuy` on the legs). Block ships `enabled: false`. Tests: `node dist/test/averagingStrategy.test.js`.

### AddOnStopSimpleContinuousStrategy (`AddOnStopSimpleContinuousStrategy.ts`)
SimpleContinuousStrategy with one addition (2026-12-15). When an open leg falls by `stop` steps and the opposite leg already exists (SimpleContinuous buys nothing then), `initialQuantity` more of that opposite leg's own contract is bought and added to it (CE 65 -> 130). With no opposite leg the normal hedge is bought. One add per step of the falling leg (2026-12-18, replaces the alternation between the legs): each `stop` points a leg falls below its entry is one step (`leg.addServed`, persisted per leg); the hedge buy counts as the steps so far, then every further step adds `initialQuantity` to the opposite leg while it is open (PE falls 50 with `stop` 10: hedge CE at step 1, then 4 adds). A step is served once (a price wobbling around it buys once), a jump over several steps is caught up one add per tick, added legs are not triggers, a new leg of the same side starts at 0, and a leg saved without the field takes its current step as served. **Each add is its own order (2026-12-16)**: the lots are a new leg of the same contract (`added`, no hedge or follow-up of its own) with its own entry, target (entry + `target`), stop (`completeStop` from its own entry) and resting sell; the opposite leg is left as it is. Fills of a contract held as several legs are matched to the leg whose resting sell is at the fill's price; a reconcile shares the broker's quantity and resting sells between the legs by price. `maxInvestment` limits an add to the lots that fit in its free part (none fit: no add, step not used). `initialQuantity` must be > 0. **`grid: true` does not price the add (2026-12-18)**: the add is bought at the normal order price (best bid) when the step is reached, not at a grid level below the market (that limit rested unfilled, timed out and the step was never bought); the grid still prices the hedge buy. An unconfirmed add is recorded (`pendingAdd`) and settled against the broker. `trailPoints` (below) applies; the block ships `trailPoints: 6` (Dec-17 backtest without the max-profit latch: net 7,514 vs 2,847 without it; one day, no slippage; `docs/reports/addonstop-variants-2026-12-17/`). State file `.AddOnStopSimpleContinuousStrategy.<userId>.json`; `addSteps`, `pendingAdd` (with its `step`) and the legs' `addServed` in it.

### CombinedProfitSimpleContinuousStrategy (`CombinedProfitSimpleContinuousStrategy.ts`)
SimpleContinuousStrategy with no stop loss. **`target`** (points, optional, 2026-12-24; absent / 0 = nothing ever rests): a lone unhedged leg (the only open leg, no buy in flight, no hedge owed, not down `stop`) has a resting limit sell at entry + `target`, and the root-alone rule below does not sell it; a lone leg sold there ends the cycle and a fresh root is selected. When that leg is down `stop` the resting sell is cancelled first, and the hedge (2 x the quantity still held) is bought only once nothing rests and every sold quantity is booked. With a hedged pair nothing rests and the two rules below apply. A leg down `stop` with no open opposite leg is hedged with 2 x its quantity (root 65 -> 130), one leg per side, so a cycle holds at most a CE and a PE. **Root not losing:** when the root alone is up `cycleProfit` rupees it is sold by itself; the leg left becomes the root and 2 x its quantity is bought at once on the sold side (65, 130, 260, ...); with no other leg the cycle is over and a fresh root is selected. **Root losing:** the cycle's P&L (realized since it began plus the open legs) reaching `cycleProfit` sells every open leg at market and a fresh root is selected. `completeStop`, `trailPoints` and `sellDrift` are not applied. Config keys `initialQuantity`, `maxInvestment`, `stop`, `cycleProfit`, `target` (optional), `maxProfit` (day cap, as SimpleContinuous). State file `.CombinedProfitSimpleContinuousStrategy.<userId>.json`.

### DoubledOnceSimpleContinuousStrategy (`DoubledOnceSimpleContinuousStrategy.ts`)
SteppedSimpleContinuousStrategy (below) with one change (2026-12-16): a hedge is `2 x` the quantity of the open leg it protects, once, and stays that size for as long as it protects that leg: CE root 130 -> PE hedge 260; the PE sells at a profit -> the next hedge of the CE is 260 again; the CE sells at a profit with the PE (260) still open -> the PE is the leg to protect and its hedge CE is 520. No growing steps, and no restart at `initialQuantity` after a completeStop or a reset. The base is the protected leg's quantity, not `initialQuantity`. A follow-up with no open leg to protect is 2 x the closed leg, at most `6 x initialQuantity` (2026-12-22, as Stepped; before, each loss-closed leg's follow-up doubled the last with no limit but `maxInvestment` / `maxHedgeQuantity`; no `initialQuantity` = no limit). Same config keys; `maxHedgeQuantity` and `maxInvestment` still trim every hedge. State file `.DoubledOnceSimpleContinuousStrategy.<userId>.json`. Until 2026-12-16 the hedge doubled with each step (130, 260, 520, 1040; `2^step x initialQuantity`), and until 2026-12-15 the name was used by the stepped strategy, so earlier trade history under it differs. `DoubledAlwaysSimpleContinuousStrategy` is the trial name of this rule, identical, with its own state file.

### DoubledAlwaysSimpleContinuousStrategy (`DoubledAlwaysSimpleContinuousStrategy.ts`)
SteppedSimpleContinuousStrategy (below) with one change (2026-12-18): the hedge doubles with every step instead of growing by `2 x step`. Each successive hedge bought against the same open leg is `2^step x initialQuantity`: CE root 65 stops -> PE 130; the PE sells at a profit -> the next hedge of the CE is 260; then 520, and 520 after that (step 3 is the limit, as in Stepped). Restart at `initialQuantity` after a completeStop or reset, `maxHedgeQuantity` / `maxInvestment` trims are inherited. State file `.DoubledAlwaysSimpleContinuousStrategy.<userId>.json`. `DoubledOnceSimpleContinuousStrategy` (above) keeps the hedge at 2 x the protected leg instead.

### SteppedSimpleContinuousStrategy (`SteppedSimpleContinuousStrategy.ts`)
A copy of SimpleContinuousStrategy's one-hedge chain with a stepped hedge quantity, capped by `maxInvestment`; state file `.SteppedSimpleContinuousStrategy.<userId>.json`. Full rules are in the header of the source file. Every hedge buy is capped twice: sized from the option chain's premium to `maxInvestment` less the open cost and other hedge buys in flight, and cut again in the order process at the order price (best bid; `util/buyBudget.ts`). Not one lot fitting at either price places nothing until `maxInvestment` changes. (SimpleContinuousStrategy's hedges ignore the cap.)
**Hedge steps (2026-12-14)**: each successive hedge bought against the same open leg is the next step, 1 to 3 (limit lowered from 4 on 2026-12-18). Step n buys `2 x n x initialQuantity`: with `initialQuantity` 65 that is 130, 260, 390, each selling at `target`. After step 3 every further re-buy stays at step 3; no hedge or follow-up buy of this strategy exceeds `6 x initialQuantity`. The step is not derived from how far the open leg has fallen. It is counted from the open leg's child legs (`parentId`, and since 2026-12-22 `guardId`: a closed leg's follow-up sized from an open leg's step counts as that open leg's child, so the next hedge of it is the next step), less `stepBase`: a buy that filled nothing (refused, cancelled, cap-blocked, held back) uses no step, a partly filled or limit-trimmed one does, an unconfirmed one counts once it is adopted, and a state file written before the rule needs no migration (hedges already bought count). Each open leg counts its own steps, so a hedge leg that is left as the open leg starts at step 1. It applies to the adverse-move hedge, the hedge after another leg closed at target and a released waiting hedge alike. With `initialQuantity` <= 0 the open leg's quantity is the unit. A follow-up with no open leg to protect keeps 2x the closed leg's quantity (up to the same peak).
**Price condition of an open leg's hedge (2026-12-08)**: an open leg's hedge (opposite right, sized by its step) is bought only while a tick of that leg, at most 10 s old, is at or below entry - `stop`. This holds for every trigger: the leg's tick, another leg closing at target, a side freeing up (`onePositionPerSide`), a retry after a failed or unconfirmed buy, a `maxInvestment` change. An unknown or old price (after a restart too) buys nothing; a held-back hedge of a leg that bounced back above the trigger waits for the price to return.
**`maxHedgeQuantity`** (optional quantity; absent / 0 = no limit; below one lot is rejected): the most any hedge or follow-up buy (open leg, closed leg, queued, retried) may be, in whole lots, alongside the `maxInvestment` trim. Not the root buy.
**Leg closed at target while one other leg is open**: nothing is bought or queued for the closed leg; the open leg is hedged at once if the price condition holds, else on the first tick that meets it. With no other leg open the follow-up is unchanged (same right after a target).

### ScaledHedgedStrategy (`ScaledHedgedStrategy.ts`)
A separate class derived from SimpleContinuousStrategy (registered in `StrategyFactory`; the config.yml block ships `enabled: false`, `brokers: [kite]`, `initialQuantity: 65`, `maxInvestment: 200000` per broker, `target: 10`, `stop: 10`, `maxProfit: 5000`; same required keys and `maxProfit`-in-rupees rule as SimpleContinuous; state file `.ScaledHedgedStrategy.<userId>.json`). Rules: (A) the root buys `initialQuantity`, not the whole `maxInvestment`; (B) a hedge buys `initialQuantity x (hedge level + 1)` in whole lots, level = floor(fall / stop), at least 1 (step 1 = 2 x initialQuantity, step 2 = 3 x, ...; stepped since 2026-12-09, no fractions; a hedge after a target fill buys `initialQuantity`); (C) no double-up: a leg that falls by `stop` makes the opposite contract be bought again; (D) every hedge picks a fresh at-the-money contract of its right, like SimpleContinuous (2026-12-09: the earlier fixed CE/PE pair per cycle was dropped); a strike already held on that side is skipped (one position per contract), and `state.pair` only keeps the latest picks subscribed so `maxInvestment` can be priced from a live tick; (E) the first-order rule of SimpleContinuous (a root that made its target with no hedge restarts the contract selection); the root side, re-selected roots included, follows the block key `entryUsesPcr` (default `true`: surplus and PCR must agree; `false`: surplus alone); (F) `maxInvestment` is honoured by every buy (root, hedge; the order process enforces it too, no `hedgeRebuy` exemption): a buy is cut to the whole lots that fit, or held back (`hedgeWaiting`) and retried when none fits; (G) a same-direction re-buy is skipped when that contract already has an open leg; (H) `sellDrift` (above): a leg whose resting sell is that many points above its price is sold at market. `onePositionPerSide` is not a setting of this strategy: it ALWAYS keeps one open leg per side (the key in the block is ignored), because the in-flight-buy guard is what stops a re-buy and an opposite-leg hedge from creating two legs on one contract. (Before 2026-11-17 the ladder added quantity to the open contract on every adverse move, 130 to 650 lots live on Breeze; the figures below describe that old behaviour:) the 2026-11-13 backtests (Nov-02/04/05/06/12 ticks, before the cap) hit the 20k `maxProfit` stop every day with intraday drawdowns up to -125.6k and open-leg cost up to 26 lakh; Nov-06 with the 200000 cap: +20.9k, lowest -20.9k, peak open cost 1.94 lakh. Tests: `node dist/test/scaledHedged.test.js`. Backtest: `npm run backtest:scaledHedged [-- --initialQuantity 65 --maxInvestment 200000 --only Nov-06 --out file.html]` (one HTML row per buy with the leg's running count / quantity / average / resting sell; `backtest-ScaledHedged-Nov06.html` is the Nov-06 run).

### ExperimentalScaledStrategy (removed 2026-12-09)
Removed: after the 2026-12-09 alignment it was identical to ScaledHedgedStrategy (its only difference was the re-buy size; both now use `initialQuantity x (step + 1)` with an opposite leg open, else `initialQuantity`). Its config block `Experimental-Scaled-1` has no class behind it.

### MartingaleStrategy (`MartingaleStrategy.ts`, 2026-12-31) — config: `enabled: false`, `brokers: [paper]`
One deep OTM NIFTY option at a time per broker. PCR > 1 buys PE, else CE (read fresh at each cycle start); the strike is the first one from ATM outwards whose premium is at or below `maxPremium`, in the nearest expiry (`skipNearestExpiryOnExpiryDay` applies). `initialQuantity` is bought. **Stops**: every `stop` points below the last buy price is one stop; below `stop` itself they are `lowStop` apart (10 and 2: the levels 8, 6, 4, 2). The same contract is bought again once a stop is crossed **and** `addInterval` minutes (30) have passed since the last buy. The holdings double once per stop crossed (65 held: one stop buys 65, two buy 195), at most `stopCount` stops in a cycle, then held (from 60 the levels are 50, 40, 30, 20, 10, 8, 6, 4, 2: `stopCount` 9, 33280 held). **Target**: one resting limit sell for all holdings at average buy price + max(`target` - `targetStep` x stops, `minTarget`) (10, 8, 6, 4, 2, 2), cancelled and re-placed on each add, split at the freeze quantity. After it sells a new cycle starts. No entry start / end time and no day-end exit: holdings are carried (the sell is placed again each day) until the target or expiry. **maxProfit** (`settings.maxProfit`, rupees, per broker, paper too): the day's booked plus open P&L reaching it sells everything at market and stops buying until the next day or an admin reset; applied by the strategy, not the global monitor. **No rupee limit** on the ladder: the adds skip the max-investment cap, and there is no max loss (a full ladder from 60 is about Rs 41k at `stopCount` 5, Rs 1.49 lakh at 9). A buy of unknown outcome is taken from the books; nothing else is bought until then. `reconcile()` places no order. State: Mongo `martingaleState`. Keys: `enabled`, `brokers`, `initialQuantity`, `maxPremium`, `stop`, `lowStop`, `addInterval`, `stopCount`, `target`, `targetStep`, `minTarget`. Test: `node dist/test/martingaleStrategy.test.js`.

### SupportResistanceStrategy (`SupportResistanceStrategy.ts`)
**Entry**: driven by `src/lib/supportResistance.ts`'s SEEKING/LOCKED/BREACH
detector (`processTick`, called from `processNiftyQuote`, `:116`) — a
confirmed **resistance** breach buys CALL, a confirmed **support** breach
buys PUT, gated by a held-duration filter (`heldMinSec`–`heldMaxSec`, from
the shared `srHypothesis:` config block, not this strategy's own block —
same tuning `SupportResistanceHypothesisTest.ts` validates offline). One
position per side at a time (`hasOpenLegOfRight`, `:145`) plus a cooldown.
**Sizing**: fixed `quantity` config key via `legManager.openRootLeg`.
**Exit**: delegated to `LegManager`, same as `ContinuousStrategy` — CE and PE
share **one** `LegManager` instance so `maxProfit` is a single combined latch
across both sides. `getMonitorConfig()` returns `null` (`:70`).
**Broker**: `config.yml` says `broker: kite` (also unread by code — see
gotcha).
**Restart safety**: `reconcile()` (`:95`), same pattern as `ContinuousStrategy`.
**Config keys**: `enabled`, `broker` (informational), `quantity`,
`stop`, `completeStop`, `maxLevels`, `spawnQuantityMode`,
`averageQuantityMode`, `postAverageTargetDistance`, `refillCancelDistance`,
`minPremium`, `maxInvestment`, `maxProfit`, `cooldownSeconds`,
`marketSentiment`. Detector tuning lives separately under `srHypothesis:`.

### GoodMorningStrategy (`GoodMorningStrategy.ts`)
**Entry**: NIFTY and SENSEX, one decision per index per day. On the first tick of the `snapshotTime` minute (10:00) the
index is compared with `quote.prevClose`; a move of at least `minMovementPoints` buys a CE (up) or PE (down). No confirm
step, no retry. A tick outside that minute never trades.
**Instances**: the block runs as `GoodMorningStrategy-ANT` (NIFTY) and `GoodMorningStrategy-SENSEX-ANT`, each with its own trades
and limits.
**Once a day**: claimed in Mongo `goodMorningState` before the order, so restart, reset and re-enable do not repeat it.
A failed buy is not retried. No trade if Mongo cannot record the claim.
**Exit**: NIFTY: the ANT bracket's `target` / `completeStop` legs at the broker. SENSEX: ANT has no bracket orders on BFO, so
the buy is plain INTRADAY order(s) at the same price, booked, with `target` / `completeStop` watched by the order process's
exit monitor; the broker's intraday square-off closes what is left. An entry unfilled after `entryTimeoutMinutes` is cancelled.
**Sizing**: `maxInvestment` rupees per index: whole lots that fit at the order price, split into several orders above the freeze
quantity. ANT only.
**Not tracked (NIFTY only)**: the bracket orders are placed and forgotten: no booking, P&L, exit watch or platform square-off,
and no max-profit / max-loss limit sees them. An unfilled entry rests until the broker cancels it. SENSEX positions are
tracked like other platform positions (still no max-profit limit).
**Config keys**: `enabled`, `brokers`, `logEnabled`, `snapshotTime`, `maxInvestment`, and `nifty` / `sensex` blocks each with
`target`, `completeStop`, `minMovementPoints`.

### TargetReachStrategy (`TargetReachStrategy.ts`)
**Entry**: not NIFTY-move-driven like the others — told exactly which
contract to watch (`symbol`+`strike`+`expiry`+`optionType`, resolved to an
ANT token at construction via `AntContractMaster`, `:38-54`), then registers
itself as a Monitor "watcher" (`watchToken`) so it receives ticks for that
token before holding any position (normal routing only fires for tokens with
an open trade). Fires once the option's own LTP crosses `config.entryPrice`
(`processOptionQuote`, `:73`) — a price-target trigger, not a NIFTY-based
signal.
**Sizing**: fixed `quantity` config key.
**Exit**: reuses `GoodMorningStrategy`'s Kite GTT-bracket entry path
(`OrderClient.buyIndex` with `target`/`completeStop`, `:87-95`).
**One-shot**: fires at most once per arming (`this.fired`); `reset()`
(`:65`) re-arms the watch via `watchToken` again.
**Broker**: Kite (same path as GoodMorningStrategy).
**Config keys**: `enabled`, `symbol`, `strike`, `expiry`, `optionType`,
`entryPrice` (the *entry* trigger price, distinct from `target` which
is the post-entry exit target), `quantity`, `target`, `completeStop`,
`logEnabled`.

### RateOfChangeStrategy (removed 2026-12-09)
Removed in favour of `ExpiryRocStrategy` (blocks `ExpiryRoc-NIFTY` / `ExpiryRoc-SENSEX`, a time-window move trigger on the Expiry cycle engine). The velocity / acceleration entry over `niftyQuoteHistory` is gone with it.

### GapStrategy (`GapStrategy.ts`)
**Entry**: single decision per day, only within a 09:10–09:25 window
(`isTimeInRange` override, `:125`) — compares `NIFTY ltp` against the
broker's own live `prevClose` field on the quote (`gapPoints`, `:155`), not a
rolling window. Either simple threshold mode (`gapPoints >= pointsThreshold`
→ CALL, `<=` → PUT) or `gapReversalMode` (fade small gaps, follow large
ones past `gapReversalThreshold`). Direction must also align with a
fresh PCR read (`isPcrAligned`, `:204`, ±300pt window, fail-closed on error).
`decidedToday` latches after the one decision (trade or not), re-armed by
`resetIfNewDay` — deliberately tracked separately from `this.enabled` so a
config-level disable doesn't prevent tomorrow's re-arm.
**Sizing**: fixed `quantity` config key via `OrderClient.buyIndex`.
**Exit**: `buyIndex` is called with `target`/`completeStop` — GTT/
bracket-based, per the buy request shape (comment at `:53` confirms "Broker
(GTT/exitMonitor) handles target/SL exits"); strategy itself only forces a
**timeout** square-off (`maxHoldTimeMinutes`, via `OrderClient.squareOff`,
not a bracket-safe limit — worth double-checking this is a marketable-limit
order at the executor level, not a raw market order).
**Config keys**: `enabled`, `pointsThreshold`, `numberOfDatapointsReceived`
(unused by this file — vestigial from a shared template), `quantity`,
`target`, `completeStop`, `maxHoldTimeMinutes`, `gapReversalMode`,
`gapReversalThreshold`, `logEnabled`.

### RuleBasedStrategy (`RuleBasedStrategy.ts`, indicator names in `ruleIndicators.ts`)
**Entry**: driven by `receive(oldStats, newStats)` on the live 5-minute NIFTY candle stats (`processes/strategies/niftyStatsBuilder.ts`), not
quote ticks; `processNiftyQuote` is a no-op. One `type: RuleBasedStrategy` block is ONE strategy. Its `indicators` list holds rules, one per
item: commas inside an item join indicators that must all agree (or a majority with `requireAllIndicators: false`). Any rule that fires
buys; rules that disagree on the same candle (one UP, one DOWN) give no trade. One position at a time. Trades only 10:00-15:00.
**Indicators** (a name must be one the live builder computes, see `lib/indicator-config.ts`; an unknown or uncomputed name makes the rule
refuse to trade with an ALERT, and config validation rejects it):
- `RSI_p_ob_os`: above overbought → DOWN, below oversold → UP
- `RSI_p_ob_os_REV`: contrarian RSI with the same parameters, trend inverted (`calcRSIReversed`, stats key `rsiReversed`)
- `MACD_f_s_sig`, `EMA_s_l` (crossover), `Bollinger_p_dev`, `ADX_p` (NEUTRAL under ADX 20), `Stochastic_k_d` (`Stoch_k_d` also accepted)
**Exit**: `target` and `completeStop` from the global settings or the block's override (see "Target and stop-loss" above), in points or as a percent
of the average entry price, checked on the option ticks of the held contract. On each tick: timeout first (`maxHoldTimeMinutes`, 0 = off), then
target (sold as `win`), then stop (sold as `loss`). The levels are fixed when the buy fills and recomputed if a freeze-split chunk changes the
average. The strategy sells at the tick price (`sellContract`); no resting broker order is placed for either exit.
**Sizing**: fixed `quantity` per rule.
**Config keys**: `enabled`, `indicators`, `quantity`, `target`, `completeStop`, `maxHoldTimeMinutes`, `requireAllIndicators`, `cooldownSeconds`,
`logEnabled`. The old `targetProfitPercent` key is ignored (ALERT at startup); `stopLossPercent`, `targetPoints`, `stopLossPoints` are refused.
**RuleBasedStrategy: previous rule set** (replaced 2026-11-11 by `Bollinger_5_1` and `MACD_4_8_3`; restore by pasting these under `indicators:`).
Each line is one rule; the comma joins indicators that must all agree. Chosen from `backtest-results/ruleblock-final`. The live candle builder only has
closes since the process start (no backfill), so slow indicators need a long warm-up after a restart (`MACD_16_32_12` needs 44 five-minute closes):
```
- MACD_4_8_3, Bollinger_25_1.5
- EMA_9_21, Bollinger_5_1
- MACD_4_8_3, MACD_16_32_12
- MACD_4_8_3
- Bollinger_20_1
- MACD_16_32_12
```

### SentimentStrategy (`SentimentStrategy.ts`) — config: active, `enabled: false`
**Entry**: fires up to `loopCount` times total (across the process lifetime,
not per-day), buying `sentiment`-direction (fixed `call`/`put`, not PCR-
derived) NIFTY options at `NIFTY ltp - 2` once per cooldown window, inside a
09:30–15:30 window override (`:172-178`).
**Sizing**: fixed `orderQuantity`, with an internal same-token DCA add-on: if
price drops more than `averageThreshold` below the last fill, it buys 600
more of the *same* contract to average down (`Contract.processOptionQuote`,
`:103-109`) — hardcoded quantity `600`, not config-driven.
**Exit**: purely self-managed — sells the whole averaged position via
`strategy.sellContract` (a plain limit order) once `ltp - avgPrice >=
targetPrice` (`:112-119`). No stop-loss at all — a losing position with no
target reached is never cut, it either eventually recovers to target or
stays open indefinitely.
**Config keys**: `enabled`, `averageThreshold`, `targetPrice`,
`orderQuantity`, `sentiment` (`call`/`put`), `loopCount`.

### OptimizedTradeStrategy (`OptimizedTradeStrategy.ts`, on `LimitEntryStrategy`, exit code inherited from MomentumAtFixedTime) — config: `enabled: true`, `brokers: [paper]`
The live form of `scripts/claude/random-strategy-backtest.js`. Pure decision in `decideSlot()` (unit test `src/test/optimizedTradeStrategy.test.ts`). At every slot from `firstSlot` to `lastSlot` every `slotMinutes`:
1. **PCR** (`OrderClient.getPCR`, window `PCR_WINDOW_POINTS`) at the Nifty LTP: PCR > 1 gives PE, otherwise CE.
2. **Order-book surplus**: `tbq - tsq` on the ATM CE / PE (`MomentumSignal.readDepth`, the same reads as MomentumAtFixedTime). The larger positive surplus gives its side.
3. **Agreement**: PCR side must equal surplus side. The side is stored as the slot's `slotSide` (durable per day, `LimitEntryStrategy.getSlotSide`).
4. **Previous slot**: the previous slot's `slotSide` must be the same side. A missed slot or an unagreed slot resets it.
5. **Momentum**: the Nifty move since the previous slot must be in the agreed direction by at least `momentumThreshold` points (config 5).
6. **Candle condition** (only when `candleDuration` is set; config 10, with `bodyDominance` 60 and `closeLocation` 70): the latest completed Nifty candle of `candleDuration` minutes (09:15 grid, from the candle service) must be a HighLowStrategy-style candle for the agreed side. CE needs a green candle, PE a red one, with the body and close-location rules of HighLow's c2 filter (`c2QualityFailure`). A missing or incomplete latest candle, or a candle service that cannot be read, blocks the entry (waited for up to 5 s). The condition gates the entry only; the slot's agreed side still feeds the previous-slot rule. Absent `candleDuration` = condition off.

Entry as MomentumAtFixedTime (one position at a time, sized from `maxInvestment` per broker, config 50000). Exits from `target` / `completeStop` (config 10 / 10, as the backtest). `noGainTimeoutMinutes` and `quantity` are rejected by config validation. Config ships enabled on the paper broker only.

### MomentumAtFixedTimeStrategy (`MomentumAtFixedTimeStrategy.ts`, on `LimitEntryStrategy`) — config: `enabled: false`, multi-broker
Revived from the deleted `Minutes5Decision` prototype (commit `9765032`). At each `times` slot (same slot rules as NiftyChange: once a day per
slot, never a slot before process start, 5-minute late window, no catch-up), it trades only when three signals agree:
1. **Order-book surplus**: `tbq - tsq` (ANT depth ticks, read with `MomentumSignal.readDepth`) on the CE at `ceil(spot/50)*50` and the PE at
   `floor(spot/50)*50`. The contract with the larger surplus must be positive; its side gives the direction (CE = up, PE = down). A tie, a missing
   reading or no positive surplus means no trade.
2. **Price move** since the previous slot today (Nifty LTP now minus the LTP recorded at the previous slot) must match the direction: a rise for CE,
   a fall for PE, and its size must reach `minMovePoints` (config ships 10; 0/unset = any move; 2026-11-04: all six winners followed moves of 14-59
   points, the one loser 1.95). The first slot of the day has no previous slot and never trades.
3. **Up / down count** (2026-12-15): the sampled Nifty up / down counts since the previous slot (below) must name the same side: more ups than
   downs = CE, more downs than ups = PE. Equal counts, or no samples (the counters are in memory, so the first slot after a restart has none), give
   no direction and no trade. It is a further condition on the surplus side, not a replacement for it.

Entry: one LIMIT buy per broker at the option's prevailing LTP (`getOptionLtp`, no offset). Quantity is computed at runtime from `maxInvestment`
(per broker, `investmentForBroker`) in whole lots, split into freeze-size limit buys when above one freeze quantity. There is no `quantity` key (the validator rejects one).

Exit: `target` (global or block override: points above the fill, `N%` of the fill, or `none`) sets a resting LIMIT sell at fill average +
target for the whole filled quantity, placed as soon as the entry fills (`placeExit`, exit kind `resting`); a fill that lands later is sold by an
extra resting sell at the same level (`topUpExit`). `completeStop` (points below the fill, `N%`, or `none`) adds a stop: with a target, the stop goes
in together with it via `protectLeg` (Kite GTT, ANT exitMonitor, Breeze/Prism resting sell + tick stop); with no target, the stop is watched on
ticks alone (exit kind `self`). With neither, the position leaves only at the EOD close at `settings.eodCloseTime` (exit kind `none`). The
shipped config sets `target: 5` and `completeStop: "30%"` on the block (2026-11-13; before that `completeStop: none`). If a placement fails, the housekeeping
retry places it again. For reference, 2026-11-04's winners' worst dip below entry was 21%, the loser's 37%. An unfilled entry is
cancelled after `entryTimeoutMinutes`. (Until 2026-11-03 the sell was deferred until a tick reached the target; `deferTargetExit` stays in
`LimitEntryStrategy` and a leg saved with exit kind `target` still follows that path.)

**No-gain timeout** (`noGainTimeoutMinutes`, block key, 2026-11-13; `'none'` or absent = off, a non-positive value is rejected by the validator). Once a filled leg is that many minutes old (measured from its entry order, `leg.placedAt`), the option LTP is read (`getOptionLtp`, checked at most every 30 s): if the LTP is NOT above the leg's average fill, the leg is closed at market through `closeLeg` (cancels the GTT / resting target first, then sells what is held). An LTP above the fill keeps the leg. An unreadable LTP keeps the leg and retries. The check runs from `onNiftyTick` and only when the strategy is enabled. Its timer is persisted through `placedAt`, so a restart does not reset it.

One position at a time: a slot is skipped while any leg is open (`isRunning()`), and that slot is consumed.

Logging: Nifty's up / down / flat counts since the previous slot are logged at every slot. They are **sampled** once per `upDownSampleMinutes`
(default 1): the current LTP against the previous sample, so a 10-minute slot holds about 10 samples (since 2026-11-04). Counting every delivered
tick (the old way) gave ~5,400 per slot because ups + downs is essentially the tick count (5,466 against 5,482 ticks stored for 10:00-10:10; only
flat ticks and a few at the slot edges are missing), with a near-constant 51-54% downs share. They are in memory only; since 2026-12-15 they are
check 3 of the entry (the side must agree with the surplus), and each slot logs `up/down samples ups N / downs N -> CE|PE|no direction`.

Config keys: `times`, `maxInvestment`, `minMovePoints`, `target`, `completeStop` (block overrides of the global exits), `noGainTimeoutMinutes`, `upDownSampleMinutes`, `entryTimeoutMinutes`, `index` (NIFTY), `brokers`. The old `targetPoints`, `stopLossPercent`, `stopLossPoints` and `maxLossPerLeg` keys are ignored (ALERT at startup).
Test: `node dist/test/momentumAtFixedTime.test.js` (stubbed OrderClient and depth read).

### NextWeekStrategy (`NextWeekStrategy.ts`, on `CandleEntryStrategy` -> `LimitEntryStrategy`) — config: `enabled: true`, multi-broker
15-minute NIFTY candles, a 50 EMA trend and the breakout-candle pattern, traded on the **next-week expiry** (`expiryOffset: 1` through
`resolveOptionContract`; an explicit offset is never bumped by `skipNearestExpiryOnExpiryDay`). When a candle closes, two signals are computed:
1. **Trend** (`sideVsAverage`): the closed candle's close above the 50 EMA = `call`, below = `put`, equal = none. `seededEMA(closes, 50)`, valid only with
   at least 50 closed candles.
2. **Breakout** (`BreakoutData.from(c1, c2)`, `lib/breakoutData.ts`, shared and pure): c2 closes above its own open AND above c1's high = `call`;
   below its own open AND below c1's low = `put`; otherwise none.
Both must give the same side: one LIMIT buy per broker of the ATM option (`round(NIFTY/50)*50`, CE for call, PE for put) at the option's prevailing
LTP, `quantity` units per broker (see `CandleEntryStrategy`: a fixed quantity, a whole number of lots, split above the freeze quantity), next-week
expiry. Otherwise it logs why and does nothing. One position at a time; a candle is evaluated once (persisted key `<day> <candle start>`), so a restart never
re-fires it.

Candles are the same `createStatsBuilder` the RuleBased strategy uses, with two additive options: `aligned: true` (buckets start on the IST quarter
hours, 09:15, 09:30, ...; the crossing tick starts the next candle; the default drifting behaviour used by every other caller is unchanged) and
`seed(candles)` (pre-loads history; the last seeded candle is the previous candle of the first live one). **History**: at the first tick of the day
the previous days' candles come from **Yahoo Finance** (`lib/yahooCandles.ts`, `^NSEI` 15m, 5 days, one call per trading day, cached in Mongo
`candles15Seed`; verified 2026-11-12: 126 candles, aligned to 09:15, index volume 0; Kite's historical API is not used, there is no paid subscription).
Yahoo is an unofficial keyless endpoint and can change or rate-limit without notice: a failed seed logs `ALERT: SEED failed`, retries every 60 s and the
strategy does not trade meanwhile. Today's own completed candles are stored in Mongo `candles15Live`, so a mid-day restart keeps them.

Guards, each logged as `-> no trade: <reason>` on every candle close (grep `[NextWeek:`): fewer than 50 closes (`warming up n/50`); c1 not the immediately
preceding candle of the same day (so the 09:15-09:30 candle never trades, the first possible entry is the 09:45 close); an incomplete candle (the first tick
arrived more than 60 s after the candle started, a restart mid-candle) is not traded and never used as c1; a candle that closed more than 5 minutes before the
tick that reports it is not traded late; `lastEntryTime` (default 15:00); a position still open; quantity not a multiple of the NIFTY lot (65).

Exit: `target` / `completeStop` from the block, else `settings.target` / `settings.completeStop` (the block ships without them, so the global exits apply; points, `N%`
or `none`), placed on fill exactly as MomentumAtFixedTime does (`protectLeg` with both, a resting sell with a target only, a tick stop with a stop only). With
`settings.eodCloseTime` at 23:59 there is no EOD close, so a position with neither exit would be held overnight. Config keys: `quantity`, `target`, `completeStop`,
`lastEntryTime` (optional, default 15:00), `index` (NIFTY), `brokers`. An unfilled entry is cancelled after the global `settings.entryTimeoutMinutes`. Next-week options are less liquid than the nearest expiry: expect wider spreads.
Test: `node dist/test/nextWeekStrategy.test.js`, `node dist/test/candleLibs.test.js`.

### GammaBurstStrategy (`GammaBurstStrategy.ts`, on `CandleEntryStrategy` -> `LimitEntryStrategy`) — config: `enabled: false`, multi-broker
NextWeek's signal with a 9 EMA, on THIS week's expiry, only on the NIFTY expiry day, only from 14:00. **2-minute** NIFTY candles built from the ticks on the
09:15 grid (09:15, 09:17, ..., 13:59, 14:01; `niftyStatsBuilder` `originSeconds` = 60, since 09:15 IST is 60 s past an even-2-minute epoch boundary). No Yahoo
seed: the EMA is built from today's own candles (about 09:33 before the first 9 closes exist). Today's completed candles are kept in Mongo `candles2Live`
(one document per day, separate from NextWeek's `candles15Live`), so a restart restores them. Trend: candle close above the 9 EMA = `call`, below = `put`.
Breakout: `BreakoutData.from(c1, c2)` (`lib/breakoutData.ts`). Both must agree. The first candle that can trade is 13:59-14:01, closing at 14:01 (a candle that
closes before 14:00 never trades); `lastEntryTime` (default 15:00) ends entries. A candle is traded only if its close was seen within 30 s (`LATE_CANDLE_SECONDS`).
Entry: one LIMIT buy per broker of the ATM option at the prevailing LTP, sized from the broker's investment: whole lots that fit `maxInvestment`
(per broker; `maxInvestmentByBroker` overrides one broker) at that price. `quantity` is not used (the validator refuses it).
Expiry: `expiryOffset: 0` with `skipNearestExpiryDay()` forced to `false` (the global `settings.skipNearestExpiryOnExpiryDay` is true in config.yml and would
move an expiry-day buy to next week). Not an expiry day: candles are still built, no entry (logged once at the first tick).
Exit: `target` (points on the option, required) and `completeStop` (points, `"N%"` or `'none'`), which must be written ON THE BLOCK (a settings stop is not
inherited). With `'none'`: a resting sell at entry + target, an unsold leg at the EOD close. With a value: target and stop as in NextWeek.
`maxProfitableTrades` (optional positive integer; absent or 0 = no limit): per broker per day, no new entry once (profitable closed trades - losing closed
trades) >= it. One trade = one entry leg, judged on its total P&L; breakeven counts neither, as does a close whose price the strategy never saw (sold outside
the platform). Without a stop, losses come only from EOD / manual closes; the same net count applies. Open trades and their exits are not touched. Saved in
the state file (`tradePnl`), so a restart keeps it; a reset or a new day clears it.
One trade at a time. After a trade (a cycle that filled) closes, no entry for 60 s (`COOLDOWN_MS`, saved in state as `cycleEndedAt`, so a restart keeps it).
Entries are evaluated on candle closes only, so the 60 s only matters when a trade closes within a minute before a candle closes; the next agreeing candle
after the wait is taken.
Config keys: `maxInvestment`, `target`, `completeStop`, `maxProfitableTrades` (optional), `lastEntryTime` (optional, default 15:00), `index` (NIFTY), `brokers`.
Code: `GammaBurstStrategy.ts`; shared engine change: `LimitEntryStrategy.skipNearestExpiryDay()` (overridable), `cycleEndedAt` in state.

### BreakoutStrategy (`BreakoutStrategy.ts`, on `CandleEntryStrategy` -> `LimitEntryStrategy`) — config: `enabled: true`, multi-broker
First-candle VWAP breakout. Only the day's first 15-minute candle (09:15-09:30) matters, no history. The index has no traded volume, so the candle AND the
VWAP both come from the **current-month NIFTY future** (the future trades at a premium over the index, so comparing an index close with futures VWAP would favour
PE every day). When candle 1 closes: its close **above** the future's VWAP = `call` (buy the ATM CE), **below** = `put` (buy the ATM PE), equal = no trade.
The ATM strike comes from the NIFTY index price, nearest expiry, `quantity` per broker, one LIMIT buy at the option's prevailing LTP; one trade a day, entered at the
end of candle 1. Exit as in NextWeek (`target` / `completeStop`, block or settings).

**Candle 2 (09:30-09:45) never trades.** It exists to find out whether waiting for it would be better. At its close the strategy logs `BREAKOUT-CONFIRM` and stores one
document per day in Mongo `breakoutAnalysis`: both candles (OHLC), the VWAP at each close, the side candle 1 gave, the side candle 2's close gives against the VWAP, the
breakout-pattern side of (c1, c2), whether candle 2 confirms candle 1 (`confirmedByVwap`, `confirmedByPattern`), the option's price and P&L per unit at that moment
(`legsAtCandle2Close`) and, once the position is closed, its realised P&L (`finalExit`). After some weeks, compare days where candle 2 confirmed with days where it did
not to decide whether a confirmation entry is worth it.

**VWAP feed** (new 2026-11-12). The data process subscribes the nearest not-yet-expired NIFTY future (`AntContractMaster.findNearestFuture`, resolved on every
connect so it rolls by itself) and emits `type: 'fut'` ticks (`FutQuote`: price, cumulative volume `v`, `ap` = the exchange's average traded price, and our own
volume-weighted figure from the volume deltas, `lib/futVwap.ts`). The VWAP used is `ap` when present, else our own. ANT touchline updates are partial, so the data
process merges them. Delivered to strategies that return true from `wantsFutQuotes()` through `processFutQuote`. Whether `ap`/`v` actually arrive on ANT's future
touchline was NOT verified when this was written: the first live morning is the test. Log lines, all greppable with `VWAP-FEED`: the resolved contract at connect; the
raw fields of the day's first future tick; a heartbeat once a minute (`ap`, own VWAP, their difference, `v`, tick count), also stored in Mongo `vwapSamples`; `ALERT`
for no `ap` 60 s after the first tick, `ap = 0`, volume going backwards, or no future tick for 60 s while NIFTY ticks arrive. The own VWAP only covers volume traded
since the process saw its first future tick, so it equals the exchange's figure only when the data process was up from the open.

Guards (each logged as `-> no trade: <reason>`, grep `[Breakout:`): no VWAP, or one older than 2 minutes; close equal to the VWAP; an incomplete candle 1 (first future tick
more than 60 s after 09:15); candle 1 reported more than 5 minutes after it closed; no NIFTY index price in the last minute (needed for the ATM strike); a position
open; already traded today (persisted key, a restart does not redo it); `lastEntryTime`; quantity not a multiple of 65.
Config keys: `quantity`, `target`, `completeStop`, `lastEntryTime` (optional, default 15:00), `index` (NIFTY), `brokers`; the entry timeout is the global `settings.entryTimeoutMinutes`.
Test: `node dist/test/breakoutStrategy.test.js`, `node dist/test/candleLibs.test.js`.

**Half at the target + trail (`trailDistance`, option points, absent = off; shared code `halfTrail.ts` + `LimitEntryStrategy.placeHalfTrailExit`, any `CandleEntryStrategy` subclass can opt in by overriding `trailDistance()`; no strategy turns it on today since MandW was removed):** with 2+ whole lots, `floor(lots/2)` lots rest as a limit sell at the target (3 lots: 1 + 2) while the tick stop covers the whole leg; no Kite GTT / ANT exitMonitor is used. Once that half has filled, the stop is dropped and the rest trails: it is sold when the price is at or below `max(target, peak - trailDistance)` (floor = the target, the `TrailStop.ts` rule) with the same close path as the stop (`closeLeg`: cancels resting sells, sells what is left; a market-style close, not a re-priced limit). With 1 lot trailing is not engaged (normal target / stop, one log line). The mode is fixed on the leg when its exit is placed (a config change never flips a live position); the peak is persisted in the state file. A later partial entry fill raises the resting half to `floor(lots/2)` of the new quantity, or joins the trailed part once the trail runs. The M/W logic is unchanged: an average sell price at or above the halfway point to the target counts as a target. A sell whose outcome is unknown is never retried (ALERT).
Test: `node dist/test/halfTrail.test.js` (pure rules only).

### EmaCrossoverStrategy (`EmaCrossoverStrategy.ts` + `lib/emaCrossover.ts`, on `CandleEntryStrategy` -> `LimitEntryStrategy`) — config: `enabled: false`, multi-broker
Fast/slow EMA crossover on closed NIFTY candles (default 5-minute, 5/13), gated by the slope of the slow EMA over `slopeLookback` bars divided by the Wilder ATR
(`normSlope`). Candles come from the candle service (`Candles.getClosedCandles`, today only), so there is no signal until `max(slowEmaPeriod, atrPeriod) + slopeLookback`
candles exist (16 = about 10:35 with the defaults); a missing / incomplete candle in the series means no signal for that candle.
- Flat: fast crosses above slow and `normSlope >= minNormSlope` -> buy the ATM **CE**; crosses below and `normSlope <= -minNormSlope` -> buy the ATM **PE** (nearest expiry, `quantity` per broker, one LIMIT buy via `startCycle`). `|normSlope| < minNormSlope` = no-trade zone.
- Holding: the opposite cross, or the slope falling below `minNormSlope * decelRatio` in the position's direction (`TIGHTEN_OR_EXIT`) -> the whole leg is closed at market (`closeLeg`). `target` / `completeStop` (block or settings) protect it in between.
- One position at a time, any number of trades a day until `lastEntryTime` (exit signals are still acted on after it); a candle is handled once, also across a restart (persisted key). A candle seen more than 30 s after it closed is not acted on.
Config keys: `quantity`, `target` / `completeStop` (block or settings), `candleMinutes` (5), `fastEmaPeriod` (5), `slowEmaPeriod` (13), `atrPeriod` (14), `slopeLookback` (3), `minNormSlope` (0.2), `decelRatio` (0.5), `lastEntryTime` (15:00), `index` (NIFTY), `brokers`. An invalid value = ALERT and no trading.
Log: one line per closed candle (`grep "EmaCrossover:"`) with both EMAs, ATR, `normSlope`, position and action. Source pseudo code: `emacrossover.md`.
Test: `node dist/test/emaCrossoverStrategy.test.js`.

### HighLowStrategy (`HighLowStrategy.ts`, on `CandleEntryStrategy` -> `LimitEntryStrategy`) — config: `enabled: false`, multi-broker
Two consecutive **10-minute NIFTY candles** (c1 then c2; on the 09:15 grid: 09:15-09:25, 09:25-09:35, ...; read from the candle service (`src/strategy/Candles.ts`, `GET /candles` of the data service, `CANDLE_API_URL`, default `http://localhost:4000`; there is no fallback. With `settings.tickFeed: ant` the `data` process itself serves this route on port 4000 from its own ticks (`processes/data/CandleService.ts`, minutes saved in `data/candles/`, so a `data` restart loses only the minutes it was down); with `prism` the capture service serves it and the orchestrator does not start that service); a candle with a missing minute is not traded and never used as c1):
- `c2.close >= c1.high + 10` -> buy **CE**; `c2.close <= c1.low - 10` -> buy **PE** (`MIN_BREAKOUT_POINTS` = 10 index points, a constant in `ContractSelection.ts`, not in `config.yml`); anything else (c2 closes inside c1's range, or outside it by less than 10 points) -> nothing (`ContractSelection.getDirectionByBreakout`). Only c2's close is used, not its high/low.
- **Candle body:** c2's body `|close - open|` must also be longer than c1's body (equal is not enough). It applies to both signal rules (`higherHighLow` on or off), on the signal candle c2; the `confirmCandle` candle is not checked.
- Evaluated when a candle closes (a candle seen more than 30 s late is not traded). One LIMIT buy per broker of the ATM option at its LTP (`startCycle`; expiry per the global skip settings). One trade at a time; a candle is handled once, also across a restart; no entry at or after `lastEntryTime` (default 15:00).
- **Sizing: exactly one of** `quantity` (units per broker, whole lots) **or** `maxInvestment` (rupee budget per broker, `maxInvestmentByBroker` overrides one: whole lots that fit at the option's price). The validator refuses both or neither.
- **Exit** (checkpoint exit, `checkpointTrail.ts`): `target` and `completeStop` (block or settings; points or "N%"; both required, not `none`). Nothing rests at the broker. `completeStop` is watched on ticks for the whole leg. `target` is the **checkpoint**: when a 5-minute candle of the option closes at or above buy + target, half the lots sell at market and the stop of the rest moves to that close - 2; the rest exits at buy + 1.5 x target (second target) or at the new stop. Below 2 lots: a plain target + stop. The end-of-day close applies.
Config (`config.yml`): `quantity` | `maxInvestment`, `target`, `completeStop`, `candleMinutes` (candle length in whole minutes, 1..375, default 10 when absent; per block; the config validator refuses anything else and, if one slips through, the strategy logs an ALERT and uses 10; a hot-reloaded change applies from the next candle close), `lastEntryTime`, `index: NIFTY`, `brokers` (the shipped block uses `[paper]`).
Test: `node dist/test/highLowStrategy.test.js`, `node dist/test/paperBroker.test.js`.

### The `paper` broker (`processes/order/paperExecutor.ts`) — not a real broker
`brokers: [paper]` on a strategy block trades on an in-memory broker: **no login, no real order, nothing in Mongo** (orders, fills, positions, closed trades and GammaBurst's candle store are all in the trading process's memory and are lost on a restart; no trade rows, `closedTrades`, `orderOwners` or `eodReconcileRuns` are written, and the EOD sync / `POST /sync` do not touch it). The paper broker is never latched by the global `settings.maxProfit` (the monitor skips it). Currently set on `GammaBurst-NIFTY` and `HighLow-NIFTY` (all still `enabled: false`).
- Limit buy: accepted at once and filled in full at its limit price a moment later (after the placing call has returned its order id). Limit sell: rests in memory and fills in full at its limit price on the first option tick at or above it. Market-style exit (`squareOff`): fills at once at the last tick price (else ANT's quote), after cancelling its own resting sells. Never short. A cancel of an already-filled order reports `OrderAlreadyFilledError` like the real brokers.
- Contracts and ticks are ANT's (`BROKER_TO_FEED_SOURCE.paper = 'ant'`), so ANT's contract master and data stream are needed (not an ANT login for orders). No Kite GTT / ANT exitMonitor protection: `protectLeg` falls back to a resting target sell + tick-driven stop. No manual buys, shorts or price-range lookups.
- After a restart nothing is held: each paper leg of a strategy's state file is dropped as closed with neutral P&L at the startup reconcile. `POST /order/lock-profits` prices paper positions from the same live ticks as every other broker's.

### ExpiryStrategy (`ExpiryStrategy.ts`, rules in `expiryCycle.ts`, directly on `LimitEntryStrategy`, no candles) — config: `enabled: false`, multi-broker (each broker independent)
Plain buy and sell on the order-book surplus (2026-12-29): buy, sell at the target or the stop, start again. No PCR, no opposite-side hedge, no averaging, no re-buy at the old price, no second (hard) stop. Buys only inside the TimeWindow (10:00-15:00, `Strategy.isTimeInRange`; one still pending at 15:00 is dropped). The `index` is NIFTY (default) or SENSEX: a NIFTY block is driven by NIFTY ticks and steps strikes by 50; a SENSEX block is driven only by SENSEX ticks (`processSensexQuote`), steps strikes by 100 and trades BFO options. Per broker:
1. **Entry:** the ATM option (nearest expiry, also on its own expiry day) of the side the order-book surplus favours (the larger positive `tbq - tsq` of the CE at the strike above spot and the PE at the strike below; read every 15 s), ONE limit buy at the best bid, quantity from `maxInvestment` (per broker; `maxInvestmentByBroker` overrides one). No side, or one lot above the budget: it waits.
2. **Exit:** `target` / `completeStop` (the stop) in option points from the fill (block or settings, points or "N%"; both required, not `none`). At the stop the leg is sold whatever the signal says: a limit at the stop price (at the LTP when already below it) that rests until filled.
3. After a target, stop or platform lock sell the next entry is taken from the signal again. A close that is neither (end-of-day, manual sell) ends it on that broker for the day.
4. **Unfilled buy:** refused, cancelled, `entryTimeoutMinutes`, or the LTP more than `driftPoints` above its limit: it is dropped and the next entry comes from the signal. A partly filled buy is kept.
5. **`maxLossTrades`** (optional): per broker per day, no new buy once that many trades closed at a loss. **`maxProfitableTrades`** (optional): no new buy once (profitable - losing closed trades) >= it. For both, `-1`, `0` or absent = no limit.
6. **`entryEndTime`** (optional, 'HH:mm', block only): at or after it no buy is sent; a pending buy is dropped and a resting one cancelled, what had filled keeps its exits. Bypassed in mock mode.
**Kite GTT above the freeze quantity (2026-12-01).** Kite refuses a GTT whose quantity reaches the exchange freeze quantity, so a position above one freeze quantity (NIFTY 1755, SENSEX 1000) is protected by several GTTs at the same target / stop, one per freeze-sized part (`gttRelease.placeSplitGtts`, used at entry, by `attachProtection`, the loss-budget re-protection and the restore after a square-off). A later lot gets its own GTT for the part not covered yet; together they never exceed what is held. If one part is refused the parts already placed are deleted and the in-app monitor takes over (a part that cannot be deleted stays on the position with a hard stop). All ids are stored on the Buy document and are deleted together before any platform sell. A frontend buy that was itself split into several orders is still watched in-app only.

**Stop exit = limit sell at the calculated price (2026-12-01; `util/calculatedStop.ts`, `processes/order/stopSell.ts`).** The protective stop sell is a limit, never a market order and never moved lower. For ExpiryStrategy it sits at the average entry minus `completeStop` (at the LTP when already below it at the trigger); ExpiryRocStrategy's sits at entry - 2 x `completeStop`. It rests until filled: if the price gaps below it the order stays open, the leg stays held and nothing new is bought until it fills.
- Kite with a GTT: the OCO stop leg's limit equals its trigger (other users keep the 3% buffer). A fired leg whose order is unfilled is put on the pending-order tracker (seen by the GTT poll, up to 60 s later, or by the next exit of the position).
- Kite / ANT on the in-app exit monitor, and the Breeze / Prism tick stop: `restStopSell` cancels the other resting sells (the target sell; a sell already priced at or below the stop is left and counts as covering) and places the uncovered quantity in freeze-sized orders. Idempotent: repeated ticks, restart, re-enable and later entry fills never add a second sell for the same quantity.
- The order carries a persisted `stop` mark. A broker cancel / reject (also one done by hand in the broker app) places it again at the same price after 5 s up to 60 s (ALERT on the 1st and every 10th); this is done by the order process, whether or not the block is enabled, and stops at the end-of-day close.
- Unchanged, and each cancels or moves the resting stop sell as it does any resting sell: end-of-day close, expiry-day / drawdown force-close, manual square-off, lock profits, a strategy's own max-profit lock sell (the global max-profit monitor leaves a contract with a resting stop sell alone). The target exit and all buys are unchanged.

Order-side caps (2026-12-01): the order process caps each broker by that broker's own `maxInvestmentByBroker` amount (capital-only exemption, `bookkeeping.CAPITAL_ONLY_EXEMPT_TYPES`: no lot limit; a freeze-split cycle is well over the default 10 lots); since 2026-12-08 the list also holds GammaBurst, HighLow, Breakout, NextWeek, MomentumAtFixedTime, NiftyChange, OptimizedTrade and Recommendation). A strategy that trades several brokers from one block has every order-side limit, the lot limit of the non-exempt types included, counted per broker, not pooled.
Every new buy checks the global max-profit latch of (this strategy, that broker) first. The block's own positive `maxProfit` (rupees) is that instance's cap; without one, the global `settings.maxProfit` applies (`globalMaxProfit.capForBlock`). State (per broker: cycle, pending entry, closed trades) is in the strategy's state file (`state.ex`) and survives a restart.
Config (`config.yml`): `right` (CE|PE, required but not used by ExpiryStrategy), `maxInvestment`, `target`, `completeStop`, `maxLossTrades` (optional), `driftPoints` (option points, > 0), `index`, `brokers`, `entryEndTime` (optional); `quantity` is rejected. The validator requires them for an enabled block.
Test: `node dist/test/expiryCycle.test.js`, `node dist/test/expiryStrategy.test.js`.

### ExpiryRocStrategy (`ExpiryRocStrategy.ts`, 2026-12-09) — config: `enabled: false`, blocks `ExpiryRoc-NIFTY` and `ExpiryRoc-SENSEX`
The older ExpiryStrategy cycle engine with a rate-of-change entry. When the block's `index` moves by more than `rocThreshold` index points over the last `rocSeconds` seconds, ONE limit buy at the best bid of the ATM option (NIFTY step 50, SENSEX step 100) of the move's side: up = CE, down = PE. One position per broker; after any exit (target, stop, lock) or a drift cancel the next entry needs a fresh trigger measured only on ticks after that exit. The stop is a plain stop (no signal gate): the same limit-at-calculated-stop sell as ExpiryStrategy (`util/calculatedStop.ts`) with the hard stop at 2 x `completeStop` below the entry on the broker. Drift cancel, `entryEndTime`, `maxProfitableTrades`, the TimeWindow (10:00-15:00), the global max-profit latch and the rupee block `maxProfit` work as for ExpiryStrategy. The tick history is in memory only: after a restart a trigger needs `rocSeconds` of fresh ticks.
Config: `rocSeconds`, `rocThreshold` (positive numbers, validator), `right` (required by the shared validator, not used), `maxInvestment` (per broker), `target`, `completeStop`, `driftPoints`, `index`, `brokers`. Shipped values (both `enabled: false`, broker `paper`): NIFTY 60 s / 12 points / target 5 / stop 10; SENSEX 60 s / 20 points / target 25 / stop 50, `maxInvestment` 200000. They are the best of one-day sweeps (NIFTY expiry Dec-08, SENSEX expiry Dec-03), so in-sample: no other expiry day was tested.
Backtest: `src/tools/ExpiryRocBacktest.ts` (`MOCK_BROKER=true node dist/tools/ExpiryRocBacktest.js --day Dec-03 --index SENSEX --rocSeconds 60 --rocThreshold 20 --target 25 --completeStop 50`; when the ATM strike has no stored price the nearest priced strike is bought). Test: `node dist/test/expiryRocStrategy.test.js`.

### RangeBreakoutStrategy (`RangeBreakoutStrategy.ts`, on `CandleEntryStrategy` -> `LimitEntryStrategy`) — config: `enabled: false`, multi-broker

Trades a break of the rolling Nifty range: the high / low of the last `rangeMinutes` (30) completed minutes. A tick above the high buys the ATM CE, below the low the ATM PE, current expiry; inside the range (high and low included) nothing happens. A trade happens only if the range is wider than `rangeWidth` (35) Nifty points; absent = no filter.

- The range is collected from the first tick from 09:15 (or from when the block is enabled), so the first possible trade is 30 minutes later. It is in memory only: a restart or a hole of 2 or more minutes in the ticks starts the collection again. No entry from 15:00.
- One position at a time, at most `maxNumberOfTrades` (3) a day; absent = no limit. Below the limit, once it is sold the next break of the last 30 minutes buys again. An entry cancelled unfilled is followed the same way and is not counted; a refused or unknown one ends the day.
- Size: fixed `quantity` (65) per broker; `maxInvestment` is not read. Exit: `target` 20 and `stop` 20 (points) and the EOD close. No max-profit limit (`NO_MAX_PROFIT_TYPES`), so `settings.maxProfit` does not lock it before the target; `settings.combinedMaxProfit` still counts it.

### AverageSkewStrategy (`AverageSkewStrategy.ts`, derived from RangeBreakout) — config: `enabled: false`, multi-broker

Over the last `periodMinutes` (30) completed minutes of Nifty ticks: open = first tick, close = last tick, avg = mean of every tick. close - open negative and the avg within the bottom 40% of low..high buys the ATM PE; close - open positive and the avg within the top 40% buys the ATM CE (current expiry); the 40% lines are included. Either buy also needs the order-book surplus (tbq - tsq: CE at the strike at or above spot, PE at or below it; the larger positive one wins) to favour the same side. Judged once a minute.

- Collection, one position at a time, `maxNumberOfTrades` (1) a day, restarts, gaps and the 15:00 entry cut-off are as for RangeBreakoutStrategy.
- Size: `maxInvestment` per broker. Exit: `target` 10 and `stop` 10 (points) and the EOD close. Unlike RangeBreakout, the max-profit limits apply.

### CandleEntryStrategy (`CandleEntryStrategy.ts`) — shared base of NextWeek, Breakout, GammaBurst and HighLow, not a strategy
Extends `LimitEntryStrategy`: fixed `quantity` sizing (overrides `sizeOrder`; the validator requires a positive multiple of the NIFTY lot size 65 per broker for these two
types, and `maxInvestment` is not read), and the target / completeStop exit copied from MomentumAtFixedTime (`placeExit`, `topUpExit`). MomentumAtFixedTime was left on its
own copy so no live strategy was touched; the two can be merged later.

### TopStockOptionsOpeningGapStrategy (`TopStockOptionsOpeningGapStrategy.ts`) — config: `enabled: true`, multi-broker
**Entry**: one-shot per day, **fired by the first Nifty tick the strategy is
delivered, i.e. the first tick of the 09:15 open** (since 2026-11-12 the
dispatcher delivers nothing before 09:15; before that change it was 09:10).
It is NOT a trading window in the design sense: there is no "wait for the
pre-open price to settle" step. `isTimeInRange()` (9:10–9:20 constants in the
file) exists only because the strategy base needs a range test; it is a
retry limit, not the trigger. A retryable skip (no OHLC data yet) is retried
on later ticks, one attempt per 15 s, until 9:20, and a successful dispatch
of the legs records the day as fired. Do not describe this strategy as
"fires inside a 9:10–9:20 window" or as "waiting for the pre-open
equilibrium price". Gap is computed live, not from any CSV: one batched ANT OHLC
call (`getOpenAndPrevClose`) over a static Nifty-100 universe
(`data/nifty100_symbols.txt`, snapshotted from NSE's index-constituent CSVs —
re-run the fetch by hand every few months to refresh it; not wired to a
cron), ranks by `|Gap %|` descending, takes the configured rank window
(default ranks 3–5, i.e. `rankStart: 3`, `rankCount: 3`), adds on Mondays the weekly momentum picks (below), and for each one
buys the nearest-strike CE (gap up) or PE (gap down) option — one leg per
(stock, broker) pair, isolated via `Promise.allSettled` so one leg's
contract-resolution/order failure doesn't abort the others.
**Monday weekly momentum picks**: on a Monday, every stock in the
`WeeklyMomentumStrategy` block's `stocks` whose own open is above the previous
close (any size of gap) also gets a CE, provided `picksWeek` is that day's date.
A pick already in the rank window is bought once. So a Monday buys up to 8
options (3 gap + 5 picks), other days 3. `WeeklyMomentumStrategy` need not be
enabled; `scripts/momentum_picks.py` (run by hand) writes the picks.
**Product (overnight, not intraday)**: the position is meant to be held
past the session. Kite places `NRML` and Breeze `options` (both carry
forward). **ANT product, all F&O option orders** (antExecutor.ts): entries are
`LONGTERM` (ANT's carry-forward, Kite's `NRML`) and are stored on the Trade; an
exit takes the booked position's product, and a position with none recorded is
`INTRADAY` (bought before 2026-12-11). While a contract is still held or being
bought `INTRADAY` today, a new buy of it is `INTRADAY` too. ANT bracket and cover
orders stay `INTRADAY` (AliceBlue squares `INTRADAY` off at ~3:15-3:20pm).
`LONGTERM` comes from AliceBlue's Postman collection and has not been verified
against a live order; if one is rejected, check the logged response.
**Multi-broker (`brokers: [kite, breeze, ant]`)**: ranking stays
broker-independent — the single ANT OHLC batch call picks the stocks and
`AntContractMaster.findNearestStrikeOption` picks the reference strike +
nearest expiry for each one; every configured broker then resolves its OWN
tradable contract for that SAME (strike, expiry) pair
(`KiteContractMaster.findExactOptionBySymbol`,
`BreezeContractMaster.findOption` via `getEquityStockCode` for the ICICI
shortName) rather than independently re-picking a strike, so a stale
weekly-vs-monthly master on one broker can't silently diverge from what ANT
chose (the exact failure class flagged in `KiteContractMaster.ts`'s own
`refreshIfStale` comment). `kite` is accepted as an alias for `kite`;
unknown broker names are dropped with a log; an empty/missing config falls
back to `['ant']`. `lots` applies **per stock per broker** — 3 stocks × 3
brokers = up to 9 positions — and the shared per-user capital/loss caps
(`canPlaceOrder`) can reject a later broker's leg once an earlier one has
used up the budget.
**Contract resolution**: uses `AntContractMaster.findNearestStrikeOption`
(not `findATMOption` - its strike-rounding step only covers NIFTY/SENSEX,
defaulting to a flat 50 for everything else, which almost never matches a
real listed strike for an individual stock) to pick the strike nearest to
the stock's `Latest Open` from the real listed strikes for the nearest
expiry. A breeze leg is skipped (logged, not fatal) if the ICICI shortName
isn't plain letters (e.g. `M&M`) or no contract exists at ANT's exact
expiry.
**Entry/exit — ant**: 1 lot (`lots` config, default 1) per leg, bought at
MARKET with AliceBlue's `marketProtectionPercent` (`marketProtectionPercent`
config, default 5) instead of a pre-trade-LTP marketable limit — this drops
the second (pre-buy) OHLC call entirely, cutting the ANT-throttled gap
between ranking and the first buy to well under a second. If ANT rejects the
MARKET+protection order (`EC965`/"Market orders are not allowed"),
`antExecutor.enterPosition` falls back to a marketable LIMIT priced off
`ANT.getScripQuote` (not OHLC-throttled).
**Entry/exit — kite/breeze**: bought via the broker-dispatched
`butterflyBuyLeg` IPC (`marketBuyBareOnKite`/`marketBuyBareOnBreeze` —
themselves a marketable LIMIT at the live best bid/ask, not a true broker
MARKET order), using the ANT-native token for the live-quote lookup and
that broker's own trading symbol to place the order. The target is computed
strategy-side from the real fill, with the identical formula ANT's
`antExecutor` uses server-side, and placed as a separate resting sell via
the broker-dispatched `brokerPlaceLimitSellBare` IPC
(`placeLimitSellBareOnKite`/`placeLimitSellBareOnBreeze`).
**All brokers**: the resting target-only exit is a separate limit sell
placed after the real fill, at the price where the filled quantity earns
`targetAmount` rupees (default 1000) per position: `fill + targetAmount /
quantity`, rounded up to the tick. There is no stop. It is one resting limit
sell per leg and exit is self-managed (no re-place-on-cancel, no reconcile), not broker-owned;
`getMonitorConfig()` returns `null` and `canHandleOptionQuote()` is always
`false` accordingly. `exitMonitor.ts`'s `SELF_MANAGED_STRATEGY_TYPES` lists
this strategy's type so a restart's `reconcileFromTrades()` never
re-registers these trades as broker-owned; the kite/breeze fills on the
resting sell are picked up by `pendingLimitOrders.ts`'s/
`breezePendingLimitOrders.ts`'s own pollers like any other bare limit sell.
**Fire-and-forget**: `executeTrade()` dispatches every leg's buy+fill-wait+
sell and returns immediately once all buys are in flight; per-leg
aggregation (entered-count logging, `durablyDisable`) happens in the
background via a detached `Promise.allSettled(...).then(...)`.
**Restart safety**: a `.topStockOptionsOpeningGap_firedToday.<userId>.json`
marker (namespaced by `userId`, same pattern as `BulkPcrAutoStartStrategy`'s
`.bulkpcr_armed_slots.json`, written *before* any leg is dispatched)
prevents a process restart inside the trading window from re-entering all
legs a second time the same day.
**Config keys** (`config.yml`): `enabled`, `brokers` (or legacy single
`broker`), `rankStart`, `rankCount`, `marketProtectionPercent`, `lots`, `targetAmount`,
`logEnabled`. This places real option orders across up to `rankCount`
stocks × `brokers.length` brokers at once; a dry run of the log output
(rank selection, resolved contracts) should be reviewed before changing the
rank window or broker list.

### BiDirectionStrategy, DiffStrategy, PivotStrategy, HighLotStrategy, TestStrategy
Legacy/early-prototype strategies registered in `StrategyFactory.ts` but with
no `config.yml` block, so `Strategies.initialize()` never instantiates them —
dead in practice. All predate the PCR/LegManager infrastructure; several use
hardcoded constants instead of config (e.g. `HighLotStrategy`'s
`buyQuantity = 300`, `BiDirectionStrategy`'s `initialQuantity = 65`), rely on
`this.stats.results.pivot`/`eventName == 'priceUpdate_60'` from an older
`decision.ts` shape, and self-manage exits with no stop-loss (`HighLotStrategy`
even has a `// REVISIT` log line where a sell call was commented out,
`HighLotStrategy.ts:63-64,71-72` — its sell paths are non-functional as
written). Not worth deep individual documentation; read the file directly if
reviving one, and verify current `decision.ts`/`OrderClient` APIs still match
before trusting anything here to actually place orders correctly.

### ORBPrevious.ts — not registered, not live
`export class ORBPrevious extends Strategy` (no `export default`, absent from
`StrategyFactory`'s `STRATEGY_REGISTRY`) — an opening-range-breakout stub
whose entire `process()` body is commented out. Cannot be armed via config at
all in its current state.

### MomentumSignal.ts — helper, not a strategy
Not a `Strategy` subclass. One-shot ATM CE/PE order-book-imbalance (tbq/tsq)
reader used only by `ContinuousStrategy` as an optional entry veto (see
`ContinuousStrategy` above) — subscribes ANT depth-mode ticks for the nearest
ATM CE/PE, waits up to `momentumTimeoutMs` for both legs' imbalance to agree,
then unsubscribes. Returns `null` (never blocks) on ATM-lookup failure,
timeout, or CE/PE disagreement.


## Entry strike selection (index buys)
Spot-based index entries (BulkPcr `chunkedBuyIndex`, `buyIndexOnAnt`/Kite/Breeze buys, `/demo/resolve`) no longer buy pure ATM.
`AntContractMaster.entryStrike()` shifts ATM OTM by half the trading days left to the nearest expiry, rounded up (`otmSteps` in `src/util/expiryOffset.ts`):
CE up, PE down; pure ATM on expiry day. Nifty (Tuesday expiry): Wed 2, Thu 2, Fri 1, Mon 1, Tue 0 steps
(SENSEX uses its own expiry and a 100 step). The expiry comes from the contract master, so a holiday-shifted expiry counts as day 0;
mid-week NSE holidays are not subtracted. A strike missing from the chain steps back toward ATM. Exact-strike buys, ContinuousStrategy's
`pickStrikeFromChain` and MomentumSignal's ATM veto lookup are unchanged.

## ResultsGapStrategy (paper only)
Nifty 100 stock options on the opening gap. A stock signals when |gap| >= `gapMultiple` x its 20-day average daily range; first session after its results: follow the gap (up = CE), any other day: against it (up = PE). Largest gap/range first, `maxInvestment` (total for the day) split over `maxPositions`, whole lots only, sold at `exitTime`; no target or stop.
Keys: `brokers: [paper]`, `maxInvestment`, `maxPositions`, `gapMultiple` (1.5), `entryTime` ('09:16'), `lastEntryTime` ('09:25'), `exitTime` ('15:15'). It ignores `settings.tradingWindow`.
Input `data/results-gap/today.json` is written by `scripts/results-gap-prep.py` (run by hand, ~2 minutes; needs the Python package `yfinance`); with no file dated today nothing is bought. Backtest: `docs/specs/SPEC-results-day-gap.md`.

## Paper broker storage
`TopStockOptionsOpeningGapStrategy` with `maxInvestment` set splits it equally over the stocks selected that day and buys the whole lots that fit (`lots` is used only without it).

Paper fills (`paperTrades`), closed trades (`paperClosedTrades`) and the open book (`paperBook`) are kept in Mongo and restored when the order process starts.
