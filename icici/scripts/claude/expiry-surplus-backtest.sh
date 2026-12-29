#!/usr/bin/env bash
# Backtest of plain buy / sell (target 15, stop 10, surplus only) over the backup days, in a scratch dir with a copy of dist/ (repo untouched), no network.
#   scripts/claude/expiry-surplus-backtest.sh [day ...]     backups dir: $BACKUPS (default ~/work/data/backups)
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WS="${ES_WS:-$HOME/.cache/icici-expiry-surplus-ws}"
mkdir -p "$WS"
rm -rf "$WS/dist"
cp -r "$REPO/dist" "$WS/dist"
cp "$REPO/config.yml" "$REPO/package.json" "$WS/"
[ -e "$WS/node_modules" ] || ln -s "$REPO/node_modules" "$WS/node_modules"
cp "$REPO"/scripts/claude/{expiry-surplus-backtest.js,streaming-backtest.js} "$WS/"
cd "$WS"
# No network: a separate namespace where the machine allows it, else every socket connect in the process throws.
echo "require('net').Socket.prototype.connect = () => { throw new Error('no network in a backtest'); };" > no-network.js
if unshare -rn true 2>/dev/null; then OFFLINE=(unshare -rn); else OFFLINE=(); export NODE_OPTIONS="--require $WS/no-network.js"; fi
MOCK_BROKER=true CONFIG_PATH="$WS/config.yml" "${OFFLINE[@]}" nice node expiry-surplus-backtest.js "${BACKUPS:-$HOME/work/data/backups}" "$@"
