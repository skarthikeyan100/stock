'use strict';
/**
 * ExpiryRocStrategy sweep on a NIFTY expiry day (Tuesday): 60 s window only, thresholds / target / stop 5x smaller than the SENSEX sweep
 * (expiry-roc-sensex-expiry.js). Investment 200000, no profit or loss latch. Run from the repo root after `npx tsc -p .`:
 *   node scripts/backtest-sweep/examples/expiry-roc-nifty-expiry.js [Dec-08]
 */
const path = require('path');
const os = require('os');
const { BacktestSweep } = require('../BacktestSweep');

const REPO = path.resolve(__dirname, '..', '..', '..');
const DAY = process.argv[2] || 'Dec-08';
const WORK = process.env.SWEEP_WORK || path.join(os.homedir(), '.cache', 'icici-sweep-roc');
const RESULTS = process.env.SWEEP_RESULTS || path.join(WORK, `roc-nifty-${DAY}.jsonl`);

const jobs = [];
for (const thr of [4, 8, 12, 20]) for (const [target, stop] of [[5, 10], [5, 5], [10, 10], [8, 4]]) {
    jobs.push({
        name: `ER_${DAY}_d60_t${thr}_tp${target}_sl${stop}`, tool: 'ER',
        cli: ['--day', DAY, '--index', 'NIFTY', '--rocSeconds', 60, '--rocThreshold', thr, '--target', target, '--completeStop', stop, '--maxInvestment', 200000],
    });
}
const sweep = new BacktestSweep({ repoDir: REPO, backupDir: path.resolve(REPO, '..', 'data', 'backups'), workDir: WORK, workers: Number(process.env.SWEEP_WORKERS) || 4, dayLabels: [DAY] });
sweep.run(jobs, { resultsFile: RESULTS }).then(() => console.log(`results: ${RESULTS}`));
