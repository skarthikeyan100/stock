#!/bin/sh
# Runs section-expiry-backtest.js for every section and day, target/stop 10 and 5, on the current dist ("new") and, when present,
# on the dist saved before the PCR + surplus stop rule ("old"). Needs section-split.py's output. Usage (from icici/): sh scripts/claude/section-expiry-run.sh
ROOT=$(pwd); C=$HOME/.cache/icici-sections
for v in new old; do
    src=$ROOT/dist; [ $v = old ] && src=$C/dist-before-expiry
    [ -d "$src" ] || continue
    w=$C/work/expiry-$v; rm -rf "$w"; mkdir -p "$w"; cp -r "$src" "$w/dist"; cp config.yml "$w/"; ln -s "$ROOT/node_modules" "$w/node_modules"
    for pts in 10 5; do for s in S1 S2 S3 FULL; do for d in Nov-20 Nov-25 Dec-03 Dec-07; do
        r=$(cd "$w" && MOCK_BROKER=true CONFIG_PATH="$w/config.yml" NODE_PATH="$ROOT/node_modules" timeout 600 nice -n 19 node "$ROOT/scripts/claude/section-expiry-backtest.js" "$C/$s/$d/csv" $pts | grep '^RESULT')
        echo "$v $pts $s $d ${r:-FAILED}"
    done; done; done
done
