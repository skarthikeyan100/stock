// Copy of doubled-day-replay.js that also reports totals at 10:30/11:00/11:30, peak open quantity and entries (buys) count; run the type's own config block(s) from CONFIG_PATH. Original header follows.
// Replays one day through the real DoubledOnceSimpleContinuousStrategy, once per configured broker instance (its config.yml settings),
// with a mock broker. Buys fill at the last tick, resting sells at their limit, market sells at the last tick; no slippage.
// No end-of-day close: open legs are marked at the last tick.
// Run from the repo root after `npx tsc`, without network so live Mongo and brokers are unreachable:
//   MOCK_BROKER=true unshare -rn node scripts/claude/doubled-day-replay.js <csvDir> [target stop completeStop [Doubled|Simple|SimpleDoubled]]
// With a 5th argument every variant runs once with the same caps (maxInvestment 200000, no maxProfit trip). SimpleDoubled is SimpleContinuous with hedge quantity x2, patched in memory only.
// STRATEGY=Doubled|Simple|ScaledHedged (no 5th argument) replays that type's own config.yml instances. The root entry's order-book surplus is
// read from the tbq/tsq columns of the stored option ticks (a strike that was not stored gives no entry).
// INVEST=<rupees> runs one kite instance only (the type's first block, its own maxProfit) with that maxInvestment.
// csvDir holds Quote.csv, OptionQuote.csv (one expiry only) and Pcr.csv; logs and the replay state file are written there.
const fs = require('fs'), path = require('path');
const { parse } = require('csv-parse/sync');
const dist = (m) => require(path.resolve('dist', m));
const [csv, target, stop, completeStop, variant] = process.argv.slice(2);
if (!csv || process.env.MOCK_BROKER !== 'true') { console.error('usage: MOCK_BROKER=true node doubled-day-replay.js <csvDir> [target stop completeStop]'); process.exit(2); }
const RealDate = Date;
let now = 0;
global.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [now || RealDate.now()])); } static now() { return now || RealDate.now(); } };
const t = (ms) => new RealDate(ms).toTimeString().slice(0, 8);

