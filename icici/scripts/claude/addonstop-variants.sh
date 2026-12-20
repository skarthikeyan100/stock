#!/usr/bin/env bash
# Backtests AddOnStop risk-rule variants (src/tools/backtest/AddOnStopVariant.ts) over one day: one HTML report per variant plus index.html.
#   scripts/claude/addonstop-variants.sh [day, e.g. Dec-17] [out dir] [variant name ...]     (no names = all variants)
# Uses a temporary copy of config.yml with only AddOnStop enabled (10/10/50, kite, 65); the repo's config.yml is not touched.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
DAY="${1:-Dec-17}"
OUT="${2:-docs/reports/addonstop-variants-2026-12-17}"
shift $(( $# < 2 ? $# : 2 ))
ONLY=("$@")
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
OUT="$(realpath -m "$OUT")"
mkdir -p "$OUT"
WS="${BACKTEST_WS:-$HOME/.cache/icici-backtest-ws}"

node -e '
const fs = require("fs"), { load, dump } = require("js-yaml");
const c = load(fs.readFileSync("config.yml", "utf8"));
for (const s of c.strategies) {
    s.enabled = s.type === "AddOnStopSimpleContinuousStrategy";
    if (s.enabled) Object.assign(s, { brokers: ["kite"], initialQuantity: 65, maxInvestment: 100000, maxProfit: 5000, onePositionPerSide: true, grid: false, entryUsesPcr: false, target: 10, stop: 10, completeStop: 50 });
}
fs.writeFileSync(process.argv[1], dump(c));
' "$TMP/config.yml"

NOLATCH="maxProfit=1000000000"
COMBO="maxLegsPerContract=2 readdCooldownMinutes=10 completeStop=25"
VARIANTS=(
    "baseline:"
    "cap2:maxLegsPerContract=2"
    "qty195:maxOpenQty=195"
    "cooldown5:readdCooldownMinutes=5"
    "cooldown15:readdCooldownMinutes=15"
    "legstop20:completeStop=20"
    "legstop25:completeStop=25"
    "tighten5:stopTighten=5"
    "tighten10:stopTighten=10"
    "trail6:trailPoints=6"
    "trail8:trailPoints=8"
    "all-tighten5-trail6:$COMBO stopTighten=5 trailPoints=6"
    "all-tighten5-trail8:$COMBO stopTighten=5 trailPoints=8"
    "all-tighten10-trail6:$COMBO stopTighten=10 trailPoints=6"
    "all-tighten10-trail8:$COMBO stopTighten=10 trailPoints=8"
    # Same rules with the profit latch switched off (maxProfit must stay positive for the gate, so it is set out of reach).
    "baseline-nolatch:$NOLATCH"
    "cooldown5-nolatch:$NOLATCH readdCooldownMinutes=5"
    "cooldown15-nolatch:$NOLATCH readdCooldownMinutes=15"
    "tighten5-nolatch:$NOLATCH stopTighten=5"
    "trail6-nolatch:$NOLATCH trailPoints=6"
    "trail8-nolatch:$NOLATCH trailPoints=8"
    "cap2-nolatch:$NOLATCH maxLegsPerContract=2"
    "qty195-nolatch:$NOLATCH maxOpenQty=195"
    "legstop20-nolatch:$NOLATCH completeStop=20"
    "legstop25-nolatch:$NOLATCH completeStop=25"
    "tighten10-nolatch:$NOLATCH stopTighten=10"
    "all-tighten5-trail6-nolatch:$NOLATCH $COMBO stopTighten=5 trailPoints=6"
    "all-tighten5-trail8-nolatch:$NOLATCH $COMBO stopTighten=5 trailPoints=8"
    "all-tighten10-trail6-nolatch:$NOLATCH $COMBO stopTighten=10 trailPoints=6"
    "all-tighten10-trail8-nolatch:$NOLATCH $COMBO stopTighten=10 trailPoints=8"
)

for v in "${VARIANTS[@]}"; do
    name="${v%%:*}"; keys="${v#*:}"
    if [ ${#ONLY[@]} -gt 0 ] && [[ " ${ONLY[*]} " != *" $name "* ]]; then continue; fi
    args=()
    for k in $keys; do args+=(--set "$k"); done
    echo "== $name $keys" >&2
    BACKTEST_CONFIG="$TMP/config.yml" scripts/backtest/run.sh --day "$DAY" --verbose --json "$OUT/$name.jsonl" "${args[@]}" > "$OUT/$name.log" 2>&1 \
        || { tail -20 "$OUT/$name.log" >&2; exit 1; }
    mv "$OUT/$name.jsonl" "$WS/$name.summary.json"
    python3 scripts/backtest/report.py "$WS/.backtest-trades.json" "$OUT/$name.html"
    cp "$WS/.backtest-trades.json" "$WS/$name.trades.json"
    echo "$keys" > "$WS/$name.keys"
done

node scripts/claude/addonstop-variants-index.js "$WS" "$OUT" "$DAY" "${VARIANTS[@]%%:*}"
