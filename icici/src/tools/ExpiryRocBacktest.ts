/**
 * Backtest of ExpiryRocStrategy (the rate-of-change clone of ExpiryStrategy, src/strategy/ExpiryRocStrategy.ts) on ONE day of stored ticks
 * (default: the latest day under --allDays; pick one with --day Dec-03). The real strategy code runs; only the order client is simulated.
 *
 * Replay: the day's index ticks (default SENSEX) go to processSensexQuote / processNiftyQuote, the day's option ticks of that index to
 * processOptionQuote. The clock (Date) is the tick time. Config comes from the Expiry-<INDEX> block of config.yml (ExpiryStrategy block, read only)
 * with these overrides: --rocSeconds --rocThreshold --target --completeStop --maxInvestment --driftPoints. Defaults: 60 s, 50 points, block values,
 * maxInvestment 200000. No profit or loss latch applies (the global latch is stubbed off, maxProfit / maxProfitableTrades are not read).
 *
 * Simulated broker: a limit buy fills at its limit on the first later tick at or below it; a resting sell fills at its limit on the first later
 * tick at or above it; positions open at the last tick are marked there. No slippage, spread, brokerage or broker-side protection.
 * Only strikes present in the stored OptionQuote data can be bought; when the wanted at-the-money strike has no price yet the nearest priced strike of the same right is bought instead. The window is the Strategy time window (10:00-15:00): the replay starts
 * buying one minute after the first tick (option prices must exist first).
 *
 * Output: one `[<day>] realized=.. unrealized=.. trades=..` line on stderr (the BacktestSweep 'ER' parser reads it) and the trade list on stdout.
 * Usage: tsc && MOCK_BROKER=true node ./dist/tools/ExpiryRocBacktest.js [--allDays <dir>] [--day Dec-03] [--index SENSEX] [--rocSeconds 60] [--rocThreshold 50] [--verbose]
 */
import '../util/tz';
import * as fs from 'fs';
import * as path from 'path';
import OrderClient from '../processes/strategies/OrderClient';
import configService from '../prism/ConfigService';
import { settingFor } from '../prism/configVocabulary';
import Log from '../util/Log';
import ExpiryRocStrategy from '../strategy/ExpiryRocStrategy';
import { getArg, getFlag, loadIndexTicks, loadIndexOptionTicks, contractKey, fmtTime, round2, discoverDayFolders } from './backtestCsvUtils';
const tokenRouter = require('../processes/strategies/tokenRouter');
const latch = require('../strategy/globalMaxProfitLatch');

const VERBOSE = getFlag('verbose');
const ALL_DAYS_DIR = getArg('allDays', fs.existsSync('/home/karthikeyan/later/data/backups') ? '/home/karthikeyan/later/data/backups' : '/home/karthikeyan/work/data/backups');
const INDEX = getArg('index', 'SENSEX') === 'NIFTY' ? 'NIFTY' : 'SENSEX';
const EXCHANGE = INDEX === 'SENSEX' ? 'BFO' : 'NFO';
const STATE_FILE = path.join('/tmp', `expiryroc-backtest-${process.pid}.json`);
const WARMUP_MS = 60_000;

const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
    constructor(...a: any[]) { super(...((a.length ? a : [fakeNow]) as [any])); }
    static now(): number { return fakeNow; }
}
const drain = () => new Promise<void>((r) => setImmediate(r));

interface Row { tsym: string; qty: number; buyAt: number; buyPx: number; sellAt: number | null; sellPx: number; pnl: number; total: number; entry: string; exit: string }

