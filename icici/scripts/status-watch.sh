#!/usr/bin/env bash
# Live status for the user's terminal (`npm run status`): runs scripts/strategy-status.sh (the default 3 tables) every 60 seconds.
# Any key refreshes now, `q` quits, Ctrl-C quits. No arguments. Output goes to the terminal only: nothing is read back by Claude or the trader agent.
# If stdin is not a terminal (piped or cron), it prints once and exits.
DIR="$(cd "$(dirname "$0")" && pwd)"
INTERVAL=60
trap 'echo; exit 0' INT

show() {
  if [ -t 1 ]; then clear; fi
  echo "STATUS  $(TZ=Asia/Kolkata date '+%d-%b-%Y %H:%M:%S') IST   refresh every ${INTERVAL}s, any key = now, q = quit"
  echo
  "$DIR/strategy-status.sh"
}

if [ ! -t 0 ]; then
  show
  exit 0
fi

while true; do
  show
  key=""
  read -r -s -n 1 -t "$INTERVAL" key
  rc=$?
  # rc 0 = a key was pressed (refresh now, or quit on q); rc > 128 = timeout (periodic refresh)
  if [ "$rc" -eq 0 ] && { [ "$key" = "q" ] || [ "$key" = "Q" ]; }; then
    echo
    exit 0
  fi
done
