import Log from '../util/Log';
import { NiftyQuote, OptionQuote, Trade } from '../model/model';
import { NOT_PLACED_TAG, NOT_FILLED_TAG } from '../ipc/orderProtocol';
import OrderClient from '../processes/strategies/OrderClient';
import Mongo from '../tools/mongo';
import AntContractMaster from '../ant/AntContractMaster';
import { watchTokenOnSource, unwatchTokenOnSource } from '../processes/strategies/tokenRouter';
import { INDEX_LOT_SIZE, NIFTY_FREEZE_QUANTITY } from '../constants';
import { BrokerName, configuredBrokersOf } from '../util/brokerName';
import { expiryDayOverrideOf } from '../util/expirySkip';
import { ceilToTick } from '../util/tick';
import { isOpenedToday } from '../util/openedToday';
import { effectiveMaxProfit } from './effectiveMaxProfit';
import { brokerLegOps } from './LegBrokerOps';
import { Strategy } from './strategy';
import ContractSelection from './ContractSelection';
import { localDayKey } from './dayKey';
import type { Right } from './expiryCycle';

// Martingale on one deep OTM NIFTY option (one cycle at a time per broker instance).
//   Entry: PCR > 1 buys PE, else CE; the strike is the first one from ATM outwards whose premium is at or below `maxPremium`; `initialQuantity`.
//   Stop: every `stop` points below the LAST BUY price is one stop; below `stop` itself they are `lowStop` apart (10 and 2: the levels 8, 6, 4, 2).
//     The same contract is bought again once a stop is crossed AND `addInterval` minutes have passed since the last buy. The holdings double once
//     per stop crossed (65 held: one stop buys 65, two buy 195). At most ceil(maxPremium / stop) - 1 stops in a cycle, then the holdings are held.
//   Target: one resting limit sell for everything at average + max(target - targetStep x stops, minTarget).
//   maxProfit (settings.maxProfit): when the day's booked plus open P&L reaches it, everything is sold at market and nothing is bought for the rest of
//     the day (admin reset re-arms it). Applied here, not by the global monitor, so the paper broker has it too.
//   After the sell fills a new cycle starts. No entry start / end time and no day-end exit: holdings are carried to the target or expiry.
// State is kept in Mongo, saved before every buy. reconcile() places no order.

const RETRY_MS = 30_000;
const PASS_MS = 5_000; // the books and the resting sell are looked at this often
const STALE_QUOTE_MS = 60_000;
const MAX_STRIKE_DEPTH = 40;
const STATE_COLLECTION = 'martingaleState';

export interface MartingaleCycle {
    broker: BrokerName;
    right: Right;
    tsym: string;
    token: string;
    exchange: 'NFO' | 'BFO';
    expiryDay: string; // YYYY-MM-DD
    avg: number; // average buy price of the holdings
    lastBuy: number;
    adds: number; // stops taken: one add that crossed two stops counts two
    lastBuyAt?: number; // when the last buy was sent: the next add waits addInterval from here
    // A buy that is out or whose outcome is unknown: nothing else is bought while it is set.
    pending?: { qty: number; heldBefore: number; day: string; stops?: number; at?: number };
}

export interface MartingaleState {
    userId: string;
    cycle: MartingaleCycle | null;
    tripped?: string; // the day maxProfit was reached
    base?: { day: string; amount: number }; // booked P&L at an admin reset: the cap counts from there
    rebase?: boolean;
}

const isoDay = (d: Date) => localDayKey(d);

export default class MartingaleStrategy extends Strategy {
    name = 'MartingaleStrategy';
    readonly legTokenFeed = 'ant' as const;
    readonly reconcilesOnEnable = true;
    private state: MartingaleState;
    private loaded = false;
    private spot = 0;
    private quote: { ltp: number; at: number } | null = null;
    private retryAt = 0;
    private passAt = 0;
    private emptySeen = false; // the books showed nothing held on the last pass
    private selection = new ContractSelection(this);
    work: Promise<void> | null = null; // one order action at a time

    constructor(userId?: string) {
        super(userId);
        this.state = { userId: this.userId, cycle: null };
    }

