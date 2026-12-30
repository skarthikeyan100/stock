// Streaming backtest engine for LimitEntryStrategy subclasses (and, via setup, RuleBasedStrategy) on NIFTY options: every variant runs side by side in one pass over a backup day.
// The CSVs are read once, line by line. Each variant has its own userId, orders and positions; the market data is shared.
// Fill model: limit buy fills on a later tick at or below it, resting sell at its limit, market closes at the last price; no slippage or charges.
// Require it from a script that runs in a directory holding dist/ and config.yml, with MOCK_BROKER=true, no network (see ema-variants-backtest.sh).
const fs = require('fs'), path = require('path');
const dist = (m) => require(path.resolve('dist', m));
const U = dist('tools/backtestCsvUtils');
const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [fakeNow])); }
    static now() { return fakeNow; }
}

// Rows of a CSV, read in 1 MB pieces so a day is never held in memory.
function* lines(file) {
    const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(1 << 20);
    let rest = '', n;
    try {
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
            const parts = (rest + buf.toString('latin1', 0, n)).split('\n');
            rest = parts.pop();
            yield* parts;
        }
        if (rest) yield rest;
    } finally { fs.closeSync(fd); }
}

// NIFTY rows of a backup CSV as ticks. No field holds a comma, so a plain split is enough.
function* niftyRows(file) {
    let col = null;
    for (const line of lines(file)) {
        if (col && !line.includes('"NIFTY"')) continue;
        const f = line.trim().split(',').map((x) => (x[0] === '"' ? x.slice(1, -1) : x));
        if (!col) { col = Object.fromEntries(f.map((name, i) => [name, i])); continue; }
        if (f[col.index] !== 'NIFTY') continue;
        const t = { ltp: Number(f[col.ltp]), ltt: Number(f[col.ltt]) * 1000 };
        if (col.strike !== undefined) { t.strike = Number(f[col.strike]); t.optionType = f[col.optionType]; t.tsym = f[col.tsym]; }
        if (col.tbq !== undefined && f[col.tbq] && f[col.tsq]) { t.tbq = Number(f[col.tbq]); t.tsq = Number(f[col.tsq]); }
        yield t;
    }
}

// The files are nearly in time order (a few rows 1 s late): hold rows back HOLD_MS and release them sorted, file order on a tie.
const HOLD_MS = 60000;
function* inTimeOrder(rows, file) {
    let pending = [], head = 0, newest = 0, released = 0;
    for (const t of rows) {
        if (t.ltt < released) throw new Error(`${file}: a row is more than ${HOLD_MS / 1000}s out of order`);
        let i = pending.length;
        while (i > head && pending[i - 1].ltt > t.ltt) i--;
        if (i === pending.length) pending.push(t); else pending.splice(i, 0, t);
        newest = Math.max(newest, t.ltt);
        while (head < pending.length && pending[head].ltt <= newest - HOLD_MS) { released = pending[head].ltt; yield pending[head++]; }
        if (head > 4096) { pending = pending.slice(head); head = 0; }
    }
    while (head < pending.length) yield pending[head++];
}

