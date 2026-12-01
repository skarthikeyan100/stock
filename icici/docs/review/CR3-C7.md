# CR3 C7 - lock profits, locked (clicked-price) entries / square-offs / pending list

Status: DONE 2026-12-01. Files read in full: `order/lockProfits.ts`, `order/lockProfitsWiring.ts`, `order/lockedEntry.ts`, `order/lockedOrders.ts`,
`order/lockedSquareOff.ts`; their wiring in the `orderProcess.ts` diff and the `/order/*-locked` routes in `routes/trading.ts`.

## Findings

### C7-1 (low, CONFIRMED) The clicked price is not bounded on the server
`src/routes/trading.ts` (`/order/buy-locked`) accepts any positive `limitPrice`; `order/lockedEntry.ts:183-203` sizes the order from it
(`capital / limitPrice`, freeze clamp off) and places one broker order per freeze chunk. State: a stale or crafted request with a price far under the market
(e.g. 0.05). Outcome: a quantity many times the normal one, split into hundreds of resting orders (one a second) that use the account's order rate limit.
Neither the route nor the order process compares the price with the live one. Needs an authenticated user acting on their own account.

### Related, written up elsewhere
- The open known items 165-167 (not live-verified; a timed-out clicked-price buy is not on the pending poller) still hold.
- A restart / replay check of `userOrderState` exposure per user is in `CR3-C13.md`.

## Checked, no defect found
One exit per position (`pendingSquareOffs`), GTT removed and confirmed before the sell, GTT restore only when nothing rests, fill-before-cancel ordering of
`entryExits` rows, reservation release by order id and rebuild after restart, mirror cancel when the user's entry ends, partial-fill cut after the buy wait,
lock-profits repeat calls keeping the locked price, one retry only, rate-limited modify not followed by a cancel, urgent order lane.
