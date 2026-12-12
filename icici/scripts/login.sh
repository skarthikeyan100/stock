#!/bin/bash
# Logs in to Shoonya, ANT, Kite and Breeze: pre-fills user id and password from broker-credentials.json in Chrome
# and asks for each broker's OTP in this terminal, one at a time. See login.js.
#
# Usage: login.sh [--dry-run] [--no-data] [--no-amo] [--data-dir DIR] [prism|ant|kite|breeze ...]
#   --dry-run       fill user id and password only (login.js); nothing submitted, nothing started
#   --no-data       do not start the data project after the logins
#   --no-amo        do not start the weekly momentum order script after the logins
#   --data-dir DIR  the data project to start (default: ~/later/data)
#   brokers         optional subset of the four (default: all four)
#
# After a login run that succeeds (exit 0, not a dry run) the data project starts in the background: `npm run server` in DIR, its output in
# DIR/server.out. It uses these logins and contract masters and does not trade.
# Also after such a run, scripts/momentum-amo.js starts in the background (its log is logs/momentum-amo.log, crashes in logs/momentum-amo.out): Monday it places the weekly
# momentum BUY AMO orders, Friday it sells them at 3 pm, other days it does nothing. The brokers it trades are the BROKERS array on its
# first line (empty = no orders). It needs the project built (npx tsc).
set -u

DRY=0
NODATA=0
NOAMO=0
DATA_DIR="$HOME/later/data"
ARGS=()
while [ $# -gt 0 ]; do
    case "$1" in
        --dry-run) DRY=1; ARGS+=("$1") ;;
        --no-data) NODATA=1 ;;
        --no-amo) NOAMO=1 ;;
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
if [ "$rc" -eq 0 ] && [ "$DRY" -eq 0 ] && [ "$NOAMO" -eq 0 ]; then
    ROOT="$(dirname "$(readlink -f "$0")")/.."
    mkdir -p "$ROOT/logs"
    (cd "$ROOT" && setsid nohup node scripts/momentum-amo.js > logs/momentum-amo.out 2>&1 < /dev/null &)
    echo "login.sh: momentum order script started (log logs/momentum-amo.log)"
fi
exit "$rc"
