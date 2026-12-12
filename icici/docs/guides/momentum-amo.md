# Weekly momentum orders (`scripts/momentum-amo.js`)

Started in the background by `scripts/login.sh` after a successful login (skip with `--no-amo`; log `logs/momentum-amo.log`, crashes `logs/momentum-amo.out`).

- **Brokers:** the `BROKERS` array on line 1 of the script (`'kite' | 'breeze' | 'ant' | 'prism'`). **Empty = no orders at all.** Applies to buys and sells.
- **Monday, before 09:15 IST:** ranks the Nifty 100 (`data/momentum-amo/nifty100.csv`, prices from Yahoo) by the return of the previous two completed weeks (first Open of the earlier week to last Close of the later week), takes the top 5, and places delivery BUY AMO orders for Rs 1,00,000 per broker, split reverse-weighted (strongest pick gets the smallest share). Same rules as `~/tools/momentum_weekly.py --lookback 2 --weighting reverse`.
- **Friday:** waits until 15:00 IST, then sells what Monday bought (market, delivery). Skipped after 15:25. Other days: nothing.
- **Ledger:** `data/momentum-amo/positions.json` (week, picks, per-broker orders). A second login the same Monday buys nothing twice; Friday sells from it.
- **Order code:** `src/momentum/equityDelivery.ts` -> `Kite` (variety `amo`, `CNC`), `ANT.placeEquityOrder`, `Breeze.placeOrder` (`cash`; no AMO flag, ICICI queues it), `Prism.placeEquityDelivery` (`prd C`, `amo`).
- **Not live-verified:** the equity/AMO field names of all four brokers (the platform only traded options before). Check the first live order on each broker in its order book. `--dry-run` prints the orders without placing them.
- **No fees or slippage** are modelled in the backtest this follows.
