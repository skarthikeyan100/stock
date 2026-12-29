// BACKTEST ONLY: the real ExpiryStrategy (NIFTY block) with target 15, stop 10, the order-book surplus alone as the signal (no PCR) and no hard
// (complete) stop: a leg at -10 is sold only when the surplus favours the other side. Production code is not touched. Run by expiry-surplus-backtest.sh.
const fs = require('fs'), path = require('path');
const { runDay } = require('./streaming-backtest');
const dist = (m) => require(path.resolve('dist', m));

const TARGET = 15, STOP = 10;

(async () => {
    const [backups, ...only] = process.argv.slice(2);
    const Strategy = dist('strategy/ExpiryStrategy').default;
    const days = fs.readdirSync(backups).filter((d) => fs.existsSync(path.join(backups, d, 'csv/OptionQuote.csv')) && (!only.length || only.includes(d))).sort();
    const rows = [];
    for (const day of days) {
        const csv = (f) => path.join(backups, day, 'csv', f);
        let peak = 0, open = null;
        const setup = (s, { ctx }) => {
            const depth = new Map();
            // Depth of every contract is kept, not only of the ones the strategy follows.
            const canHandle = s.canHandleOptionQuote.bind(s);
            s.canHandleOptionQuote = (q) => { if (q.tbq !== undefined) depth.set(q.token, { tbq: q.tbq, tsq: q.tsq }); return canHandle(q); };
            s.momentum.readDepth = async (_s, tokens) => (tokens.every((t) => depth.has(t)) ? new Map(tokens.map((t) => [t, depth.get(t)])) : null);
            s.readSignal = async () => {
                const book = await s.selection.getDirectionBySurplus('NIFTY', s.underlyingLtp, 50, s.skipNearestExpiryDay()).catch(() => null);
                return { side: book?.side ?? null, text: `surplus CE ${book?.ce ?? 'n/a'} PE ${book?.pe ?? 'n/a'}` };
            };
            s.hardStop = () => 0.05; // no complete stop
            s.isTimeInRange = () => { const h = new Date().getHours(); return h >= 10 && h < 15; };
            dist('strategy/globalMaxProfitLatch').isGlobalMaxProfitLatched = async () => ctx.trades.reduce((a, t) => a + t.pnl, 0) >= Number(s.cfg().maxProfit);
            // The stop check is started without being awaited: let it finish before the next tick.
            const onOption = s.processOptionQuote.bind(s);
            s.processOptionQuote = async (q) => {
                await onOption(q);
                await new Promise((r) => setImmediate(r));
                peak = Math.max(peak, [...ctx.held.values()].reduce((a, h) => a + h.qty * h.avg, 0));
            };
        };
        const res = await runDay({ day, niftyFile: csv('Quote.csv'), optionFile: csv('OptionQuote.csv'), strategyType: 'ExpiryStrategy', Strategy,
            variants: [{ userId: 'Expiry-Surplus', overrides: { target: TARGET, completeStop: STOP, brokers: ['breeze'] }, setup }] });
        if (!res) continue;
        const { trades, alerts } = res.variants[0];
        const sum = (list) => Math.round(list.reduce((a, t) => a + t.pnl, 0));
        const by = ['target', 'stop', 'end of data'].map((w) => { const l = trades.filter((t) => t.why === w); return `${w} ${l.length} (${sum(l)})`; }).join(', ');
        const other = trades.filter((t) => !['target', 'stop', 'end of data'].includes(t.why));
        rows.push({ day, net: sum(trades), trades, peak });
        console.log(`${day} net ${sum(trades)} | ${trades.length} trades: ${by}${other.length ? `, other ${other.length} (${sum(other)})` : ''} | peak capital ${Math.round(peak)}`);
        if (only.length) {
            for (const t of trades) console.log(`  ${new Date(t.entryAt).toTimeString().slice(0, 8)}-${new Date(t.exitAt).toTimeString().slice(0, 8)} ${t.tsym} ${t.qty} @ ${t.entry.toFixed(2)} -> ${t.exit.toFixed(2)} ${t.why} ${Math.round(t.pnl)}`);
            for (const a of alerts.slice(0, 10)) console.log(`  ${a}`);
        }
    }
    const nets = rows.map((r) => r.net), all = rows.flatMap((r) => r.trades);
    console.log(`\nTOTAL net ${nets.reduce((a, b) => a + b, 0)} over ${rows.length} days, winning ${nets.filter((n) => n > 0).length}, losing ${nets.filter((n) => n < 0).length}, best day ${Math.max(...nets)}, worst day ${Math.min(...nets)}, trades ${all.length}, worst trade ${Math.round(Math.min(0, ...all.map((t) => t.pnl)))}, worst points ${Math.min(0, ...all.map((t) => t.exit - t.entry)).toFixed(2)}, peak capital ${Math.round(Math.max(...rows.map((r) => r.peak)))}`);
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
