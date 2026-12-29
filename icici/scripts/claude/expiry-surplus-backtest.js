// BACKTEST ONLY: the real ExpiryStrategy (NIFTY block) with target 15, stop 10, the order-book surplus alone as the signal (no PCR) and no hard
// (complete) stop: a leg at -10 is sold only when the surplus favours the other side. Production code is not touched. Run by expiry-surplus-backtest.sh.
// BACKTEST ONLY: plain buy and sell on the order-book surplus. Buy the favoured side (ATM, limit at LTP), sell at +15 (resting limit) or at -10
// (market), then start again from the signal; no more buys that day after 2 losing trades. No PCR, hedge, averaging or re-buy at the old price. Run by expiry-surplus-backtest.sh.
// Amount, maxProfit and the unfilled-buy limits (driftPoints, 5 minutes) come from the Expiry-NIFTY block. Production code is not touched.
const fs = require('fs'), path = require('path');
const { runDay } = require('./streaming-backtest');
const dist = (m) => require(path.resolve('dist', m));

const TARGET = 15, STOP = 10, SIGNAL_MS = 15000, ENTRY_MS = 5 * 60000, LOT = 65, MAX_LOSS_TRADES = 2;

class BuySell {
    constructor(userId) {
        this.userId = userId;
        this.ltp = new Map(); this.depth = new Map(); this.signalAt = 0;
        this.buy = null; this.leg = null; this.peak = 0; this.dayPnl = 0; this.legPnl = 0; this.losses = 0; this.skipped = 0;
    }
    get client() { return dist('processes/strategies/OrderClient').default.getInstance(); }
    inWindow() { const h = new Date().getHours(); return h >= 10 && h < 15; }
    canHandleOptionQuote() { return true; }
    async processNiftyQuote(q) { this.spot = Number(q.ltp); await this.act(); }
    async processOptionQuote(q) {
        if (q.ltp > 0) this.ltp.set(q.token, q.ltp);
        if (q.tbq !== undefined) this.depth.set(q.token, q.tbq - q.tsq);
        await this.act();
    }
    contract(strike, right) { return this.client.resolveOptionContract(this.userId, { strike, right }).catch(() => null); }

    // The larger positive tbq - tsq of the CE above / PE below spot; null = neither.
    async signal() {
        const c = await this.contract(Math.ceil(this.spot / 50) * 50, 'CE'), p = await this.contract(Math.floor(this.spot / 50) * 50, 'PE');
        const ce = c && this.depth.get(c.token), pe = p && this.depth.get(p.token);
        if (ce === undefined || ce === null || pe === undefined || pe === null) return null;
        return ce > pe && ce > 0 ? 'CE' : pe > ce && pe > 0 ? 'PE' : null;
    }

    async act() {
        if (this.closing || !(this.spot > 0)) return;
        const leg = this.leg;
        if (leg) {
            if (this.ltp.get(leg.c.token) <= leg.entry - STOP) {
                this.closing = true;
                this.closeWhy.set(leg.c.tsym, 'stop');
                await this.client.cancelRestingLimitSells(this.userId, { tradingSymbol: leg.c.tsym });
                await this.client.chunkedSquareOff(this.userId, { tradingSymbol: leg.c.tsym, quantity: leg.qty });
                this.closing = false;
            }
            return;
        }
        const b = this.buy;
        if (b) {
            if (!this.inWindow() || Date.now() - b.at > ENTRY_MS || this.ltp.get(b.c.token) > b.limit + this.drift) {
                await this.client.cancelRestingLimitBuys(this.userId, { tradingSymbol: b.c.tsym });
                this.buy = null;
            }
            return;
        }
        if (!this.inWindow() || this.losses >= MAX_LOSS_TRADES || this.dayPnl >= this.maxProfit || Date.now() - this.signalAt < SIGNAL_MS) return;
        const right = await this.signal();
        if (!right) return;
        const c = await this.contract(Math.round(this.spot / 50) * 50, right);
        const px = c && this.ltp.get(c.token);
        if (!(px > 0)) return;
        this.signalAt = Date.now();
        const qty = Math.floor(this.investment / (px * LOT)) * LOT;
        if (!(qty > 0)) { this.skipped++; return; } // one lot costs more than the amount: try again later
        await this.client.placeLimitBuyBare(this.userId, c.tsym, c.token, qty, px);
        this.buy = { c, qty, limit: px, at: Date.now() };
    }

