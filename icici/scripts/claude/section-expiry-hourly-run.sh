#!/bin/sh
# Expiry backtest per 1-hour window (W12 12-13, W13 13-14, W14 14-15) and day: NIFTY target 5 / stop 10, SENSEX target 25 / stop 50 (5x),
# SENSEX has no stored PCR in the backups, and PCR is dropped for it (--no-pcr: the order-book surplus alone decides); both with the same investment (default 50000). Needs `python3 scripts/claude/section-split.py <src> <out> --hourly` first.
# Usage (from icici/): sh scripts/claude/section-expiry-hourly-run.sh [invest]
ROOT=$(pwd); C=$HOME/.cache/icici-sections; INV=${1:-50000}
run() { # index target stop [extra args]
    w=$C/work/expiry-hourly-$1; rm -rf "$w"; mkdir -p "$w"; cp -r "$ROOT/dist" "$w/dist"; cp config.yml "$w/"; ln -s "$ROOT/node_modules" "$w/node_modules"
    for s in W12 W13 W14; do for d in Nov-20 Nov-25 Dec-03 Dec-07 Dec-08 Dec-09; do
        r=$(cd "$w" && MOCK_BROKER=true CONFIG_PATH="$w/config.yml" NODE_PATH="$ROOT/node_modules" timeout 900 nice -n 19 node "$ROOT/scripts/claude/section-expiry-backtest.js" "$C/$s/$d/csv" $2 --stop=$3 --index=$1 --invest=$INV $4 | grep '^RESULT')
        echo "$1 $2/$3 $s $d ${r:-FAILED}"
    done; done
}
run NIFTY 5 10 > "$C/expiry-hourly-NIFTY.txt" &
run SENSEX 25 50 --no-pcr > "$C/expiry-hourly-SENSEX.txt" &
wait
