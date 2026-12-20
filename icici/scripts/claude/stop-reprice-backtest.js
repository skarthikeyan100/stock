// Analysis only: the ExpiryRoc and Expiry backtests with one extra rule in the SIMULATED broker - a stop sell still unfilled after N minutes is
// re-priced to the option's LTP at that moment (again every N minutes), and fills on a later tick at or above it. Production code is not changed:
// dist/ is copied to a temporary directory and only the copy is patched. SENSEX, config as the ExpiryRoc-SENSEX / Expiry-SENSEX blocks.
// Usage (from icici/, after npx tsc): node scripts/claude/stop-reprice-backtest.js [--day=Dec-10] [--minutes=5] [--exits=25/50,10/10]
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const opt = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1] || d;
const DAY = opt('day', 'Dec-10'), MINUTES = Number(opt('minutes', '5'));
const EXITS = opt('exits', '').split(',').filter(Boolean).map((p) => p.split('/'));
const ROOT = process.cwd();
const csv = path.join(__dirname, '../../../data/backups', DAY, 'csv');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-reprice-'));
fs.cpSync(path.join(ROOT, 'dist'), path.join(work, 'dist'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'config.yml'), path.join(work, 'config.yml'));
fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(work, 'node_modules'));
fs.copyFileSync(path.join(ROOT, 'scripts/claude/section-expiry-backtest.js'), path.join(work, 'expiry.js'));

function patch(file, from, to) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(from)) throw new Error(`${file}: '${from}' not found - the backtest changed, update this script`);
    fs.writeFileSync(file, text.replace(from, to));
}
const reprice = (isStop) => `for (const [id, s] of sells) {
            if (!(${isStop}) || s.tsym !== c.tsym || !(o.ltp > 0)) continue;
            if (s.at === undefined) s.at = fakeNow;
            else if (fakeNow - s.at >= ${MINUTES * 60_000} && o.ltp < s.limit) { s.limit = o.ltp; s.at = fakeNow; }
        }
        const quote = `;
const roc = path.join(work, 'dist/tools/ExpiryRocBacktest.js');
patch(roc, 'const quote = ', reprice("id.startsWith('X')"));
patch(roc, 'qty: h.qty, limit: p.price }', 'qty: h.qty, limit: p.price, at: fakeNow }');
const expiry = path.join(work, 'expiry.js');
patch(expiry, 'const quote = ', reprice('s.stop'));
patch(expiry, 'limit: p.price, stop: true }', 'limit: p.price, stop: true, at: fakeNow }');

const env = { ...process.env, MOCK_BROKER: 'true', CONFIG_PATH: path.join(work, 'config.yml'), NODE_PATH: path.join(ROOT, 'node_modules') };
// unshare -rn: no network, the replay cannot reach a broker or Mongo.
const run = (args) => execFileSync('unshare', ['-rn', 'sh', '-c', 'exec node "$@" 2>&1', 'sh', ...args], { cwd: work, env, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
for (const [target, stop] of EXITS.length ? EXITS : [[null, null]]) {
    const out = path.join(work, 'roc.json');
    run([roc, '--day', DAY, '--index', 'SENSEX', '--rocSeconds', '60', '--rocThreshold', '20', '--target', target || '25', '--completeStop', stop || '50', '--maxInvestment', '100000', '--driftPoints', '10', '--trades', out]);
    const rows = JSON.parse(fs.readFileSync(out, 'utf8')).rows;
    const net = Math.round(rows.reduce((s, r) => s + r.pnl, 0)), last = rows[rows.length - 1];
    console.log(`ExpiryRoc ${target || 25}/${stop || 50}: net ${net} positions ${rows.length} won ${rows.filter((r) => r.pnl > 0).length} lost ${rows.filter((r) => r.pnl <= 0).length}; last bought ${last.buyAtText} ${last.sellAtText ? 'sold ' + last.sellAtText : 'OPEN'} pnl ${Math.round(last.pnl)}`);
    const res = run([expiry, csv, target || '5', '--index=SENSEX', `--stop=${stop || '50'}`, '--invest=100000', '--no-pcr']);
    console.log(`Expiry ${target || 5}/${stop || 50}: ${res.split('\n').find((l) => l.startsWith('RESULT'))}`);
}
fs.rmSync(work, { recursive: true, force: true });
