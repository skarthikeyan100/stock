#!/usr/bin/env bash
# Live status for the user's terminal (`npm run status`): runs scripts/strategy-status.sh (the default 3 tables) every 60 seconds.
# Keys (no Enter): `a` shows all traded strategies (enabled or not), `d` goes back to the default (enabled strategies only), any other key
# refreshes now, `q` quits, Ctrl-C quits. The `a`/`d` choice lasts until changed or quit. No arguments. Output goes to the terminal only:
# nothing is read back by Claude or the trader agent.
# If stdin or stdout is not a terminal (piped or cron), it prints the default view once and exits.
DIR="$(cd "$(dirname "$0")" && pwd)"
INTERVAL=60
trap 'echo; exit 0' INT
VIEW=()   # arguments for strategy-status.sh: empty = enabled strategies only, (traded) = all traded strategies

show() {
  if [ -t 1 ]; then clear; fi
  local mode="enabled only - press a for all traded"
  [ "${#VIEW[@]}" -gt 0 ] && mode="all traded - press d for enabled only"
  echo "STATUS  $(TZ=Asia/Kolkata date '+%d-%b-%Y %H:%M:%S') IST   refresh every ${INTERVAL}s, any key = now, q = quit"
  echo "${mode}"
  echo
  "$DIR/strategy-status.sh" "${VIEW[@]}"
}

if [ ! -t 0 ] || [ ! -t 1 ]; then
  "$DIR/strategy-status.sh"
  exit 0
fi
# read -s turns echo off; put the terminal back however the script ends
STTY_SAVED="$(stty -g)"
trap 'stty "$STTY_SAVED"' EXIT

while true; do
  show
  key=""
  read -r -s -n 1 -t "$INTERVAL" key
  rc=$?
  # rc 0 = a key was pressed (switch view, quit, or just refresh); rc > 128 = timeout (periodic refresh)
  [ "$rc" -eq 0 ] || continue
  case "$key" in
    q|Q) echo; exit 0 ;;
    a) VIEW=(traded) ;;
    d) VIEW=() ;;
    $'\e') read -r -s -t 0.05 -n 16 _ ;; # arrow / function key: swallow its sequence (up arrow ends in "A")
  esac
done
