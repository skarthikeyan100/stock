# Documentation index

Pending work lives in `../ToDo.md` (kept at the repo root because `CLAUDE.md` and code comments cite it). Project rules are in `../CLAUDE.md`.

## Stock levels page
`npm run stock-levels` (also step 7a of the `after-close` skill) builds support/resistance levels from the latest NSE Bhavcopy (`scripts/stock-levels.py`) and publishes `stocks/levels/` to the Pages repo, live at www.nivedhatech.com/stocks/levels. NSE publishes the day's file in the evening; run it again later if it reported the previous day. All stocks: `../data/stocks-site/support-resistance.csv`. Log: `../logs/stock-levels.log`.

## architecture/
- `Architecture.md` - processes, IPC, broker model
- `API.md` - REST and SSE API reference
- `current-state.md` - where the research-portal pieces live today

## guides/
- `strategies.md` - every strategy and its config keys
- `trader.md` - pointer to the trader agent at `.claude/agents/trader.md` (monitoring and fixing); pre-market and after-close are the `pre-market` and `after-close` skills
- `learnings.md` - mistakes and lessons
- `onboarding-user.md` - open items for user onboarding
- `RuleBasedStrategy.md` - rule-based strategy and its backtests
- `RUN_MOCK_MODE.md` - running in mock mode
- `momentum-weekly.md` - WeeklyMomentumStrategy: weekly momentum buys (Monday) / sells (Friday), picks written by `login.sh`

## status/ (open items, cited from code comments)
- `bugs.md` - open bugs
- `gaps.md` - known deferred gaps
- `scope.md` - scoped but not built
- `feature.md` - feature checklist
- `urgent.md` - Breeze P&L discrepancy of 2026-11-09, to reconcile
- `security.md` - deferred auth/authorization hardening (not implemented)

## specs/
- `SPEC-forecast-contractor-portal-v2.1.md` - current research-portal spec (draft)
- `SPEC-forecast-contractor-portal-v2.md`, `SPEC-differences.md` - v2 and its diff, still under the other reviewer's review
- `Business-Agreement-v1.1-amendment-text.md` - source text of the v1.1 agreements
- `SPEC-results-day-gap.md` - saved config and backtest of the results-day gap rule (not built)

## reports/
- `eod-YYYY-MM-DD.md` end-of-day reports (written by the trader role), `backtest-simple-continuous-stop.md`, `backtest-by-section.md` (strategies by time of day)

## review/ (not reorganised yet: a review is in progress)
- `docs/review/`, `../REVIEW_FINDINGS.md`, `../REVIEW_FINDINGS-2.md`, `../open-review-items.md`, `../REFACTOR_PLAN.md`, `superpowers/` (plans and specs)

## archive/ (finished or superseded, kept for history)
- `plans/` - `continuous-strategy-plan.md`, `spec.md`, `refactor.md`, `RoCPlan.md`, `plan.md`, `workflow.md`, `PRISM_BROKER_PLAN.md`, `StockOptionStrategy.md`, `bugs/bug-01..12-*.md`
- `specs/` - the original portal spec
- `analysis/` - `Analysis.md` (2026-08-25 codebase analysis), `analysis_next.md`, `optimize.md`, `sentiment.md`
- `notes/` - old `.txt` notes (`ReadMe.txt`, `Running.txt`, `MachineLearning.txt`, `Stock.txt`, `mongo.txt`, `mobile.txt`, `nifty.txt`, `thoughts.txt`, `Claude.txt`)

## Docs that stay next to their code
- `../frontend/frontEnd.md`, `../tools/docs/formulas.md`, `../tools/pcr-chart/README.md`, `../tools/video_generator/PLAN.md`, `../agreements/v1.1/BUILD-NOTES.md`
