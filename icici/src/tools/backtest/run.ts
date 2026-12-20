/**
 * The backtest: replays every ENABLED strategy of config.yml in ONE pass over each day's recorded ticks.
 *
 * Per day the CSVs are parsed once (Quote.csv index ticks, OptionQuote.csv option ticks, Pcr.csv) and each tick goes to every
 * enabled strategy in turn, against one mock broker with a separate ledger per strategy (mockBroker.ts). Date.now() is the
 * simulated tick time, so the strategies' retry timers run on market time. Nothing closes at the end of the day (MOCK_BROKER
 * disables the EOD close): open legs are marked at their last price.
 *
 * It must run from the scratch workspace that scripts/backtest/run.sh rsyncs from the repo (BACKTEST_SCRATCH names it): the strategies
 * write their state files next to dist/, and this run deletes them before and after each day. Run from the real repo it would delete the
 * live strategies' state, so it refuses.
 *
 * A strategy type that is enabled but not supported here is listed as skipped, never silently dropped.
 *
 * Usage (through scripts/backtest/run.sh):  --allDays <dir> [--day Dec-15,Dec-14] [--set key=value ...] [--maxInvestment N] [--json out.jsonl] [--verbose]
 * Always writes the trades file for the report (see TRADES_OUT).
 *   --set key=value  overrides a config key of every enabled strategy block for this run (e.g. --set target=20 --set stop=20).
 */
import * as fs from 'fs';
import * as path from 'path';
import { NiftyQuote, OptionQuote } from '../../model/model';
import configService from '../../prism/ConfigService';
import strategies from '../../strategy/strategies';
import { Strategy } from '../../strategy/strategy';
import {
    getArg, getFlag, loadNiftyTicks, loadNiftyOptionTicks, loadPcr, buildContractDirectory, contractKey, fmtTime, round2, discoverDayFolders,
} from '../backtestCsvUtils';
import { DEFAULT_ALL_DAYS_DIR } from '../backtestCsvUtils';
import { StrategyBroker, BrokerRouter, TradeRow } from './mockBroker';
import Log from '../../util/Log';
import { installHooks, loadSurplus } from './hooks';
import { registerStrategy } from '../../strategy/StrategyFactory';
import AddOnStopVariant from './AddOnStopVariant';

// Strategies driven by the shared replay loop below: ContinuousHedgeBase / ScaledHedgeBase families (root + hedge legs, resting limit
// sells, market buys, PCR from Pcr.csv).
const SUPPORTED = new Set([
    'SimpleContinuousStrategy', 'SteppedSimpleContinuousStrategy', 'SizedByNeedSimpleContinuousStrategy', 'DoubledOnceSimpleContinuousStrategy', 'DoubledAlwaysSimpleContinuousStrategy',
    'AddOnStopSimpleContinuousStrategy', 'AveragingStrategy', 'ScaledHedgedStrategy',
]);

const VERBOSE = getFlag('verbose');
const ALL_DAYS_DIR = getArg('allDays', DEFAULT_ALL_DAYS_DIR);
// The broker's cap on open cost per strategy: the strategy's own maxInvestment (its config block, per broker), else 200000; --maxInvestment N overrides all.
const MAX_INVESTMENT_ARG = getArg('maxInvestment', '');
const ONLY_DAYS = getArg('day', '').split(',').map((d) => d.trim()).filter(Boolean);
const JSON_OUT = getArg('json', '');
// Every trade row, open leg and total per strategy and day, always written next to dist/ in the scratch workspace: scripts/backtest/run.sh renders it to backtest-<date>.html.
const TRADES_OUT = path.join(__dirname, '../../../.backtest-trades.json');

interface Detail { day: string; userId: string; type: string; rows: TradeRow[]; open: { tsym: string; qty: number; entry: number; mark: number | null }[]; realized: number; unrealized: number; maxInvested: number; config: any }
const details: Detail[] = [];

interface Row {
    day: string; userId: string; type: string; root: string; bought: number; closed: number; wins: number; losses: number;
    realized: number; unrealized: number; open: number; maxInvested: number; tripped: boolean; errors: number; firstError: string;
}

