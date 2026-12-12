const BROKERS = []; // brokers to place orders on - any of: 'kite', 'breeze', 'ant', 'prism'. Empty array = place NO orders.
// momentum-amo.js - weekly momentum orders, started in the background by scripts/login.sh after a successful login.
//
//   Monday (before the 09:15 open): rank the Nifty 100 by the return of the previous TWO completed weeks (first Open of the earlier week ->
//     last Close of the later week), take the top 5 and spend Rs 1,00,000 per broker on them REVERSE-weighted (the strongest pick gets the
//     smallest share), as BUY AMO (after-market) delivery orders, so they fill at the open.
//   Friday: at 15:00 IST sell what Monday bought (market, delivery). Waits until 15:00 if started earlier; skipped after 15:25.
//   Any other day: does nothing.
// Same rules as ~/tools/momentum_weekly.py --lookback 2 --weighting reverse (backtest). No fees/slippage modelled.
// Orders go to the brokers in BROKERS only (buys and sells). data/momentum-amo/positions.json records what Monday bought, so a second login
// the same Monday places nothing twice and Friday knows its quantities.
//
// Usage: node scripts/momentum-amo.js [--dry-run]     (--dry-run: print the orders, place none)
// Needs the project built (npx tsc) because it places orders through dist/. Test-only override: MOMENTUM_AMO_NOW=<ISO time with offset>.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BUDGET_PER_BROKER = 100000; // Rs per broker per week (5 stocks x Rs 20,000)
const TOP_N = 5;
const LEDGER = path.join(ROOT, 'data/momentum-amo/positions.json');
const SYMBOLS_CSV = path.join(ROOT, 'data/momentum-amo/nifty100.csv');
const LOG_FILE = path.join(ROOT, 'logs/momentum-amo.log');
const DRY = process.argv.includes('--dry-run');
const VALID = ['kite', 'breeze', 'ant', 'prism'];