(async () => {
    const utils = dist('tools/backtestCsvUtils');
    const nifty = utils.loadNiftyTicks(path.join(csv, 'Quote.csv'));
    const options = utils.loadNiftyOptionTicks(path.join(csv, 'OptionQuote.csv'));
    const pcr = parse(fs.readFileSync(path.join(csv, 'Pcr.csv'), 'utf8'), { columns: true, skip_empty_lines: true }).filter((r) => r.index === 'NIFTY' && r.pcr !== '')
        .map((r) => ({ at: RealDate.parse(r.fetchedAt.replace(' ', 'T') + '+05:30'), v: Number(r.pcr) })).sort((a, b) => a.at - b.at);
    const dir = utils.buildContractDirectory(options);
    const config = dist('prism/ConfigService').default;
    const Log = dist('util/Log').default;
    const lines = [];
    Log.log = (...a) => lines.push(`${t(now)} ${a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')}`);
    dist('strategy/globalMaxProfitLatch').isGlobalMaxProfitLatched = async () => false;
    const byName = { Doubled: 'DoubledOnceSimpleContinuousStrategy', Stepped: 'SteppedSimpleContinuousStrategy', SizedByNeed: 'SizedByNeedSimpleContinuousStrategy', Simple: 'SimpleContinuousStrategy', ScaledHedged: 'ScaledHedgedStrategy' };
    const type = byName[process.env.STRATEGY] || (!variant || variant === 'Doubled' ? byName.Doubled : byName.Simple);
    const depth = new Map(); // `${strike}${CE|PE}` -> [ms, tbq - tsq]
    for (const r of parse(fs.readFileSync(path.join(csv, 'OptionQuote.csv'), 'utf8'), { columns: true, skip_empty_lines: true })) {
        if (r.index !== 'NIFTY' || !r.tbq || !r.tsq) continue;
        const key = `${r.strike}${r.optionType}`;
        if (!depth.has(key)) depth.set(key, []);
        depth.get(key).push([Number(r.ltt) * 1000, Number(r.tbq) - Number(r.tsq)]);
    }
    for (const rows of depth.values()) rows.sort((a, b) => a[0] - b[0]);
    const surplusAt = (key) => { const rows = depth.get(key) || []; let lo = 0, hi = rows.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid][0] <= now) lo = mid + 1; else hi = mid; } return lo ? rows[lo - 1][1] : null; };
    const Selection = dist('strategy/ContractSelection').default;
    Selection.prototype.getDirectionBySurplus = async function (_index, spot, step) {
        const ceStrike = Math.ceil(spot / step) * step, peStrike = Math.floor(spot / step) * step;
        const ce = surplusAt(`${ceStrike}CE`), pe = surplusAt(`${peStrike}PE`);
        return { side: ce === null || pe === null ? null : Selection.sideOfSurplus(ce, pe), ce, pe, ceStrike, peStrike, ceToken: '', peToken: '' };
    };
    let Strategy = dist(`strategy/${type}`).default;
    if (variant === 'SimpleDoubled') {
        const Module = require('module'), file = path.resolve('dist/strategy/SimpleContinuousStrategy.js');
        let hits = 0;
        const src = fs.readFileSync(file, 'utf8').replace(/qty: leg\.qty, same|contract\.token, leg\.qty,/g, (x) => { hits++; return x.replace('leg.qty', 'leg.qty * 2'); });
        if (hits !== 3) throw new Error(`expected 3 hedge quantity sites, found ${hits}`);
        const m = new Module(file); m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file)); m._compile(src, file);
        Strategy = m.exports.default;
    }
    const OrderClient = dist('processes/strategies/OrderClient').default;
    let instances = config.getInstances().filter((s) => s.type === type);
    if (variant) instances = [{ ...instances[0], broker: 'kite', maxInvestment: 200000, maxProfit: 1e9 }];
    if (process.env.INVEST) instances = [{ ...instances[0], broker: 'kite', maxInvestment: Number(process.env.INVEST) }];

    for (const inst of instances) {
        // broker is cleared so every instance takes the same (default) contract path; its own caps stay.
        const cfg = { ...inst, enabled: true, broker: undefined, ...(target ? { target: Number(target), stop: Number(stop), completeStop: Number(completeStop) } : {}) };
        const broker = inst.broker || 'kite';
        const mock = new utils.BacktestOrderClient(dir, 'call');
        const sells = new Map(), fills = [];
        const token = (tsym) => [...dir.values()].find((c) => c.tsym === tsym).token;
        const price = (tk) => mock.latestPrice.get(tk.slice(4));
        const fill = (tsym, tk, qty, px) => { mock.closeLeg(tk, px); return { tsym, token: tk, quantity: qty, price: px, lastTradePrice: px, action: 'Sell', status: 'COMPLETE', user: 'Backtest' }; };
        mock.getPCR = async () => { let v = null; for (const r of pcr) { if (r.at > now) break; v = r.v; } return v; };
        mock.chunkedSquareOffLimit = async (_u, p) => { sells.set(String(p.instrumentId), { tsym: p.tradingSymbol, qty: p.quantity, px: p.price }); return { quantity: p.quantity }; };
        mock.cancelRestingLimitSells = async (_u, p) => { sells.delete(token(p.tradingSymbol)); return { filledQty: 0, cancelFailed: false }; };
        mock.getPendingSells = async (_u, _b, tsym) => { const s = sells.get(token(tsym)); return s ? [{ quantity: s.qty }] : []; };
        mock.chunkedSquareOff = async (_u, p) => { const tk = token(p.tradingSymbol); sells.delete(tk); fills.push(fill(p.tradingSymbol, tk, p.quantity, price(tk))); return { quantity: p.quantity }; };
        OrderClient.instance = mock;
        now = nifty[0].ltt;
        const s = new Strategy('Backtest');
        s.enabled = true; s.stateLoaded = true; s.cfg = () => cfg;
        // MOCK_BROKER switches the live time gates off: restore them (entry window 10:00-15:00, events until 15:25).
        const hm = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
        s.isTimeInRange = () => hm() >= 600 && hm() < 900;
        const delivered = () => hm() >= 555 && hm() < 925;
        const stateFile = path.resolve(csv, `state-${broker}.json`);
        s.stateFile = () => stateFile;
        fs.rmSync(stateFile, { force: true });
        lines.length = 0;
        const cps = { '10:30': null, '11:00': null, '11:30': null }; let peakQ = 0; let i = 0, j = 0, peak = 0, k = 0, worst = { v: 0, at: '-' }, hit10k = '-';
        const unreal = () => [...mock.openTrades].reduce((a, [tk, e]) => a + (price(tk) - e.entryPrice) * e.quantity, 0);
        const realized = () => mock.closedTrades.reduce((a, c) => a + c.pnl, 0);
        while (i < nifty.length || j < options.length) {
            const n = nifty[i], o = options[j];
            if (o === undefined || (n !== undefined && n.ltt <= o.ltt)) {
                mock.currentTime = now = n.ltt; i++;
                if (delivered()) await s.processNiftyQuote({ ltp: n.ltp, token: 'NIFTY', ltt: n.ltt });
            } else {
                mock.currentTime = now = o.ltt; j++;
                const key = utils.contractKey(o.strike, o.optionType), c = dir.get(key);
                mock.latestPrice.set(key, o.ltp);
                const r = sells.get(c.token);
                if (r && o.ltp >= r.px) { sells.delete(c.token); await s.updateTrade(fill(r.tsym, c.token, r.qty, r.px)); }
                const q = { ltp: o.ltp, token: c.token, ltt: o.ltt };
                if (delivered() && s.canHandleOptionQuote(q)) await s.processOptionQuote(q);
            }
            while (fills.length) await s.updateTrade(fills.shift());
            await new Promise((res) => setImmediate(res));
            { const hhmm = t(now).slice(0, 5); for (const c of Object.keys(cps)) if (cps[c] === null && hhmm >= c && nifty[i - 1] && now >= nifty[i - 1].ltt) cps[c] = Math.round(realized() + unreal()); }
            peakQ = Math.max(peakQ, [...mock.openTrades.values()].reduce((a, e) => a + e.quantity, 0));
            if (++k % 20 === 0) {
                peak = Math.max(peak, [...mock.openTrades.values()].reduce((a, e) => a + e.entryPrice * e.quantity, 0));
                const v = realized() + unreal();
                if (v < worst.v) worst = { v, at: t(now) };
                if (v >= 10000 && hit10k === '-') hit10k = t(now);
            }
        }
        console.log(`\n=== ${broker}: maxInvestment ${cfg.maxInvestment} target ${cfg.target} stop ${cfg.stop} completeStop ${cfg.completeStop} ===`);
        mock.closedTrades.forEach((c, n) => console.log(`${String(n + 1).padStart(3)} ${c.tsym.slice(-6)} q=${String(c.quantity).padStart(4)} ${t(c.entryTime)} ${c.entryPrice.toFixed(2).padStart(7)} -> ${t(c.exitTime)} ${c.exitPrice.toFixed(2).padStart(7)} pnl=${Math.round(c.pnl)}`));
        for (const [tk, e] of mock.openTrades) console.log(`OPEN ${e.tsym.slice(-6)} q=${e.quantity} entry=${e.entryPrice.toFixed(2)} last=${price(tk)}`);
        console.log(`RESULT ${broker} closed=${mock.closedTrades.length} realized=${Math.round(realized())} open=${Math.round(unreal())} net=${Math.round(realized() + unreal())} peakInvested=${Math.round(peak)} worstNet=${Math.round(worst.v)}@${worst.at} first10k=${hit10k} peakQty=${peakQ} at1030=${cps['10:30']} at1100=${cps['11:00']} at1130=${cps['11:30']} lastTick=${t(now)}`);
        fs.writeFileSync(path.join(csv, `${variant || broker}.log`), lines.join('\n'));
        fs.rmSync(stateFile, { force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
