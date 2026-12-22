#!/bin/bash
# pm2 entry for the remote server (hostname "stock"): runs the orchestrator the way `npm run processes` does,
# minus `tsc -w` (the server gets a prebuilt dist/ from scripts/deploy.sh). Output goes to logs/orchestrator-<day>.log.
# Stale orchestrators are killed first, as in `npm run processes`. Manage with: pm2 start|restart|stop icici.
set -o pipefail
cd "$(dirname "$(readlink -f "$0")")/.." || exit 1
scripts/kill-stale-orchestrator.sh
exec bash -c "node ./dist/orchestrator.js 2>&1 | scripts/orchestrator-log.sh"
