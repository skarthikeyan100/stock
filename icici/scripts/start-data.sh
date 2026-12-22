#!/bin/bash
# Starts the data project (../data, `npm run server`) in the background unless it is already running, output in <data>/server.out.
# Same thing login.sh does after a successful login; `npm run processes` calls it so the data server is up without a login run.
# Usage: scripts/start-data.sh [data-dir]      Never fails the caller: a missing data project only prints a warning.
set -u
DATA_DIR="${1:-$(dirname "$(readlink -f "$0")")/../../data}"
if [ ! -f "$DATA_DIR/package.json" ]; then
    echo "start-data.sh: no data project at $DATA_DIR (package.json missing) - not started" >&2
    exit 0
fi
DATA_DIR="$(cd "$DATA_DIR" && pwd -P)"
for p in /proc/[0-9]*; do   # already running: any process whose working directory is the data project and that runs the server
    [ "$(readlink "$p/cwd" 2>/dev/null)" = "$DATA_DIR" ] || continue
    if tr '\0' ' ' < "$p/cmdline" 2>/dev/null | grep -q "dist/server\.js\|tsc-watch"; then
        echo "start-data.sh: data server already running (pid ${p#/proc/}) - not started again"
        exit 0
    fi
done
(cd "$DATA_DIR" && setsid nohup npm run server > "$DATA_DIR/server.out" 2>&1 < /dev/null &)
echo "start-data.sh: data project started in $DATA_DIR (npm run server, output $DATA_DIR/server.out)"
