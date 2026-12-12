# Weekly momentum (`WeeklyMomentumStrategy`)

Backtest: `~/tools/momentum_weekly.py --lookback 2 --weighting reverse` (Nifty 100, top 5, 2-week window, strongest pick gets the smallest share). No fees or slippage modelled.

- **Config block** (`config.yml`): `enabled`, `brokers`, `investment` (rupees **per broker**), plus the week's picks `picksWeek` and `stocks: SYMBOL: quantity`, which `scripts/momentum_picks.py` writes. `brokers: []` = no orders. Ships `enabled: false`.
- **Picks:** `scripts/login.sh` runs `scripts/momentum_picks.py` after a successful login (skip with `--no-picks`). It ranks `data/momentum-weekly/nifty100.csv` (prices from Yahoo), sizes quantities from `investment` and the last close, and rewrites only `picksWeek` and `stocks` in the block. On Saturday/Sunday `picksWeek` is the coming Monday. `--dry-run` prints without writing.
- **Monday:** on the first NIFTY tick after 09:15 the strategy buys `stocks` on every broker as market delivery orders, only if `picksWeek` is that Monday's date (stale picks never trade). A broker that already bought the week is skipped; a failed order is not retried.
- **Friday:** at 15:00 IST (a clock check every second, not tick-driven; a restart before 15:30 still sells) it sells what Monday bought (kept in `data/momentum-weekly/positions.json`).
- **Order path:** new IPC request `equityOrder` -> `src/momentum/equityDelivery.ts` (Kite `CNC`, `ANT.placeEquityOrder`, `Breeze.placeOrder` cash, `Prism.placeEquityDelivery`). **Not live-verified** for any broker: check the first order on each in its order book.
- A stock whose price is above its share of `investment` gets quantity 0: it stays listed (TopStockOptions reads all the picks for its Monday CE buys) but no shares are bought.
