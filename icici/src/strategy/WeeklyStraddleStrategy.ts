import Log from '../util/Log';
import { NiftyQuote, OptionQuote, Trade } from '../model/model';
import { NOT_PLACED_TAG } from '../ipc/orderProtocol';
import configService from '../prism/ConfigService';
import OrderClient from '../processes/strategies/OrderClient';
import Mongo from '../tools/mongo';
import AntContractMaster from '../ant/AntContractMaster';
import { watchTokenOnSource, unwatchTokenOnSource } from '../processes/strategies/tokenRouter';
import { INDEX_LOT_SIZE } from '../constants';
import { BrokerName, configuredBrokersOf } from '../util/brokerName';
import { isPastTime } from '../util/marketHours';
import { Strategy } from './strategy';
import { localDayKey } from './dayKey';
import { brokerLegOps, LegBrokerOps, PartialSellError } from './LegBrokerOps';

// Weekly long straddle on NIFTY. On `entryDay` (default Wednesday) at `entryTime` (10:00) buy the ATM CE and the ATM PE of the current weekly
// expiry. Each leg is sold on its own when its premium is `targetPercent` above its own buy price; the other leg stays open. A leg still open is
// sold at `exitTime` (15:15) on the last weekday before expiry. No stop loss. Positions are held overnight: state is kept in Mongo, and the
// block must be enabled on every day a leg is open (a disabled strategy takes no action).
//
// Config: quantity (units per broker per leg, whole lots), targetPercent, entryDay, entryTime, exitTime, maxInvestment, brokers.
// Limits: there is no exchange holiday list, so when the day before expiry is a holiday the leg is sold on the next day the platform gets ticks.

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const ENTRY_WINDOW_MINUTES = 5; // an enable or restart later than this after entryTime takes no entry that week
const RETRY_MS = 30_000;
const STATE_COLLECTION = 'weeklyStraddleState';
const DAY_MS = 86400000;

export interface StraddleLeg {
    broker: BrokerName;
    right: 'CE' | 'PE';
    tsym: string;
    token: string;
    exchange: 'NFO' | 'BFO';
    qty: number; // still to be sold
    buyPrice: number;
    // 'buying': the order is out, or its outcome is unknown. 'open': held. 'closed': sold. 'failed': definitely never placed.
    status: 'buying' | 'open' | 'closed' | 'failed';
}

export interface StraddleState {
    userId: string;
    entryDay: string | null; // local day of the last entry taken: one entry per week
    exitDay: string | null; // YYYY-MM-DD the legs are sold on if the target was not reached
    legs: StraddleLeg[];
}

// The last weekday before the expiry date (`expiryMs` = the contract master's midnight-UTC expiry date).
export function exitDayOf(expiryMs: number): string {
    let d = Math.floor(expiryMs / DAY_MS) * DAY_MS - DAY_MS;
    while ([0, 6].includes(new Date(d).getUTCDay())) d -= DAY_MS;
    return new Date(d).toISOString().slice(0, 10);
}

