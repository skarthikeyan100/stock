#!/usr/bin/env bash
# Runs compiled tests in a throw-away sandbox: no network (live Mongo and brokers unreachable), a private /tmp (live IPC sockets
# unreachable) and an overlay over the repo, so writes to config.yml, state dotfiles or logs are discarded when the test ends.
# Usage (from the repo root, after `npx tsc`): scripts/claude/isolated-test.sh <testName>...      e.g. combinedMaxProfit
# TEST_TIMEOUT=<seconds> (default 60). VERBOSE=1 prints the whole output instead of the failures and the last lines.
set -u
root="$(cd "$(dirname "$0")/../.." && pwd)"

if [ "${1:-}" != "--inside" ]; then
    [ $# -gt 0 ] || { echo "usage: $0 <testName>..." >&2; exit 2; }
    exec unshare -rnm "$0" --inside "$@"
fi
shift
mount -t tmpfs tmpfs /tmp || exit 2
ip link set lo up
failed=()
for name in "$@"; do
    name="${name%.test.js}"; name="${name%.test.ts}"; name="${name##*/}"
    file="dist/test/$name.test.js"
    mkdir -p /tmp/ov/upper /tmp/ov/work
    mount -t overlay overlay -o "lowerdir=$root,upperdir=/tmp/ov/upper,workdir=/tmp/ov/work" "$root" || { echo "overlay mount failed" >&2; exit 2; }
    cd "$root" || exit 2
    [ -f "$file" ] || [ -f "dist/test/$name.js" ] && :
    [ -f "$file" ] || file="dist/test/$name.js"
    out="$(MOCK_BROKER=true timeout -s KILL "${TEST_TIMEOUT:-60}" node -r "$root/scripts/test-autoexit.js" "$file" 2>&1)"
    status=$?
    cd /
    umount "$root"
    rm -rf /tmp/ov
    # A test that said it passed and then did not exit counts as passed (same rule as scripts/run-all-tests.js).
    if [ $status -eq 137 ] && grep -q 'ALL TESTS PASSED' <<<"$out" && ! grep -qE '^\s*FAIL' <<<"$out"; then status=0; fi
    if [ "${VERBOSE:-}" = 1 ]; then echo "$out"; elif [ $status -ne 0 ]; then grep -E '^\s*(FAIL|not ok|✗)|Error:|AssertionError' <<<"$out" | head -30; echo "$out" | tail -8; fi
    if [ $status -eq 0 ]; then echo "[isolated-test] PASS $name"; else echo "[isolated-test] FAIL $name (exit $status)"; failed+=("$name"); fi
done
echo "[isolated-test] $(($# - ${#failed[@]}))/$# passed${failed:+; FAILED: ${failed[*]}}"
[ ${#failed[@]} -eq 0 ]