function parseSets(): Record<string, any> {
    const out: Record<string, any> = {};
    process.argv.forEach((a, i) => {
        if (a !== '--set') return;
        const kv = process.argv[i + 1] || '';
        const eq = kv.indexOf('=');
        if (eq < 1) throw new Error(`--set expects key=value, got "${kv}"`);
        const raw = kv.slice(eq + 1);
        out[kv.slice(0, eq)] = raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw === 'true' ? true : raw === 'false' ? false : raw;
    });
    return out;
}

function stateFileOf(s: Strategy): string | null {
    const f = (s as any).stateFile;
    try { return typeof f === 'function' ? f.call(s) : null; } catch { return null; }
}
function clearState(list: Strategy[]): void {
    for (const s of list) { const f = stateFileOf(s); if (f) try { fs.unlinkSync(f); } catch { /* none */ } }
}

// A fresh set of strategy instances per day (initialize() rebuilds them from the config): no in-memory state carries over from one day to the next.
async function freshStrategies(): Promise<Strategy[]> {
    await strategies.initialize();
    return strategies.getList().filter((s) => s.enabled && SUPPORTED.has(s.getClassName()));
}

// AveragingStrategy has no investment cap by design (its ladder is fixed by initialQuantity and the steps): 0 = uncapped for the mock.
function capOf(s: Strategy): number {
    if (MAX_INVESTMENT_ARG) return Number(MAX_INVESTMENT_ARG);
    if (s.getClassName() === 'AveragingStrategy') return 0;
    return Number(strategies.getExpandedConfig(s.userId)?.maxInvestment) || 200000;
}

