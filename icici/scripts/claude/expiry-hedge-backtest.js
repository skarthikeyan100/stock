// BACKTEST ONLY: proposed ExpiryStrategy rules (hedge at the stop, sell the whole cycle at the complete stop). Production code is not touched.
// Run by expiry-hedge-backtest.sh on the streaming engine (NIFTY).
//   flat: PCR and order-book surplus agree -> buy that side (ATM, limit at LTP, q lots from maxInvestment)
//   1 lot held: +target -> sold, the same contract is bought again at the same price; -stop and signals favour the other side -> buy it, 2q
//   hedged: the other side at -stop and signals favour the first side -> add 4q to the first contract (no buys after that)
//   any lot at -completeStop, or (hedged) cycle P/L >= combinedPoints x q -> sell everything; next cycle is a fresh signal entry
const fs = require('fs'), path = require('path');
const { runDay } = require('./streaming-backtest');
const dist = (m) => require(path.resolve('dist', m));

const STOP = 10, COMPLETE_STOP = 20, SIGNAL_MS = 15000, LOT = 65;
const COMBINED = [0, 5, 10];

class HedgeCycle {
    constructor(userId) {
        this.userId = userId;
        this.ltp = new Map(); this.depth = new Map(); this.signalAt = 0;
        this.lots = []; this.buy = null; this.rebuy = null; this.next = null;
        this.realized = 0; this.dayPnl = 0; this.cycles = []; this.peak = 0; this.unsold = 0;
    }
    get client() { return dist('processes/strategies/OrderClient').default.getInstance(); }
    inWindow() { const h = new Date().getHours(); return h >= 10 && h < 15; }
    canHandleOptionQuote() { return true; }

    async processNiftyQuote(q) {
        this.spot = Number(q.ltp);
        await this.act();
    }
    async processOptionQuote(q) {
        if (q.ltp > 0) this.ltp.set(q.token, q.ltp);
        if (q.tbq !== undefined) this.depth.set(q.token, q.tbq - q.tsq);
        await this.act();
    }

    contract(strike, right) { return this.client.resolveOptionContract(this.userId, { strike, right }).catch(() => null); }

    // PCR > 1 = PE, else CE; surplus: the larger positive tbq - tsq of the CE above / PE below spot. null unless both agree.
    async signal() {
        if (Date.now() - this.signalAt < SIGNAL_MS) return null;
        this.signalAt = Date.now();
        const pcr = await this.client.getPCR();
        const c = await this.contract(Math.ceil(this.spot / 50) * 50, 'CE'), p = await this.contract(Math.floor(this.spot / 50) * 50, 'PE');
        const ce = c && this.depth.get(c.token), pe = p && this.depth.get(p.token);
        if (pcr === null || ce === undefined || ce === null || pe === undefined || pe === null) return null;
        const book = ce > pe && ce > 0 ? 'CE' : pe > ce && pe > 0 ? 'PE' : null;
        return book === (pcr > 1 ? 'PE' : 'CE') ? book : null;
    }

    // Limit buy at `limit` (default: the LTP). qty null = whole lots that fit maxInvestment.
    async place(kind, right, c, qty, limit) {
        const px = limit ?? this.ltp.get(c.token);
        if (!(px > 0)) return false;
        const q = qty ?? Math.floor(this.investment / (px * LOT)) * LOT;
        if (!(q > 0)) return false;
        const { orderId } = await this.client.placeLimitBuyBare(this.userId, c.tsym, c.token, q, px);
        this.buy = { orderId, kind, right, c, qty: q, limit: px, at: Date.now() };
        return true;
    }
    async cancelBuy() {
        if (!this.buy) return;
        await this.client.cancelRestingLimitBuys(this.userId, { tradingSymbol: this.buy.c.tsym });
        this.buy = null;
    }

    pnl() { return this.realized + this.lots.reduce((s, l) => s + ((this.ltp.get(l.c.token) ?? l.entry) - l.entry) * l.qty, 0); }

    async act() {
        if (this.closing || !(this.spot > 0)) return;
        if (this.lots.length) return this.manage();
        const b = this.buy;
        if (b) {
            if (!this.inWindow() || Date.now() - b.at > this.entryTimeoutMs) return this.cancelBuy();
            if (this.ltp.get(b.c.token) > b.limit + this.drift) { // drifted away: the opposite side, as ExpiryStrategy does
                await this.cancelBuy();
                this.next = b.right === 'CE' ? 'PE' : 'CE';
            }
            return;
        }
        if (!this.inWindow() || this.dayPnl >= this.maxProfit) { this.rebuy = this.next = null; return; }
        if (this.rebuy) {
            const r = this.rebuy;
            this.rebuy = null;
            await this.place('rebuy', r.right, r.c, null, r.price);
            return;
        }
        const right = this.next ?? await this.signal();
        if (!right) return;
        this.next = null;
        const c = await this.contract(Math.round(this.spot / 50) * 50, right);
        if (c) await this.place('first', right, c, null);
    }

    async manage() {
        const now = (l) => this.ltp.get(l.c.token);
        if (this.lots.some((l) => now(l) <= l.entry - COMPLETE_STOP)) return this.closeAll('complete stop');
        if (this.lots.length > 1 && this.pnl() >= this.combinedPoints * this.lots[0].qty) return this.closeAll('combined profit');
        const b = this.buy;
        if (b) { // a hedge / add buy still resting: follow the price
            if (!this.inWindow()) return this.cancelBuy();
            if (now(b) > b.limit + this.drift || now({ c: b.c }) > b.limit + this.drift) { await this.cancelBuy(); await this.place(b.kind, b.right, b.c, b.qty); }
            return;
        }
        if (this.lots.length > 2 || !this.inWindow()) return;
        const last = this.lots[this.lots.length - 1];
        if (!(now(last) <= last.entry - STOP)) return;
        const want = last.right === 'CE' ? 'PE' : 'CE';
        if (await this.signal() !== want) return;
        if (this.lots.length === 1) {
            const c = await this.contract(Math.round(this.spot / 50) * 50, want);
            if (c) await this.place('hedge', want, c, 2 * last.qty);
        } else {
            await this.place('add', want, this.lots[0].c, 2 * last.qty); // the first contract again, double the hedge
        }
    }

