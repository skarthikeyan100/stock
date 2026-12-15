#!/usr/bin/env bash
# Backtest: replays every ENABLED strategy of config.yml in one pass over each day's recorded ticks (src/tools/backtest/run.ts).
#
#   scripts/backtest/run.sh [--allDays <dir>] [--day Dec-15,Dec-14] [--set key=value ...] [--maxInvestment N] [--json out.jsonl] [--verbose]
# Writes backtest-<today IST>.html in the repo root on every run (overwritten, not configurable).
#
# Pick the strategies by editing enabled: true/false in config.yml (the scratch copy gets that file as it is now). Nothing is cached.
# Every run first compiles the repo (npx tsc), then rsyncs dist/, config.yml and package.json into a scratch workspace (only changed files
# are copied) and runs there, so the strategies' state files never touch the repo. Scratch dir: $BACKTEST_WS (default ~/.cache/icici-backtest-ws).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WS="${BACKTEST_WS:-$HOME/.cache/icici-backtest-ws}"

cd "$REPO"
npx tsc -p .
mkdir -p "$WS"
# Only these three are copied; with --delete the excluded rest of the scratch dir (state files, the node_modules link) is left alone.
rsync -ac --delete --itemize-changes \
    --include='/dist/***' --include='/config.yml' --include='/package.json' --exclude='*' \
    "$REPO/" "$WS/" | { grep -c '^[<>c]' | sed 's/^/rsync: files copied: /' >&2 || true; }
# BACKTEST_CONFIG=<file> replaces the scratch config.yml (e.g. a copy with other strategies enabled) without touching the repo's.
[ -z "${BACKTEST_CONFIG:-}" ] || cp "$BACKTEST_CONFIG" "$WS/config.yml"
[ -e "$WS/node_modules" ] || ln -s "$REPO/node_modules" "$WS/node_modules"

cd "$WS"
# Every run writes $REPO/backtest-<today, IST>.html (one row per trade), overwriting the earlier file of the same date. No parameter for it.
rm -f "$WS/.backtest-trades.json"
status=0
BACKTEST_SCRATCH="$WS" MOCK_BROKER=true CONFIG_PATH="$WS/config.yml" node "$WS/dist/tools/backtest/run.js" "$@" || status=$?
if [ -s "$WS/.backtest-trades.json" ]; then
    python3 "$REPO/scripts/backtest/report.py" "$WS/.backtest-trades.json" "$REPO/backtest-$(TZ=Asia/Kolkata date +%F).html" >&2
fi
exit $status