async function main() {
    const days = discoverDayFolders(ALL_DAYS_DIR);
    if (days.length === 0) throw new Error(`no day folders under ${ALL_DAYS_DIR}`);
    const want = getArg('day', '');
    const d = want ? days.find((x) => x.day === want) : days[days.length - 1];
    if (!d) throw new Error(`day ${want} not found under ${ALL_DAYS_DIR} (have ${days.map((x) => x.day).join(', ')})`);

    const spotTicks = loadIndexTicks(d.niftyFile, INDEX);
    const optionTicks = loadIndexOptionTicks(d.optionFile, INDEX);
    if (!spotTicks.length || !optionTicks.length) throw new Error(`no ${INDEX} ticks on ${d.day}`);
    const contracts = new Map<string, { tsym: string; token: string; exchange: string }>();
    for (const t of optionTicks) { const k = contractKey(t.strike, t.optionType); if (!contracts.has(k)) contracts.set(k, { tsym: t.tsym, token: `OPT_${k}`, exchange: EXCHANGE }); }
    const byTsym = new Map<string, string>();
    for (const [k, c] of contracts) byTsym.set(c.tsym, k);

    fakeNow = spotTicks[0].ltt - 1000;
    (global as any).Date = FakeDate;

    const config: any = configService.getConfig();
    const block: any = (config.strategies as any[]).find((s) => s.type === 'ExpiryStrategy' && s.userId === `Expiry-${INDEX}`);
    if (!block) throw new Error(`no Expiry-${INDEX} block in config.yml`);
    const broker = 'paper';
    const cfg: any = { ...block, userId: 'ExpiryRoc-Backtest', enabled: true, brokers: [broker], index: INDEX, maxInvestment: 200000, rocSeconds: 60, rocThreshold: 50, maxProfitableTrades: -1 };
    delete cfg.maxInvestmentByBroker; delete cfg.maxProfit; delete cfg.entryEndTime;
    for (const k of ['rocSeconds', 'rocThreshold', 'target', 'completeStop', 'maxInvestment', 'driftPoints']) { const v = getArg(k, ''); if (v !== '') cfg[k] = Number(v); }
    const strategy: any = new ExpiryRocStrategy(cfg.userId);
    strategy.enabled = true;
    strategy.stateLoaded = true;
    strategy.cfg = () => cfg;
    strategy.setting = (key: string) => settingFor(cfg, config.settings, key);
    strategy.isTimeInRange = () => { const h = new FakeDate().getHours(); return h >= 10 && h < 15; };
    strategy.stateFile = () => STATE_FILE;
    try { fs.unlinkSync(STATE_FILE); } catch { /* none */ }
    console.error(`Day ${d.day} ${INDEX}: spot ticks ${spotTicks.length}, option ticks ${optionTicks.length}, contracts ${contracts.size}`);
    console.error(`Config: ${JSON.stringify({ ...cfg, userId: undefined, type: undefined })}`);

    const latest = new Map<string, number>();
    const buys = new Map<string, { tsym: string; token: string; qty: number; limit: number }>();
    const sells = new Map<string, { tsym: string; qty: number; limit: number }>();
    const held = new Map<string, { qty: number; avg: number; token: string; at: number; entry: string }>();
    let lastSignal = '';
    const rows: Row[] = [];
    let realized = 0, seq = 0;
    const priceOf = (token: string) => latest.get(token.slice(4));
    const cancel = (book: Map<string, { tsym: string }>, tsym: string) => { for (const [id, o] of book) if (o.tsym === tsym) book.delete(id); return { filledQty: 0, cancelFailed: false }; };
    const sold = async (tsym: string, qty: number, px: number, id: string, exit: string) => {
        const h = held.get(tsym);
        if (!h) return;
        const q = Math.min(qty, h.qty);
        const pnl = (px - h.avg) * q;
        realized += pnl;
        rows.push({ tsym, qty: q, buyAt: h.at, buyPx: h.avg, sellAt: fakeNow, sellPx: px, pnl: round2(pnl), total: round2(realized), entry: h.entry, exit });
        h.qty -= q;
        if (h.qty === 0) held.delete(tsym);
        await strategy.updateTrade({ tsym, broker, action: 'Sell', quantity: q, price: px, brokerOrderId: id });
    };
    const client: any = {
        getPCR: async () => null,
        resolveOptionContract: async (_u: string, p: any) => {
            // The stored data holds a few strikes and not every one has ticked yet: when the wanted strike has no price, the nearest strike of the same right that has one is used.
            let best: string | undefined;
            for (const [k, c] of contracts) {
                if (!k.endsWith(`_${p.right}`) || !latest.has(k)) continue;
                const dist = Math.abs(Number(k.split('_')[0]) - p.strike);
                if (best === undefined || dist < Math.abs(Number(best.split('_')[0]) - p.strike)) best = k;
            }
            const want = contractKey(p.strike, p.right);
            const key = latest.has(want) ? want : best;
            const c = key ? contracts.get(key) : undefined;
            if (!c) throw new Error(`no priced contract for ${p.strike}${p.right}`);
            return c;
        },
        getOrderPrice: async (_u: string, p: any) => ({ price: priceOf(p.token) }),
        getOptionLtp: async (_u: string, p: any) => priceOf(p.token),
        placeLimitBuyBare: async (_u: string, tsym: string, token: string, qty: number, limit: number) => { const orderId = `B${++seq}`; buys.set(orderId, { tsym, token, qty, limit }); return { orderId }; },
        brokerPlaceLimitSellBare: async (_u: string, p: any) => { const orderId = `L${++seq}`; sells.set(orderId, { tsym: p.tradingSymbol, qty: p.quantity, limit: p.price }); return { orderId }; },
        attachProtection: async () => { throw new Error('no broker-side protection in the backtest'); },
        cancelProtection: async () => ({}),
        cancelRestingLimitBuys: async (_u: string, p: any) => cancel(buys, p.tradingSymbol),
        cancelRestingLimitSells: async (_u: string, p: any) => cancel(sells, p.tradingSymbol),
        getPendingSells: async (_u: string, _b: string, tsym: string) => [...sells.values()].filter((o) => o.tsym === tsym).map((o) => ({ quantity: o.qty, price: o.limit })),
        restStopSell: async (_u: string, p: any) => {
            const h = held.get(p.tradingSymbol);
            cancel(sells, p.tradingSymbol);
            if (h) sells.set(`X${++seq}`, { tsym: p.tradingSymbol, qty: h.qty, limit: p.price });
            return { restingQuantity: h ? h.qty : 0, placedQuantity: h ? h.qty : 0 };
        },
        getOpenTrades: async () => [],
        stats: async () => ({}),
    };
    (OrderClient as any).getInstance = () => client;
    tokenRouter.watchTokenOnSource = () => {};
    tokenRouter.unwatchTokenOnSource = () => {};
    latch.isGlobalMaxProfitLatched = async () => false;

    const realLog = Log.log;
    (Log as any).log = (...a: any[]) => {
        const text = a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ');
        const m = /the signal is \w+ \((.*)\) - buying/.exec(text);
        if (m) lastSignal = m[1];
        if (!VERBOSE) return;
        console.error(fmtTime(fakeNow), ...a.map((x) => (x instanceof Error ? x.message : x)));
    };

    let entries = 0;
    let i = 0, j = 0;
    try {
        while (i < spotTicks.length || j < optionTicks.length) {
            const n = spotTicks[i], o = optionTicks[j];
            if (o === undefined || (n !== undefined && n.ltt <= o.ltt)) {
                fakeNow = n.ltt;
                if (n.ltt >= spotTicks[0].ltt + WARMUP_MS) {
                    const q = { ltp: n.ltp, token: INDEX, ltt: String(n.ltt / 1000), prevClose: n.ltp };
                    await (INDEX === 'SENSEX' ? strategy.processSensexQuote(q) : strategy.processNiftyQuote(q));
                }
                await drain();
                i++;
                continue;
            }
            j++;
            fakeNow = o.ltt;
            const key = contractKey(o.strike, o.optionType);
            const c = contracts.get(key)!;
            if (o.ltp > 0) latest.set(key, o.ltp);
            for (const [id, b] of [...buys]) {
                if (b.token !== c.token || !(o.ltp > 0 && o.ltp <= b.limit)) continue;
                buys.delete(id);
                const h = held.get(b.tsym) || { qty: 0, avg: 0, token: b.token, at: fakeNow, entry: `${b.tsym.endsWith('CE') ? 'CE' : 'PE'} bought on trigger: ${lastSignal}` };
                h.avg = (h.avg * h.qty + b.limit * b.qty) / (h.qty + b.qty);
                h.qty += b.qty;
                held.set(b.tsym, h);
                entries++;
                await strategy.updateTrade({ tsym: b.tsym, broker, action: 'Buy', quantity: b.qty, price: b.limit, brokerOrderId: id });
            }
            for (const [id, s] of [...sells]) {
                if (s.tsym !== c.tsym || !(o.ltp >= s.limit)) continue;
                sells.delete(id);
                await sold(s.tsym, s.qty, s.limit, id, id.startsWith('X') ? `stop: option fell to the stop, sold at ${s.limit}` : `target: option reached the target, sold at ${s.limit}`);
            }
            const quote = { token: c.token, ltp: o.ltp, ltt: String(o.ltt / 1000) };
            if (strategy.canHandleOptionQuote(quote)) await strategy.processOptionQuote(quote);
            await drain();
        }
    } finally {
        (global as any).Date = RealDate;
        (Log as any).log = realLog;
    }

    let unrealized = 0;
    for (const [tsym, h] of held) {
        const mk = priceOf(h.token) ?? h.avg;
        const pnl = (mk - h.avg) * h.qty;
        unrealized += pnl;
        rows.push({ tsym, qty: h.qty, buyAt: h.at, buyPx: h.avg, sellAt: null, sellPx: mk, pnl: round2(pnl), total: round2(realized + unrealized), entry: h.entry, exit: 'still open at the last tick (marked there)' });
    }
    const tradesOut = getArg('trades', '');
    if (tradesOut) fs.writeFileSync(tradesOut, JSON.stringify({ day: d.day, cfg: { ...cfg, userId: undefined, type: undefined }, realized: round2(realized), unrealized: round2(unrealized), rows: rows.map((r) => ({ ...r, buyAtText: fmtTime(r.buyAt), sellAtText: r.sellAt ? fmtTime(r.sellAt) : '' })) }));
    try { fs.unlinkSync(STATE_FILE); } catch { /* none */ }
    for (const r of rows) console.log(`${fmtTime(r.buyAt)} ${r.tsym} qty ${r.qty} buy ${r.buyPx.toFixed(2)} -> ${r.sellAt ? fmtTime(r.sellAt) : 'OPEN'} sell ${r.sellPx.toFixed(2)} pnl ${r.pnl} total ${r.total}`);
    const wins = rows.filter((r) => r.pnl > 0).length;
    console.error(`[${d.day}] realized=${round2(realized)} unrealized=${round2(unrealized)} trades=${entries} wins=${wins} losses=${rows.length - wins}`);
    process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