async function runDay(day: string, niftyFile: string, optionFile: string, pcrFile: string): Promise<Row[] | null> {
    const niftyTicks = loadNiftyTicks(niftyFile);
    const optionTicks = loadNiftyOptionTicks(optionFile);
    if (!niftyTicks.length || !optionTicks.length) { console.error(`[${day}] no ticks - skipped`); return null; }
    const dir = buildContractDirectory(optionTicks);
    const pcrRows = loadPcr(pcrFile);
    loadSurplus(optionTicks, dir);

    const list = await freshStrategies();
    const prices = new Map<string, number>();
    const router = new BrokerRouter();
    const brokers = new Map<Strategy, StrategyBroker>();
    for (const s of list) {
        const b = new StrategyBroker(dir, pcrRows, capOf(s), s.userId);
        b.latestPrice = prices; // one market for every strategy
        router.add(s.userId, b);
        brokers.set(s, b);
    }
    router.install();
    // The latest log line of each strategy (the line naming its userId in brackets) is the reason recorded with its buys and market exits.
    const lastLog = new Map<string, string>();
    const realLog = Log.log;
    (Log as any).log = (...a: any[]) => {
        const msg = a.map((x) => (x instanceof Error ? x.message : typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ');
        for (const s of list) {
            const tag = `[${s.userId}]`;
            const at = msg.lastIndexOf(tag);
            if (at >= 0 && !msg.slice(at + tag.length).trim().startsWith('gate:')) lastLog.set(s.userId, msg.slice(at + tag.length).trim().slice(0, 200));
        }
    };
    for (const s of list) brokers.get(s)!.reason = () => lastLog.get(s.userId) ?? '';
    clearState(list);
    for (const s of list) s.stateLoaded = true;

    const errors = new Map<Strategy, { n: number; first: string }>();
    const drain = () => new Promise<void>((r) => setImmediate(r)); // lets everything a fill or a cancel set off run first
    // Waits for the call, unless it comes to rest on a limit buy: only later ticks can finish that, so the replay goes on (as live).
    const guard = async (s: Strategy, fn: () => Promise<unknown>) => {
        let rested = false;
        const resting = new Promise<void>((r) => { brokers.get(s)!.onBuyRest = () => { rested = true; r(); }; });
        const call = (async () => fn())().then(() => undefined, (e: any) => {
            const x = errors.get(s) ?? { n: 0, first: String(e?.message ?? e) };
            x.n++; errors.set(s, x);
        });
        await Promise.race([call, resting]);
        if (rested) await drain();
    };
    const maxInvested = new Map<Strategy, number>(list.map((s) => [s, 0]));
    let now = 0;
    const realNow = Date.now;
    Date.now = () => now || realNow();

    try {
        let i = 0, j = 0;
        while (i < niftyTicks.length || j < optionTicks.length) {
            const n = niftyTicks[i], o = optionTicks[j];
            const isNifty = o === undefined || (n !== undefined && n.ltt <= o.ltt);
            now = isNifty ? n.ltt : o.ltt;
            for (const b of brokers.values()) b.currentTime = now;
            for (const b of brokers.values()) if (b.expireRestingBuys()) await drain();
            if (isNifty) {
                const q = new NiftyQuote(); q.ltp = n.ltp; q.token = 'NIFTY'; q.ltt = n.ltt;
                for (const s of list) await guard(s, () => s.processNiftyQuote(q));
                i++;
            } else {
                const key = contractKey(o.strike, o.optionType);
                if (!Number.isNaN(o.ltp)) prices.set(key, o.ltp);
                const c = dir.get(key)!;
                const oq = new OptionQuote(); oq.ltp = o.ltp; oq.token = c.token; oq.ltt = o.ltt;
                for (const s of list) {
                    if (brokers.get(s)!.fillRestingBuys(c.token, o.ltp)) await drain();
                    for (const fill of brokers.get(s)!.fillRestingSell(c.token, o.ltp)) await guard(s, () => s.updateTrade(fill));
                    if (s.canHandleOptionQuote(oq)) await guard(s, () => s.processOptionQuote(oq));
                }
                j++;
            }
            for (const s of list) {
                const b = brokers.get(s)!;
                // Fills of market sells (chunkedSquareOff), delivered here: without it the strategy never books them and keeps selling.
                while (b.pendingMarketFills.length) { const f = b.pendingMarketFills.shift()!; await guard(s, () => s.updateTrade(f)); }
                let inv = 0;
                for (const e of b.openTrades.values()) inv += e.entryPrice * e.quantity;
                if (inv > maxInvested.get(s)!) maxInvested.set(s, inv);
            }
        }
    } finally {
        Date.now = realNow;
        (Log as any).log = realLog;
    }

    const rows: Row[] = [];
    for (const s of list) {
        const b = brokers.get(s)!;
        const realized = round2(b.closedTrades.reduce((a, t) => a + t.pnl, 0));
        let unrealized = 0;
        const open: string[] = [];
        for (const [token, e] of b.openTrades) {
            const mark = prices.get(token.slice(4));
            if (mark != null) unrealized += (mark - e.entryPrice) * e.quantity;
            open.push(`${e.tsym} qty=${e.quantity} entry=${round2(e.entryPrice)} mark=${mark != null ? round2(mark) : 'n/a'}`);
        }
        const stats = (s as any).getStats?.() ?? { wins: 0, losses: 0 };
        const state = (s as any).state;
        const rootLeg: any = state?.legs ? Object.values(state.legs).find((l: any) => l.role === 'root') : undefined;
        if (VERBOSE) {
            console.log(`\n=== ${s.userId} ${day} (${fmtTime(niftyTicks[0].ltt)}-${fmtTime(niftyTicks[niftyTicks.length - 1].ltt)}) ===`);
            b.closedTrades.forEach((t, k) => console.log(`${String(k + 1).padStart(3)} ${t.tsym.padEnd(20)} ${fmtTime(t.entryTime)} ${round2(t.entryPrice).toFixed(2).padStart(8)} -> ${fmtTime(t.exitTime)} ${round2(t.exitPrice).toFixed(2).padStart(8)} qty=${t.quantity} pnl=${round2(t.pnl)}`));
            open.forEach((l) => console.log(`  OPEN ${l}`));
        }
        details.push({
            day, userId: s.userId, type: s.getClassName(), rows: b.rows, realized, unrealized: round2(unrealized), maxInvested: Math.round(maxInvested.get(s)!),
            open: [...b.openTrades].map(([token, e]) => ({ tsym: e.tsym, qty: e.quantity, entry: round2(e.entryPrice), mark: prices.get(token.slice(4)) ?? null })),
            config: strategies.getExpandedConfig(s.userId),
        });
        const err = errors.get(s);
        rows.push({
            day, userId: s.userId, type: s.getClassName(), root: rootLeg ? `${rootLeg.right} ${rootLeg.tsym}` : '-', bought: b.legsBought,
            closed: b.closedTrades.length, wins: stats.wins, losses: stats.losses, realized, unrealized: round2(unrealized), open: open.length,
            maxInvested: Math.round(maxInvested.get(s)!), tripped: state?.profitTripped === true, errors: err?.n ?? 0, firstError: err?.first ?? '',
        });
    }
    clearState(list);
    return rows;
}

async function main() {
    const scratch = path.resolve(__dirname, '../../..');
    if (!process.env.BACKTEST_SCRATCH || path.resolve(process.env.BACKTEST_SCRATCH) !== scratch) {
        console.error('Refusing to run: start the backtest with scripts/backtest/run.sh (it rsyncs the repo to a scratch workspace; running here would delete live strategy state files).');
        process.exit(2);
    }
    if (process.env.MOCK_BROKER !== 'true') { console.error('Refusing to run: MOCK_BROKER must be true.'); process.exit(2); }

    installHooks();
    registerStrategy('AddOnStopSimpleContinuousStrategy', AddOnStopVariant); // identical to the live class unless a variant key is set
    const sets = parseSets();
    configService.config.strategies = (configService.config.strategies || []).map((s: any) => (s.enabled ? { ...s, ...sets } : s));

    await strategies.initialize();
    const enabled = strategies.getList().filter((s) => s.enabled);
    const list = enabled.filter((s) => SUPPORTED.has(s.getClassName()));
    for (const s of enabled) if (!SUPPORTED.has(s.getClassName())) console.error(`skipped (no backtest support): ${s.getClassName()} ${s.userId}`);
    if (!list.length) { console.error('No enabled strategy with backtest support in config.yml.'); process.exit(1); }
    console.error(`Strategies: ${list.map((s) => s.userId).join(', ')}${Object.keys(sets).length ? `  (--set ${JSON.stringify(sets)})` : ''}`);

    const out: Row[] = [];
    for (const d of discoverDayFolders(ALL_DAYS_DIR)) {
        if (ONLY_DAYS.length && !ONLY_DAYS.includes(d.day)) continue;
        const pcrFile = path.join(path.dirname(d.niftyFile), 'Pcr.csv');
        if (!fs.existsSync(pcrFile)) { console.error(`[${d.day}] no Pcr.csv - skipped`); continue; }
        const rows = await runDay(d.day, d.niftyFile, d.optionFile, pcrFile);
        if (rows) out.push(...rows);
    }

    console.log(`\n${'day'.padEnd(7)} ${'strategy'.padEnd(38)} ${'root'.padEnd(26)} ${'bought'.padStart(6)} ${'closed'.padStart(6)} ${'W/L'.padStart(7)} ${'realized'.padStart(10)} ${'unreal.'.padStart(10)} ${'total'.padStart(10)} ${'open'.padStart(4)} ${'maxInvested'.padStart(11)} trip err`);
    for (const r of out) {
        console.log(`${r.day.padEnd(7)} ${r.userId.padEnd(38)} ${r.root.padEnd(26)} ${String(r.bought).padStart(6)} ${String(r.closed).padStart(6)} ${(r.wins + '/' + r.losses).padStart(7)} ${r.realized.toFixed(0).padStart(10)} ${r.unrealized.toFixed(0).padStart(10)} ${(r.realized + r.unrealized).toFixed(0).padStart(10)} ${String(r.open).padStart(4)} ${String(r.maxInvested).padStart(11)} ${r.tripped ? 'YES' : '-  '} ${r.errors || '-'}`);
        if (r.errors) console.log(`        first error: ${r.firstError}`);
    }
    let grand = 0;
    for (const s of list) {
        const mine = out.filter((r) => r.userId === s.userId);
        const re = mine.reduce((a, r) => a + r.realized, 0), un = mine.reduce((a, r) => a + r.unrealized, 0);
        grand += re + un;
        console.log(`TOTAL ${s.userId}: realized=${round2(re)} unrealized=${round2(un)} net=${round2(re + un)} over ${mine.length} day(s)`);
    }
    console.log(`TOTAL all strategies: net=${round2(grand)}`);
    fs.writeFileSync(TRADES_OUT, JSON.stringify(details));
    if (JSON_OUT) fs.writeFileSync(JSON_OUT, out.map((r) => JSON.stringify(r)).join('\n') + '\n');
    process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
