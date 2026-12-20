# Plan: uniform target / stop / completeStop glossary

## Context
`priceDiff` and `slDistance` mean different things in different strategies, and one wrong guess ("target and stop 15" changed `slDistance` and stopped out both Doubled CE hedges at 13:31). Goal: explicit, uniform key names across every strategy, user settings and API. Implement AFTER market close (after 15:30); nothing below has been implemented yet.

## Decisions (user)
- `priceDiff` is split into independent `target` and `stop`; `slDistance` becomes `completeStop`.
- Old keys are rejected at startup (style of the `maxExposure` rename error, `src/prism/configValidation.ts:218`). No fallbacks.
- Scope: all stop and target keys, including per-user manual settings (Mongo migration).
- Absolute-price keys: `targetPrice`, `completeStopPrice`, `entryPrice`.
- `settings:` keeps two pairs by scope: `target`/`completeStop` (global strategy exit) and `manualTarget`/`manualCompleteStop` (manual-order defaults).
- Go live after the close.

## Glossary (points from entry unless noted)
| Key | Meaning |
|---|---|
| `target` | profit exit, resting sell at entry + target (number, `N%`, `none` where already allowed) |
| `stop` | hedge trigger and hedge level unit/size divisor, NOT an exit |
| `completeStop` | full exit at market, loss booked (number, `N%`, `none`) |
| `completeStopPrice` | absolute-price full stop (Recommendation, was `stopLoss`) |
| `entryPrice` | entry trigger level (TargetReach, was `targetPrice`) |
| `manualTarget`, `manualCompleteStop` | manual-order defaults in `settings:` and per-user Mongo settings |

## Rename map
- Simple, Doubled, ScaledHedged, ProposedScaled, ExperimentalScaled: `priceDiff` -> `target` (target distance) and `stop` (hedge trigger, level step, hedge-size divisor, step in `stepStopDistance`); `slDistance` -> `completeStop`. Existing values copy to both `target` and `stop`.
- ContinuousStrategy, SupportResistance (LegManager): `slDistance` -> `stop`, `targetDistance` -> `target`, `squareOffDistance` -> `completeStop`.
- BulkPcr, BulkPcrAutoStart: `slDistance` -> `stop`, `targetPoints` -> `target`.
- All other strategies and `settings:`: `targetPoints`/`targetPrice`(points)/`targetPriceDiff` -> `target`; `stopLoss`/`stopLossPoints`/`stopLossPrice`(points)/`stopLossPriceDiff`/`stopLossPercent` -> `completeStop`; Gap `coverOrderStopLossPoints` -> `coverOrderCompleteStop`.
- Settings manual defaults (`targetPoints`/`stopLossPoints` + legacy `*PriceDiff`) -> `manualTarget`/`manualCompleteStop`; legacy alias machinery in `configVocabulary.ts` removed.
- API/IPC per-order points: `targetPoints` -> `target`, `stopLossPoints` -> `completeStop`.
- Unchanged: `hedgeAtPercentOfStop`, `hedgeTrailDistance`, `hedgeTargetFraction`, `postAverageTargetDistance`, `sellDrift`, `stackRecoveryPoints`, rupee stops, persisted Order/Trade/Position absolute-price fields (`targetPrice`, `stopLossPrice`, no history migration).

## Work packages (three parallel general-purpose agents, disjoint files, `tsc --noEmit` only, no tests, no commits)
- **A1 hedge family:** `src/strategy/{ContinuousHedgeBase,ScaledHedgeBase,legExit,LegManager,SimpleContinuous,DoubledOnceSimpleContinuous,ScaledHedged,ProposedScaled,ExperimentalScaled,Continuous,SupportResistance,BulkPcr,BulkPcrAutoStart}*.ts`; their backtest tools (`--priceDiff` -> `--target`/`--stop`/`--completeStop`); hedge-family tests (`git mv simpleSlDistance.test.ts simpleCompleteStop.test.ts`); `scripts/backtest-sweep`, `doubled-day-replay.js`, `trades-summary.py` log regex. Behaviour must be identical when `target == stop`.
- **A2 server:** `src/prism/*` (validation whitelist, rename rejections, required keys, stop<target rule, vocabulary/AppConfig), `src/user.ts`, `src/routes/*`, `levelGate/levelTable/levelRules`, `src/ipc/*`, `src/processes/**`, broker classes, all other strategies, `src/tools/*`, remaining tests, `scripts/migrate-user-target-stop.js` (idempotent `$rename`, not run until go-live). Report every changed API field to A3.
- **A3 frontend/docs:** `frontend/src` (AdminPage descriptions and `renderConfigField` calls, order-entry/settings components, contexts, per-user settings), `frontend/frontEnd.md`, living docs (`docs/guides/strategies.md` plus a new Glossary section, `docs/status/feature.md`, `docs/architecture/API.md`, `docs/guides/RuleBasedStrategy.md`), `.claude/skills/recommend` and `monitor-strategies`, `ToDo.md`/`open-review-items.md` rows R5-12 and rename item. Dated reports/reviews/archive untouched.
- **Lead (me), not delegated:** `config.yml` and `config.mock.yml` key rename (scripted transform, never deleting a block, values copied; `priceDiff` value into both `target` and `stop`), at go-live only.

## Go-live sequence (after 15:30, strategies disabled, no open legs)
1. Confirm `eodCloseTime` close done; `node scripts/claude/restart-check.js` clean.
2. Run agents (or confirm they finished) and `npx tsc --noEmit -p .` clean across all three areas; targeted tests for changed code only.
3. Rename `config.yml`/`config.mock.yml` keys, re-enable strategies exactly as they were; run `scripts/migrate-user-target-stop.js`.
4. `cd frontend && npm run build` (full, deploys).
5. Restart `trading` and `frontend`; `npm run sync`; `restart-check.js`.
6. Commit by path (shared checkout) and push.

## Verification
- Startup: config validation passes on the new files and rejects each old key in a scratch copy.
- Doubled/Simple: hedge triggers at entry - `stop`, sells at entry + `target`, full exit at entry - `completeStop`; log `STOP LOSS:` line still parsed by `trades-summary.py`.
- Manual order via API and frontend: target and stop attach (GTT) on kite/ANT/breeze/prism with per-user `manualTarget`/`manualCompleteStop`.
- `grep -rnE "priceDiff|slDistance|targetPoints|stopLossPoints|stopLossPercent|squareOffDistance|targetDistance"` over `src`, `frontend/src`, `config*.yml`, living docs returns only the rejection messages and migration script.

## Risks
- Code compiled by `tsc -w` must not restart with old `config.yml` (validation rejects old keys): do not let `trading` restart between code landing and the config rename.
- Open Doubled legs: no restart in market hours.
- A rename that changes the per-user Mongo fields without the migration breaks manual-order defaults: migration runs before the frontend/trading restart.