const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export default class WeeklyStraddleStrategy extends Strategy {
    name = 'WeeklyStraddleStrategy';
    readonly legTokenFeed = 'ant' as const;
    readonly reconcilesOnEnable = true;
    private state: StraddleState;
    private loaded = false;
    private entering = false;
    private selling = new Set<StraddleLeg>();
    private retryAt = new Map<StraddleLeg, number>();

    constructor(userId?: string) {
        super(userId);
        this.state = this.emptyState();
    }

    receive(_oldStats: any, _newStats: any) {}

    private get tag(): string { return `WeeklyStraddle:${this.userId}`; }
    private emptyState(): StraddleState { return { userId: this.userId, entryDay: null, exitDay: null, legs: [] }; }
    protected cfg(): any { return configService.getInstanceConfig('WeeklyStraddleStrategy', this.userId); }
    protected now(): Date { return new Date(); }
    protected ops(broker: BrokerName): LegBrokerOps { return brokerLegOps(() => broker); }
    protected expiryMsOf(token: string): number | undefined { return AntContractMaster.getInstance().findByToken(token)?.expiryMs; }

    protected async readState(): Promise<StraddleState | null> {
        const db = Mongo.getInstance()?.db;
        if (!db) throw new Error('Mongo is not available');
        return await db.collection(STATE_COLLECTION).findOne({ userId: this.userId }, { projection: { _id: 0 } }) as unknown as StraddleState | null;
    }

    protected async writeState(state: StraddleState): Promise<void> {
        const db = Mongo.getInstance()?.db;
        if (!db) throw new Error('Mongo is not available');
        await db.collection(STATE_COLLECTION).replaceOne({ userId: this.userId }, state, { upsert: true });
    }

    private writes: Promise<unknown> = Promise.resolve();
    // False when the state could not be written: the caller must then not buy.
    private async save(): Promise<boolean> {
        const write = this.writes.then(() => this.writeState(JSON.parse(JSON.stringify(this.state))));
        this.writes = write.catch(() => undefined);
        try {
            await write;
            return true;
        } catch (e: any) {
            Log.log(`[${this.tag}] ALERT: could not persist state: ${e?.message ?? e}`);
            return false;
        }
    }

    // Places no order. A read failure throws, so the strategy stays unloaded (and is retried) rather than buying over a position it forgot.
    async reconcile(): Promise<void> {
        if (this.entering || this.selling.size > 0) return; // memory is ahead of the store while an order is in flight
        const saved = await this.readState();
        this.state = saved ?? this.emptyState();
        this.loaded = true;
        for (const leg of this.state.legs) {
            if (leg.status === 'open') this.watch(leg);
            if (leg.status === 'buying') await this.adopt(leg);
        }
    }

    private watch(leg: StraddleLeg): void { watchTokenOnSource('ant', leg.token, this, leg.exchange); }

    private unwatch(leg: StraddleLeg): void {
        if (this.state.legs.some((l) => l !== leg && l.status === 'open' && l.token === leg.token)) return;
        unwatchTokenOnSource('ant', leg.token, this, leg.exchange);
    }

    // What the platform's books hold of this leg for this strategy.
    private async heldQty(leg: StraddleLeg): Promise<{ qty: number; price: number }> {
        const rows = ((await OrderClient.getInstance().getOpenTrades(this.userId)) as Trade[])
            .filter((t) => t.tsym === leg.tsym && (t.broker ?? 'kite') === leg.broker && Number(t.quantity) > 0);
        const qty = rows.reduce((s, t) => s + Number(t.quantity), 0);
        return { qty, price: qty > 0 ? rows.reduce((s, t) => s + Number(t.price) * Number(t.quantity), 0) / qty : 0 };
    }

    // A buy whose outcome was unknown: take it as held when the books show it.
    private async adopt(leg: StraddleLeg): Promise<void> {
        const held = await this.heldQty(leg);
        if (!(held.qty > 0) || leg.status !== 'buying') return; // the buy itself already raised the ALERT
        leg.qty = held.qty;
        leg.buyPrice = held.price;
        leg.status = 'open';
        await this.save();
        this.watch(leg);
        Log.log(`[${this.tag}] ${leg.broker} ${leg.tsym}: adopted ${held.qty} @ ${held.price.toFixed(2)} from the books`);
    }

    isRunning(): boolean {
        return this.entering || this.state.legs.some((l) => l.status === 'open' || l.status === 'buying');
    }

    private targetPercent(): number { return Number(this.cfg().targetPercent); }
    private entryTime(): string { return String(this.cfg().entryTime ?? '10:00'); }
    private exitTime(): string { return String(this.cfg().exitTime ?? '15:15'); }

    private inEntryWindow(now: Date): boolean {
        if (WEEKDAYS[now.getDay()] !== String(this.cfg().entryDay ?? 'Wednesday')) return false;
        const [h, m] = this.entryTime().split(':').map(Number);
        const past = now.getHours() * 60 + now.getMinutes() - (h * 60 + m);
        return past >= 0 && past < ENTRY_WINDOW_MINUTES;
    }

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        if (!this.enabled || !this.loaded) return;
        await this.adoptLateFills();
        await this.timeExit();
        const now = this.now();
        const today = localDayKey();
        const ltp = Number(quote.ltp);
        if (this.entering || !(ltp > 0) || this.state.entryDay === today || !this.inEntryWindow(now)) return;
        // An earlier week's buy that never showed up in the books does not block this week.
        if (this.state.legs.some((l) => l.status === 'open' || (l.status === 'buying' && (this.state.exitDay ?? '') >= isoDay(now)))) return;
        this.entering = true; // before any await: a second tick must not enter too
        try {
            await this.enter(today, Math.round(ltp / 50) * 50);
        } finally {
            this.entering = false;
        }
    }

    private adoptCheckedAt = 0;
    // A buy with an unknown outcome can fill later: take it over, so it gets its target and time exit.
    private async adoptLateFills(): Promise<void> {
        if (this.entering || Date.now() - this.adoptCheckedAt < RETRY_MS) return;
        const pending = this.state.legs.filter((l) => l.status === 'buying');
        if (pending.length === 0) return;
        this.adoptCheckedAt = Date.now();
        for (const leg of pending) await this.adopt(leg).catch((e) => Log.log(`[${this.tag}] could not read the books for ${leg.tsym}: ${e?.message ?? e}`));
    }

    private async enter(today: string, strike: number): Promise<void> {
        const quantity = Number(this.cfg().quantity);
        if (!(Number.isInteger(quantity) && quantity > 0 && quantity % INDEX_LOT_SIZE.NIFTY === 0) || !(this.targetPercent() > 0)) {
            Log.log(`[${this.tag}] ALERT: quantity (${this.cfg().quantity}) must be a multiple of ${INDEX_LOT_SIZE.NIFTY} and targetPercent (${this.cfg().targetPercent}) positive - not trading`);
            return;
        }
        this.state = { ...this.emptyState(), entryDay: today };
        if (!(await this.save())) return;
        Log.log(`[${this.tag}] buying the ${strike} straddle, ${quantity} per leg`);
        await Promise.all(configuredBrokersOf(this.cfg()).map(async (broker) => {
            for (const right of ['CE', 'PE'] as const) await this.buyLeg(broker, strike, right, quantity);
        }));
    }

    private async buyLeg(broker: BrokerName, strike: number, right: 'CE' | 'PE', quantity: number): Promise<void> {
        let leg: StraddleLeg;
        let hint: number;
        try {
            const c = await OrderClient.getInstance().resolveOptionContract(this.userId, { broker, index: 'NIFTY', strike, right, skipNearestExpiryDay: false });
            const expiryMs = this.expiryMsOf(c.token);
            if (!expiryMs) throw new Error(`no expiry date for ${c.tsym}`); // without it there is no exit day
            const exitDay = exitDayOf(expiryMs);
            if (exitDay <= isoDay(this.now())) throw new Error(`${c.tsym} would have to be sold ${exitDay}, not after today`);
            this.state.exitDay = exitDay;
            hint = (await OrderClient.getInstance().getOrderPrice(this.userId, { tradingSymbol: c.tsym, token: c.token, exchange: c.exchange, side: 'BUY', broker })).price;
            leg = { broker, right, tsym: c.tsym, token: c.token, exchange: c.exchange, qty: quantity, buyPrice: 0, status: 'buying' };
        } catch (e: any) {
            Log.log(`[${this.tag}] ALERT: ${broker} ${strike} ${right}: not bought: ${e?.message ?? e}`);
            return;
        }
        this.state.legs.push(leg);
        if (!(await this.save())) { this.state.legs.splice(this.state.legs.indexOf(leg), 1); return; }
        try {
            const trade = await this.ops(broker).buy(this.userId, leg.tsym, leg.token, quantity, leg.exchange, hint);
            leg.qty = Number(trade.quantity);
            leg.buyPrice = Number(trade.price);
            leg.status = leg.qty > 0 && leg.buyPrice > 0 ? 'open' : 'buying';
        } catch (e: any) {
            const message = String(e?.message ?? e);
            if (message.includes(NOT_PLACED_TAG)) leg.status = 'failed';
            Log.log(`[${this.tag}] ALERT: ${broker} ${leg.tsym}: buy ${leg.status === 'failed' ? 'refused' : 'outcome UNKNOWN, check the broker'}: ${message}`);
        }
        await this.save();
        if (leg.status === 'open') {
            this.watch(leg);
            Log.log(`[${this.tag}] ${broker}: bought ${leg.tsym} ${leg.qty} @ ${leg.buyPrice} - target ${(leg.buyPrice * (1 + this.targetPercent() / 100)).toFixed(2)}, else sold ${this.state.exitDay} ${this.exitTime()}`);
        }
    }

    canHandleOptionQuote(quote: OptionQuote): boolean {
        return this.state.legs.some((l) => l.status === 'open' && l.token === quote.token);
    }

    async processOptionQuote(quote: OptionQuote): Promise<void> {
        if (!this.enabled || !this.loaded) return;
        const ltp = Number(quote.ltp);
        if (!(ltp > 0)) return;
        for (const leg of this.state.legs) {
            if (leg.status !== 'open' || leg.token !== quote.token) continue;
            const target = leg.buyPrice * (1 + this.targetPercent() / 100);
            if (ltp >= target - 1e-9) await this.sellLeg(leg, `target: ltp ${ltp} >= ${target.toFixed(2)}`);
        }
    }

    private async timeExit(): Promise<void> {
        const { exitDay } = this.state;
        if (!exitDay) return;
        const now = this.now();
        const today = isoDay(now);
        if (today < exitDay || (today === exitDay && !isPastTime(this.exitTime(), '15:15', now))) return;
        await Promise.all(this.state.legs.filter((l) => l.status === 'open').map((l) => this.sellLeg(l, `time exit (${exitDay} ${this.exitTime()})`)));
    }

    private async sellLeg(leg: StraddleLeg, why: string): Promise<void> {
        if (this.selling.has(leg) || Date.now() < (this.retryAt.get(leg) ?? 0)) return;
        this.selling.add(leg); // before any await: one sell at a time per leg
        try {
            Log.log(`[${this.tag}] ${leg.broker}: selling ${leg.qty} ${leg.tsym} - ${why}`);
            await this.ops(leg.broker).sell(this.userId, leg.tsym, leg.token, leg.qty, leg.exchange);
            this.closed(leg);
        } catch (e: any) {
            if (e instanceof PartialSellError) leg.qty -= e.soldQty;
            this.retryAt.set(leg, Date.now() + RETRY_MS);
            Log.log(`[${this.tag}] ALERT: ${leg.broker} ${leg.tsym}: sell failed, retried in ${RETRY_MS / 1000}s: ${e?.message ?? e}`);
            // Sold elsewhere (by hand, or by a platform-wide exit) leaves nothing to sell: stop instead of retrying for ever.
            const held = await this.heldQty(leg).catch(() => null);
            if (held && held.qty <= 0) this.closed(leg);
            else if (held) leg.qty = Math.min(leg.qty, held.qty);
        } finally {
            await this.save();
            this.selling.delete(leg);
        }
    }

    private closed(leg: StraddleLeg): void {
        leg.status = 'closed';
        leg.qty = 0;
        this.unwatch(leg);
    }

    updateTrade = async (_trade: Trade): Promise<void> => {}; // the buy and sell calls already return their results
}
