'use strict';
/**
 * Sweep of ExpiryRocStrategy (rate-of-change clone of ExpiryStrategy) on one SENSEX expiry day: rocSeconds x rocThreshold x target/stop.
 * Investment 200000, no profit or loss latch. Run from the repo root after `npx tsc -p .`:
 *   node scripts/backtest-sweep/examples/expiry-roc-sensex-expiry.js [Dec-03]
 * Environment: SWEEP_WORK (default ~/.cache/icici-sweep-roc), SWEEP_RESULTS, SWEEP_WORKERS (default 4).
 */
const path = require('path');
const os = require('os');
const { BacktestSweep } = require('../BacktestSweep');

const REPO = path.resolve(__dirname, '..', '..', '..');
const DAY = process.argv[2] || 'Dec-03';
const WORK = process.env.SWEEP_WORK || path.join(os.homedir(), '.cache', 'icici-sweep-roc');
const RESULTS = process.env.SWEEP_RESULTS || path.join(WORK, `roc-${DAY}.jsonl`);

const jobs = [];
for (const secs of [30, 60, 120, 300]) for (const thr of [20, 40, 60, 100]) for (const [target, stop] of [[25, 50], [25, 25], [50, 50], [40, 20]]) {
    jobs.push({
        name: `ER_${DAY}_d${secs}_t${thr}_tp${target}_sl${stop}`, tool: 'ER',
        cli: ['--day', DAY, '--index', 'SENSEX', '--rocSeconds', secs, '--rocThreshold', thr, '--target', target, '--completeStop', stop, '--maxInvestment', 200000],
    });
}
const sweep = new BacktestSweep({ repoDir: REPO, backupDir: path.resolve(REPO, '..', 'data', 'backups'), workDir: WORK, workers: Number(process.env.SWEEP_WORKERS) || 4, dayLabels: [DAY] });
sweep.run(jobs, { resultsFile: RESULTS }).then(() => console.log(`results: ${RESULTS}`));
