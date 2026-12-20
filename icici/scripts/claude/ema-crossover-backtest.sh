#!/usr/bin/env bash
# EmaCrossoverStrategy backtest over the backup days with a day max profit / max loss; runs in a scratch copy of dist/ + config.yml, no network.
#   scripts/claude/ema-crossover-backtest.sh [maxProfit=5000] [maxLoss=5000] [Dec-18,Dec-17] [--verbose]
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WS="${EMA_WS:-$HOME/.cache/icici-ema-ws}"
cd "$REPO"; npx tsc -p .
mkdir -p "$WS"
rsync -a --delete --include='/dist/***' --include='/config.yml' --include='/package.json' --exclude='*' "$REPO/" "$WS/"
[ -e "$WS/node_modules" ] || ln -s "$REPO/node_modules" "$WS/node_modules"
cp "$REPO/scripts/claude/ema-crossover-backtest.js" "$WS/ema.js"
cd "$WS"
MP="${1:-5000}"; ML="${2:-5000}"; DAYS="${3:-}"; shift $(( $# > 3 ? 3 : $# )) || true
MOCK_BROKER=true CONFIG_PATH="$WS/config.yml" unshare -rn node ema.js "${BACKUPS:-$REPO/../data/backups}" "$MP" "$ML" "$DAYS" "$@"
