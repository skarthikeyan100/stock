#!/usr/bin/env bash
# Six isolated EmaCrossover variants over the backup days; compiles into a scratch dir (repo dist/ untouched), no network.
#   scripts/claude/ema-variants-backtest.sh [out.html]     backups dir: $BACKUPS (default ~/work/data/backups)
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WS="${EMA_WS:-$HOME/.cache/icici-ema-variants-ws}"
OUT="$(realpath -m "${1:-$REPO/docs/reports/ema-crossover-variants.html}")"
mkdir -p "$WS"
cd "$REPO"; npx tsc -p . --outDir "$WS/dist"
cp config.yml package.json "$WS/"
[ -e "$WS/node_modules" ] || ln -s "$REPO/node_modules" "$WS/node_modules"
cp scripts/claude/ema-variants-backtest.js "$WS/variants.js"
cp scripts/claude/streaming-backtest.js "$WS/"
cd "$WS"
MOCK_BROKER=true CONFIG_PATH="$WS/config.yml" unshare -rn nice node variants.js "${BACKUPS:-$REPO/../data/backups}" "$OUT"
