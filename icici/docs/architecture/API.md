# API Documentation

The REST + SSE API served by the `frontend` process (`src/server.ts`; one route module per area under `src/routes/`). Rewritten 2026-10-29 from the registered routes: the earlier version documented many Shoonya-era endpoints that no longer exist. Request and response shapes live in the route's source file; this document lists what exists, who may call it, and what it does.

Base URL: `http://localhost:3000` (also listens on 80, and 443 when `key.pem`/`cert.pem` exist).

## Conventions

- **Identity.** The signed `session` cookie (`email|issuedAtMs`, set by `POST /auth/login` or `POST /auth/employee-login`) is the only identity. `X-User-Id` is no longer trusted. Loopback callers (ops scripts) skip auth.
- **Auth levels** used below: *none*, *auth* (any logged-in user), *self/admin* (the user in the path, or an admin), *admin*.
- **State changes are POST (or PATCH/DELETE) only.** Every non-GET request must carry an `X-Requested-With` header (any value) unless it comes from loopback; this is a global guard in `server.ts`. `POST /breeze/callback` is exempt (the broker's own page posts to it).
- **Errors.** Handlers answer `{ error }` JSON with 400/401/403/404/409/500; an unhandled rejection becomes a generic JSON 500.
- **Routes removed 2026-10-29** (no caller anywhere): `/connect`, `/openTrades`, `/trades`, `/closedtrades`, `/users/:email/trades/closed`, `/refreshtrades`, `/subscribetrades`, `/stats`, `/quotes`, `/niftyquote`, `/quote`, `/search`, `/logout`, `/candles`, `/prism/oauthurl`, `/prism/authcode`, `/prism/token`, `/prism/orderbook`, `/breeze/order/buy`, `/breeze/order/squareoff`, `/breeze/connect`, `/breeze/stream`. The GET twins of the state-changing routes are gone (`/ant/connect`, `/order/buy`, `/order/lock-profits`, `/order/squareoff`, `/strategies/:type/reset` are POST only), `/strategies` no longer takes `enable=` (enabling a strategy is a `config.yml` edit), and `/prism/canPlaceOrder` is now `/order/can-place`.

## Authentication

| Route | Auth | Purpose |
|---|---|---|
| `POST /auth/login` | none | Admin sign-in. Body `{ credential }` (Google ID token). Verifies audience and `email_verified`; only an `ADMIN_EMAILS` account is accepted (403 otherwise). Sets the session cookie. |
| `POST /auth/employee-login` | none | Body `{ username, password }`. Employees only, enabled only; one generic 401 for every refusal. 429 after 10 tries for a username in 5 minutes (a successful sign-in clears them) or 30 a minute from an address. |
| `POST /auth/change-password` | employee (real session) | Body `{ currentPassword, newPassword }` (6 to 128 characters). 403 for an admin or while an admin is acting as the employee. Ends the employee's other sessions and re-issues this cookie. |
| `GET /auth/me` | session | The current user (re-issues a legacy cookie with an issue time). 401 `Not logged in` otherwise. |
| `POST /auth/logout` | session | Clears the cookie. |

## Users, KYC and documents

| Route | Auth | Purpose |
|---|---|---|
| `GET /users` | admin | List accounts. Each row (and every client user object) carries `lossLimit` (the daily loss limit in force), `effectiveLimits` `{ dailyLoss, weeklyLoss, perTradeLoss, maxProfit, maxTrades }`, `globalLimits` (the same from `settings.levelRules` alone) and `limitOverrides` (the fields an admin set for that user). |
| `POST /users` | admin | Create an **employee** and generate their offer letter: `{ username, name, password (6 to 128 characters), mobile, contactEmail?, designation?, dateOfJoining? (default today), level? (`beginner` default or `advanced`), managerName?, address?/city?/pincode? (optional, legacy), salary: { basic, vda, internetAllowance }, lossLimit?, lotLimit? }` (username 3-32 of `a-z 0-9 . _ -`; 409 if taken; 400 names the missing or bad field). Assigns `employeeId` (`EMP-001`) and the letter's reference (`OFFER/<year>/001`). The account key is `<username>@employee.invalid` (`src/employee.ts`); passwords are stored hashed (scrypt). There is no role to choose: admins come from `ADMIN_EMAILS`. |
| `POST /users/:email/password` | admin | Body `{ password }`: set an employee's new password; their sessions end. |
| `DELETE /users/:email` | admin | Delete an account. |
| `PATCH /users/:email/verify` | admin | Body `{ field, verified }`: set one verification flag (email, phone, address, dob, pan, aadhar). |
| `POST /admin/act-as` | admin (real session) | Body `{ email }`: use the app as that user. Sets a signed `actas` cookie (8 h); every route then acts as the target (so admin-only routes are refused until exit) and orders mirror as for any trader. Refused for yourself, another admin, a disabled or unknown user. |
| `POST /act-as/stop` | admin (real session) | Drops the `actas` cookie. `GET /auth/me` returns the effective user plus `actingAs: { admin, adminName }` while acting. `POST /auth/logout` revokes only the real session and clears `actas`. |
| `GET /admin/erasure-log` | admin | Account-erasure log (Mongo `erasureLog`, newest first, max 500): pseudonym, HMAC of the email, requester (the admin), per-collection counts, status. Holds no personal data. |
| `POST /users/:email/settings` | self/admin | Trading settings (loss limit, lots, investment mode, capital, `useGTT`, broker, caps, manual target / complete stop points). Every change is pushed in full to the trading process. A non-admin may send only `investmentMode`, `lotCount`, `manualTarget` and `manualCompleteStop` (`lotCount`: the lots in ONE order in lot mode, 1 to 10; it is not a daily cap, and a real user has no daily lot cap) (the Flash Trade settings popup; targets/stops must be > 0 or null to clear); every other field is admin-only (403). An employee cannot request Advanced (`POST /user/upgrade-request` refuses them); an admin changes them (Admin > Users > More > Make Advanced). A **Beginner** always trades by lots (1 lot every time, capped by `lotLimit`): `investmentMode` reads back as `lotCount` whatever is stored, and `investmentAmount` is refused (403). A Beginner is also refused any own target / stop-loss (Flash Trade uses the global ones); an Advanced user is not. Admin-only risk limits `lossLimit` (daily loss, ₹), `weeklyLossLimit`, `perTradeLossLimit`, `maxProfit` (₹ a day; reaching it blocks new buys for the day) and `maxTrades` (trades a day): a positive number sets the user's own value, `null` clears it so the global `settings.levelRules.<level>` one applies (`maxDailyDrawdownPercent`, `maxWeeklyDrawdownPercent`, `maxLossPerTradePercent`, `maxDailyProfitPercent` of the user's capital; `maxTradesPerDay`, default 3). Admins are exempt from max trades. Admin-only `proficiencyLevel` (`beginner` default, or `advanced`; `advanced` goes through the upgrade path (Advanced share, capital, `advancedSince`), and moving an Advanced user back to `beginner` is refused with 403): picks the loss limits and maximum payment in `config.yml` `settings.levelRules`. Admin-only `brokers` (list of `kite`/`ant`/`breeze`, 2026-11-17): several brokers for the ADMIN account only (403 for any other role); the first becomes `broker` unless the same call sets it (see `POST /order/buy`). Admin-only `investmentModeLocked` (boolean): while true the user's own `investmentMode` change is refused with 403 (sending the unchanged value is fine); an admin can still set `investmentMode`. |
| `PATCH /users/:email/profile`, `/kyc-numbers`, `/bank-details` | self/admin | Phone and legal name, PAN/Aadhaar numbers, bank details. |
| `POST /users/:email/documents/:docType` | self/admin | Upload a KYC document (multipart `file`, 5 MB, type sniffed; PAN/Aadhaar numbers are OCR-checked). |
| `GET /users/:email/documents/:docType` | self/admin | Download it. |