const now = () => (process.env.MOMENTUM_AMO_NOW ? new Date(process.env.MOMENTUM_AMO_NOW) : new Date());
function ist(d) { // IST wall-clock fields of a Date
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(d).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: p.weekday };
}
function log(msg) {
    const line = `${new Date().toISOString()} [momentum-amo]${DRY ? ' [dry-run]' : ''} ${msg}`;
    console.log(line);
    try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); fs.appendFileSync(LOG_FILE, line + '\n'); } catch (_) { /* console only */ }
}
const addDays = (ymd, n) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = (ymd) => { const d = new Date(`${ymd}T00:00:00Z`); return addDays(ymd, -((d.getUTCDay() + 6) % 7)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readLedger() { try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch (_) { return {}; } }
function writeLedger(l) { fs.mkdirSync(path.dirname(LEDGER), { recursive: true }); fs.writeFileSync(LEDGER, JSON.stringify(l, null, 2)); }

// ---- ranking -------------------------------------------------------------------------------------------------------------------
async function dailyBars(symbol) { // [{date, open, close}] from Yahoo, IST dates
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol + '.NS')}?range=2mo&interval=1d`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`Yahoo ${symbol}: HTTP ${res.status}`);
    const r = (await res.json())?.chart?.result?.[0];
    if (!r?.timestamp) throw new Error(`Yahoo ${symbol}: no data`);
    const q = r.indicators.quote[0], off = r.meta.gmtoffset || 19800;
    return r.timestamp.map((t, i) => ({ date: new Date((t + off) * 1000).toISOString().slice(0, 10), open: q.open[i], close: q.close[i] }))
        .filter((b) => b.open > 0 && b.close > 0);
}

async function rank(today) {
    const thisMonday = mondayOf(today), wkA = addDays(thisMonday, -14), wkB = addDays(thisMonday, -7);
    const symbols = fs.readFileSync(SYMBOLS_CSV, 'utf8').trim().split('\n').slice(1).map((l) => l.split(',')[2].trim());
    const rows = [];
    for (const s of symbols) {
        try {
            const bars = (await dailyBars(s)).filter((b) => b.date < thisMonday);
            const a = bars.filter((b) => mondayOf(b.date) === wkA), b = bars.filter((x) => mondayOf(x.date) === wkB);
            if (a.length && b.length) rows.push({ symbol: s, ret: b[b.length - 1].close / a[0].open - 1, price: b[b.length - 1].close });
        } catch (e) { log(`skip ${s}: ${e.message}`); }
        await sleep(250);
    }
    if (rows.length < TOP_N) throw new Error(`only ${rows.length} symbols had data - not placing anything`);
    const top = rows.sort((x, y) => y.ret - x.ret).slice(0, TOP_N); // strongest first
    const pos = top.map((t) => Math.max(t.ret, 0)), sum = pos.reduce((x, y) => x + y, 0);
    const w = (sum > 0 ? pos.map((p) => p / sum) : top.map(() => 1 / TOP_N)).reverse(); // reverse: strongest gets the smallest weight
    return top.map((t, i) => ({ symbol: t.symbol, ret: t.ret, weight: w[i], price: t.price, qty: Math.floor((BUDGET_PER_BROKER * w[i]) / t.price) }));
}

// ---- flows ---------------------------------------------------------------------------------------------------------------------
let failures = 0;
async function place(broker, order) {
    if (DRY) { log(`${broker}: would ${order.side} ${order.qty} ${order.symbol}${order.amo ? ' AMO' : ''} (market, delivery)`); return `dry-${broker}`; }
    return require('../dist/momentum/equityDelivery').placeEquityDelivery(broker, order);
}

async function buyFlow(t) {
    if (t.minutes >= 9 * 60 + 15) { log(`Monday ${t.date}: the market is already open - AMO orders are only accepted before 09:15, nothing placed`); return; }
    const week = mondayOf(t.date), ledger = readLedger(), rec = (ledger[week] = ledger[week] || { week, picks: null, brokers: {} });
    const todo = BROKERS.filter((b) => !(rec.brokers[b] && rec.brokers[b].buys && rec.brokers[b].buys.length));
    for (const b of BROKERS) if (!todo.includes(b)) log(`${b}: already bought for week ${week} - skipped`);
    if (!todo.length) return;
    const picks = rec.picks || (await rank(t.date));
    log('picks (strongest first): ' + picks.map((p) => `${p.symbol} ${(p.ret * 100).toFixed(2)}% w=${(p.weight * 100).toFixed(1)}% qty=${p.qty}@${p.price.toFixed(2)}`).join(' | '));
    for (const b of todo) {
        const buys = [];
        for (const p of picks) {
            if (p.qty < 1) { log(`${b}: ${p.symbol} qty 0 (price ${p.price} above its share of the budget) - skipped`); continue; }
            try { buys.push({ symbol: p.symbol, qty: p.qty, orderId: await place(b, { symbol: p.symbol, qty: p.qty, side: 'BUY', amo: true }), sold: false }); log(`${b}: BUY AMO ${p.qty} ${p.symbol} placed`); }
            catch (e) { failures++; log(`${b}: BUY ${p.symbol} FAILED - ${e.message}`); }
        }
        if (!DRY) { rec.picks = picks; rec.brokers[b] = { buys }; writeLedger(ledger); }
    }
}

async function sellFlow(t) {
    const week = mondayOf(t.date), rec = readLedger()[week];
    if (!rec) { log(`Friday ${t.date}: no purchases recorded for week ${week} - nothing to sell`); return; }
    if (t.minutes >= 15 * 60 + 25) { log(`Friday ${t.date}: after 15:25 - too late to sell, nothing placed`); return; }
    if (t.minutes < 15 * 60) { const wait = (15 * 60 - t.minutes) * 60000; log(`waiting ${Math.round(wait / 60000)} min until 15:00 IST to sell`); if (!DRY && !process.env.MOMENTUM_AMO_NOW) await sleep(wait); }
    const ledger = readLedger(), r = ledger[week];
    for (const b of BROKERS) for (const buy of (r.brokers[b]?.buys || [])) {
        if (buy.sold) continue;
        try { await place(b, { symbol: buy.symbol, qty: buy.qty, side: 'SELL', amo: false }); buy.sold = true; log(`${b}: SELL ${buy.qty} ${buy.symbol} placed`); }
        catch (e) { failures++; log(`${b}: SELL ${buy.symbol} FAILED - ${e.message}`); }
        if (!DRY) writeLedger(ledger);
    }
}

async function main() {
    if (!BROKERS.length) { log('no brokers selected (BROKERS is empty) - no orders'); return; }
    const bad = BROKERS.filter((b) => !VALID.includes(b));
    if (bad.length) throw new Error(`unknown broker(s) in BROKERS: ${bad.join(', ')} (use: ${VALID.join(', ')})`);
    const t = ist(now());
    if (t.weekday === 'Mon') await buyFlow(t);
    else if (t.weekday === 'Fri') await sellFlow(t);
    else log(`${t.weekday} ${t.date}: no orders on this weekday (buys Monday, sells Friday)`);
}

main().then(() => process.exit(failures ? 1 : 0)).catch((e) => { log(`ERROR ${e.stack || e.message}`); process.exit(1); });
