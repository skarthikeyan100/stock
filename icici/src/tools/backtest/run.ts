/**
 * The backtest: replays every ENABLED strategy of config.yml over each day's recorded ticks. Strategy code runs as live, delivered through
 * strategiesProcess's own dispatcher; only the outside world is faked - clock, data link and candles (world.ts), broker, contracts and PCR
 * (mockBroker.ts), ticks (ticks.ts). Mock mode is off, so every trading-time limit applies. One config block with its own userId is one
 * variant; variants run side by side in one pass and never see each other's fills.
 *
 * Each day runs in its own child process, so no in-memory state carries over. Not modelled: what the order process gates on its side
 * (user limits, the settings.maxProfit / combined monitors), slippage, charges. Nothing closes at the end of the data: open legs are
 * marked at their last price (a strategy's own EOD close runs when settings.eodCloseTime falls inside the recorded ticks).
 *
 * It only runs inside the sandbox scripts/backtest/run.sh builds (no network, private /tmp, scratch copy of the repo).
 *
 * Usage (through run.sh):  --allDays <dir> [--day Dec-15,Dec-14] [--set key=value ...] [--maxInvestment N] [--json out.jsonl] [--verbose]
 */
import '../../util/tz';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { load, dump } from 'js-yaml';
import { getArg, getFlag, loadPcr, contractKey, fmtTime, round2, discoverDayFolders, ContractInfo, DEFAULT_ALL_DAYS_DIR } from '../backtestCsvUtils';
import { dayTicks, Tick } from './ticks';
import type { TradeRow } from './mockBroker';

const VERBOSE = getFlag('verbose');
const SCRATCH = path.resolve(__dirname, '../../..');
// Every trade row and open leg per variant and day: run.sh renders it to backtest-<date>.html.
const TRADES_OUT = path.join(SCRATCH, '.backtest-trades.json');

interface Row {
    day: string; userId: string; type: string; root: string; bought: number; closed: number; wins: number; losses: number;
    realized: number; unrealized: number; open: number; maxInvested: number; tripped: boolean; errors: number; firstError: string;
}
interface Detail { day: string; userId: string; type: string; rows: TradeRow[]; open: { tsym: string; qty: number; entry: number; mark: number | null }[]; realized: number; unrealized: number; maxInvested: number; config: any }
interface DayResult { from: number; to: number; rows: Row[]; details: Detail[]; unmodelled: string[]; alerts: string[] }

// Fail closed: a strategy must have no way to a real broker, Mongo or a live process, and no live state file next to it.
function assertSandbox(): void {
    const refuse = (why: string) => { console.error(`Refusing to run (${why}): start the backtest with scripts/backtest/run.sh.`); process.exit(2); };
    if (!process.env.BACKTEST_SCRATCH || path.resolve(process.env.BACKTEST_SCRATCH) !== SCRATCH) refuse('not the scratch workspace');
    if (process.env.MOCK_BROKER === 'true') refuse('MOCK_BROKER is set, trading-time limits would be off');
    if (Object.values(os.networkInterfaces()).some((list) => (list ?? []).some((i) => !i.internal))) refuse('the network is reachable');
    if (fs.readdirSync('/tmp').some((f) => f.endsWith('.sock'))) refuse('/tmp is not private');
}

// The strategies write their state files (dotfiles) next to dist/: each day starts without any.
function clearState(): void {
    for (const dir of [SCRATCH, path.join(SCRATCH, 'dist')]) {
        for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
            if (f.isFile() && f.name.startsWith('.') && path.join(dir, f.name) !== TRADES_OUT) fs.unlinkSync(path.join(dir, f.name));
        }
    }
}