// opts: day, niftyFile, optionFile, strategyType (the config.yml block's type), Strategy (its class), variants.
// Each variant: { userId, overrides (config keys), setup?(strategy, { contractOf }) }. Returns { from, to, variants: [{ day, trades, alerts }] },
// or null when a file has no NIFTY tick.
async function runDay({ day, niftyFile, optionFile, strategyType, Strategy, variants }) {
    const niftyIt = inTimeOrder(niftyRows(niftyFile), niftyFile), optionIt = inTimeOrder(niftyRows(optionFile), optionFile);
    let n = niftyIt.next().value, o = optionIt.next().value;
    if (!n || !o) return null;
    const first = n.ltt;
    let last = n.ltt;
    fakeNow = n.ltt - 1000;
    global.Date = FakeDate;
    const configService = dist('prism/ConfigService').default;
    const { settingFor } = dist('prism/configVocabulary');
    const ReplayCandles = dist('tools/ReplayCandles').default;
    const config = configService.getConfig();
    const block = config.strategies.find((s) => s.type === strategyType);

    // MOCK_BROKER bypasses settings.entryStartTime; apply it as live would.
    const start = String(config.settings.entryStartTime || '09:15');
    const [startHour, startMinute] = start.split(':').map(Number);
    dist('util/entryStart').isBeforeEntryStart = () => { const d = new FakeDate(); return d.getHours() * 60 + d.getMinutes() < startHour * 60 + startMinute; };

    // Market data, shared by every variant. A contract is known from its first tick on.
    const latest = new Map(), dirMap = new Map(), byTsym = new Map();
    const price = (token) => latest.get(token.slice(4));
    const users = new Map();
    let seq = 0;

    const sell = async (ctx, tsym, qty, px, why) => {
        const h = ctx.held.get(tsym);
        if (!h) throw new Error(`nothing held of ${tsym}`);
        const q = Math.min(qty, h.qty);
        ctx.trades.push({ tsym, entryAt: h.at, exitAt: fakeNow, entry: h.avg, exit: px, qty: q, pnl: (px - h.avg) * q, why });
        h.qty -= q;
        if (h.qty === 0) ctx.held.delete(tsym);
        await ctx.strategy.updateTrade({ tsym, broker: ctx.broker, action: 'Sell', quantity: q, price: px, brokerOrderId: `S${++seq}` });
    };
    const cancel = (book, tsym) => { for (const [id, x] of book) if (x.tsym === tsym) book.delete(id); return { filledQty: 0, cancelFailed: false }; };
    // One client for all variants; every call carries the strategy's userId, which picks that variant's books.
    const client = {
        getPCR: async () => null,
        resolveOptionContract: async (_u, p) => {
            const c = dirMap.get(U.contractKey(p.strike, p.right));
            if (!c) throw new Error(`no ticks for ${p.strike}${p.right}`);
            return c;
        },
        getOrderPrice: async (_u, p) => ({ price: price(p.token) }),
        getOptionLtp: async (_u, p) => price(p.token),
        placeLimitBuyBare: async (u, tsym, token, qty, limit) => { const orderId = `B${++seq}`; users.get(u).buys.set(orderId, { tsym, token, qty, limit }); return { orderId }; },
        brokerPlaceLimitSellBare: async (u, p) => { const orderId = `L${++seq}`; users.get(u).sells.set(orderId, { tsym: p.tradingSymbol, qty: p.quantity, limit: p.price }); return { orderId }; },
        attachProtection: async () => { throw new Error('no broker-side protection in the backtest'); },
        cancelProtection: async () => ({}),
        cancelRestingLimitBuys: async (u, p) => cancel(users.get(u).buys, p.tradingSymbol),
        cancelRestingLimitSells: async (u, p) => cancel(users.get(u).sells, p.tradingSymbol),
        chunkedSquareOff: async (u, p) => { const ctx = users.get(u); await sell(ctx, p.tradingSymbol, p.quantity, price(byTsym.get(p.tradingSymbol).token), ctx.closeWhy.get(p.tradingSymbol) || 'market close'); return { quantity: p.quantity }; },
        stats: async () => ({}),
        // For a strategy that holds its own positions (variant.holdsOwn): a buy that fills at once at the last price, and what is held / resting.
        buyContractBare: async (u, tsym, token, qty) => {
            const ctx = users.get(u), px = price(token);
            const h = ctx.held.get(tsym) || { qty: 0, avg: 0, token, at: fakeNow };
            h.avg = (h.avg * h.qty + px * qty) / (h.qty + qty); h.qty += qty;
            ctx.held.set(tsym, h);
            return { tsym, quantity: qty, price: px };
        },
        getPendingSells: async (u, _b, tsym) => [...users.get(u).sells.values()].filter((x) => x.tsym === tsym).map((x) => ({ quantity: x.qty, price: x.limit })),
        getPendingBuys: async () => [],
    };
    client.getOpenTrades = async (u) => { const ctx = users.get(u); return ctx.holdsOwn ? [...ctx.held].map(([tsym, h]) => ({ tsym, broker: ctx.broker, quantity: h.qty, price: h.avg })) : []; };
    dist('processes/strategies/OrderClient').default.getInstance = () => client;
    const router = dist('processes/strategies/tokenRouter');
    router.watchTokenOnSource = () => {}; router.unwatchTokenOnSource = () => {};
    dist('strategy/globalMaxProfitLatch').isGlobalMaxProfitLatched = async () => false;
    const Log = dist('util/Log').default;
    Log.log = (...a) => {
        const m = a.map((x) => (x instanceof Error ? x.message : typeof x === 'object' ? JSON.stringify(x) : x)).join(' ');
        if (!m.includes('ALERT')) return;
        for (const [u, ctx] of users) if (m.includes(`:${u}]`)) ctx.alerts.push(`${new FakeDate().toTimeString().slice(0, 8)} ${m}`);
    };

    Strategy.processStartedAt = require('moment')();
    const all = variants.map((variant) => {
        const userId = variant.userId;
        const cfg = { ...block, userId, enabled: true, ...variant.overrides };
        const broker = String((cfg.brokers && cfg.brokers[0]) || 'kite');
        cfg.brokers = [broker];
        const strategy = new Strategy(userId);
        const rc = new ReplayCandles();
        strategy.candleSource = rc;
        const handle = strategy.processNiftyQuote.bind(strategy);
        strategy.processNiftyQuote = (q) => { rc.record(Number(q.ltp), Number(q.ltt)); return handle(q); };
        strategy.enabled = true; strategy.stateLoaded = true;
        strategy.cfg = () => cfg;
        strategy.setting = (key) => settingFor(cfg, config.settings, key);
        const stateFile = path.resolve(`.${userId}.backtest.json`);
        strategy.stateFile = () => stateFile;
        fs.rmSync(stateFile, { force: true });
        const ctx = { strategy, broker, stateFile, buys: new Map(), sells: new Map(), held: new Map(), closeWhy: new Map(), trades: [], alerts: [] };
        // A stop loss and a signal exit both go out as the same market close: remember why the strategy asked for it.
        if (strategy.closeLeg) {
            const closeLeg = strategy.closeLeg.bind(strategy);
            strategy.closeLeg = (leg, why) => { ctx.closeWhy.set(leg.tsym, why); return closeLeg(leg, why); };
        }
        // contractAt / price / sell: for a strategy whose orders do not go through the mock client (RuleBasedStrategy).
        if (variant.setup) variant.setup(strategy, {
            contractOf: (tsym) => byTsym.get(tsym), contractAt: (strike, right) => dirMap.get(U.contractKey(strike, right)),
            price, ctx, sell: (tsym, qty, px, why) => sell(ctx, tsym, qty, px, why),
        });
        ctx.holdsOwn = !!variant.holdsOwn;
        users.set(userId, ctx);
        // extraBooks: further order user ids of the same strategy (suffixes), each with its own orders, positions and trades.
        ctx.extra = (variant.extraBooks || []).map((suffix) => {
            const book = { ...ctx, suffix, buys: new Map(), sells: new Map(), held: new Map(), closeWhy: new Map(), trades: [] };
            users.set(userId + suffix, book);
            return book;
        });
        return ctx;
    });
    const books = all.flatMap((ctx) => [ctx, ...ctx.extra]);

    while (n || o) {
        if (!o || (n && n.ltt <= o.ltt)) {
            const tick = n;
            n = niftyIt.next().value;
            fakeNow = last = tick.ltt;
            for (const ctx of all) {
                await ctx.strategy.processNiftyQuote({ ltp: tick.ltp, token: 'NIFTY', ltt: String(tick.ltt / 1000), prevClose: tick.ltp });
                await ctx.strategy.scalpWork; // work a strategy started without awaiting it
            }
            continue;
        }
        const tick = o;
        o = optionIt.next().value;
        fakeNow = tick.ltt;
        const key = U.contractKey(tick.strike, tick.optionType);
        let c = dirMap.get(key);
        if (!c) {
            c = { token: `OPT_${key}`, tsym: tick.tsym, strike: tick.strike, optionType: tick.optionType, exchange: 'NFO' };
            dirMap.set(key, c);
            byTsym.set(c.tsym, c);
        }
        if (c.tsym !== tick.tsym) continue;
        if (tick.ltp > 0) latest.set(key, tick.ltp);
        for (const ctx of books) {
            for (const [id, b] of ctx.buys) {
                if (b.token !== c.token || !(tick.ltp > 0 && tick.ltp <= b.limit)) continue;
                ctx.buys.delete(id);
                const h = ctx.held.get(b.tsym) || { qty: 0, avg: 0, token: b.token, at: fakeNow };
                h.avg = (h.avg * h.qty + b.limit * b.qty) / (h.qty + b.qty); h.qty += b.qty;
                ctx.held.set(b.tsym, h);
                await ctx.strategy.updateTrade({ tsym: b.tsym, broker: ctx.broker, action: 'Buy', quantity: b.qty, price: b.limit, brokerOrderId: id });
            }
            for (const [id, s] of ctx.sells) {
                if (s.tsym !== c.tsym || !(tick.ltp >= s.limit)) continue;
                ctx.sells.delete(id);
                const h = ctx.held.get(s.tsym);
                if (h) { ctx.trades.push({ tsym: s.tsym, entryAt: h.at, exitAt: fakeNow, entry: h.avg, exit: s.limit, qty: s.qty, pnl: (s.limit - h.avg) * s.qty, why: 'target' }); h.qty -= s.qty; if (h.qty <= 0) ctx.held.delete(s.tsym); }
                await ctx.strategy.updateTrade({ tsym: s.tsym, broker: ctx.broker, action: 'Sell', quantity: s.qty, price: s.limit, brokerOrderId: id });
            }
            const quote = { token: c.token, ltp: tick.ltp, ltt: String(tick.ltt / 1000), tbq: tick.tbq, tsq: tick.tsq };
            if (!ctx.suffix && ctx.strategy.canHandleOptionQuote(quote)) await ctx.strategy.processOptionQuote(quote);
        }
    }
    // Anything still held when the stored ticks end is closed at its last price.
    for (const ctx of books) {
        for (const t of [...ctx.held.keys()]) { const h = ctx.held.get(t); ctx.sells.clear(); await sell(ctx, t, h.qty, price(h.token), 'end of data'); }
        fs.rmSync(ctx.stateFile, { force: true });
    }
    global.Date = RealDate;
    return { from: first, to: last, variants: all.map((ctx) => ({ day, trades: ctx.trades, alerts: ctx.alerts, extra: ctx.extra.map((b) => b.trades) })) };
}

module.exports = { runDay };
