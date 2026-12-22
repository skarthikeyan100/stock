# One backtest runner

Approved by the user on 2026-12-22.

## Intent
There are many backtest scripts, each with its own fills, exits and report. There must be one: a run works from a scratch copy where only
`config.yml` is edited (strategy and parameters). A new strategy is implemented as a normal strategy and configured the same way.
Nothing is swapped inside any strategy ("no hooks").

## Design
- The one runner is `scripts/backtest/run.sh` + `src/tools/backtest/`; `BACKTEST_CONFIG` supplies the edited config.
- Only the outside world is faked: ticks, clock, market depth (data link), broker (OrderClient), PCR. Strategy code runs as live.
  `src/tools/backtest/hooks.ts` goes.
- Mock mode (`MOCK_BROKER`) is off so trading-time limits apply. The run has no network and a private `/tmp`, so no live broker, Mongo or
  process socket is reachable.
- Candles are built and delivered to `receive()` the way `strategiesProcess` does it.
- CSVs are streamed line by line, one pass per day, all blocks fed in parallel.
- Parameters are compared with one config block (own `userId`) per variant.
- Report: per day, variants ranked by number of profitable days; no P&L added across days.
- No fixed list of supported strategies: a broker call the fake lacks fails the run and names the call.

## Scope of the first build
RuleBasedStrategy works, the strategies supported today keep working, and the RSI scripts are removed. Other old backtest scripts are
deleted only as the runner takes over their strategy.

## Non-goals
No change to live strategy behaviour or to the repo's `config.yml`. No new candle sizes in RuleBasedStrategy.

## Approaches considered
- Extend `scripts/claude/streaming-backtest.js`: streams already, but swaps strategy internals per script. Rejected.
- Extend `scripts/backtest/run.sh` (chosen): already runs from scratch with a config; needs candles, a wider broker fake and no hooks.
- Write a new runner: a third engine. Rejected.