    async closeAll(why) {
        this.closing = why;
        await this.cancelBuy();
        const bySym = new Map();
        for (const l of this.lots) bySym.set(l.c.tsym, (bySym.get(l.c.tsym) ?? 0) + l.qty);
        for (const [tsym, qty] of bySym) {
            await this.client.cancelRestingLimitSells(this.userId, { tradingSymbol: tsym });
            await this.client.chunkedSquareOff(this.userId, { tradingSymbol: tsym, quantity: qty });
        }
        this.closing = null;
    }

    endCycle(why) {
        this.cycles.push({ why, lots: this.maxLots, pnl: this.realized });
        this.dayPnl += this.realized;
        this.realized = 0;
    }

    async updateTrade(t) {
        if (t.action === 'Buy') {
            const b = this.buy;
            this.buy = null;
            if (this.lots.length === 1) await this.client.cancelRestingLimitSells(this.userId, { tradingSymbol: this.lots[0].c.tsym });
            this.lots.push({ right: b.right, c: b.c, qty: t.quantity, entry: t.price });
            if (!this.ltp.has(b.c.token)) this.ltp.set(b.c.token, t.price);
            this.maxLots = this.lots.length;
            this.peak = Math.max(this.peak, this.lots.reduce((s, l) => s + l.qty * l.entry, 0));
            if (this.lots.length === 1) await this.client.brokerPlaceLimitSellBare(this.userId, { tradingSymbol: b.c.tsym, quantity: t.quantity, price: Math.round((t.price + this.target) * 20) / 20 });
            return;
        }
        // Sells are per contract: take the quantity off that contract's lots.
        let left = t.quantity, first = null;
        for (const l of this.lots) {
            if (l.c.tsym !== t.tsym || left <= 0) continue;
            const q = Math.min(left, l.qty);
            this.realized += (t.price - l.entry) * q;
            l.qty -= q; left -= q; first = first ?? l;
        }
        this.lots = this.lots.filter((l) => l.qty > 0);
        if (this.lots.length) return;
        if (!this.closing) { // the single leg's resting target filled
            await this.cancelBuy();
            this.endCycle('target');
            this.rebuy = { right: first.right, c: first.c, price: first.entry };
        } else {
            this.endCycle(this.closing);
        }
    }
}

(async () => {
    const [backups, ...only] = process.argv.slice(2);
    const rows = [];
    const days = fs.readdirSync(backups).filter((d) => fs.existsSync(path.join(backups, d, 'csv/OptionQuote.csv')) && (!only.length || only.includes(d))).sort();
    for (const day of days) {
        const csv = (f) => path.join(backups, day, 'csv', f);
        const built = [];
        const variants = COMBINED.map((points) => ({
            userId: `Hedge-${points}`,
            overrides: { brokers: ['breeze'] },
            setup: (s) => {
                const cfg = s.cfg();
                s.combinedPoints = points;
                s.investment = Number(cfg.maxInvestmentByBroker?.breeze ?? cfg.maxInvestment);
                s.target = Number(cfg.target); s.drift = Number(cfg.driftPoints); s.maxProfit = Number(cfg.maxProfit);
                s.entryTimeoutMs = 5 * 60000;
                built.push(s);
            },
        }));
        const res = await runDay({ day, niftyFile: csv('Quote.csv'), optionFile: csv('OptionQuote.csv'), pcrFile: csv('Pcr.csv'), strategyType: 'ExpiryStrategy', Strategy: HedgeCycle, variants });
        if (!res) continue;
        res.variants.forEach((v, i) => {
            const s = built[i];
            const net = v.trades.reduce((a, t) => a + t.pnl, 0);
            const count = (w) => s.cycles.filter((c) => c.why === w);
            rows.push({ day, points: COMBINED[i], net, peak: s.peak, cycles: s.cycles, open: s.realized });
            const by = ['target', 'combined profit', 'complete stop'].map((w) => `${w} ${count(w).length} (${Math.round(count(w).reduce((a, c) => a + c.pnl, 0))})`).join(', ');
            console.log(`${day} combined=${COMBINED[i]}pt net ${Math.round(net)} | cycles ${s.cycles.length}: ${by} | hedged ${s.cycles.filter((c) => c.lots > 1).length}, 3rd buy ${s.cycles.filter((c) => c.lots > 2).length} | peak capital ${Math.round(s.peak)}`);
        });
    }
    console.log('\nTOTAL');
    for (const p of COMBINED) {
        const r = rows.filter((x) => x.points === p);
        const nets = r.map((x) => x.net);
        console.log(`combined=${p}pt: net ${Math.round(nets.reduce((a, b) => a + b, 0))} over ${r.length} days, winning days ${nets.filter((n) => n > 0).length}, worst day ${Math.round(Math.min(...nets))}, worst cycle ${Math.round(Math.min(0, ...r.flatMap((x) => x.cycles.map((c) => c.pnl))))}, peak capital ${Math.round(Math.max(...r.map((x) => x.peak)))}`);
    }
})().catch((e) => { console.error(e); process.exit(1); });
