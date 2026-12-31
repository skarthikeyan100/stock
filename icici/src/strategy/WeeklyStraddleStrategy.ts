import Log from '../util/Log';
import { NiftyQuote, OptionQuote, Trade } from '../model/model';
import { NOT_PLACED_TAG, NOT_FILLED_TAG } from '../ipc/orderProtocol';
import configService from '../prism/ConfigService';
import OrderClient from '../processes/strategies/OrderClient';
import Mongo from '../tools/mongo';
import AntContractMaster from '../ant/AntContractMaster';
import { watchTokenOnSource, unwatchTokenOnSource } from '../processes/strategies/tokenRouter';
import { INDEX_LOT_SIZE, NIFTY_FREEZE_QUANTITY } from '../constants';
import { BrokerName, configuredBrokersOf } from '../util/brokerName';
import { isPastTime } from '../util/marketHours';
import { Strategy } from './strategy';
import { localDayKey } from './dayKey';
import { SCALP_SUFFIX } from '../util/scalpUser';
import { roundToTick } from '../util/tick';
import { brokerLegOps, LegBrokerOps, PartialSellError } from './LegBrokerOps';

// Weekly long straddle on NIFTY. On Wednesday at 10:00, or as soon after it that day as the strategy is
// enabled and ticking, buy the ATM CE and the ATM PE of the current weekly expiry, once that day. Both legs are sold together when their combined value is `targetPercent` above their combined buy cost (per broker). Legs still open are
// sold at 15:15 on the last weekday before expiry. No stop loss.
//
// Scalp (`scalpAmount` rupees per buy, in whole lots; 0 / absent = off): while a straddle leg is open, every half hour (09:45, 10:15 .. 15:15;
// 09:45 compares with the last note of the day before) the premiums of the straddle's
// own CE and PE are noted. The one that rose by more points since the last note (none if neither rose) is bought, and a limit sell rests 2 points
// above the fill. Stop 10 points below the fill, watched on ticks (nothing rests at the broker for it): the sell is cancelled and sold at market.
// One scalp at a time per broker; what is still open is sold at 15:24 on the straddle's exit day (ticks end 15:25).
// Scalps are booked under `<userId>-Scalp`, outside the strategy's P&L and the combined profit / loss limits (util/scalpUser.ts). Positions are held overnight: state is kept in Mongo, and the
// block must be enabled on every day a leg is open (a disabled strategy takes no action).
//
// Config: quantity (units per broker per leg, whole lots), targetPercent, scalpAmount, maxInvestment, brokers. The entry day and the entry and exit times are fixed.
// Limits: there is no exchange holiday list, so when the day before expiry is a holiday the leg is sold on the next day the platform gets ticks.

const ENTRY_DAY = 3; // Wednesday (Date.getDay)
const ENTRY_TIME = '10:00';
const EXIT_TIME = '15:15';
const RETRY_MS = 30_000;
const SCALP_TARGET_POINTS = 2;
const SCALP_STOP_POINTS = 10;
const SCALP_STOP_RETRY_MS = 5_000;
const SCALP_EXIT_TIME = '15:24';
const MARKET_OPEN = 9 * 60 + 15; // half hours are counted from here
const SCALP_FIRST_SLOT = MARKET_OPEN + 30;
const SCALP_LAST_SLOT = 15 * 60 + 15;
const STALE_QUOTE_MS = 60_000; // an older premium does not count towards the combined value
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
    // 'buying': the order is out, or its outcome is unknown. 'open': held. 'closed': sold. 'failed': definitely nothing bought.
    status: 'buying' | 'open' | 'closed' | 'failed';
    targetHit?: boolean; // the combined target was reached: sell it even if the price has since fallen (saved, so a restart still sells)
}

export interface Scalp {
    broker: BrokerName;
    right: 'CE' | 'PE';
    tsym: string;
    token: string;
    exchange: 'NFO' | 'BFO';
    qty: number;
    buyPrice: number;
    status: 'buying' | 'open' | 'closed' | 'failed';
    exitDay: string;
    stopHit?: boolean; // the stop was reached: sell even if the price has since recovered
}

