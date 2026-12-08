// Runs the backtest tools per section x day over the trees made by section-split.py, from private copies of dist/
// (state files stay out of the live checkout) with a copy of config.yml. Writes one JSON line per run.
// Usage: node scripts/claude/section-backtest.js [results.jsonl] [TOOL,TOOL]
const fs = require('fs'), path = require('path'), os = require('os');
const { execFile } = require('child_process');
const repo = path.resolve(__dirname, '../..');
const data = path.join(os.homedir(), '.cache/icici-sections');
const work = path.join(data, 'work');
const results = process.argv[2] || path.join(data, 'results.jsonl');
const num = (re, s) => { const m = re.exec(s); if (!m) throw new Error(`no match ${re}`); return Number(m[1]); };

function ledger(out) { // Continuous / SupportResistance --verbose
    const open = (out.split('--- open at EOD (unrealized) ---')[1] || '').split('--- summary ---')[0];
    let u = 0; for (const m of open.matchAll(/unrealized=(-?[\d.]+)/g)) u += Number(m[1]);
    return { net: num(/ledger cross-check\):\s+(-?[\d.]+)/, out) + u, trades: num(/closed trades:\s+(\d+)/, out) + num(/open at EOD:\s+(\d+)/, out) };
}
function simple(out, _e, day) { // table row of SimpleContinuous / DoubledSimpleContinuous
    const m = new RegExp(`^${day}\\s.*?\\s(\\d+)\\s+(\\d+)\\s+\\d+/\\d+\\s+-?\\d+\\s+-?\\d+\\s+(-?\\d+)\\s+\\d+\\s+(\\d+)\\s+(?:YES|-)\\s*$`, 'm').exec(out);
    if (!m) throw new Error('no table row');
    return { net: Number(m[3]), trades: Number(m[1]), capital: Number(m[4]) };
}
function scaled(_o, err) {
    const m = /realized=(-?[\d.]+) unrealized=(-?[\d.]+) buys=(\d+)/.exec(err);
    if (!m) throw new Error('no day line');
    return { net: Number(m[1]) + Number(m[2]), trades: Number(m[3]) };
}
const files = (c) => ['--niftyFile', `${c.csv}/Quote.csv`, '--optionFile', `${c.csv}/OptionQuote.csv`, '--verbose'];
const TOOLS = {
    SimpleContinuous: { js: 'SimpleContinuousBacktest', args: (c) => ['--allDays', c.one], parse: simple },
    DoubledSimpleContinuous: { js: 'DoubledSimpleContinuousBacktest', args: (c) => ['--allDays', c.one], parse: simple },
    ScaledHedged: { js: 'ScaledHedgedBacktest', args: (c) => ['--allDays', c.one, '--out', `${c.out}.html`], parse: scaled },
    ExperimentalScaled: { js: 'ExperimentalScaledBacktest', args: (c) => ['--allDays', c.one, '--out', `${c.out}.html`], parse: scaled },
    Continuous: { js: 'ContinuousStrategyBacktest', args: files, parse: ledger },
    SupportResistance: { js: 'SupportResistanceStrategyBacktest', args: files, parse: ledger },
    HighLow: { js: 'HighLowBacktest', args: (c) => ['--allDays', c.one, '--day', c.day, '--out', `${c.out}.html`],
        parse: (o) => ({ net: num(/ net (-?[\d.]+),/, o), trades: num(/: (\d+) sells/, o) }) },
    RuleBased: { js: 'RuleBlockBacktest', args: (c) => ['--allDays', c.one, '--out', c.out], parse: (o, _e, _d, c) => {
        const [head, ...rows] = fs.readFileSync(`${c.out}/trades.csv`, 'utf8').trim().split('\n');
        const at = head.split(',').findIndex((h) => /^"?pnl/i.test(h));
        if (at < 0) throw new Error(`no pnl column in ${head}`);
        return { net: rows.reduce((a, r) => a + Number(r.split(',')[at].replace(/"/g, '')), 0), trades: rows.length };
    } },
};
for (const n of ['OptimizedTrade', 'MomentumAtFixedTime']) {
    TOOLS[n] = { script: 'section-limitentry-backtest.js', args: (c) => [n, c.csv], parse: (o) => ({ net: num(/net=(-?[\d.]+)/, o), trades: num(/trades=(\d+)/, o), capital: num(/capital=(\d+)/, o) }) };
}
TOOLS.BulkPcrAutoStart = { script: 'section-bulkpcr-backtest.js', args: (c) => [c.csv], parse: TOOLS.OptimizedTrade.parse };
TOOLS.MomentumAtFixedTimePcr = { script: 'section-limitentry-backtest.js', args: (c) => ['MomentumAtFixedTime', c.csv, '--requirePcr'],
    parse: (o) => ({ ...TOOLS.MomentumAtFixedTime.parse(o), pcrRefused: num(/pcrRefused=(\d+)/, o) }) };
TOOLS.HighLowFiltered = { ...TOOLS.HighLow, filter: true,
    parse: (o, e) => ({ ...TOOLS.HighLow.parse(o), passed: (e.match(/FILTER passed/g) || []).length, refused: (e.match(/FILTER refused/g) || []).length }) };
module.exports = { TOOLS };

async function main() {
    const only = process.argv[3] ? process.argv[3].split(',') : Object.keys(TOOLS);
    fs.mkdirSync(path.join(work, 'out'), { recursive: true });
    fs.copyFileSync(path.join(repo, 'config.yml'), path.join(work, 'config.yml'));
    const jobs = [];
    for (const tool of only) for (const section of ['S1', 'S2', 'S3', 'FULL']) for (const day of fs.readdirSync(path.join(data, section))) jobs.push({ tool, section, day });
    const worker = async (i) => {
        const dir = path.join(work, `w${i}`);
        fs.cpSync(path.join(repo, 'dist'), path.join(dir, 'dist'), { recursive: true });
        // HighLowBacktest's mock has no getOrderPrice (the strategy now prices its buy with it), so every signal was skipped.
        // Patched in this private copy only: editing src/tools restarts the live processes.
        const hl = path.join(dir, 'dist/tools/HighLowBacktest.js');
        const src = fs.readFileSync(hl, 'utf8');
        if (!src.includes("case 'getOrderPrice'")) fs.writeFileSync(hl, (src + `\nif (process.env.HIGHLOW_FILTER_CSV) global.entryFilter = require(${JSON.stringify(path.join(repo, 'scripts/claude/section-highlow-filter.js'))})(process.env.HIGHLOW_FILTER_CSV);\n`).replace("case 'getOptionLtp':", "case 'getOrderPrice': return { price: !global.entryFilter || global.entryFilter(a[1].token.split('_').pop(), Date.now()) ? lastPrice(a[1].token) : NaN };\n                case 'getOptionLtp':"));
        if (!fs.existsSync(path.join(dir, 'node_modules'))) fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dir, 'node_modules'));
        for (let job; (job = jobs.shift());) {
            const t = TOOLS[job.tool], one = path.join(work, 'one', job.section, job.day);
            // The day folder must be a real directory (the tools skip symlinks); only its csv/ is linked.
            fs.mkdirSync(path.join(one, job.day), { recursive: true });
            const link = path.join(one, job.day);
            if (!fs.existsSync(path.join(link, 'csv'))) fs.symlinkSync(path.join(data, job.section, job.day, 'csv'), path.join(link, 'csv'));
            const c = { one, day: job.day, csv: path.join(link, 'csv'), out: path.join(work, 'out', `${job.tool}-${job.section}-${job.day}`) };
            const env = { ...process.env, MOCK_BROKER: 'true', CONFIG_PATH: path.join(work, 'config.yml'), ...(t.filter ? { HIGHLOW_FILTER_CSV: c.csv } : {}) };
            const js = t.script ? path.join(repo, 'scripts/claude', t.script) : path.join('dist/tools', `${t.js}.js`);
            const record = await new Promise((resolve) => {
                // Via files, not pipes: the tools exit right after printing and a pipe can drop the tail.
                const cmd = `node "$@" > "${c.out}.stdout" 2> "${c.out}.stderr"`;
                execFile('sh', ['-c', cmd, 'sh', js, ...t.args(c)], { cwd: dir, env, timeout: 1800000 }, (error) => {
                    try {
                        if (error) throw error;
                        resolve({ ...job, ...t.parse(fs.readFileSync(`${c.out}.stdout`, 'utf8'), fs.readFileSync(`${c.out}.stderr`, 'utf8'), job.day, c) });
                    } catch (e) { resolve({ ...job, error: String(e.message).slice(0, 300) }); }
                });
            });
            fs.appendFileSync(results, JSON.stringify(record) + '\n');
            console.log(JSON.stringify(record));
        }
    };
    await Promise.all([...Array(Number(process.env.WORKERS) || 4).keys()].map(worker));
}
if (require.main === module) main();