    async updateTrade(t) {
        if (t.action === 'Buy') {
            this.leg = { c: this.buy.c, qty: t.quantity, entry: t.price };
            this.buy = null;
            this.peak = Math.max(this.peak, t.quantity * t.price);
            await this.client.brokerPlaceLimitSellBare(this.userId, { tradingSymbol: t.tsym, quantity: t.quantity, price: Math.round((t.price + TARGET) * 20) / 20 });
            return;
        }
        const pnl = (t.price - this.leg.entry) * t.quantity;
        this.dayPnl += pnl; this.legPnl += pnl;
        this.leg.qty -= t.quantity;
        if (this.leg.qty <= 0) { if (this.legPnl < 0) this.losses++; this.legPnl = 0; this.leg = null; this.signalAt = 0; }
    }
}

(async () => {
    const [backups, ...only] = process.argv.slice(2);
    const days = fs.readdirSync(backups).filter((d) => fs.existsSync(path.join(backups, d, 'csv/OptionQuote.csv')) && (!only.length || only.includes(d))).sort();
    const rows = [];
    for (const day of days) {
        const csv = (f) => path.join(backups, day, 'csv', f);
        let strategy;
        const setup = (s, { ctx }) => {
            const cfg = s.cfg();
            s.investment = Number(cfg.maxInvestmentByBroker?.breeze ?? cfg.maxInvestment);
            s.drift = Number(cfg.driftPoints); s.maxProfit = Number(cfg.maxProfit);
            s.closeWhy = ctx.closeWhy;
            strategy = s;
        };
        const res = await runDay({ day, niftyFile: csv('Quote.csv'), optionFile: csv('OptionQuote.csv'), strategyType: 'ExpiryStrategy', Strategy: BuySell,
            variants: [{ userId: 'BuySell', overrides: { brokers: ['breeze'] }, setup }] });
        if (!res) continue;
        const { trades } = res.variants[0];
        const sum = (list) => Math.round(list.reduce((a, t) => a + t.pnl, 0));
        const by = ['target', 'stop', 'end of data'].map((w) => { const l = trades.filter((t) => t.why === w); return `${w} ${l.length} (${sum(l)})`; }).join(', ');
        rows.push({ day, net: sum(trades), trades, peak: strategy.peak });
        console.log(`${day} net ${sum(trades)} | ${trades.length} trades: ${by} | peak capital ${Math.round(strategy.peak)} | signals too costly for one lot ${strategy.skipped}`);
        if (only.length) for (const t of trades) console.log(`  ${new Date(t.entryAt).toTimeString().slice(0, 8)}-${new Date(t.exitAt).toTimeString().slice(0, 8)} ${t.tsym} ${t.qty} @ ${t.entry.toFixed(2)} -> ${t.exit.toFixed(2)} ${t.why} ${Math.round(t.pnl)}`);
    }
    const nets = rows.map((r) => r.net), all = rows.flatMap((r) => r.trades);
    console.log(`\nTOTAL net ${nets.reduce((a, b) => a + b, 0)} over ${rows.length} days, winning ${nets.filter((n) => n > 0).length}, losing ${nets.filter((n) => n < 0).length}, best day ${Math.max(...nets)}, worst day ${Math.min(...nets)}, trades ${all.length} (target ${all.filter((t) => t.why === 'target').length}, stop ${all.filter((t) => t.why === 'stop').length}), worst trade ${Math.round(Math.min(0, ...all.map((t) => t.pnl)))}, worst points ${Math.min(0, ...all.map((t) => t.exit - t.entry)).toFixed(2)}, peak capital ${Math.round(Math.max(...rows.map((r) => r.peak)))}`);
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
