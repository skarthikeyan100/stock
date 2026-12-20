'use strict';
/**
 * Example job list: fine-tune target/stop (varied together), sellDrift and completeStop for the three strategies that share them
 * (SimpleContinuous, ScaledHedged, ExperimentalScaled). Fixed: maxProfit = 1,000,000 (effectively unlimited),
 * onePositionPerSide = true. Run from the repo root:
 *
 *   node scripts/backtest-sweep/examples/simple-family-fine-tune.js
 *
 * Environment overrides: SWEEP_WORK (default ~/.cache/icici-sweep), SWEEP_RESULTS (results JSONL), SWEEP_WORKERS (default 2).
 */
const path = require('path');
const { BacktestSweep } = require('../BacktestSweep');

const REPO = path.resolve(__dirname, '..', '..', '..');
const BACKUPS = path.resolve(REPO, '..', 'data', 'backups');
const WORK = process.env.SWEEP_WORK || path.join(require('os').homedir(), '.cache', 'icici-sweep');
const RESULTS = process.env.SWEEP_RESULTS || path.join(WORK, 'results.jsonl');

const UNLIMITED = 1000000;
const SC_CAP = { maxInvestment: 50000, maxInvestmentByBroker: { kite: 50000 } };
const SH_CAP = { maxInvestment: 200000, maxInvestmentByBroker: { kite: 200000 } };

/**
 * Step A: target=stop x sellDrift (null = off), completeStop fixed at 50.
 * Pass { gaps, sellDrifts, completeStop } to change the grid.
 */
function stepA({ gaps = [15, 20, 25, 30], sellDrifts = [null, 50, 100], completeStop = 50 } = {}) {
    const jobs = [];
    for (const pd of gaps) for (const sd of sellDrifts) {
        const tag = `pd${pd}_sd${sd === null ? 'off' : sd}_sl${completeStop}`;
        jobs.push({
            name: `SC_${tag}`, tool: 'SC',
            cfg: { SimpleContinuousStrategy: { target: pd, stop: pd, sellDrift: sd, completeStop, maxProfit: UNLIMITED, onePositionPerSide: true, ...SC_CAP } },
            cli: ['--maxProfit', UNLIMITED, '--target', pd, '--stop', pd, '--maxInvestment', 50000],
        });
        for (const [tool, prefix] of [['SH', 'SH'], ['EX', 'EX']]) {
            jobs.push({
                name: `${prefix}_${tag}`, tool,
                cfg: { SimpleContinuousStrategy: { target: pd, stop: pd, sellDrift: sd, completeStop, maxProfit: UNLIMITED, onePositionPerSide: true, ...SH_CAP } },
                cli: ['--initialQuantity', 65, '--target', pd, '--stop', pd, '--maxProfit', UNLIMITED, '--maxInvestment', 200000],
            });
        }
    }
    return jobs;
}

/**
 * Step B: completeStop at a chosen target=stop / sellDrift pair (the pair comes from step A's results).
 */
function stepB({ gap, sellDrift = null, completeStops = [20, 50, 80, 120] }) {
    const jobs = [];
    for (const sl of completeStops) {
        const tag = `pd${gap}_sd${sellDrift === null ? 'off' : sellDrift}_sl${sl}`;
        jobs.push({
            name: `SC_${tag}`, tool: 'SC',
            cfg: { SimpleContinuousStrategy: { target: gap, stop: gap, sellDrift, completeStop: sl, maxProfit: UNLIMITED, onePositionPerSide: true, ...SC_CAP } },
            cli: ['--maxProfit', UNLIMITED, '--target', gap, '--stop', gap, '--maxInvestment', 50000],
        });
        for (const tool of ['SH', 'EX']) {
            jobs.push({
                name: `${tool}_${tag}`, tool,
                cfg: { SimpleContinuousStrategy: { target: gap, stop: gap, sellDrift, completeStop: sl, maxProfit: UNLIMITED, onePositionPerSide: true, ...SH_CAP } },
                cli: ['--initialQuantity', 65, '--target', gap, '--stop', gap, '--maxProfit', UNLIMITED, '--maxInvestment', 200000],
            });
        }
    }
    return jobs;
}

module.exports = { stepA, stepB };

if (require.main === module) {
    const sweep = new BacktestSweep({
        repoDir: REPO,
        backupDir: BACKUPS,
        workDir: WORK,
        workers: Number(process.env.SWEEP_WORKERS || 2),
        dayLabels: ['Nov-20', 'Nov-25', 'Dec-03'],
    });
    sweep.run(stepA(), { resultsFile: RESULTS }).catch((e) => { console.error(e); process.exit(1); });
}
