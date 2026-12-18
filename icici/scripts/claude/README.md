# Claude scripts

Scripts written by Claude. Before writing a new one, check this table and run the script whose description fits. Add a row for every script added here.
Run from the repo root.

| File | Description |
|---|---|
| `non-platform-fills.js` | Lists today's non-platform (manual / hand-placed) fills per broker, contract and side, and each broker's sell-minus-buy cash over all fills; read-only, needs the processes running and `dist/` built. `node scripts/claude/non-platform-fills.js` |
| `isolated-test.sh` | Runs compiled tests in a sandbox (no network, private `/tmp`, writes to the repo discarded), so they cannot touch live Mongo, sockets, `config.yml` or state files. `scripts/claude/isolated-test.sh <testName>...` after `npx tsc` |
| `purge-history-secrets.py` | Removes the item 67 broker credentials from git history in a separate mirror clone and verifies it; pushes nothing, changes nothing here, prints no value. `python3 -I scripts/claude/purge-history-secrets.py <new dir outside the repo> ~/work-history-cleanup/git-filter-repo.sh` |
| `scenario-strategy-columns.py` | Adds the strategy columns, movement rows 8-12 and formatting to the Scenario sheet of `docs/strategy-comparison.xlsx` (needs openpyxl). `strategy-comparison-xlsx.py` rebuilds the workbook without this sheet, so do not re-run it over a Scenario sheet |
| `addonstop-variants.sh` (+ `addonstop-variants-index.js`) | Backtests AddOnStop risk-rule variants (leg cap, open-qty cap, re-add cooldown, per-leg completeStop, stop tightening, trailing exit; backtest-only class `src/tools/backtest/AddOnStopVariant.ts`) over one day with 10/10/50 and a temporary config: one HTML report per variant plus `index.html` in `docs/reports/addonstop-variants-2026-12-17/`. `scripts/claude/addonstop-variants.sh [Dec-17] [out dir] [variant ...]` |
