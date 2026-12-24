#!/usr/bin/env bash
# RangeBreakoutStrategy over the backup days; compiles into a scratch dir (repo dist/ untouched), no network.
#   scripts/claude/range-breakout-backtest.sh [out.html]     backups dir: $BACKUPS (default ~/work/data/backups)
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WS="${RB_WS:-$HOME/.cache/icici-range-breakout-ws}"
OUT="$(realpath -m "${1:-$REPO/docs/reports/range-breakout-backtest.html}")"
mkdir -p "$WS"
cd "$REPO"; npx tsc -p . --outDir "$WS/dist"
cp config.yml package.json "$WS/"
[ -e "$WS/node_modules" ] || ln -s "$REPO/node_modules" "$WS/node_modules"
cp "scripts/claude/${RB_JS:-range-breakout-backtest.js}" "$WS/run.js"
cp scripts/claude/streaming-backtest.js "$WS/"
cd "$WS"
MOCK_BROKER=true CONFIG_PATH="$WS/config.yml" unshare -rn nice node run.js "${BACKUPS:-$REPO/../data/backups}" "$OUT"
