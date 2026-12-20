// Replays one day (or section) through the real HourlyStrategy with a mock broker (one broker: kite).
// Usage (after `npx tsc`, no network so live Mongo/sockets cannot be touched):
//   MOCK_BROKER=true unshare -rn node scripts/claude/section-hourly-backtest.js <csvDir> [--verbose] [--nearest]
// Fill model: entry fills at once at the LTP of the entry strike (the live ATM-shifted-OTM rule, nearest expiry); the resting
// target sell fills at its limit on a tick at or above it; stop / EOD closes sell at the LTP. No slippage or charges.
const fs = require('fs'), path = require('path');
const { parse } = require('csv-parse/sync');
const dist = (m) => require(path.resolve(__dirname, '../../dist', m));
const csv = process.argv[2];
const VERBOSE = process.argv.includes('--verbose');

const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [fakeNow])); }
    static now() { return fakeNow; }
}
const read = (f) => parse(fs.readFileSync(path.join(csv, f), 'utf8'), { columns: true, skip_empty_lines: true });
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const expiryOf = (tsym) => {
    const m = /^NIFTY(\d{2})([A-Z]{3})(\d{2})/.exec(tsym);
    return m ? RealDate.UTC(2000 + Number(m[3]), MONTHS.indexOf(m[2]), Number(m[1])) : NaN;
};

async function main() {
    const nifty = read('Quote.csv').filter((r) => r.index === 'NIFTY').map((r) => ({ ltp: Number(r.ltp), at: Number(r.ltt) * 1000 })).sort((a, b) => a.at - b.at);
    const rows = read('OptionQuote.csv').filter((r) => r.index === 'NIFTY');
    const expiry = Math.min(...[...new Set(rows.map((r) => r.tsym))].map(expiryOf).filter((e) => !Number.isNaN(e)));
    const options = rows.filter((r) => expiryOf(r.tsym) === expiry && Number(r.ltp) > 0)
        .map((r) => ({ key: `${r.strike}_${r.optionType}`, tsym: r.tsym, ltp: Number(r.ltp), at: Number(r.ltt) * 1000 }))
        .sort((a, b) => a.at - b.at);

    fakeNow = nifty[0].at - 1000;
    global.Date = FakeDate;
    dist('tools/mongo').default.getInstance = () => null;
    const { otmSteps, shiftedStrike, tradingDaysToExpiry } = dist('util/expiryOffset');
    const config = dist('prism/ConfigService').default.getConfig();
    const block = config.strategies.find((s) => s.type === 'HourlyStrategy');
    const cfg = { ...block, userId: 'Hourly-Backtest', enabled: true, brokers: ['kite'] };
    const Strategy = dist('strategy/HourlyStrategy').default;
    const strategy = new Strategy(cfg.userId);
    strategy.enabled = true;
    strategy.cfg = () => cfg;

    const latest = new Map(), tsymKey = new Map(), sells = new Map(), held = new Map(), trades = [];
    let realized = 0, seq = 0, capital = 0, skipped = 0;
    const at = () => new FakeDate().toTimeString().slice(0, 8);
    const sell = (tsym, qty, px, why) => {
        const h = held.get(tsym);
        if (!h) throw new Error(`nothing held of ${tsym}`);
        const pnl = (px - h.avg) * qty;
        realized += pnl;
        trades.push(`${h.at} buy ${tsym} @ ${h.avg} -> ${at()} ${why} @ ${px} pnl=${pnl.toFixed(0)}`);
        held.delete(tsym);
    };
    const client = {
        chunkedBuyIndex: async (_u, p) => {
            const atm = Math.round(p.niftyLtp / 50) * 50;
            const side = p.right === 'call' || p.right === 'CE' ? 'CE' : p.right === 'put' || p.right === 'PE' ? 'PE' : null;
            if (!side) throw new Error(`unknown right ${p.right}`);
            const strike = shiftedStrike(atm, side, 50, otmSteps(tradingDaysToExpiry(expiry)));
            let used = strike;
            // --nearest (what-if): the stored data holds only some strikes; buy the priced strike closest to the live rule's one.
            if (process.argv.includes('--nearest') && !latest.has(`${used}_${side}`)) used = [...latest.keys()].filter((k) => k.endsWith(`_${side}`)).map((k) => parseInt(k)).sort((a, b) => Math.abs(a - strike) - Math.abs(b - strike))[0];
            const q = latest.get(`${used}_${side}`);
            if (!q) { skipped++; throw new Error(`no ticks for ${strike}${side}`); }
            held.set(q.tsym, { avg: q.ltp, qty: p.quantity, at: at() });
            capital = Math.max(capital, q.ltp * p.quantity);
            return { tsym: q.tsym, token: `${used}_${side}`, avgPrice: q.ltp, quantity: p.quantity };
        },
        chunkedSquareOffLimit: async (_u, p) => { sells.set(`L${++seq}`, { tsym: p.tradingSymbol, qty: p.quantity, limit: p.price }); },
        cancelRestingLimitSells: async (_u, p) => { for (const [id, s] of sells) if (s.tsym === p.tradingSymbol) sells.delete(id); return { filledQty: 0, cancelFailed: false }; },
        chunkedSquareOff: async (_u, p) => {
            const px = latest.get(tsymKey.get(p.tradingSymbol)).ltp;
            sell(p.tradingSymbol, p.quantity, px, 'stop/EOD');
            return { avgPrice: px, quantity: p.quantity };
        },
    };
    dist('processes/strategies/OrderClient').default.getInstance = () => client;
    const Log = dist('util/Log').default;
    Log.log = (...a) => { if (VERBOSE) console.error(at(), ...a.map((x) => (x instanceof Error ? x.message : x))); };

    let i = 0, j = 0;
    while (i < nifty.length || j < options.length) {
        const n = nifty[i], o = options[j];
        if (o === undefined || (n !== undefined && n.at <= o.at)) {
            fakeNow = n.at;
            await strategy.processNiftyQuote({ ltp: n.ltp, token: 'NIFTY', ltt: String(n.at / 1000), prevClose: n.ltp });
            await new Promise(setImmediate); // let a fired-and-forgotten stop close finish before the next tick
            i++;
            continue;
        }
        j++;
        fakeNow = o.at;
        latest.set(o.key, o);
        tsymKey.set(o.tsym, o.key);
        for (const [id, s] of sells) {
            if (s.tsym !== o.tsym || o.ltp < s.limit) continue;
            sells.delete(id);
            sell(s.tsym, s.qty, s.limit, 'target');
            await strategy.updateTrade({ tsym: s.tsym, broker: 'kite', action: 'Sell', quantity: s.qty, price: s.limit, brokerOrderId: id });
        }
    }
    let unrealized = 0;
    for (const [tsym, h] of held) unrealized += (latest.get(tsymKey.get(tsym)).ltp - h.avg) * h.qty;
    for (const t of trades) console.log(t);
    console.log(`RESULT net=${(realized + unrealized).toFixed(2)} trades=${trades.length + held.size} capital=${Math.round(capital)} skipped=${skipped}`);
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
