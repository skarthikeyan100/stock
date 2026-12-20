# Fourth-round review (report only), 2026-12-08

Range: `53e3d8e..0043844` plus the uncommitted work in `icici/` and `whatsapp/` on 2026-12-08.
**Last reviewed commit: `0043844`** (uncommitted work as of 2026-12-08 12:15 IST). The next review starts there.

Method: high effort, four inline angles, deduplicated, not separately verified. No tests or tsc run. No source or config changed.
Not read line by line: new backtest tools and scripts, `ProposedScaledStrategy.ts`, the committed body of `DoubledOnceSimpleContinuousStrategy.ts`, tests other than the Expiry one, docs.

## Important

1. `src/routes/trading.ts:73` - Any session-less loopback `POST /order/buy` now places a real Kite order as `LOOPBACK_BUY_USER`. Loopback is also exempt from the CSRF header (`server.ts`), so a web page open in a browser on this machine can send it with a no-preflight form POST to `localhost:3000`. Fix: require `X-Requested-With` or a local secret for the session-less path, and send it from the WhatsApp bridge.

2. `src/processes/order/antExecutor.ts:1132` - An ANT target exit can sell below the target. An unconfirmed exit goes to `scheduleExitRecheck(..., 0)`, and `placeReplacementExit` prices the replacement at `ltp * 0.99` with no `minSellPrice`. A resting floor-priced sell is exactly the unconfirmed case. Fix: carry the floor on the pending order and apply it in every replacement.

3. `src/processes/order/fillNetting.ts:49` - After a restart or a sync, the later part of a partly booked buy is lost. `recordFill` now stores two Buy docs under one order id (`partOfLiveOrder` and the rest), but `collapseFillsByOrderId` keeps only `docs[0]` for the same user. Example: 65 booked, 130 more fill later; restore sees 65. Fix: keep the docs that are parts of one order (`partOfLiveOrder` / `bookedBefore`).

4. `src/strategy/ScaledHedgedStrategy.ts:1202` - The same price step can be hedged twice. `hedgeSteps` is incremented only on the normal buy path, not when an unconfirmed buy is adopted (here and in `settlePendingHedges`, line 1394). With `hedgeSteps` 1 and an adopted step-2 buy, the next tick at that price buys step 2 again. Fix: increment on both adoption paths.

5. `src/strategy/SimpleContinuousStrategy.ts:1237` - A second hedge can be bought for one open leg. When another leg closes at target, `open.hedged = false` and `hedge()` run even if the open leg already has a hedge in flight, a recorded `pendingHedge`, or `noFunds`; `runHedge` checks none of these. The uncommitted `DoubledOnceSimpleContinuousStrategy` has a `free` guard for this. Fix: apply the same guard here.

6. `whatsapp/src/wealthwave.ts:43` - A "breakout confirmation" call is bought before the breakout. The entry price is sent as `price`, which the loopback path turns into a resting limit buy with no 5-minute cancel; with the option at 100 and entry 120 it fills at once near 100, while target and stop points were computed from 120. Fix: wait for the LTP to cross the entry (trigger order or watcher).

7. `whatsapp/src/wealthwave.ts:49` - The call's expiry ("8th Dec") is dropped, so the buy goes to whatever expiry icici resolves for the strike. A call for a later expiry, or an old message delivered late, buys a different contract. Fix: parse the date and send a full contract, or refuse when it is not the resolved expiry.

8. `whatsapp/src/index.ts:67` - A repeated or reposted call places another order. Nothing de-duplicates by message id or contract, and the loopback limit buy returns at once, so the server's "still waiting" guard does not hold the second one. Fix: persist handled calls per day and skip repeats.

## Nit

9. `scripts/login.sh:35` - Every successful login run (for example `login.sh prism` later in the day) starts another `npm run server` in the data project, overwriting `server.out`. Fix: start it only when it is not already running.