    receive(_oldStats: any, _newStats: any) {}

    private get tag(): string { return `Martingale:${this.userId}`; }
    protected cfg(): any { return this.instanceConfig(); }
    protected now(): Date { return new Date(); }
    protected expiryMsOf(token: string): number | undefined { return AntContractMaster.getInstance().findByToken(token)?.expiryMs; }
    private num(key: string): number { return Number(this.cfg()?.[key]); }
    private broker(): BrokerName { return configuredBrokersOf(this.cfg())[0]; }

    maxAdds(): number { return Math.max(0, Math.ceil(this.num('maxPremium') / this.num('stop') - 1e-9) - 1); }
    targetPoints(adds: number): number { return Math.max(this.num('target') - this.num('targetStep') * adds, this.num('minTarget')); }

    // Stops between the last buy price and `price`: `stop` apart down to `stop`, then `lowStop` apart below it.
    stopsCrossed(lastBuy: number, price: number): number {
        const stop = this.num('stop'), low = this.num('lowStop');
        if (!(stop > 0 && low > 0)) return 0;
        let n = 0;
        for (let level = lastBuy - stop; level >= stop - 1e-9 && price <= level + 1e-9; level -= stop) n++;
        for (let level = stop - low; level > 1e-9; level -= low) if (level < lastBuy - 1e-9 && price <= level + 1e-9) n++;
        return n;
    }

    protected profitCap(): number { return effectiveMaxProfit(undefined); }

    // Booked P&L of the trades opened today (the same rows the global max-profit monitor counts).
    protected async dayRealized(): Promise<number> {
        const stats = await OrderClient.getInstance().stats();
        const broker = this.broker();
        return [...stats.closedTrades, ...stats.trades]
            .filter((t: any) => t.user === this.userId && String(t.broker || 'kite') === broker && isOpenedToday(t.entryTime))
            .reduce((s: number, t: any) => s + (Number(t.realizedPnL) || 0), 0);
    }

    // True once the day's booked plus open P&L has reached the cap; stays true for that day.
    private async profitReached(open: number): Promise<boolean> {
        const today = isoDay(this.now());
        if (this.state.tripped === today) return true;
        const cap = this.profitCap();
        if (!(cap > 0)) return false;
        const realized = await this.dayRealized();
        if (this.state.rebase) {
            this.state.rebase = false;
            this.state.base = { day: today, amount: realized };
            await this.save();
        }
        const total = realized - (this.state.base?.day === today ? this.state.base.amount : 0) + open;
        if (!(total >= cap)) return false;
        this.state.tripped = today;
        Log.log(`[${this.tag}] MAX PROFIT TRIPPED: ${Math.round(total)} >= ${cap} - everything is sold, no more buys today`);
        await this.save();
        return true;
    }

