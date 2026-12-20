# Plan: icici data process reads ticks from ~/later/data via Mongo (no ANT websocket)

Status: plan only, not implemented.

## Context
The ANT websocket went down several times on 2026-12-02. `~/later/data` (Shoonya/Noren, Express on port 4000) already captures NIFTY/SENSEX spot and option ticks into Mongo db `stocks`. Decisions:
- icici's `data` process **always** reads ticks from Mongo (no ANT websocket).
- **No Mongo replica set.** Local mongod is standalone, so change streams are not used. Ticks are read by **polling** on `_id`.
- Extra options are requested from later/data through an **HTTP route**.

## Verified facts
- later/data collections: `Quote` (spot; token, index, ltp, ltt, time), `OptionQuote` (tsym, index, strike, optionType, ltp, ltt, time, oi, vol, tbq, tsq; **no token**), `FutureQuote`, `VixQuote`. Written 09:15-15:30 IST only; exported and cleared at 15:45 (`prism.ts:174-246`, `server.ts` backup).
- later/data subscribes only ATM +/-3 strikes (CE+PE) per index at connect (`prism.ts:480-509`). Its only routes are `/connect` and `/subscribe` (indices/VIX only, `server.ts:69-80`). `socket_close` clears all subscription maps (`prism.ts:88-99`), so any dynamic add must be persisted and replayed.
- icici plug point: `DataStream` interface (`src/processes/data/DataStream.ts:141-159`), registry `src/processes/data/../dataProcess.ts:38-41`, feed names `src/ipc/feedSource.ts`. Streams emit `{type:'nifty'|'sensex'|'fut'|'option', quote}` via `writeTick`; ANT mapping is `AntDataStream.emitTick` (319-343). Consumers (strategies/order/frontend) need no change.
- Mongo URL in icici: `src/tools/mongo.ts` (`mongodb://localhost:27017/stocks`, same db as later/data).

## Approach
1. **later/data: `POST /subscribe-option`** `{index, strike, optionType, expiry}` (or `tsym`). Uses `resolveContract` (`prism.ts:404`), `NorenRestApi.subscribe` + `subscribeDepth` (`RestAPI.ts:540-560`), `subscribedOptions.set`. Persist extras in a Mongo collection (`ExtraSubscription`) and replay after every `connect()`. Idempotent. Add `token` to `OptionQuote` docs so icici can map ticks.
2. **icici: `MongoDataStream implements DataStream`** (`src/processes/data/MongoDataStream.ts`):
   - Poll `Quote` and `OptionQuote` every ~200 ms with `find({_id: {$gt: lastId}}).sort({_id: 1}).limit(N)`; keep `lastId` per collection; start from the latest `_id` at connect (no historical replay).
   - Map docs to `NiftyQuote` / `SensexQuote` / `FutQuote` / `OptionQuote` and call `writeTick`.
   - Poll `FutureQuote` for the NIFTY future (VWAP strategies) and `VixQuote` if used.
   - `subscribeOption(token)` resolves token to contract from the existing contract master and POSTs to later/data; `DataServer` already ref-counts holds.
   - Retry/backoff through `connectRetry.ts`; the per-poll batch cap prevents a backlog from blocking.
3. **Wire as the `ant` feed** in `dataProcess.ts` so `BROKER_TO_FEED_SOURCE` routing and consumers stay unchanged. Do not start `AntDataStream`/`AntWebSocket`. Add `settings.tickSource: mongo` in `config.yml` (value only) so ANT can be restored by config.
4. **Stale-feed alert:** no new insert for N seconds while market is open raises the existing `feedDown` ALERT path (`strategiesProcess.ts:492-496`). Also alert when later/data's `/health` (add if missing) reports Shoonya socket down or token expired.
5. **Index indexes:** ensure `_id`-ordered reads need no extra index; add `{tsym:1,_id:1}` only if filtering by tsym proves slow.
6. Docs: update `docs/` data-process section and `ToDo.md`.

## Risks / open items
- Polling latency (~200-500 ms) versus websocket; confirm acceptable for fast strategies.
- Shoonya token expires daily: later/data must be logged in (`scripts/login.sh prism`) before market open.
- later/data is now a single point of failure; add a pre-market check (like `scripts/claude/restart-check.js`).
- `ltt` comes from the Shoonya feed `ft`; verify clock alignment with icici's staleness checks.
- ATM set in later/data is fixed at connect; strikes drifting outside need `/subscribe-option`.

## Verification
- `npx tsc`; unit tests for `MongoDataStream` with a fake `CollectionLike` (pattern in `TickStore.ts`, `test/dataLink.test.ts`).
- Insert synthetic docs into `stocks.OptionQuote`/`Quote`; confirm the icici data socket broadcasts matching ticks and strategies receive them.
- Call `/subscribe-option` for a non-ATM strike; confirm ticks appear; force a later/data reconnect; confirm replay.
- Market hours: compare Mongo-fed LTP with broker LTP for NIFTY and two options; stop later/data and confirm the stale alert.
