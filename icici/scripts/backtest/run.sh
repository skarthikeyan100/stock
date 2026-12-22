#!/usr/bin/env bash
# The backtest: replays every ENABLED strategy block of a config over each day's recorded ticks (src/tools/backtest/run.ts).
# One block with its own userId is one variant; the report ranks variants by number of profitable days.
#
#   BACKTEST_CONFIG=<edited copy of config.yml> scripts/backtest/run.sh [--allDays <dir>] [--day Dec-15,Dec-14] [--set key=value ...]
#       [--maxInvestment N] [--json out.jsonl] [--verbose]
# Without BACKTEST_CONFIG the repo's config.yml is used as it is. --allDays defaults to $BACKUPS, else ../data/backups next to the repo.
# Writes backtest-<today IST>.html in the repo root on every run (overwritten).
#
# It compiles into the scratch workspace ($BACKTEST_WS, default ~/.cache/icici-backtest-ws; never the repo's dist/, not under /tmp) and runs
# there with mock mode off, in a sandbox: no network (brokers and Mongo unreachable), a private /tmp (the live processes' sockets
# unreachable) and the repo read-only.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [ "${1:-}" = "--inside" ]; then # in the new namespaces, as their root
    WS="$2"; shift 2
    mount -t tmpfs tmpfs /tmp
    mount --bind "$REPO" "$REPO"
    mount -o remount,bind,ro "$REPO"
    cd "$WS"
    # A clean environment: no socket path, broker setting or MOCK_BROKER of the calling shell reaches the strategies.
    exec env -i PATH="$PATH" HOME="$HOME" BACKTEST_SCRATCH="$WS" CONFIG_PATH="$WS/config.yml" nice node "$WS/dist/tools/backtest/run.js" "$@"
fi

WS="$(realpath -m "${BACKTEST_WS:-$HOME/.cache/icici-backtest-ws}")"
case "$WS/" in /tmp/*|"$REPO"/*) echo "BACKTEST_WS must be outside /tmp and the repo: $WS" >&2; exit 2;; esac
CONFIG="$(realpath "${BACKTEST_CONFIG:-$REPO/config.yml}")"

# --allDays and --json paths are the caller's: make them absolute, and write --json in the workspace (the sandbox cannot write the repo).
args=() all_days="${BACKUPS:-$REPO/../data/backups}" json=""
while [ $# -gt 0 ]; do
    case "$1" in
        --allDays) all_days="$2"; shift 2;;
        --json) json="$(realpath -m "$2")"; shift 2;;
        *) args+=("$1"); shift;;
    esac
done
all_days="$(realpath "$all_days")"
case "$all_days/" in /tmp/*) echo "--allDays must be outside /tmp (the run has a private /tmp): $all_days" >&2; exit 2;; esac
args+=(--allDays "$all_days")
[ -z "$json" ] || args+=(--json "$WS/.backtest-rows.jsonl")

mkdir -p "$WS"
# One run at a time per workspace.
exec 9>"$WS.lock"
flock -n 9 || { echo "another backtest is running in $WS (use BACKTEST_WS for a second one)" >&2; exit 1; }
rm -rf "$WS/dist" "$WS"/.backtest-*
cd "$REPO"
npx tsc -p . --outDir "$WS/dist"
cp "$CONFIG" "$WS/config.yml"
cp package.json "$WS/"
[ -e "$WS/node_modules" ] || ln -s "$REPO/node_modules" "$WS/node_modules"

status=0
unshare -rnm "$REPO/scripts/backtest/run.sh" --inside "$WS" "${args[@]}" || status=$?
if [ -n "$json" ] && [ -f "$WS/.backtest-rows.jsonl" ]; then cp "$WS/.backtest-rows.jsonl" "$json"; fi
if [ -s "$WS/.backtest-trades.json" ]; then
    python3 -I "$REPO/scripts/backtest/report.py" "$WS/.backtest-trades.json" "$REPO/backtest-$(TZ=Asia/Kolkata date +%F).html" >&2
fi
exit $status
