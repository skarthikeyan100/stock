#!/bin/bash
# Logs in to Shoonya, ANT, Kite and Breeze: pre-fills user id and password from broker-credentials.json in Chrome
# and asks for each broker's OTP in this terminal, one at a time. See login.js.
#
# Usage: login.sh [--dry-run] [--no-data] [--data-dir DIR] [prism|ant|kite|breeze ...]
#   --dry-run       fill user id and password only (login.js); nothing submitted, nothing started
#   --no-data       do not start the data project after the logins
#   --data-dir DIR  the data project to start (default: ../data, next to this repo)
#   brokers         optional subset of the four (default: all four; on the remote server (hostname "stock") prism is not offered, default is ant kite breeze)
#
# After a login run that succeeds (exit 0, not a dry run) the data project starts in the background: `npm run server` in DIR, its output in
# DIR/server.out. It uses these logins and contract masters and does not trade.
# (Currently commented out below.)
# Also after such a run on a Monday (IST) only, scripts/momentum_picks.py ranks the Nifty 100 and writes the week's stocks into the WeeklyMomentumStrategy block of
# config.yml (picksWeek + stocks); the strategy buys them on Monday's first tick and sells them Friday 3 pm. See docs/guides/momentum-weekly.md.
set -u

DRY=0
NODATA=0
DATA_DIR="$(dirname "$(readlink -f "$0")")/../../data"   # the data project sits next to this repo (same layout on the server)
ARGS=()
while [ $# -gt 0 ]; do
    case "$1" in
        --dry-run) DRY=1; ARGS+=("$1") ;;
        --no-data) NODATA=1 ;;
        --data-dir) [ $# -ge 2 ] || { echo "login.sh: --data-dir needs a directory" >&2; exit 2; }; DATA_DIR="$2"; shift ;;
        --data-dir=*) DATA_DIR="${1#--data-dir=}" ;;
        *) ARGS+=("$1") ;;
    esac
    shift
done

node "$(dirname "$(readlink -f "$0")")/login.js" ${ARGS[@]+"${ARGS[@]}"}
rc=$?

if [ "$rc" -eq 0 ] && [ "$DRY" -eq 0 ] && [ "$NODATA" -eq 0 ]; then
    if [ -f "$DATA_DIR/package.json" ]; then
        (cd "$DATA_DIR" && setsid nohup npm run server > "$DATA_DIR/server.out" 2>&1 < /dev/null &)
        echo "login.sh: data project started in $DATA_DIR (npm run server, output $DATA_DIR/server.out)"
    else
        echo "login.sh: no data project at $DATA_DIR (package.json missing) - not started" >&2
    fi
fi
# Commented out (2026-12-24): momentum_picks.py and results-gap-prep.py need yfinance, which is not installed. Run them by hand.
# if [ "$rc" -eq 0 ] && [ "$DRY" -eq 0 ] && [ "$(TZ=Asia/Kolkata date +%u)" -eq 1 ]; then
#     python3 "$(dirname "$(readlink -f "$0")")/momentum_picks.py" || echo "login.sh: momentum_picks.py failed - the weekly stocks in config.yml were not updated" >&2
# fi
# Every login: ResultsGapStrategy's input for today (20-day ranges, who had results), in the background (about 2 minutes).
# if [ "$rc" -eq 0 ] && [ "$DRY" -eq 0 ]; then
#     prep="$(dirname "$(readlink -f "$0")")"
#     mkdir -p "$prep/../data/results-gap"
#     setsid nohup python3 "$prep/results-gap-prep.py" > "$prep/../data/results-gap/prep.log" 2>&1 < /dev/null &
#     echo "login.sh: results-gap-prep.py started (output data/results-gap/prep.log)"
# fi
exit "$rc"
