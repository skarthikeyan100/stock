# Results-day gap rule (built as ResultsGapStrategy, paper only: docs/guides/strategies.md)

The strategy uses gap >= 1.5 x the 20-day average daily range (not the flat 2% below), follows the gap on results days, goes against it on other days, and sells at 15:15 with no stop or target.

Saved 2026-12-23, to be revisited for the January 2027 results season.

## Config
```yaml
resultsDayGap:
  universe: Nifty 100
  day: first session after the results announcement
  minGapPercent: 2        # |open - previous close| / previous close
  direction: gap          # gap up = buy, gap down = sell
  entry: open
  stopLossPercent: 2
  targetPercent: 3
  exit: stop, target, else the close
```

## Backtest (Yahoo 1h candles, Jan 2024 - Dec 2026, stock price only, no costs)
| Days | Trades | Win rate | Average per trade | 2024 | 2025 | 2026 |
|---|---|---|---|---|---|---|
| After results, stop 2 / target 3 | 319 | 55.5% | +0.53% | +0.38 | +0.71 | +0.55 |
| All other days, stop 2 / target 3 | 2367 | 40.7% | -0.20% | -0.16 | -0.22 | -0.22 |
| After results, no stop or target | 319 | 55.8% | +0.38% | +0.19 | +0.65 | +0.37 |
| All other days, no stop or target | 2367 | 43.0% | -0.27% | -0.04 | -0.44 | -0.32 |

Caveats: stop/target picked from 25 combinations on the same data; today's Nifty 100 list; assumes fills at the open, stop and target; option premiums not tested.

## Reproduce
`python3 scripts/claude/earnings-trend-backtest.py ALL --sl-target --min-gap 2 [--other-days]`
Data: `~/tools/data/yahoo/` (`scripts/claude/yahoo-stock-download.py`, `--refresh` for new dates).
Results calendar: `~/tools/nifty100_earnings_calendar.py`.
