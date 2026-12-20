'use strict';
/**
 * BacktestSweep: runs parameter sweeps over this repo's replay backtests (src/tools/*Backtest.ts) and
 * records one JSON line per configuration.
 *
 * WHAT IT DOES
 *   Each job names a backtest tool and a set of config edits. For every job the class writes a
 *   config YAML (a copy of config.yml with the edits applied), runs the compiled tool once over every
 *   day folder in the backup dir, parses the summary, and appends {name, tool, cfg, cli, days, net, worst}
 *   to a results JSONL file. Jobs run in parallel, one per worker directory.
 *
 * TOOLS (add a new strategy by adding an entry to TOOLS and a parser to PARSERS)
 *   SC  SimpleContinuousBacktest    summary table on stdout; per-day net = realized + unrealized
 *   SH  ScaledHedgedBacktest        "[Day] realized= unrealized=" lines on stderr; HTML report via --out
 *   EX  ExperimentalScaledBacktest  same output as SH
 *   CO  ContinuousStrategyBacktest  run with --verbose; per-day closed ledger + open legs marked at last tick
 *   Config edits are applied per block type (e.g. {SimpleContinuousStrategy: {target: 20, stop: 20}}). A value of
 *   null deletes the key, which is how "off" is written for optional keys (sellDrift, completeStop: a value of
 *   0 fails config validation for sellDrift). Note that the ScaledHedged and ExperimentalScaled backtests copy
 *   their settings from the SimpleContinuousStrategy block, so edit that block for shared keys (target, stop,
 *   sellDrift, completeStop, maxProfit, maxInvestmentByBroker).
 *
 * SETUP (why workers exist)
 *   Each backtest writes a state file next to its compiled dist/ (.<Strategy>.Backtest.json). Two runs
 *   sharing one dist/ would clobber each other, so every parallel slot is a separate directory that holds
 *   its own copy of dist/ and a node_modules symlink. The class refreshes each worker's dist/ from the repo
 *   build before a run (copy only, nothing is deleted), so run `npx tsc -p .` in the repo first.
 *
 * CACHE
 *   The tick loaders in src/tools/backtestCsvUtils.ts parse ~100 MB CSVs per day. The class sets
 *   BACKTEST_TICK_CACHE_DIR (default ~/.cache/icici-backtest) so each CSV is parsed once and then read
 *   from a v8 serialization. Results are identical with or without the cache (checked on the
 *   SimpleContinuous target 20 / stop 20 / maxProfit 10000 config: 11615.5 both ways).
 *
 * LIMITS
 *   Replay fills: buys at the last tick, resting sells at their limit on the first tick at or above it,
 *   no slippage or spread. Large escalating buys are flattered by this. Per-day net is only as good as
 *   the backup days you pass in.
 *
 * USAGE
 *   const { BacktestSweep } = require('./BacktestSweep');
 *   const sweep = new BacktestSweep({ repoDir, backupDir, workDir, workers: 2, dayLabels: ['Nov-20','Nov-25','Dec-03'] });
 *   await sweep.run(jobs, { resultsFile: '/path/results.jsonl' });
 *   // jobs: [{ name, tool: 'SC'|'SH'|'EX'|'CO', cfg: {Type: {key: value}}, cli: ['--maxProfit', 10000] }]
 *   // Example job generator: examples/simple-family-fine-tune.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { load, dump } = require(path.join(__dirname, '..', '..', 'node_modules', 'js-yaml'));

const TOOLS = {
    SC: 'SimpleContinuousBacktest',
    SH: 'ScaledHedgedBacktest',
    EX: 'ExperimentalScaledBacktest',
    CO: 'ContinuousStrategyBacktest',
    ER: 'ExpiryRocBacktest', // ExpiryRocStrategy (rate-of-change clone of ExpiryStrategy); pass --day <Mon-DD> [--index SENSEX] in cli
    DS: 'DoubledOnceSimpleContinuousBacktest', // DoubledOnceSimpleContinuousStrategy (hedge x2, hedges capped by maxInvestment)
};

const PARSERS = {
    // Table row: day, root, W/L, realized, unrealized, total, open, maxInvested, trip
    SC(stdout) {
        const days = {};
        for (const m of stdout.matchAll(/^(\S+)\s.*?\s(\d+)\/(\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(YES|-)\s*$/gm)) {
            days[m[1]] = Number(m[6]);
        }
        return days;
    },
    // "[Nov-20] realized=X unrealized=Y buys=N peakTotal=P" on stderr
    SH(_stdout, stderr) {
        const days = {};
        for (const m of stderr.matchAll(/^\[(\S+)\] realized=(-?[\d.]+) unrealized=(-?[\d.]+)/gm)) {
            days[m[1]] = Number(m[2]) + Number(m[3]);
        }
        return days;
    },
    EX(stdout, stderr) { return PARSERS.SH(stdout, stderr); },
    ER(stdout, stderr) { return PARSERS.SH(stdout, stderr); },
    DS(stdout, stderr) { return PARSERS.SC(stdout, stderr); },
    // Verbose sections; day labels are taken in order from dayLabels
    CO(stdout, _stderr, dayLabels) {
        const days = {};
        const parts = stdout.split(/=== ContinuousStrategy Backtest: [^=]+ ===/).slice(1);
        parts.forEach((p, i) => {
            if (/all days/.test(p) || i >= dayLabels.length) return;
            const closed = /total P&L \(ledger cross-check\):\s+(-?[\d.]+)/.exec(p);
            const openSection = (p.split('--- summary ---')[0].split('--- open at EOD (unrealized) ---')[1]) || '';
            let unrealized = 0;
            for (const m of openSection.matchAll(/unrealized=(-?[\d.]+)/g)) unrealized += Number(m[1]);
            if (closed) days[dayLabels[i]] = Number(closed[1]) + unrealized;
        });
        return days;
    },
};

class BacktestSweep {
    /**
     * @param {object} opts
     * @param {string} opts.repoDir    strategy repo (contains config.yml, dist/, node_modules/)
     * @param {string} opts.backupDir  day folders, each with csv/Quote.csv, OptionQuote.csv, Pcr.csv
     * @param {string} opts.workDir    scratch directory for configs, worker copies and outputs
     * @param {number} [opts.workers=2] parallel slots (one worker directory each)
     * @param {string[]} opts.dayLabels day labels in the order the tools report them (e.g. ['Nov-20','Nov-25'])
     * @param {string} [opts.cacheDir]  tick cache directory
     */
    constructor(opts) {
        this.repoDir = opts.repoDir;
        this.backupDir = opts.backupDir;
        this.workDir = opts.workDir;
        this.workers = opts.workers || 2;
        this.dayLabels = opts.dayLabels;
        this.cacheDir = opts.cacheDir || path.join(os.homedir(), '.cache', 'icici-backtest');
        this.baseConfig = load(fs.readFileSync(path.join(this.repoDir, 'config.yml'), 'utf-8'));
        for (const sub of ['configs', 'out', 'workers']) fs.mkdirSync(path.join(this.workDir, sub), { recursive: true });
    }

    /** Writes the config YAML for a job and returns its path. */
    writeConfig(job) {
        const cfg = JSON.parse(JSON.stringify(this.baseConfig));
        for (const [type, edits] of Object.entries(job.cfg || {})) {
            const blocks = (cfg.strategies || []).filter((b) => b.type === type);
            if (!blocks.length) throw new Error(`job ${job.name}: no ${type} block in config.yml`);
            for (const b of blocks) {
                for (const [k, v] of Object.entries(edits)) {
                    if (v === null) delete b[k]; else b[k] = v;
                }
            }
        }
        const file = path.join(this.workDir, 'configs', `${job.name}.yml`);
        fs.writeFileSync(file, dump(cfg));
        return file;
    }

    /** Copies the repo build into a worker directory and links node_modules (copy only, nothing deleted). */
    prepareWorker(index) {
        const dir = path.join(this.workDir, 'workers', `w${index}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.cpSync(path.join(this.repoDir, 'dist'), path.join(dir, 'dist'), { recursive: true, force: true });
        const link = path.join(dir, 'node_modules');
        if (!fs.existsSync(link)) fs.symlinkSync(path.join(this.repoDir, 'node_modules'), link, 'dir');
        return dir;
    }

    /** Runs one job in a worker directory; resolves to the result record. */
    runJob(job, workerDir) {
        const configFile = this.writeConfig(job);
        const tool = TOOLS[job.tool];
        if (!tool) throw new Error(`unknown tool ${job.tool}`);
        const args = [path.join('dist', 'tools', `${tool}.js`), '--allDays', this.backupDir, ...(job.cli || []).map(String)];
        if (job.tool === 'CO') args.push('--verbose');
        if (job.tool === 'SH' || job.tool === 'EX') args.push('--out', path.join(this.workDir, 'out', `${job.name}.html`));
        const env = { ...process.env, MOCK_BROKER: 'true', CONFIG_PATH: configFile, BACKTEST_TICK_CACHE_DIR: this.cacheDir };
        const started = Date.now();
        return new Promise((resolve) => {
            // Output goes to files, not pipes: the tools call process.exit(0) right after printing their summary, and with
            // a pipe the unflushed tail (the summary table) can be dropped. Files are written synchronously.
            const outFile = path.join(this.workDir, 'out', `${job.name}.stdout`);
            const errFile = path.join(this.workDir, 'out', `${job.name}.stderr`);
            const outFd = fs.openSync(outFile, 'w');
            const errFd = fs.openSync(errFile, 'w');
            const child = spawn('node', args, { cwd: workerDir, env, stdio: ['ignore', outFd, errFd] });
            child.on('close', (status) => {
                fs.closeSync(outFd); fs.closeSync(errFd);
                const stdout = fs.readFileSync(outFile, 'utf-8');
                const stderr = fs.readFileSync(errFile, 'utf-8');
                const days = PARSERS[job.tool](stdout, stderr, this.dayLabels);
                const values = Object.values(days);
                const record = {
                    name: job.name, tool: job.tool, cfg: job.cfg || {}, cli: job.cli || [], status,
                    secs: Math.round((Date.now() - started) / 1000), days,
                    net: values.length ? Math.round(values.reduce((a, b) => a + b, 0)) : null,
                    worst: values.length ? Math.round(Math.min(...values)) : null,
                };
                if (status !== 0 || values.length === 0) record.err = (stderr.slice(-600) + stdout.slice(-300));
                resolve(record);
            });
        });
    }

    /** Runs all jobs, `workers` at a time, appending each record to resultsFile as it finishes. */
    async run(jobs, { resultsFile }) {
        const dirs = [];
        for (let i = 0; i < this.workers; i++) dirs.push(this.prepareWorker(i));
        let next = 0;
        const slot = async (workerDir) => {
            while (next < jobs.length) {
                const job = jobs[next++];
                const record = await this.runJob(job, workerDir);
                fs.appendFileSync(resultsFile, JSON.stringify(record) + '\n');
                console.log(`${record.name} net=${record.net} worst=${record.worst} days=${Object.keys(record.days).length} ${record.secs}s status=${record.status}`);
            }
        };
        await Promise.all(dirs.map((d) => slot(d)));
        console.log(`done: ${jobs.length} jobs`);
    }
}

module.exports = { BacktestSweep, TOOLS };

if (require.main === module) {
    console.error('Import BacktestSweep and pass jobs; see examples/simple-family-fine-tune.js');
}
