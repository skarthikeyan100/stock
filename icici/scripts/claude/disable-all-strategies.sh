#!/usr/bin/env bash
# Set enabled: false on every strategy block in config.yml (no block is deleted; the running platform reloads by itself).
# FrontendStrategy has no `enabled` key (web-order user list, takes no ticks) and is left as is.
# Usage: scripts/claude/disable-all-strategies.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
CONFIG="${CONFIG_PATH:-config.yml}"

blocks() { # "<line> <enabled|disabled|nokey> <type> <id>" per strategy block
    awk '
        function flush() { if (type != "") print line, state, type, id; type = "" }
        /^[^ #-]/ { flush(); s = ($0 ~ /^strategies:/) }
        s && /^  - / { flush(); line = NR; state = "nokey"; id = ""; type = "?" }
        s && /^(  - |    )type:/ { type = $NF }
        s && /^(  - |    )id:/ { id = $NF }
        s && /^(  - |    )enabled:[ ]*true([ ]|$)/ { state = "enabled"; line = NR }
        s && /^(  - |    )enabled:[ ]*false([ ]|$)/ { state = "disabled" }
        END { flush() }
    ' "$CONFIG"
}

count=0
while read -r line state type id; do
    [ "$state" = enabled ] || continue
    sed -i "${line}s/enabled:\([ ]*\)true/enabled:\1false/" "$CONFIG"
    echo "disabled: ${id:-$type}"
    count=$((count + 1))
done < <(blocks)

left="$(blocks | awk '$2 == "enabled" || ($2 == "nokey" && $3 != "FrontendStrategy")')"
echo "$count strategies disabled; $(blocks | awk '$2 == "disabled"' | wc -l) now off"
if [ -n "$left" ]; then
    echo "PROBLEM: still on (or no enabled key):"
    echo "$left"
    exit 1
fi