async function runDay(day: string, niftyFile: string, optionFile: string, pcrFile: string): Promise<DayResult | null> {
    const stream = dayTicks(niftyFile, optionFile);
    let next = stream.next().value as Tick | undefined;
    if (!next) return null;

    // The fake clock comes first: modules loaded below may read the time.
    const { SimClock, installDataLink, installCandles, depthQuote } = require('./world') as typeof import('./world');
    const clock = new SimClock(next.ltt - 1000);
    const dir = new Map<string, ContractInfo>(), prices = new Map<string, number>();
    const books = new Map<string, { tbq: number; tsq: number }>();
    let onDepth: (token: string) => void = () => {};
    installDataLink((token) => onDepth(token));
    const candles = installCandles();

    const Log = require('../../util/Log').default;
    const { StrategyBroker, BrokerRouter } = require('./mockBroker') as typeof import('./mockBroker');
    const router = new BrokerRouter();
    const lastLog = new Map<string, string>(), errors = new Map<string, { n: number; first: string }>(), alerts: string[] = [];
    let users: string[] = [];
    // Each variant's latest log line is the reason recorded with its buys and market exits; a strategy throwing is counted against it.
    const note = (failed: boolean, ...a: any[]) => {
        const msg = a.map((x) => (x instanceof Error ? x.message : typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ');
        const threw = failed || / threw | handler failed|tick \S+ failed|Uncaught exception|Unhandled promise rejection|Trade execution error/.test(msg);
        if (msg.includes('ALERT') && alerts.length < 200) alerts.push(`${fmtTime(clock.now)} ${msg.slice(0, 300)}`);
        for (const u of users) {
            const m = new RegExp(`(?:\\[(?:\\w+:)?|:)${u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\]| )`).exec(msg);
            if (!m) continue;
            const after = msg.slice(m.index + m[0].length).trim();
            if (threw) { const e = errors.get(u) ?? { n: 0, first: msg.slice(0, 300) }; e.n++; errors.set(u, e); }
            else if (!after.startsWith('gate:')) lastLog.set(u, after.slice(0, 200));
        }
    };
    Log.log = (...a: any[]) => note(false, ...a);
    console.error = (...a: any[]) => note(true, ...a);
    console.warn = console.log = (...a: any[]) => note(false, ...a);
    const print = (line: string) => process.stdout.write(line + '\n');

    const strategies = require('../../strategy/strategies').default;
    const { registerStrategy } = require('../../strategy/StrategyFactory');
    registerStrategy('AddOnStopSimpleContinuousStrategy', require('./AddOnStopVariant').default); // identical to the live class unless a variant key is set
    const live = require('../../processes/strategiesProcess') as typeof import('../../processes/strategiesProcess');
    const { optionTickTargets, deliverOptionTick } = require('../../processes/strategies/tokenRouter');

    const pcrRows = fs.existsSync(pcrFile) ? loadPcr(pcrFile) : [];
    router.install(); // before any strategy exists, so none can hold the real OrderClient
    await strategies.initialize();
    const list: any[] = strategies.getList().filter((s: any) => s.enabled);
    users = list.map((s) => s.userId);
    const maxArg = getArg('maxInvestment', '');
    const brokers = new Map<any, InstanceType<typeof StrategyBroker>>();
    for (const s of list) {
        const cfg = strategies.getExpandedConfig(s.userId);
        // The order-side cap: the block's maxInvestment (per broker), else 200000; AveragingStrategy has no cap by design.
        const cap = maxArg ? Number(maxArg) : s.getClassName() === 'AveragingStrategy' ? 0 : Number(cfg?.maxInvestment) || 200000;
        const b = new StrategyBroker(dir, pcrRows, cap, s.userId, cfg?.broker || cfg?.brokers?.[0] || 'kite');
        b.latestPrice = prices; // one market for every variant
        b.reason = () => lastLog.get(s.userId) ?? '';
        b.onFill = (trade, openQuantity) => live.deliverFill(s.userId, trade, openQuantity);
        router.add(s.userId, b);
        brokers.set(s, b);
        s.stateLoaded = true; // nothing to restore: every day starts flat
    }
    onDepth = (token) => {
        const key = token.slice(4), book = books.get(key), ltp = prices.get(key);
        if (!book || ltp === undefined) return; // no book recorded yet: the strategy's own depth wait times out
        for (const s of optionTickTargets('ant', token)) void deliverOptionTick(s, depthQuote(token, ltp, clock.now, book));
    };
    live.startEodClock();

    const maxInvested = new Map<any, number>(list.map((s) => [s, 0]));
    const measure = () => {
        for (const [s, b] of brokers) {
            let inv = 0;
            for (const e of b.openTrades.values()) inv += e.entryPrice * e.quantity;
            if (inv > maxInvested.get(s)!) maxInvested.set(s, inv);
        }
    };

    const from = next.ltt;
    let to = from;
    for (; next; next = stream.next().value as Tick | undefined) {
        const tick: Tick = next;
        await clock.advance(tick.ltt);
        to = tick.ltt;
        let fired = false;
        for (const b of brokers.values()) { b.currentTime = tick.ltt; if (b.expireRestingBuys()) fired = true; }
        if (fired) await clock.settle();

        if (tick.strike === undefined) {
            candles.record(tick.ltp, tick.ltt / 1000);
            await live.onTick({ type: 'nifty', quote: { token: 'NIFTY', ltp: tick.ltp, ltt: String(tick.ltt / 1000) } });
            await clock.settle();
            measure();
            continue;
        }
        const key = contractKey(tick.strike, tick.optionType!);
        let c = dir.get(key);
        if (!c) dir.set(key, (c = { token: `OPT_${key}`, tsym: tick.tsym!, strike: tick.strike, optionType: tick.optionType!, exchange: 'NFO' }));
        if (c.tsym !== tick.tsym) continue; // one expiry per strike and right
        if (tick.ltp > 0) prices.set(key, tick.ltp);
        if (tick.tbq !== undefined) books.set(key, { tbq: tick.tbq, tsq: tick.tsq! });
        let filled = false;
        for (const b of brokers.values()) {
            const buys = b.fillRestingBuys(c.token, tick.ltp), sells = b.fillRestingSell(c.token, tick.ltp);
            if (buys || sells) filled = true;
        }
        if (filled) await clock.settle();
        const held = optionTickTargets('ant', c.token).length > 0;
        if (held) {
            await live.onTick({ type: 'option', source: 'ant', quote: { token: c.token, ltp: tick.ltp, ltt: String(tick.ltt / 1000), ...(tick.tbq !== undefined ? { tbq: tick.tbq, tsq: tick.tsq } : {}) } });
            await clock.settle();
        }
        if (held || filled) measure();
    }

    const rows: Row[] = [], details: Detail[] = [];
    for (const s of list) {
        const b = brokers.get(s)!;
        const realized = round2(b.closedTrades.reduce((a, t) => a + t.pnl, 0));
        const open = [...b.openTrades].map(([token, e]) => ({ tsym: e.tsym, qty: e.quantity, entry: round2(e.entryPrice), mark: prices.get(token.slice(4)) ?? null }));
        const unrealized = round2(open.reduce((a, o) => a + (o.mark === null ? 0 : (o.mark - o.entry) * o.qty), 0));
        const state = (s as any).state;
        const rootLeg: any = state?.legs ? Object.values(state.legs).find((l: any) => l.role === 'root') : undefined;
        const stats = s.getStats?.() ?? { wins: 0, losses: 0 };
        if (VERBOSE) {
            print(`\n=== ${s.userId} ${day} (${fmtTime(from)}-${fmtTime(to)}) ===`);
            b.closedTrades.forEach((t, k) => print(`${String(k + 1).padStart(3)} ${t.tsym.padEnd(20)} ${fmtTime(t.entryTime)} ${round2(t.entryPrice).toFixed(2).padStart(8)} -> ${fmtTime(t.exitTime)} ${round2(t.exitPrice).toFixed(2).padStart(8)} qty=${t.quantity} pnl=${round2(t.pnl)}`));
            open.forEach((o) => print(`  OPEN ${o.tsym} qty=${o.qty} entry=${o.entry} mark=${o.mark ?? 'n/a'}`));
        }
        details.push({ day, userId: s.userId, type: s.getClassName(), rows: b.rows, realized, unrealized, maxInvested: Math.round(maxInvested.get(s)!), open, config: strategies.getExpandedConfig(s.userId) });
        const err = errors.get(s.userId);
        rows.push({
            day, userId: s.userId, type: s.getClassName(), root: rootLeg ? `${rootLeg.right} ${rootLeg.tsym}` : '-', bought: b.legsBought,
            closed: b.closedTrades.length, wins: stats.wins, losses: stats.losses, realized, unrealized, open: open.length,
            maxInvested: Math.round(maxInvested.get(s)!), tripped: state?.profitTripped === true, errors: err?.n ?? 0, firstError: err?.first ?? '',
        });
    }
    if (VERBOSE) alerts.forEach((a) => print(a));
    return { from, to, rows, details, unmodelled: [...router.unmodelled], alerts };
}

// Child process: one day, its result written to the file the parent names.
async function child(day: string, out: string): Promise<void> {
    const d = discoverDayFolders(getArg('allDays', DEFAULT_ALL_DAYS_DIR)).find((x) => x.day === day)!;
    const result = await runDay(d.day, d.niftyFile, d.optionFile, path.join(path.dirname(d.niftyFile), 'Pcr.csv'));
    fs.writeFileSync(out, JSON.stringify(result));
}

// The --set overrides go into every enabled block of the scratch config.
function applySets(text: string): { text: string; sets: Record<string, any> } {
    const sets: Record<string, any> = {};
    process.argv.forEach((a, i) => {
        if (a !== '--set') return;
        const kv = process.argv[i + 1] || '';
        const eq = kv.indexOf('=');
        if (eq < 1) throw new Error(`--set expects key=value, got "${kv}"`);
        const raw = kv.slice(eq + 1);
        sets[kv.slice(0, eq)] = raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw === 'true' ? true : raw === 'false' ? false : raw;
    });
    if (!Object.keys(sets).length) return { text, sets };
    const config: any = load(text);
    config.strategies = config.strategies.map((s: any) => (s.enabled ? { ...s, ...sets } : s));
    return { text: dump(config, { noRefs: true }), sets };
}

// The enabled variants, by userId; two blocks under one userId would share one set of books.
function variantsOf(text: string): string[] {
    const { expandStrategyInstances } = require('../../util/strategyInstances');
    const ids: string[] = expandStrategyInstances((load(text) as any).strategies || []).filter((s: any) => s.enabled).map((s: any) => s.userId || s.type);
    const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (twice.length) throw new Error(`two enabled blocks share the userId ${[...new Set(twice)].join(', ')}: give each variant block its own userId`);
    return ids;
}

async function main(): Promise<void> {
    assertSandbox();
    const childDay = getArg('childDay', '');
    if (childDay) { await child(childDay, getArg('childOut', '')); process.exit(0); }

    const configPath = process.env.CONFIG_PATH!;
    const { text, sets } = applySets(fs.readFileSync(configPath, 'utf8'));
    const users = variantsOf(text);
    if (!users.length) { console.error('No enabled strategy in config.yml.'); process.exit(1); }
    console.error(`Variants: ${users.join(', ')}${Object.keys(sets).length ? `  (--set ${JSON.stringify(sets)})` : ''}`);

    const allDays = getArg('allDays', DEFAULT_ALL_DAYS_DIR);
    const only = getArg('day', '').split(',').map((d) => d.trim()).filter(Boolean);
    const rows: Row[] = [], details: Detail[] = [], unmodelled = new Set<string>(), days: string[] = [];
    let failed = false;
    for (const d of discoverDayFolders(allDays)) {
        if (only.length && !only.includes(d.day)) continue;
        clearState();
        fs.writeFileSync(configPath, text); // a strategy may have written the config on the day before
        const out = path.join(SCRATCH, '.backtest-day.json');
        const run = spawnSync(process.execPath, [__filename, ...process.argv.slice(2), '--childDay', d.day, '--childOut', out], { stdio: 'inherit' });
        if (run.status !== 0) { console.error(`[${d.day}] FAILED (exit ${run.status ?? run.signal})`); failed = true; continue; }
        const result: DayResult | null = JSON.parse(fs.readFileSync(out, 'utf8'));
        if (!result) { console.error(`[${d.day}] no ticks - skipped`); continue; }
        rows.push(...result.rows);
        details.push(...result.details);
        result.unmodelled.forEach((m) => unmodelled.add(m));
        days.push(d.day);
        console.error(`[${d.day}] ticks ${fmtTime(result.from)}-${fmtTime(result.to)}, ALERT lines ${result.alerts.length}`);
    }
    clearState();
    fs.writeFileSync(configPath, text);
    if (!rows.length) { console.error('No day was replayed.'); process.exit(1); }

    console.log(`\n${'day'.padEnd(7)} ${'strategy'.padEnd(38)} ${'root'.padEnd(26)} ${'bought'.padStart(6)} ${'closed'.padStart(6)} ${'W/L'.padStart(7)} ${'realized'.padStart(10)} ${'unreal.'.padStart(10)} ${'total'.padStart(10)} ${'open'.padStart(4)} ${'maxInvested'.padStart(11)} trip err`);
    for (const r of rows) {
        console.log(`${r.day.padEnd(7)} ${r.userId.padEnd(38)} ${r.root.padEnd(26)} ${String(r.bought).padStart(6)} ${String(r.closed).padStart(6)} ${(r.wins + '/' + r.losses).padStart(7)} ${r.realized.toFixed(0).padStart(10)} ${r.unrealized.toFixed(0).padStart(10)} ${(r.realized + r.unrealized).toFixed(0).padStart(10)} ${String(r.open).padStart(4)} ${String(r.maxInvested).padStart(11)} ${r.tripped ? 'YES' : '-  '} ${r.errors || '-'}`);
        if (r.errors) console.log(`        first error: ${r.firstError}`);
    }
    // Day-wise only, never added up across days: variants ranked by profitable days, then fewest losing days.
    const ranked = users.map((userId) => {
        const mine = rows.filter((r) => r.userId === userId);
        const total = (r: Row) => round2(r.realized + r.unrealized);
        return { userId, up: mine.filter((r) => total(r) > 0).length, down: mine.filter((r) => total(r) < 0).length, none: mine.filter((r) => !r.closed && !r.open).length, days: mine.length };
    }).sort((a, b) => b.up - a.up || a.down - b.down);
    console.log(`\n${'rank'.padEnd(5)}${'variant'.padEnd(38)} ${'profitable'.padStart(10)} ${'losing'.padStart(7)} ${'no trade'.padStart(8)} ${'days'.padStart(5)}`);
    ranked.forEach((r, i) => console.log(`${String(i + 1).padEnd(5)}${r.userId.padEnd(38)} ${String(r.up).padStart(10)} ${String(r.down).padStart(7)} ${String(r.none).padStart(8)} ${String(r.days).padStart(5)}`));

    fs.writeFileSync(TRADES_OUT, JSON.stringify(details));
    const jsonOut = getArg('json', '');
    if (jsonOut) fs.writeFileSync(jsonOut, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    if (unmodelled.size) { console.error(`FAILED: the mock broker does not model: ${[...unmodelled].join(', ')} - the results above are not valid.`); failed = true; }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => { process.stderr.write(`${e?.stack ?? e}\n`); process.exit(1); });