    private async sellAll(c: MartingaleCycle): Promise<void> {
        const cancel = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: c.tsym, broker: c.broker });
        if (cancel.cancelFailed) throw new Error(`could not cancel the resting sell of ${c.tsym}`);
        const held = (await this.held(c)).qty;
        if (held > 0) await brokerLegOps(() => c.broker).sell(this.userId, c.tsym, c.token, held, c.exchange);
        if (!c.pending) await this.end(`${c.tsym} sold at maxProfit`); // a buy still unresolved keeps the cycle, to be sold when it shows
    }

    reset(): void {
        super.reset();
        this.state.tripped = undefined;
        this.state.rebase = true;
        void this.save();
    }

    protected async readState(): Promise<MartingaleState | null> {
        const db = Mongo.getInstance()?.db;
        if (!db) throw new Error('Mongo is not available');
        return await db.collection(STATE_COLLECTION).findOne({ userId: this.userId }, { projection: { _id: 0 } }) as unknown as MartingaleState | null;
    }

    protected async writeState(state: MartingaleState): Promise<void> {
        const db = Mongo.getInstance()?.db;
        if (!db) throw new Error('Mongo is not available');
        await db.collection(STATE_COLLECTION).replaceOne({ userId: this.userId }, state, { upsert: true });
    }

    // False when the state could not be written: the caller must then not buy.
    private async save(): Promise<boolean> {
        try {
            await this.writeState(JSON.parse(JSON.stringify(this.state)));
            return true;
        } catch (e: any) {
            Log.log(`[${this.tag}] ALERT: could not persist state: ${e?.message ?? e}`);
            return false;
        }
    }

    async reconcile(): Promise<void> {
        if (this.work) return; // memory is ahead of the store while an order is in flight
        this.state = (await this.readState()) ?? { userId: this.userId, cycle: null };
        this.loaded = true;
        const c = this.state.cycle;
        if (c) watchTokenOnSource('ant', c.token, this, c.exchange);
    }

    isRunning(): boolean { return this.state.cycle !== null; }

    canHandleOptionQuote(quote: OptionQuote): boolean { return this.state.cycle?.token === quote.token; }

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        if (Number(quote.ltp) > 0) this.spot = Number(quote.ltp);
        this.pass();
    }

    async processOptionQuote(quote: OptionQuote): Promise<void> {
        const ltp = Number(quote.ltp);
        if (quote.token !== this.state.cycle?.token || !(ltp > 0)) return;
        this.quote = { ltp, at: this.now().getTime() };
        this.pass(this.dueStops() > 0);
    }

    updateTrade = async (trade: Trade): Promise<void> => {
        if (trade.tsym === this.state.cycle?.tsym) this.pass(true);
    };

    // The stops an add would take now; 0 = no add is due.
    private dueStops(): number {
        const c = this.state.cycle;
        const q = this.quote;
        const at = this.now().getTime();
        if (!c || c.pending || !q || at - q.at > STALE_QUOTE_MS || !(at - (c.lastBuyAt ?? 0) >= this.num('addInterval') * 60_000)) return 0;
        return Math.max(0, Math.min(this.stopsCrossed(c.lastBuy, q.ltp), this.maxAdds() - c.adds));
    }

    // Not awaited by the tick handlers: a buy can wait minutes.
    private pass(now = false): void {
        const at = this.now().getTime();
        if (!this.enabled || !this.loaded || this.work || at < this.retryAt) return;
        if (!now && at - this.passAt < PASS_MS) return;
        this.passAt = at;
        this.work = this.step()
            .catch((e) => {
                this.retryAt = this.now().getTime() + RETRY_MS;
                Log.log(`[${this.tag}] ALERT: ${e?.message ?? e} - retried in ${RETRY_MS / 1000}s`);
            })
            .finally(() => { this.work = null; });
    }

    private async step(): Promise<void> {
        const c = this.state.cycle;
        if (!c) return this.open();
        if (isoDay(this.now()) > c.expiryDay) return this.end(`${c.tsym} expired on ${c.expiryDay}`);
        let held = await this.held(c);
        if (c.pending) {
            await this.adopt(c, held);
            if (!this.state.cycle) return;
            held = await this.held(c);
        } else if (held.qty <= 0) {
            // Two passes in a row, so one empty read of the books does not drop the holdings.
            if (this.emptySeen) return this.end(`${c.tsym} sold`);
            this.emptySeen = true;
            return;
        }
        this.emptySeen = false;
        const fresh = this.quote && this.now().getTime() - this.quote.at <= STALE_QUOTE_MS ? this.quote.ltp : null;
        const open = fresh !== null && held.qty > 0 && c.avg > 0 ? (fresh - c.avg) * held.qty : 0;
        if (await this.profitReached(open)) { if (held.qty > 0) await this.sellAll(c); return; }
        const stops = this.dueStops();
        if (stops > 0) return this.add(c, stops);
        if (held.qty > 0) await this.ensureSell(c, held.qty);
    }

    private async end(why: string): Promise<void> {
        const c = this.state.cycle!;
        unwatchTokenOnSource('ant', c.token, this, c.exchange);
        this.state.cycle = null;
        this.quote = null;
        this.emptySeen = false;
        this.passAt = 0;
        Log.log(`[${this.tag}] ${why}: cycle over`);
        await this.save();
    }

    private async held(c: MartingaleCycle): Promise<{ qty: number; price: number }> {
        const rows = ((await OrderClient.getInstance().getOpenTrades(this.userId)) as Trade[])
            .filter((t) => t.tsym === c.tsym && (t.broker ?? 'kite') === c.broker && Number(t.quantity) > 0);
        const qty = rows.reduce((s, t) => s + Number(t.quantity), 0);
        return { qty, price: qty > 0 ? rows.reduce((s, t) => s + Number(t.price) * Number(t.quantity), 0) / qty : 0 };
    }

    private async pickStrike(right: Right): Promise<{ tsym: string; token: string; exchange: 'NFO' | 'BFO'; premium: number }> {
        const client = OrderClient.getInstance();
        const atm = Math.round(this.spot / 50) * 50;
        const max = this.num('maxPremium');
        for (let depth = 0; depth <= MAX_STRIKE_DEPTH; depth++) {
            const strike = atm + (right === 'CE' ? depth : -depth) * 50;
            const k = await client.resolveOptionContract(this.userId, { broker: this.broker(), index: 'NIFTY', strike, right, skipNearestExpiryDay: expiryDayOverrideOf(this.cfg()) });
            const premium = await client.getOptionLtp(this.userId, { tradingSymbol: k.tsym, token: k.token, exchange: k.exchange });
            if (premium > 0 && premium <= max) return { ...k, premium };
        }
        throw new Error(`no ${right} strike within ${MAX_STRIKE_DEPTH} of ${atm} has a premium of ${max} or less`);
    }

    private async open(): Promise<void> {
        const quantity = this.num('initialQuantity');
        const lot = INDEX_LOT_SIZE.NIFTY;
        if (!(this.spot > 0) || (await this.profitReached(0))) return;
        if (!(quantity > 0 && quantity % lot === 0 && this.num('maxPremium') > 0 && this.num('stop') > 0 && this.num('lowStop') > 0 && this.num('addInterval') >= 0 && this.num('target') > 0 && this.num('minTarget') > 0 && this.num('targetStep') >= 0)) {
            throw new Error(`initialQuantity (multiple of ${lot}), maxPremium, stop, lowStop, addInterval, target, targetStep and minTarget must be set - not trading`);
        }
        const { pcr, side } = await this.selection.getDirectionByPcr('NIFTY', this.spot);
        if (!side) throw new Error(`no usable PCR (${pcr})`);
        const k = await this.pickStrike(side);
        const expiryMs = this.expiryMsOf(k.token);
        if (!expiryMs) throw new Error(`no expiry date for ${k.tsym}`);
        const c: MartingaleCycle = { broker: this.broker(), right: side, tsym: k.tsym, token: k.token, exchange: k.exchange, expiryDay: new Date(expiryMs).toISOString().slice(0, 10), avg: 0, lastBuy: 0, adds: 0 };
        this.state.cycle = c;
        Log.log(`[${this.tag}] PCR ${pcr}: buying ${quantity} ${c.tsym} @~${k.premium}`);
        await this.buy(c, quantity, 0, k.premium);
    }

    private async add(c: MartingaleCycle, stops: number): Promise<void> {
        const cancel = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: c.tsym, broker: c.broker });
        if (cancel.cancelFailed) throw new Error(`could not cancel the resting sell of ${c.tsym}, nothing added`);
        const held = (await this.held(c)).qty; // the sell may have filled, wholly or partly, before the cancel
        if (held <= 0) return;
        const ltp = this.quote!.ltp;
        const quantity = held * (2 ** stops - 1);
        Log.log(`[${this.tag}] ${c.tsym} at ${ltp}, ${stops} stop(s) below ${c.lastBuy}: adding ${quantity} (stop ${c.adds + stops} of ${this.maxAdds()})`);
        await this.buy(c, quantity, held, ltp, stops);
    }

    private async buy(c: MartingaleCycle, quantity: number, heldBefore: number, hint: number, stops = 0): Promise<void> {
        c.pending = { qty: quantity, heldBefore, day: isoDay(this.now()), stops, at: this.now().getTime() };
        if (!(await this.save())) {
            this.dropPending(c);
            throw new Error('state not saved, nothing bought');
        }
        watchTokenOnSource('ant', c.token, this, c.exchange);
        try {
            // An add is not held back by the max-investment cap: maxPremium decides how far the ladder goes.
            const trade = await OrderClient.getInstance().buyContractBare(this.userId, c.tsym, c.token, quantity, c.exchange, hint, c.broker, heldBefore > 0 ? { hedgeRebuy: true } : undefined);
            if (Number(trade.quantity) > 0 && Number(trade.price) > 0) this.booked(c, Number(trade.quantity), Number(trade.price));
        } catch (e: any) {
            const message = String(e?.message ?? e);
            const nothing = message.includes(NOT_PLACED_TAG) || message.includes(NOT_FILLED_TAG);
            if (nothing) this.dropPending(c);
            this.retryAt = this.now().getTime() + RETRY_MS;
            Log.log(`[${this.tag}] ALERT: ${c.tsym}: buy of ${quantity} ${nothing ? 'did not happen' : 'outcome UNKNOWN, check the broker'}: ${message}`);
        }
        await this.save();
        if (this.state.cycle === c) {
            const held = (await this.held(c)).qty;
            if (held > 0) await this.ensureSell(c, held);
        }
    }

    // A buy that bought nothing: with no holdings before it the cycle never began.
    private dropPending(c: MartingaleCycle): void {
        const first = c.pending?.heldBefore === 0;
        c.pending = undefined;
        if (!first) return;
        unwatchTokenOnSource('ant', c.token, this, c.exchange);
        this.state.cycle = null;
    }

    private booked(c: MartingaleCycle, got: number, price: number): void {
        const { heldBefore: before, stops, at } = c.pending!;
        c.avg = (c.avg * before + price * got) / (before + got);
        c.lastBuy = price;
        c.lastBuyAt = at ?? this.now().getTime();
        if (before > 0) c.adds += stops || 1;
        c.pending = undefined;
        Log.log(`[${this.tag}] bought ${got} ${c.tsym} @ ${price}: ${before + got} held, average ${c.avg.toFixed(2)}, target +${this.targetPoints(c.adds)}`);
    }

    // A buy with an unknown outcome: taken as held when the books show it; dropped on a later day when neither books nor broker have it.
    private async adopt(c: MartingaleCycle, held: { qty: number; price: number }): Promise<void> {
        const p = c.pending!;
        const got = held.qty - p.heldBefore;
        if (got > 0) {
            const cancel = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: c.tsym, broker: c.broker });
            if (cancel.cancelFailed) throw new Error(`could not cancel the resting sell of ${c.tsym}`);
            const price = (held.price * held.qty - c.avg * p.heldBefore) / got;
            this.booked(c, got, price > 0 ? price : held.price);
        } else {
            if (p.day === isoDay(this.now())) return;
            if ((await OrderClient.getInstance().getLiveQuantity(this.userId, c.broker, c.tsym)) > p.heldBefore) return;
            Log.log(`[${this.tag}] ${c.tsym}: the buy of ${p.day} did not fill`);
            this.dropPending(c);
        }
        await this.save();
    }

    // The target sell, placed again after an add and each day (it lapses at the close). Split at the freeze quantity.
    private async ensureSell(c: MartingaleCycle, held: number): Promise<void> {
        if (!(c.avg > 0)) return;
        const client = OrderClient.getInstance();
        const resting = (await client.getPendingSells(this.userId, c.broker, c.tsym)).reduce((s, o) => s + Number(o.quantity), 0);
        if (resting >= held) return;
        const price = ceilToTick(c.avg + this.targetPoints(c.adds));
        const lot = INDEX_LOT_SIZE.NIFTY;
        const perOrder = Math.floor(NIFTY_FREEZE_QUANTITY / lot) * lot;
        for (let left = held - resting; left > 0; left -= perOrder) {
            await client.brokerPlaceLimitSellBare(this.userId, { broker: c.broker, tradingSymbol: c.tsym, instrumentToken: c.token, quantity: Math.min(left, perOrder), price, exchange: c.exchange });
        }
        Log.log(`[${this.tag}] limit SELL ${held - resting} ${c.tsym} @ ${price} resting`);
    }
}