export interface StraddleState {
    snapshot?: { slot: string; ce: number; pe: number };
    scalps?: Scalp[];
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
    private quotes = new Map<string, { ltp: number; at: number }>(); // token -> last premium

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
        for (const scalp of this.openScalps()) watchTokenOnSource('ant', scalp.token, this, scalp.exchange);
        for (const leg of this.state.legs) {
            if (this.straddleExists()) this.watch(leg);
            if (leg.status === 'buying') await this.adopt(leg);
        }
    }

    private watch(leg: StraddleLeg): void { watchTokenOnSource('ant', leg.token, this, leg.exchange); }

    private straddleExists(): boolean { return this.state.legs.some((l) => l.status === 'open'); }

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
        if (leg.status !== 'buying') return;
        if (!(held.qty > 0)) return this.dropUnfilled(leg); // the buy itself already raised the ALERT
        leg.qty = held.qty;
        leg.buyPrice = held.price;
        leg.status = 'open';
        await this.save();
        this.watch(leg);
        Log.log(`[${this.tag}] ${leg.broker} ${leg.tsym}: adopted ${held.qty} @ ${held.price.toFixed(2)} from the books`);
    }

    // A leg still 'buying' on a later day than its entry: its day order can no longer rest at the broker, so with nothing in the books
    // and a flat broker position nothing was bought. On the entry day itself the order may still be live, so the leg is left alone.
    private async dropUnfilled(leg: StraddleLeg): Promise<void> {
        if (this.entering || !this.state.entryDay || this.state.entryDay === localDayKey()) return;
        let live: number;
        try {
            live = await OrderClient.getInstance().getLiveQuantity(this.userId, leg.broker, leg.tsym);
        } catch (e: any) {
            Log.log(`[${this.tag}] could not read the broker position of ${leg.tsym}: ${e?.message ?? e}`);
            return;
        }
        if (live !== 0 || leg.status !== 'buying') return;
        leg.status = 'failed';
        await this.save();
        Log.log(`[${this.tag}] ${leg.broker} ${leg.tsym}: nothing held in the books or at the broker - the buy of ${this.state.entryDay} did not fill`);
    }

    isRunning(): boolean {
        return this.entering || this.state.legs.some((l) => l.status === 'open' || l.status === 'buying');
    }

    private targetPercent(): number { return Number(this.cfg().targetPercent); }

    private entryDue(now: Date): boolean {
        return now.getDay() === ENTRY_DAY && isPastTime(ENTRY_TIME, ENTRY_TIME, now);
    }

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        if (!this.enabled || !this.loaded) return;
        await this.adoptLateFills();
        await this.timeExit();
        await this.sellTargetHit();
        this.scalpWork = this.scalpWork ?? this.runScalp()
            .catch((e) => Log.log(`[${this.tag}] ALERT: scalp pass failed: ${e?.message ?? e}`))
            .finally(() => { this.scalpWork = null; }); // not awaited: a buy can wait minutes and must not hold up the straddle's ticks
        const now = this.now();
        const today = localDayKey();
        const ltp = Number(quote.ltp);
        if (this.entering || !(ltp > 0) || this.state.entryDay === today || !this.entryDue(now)) return;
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
        this.state = { ...this.emptyState(), entryDay: today, scalps: (this.state.scalps ?? []).filter((c) => c.status === 'open' || c.status === 'buying') };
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
            if (message.includes(NOT_PLACED_TAG) || message.includes(NOT_FILLED_TAG)) leg.status = 'failed';
            Log.log(`[${this.tag}] ALERT: ${broker} ${leg.tsym}: buy ${leg.status === 'failed' ? 'did not happen, nothing bought' : 'outcome UNKNOWN, check the broker'}: ${message}`);
        }
        await this.save();
        if (leg.status === 'open') {
            this.watch(leg);
            Log.log(`[${this.tag}] ${broker}: bought ${leg.tsym} ${leg.qty} @ ${leg.buyPrice} - sold at ${this.targetPercent()}% combined profit, else ${this.state.exitDay} ${EXIT_TIME}`);
        }
    }

    canHandleOptionQuote(quote: OptionQuote): boolean {
        return (this.straddleExists() && this.state.legs.some((l) => l.token === quote.token)) || this.openScalps().some((c) => c.token === quote.token);
    }

    async processOptionQuote(quote: OptionQuote): Promise<void> {
        if (!this.enabled || !this.loaded) return;
        const ltp = Number(quote.ltp);
        if (!(ltp > 0)) return;
        this.quotes.set(quote.token, { ltp, at: this.now().getTime() });
        await this.checkScalpStop(quote.token, ltp);
        await this.checkTarget();
        await this.sellTargetHit();
    }

    private scalpStopTriedAt = new Map<Scalp, number>();
    private async checkScalpStop(token: string, ltp: number): Promise<void> {
        for (const scalp of this.openScalps().filter((c) => c.token === token)) {
            const stop = scalp.buyPrice - SCALP_STOP_POINTS;
            if (!scalp.stopHit) {
                if (ltp > stop + 1e-9) continue;
                scalp.stopHit = true;
                Log.log(`[${this.tag}] scalp ${scalp.broker}: STOP on ${scalp.tsym}: ltp ${ltp} <= ${stop.toFixed(2)}`);
                await this.save();
            }
            if (this.now().getTime() - (this.scalpStopTriedAt.get(scalp) ?? 0) < SCALP_STOP_RETRY_MS) continue;
            this.scalpStopTriedAt.set(scalp, this.now().getTime());
            await this.manageScalp(scalp).catch((e) => Log.log(`[${this.tag}] ALERT: scalp ${scalp.broker} ${scalp.tsym}: stop sell failed, retried: ${e?.message ?? e}`));
        }
    }

    // Per broker: the open legs' value against their buy cost. Not judged while a leg of that broker is still being bought (the pair is
    // incomplete), nor until every open leg has a fresh premium.
    private async checkTarget(): Promise<void> {
        if (this.entering) return;
        let hit = false;
        for (const broker of new Set(this.state.legs.map((l) => l.broker))) {
            const legs = this.state.legs.filter((l) => l.broker === broker);
            const open = legs.filter((l) => l.status === 'open');
            if (open.length === 0 || legs.some((l) => l.status === 'buying') || open.some((l) => l.targetHit)) continue;
            const fresh = open.every((l) => this.now().getTime() - (this.quotes.get(l.token)?.at ?? 0) <= STALE_QUOTE_MS);
            if (!fresh) continue;
            const cost = open.reduce((s, l) => s + l.buyPrice * l.qty, 0);
            const value = open.reduce((s, l) => s + this.quotes.get(l.token)!.ltp * l.qty, 0);
            const target = cost * (1 + this.targetPercent() / 100);
            if (value < target - 1e-6) continue;
            Log.log(`[${this.tag}] ${broker}: combined target: value ${value.toFixed(2)} >= ${target.toFixed(2)} (cost ${cost.toFixed(2)})`);
            for (const leg of open) leg.targetHit = true;
            hit = true;
        }
        if (hit) await this.save();
    }

    private async sellTargetHit(): Promise<void> {
        await Promise.all(this.state.legs.filter((l) => l.status === 'open' && l.targetHit).map((l) => this.sellLeg(l, 'combined target')));
    }

    private async timeExit(): Promise<void> {
        const { exitDay } = this.state;
        if (!exitDay) return;
        const now = this.now();
        const today = isoDay(now);
        if (today < exitDay || (today === exitDay && !isPastTime(EXIT_TIME, EXIT_TIME, now))) return;
        await Promise.all(this.state.legs.filter((l) => l.status === 'open').map((l) => this.sellLeg(l, `time exit (${exitDay} ${EXIT_TIME})`)));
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
        // Both are watched while either is held (the scalp compares them), and a token stays watched while a scalp on it needs its stop.
        if (!this.straddleExists()) for (const l of this.state.legs) if (!this.openScalps().some((c) => c.token === l.token)) unwatchTokenOnSource('ant', l.token, this, l.exchange);
    }

    private openScalps(): Scalp[] { return (this.state.scalps ?? []).filter((c) => c.status === 'open'); }

    // ---- half-hourly scalp ----

    scalpWork: Promise<void> | null = null;
    private scalpManagedAt = 0;

    private get scalpUser(): string { return this.userId + SCALP_SUFFIX; }

    private async runScalp(): Promise<void> {
        const now = this.now();
        if (now.getTime() - this.scalpManagedAt >= RETRY_MS) {
            this.scalpManagedAt = now.getTime();
            for (const scalp of (this.state.scalps ?? []).filter((c) => c.status === 'open' || c.status === 'buying')) await this.manageScalp(scalp);
        }
        await this.halfHour();
    }

    private async scalpHeld(scalp: Scalp): Promise<{ qty: number; price: number }> {
        const rows = ((await OrderClient.getInstance().getOpenTrades(this.scalpUser)) as Trade[])
            .filter((t) => t.tsym === scalp.tsym && (t.broker ?? 'kite') === scalp.broker && Number(t.quantity) > 0);
        const qty = rows.reduce((s, t) => s + Number(t.quantity), 0);
        return { qty, price: qty > 0 ? rows.reduce((s, t) => s + Number(t.price) * Number(t.quantity), 0) / qty : 0 };
    }

    // Keeps the +2 sell resting (it lapses at the day's close), takes over a late fill, and sells out on the exit day.
    private scalpBusy = new Set<Scalp>();
    private async manageScalp(scalp: Scalp): Promise<void> {
        if (this.scalpBusy.has(scalp)) return; // one sell / re-place at a time: the stop tick and the periodic pass both come here
        this.scalpBusy.add(scalp);
        try {
            await this.manageScalpOnce(scalp);
        } finally {
            this.scalpBusy.delete(scalp);
        }
    }

    private scalpClosed(scalp: Scalp): void {
        scalp.status = 'closed';
        if (!this.straddleExists()) unwatchTokenOnSource('ant', scalp.token, this, scalp.exchange);
    }

    private async manageScalpOnce(scalp: Scalp): Promise<void> {
        const client = OrderClient.getInstance();
        const now = this.now();
        const today = isoDay(now);
        const due = scalp.stopHit || today > scalp.exitDay || (today === scalp.exitDay && isPastTime(SCALP_EXIT_TIME, SCALP_EXIT_TIME, now));
        const held = await this.scalpHeld(scalp);
        if (scalp.status === 'buying') {
            if (held.qty > 0) {
                Object.assign(scalp, { status: 'open', qty: held.qty, buyPrice: held.price });
                watchTokenOnSource('ant', scalp.token, this, scalp.exchange);
            }
            // Nothing in the books and no buy resting: the order never filled.
            else if ((await client.getPendingBuys(this.scalpUser, scalp.broker, scalp.tsym)).length === 0) scalp.status = 'failed';
            await this.save();
            if ((scalp.status as Scalp['status']) !== 'open') return;
        }
        if (!(held.qty > 0)) {
            this.scalpClosed(scalp);
            Log.log(`[${this.tag}] scalp ${scalp.broker} ${scalp.tsym}: sold`);
            await this.save();
            return;
        }
        if (due) {
            const cancel = await client.cancelRestingLimitSells(this.scalpUser, { tradingSymbol: scalp.tsym, broker: scalp.broker });
            if (cancel.cancelFailed) throw new Error(`could not cancel the resting sell of ${scalp.tsym}`);
            const left = (await this.scalpHeld(scalp)).qty;
            if (left > 0) {
                Log.log(`[${this.tag}] scalp ${scalp.broker}: selling ${left} ${scalp.tsym} - ${scalp.stopHit ? 'stop' : `exit day ${scalp.exitDay} ${SCALP_EXIT_TIME}`}`);
                await this.ops(scalp.broker).sell(this.scalpUser, scalp.tsym, scalp.token, left, scalp.exchange);
            }
            return;
        }
        const resting = (await client.getPendingSells(this.scalpUser, scalp.broker, scalp.tsym)).reduce((s, o) => s + Number(o.quantity), 0);
        if (resting >= held.qty) return;
        const price = roundToTick(scalp.buyPrice + SCALP_TARGET_POINTS);
        const perOrder = Math.floor(NIFTY_FREEZE_QUANTITY / INDEX_LOT_SIZE.NIFTY) * INDEX_LOT_SIZE.NIFTY;
        for (let left = held.qty - resting; left > 0; left -= perOrder) {
            await client.brokerPlaceLimitSellBare(this.scalpUser, { broker: scalp.broker, tradingSymbol: scalp.tsym, instrumentToken: scalp.token, quantity: Math.min(left, perOrder), price, exchange: scalp.exchange });
        }
        Log.log(`[${this.tag}] scalp ${scalp.broker}: limit SELL ${held.qty - resting} ${scalp.tsym} @ ${price} resting`);
    }

    private async halfHour(): Promise<void> {
        const now = this.now();
        const minutes = now.getHours() * 60 + now.getMinutes();
        const at = minutes - ((minutes - MARKET_OPEN) % 30);
        const slot = `${isoDay(now)} ${at}`;
        if (at < SCALP_FIRST_SLOT || at > SCALP_LAST_SLOT || this.entering || !this.straddleExists() || this.state.snapshot?.slot === slot) return;
        const amount = Number(this.cfg().scalpAmount ?? 0);
        if (!(amount > 0)) return;
        const ce = this.state.legs.find((l) => l.right === 'CE'), pe = this.state.legs.find((l) => l.right === 'PE');
        const price = (leg?: StraddleLeg) => {
            const q = leg && this.quotes.get(leg.token);
            return q && now.getTime() - q.at <= STALE_QUOTE_MS ? q.ltp : null;
        };
        const cePrice = price(ce), pePrice = price(pe);
        if (cePrice === null || pePrice === null) return; // tried again on the next tick
        const last = this.state.snapshot;
        this.state.snapshot = { slot, ce: cePrice, pe: pePrice };
        if (!(await this.save()) || !last) return;
        const ceRise = cePrice - last.ce, peRise = pePrice - last.pe;
        const leg = ceRise > peRise && ceRise > 0 ? ce! : peRise > ceRise && peRise > 0 ? pe! : null;
        Log.log(`[${this.tag}] half hour: CE ${cePrice} (${ceRise.toFixed(2)}), PE ${pePrice} (${peRise.toFixed(2)}) - ${leg ? `buying ${leg.right}` : 'neither favoured'}`);
        if (!leg) return;
        const exitDay = this.state.exitDay!;
        if (isoDay(now) > exitDay || (isoDay(now) === exitDay && isPastTime(EXIT_TIME, EXIT_TIME, now))) return;
        for (const broker of new Set(this.state.legs.map((l) => l.broker))) {
            const own = this.state.legs.find((l) => l.broker === broker && l.right === leg.right);
            if (own) await this.buyScalp(own, amount, exitDay);
        }
    }

    private async buyScalp(leg: StraddleLeg, amount: number, exitDay: string): Promise<void> {
        const scalps = this.state.scalps ?? (this.state.scalps = []);
        if (scalps.some((c) => c.broker === leg.broker && (c.status === 'open' || c.status === 'buying'))) {
            Log.log(`[${this.tag}] scalp ${leg.broker}: the previous one is still open - skipped`);
            return;
        }
        const premium = this.quotes.get(leg.token)!.ltp;
        const quantity = Math.floor(amount / (premium * INDEX_LOT_SIZE.NIFTY)) * INDEX_LOT_SIZE.NIFTY;
        if (!(quantity > 0)) {
            Log.log(`[${this.tag}] ALERT: scalpAmount ${amount} does not buy one lot of ${leg.tsym} at ${premium} - skipped`);
            return;
        }
        const scalp: Scalp = { broker: leg.broker, right: leg.right, tsym: leg.tsym, token: leg.token, exchange: leg.exchange, qty: quantity, buyPrice: 0, status: 'buying', exitDay };
        this.state.scalps = [...scalps.filter((c) => c.broker !== leg.broker), scalp];
        if (!(await this.save())) { this.state.scalps = scalps; return; }
        try {
            const trade = await this.ops(leg.broker).buy(this.scalpUser, leg.tsym, leg.token, quantity, leg.exchange, premium);
            Object.assign(scalp, { qty: Number(trade.quantity), buyPrice: Number(trade.price) });
            if (scalp.qty > 0 && scalp.buyPrice > 0) {
                scalp.status = 'open';
                watchTokenOnSource('ant', scalp.token, this, scalp.exchange);
            }
        } catch (e: any) {
            const message = String(e?.message ?? e);
            if (message.includes(NOT_PLACED_TAG)) scalp.status = 'failed';
            Log.log(`[${this.tag}] ALERT: scalp ${leg.broker} ${leg.tsym}: buy ${scalp.status === 'failed' ? 'refused' : 'not confirmed, the books are checked'}: ${message}`);
        }
        await this.save();
        if (scalp.status === 'open') await this.manageScalp(scalp);
    }

    updateTrade = async (_trade: Trade): Promise<void> => {}; // the buy and sell calls already return their results
}
