#!/usr/bin/env bash
# Builds the support/resistance page from the latest NSE Bhavcopy and publishes it to www.nivedhatech.com/stocks/levels.
# Run with `npm run stock-levels` (also a step of the after-close skill). Only stocks/levels/ of the Pages repo is committed.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST_REPO="${DIST_REPO:-$HOME/work/nivedhatech-app-trading}"
mkdir -p "$ROOT/logs"
exec > >(tee -a "$ROOT/logs/stock-levels.log") 2>&1
echo "== $(date '+%F %T')"

python3 "$ROOT/scripts/stock-levels.py"

exec 9>"$DIST_REPO.lock"   # shared with deploy-frontend.sh
flock 9
if [ ! -d "$DIST_REPO/.git" ]; then git clone git@github.com:skarthikeyan100/nivedhatech-app-trading.git "$DIST_REPO"; fi
cd "$DIST_REPO"
git pull --ff-only -q
mkdir -p stocks/levels
cp "$ROOT/data/stocks-site/stocks/levels/index.html" stocks/levels/
git add stocks/levels
if git diff --cached --quiet -- stocks/levels; then
  echo "page unchanged"
else
  git commit -q -m "Stock levels $(date +%F)" -- stocks/levels
fi
if [ -n "$(git log --oneline origin/main..HEAD)" ]; then
  git push -q origin HEAD:main
  echo "pushed: Cloudflare Pages deploys from this push"
fi