## Levels (2026-11-14)

A user is **Beginner** (default) or **Advanced**; Advanced is permanent. The numbers (loss limits, max profit, max trades, capital, per-trade loss cap) live in `settings.levelRules` in `config.yml` and are the default for every user; an admin can override each per user in the Users table (`src/levelLimits.ts` `effectiveLimits`). Code: `src/routes/levels.ts`, `levelUpgrade.ts`, `capitalRequests.ts`, `levelGate.ts`.

| Route | Auth | Purpose |
|---|---|---|
| `GET /level-rules` | none | The level table (both levels' numbers). |
| `GET /user/level-status` | auth | `{ level, advancedSince, successfulWeeks, requiredWeeks, pendingUpgradeRequest, pendingCapitalRequest, accountClosed }` for the caller. A successful week is a completed Wednesday-Tuesday week with a net profit and no daily or weekly loss-limit breach. |
| `POST /user/upgrade-request` | auth | A Beginner asks to become Advanced (no body, no terms acceptance); one pending request per user (400 on a duplicate, an Advanced user or a closed account). |
| `GET /admin/upgrade-requests?status=` | admin | `pending`, `approved` or `rejected` (400 otherwise); rows carry `id`, `user`, `userName`, `successfulWeeks`, `currentCapital`, `createdAt`. |
| `POST /admin/upgrade-requests/:id/decision` | admin | Body `{ decision: 'approve'\|'reject', capital?, note? }`. Approve makes the user Advanced (capital defaults to the Advanced level's), pushes it to the trading process and notifies (`level_status`); reject notifies with the note. 409 if already decided. |
| `POST /user/capital-request` | auth | Body `{ amount }` (number). Advanced users only, with at least `requiredWeeks` successful weeks, one pending request, at most 10x current capital; 400 with the reason otherwise. |
| `GET /admin/capital-requests?status=` | admin | Same shape as the upgrade list, plus `amount`. |
| `POST /admin/capital-requests/:id/decision` | admin | Body `{ decision, amount?, note? }`: approve sets the capital (the requested amount unless `amount` overrides it). 409 if already decided. |

**Gating (server-side).** `POST /order/buy`: a Beginner gets 403 for a buy that names a `contract` (Search & Buy is Advanced-only) or a `strikePrice` and the global target / stop-loss apply whatever the request carries. The per-trade loss budget (`maxLossPerTradePercent` x `accountCapital`, `investmentAmount` mode) does NOT shrink a manual buy: it is enforced as an exit (the stop is held to budget / quantity per share; see `bookkeeping.lossBudgetStopPoints` / `tightenStopToLossBudget`, `src/levelLimits.ts`).

## Salaries and offer letters (employees, 2026-11-30)

Code: `src/routes/salaries.ts`, `salary.ts`, `salaryAmounts.ts`, `salarySlip.ts`, `offerLetter.ts`, `employeeFiles.ts`; the employer as printed is `src/employer.ts`. Collection `salaries` (one per `user` + `month`); PDFs in GridFS (`salary_slips`, `offer_letters`). No email is sent.

| Route | Auth | Purpose |
|---|---|---|
| `GET /admin/salaries/release?month=YYYY-MM` | admin | The review: `{ month, totalDays, rows }` of every enabled employee who had joined by that month, with structure, default paid days (from the joining date) and what is already released. |
| `POST /admin/salaries/release` | admin | `{ month, paidOn, rows: [{ user, paidDays?, bonus?, otherDeductions?, professionalTax?, paymentMode?, paymentRef? }] }`: record each as paid and make its payslip. `otherDeductions` defaults to loss of pay pro rata on the structure; `paymentMode` is `Bank Transfer` (default) or `UPI`; EPF and ESIC are 0. One bad row releases nothing (400); an employee already released for the month is returned in `skipped`; a month that has not begun is refused. A release cannot be changed from the page. |
| `POST /users/:email/salary-structure` | admin | `{ basic, vda, internetAllowance }`: revise the monthly salary (released months and the offer letter keep their amounts). |
| `GET /users/:email/salaries`, `/salaries/:id/slip` | self/admin | Own released salaries; the payslip PDF (shown in the browser). `npm run salary-slips -- --month=YYYY-MM [--user=<username>]` remakes a month's slips from the stored records. |
| `GET /users/:email/offer-letter` | self/admin | The generated offer letter (shown in the browser). There is no upload and no regeneration. |

## Broker login and ops queries

| Route | Auth | Purpose |
|---|---|---|
| `GET /:broker/login` for `ant`, `kite`, `breeze`, `prism` | none | Redirects to the broker's login page. (`paper`, the in-memory strategy-only broker, has no login route.) |
| `GET /:broker/callback` (same four), `POST /breeze/callback`, `GET /shoonya/callback` | none | OAuth / session callback: exchanges the token, tells `data` to reconnect (ANT, Breeze), has the trading process reload the session (3 tries), redirects to `/`. `/shoonya/callback` is Prism's, registered at the broker. |
| `GET /broker/:broker/trades`, `/broker/:broker/positions` | admin | The broker's own trade book / positions (debug and ops; used by `scripts/check-broker-sessions.sh`). |
| `POST /ant/connect` | admin | Asks `data` to reconnect the ANT feed (it also reconnects by itself). |
| `GET /ant/stream` | admin | Raw SSE relay of every tick `data` sends. |

## Trading

| Route | Auth | Purpose |
|---|---|---|
| `POST /order/buy` | auth | Manual buy through the user's broker (kite, ant or breeze; risk limits apply). Quantity: `investmentMode` `investmentAmount` buys as many lots as the remaining capital covers (net of open positions and pending orders; no lot-count cap; clamped to the per-order cap, one lot minimum; the per-trade loss budget (`maxLossPerTradePercent` x `accountCapital`) never shrinks the quantity: the order's stop is tightened to min(order/user/global stop, budget / quantity) on the 0.05 tick (a cheap option whose budget per share is under one tick keeps one tick and logs an ALERT), an add-more is budgeted against the combined position, the merged position's stop is raised to the budget after the buy and on restart restore, and a Kite GTT placed earlier keeps its looser stop (ALERT); NOT clamped to the exchange freeze quantity: above it (NIFTY 1755, SENSEX 1000) the buy is placed as several orders of at most the freeze quantity, all booked into one position whose target/stop is enforced by the in-app exit monitor and sold in freeze-sized chunks; if a chunk fails the call returns an error naming what filled), `lotCount` buys one lot. For a non-admin user in `investmentAmount` mode, this endpoint refuses the 4th trade of the day with a 403 (counted from open + closed trades opened today; a position closed in pieces counts once). Admins and `lotCount` users are not capped; strategies and other order paths are unaffected. Applies to the `contract`, `strikePrice` and plain `right` (ATM) forms alike. **Several brokers (admin account with `brokers: [...]`, 2026-11-17):** the buy is placed independently on EVERY listed broker at once, each leg sized, limit-checked (lot limit, account capital) and managed on its own broker (own fills, own target/stop, own exit; nothing is split or shared), and never mirrored. The reply is `{ fanOut: true, results: [{ broker, ok, result | error }] }` with 200 when at least one leg is in (a leg that failed does not undo the others) and an error naming every broker when none is. ANT manual buys are never bracket orders and Breeze has no GTT/bracket: on both, target/stop are enforced by the in-app exit monitor whatever `useGTT` says (the latest buy's levels govern the position; strategy ANT buys still use brackets); on Breeze the order is a limit at the widest of Breeze's and ANT's ask. |
| `POST /order/squareoff` | auth | Square off a position (`token` or `tsym`, optional `qty`, optional `broker`). An account on several brokers has one independent row per broker for the same contract: with `broker` only that broker's leg is sold, without it every broker's leg is sold, each attempted even if another fails (the failures are reported together). |
| `POST /order/settarget` | auth | Body `{ token, target, completeStop, broker? }` (numbers >= 0; `broker` limits it to that broker's leg, absent = every leg of the token): set or change target / stop-loss points (from the average price) on an open position; 0, or a side sent at its current level, leaves that side as it is (a level cannot be removed). A Beginner is refused (403: target/stop are fixed); an Advanced user must keep a stop above 0 (a stop of 0 on `/order/buy` falls back to the global stop). A stop wider than the per-trade loss budget is held at the budget stop (not on strategy positions). A changed target at or below the last price is accepted and the position is sold at once, never below the target (a Kite GTT is removed first; a resting lock-profits sell above the price is not moved lower). 409 `{ error }` when nothing was changed: a changed stop already crossed by the last price, no open position, an ANT bracket (strategy positions only), or a refused Kite GTT change (previous levels kept). A change is stored on the newest Buy document (kept across restarts) and moves the in-app hard stop. |
| `GET /order/locked-capability` | auth | `{ lockedPrice }`: whether this server AND its trading process take orders at a clicked price (false while only the frontend process has been restarted; a server without the route answers with its web page or 404). The trading page falls back to the market routes above when it is not true, and says so. |
| `POST /order/buy-locked` | auth | The trading page's buy at the clicked price: body `{ contract \| (index, right, strikePrice), token, limitPrice, target?, completeStop? }`. See "Orders at the clicked price". |
| `POST /order/squareoff-locked` | auth | The trading page's square-off at the clicked price: body `{ token, broker?, price, qty? }`. |
| `POST /order/cancel` | auth | Body `{ broker, orderId }`: cancels one of the caller's own resting orders placed by the two routes above. |
| `GET /order/pricestream?index=NIFTY\|SENSEX&contract=` | auth | SSE: live tick price and age of the two Flash Trade contracts of `index`, of `contract`, and of the caller's open positions, plus the caller's resting orders and their outcomes. Read-only (`src/routes/priceFeed.ts`). |
| `GET /order/can-place` | auth | `{ allowed, reason? }` from the risk gate (loss limit, lot limit, accountClosed). The lot limit applies in `lotCount` mode only; in `investmentAmount` mode (with an account capital set) there is no lot-count cap and the account capital, net of open positions and pending orders, blocks instead ("no capital left"). |
| `POST /order/lock-profits` | admin | See below. |
| `GET /strategyPnl` | admin | Realized and unrealized P&L per strategy (open positions are priced from the trading process's last tick, with a live ANT quote only when it has none; `?match=` regex; `?by=broker` groups by broker instead; `?detail=1` one row per open position; `?opened=today` counts only trades opened today, IST day of `entryTime`, realized and unrealized, a trade with no `entryTime` counts as today; absent or `all` keeps every trade; the response carries `X-Opened-Filter`; `?closed=1` returns one row per CLOSED trade (`strategy, user, broker, tsym, quantity, entryPrice, exitPrice, realizedPnL, entryTime, exitTime`, oldest exit first, same `match`/`opened` filters, response carries `X-Closed-Rows: 1`; no mirrored flag exists on a trade row)); used by `scripts/strategy-status.sh`. |
| `GET /admin/status`, `GET /admin/status/net` | admin | The console's `status` (`?all=true` for `status all`) and `status net` as `text/plain`: the server runs `scripts/strategy-status.sh` (`src/routes/status.ts`; 503 with the script's text on failure). Shown on the admin page's Status tab as tables (`frontend/src/utils/statusTables.ts` parses the text; an unrecognised line stays text), which also has the Lock profits button (`POST /order/lock-profits`, asked to confirm first). |
| `GET /users/:email/trades/open`, `/trades/closed?from&to` | self/admin | A trader's own open trades and closed trades (IST calendar-day range, `to` inclusive): the data behind Profile > Trades. |
| `GET /admin/trades/open`, `/admin/trades/closed` | admin | Open trades and closed trades across users. `from`/`to` (YYYY-MM-DD) are IST calendar days, `to` inclusive of its whole day. |

### Orders at the clicked price
Buy (`order/lockedEntry.ts`): a resting LIMIT buy at `limitPrice` rounded down to the tick, on every broker of the user (kite, ant, breeze). It is never turned into a market order and stays until it fills, is cancelled or the exchange expires it. `token` (the ANT token of the priced contract) must still be what the contract resolves to. Level gating as `/order/buy`; a Beginner may only send the strike that was on their own Flash Trade button within the last minute. The 3-trades-a-day limit counts resting buys. Sizing, risk limits and the loss budget are the market buy's, computed at the limit price; each resting order keeps its value reserved. Above one freeze order it is split into several resting orders (exits then in-app). Target / stop = limit price + / - points (measured from the fill instead when a better fill left a level on the wrong side of it), attached when the fill is booked: Kite GTT when the user uses GTT, else the in-app exit monitor (ANT: never a bracket order; a buy of a contract already held as an ANT bracket is refused). A partly filled order is cancelled after 20 s so the filled part is booked and protected. The admin mirror rests the same order and is cancelled with the user's.

Square-off (`order/lockedSquareOff.ts`): a resting LIMIT sell at `price` rounded up to the tick. A Kite GTT is deleted (and confirmed gone) first and the in-app monitor holds the target / stop meanwhile; a stop, target, expiry or max-loss exit cancels the resting sell before selling, as always. A second call re-prices (cancel with fill re-check, then place). If the sell ends without closing the position, the Kite GTT is put back. Refused for an ANT bracket position and for prism. The admin mirror leg follows the user's fill at market.

Trading page (2026-11-27): a pending order is listed under Active Positions with a "Pending" tag and Cancel (no re-price). The page never sells at market: "Square off" sends the live price (not shown) to `squareoff-locked` and is disabled when there is no usable price, the order mode is not `locked`, or the position is an ANT bracket. Only problems are announced; a fill shows in the positions.

Durable state: Mongo `entryExits` (buys) and `userExitSells` (sells), beside the brokers' pending-order collections.

### POST /order/lock-profits
Sells what the strategies (and the listed frontend users) hold, now. Admin only (loopback callers skip auth). Query: `broker` (`kite`|`ant`|`breeze`|`prism`; omitted = every broker with an open position).

**Who is sold:** every strategy, and the frontend users listed on the `FrontendStrategy` block of `config.yml` (`users`). Other frontend users' positions and orders are left alone. Broker-app (non-platform) positions are never sold; they are listed under `notCovered`.

In order: (1) writes `enabled: false` on every enabled strategy to `config.yml` in one atomic write (hot-reloaded by every process). A disabled strategy takes no action at all - no entries, hedges, averages, refills, stops or exits, and it is not told about fills - so nothing can buy behind the lock. (2) The trading process re-reads `config.yml` and refuses to sell if any strategy is still enabled. (3) `src/processes/order/lockProfits.ts` starts every position at once, one broker never waiting for another:
- **Locked price:** the last price from the live ticks the process already receives (`order/priceBook.ts`; every open position's contract is kept subscribed on the ANT feed), at most 30 s old, rounded **up** to the tick; all positions are priced in the same instant. No quote or positions call is made for a price. A position without a recent tick waits up to 30 s for one and is reported `failed` if none arrives. The sell is never moved below the locked price, so it cannot fill below it; it may not fill.
- **Orders:** a resting sell at another price is modified to the locked price (one write); refused, it is cancelled with a fill re-check and the quantity no longer resting is placed. Unrested quantity is placed at the locked price (chunked at the freeze quantity). Resting buys of the covered owners are cancelled. Writes use the urgent lane of the broker order queue (concurrent, limited per broker per second: kite 10, breeze 10, ant 10, prism 5). A listed user's position with unrested quantity goes through the trading page's square-off path (Kite GTT removed, exit monitor, ANT product); ANT bracket positions are not covered.
- **Retry and repeat:** the call returns as soon as every position rests at its locked price (or is sold); what could not be sent is retried **once**, at the same price, 2 s later and never again (so a 429 is not made worse; the order queue itself does not retry, and a rate-limited modify is not followed by a cancel). A repeat call keeps the price of a lock sell that still rests (stored on the pending order, so across a restart too) and sells any unrested quantity at it; only when no lock sell rests does it lock at the price of that moment. There is no re-price option.

Sells are placed under the position's owning user, so each fill books to its strategy. The call does not wait for fills.

Response: `{ disabledStrategies, lock: { brokers, positions: [{ user, broker, tsym, quantity, entryAvg, limitPrice, filledQuantity, restingQuantity, lockedPnl, orderIds, status, note }], cancelledBuys, totalLockedPnl, notCovered: [{ broker, tsym, quantity }], notCoveredErrors } }`. `status` is `filled`, `resting`, `partial` or `failed`; `resting` (at the locked price, not filled yet) is a normal outcome; `partial` and `failed` are also logged as ALERTs.

Notes: `lockedPnl` is `(limitPrice - entryAvg)` over the filled and resting quantity, from the bookkeeping row's cost (a reconcile restores it from the latest Mongo buy, which can differ from the broker's own average). Whatever is still resting stays at the locked price until it fills, is cancelled or the exchange expires it. Disabled strategies do not manage open legs, so those positions stay open until sold. To trade again, set `enabled: true` on the strategies you want in `config.yml`; a startup reconcile (or `POST /reconcile`) hands the open legs back.

## Streams (Server-Sent Events)

| Route | Auth | Purpose |
|---|---|---|
| `GET /niftystream`, `/optionstream` | auth | Live NIFTY and option ticks (the latest NIFTY quote is replayed on connect). |
| `GET /niftystream/sensex` | auth | Live SENSEX ticks `{ sensex: { ltp, ltt, changePercent } }` (latest replayed on connect). |
| `GET /niftystream/history?index=NIFTY\|SENSEX` | auth | The trading page chart's backfill: `{ index, points: [{ t, ltp }] }`, one point per second for the last 10 min (server memory, `src/routes/indexHistory.ts`; empty after a restart). |
| `GET /positionstream` | auth | The user's open positions and P&L, re-pushed on every change. An open row's `buyOrderIds` lists the buy orders booked into it since the last restart (the page drops their "Pending" card). |
| `GET /notificationstream`, `GET /users/:email/notifications`, `PATCH /users/:email/notifications/:id/read` | auth, self/admin | Notifications: live stream, history, mark read. |
| `GET /demo/niftystream`, `/demo/optionstream`, `/demo/subscribe`, `/demo/resolve`, `/demo/symbols` | none (rate limited per IP) | The logged-out demo page: ANT-token market data for a small allow-listed set of contracts. |
| `GET /demo/health` | none | `{ ok: true }`. Liveness probe for the static site (Cloudflare Pages): an answer means the trading server is up, so the home page offers Google sign-in and the demo uses live prices during market hours. The demo does not need the server otherwise: outside market hours, or when this probe fails, it replays `frontend/public/demo-ticks.txt` in the browser (regenerate with `node dist/tools/makeDemoTicks.js <Mon-DD> [every=10]` after `npx tsc`). |

A comment line is written to every stream every 20 s so a proxy never sees it as idle.

## Strategies, reconcile and configuration (admin)

| Route | Purpose |
|---|---|
| `GET /strategies` (also `POST`) | `[{ type, userId, enabled }]` for every strategy instance. Read-only; enable or disable a strategy by editing `config.yml`. |
| `POST /strategies/recommendation` | The HTTP form of `/recommend` (2026-12-11): sets `RecommendationStrategy` block `Recommendation-1` in `config.yml` and enables it; the strategy places the order. Query parameters as `POST /order/buy`: `index` (NIFTY default, or SENSEX), `right` (`call`/`put`), `strikePrice`, `price` (entry), `target`, `completeStop`. 400 invalid, 404 no block, 409 trade in progress or already placed today. 200 returns the saved block and `orderPrice` (`price` - `entryOffset`). |
| `POST /strategies/:type/reset` | Reset a strategy type (clears day latches and in-memory state). `?userId=<instance>` resets only that instance (default: every instance of the type); BulkPcr keeps the day's realized P&L unless `?clearPnl=true`. Returns `{ type, reset, userIds }`. |
| `POST /reconcile` | Runs the broker → Mongo sync (see `POST /sync`), then every strategy re-reads Mongo into its own state (no strategy places an order while reconciling). A restart no longer needs it: the trading process restores open positions from Mongo alone at start-up. Refused before 09:10 IST. 200 `{ brokers, strategies }`; 409 when a broker's sync failed (strategies NOT reconciled); 500 on failure. |
| `POST /sync` | Broker → Mongo sync, on demand (`npm run sync`; the platform also runs it by itself after `settings.eodReconcileTime`, default 15:45). Reads each broker's trade book / order book / open positions and updates Mongo: books a Sell the broker did and Mongo lacks at its exact price, closes a contract that is flat at the broker at an implied (`ESTIMATED`) price, and only reports what it cannot attribute. Places no order; strategies are not touched. 200 `{ <broker>: { ok, skipped?, error?, bookedFills, bookedFlat, repairedClosed, mismatches[] } }`. First step, Mongo only: writes a `closedTrades` row for every Sell fill of the last 7 days that has none (`repairedClosed`). |
| `GET /config`, `POST /config` | The configuration in flattened form; a save is validated (`configValidation`) and rejected rather than written when the reload would reject it. `settings.hotRestartDuringMarketHours` (default `false`) decides whether a compiled-code change is applied during market hours (09:00-15:35 weekdays); the orchestrator reads it at the moment of each change. `settings.mirrorPercentage` (0-100, `N` or `N%`) is the share of every frontend user's lots (`POST /order/buy`) that the admin account mirrors with its own real order, rounded down to whole lots; 0 = off. |

## Frontend

`GET *` serves the React shell (`public/index.html`) to browser navigations; an unknown API-style path (no `Accept: text/html`, or with a file extension) is a JSON 404.

## Data models

See `src/model/model.ts` (`Trade`, `OptionQuote`, `NiftyQuote`, `SensexQuote`) and `src/user.ts` (the user document). Per-user risk state lives in the trading process (`src/processes/order/bookkeeping.ts`).

---

## Research portal (invite-only; the code and API say "contractor" for the legal role; spec `docs/specs/SPEC-forecast-contractor-portal-v2.1.md`)

Contractors have **no login**: a single-use invite link (`/join/<token>` in the UI, `/invite/<token>` in the API) creates the contractor and sets a long-lived signed `session` cookie (`email|issuedAt|days`, 365 days Individual / 90 Business, re-issued at most daily). A logout or cleared cookie means a new invite. `POST /auth/login` (Google) now accepts **admin emails only**. A session whose user has `role: 'contractor'` is fenced by `src/contractors/guard.ts` (default deny): it may call only the routes marked **C** below plus `/auth/me`, `/auth/logout`, `/niftystream`, `/notificationstream` and its own `/users/:email/notifications*`; everything else is 403. `GET /auth/me` answers a contractor with a contractor-safe view (no capital, limits or broker fields).

### Public (the invite link is the credential; rate-limited)
| Method | Path | Notes |
|---|---|---|
| GET | `/invite/:token` | `{state: ok|used|revoked|expired|unknown, type, emailLock, reinvite, schedule, agreement{version,sha256,filename}}`; `schedule` (Advanced only, else null) = `{title, rows: [{section} headings or {item, value}]}`: Schedules 1 (fee) and 2 (recommendation and risk rules) as one table |
| GET | `/invite/:token/agreement` | The agreement PDF for the invite's type, with `X-Agreement-Sha256` |
| POST | `/invite/:token/accept` | New: `{email, name, acceptTerms, dpdpConsent, representation6A5 (Business), kyc{...}}`. Re-invite: `{acceptTerms, dpdpConsent, representation6A5}` only when the agreement version changed. Sets the cookie. 410 once used. |

### Contractor (C)
| Method | Path | Notes |
|---|---|---|
| GET | `/contractor/me` | Contractor-safe profile (masked PAN/GSTIN/bank), status, agreement versions, `blockedReason` |
| GET | `/contractor/agreement`, `/agreements/current` | Own agreement PDF (current version) |
| POST | `/contractor/accept-agreement` | `{acceptTerms, dpdpConsent, representation6A5}` for a new version |
| POST | `/contractor/sebi` | Business: `{number (INH+9 digits), validUntil}`; unverified until the owner verifies |
| POST | `/contractor/kyc-change` | `{pan?, gstin?, bankAccount?, bankIfsc?, bankHolder?}`: pending until the owner approves |
| GET | `/contractor/trades`, `/contractor/positionstream` | Read-only entry price and live P&L of trades booked under the caller's own user id only |
| POST/GET | `/recommendations` | Advanced only. POST `{index, strike, right, entry, target, stop}` -> PENDING; GET own list |
| POST | `/recommendations/:id/add-more` | Research Analyst (GSTIN) only, once per approved recommendation: buys the rest of `forecast.orders.maxInvestment` (total cost of the open trade subtracted) in the same option at the live price, with the recommendation's target and stop. Needs the trade open, the price between stop and target, inside the recommendation hours. First order of a recommendation: `forecast.orders.recommendationSharePercent` (default 50) of maxInvestment. `GET /contractor/trades` open rows carry `recommendationId`, `addMore`, `addedMore` |

### Owner (admin only)
`GET /owner/summary`; `POST /owner/invites {type, email?, send?}` (returns the link once), `GET /owner/invites`, `POST /owner/invites/:id/revoke`; `GET /owner/contractors`, `GET /owner/contractors/:id`, `GET /owner/contractors/:id/kyc` (decrypted, logged), `POST /owner/contractors/:id/{activate,pause,terminate,reinvite,revoke-sessions,sebi-verify}`; `POST /owner/contractors/:id/fee-model {from, model: PROFIT_SHARE|FIXED_PERIOD, sharePercent | fixedAmount, durationMonths (1-12, default 1), referenceInvestment (default forecast.orders.maxInvestment)}` (effective-dated; `FIXED_PERIOD` is the Advanced fixed fee per Fee Period, clause 6A.6); `GET /owner/kyc-changes`, `POST /owner/kyc-changes/:id/decision`; `GET /owner/agreements`, `POST /owner/agreements` (multipart `version`, `effectiveDate`, `individual`, `business` PDFs); `GET /owner/recommendations`, `GET /owner/approvals/pending`, `POST /owner/recommendations/:id/decision {decision: approve|reject, note?}`.
Approving a recommendation (or a Beginner forecast passing both filters, when `forecast.orders.enabled`) places a **normal user order under the contractor's own user id (their email)**: the same `manualBuy` Search & Buy uses (`src/contractors/order.ts`): a recommendation RESTS as a limit buy at exactly the recommended entry price (no offset; Kite only), its target and stop are attached when it fills (`src/processes/order/entryExits.ts`, durable in Mongo `entryExits`); a forecast buys at once at a marketable limit. There is no strategy block per contractor (the `Recommendation-S..`/`Forecast-S..` slot pool was removed 2026-11-16). Quantity = whole lots that `forecast.orders.maxInvestment` buys (at least one); one open trade per contractor at a time; the admin mirrors every contractor trade (`settings.mirrorPercentage`), resting the same limit with the same exits. The owner sees these trades under the contractor's email in Admin > Trades.

Mongo collections: `contractors`, `invites`, `agreementAcceptances` (append-only), `agreementVersions`, `recommendations`, `kycChanges`, `decisions` (append-only), `contractorDailyEmails`. Env: `KYC_ENCRYPTION_KEY` (AES-256-GCM key for PAN/GSTIN/bank; losing it makes stored KYC unreadable), optional `PUBLIC_BASE_URL` (invite link base, default https://www.nivedhatech.com).
New API prefixes (`/invite /contractor /forecast /recommendations /agreements /owner`) are in `frontend/vite.config.ts` and `cloudflare/_worker.js`: redeploy the Worker. UI pages: `/join/:token`, `/my/*`, `/console`, `/owner-login`.
Emails (from this machine; test-recipient redirect honoured): the contractor welcome (sent after the first acceptance, agreement PDF attached) and `npm run contractor-email -- [--date] [--dry-run] [--force]`.
