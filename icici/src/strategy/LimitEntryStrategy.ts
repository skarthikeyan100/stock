import { BrokerRetry } from '../util/brokerRetry';
import { bookPlatformSoldLegs } from './platformSells';
import { carryOver, reportCarried, CarriedBatch, CarriedInput } from './dayRollover';
import * as fs from 'fs';
import { expiryDayOverrideOf } from '../util/expirySkip';
import * as path from 'path';
import Log from '../util/Log';
import { Strategy } from './strategy';
import { localDayKey } from './dayKey';
import { NiftyQuote, OptionQuote, Trade } from '../model/model';
import { OrderCancelledNotification, NOT_PLACED_TAG } from '../ipc/orderProtocol';
import OrderClient from '../processes/strategies/OrderClient';
import { PRICE_BAND_REJECTION } from '../util/notPlaced';
import configService from '../prism/ConfigService';
import { StrategyInstanceConfig } from '../prism/AppConfig';
import { roundToTick } from '../util/tick';
import { NIFTY_FREEZE_QUANTITY, SENSEX_FREEZE_QUANTITY, INDEX_LOT_SIZE } from '../constants';
import { configuredBrokersOf, normalizeBrokerName } from '../util/brokerName';
import { splitIntoFreezeQtyChunks } from '../util/quantityChunks';
import { isPastEodClose } from '../util/eodClose';
import { exchangeForTsym } from '../util/underlyings';
import { isGlobalMaxProfitLatched } from './globalMaxProfitLatch';
import { watchTokenOnSource, unwatchTokenOnSource } from '../processes/strategies/tokenRouter';
import { HalfTrailState, stepHalfTrail } from './halfTrail';
import type { RecState } from './recommendationCycle';
import type { ExState } from './expiryCycle';
import { CheckpointState, FiveMinuteCloses, checkpointTrigger, lockedStop, SECOND_TARGET_FACTOR } from './checkpointTrail';

// Shared engine of RecommendationStrategy and NiftyChangeStrategy: one LIMIT buy per configured broker, sized from a rupee budget (per broker: every broker gets its own full amount),
// then an exit the subclass chooses once the entry has filled. Owns everything that is the same for both: per-broker legs, state
// persisted to disk (a restart must never place the same entry twice), fill and cancel accounting, the entry timeout, the
// end-of-day cancel/close and the retry of a failed exit placement.
//
// Only ever one cycle (one set of legs) is live at a time: a new cycle is refused while any leg is still resting or holding a
// position, because fills are attributed to a leg by (broker, tradingSymbol) and two cycles on one contract would be ambiguous.

const LOT_SIZE: Record<string, number> = INDEX_LOT_SIZE;
const FREEZE_QTY: Record<string, number> = { NIFTY: NIFTY_FREEZE_QUANTITY, SENSEX: SENSEX_FREEZE_QUANTITY };
const HOUSEKEEPING_INTERVAL_MS = 1000;
const RETRY_BACKOFF_MS = 30_000;
const MAX_EXIT_ATTEMPTS = 10;

export type LegStatus = 'placing' | 'resting' | 'filled' | 'closed' | 'cancelled' | 'failed';
// 'target': no sell is resting; the leg is watched on ticks and a limit sell goes in only once the option reaches `targetTrigger` (see deferTargetExit).
export type ExitKind = 'gtt' | 'exitMonitor' | 'resting' | 'self' | 'target' | 'none';

export interface Leg {
    broker: string;
    tsym: string;
    token: string;
    exchange: 'NFO' | 'BFO';
    qty: number; // quantity ordered; shrunk to what actually filled once the entry order is cancelled
    price: number; // limit price of the entry order
    orderId?: string; // the first entry order (kept for state files written before `chunks` existed)
    // One resting limit buy per freeze-quantity chunk of the entry (an entry above the exchange freeze quantity is split, each order at the
    // same price). `filled` is attributed by the fill's order id; `cancelled` is set when the broker cancels/rejects that one order.
    chunks?: { id: string; qty: number; filled: number; cancelled?: boolean }[];
    status: LegStatus;
    placedAt: number;
    filledQty: number;
    boughtValue: number;
    soldQty: number;
    soldValue: number;
    latchCancelAt?: number; // last time the entry cancel for the global max-profit latch was tried (throttle)
    entryCancelled?: boolean; // the entry order was cancelled; no fills beyond `qty` are expected
    exit?: ExitKind;
    exitAttempts?: number;
    exitRetryAt?: number;
    topUpFails?: number; // consecutive failed attempts to extend the exit over later fills (backs the retry off; reset on success)
    topUpRetryAt?: number; // earliest time the next top-up is tried after a failure (a NEW fill bypasses it)
    topUpFailedAt?: number; // filledQty when the last top-up failed
    exitQty?: number; // quantity the exit currently covers; below filledQty while later partial fills still need protecting
    exitTarget?: number; // RecommendationStrategy: the target price the exit was placed at (rebased to the fill), so a later fill's resting sell uses the same one
    stop?: number; // tick-driven stop: market out when the option's LTP falls to this (set only for a self-managed exit)
    targetTrigger?: number; // exit 'target': the option's LTP at which the limit sell is placed
    targetSellQty?: number; // exit 'target': quantity the target sell covers; set BEFORE the order goes out, so a later fill is topped up and a retry never doubles it
    targetSellPrice?: number; // exit 'target': the limit price of that sell
    targetRetryAt?: number; // exit 'target': earliest time a refused (definitely not placed) target sell is tried again
    // RecommendationStrategy: per entry order id, the last still-pending ALERT (epoch ms, and the quantity filled then as far as known). Saved, so a restart does not repeat it.
    pendingAlerts?: Record<string, { at: number; filled: number }>;
    halfTrail?: HalfTrailState; // half sold at the target by a resting limit, the rest trailed (see halfTrail.ts); set by placeHalfTrailExit
    checkpoint?: CheckpointState; // half sold at market on a 5-minute option candle close at the checkpoint, stop of the rest moved (see checkpointTrail.ts); set by placeCheckpointExit
    closing?: boolean; // an EOD/stop close is in flight or done - never started twice
    closeAgain?: boolean; // entry quantity filled after a market close of the leg: it is closed too (retried until it goes out)
    closingFor?: number; // the filled quantity a market close in progress was sized for
    entryUnknown?: boolean; // the entry order's outcome is unknown (it may be live at the broker): never bought again blind
    // A calculated stop has triggered (stopRestsAtPrice): a limit sell at `price` is to rest until filled; `covered` = the filled quantity it was
    // last placed for. Saved before the order goes out: no target sell is placed over it, also after a restart.
    stopSell?: { price: number; covered: number };
    outcomeRecorded?: boolean;
    platformClosed?: boolean; // closed by the platform's OWN sell that filled while the strategy was disabled (lock-profits / latch), booked by reconcile
}

export interface State {
    day: string;
    keys: string[]; // cycle keys already started today (a restart must not repeat one)
    legs: Record<string, Leg>;
    // NiftyChangeStrategy only: Nifty's LTP at the last slot evaluated today, kept here so a restart still has the reference.
    slotPrice?: number | null;
    // OptimizedTradeStrategy only: the side (CE/PE) the previous slot agreed on today (null = none), durable like slotPrice.
    slotSide?: string | null;
    // Broker order ids of the sells this strategy's fill handler (or a reconcile that attributed a platform sell) already booked. sellIdsTracked is set only on a state
    // created by code that records them: a state without it is legacy and its reconcile falls back to quantities (see platformSells.ts).
    sellIdsTracked?: boolean;
    seenSells?: string[];
    sellQtys?: Record<string, number>; // quantity booked from each order's fill events (see platformSells.ts SeenSells.partQty)
    carried?: CarriedBatch[]; // what earlier days left unresolved (see dayRollover.ts)
    // RecommendationStrategy only: the recommendation's identity apart from target/stop (contract, entry, offset, amount). Lets a later edit of
    // target/stop on the SAME open trade be told apart from a new recommendation (see adjustOpenTrade).
    baseKey?: string;
    // RecommendationStrategy only: repeat / reverse progress (stage, brokers still in, the reverse watch); durable across a restart.
    rec?: RecState;
    // ExpiryStrategy only: each broker's cycle, pending entry and retry count (durable, so a restart resumes it; see expiryCycle.ts).
    ex?: ExState;
    // Signature of the cycle state onCycleEnded last ran for (see endIfIdle). Durable, so a restart does not end the same cycle again.
    endedSig?: string;
    // GammaBurstStrategy only: epoch ms when its last trade closed (the 1-minute wait before the next entry; durable across a restart).
    cycleEndedAt?: number;
    // GammaBurst and Expiry (maxProfitableTrades): today's closed trades, `<broker>|<leg placedAt>` -> realized P&L. Outlives the leg, which the next cycle replaces.
    tradePnl?: Record<string, number>;
}

export interface ResolvedEntry {
    index: 'NIFTY' | 'SENSEX';
    strike: number;
    right: 'CE' | 'PE';
    // 0/absent = the nearest expiry (the existing behaviour), 1 = the next expiry (NextWeekStrategy).
    expiryOffset?: number;
}

export abstract class LimitEntryStrategy extends Strategy {
    readonly reconcilesOnEnable = true; // sells filled while disabled are booked when it is enabled again
    protected state: State = { day: localDayKey(), keys: [], legs: {}, sellIdsTracked: true, seenSells: [] };
    private loaded = false;
    private busy = false;
    private lastHousekeeping = 0;
    private placing = false;
    private placingLegs = new Set<Leg>(); // legs whose entry orders are still being placed: a fill can land before its order id is recorded

    protected abstract readonly logTag: string;
    protected abstract readonly strategyType: string;
    // Called once an entry leg is fully filled (or cancelled with a partial fill): place the exit. Throw to have it retried.
    protected abstract placeExit(leg: Leg): Promise<void>;
    // More of the entry filled after the exit was placed: cover the extra `delta` (a resting-sell exit sells `delta` more at the target;
    // a GTT is re-attached for the whole quantity). Throw to have it retried.
    protected abstract topUpExit(leg: Leg, delta: number): Promise<void>;
    // The subclass's own per-tick work (slot firing / one-shot placement). Runs only while enabled.
    protected abstract onNiftyTick(quote: NiftyQuote): Promise<void>;
    // Called once the cycle is over: no leg holds or rests and no entry is still open (sold out, cancelled with nothing filled, or every
    // broker's entry refused). Nothing by default; RecommendationStrategy disables its block in config.yml here.
    protected async onCycleEnded(): Promise<void> {}
    // Minutes an entry may stay open before it is cancelled: settings.entryTimeoutMinutes is the global, a block's own entryTimeoutMinutes
    // overrides it (same lookup as target / completeStop). 0 / unset = no timeout. RecommendationStrategy returns 0 (it logs instead, below).
    protected entryTimeoutMinutes(): number {
        return Number(this.setting('entryTimeoutMinutes'));
    }
    // Called once per housekeeping pass (before the end of day only) for every leg whose entry is still open at the broker. Nothing by default.
    protected async onEntryPending(_leg: Leg, _now: number): Promise<void> {}
    // The last startCycle was refused by a broker's price band (definite, nothing placed). The key stays used for the day (no blind retry on
    // every tick), but a subclass that disables its block when a cycle ends should not: fixing the prices makes a new key.
    protected priceBandRefusal = false;

    receive(oldStats: any, newStats: any) {}

    protected cfg(): StrategyInstanceConfig {
        return configService.getInstanceConfig(this.strategyType, this.userId);
    }

    protected brokers(): string[] {
        return configuredBrokersOf(this.cfg() as any);
    }

    protected index(): 'NIFTY' | 'SENSEX' {
        return (this.cfg() as any).index === 'SENSEX' ? 'SENSEX' : 'NIFTY';
    }

    // ---- persistence ----

    private stateFile(): string {
        return path.join(__dirname, `../../.${this.strategyType}.${this.userId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    }

    private stateUnreadable = false;

    private ensureLoaded(): void {
        const today = localDayKey();
        if (this.loaded && this.state.day === today) return;
        this.loaded = true;
        this.stateUnreadable = false;
        let fresh: State = { day: today, keys: [], legs: {}, sellIdsTracked: true, seenSells: [] };
        let earlier: State | null = null; // an earlier day's state: what it left unfinished is checked against the platform's own sells (dayRollover.ts)
        try {
            const raw = JSON.parse(fs.readFileSync(this.stateFile(), 'utf8')) as State;
            if (raw?.day === today) {
                fresh = raw;
                // A persisted `exitRetryAt === -1` ("exit placement in flight") is meaningless after a restart and would stop the exit from ever
                // being placed: clear it. (`closing` is left alone: the checkpoint/half-sell flows use it too.)
                for (const leg of Object.values(fresh.legs ?? {})) {
                    if (leg.exitRetryAt === -1) { leg.exitRetryAt = undefined; Log.log(`[${this.logTag}] ${leg.tsym}: cleared a stale 'exit placement in flight' marker after restart`); }
                }
            } else if (raw?.legs) {
                earlier = raw;
            }
        } catch (e: any) {
            // ENOENT = no state yet (normal first run). Any other failure (a truncated/corrupt file) must NOT read as "nothing fired and
            // nothing held": that would re-fire today's slots. Fail closed - save() refuses, so no order is placed until the file is fixed.
            if (e?.code !== 'ENOENT') {
                this.stateUnreadable = true;
                Log.log(`[${this.logTag}] ALERT: state file ${this.stateFile()} exists but could not be read (${e?.message ?? e}) - no order will be placed until it is fixed or removed, then restart`);
            }
        }
        this.state = fresh;
        for (const leg of Object.values(this.state.legs)) this.rewatch(leg);
        if (earlier) {
            const carried = carryOver(earlier, this.carriedFrom(earlier));
            if (carried.length > 0) this.state.carried = carried;
        }
        this.rolloverCheck = this.checkCarried();
    }

    private rolloverCheck: Promise<void> = Promise.resolve();

    // A previous day's leg that never closed is not managed any more (strategies hold no state across days): say so, once, unless the platform's own
    // sells closed it or it is a paper leg; its record stays in today's state (see dayRollover.ts). A resting / placing entry may have filled without
    // the strategy being told, so only sells of the whole ordered quantity explain it; a filled leg needs what it is recorded to still hold.
    private carriedFrom(old: State): CarriedInput[] {
        return Object.values(old.legs).map((l) => ({
            broker: l.broker, tsym: l.tsym, open: l.status === 'filled' || l.status === 'resting' || l.status === 'placing',
            remaining: (l.status === 'filled' ? l.filledQty : l.qty) - l.soldQty,
            accounted: l.status === 'closed' ? l.filledQty : l.soldQty,
            record: l,
            alert: `${l.broker} ${l.tsym} from ${old.day} was still ${l.status} (filled ${l.filledQty}, sold ${l.soldQty}) when the day rolled over - check the broker position by hand`,
        }));
    }

    private checkCarried(): Promise<void> {
        if (!this.state.carried?.length) return Promise.resolve();
        return reportCarried({ tag: this.logTag, userId: this.userId, batches: this.state.carried, persist: () => { this.save(); } });
    }

    // Returns false when the state could not be written. Callers that are about to place an order must then not place it.
    protected save(): boolean {
        if (this.stateUnreadable) return false; // the persisted state could not be read: overwriting it would destroy it
        try {
            // Temp file + rename: a crash or full disk mid-write must leave the previous, readable file.
            const file = this.stateFile();
            const tmp = `${file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(this.state));
            fs.renameSync(tmp, file);
            return true;
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: could not persist state: ${e?.message ?? e}`);
            return false;
        }
    }

    // Back-off and broker pause of every order this engine sends again after a failure (util/brokerRetry.ts); keys are `<what>:<broker>[|<tsym>]`.
    protected retry = new BrokerRetry();

    // True = a triggered stop is a limit sell at the stop price that rests until filled (restStop), not a market-priced close.
    protected stopRestsAtPrice(): boolean { return false; }

    // True once the subclass's own last-entry time has passed: no further buy order is sent and a resting entry is cancelled. Exits are not affected.
    protected entryWindowEnded(): boolean { return false; }

    // ---- helpers for subclasses ----

    protected legs(): Leg[] {
        return Object.values(this.state.legs);
    }

    protected isActive(leg: Leg): boolean {
        return leg.status === 'placing' || leg.status === 'resting' || (leg.status === 'filled' && leg.soldQty < leg.filledQty);
    }

    protected hasActiveLeg(): boolean {
        return this.legs().some((l) => this.isActive(l));
    }

    // An entry order still open at the broker: not cancelled, not refused, and not every share filled. Its leg can already be
    // 'closed' (the part that filled was sold) while the rest of the entry can still fill, so it keeps the cycle alive.
    protected entryOpen(leg: Leg): boolean {
        return !leg.entryCancelled && leg.status !== 'failed' && leg.status !== 'cancelled' && leg.filledQty < leg.qty;
    }

    // Fires onCycleEnded once nothing is live. Called from the paths where a cycle can end, and from housekeeping so a restart that finds
    // the last leg already closed still ends the cycle. Guarded by a started cycle: a block that has not traded yet is never "ended".
    private async endIfIdle(): Promise<void> {
        if (this.state.keys.length === 0) return;
        if (this.legs().some((l) => this.isActive(l) || this.entryOpen(l))) return;
        // Once per ended state, not once per call (housekeeping calls this every second). The signature is the cycle keys plus every leg's
        // fill/sell totals, so a second cycle later the same day, or a fill/sell that lands after the cycle "ended", is a new state and
        // ends it again (with the corrected totals). It is saved, so a restart of an already-ended cycle does nothing, while a restart
        // that finds a cycle ended but never reported (no signature yet) still reports it. Set before the await: a concurrent call skips.
        const sig = this.state.keys.join(',') + '|' + this.legs().map((l) => `${l.token}:${l.status}:${l.filledQty}:${l.soldQty}:${l.soldValue}`).join(';');
        if (this.state.endedSig === sig) return;
        this.state.endedSig = sig;
        this.save();
        await this.onCycleEnded();
    }

    // Durable per-day value used by NiftyChangeStrategy as the previous slot's Nifty price (null = none recorded today).
    protected getSlotPrice(): number | null {
        this.ensureLoaded();
        return this.state.slotPrice ?? null;
    }

    protected setSlotPrice(price: number | null): void {
        this.ensureLoaded();
        if ((this.state.slotPrice ?? null) === price) return;
        this.state.slotPrice = price;
        this.save();
    }

    // Durable per-day value used by OptimizedTradeStrategy: the side its previous slot agreed on (null = none recorded today).
    protected getSlotSide(): string | null {
        this.ensureLoaded();
        return this.state.slotSide ?? null;
    }

    protected setSlotSide(side: string | null): void {
        this.ensureLoaded();
        if ((this.state.slotSide ?? null) === side) return;
        this.state.slotSide = side;
        this.save();
    }

    protected cycleStarted(key: string): boolean {
        this.ensureLoaded();
        return this.state.keys.includes(key);
    }

    // The per-block value of skipNearestExpiryOnExpiryDay used when this strategy looks up its contract (undefined = the global setting).
    // A subclass that must trade the expiring contract on its own expiry day overrides this.
    protected skipNearestExpiryDay(): boolean | undefined {
        return expiryDayOverrideOf(this.cfg());
    }

    // When the last trade of this strategy closed (epoch ms), or undefined. Durable (saved with the state).
    protected cycleEndedAt(): number | undefined {
        this.ensureLoaded();
        return this.state.cycleEndedAt;
    }

    protected markCycleEndedAt(at: number): void {
        this.ensureLoaded();
        this.state.cycleEndedAt = at;
        this.save();
    }

    // Records the P&L of every fully sold leg. Keyed by the leg, so partial sells, a late fill that reopens it, or a repeat call stay one trade.
    protected recordClosedTrades(): void {
        this.ensureLoaded();
        let changed = false;
        for (const leg of this.legs()) {
            if (!(leg.filledQty > 0) || leg.soldQty < leg.filledQty) continue;
            const key = `${leg.broker}|${leg.placedAt}`;
            const pnl = Math.round((leg.soldValue - leg.boughtValue) * 100) / 100;
            const all = this.state.tradePnl ?? (this.state.tradePnl = {});
            if (all[key] !== pnl) { all[key] = pnl; changed = true; }
        }
        if (changed) this.save();
    }

    // Today's profitable trades minus losing trades on one broker (a breakeven trade counts as neither).
    protected netProfitableTrades(broker: string): number {
        this.ensureLoaded();
        return Object.entries(this.state.tradePnl ?? {}).filter(([k]) => k.startsWith(`${broker}|`)).reduce((sum, [, pnl]) => sum + Math.sign(pnl), 0);
    }

    // Records a cycle key as used without placing anything (a skipped or refused slot), so a restart cannot revive it.
    protected markCycle(key: string): void {
        this.ensureLoaded();
        if (!this.state.keys.includes(key)) { this.state.keys.push(key); this.save(); }
    }

    protected avgPrice(leg: Leg): number {
        return leg.filledQty > 0 ? leg.boughtValue / leg.filledQty : leg.price;
    }

    // Total entry quantity: whole lots that fit the rupee budget at `price`. Above one freeze quantity it is placed as several orders.
    protected sizeOrder(budget: number, price: number, index: 'NIFTY' | 'SENSEX'): number {
        const lot = LOT_SIZE[index];
        if (!(price > 0) || !(budget > 0)) return 0;
        return Math.floor(budget / (price * lot)) * lot;
    }

    private rewatch(leg: Leg): void {
        if (leg.stop && leg.status === 'filled' && leg.soldQty < leg.filledQty) this.armSelfStop(leg);
        if (leg.exit === 'target' && leg.targetSellQty === undefined && leg.status === 'filled' && leg.soldQty < leg.filledQty) this.armSelfStop(leg);
        if (leg.halfTrail && leg.status === 'filled' && leg.soldQty < leg.filledQty) this.armSelfStop(leg);
        if (leg.checkpoint && leg.status === 'filled' && leg.soldQty < leg.filledQty) this.armSelfStop(leg);
    }

    // ---- checkpoint on a 5-minute option candle close (opt-in: a subclass's placeExit calls placeCheckpointExit; pure rules in checkpointTrail.ts) ----
    // Self-managed: nothing rests at the broker. The tick stop covers the whole leg; when a 5-minute candle closes at or above the checkpoint half
    // the quantity is sold at market and the rest gets the stop `close - 2` and the second target (buy + 1.5 x target), both watched on ticks.
    protected async placeCheckpointExit(leg: Leg, targetDist: number, stop: number, halfQty: number): Promise<void> {
        const avg = this.avgPrice(leg);
        if (leg.checkpoint) { // placed before a restart / retry: keep its phase, just make sure the exit is armed
            leg.exit = 'self';
            leg.exitQty = undefined;
            this.save();
            this.armSelfStop(leg);
            return;
        }
        const checkpoint = roundToTick(avg + targetDist);
        const target2 = roundToTick(avg + targetDist * SECOND_TARGET_FACTOR);
        leg.checkpoint = { halfQty, checkpoint, target2, phase: 'watch' };
        leg.stop = stop;
        leg.exit = 'self';
        this.save();
        this.armSelfStop(leg);
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym} qty=${leg.filledQty} avg=${avg.toFixed(2)}: stop ${stop} on ticks; a 5-min candle close >= ${checkpoint} sells ${halfQty} and moves the stop of the other ${leg.filledQty - halfQty} to close-2; that rest targets ${target2}`);
    }

    // A later entry fill: before the checkpoint the half follows floor(lots/2) of the new quantity; afterwards the extra joins the rest. The tick stop already covers the whole leg.
    protected async topUpCheckpoint(leg: Leg, lot: number): Promise<void> {
        const cp = leg.checkpoint;
        if (!cp || cp.phase !== 'watch' || cp.sellQty !== undefined) return;
        cp.halfQty = Math.max(cp.halfQty, Math.floor(leg.filledQty / lot / 2) * lot);
        this.save();
    }

    private closes = new WeakMap<Leg, FiveMinuteCloses>();
    private checkpointBusy = new WeakSet<Leg>();
    // Per tick for a checkpoint leg: judges finished 5-minute candles, sells the half once, moves the stop, exits the rest at the second target.
    private async onCheckpointTick(leg: Leg, ltp: number): Promise<void> {
        const cp = leg.checkpoint!;
        if (cp.phase === 'moved') {
            if (ltp > 0 && ltp >= cp.target2) {
                Log.log(`[${this.logTag}] SECOND TARGET on ${leg.broker} ${leg.tsym}: ltp ${ltp} >= ${cp.target2}`);
                await this.closeLeg(leg, 'target');
            }
            return;
        }
        let tracker = this.closes.get(leg);
        if (!tracker) { tracker = new FiveMinuteCloses(); this.closes.set(leg, tracker); }
        const close = tracker.onTick(ltp, Date.now());
        if (cp.trigger === undefined && close !== undefined && checkpointTrigger(cp, close)) {
            cp.trigger = close; // the half sell is tried once; the stop moves whatever its outcome
            this.save();
            Log.log(`[${this.logTag}] CHECKPOINT: 5-min candle of ${leg.tsym} closed at ${close} >= ${cp.checkpoint}`);
        }
        if (cp.trigger === undefined || this.checkpointBusy.has(leg)) return;
        this.checkpointBusy.add(leg);
        try {
            const remainingBefore = leg.filledQty - leg.soldQty;
            const qty = cp.sellQty === undefined ? Math.min(cp.halfQty, remainingBefore) : 0;
            if (qty > 0) {
                cp.sellQty = qty; // claimed before the await
                this.save();
                try {
                    await OrderClient.getInstance().chunkedSquareOff(this.userId, { tradingSymbol: leg.tsym, quantity: qty, broker: leg.broker as any });
                } catch (e: any) {
                    // Refused or unknown: never retried (it may have sold); the stop of the rest still moves below.
                    Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: checkpoint half sell of ${qty} failed (${String(e?.message ?? e)}) - NOT retried, check the broker; stop of the rest still moves`);
                }
            }
            cp.phase = 'moved';
            leg.stop = lockedStop(cp.trigger);
            this.save();
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: half (${qty}) sold at the checkpoint - stop of the rest moved to ${leg.stop} (close ${cp.trigger} - 2), target ${cp.target2}`);
        } finally {
            this.checkpointBusy.delete(leg);
        }
    }

    // ---- half at the target + trail (opt-in: a subclass's placeExit calls placeHalfTrailExit; pure rules in halfTrail.ts) ----
    // Self-managed on purpose (no Kite GTT / ANT exitMonitor: they cover the whole quantity only): a resting limit sell of `halfQty` at the target plus
    // the tick stop on the whole leg. When the half has filled the stop is dropped and the rest trails (floor = the target). The stop is armed first, so
    // if the sell cannot be placed the downside is still covered and the error is thrown so the placement is retried.
    protected async placeHalfTrailExit(leg: Leg, target: number, stop: number, dist: number, halfQty: number): Promise<void> {
        const avg = this.avgPrice(leg);
        if (leg.halfTrail?.sellQty !== undefined) {
            // An earlier attempt claimed the sell and the process ended before the exit was recorded: the order may be live, never place it twice.
            leg.exit = 'self';
            leg.exitQty = undefined;
            this.save();
            this.armSelfStop(leg);
            Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: half-at-target sell of ${leg.halfTrail.sellQty} was already claimed before a restart - NOT placed again, check the broker's order book`);
            return;
        }
        leg.halfTrail = { halfQty, targetPrice: target, dist, phase: 'half' };
        leg.stop = stop;
        this.save();
        this.armSelfStop(leg);
        leg.halfTrail.sellQty = halfQty; // claimed before the await
        this.save();
        try {
            await OrderClient.getInstance().brokerPlaceLimitSellBare(this.userId, {
                broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: halfQty, price: target, exchange: leg.exchange,
            });
        } catch (e: any) {
            const msg = String(e?.message ?? e);
            if (msg.includes(NOT_PLACED_TAG)) {
                leg.halfTrail.sellQty = undefined; // definitely nothing placed: the caller's retry places it
                this.save();
                throw e;
            }
            Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: half-at-target sell outcome UNKNOWN (${msg}) - it may be live at the broker; NOT retried, check by hand`);
            leg.exit = 'self';
            this.save();
            return;
        }
        leg.exit = 'self';
        this.save();
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym} qty=${leg.filledQty} avg=${avg.toFixed(2)}: resting sell ${halfQty} @ ${target}, the other ${leg.filledQty - halfQty} then trails ${dist} points below its peak (never below ${target}); stop ${stop} watched on ticks until the half is sold`);
    }

    // A later entry fill: while the half is still resting its size follows floor(lots/2) of the new quantity (the difference rests at the target too);
    // once the trail runs the extra simply joins the trailed part (closeLeg sells whatever is left).
    protected async topUpHalfTrail(leg: Leg, lot: number): Promise<void> {
        const ht = leg.halfTrail;
        if (!ht || ht.phase !== 'half' || ht.sellQty === undefined) return;
        const newHalf = Math.max(ht.halfQty, Math.floor(leg.filledQty / lot / 2) * lot);
        const extra = newHalf - ht.sellQty;
        if (extra <= 0) return;
        const before = { half: ht.halfQty, sell: ht.sellQty };
        ht.halfQty = newHalf;
        ht.sellQty = newHalf; // before the await: a second pass must not sell the same extra again
        this.save();
        try {
            await OrderClient.getInstance().brokerPlaceLimitSellBare(this.userId, {
                broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: extra, price: ht.targetPrice, exchange: leg.exchange,
            });
        } catch (e: any) {
            const msg = String(e?.message ?? e);
            if (msg.includes(NOT_PLACED_TAG)) { ht.halfQty = before.half; ht.sellQty = before.sell; this.save(); throw e; }
            Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: extra half-at-target sell ${extra} outcome UNKNOWN (${msg}) - it may be live; NOT retried, check by hand`);
            return;
        }
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: extra resting sell ${extra} @ ${ht.targetPrice} for the later fill (half now ${newHalf})`);
    }

    private trailSavedAt = new WeakMap<Leg, number>();
    // Per tick for a halfTrail leg. Returns true when the leg is in the trail phase (the stop no longer applies).
    private async onHalfTrailTick(leg: Leg, ltp: number): Promise<boolean> {
        const ht = leg.halfTrail!;
        const step = stepHalfTrail(ht, this.avgPrice(leg), ltp, leg.soldQty);
        if (step.switched) {
            leg.stop = undefined; // the target half is sold: the rest has no stop, only the trail with its floor at the target
            this.save();
            Log.log(`[${this.logTag}] TARGET half sold on ${leg.broker} ${leg.tsym} (${leg.soldQty}/${ht.halfQty}) - stop dropped, ${leg.filledQty - leg.soldQty} now trails ${ht.dist} points below its peak (floor ${ht.targetPrice})`);
        }
        if (step.action === 'exit') {
            Log.log(`[${this.logTag}] TRAIL exit on ${leg.broker} ${leg.tsym}: ltp ${ltp} <= ${step.exitLevel} (peak ${step.peak}, trail ${ht.dist}, floor ${ht.targetPrice})`);
            this.save();
            await this.closeLeg(leg, 'trail');
        } else if (step.changed && !step.switched && Date.now() - (this.trailSavedAt.get(leg) ?? 0) >= 1000) {
            this.trailSavedAt.set(leg, Date.now());
            this.save();
        }
        return ht.phase === 'trail';
    }

    // ---- deferred target exit (opt-in: a subclass's placeExit calls deferTargetExit) ----
    // No sell rests at the broker. The leg is watched on ticks and the first tick at or above `trigger` places ONE limit sell at that
    // tick's price (the prevailing price). A fill that lands later is sold by topUpTargetSell. EOD closeLeg cancels a resting target sell.
    protected deferTargetExit(leg: Leg, trigger: number): void {
        leg.exit = 'target';
        leg.targetTrigger = trigger;
        leg.targetSellQty = undefined;
        this.save();
        this.armSelfStop(leg);
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: bought ${leg.filledQty} @ avg ${this.avgPrice(leg).toFixed(2)} - limit sell goes in once the price reaches ${trigger} (no stop)`);
    }

    // topUpExit for a 'target' leg. Before the target is reached, only the trigger follows the new average fill. After the sell was placed
    // (or is in flight), the extra quantity is sold at the same price.
    protected async topUpTargetSell(leg: Leg, targetPoints: number): Promise<void> {
        if (leg.targetSellQty === undefined) {
            leg.targetTrigger = roundToTick(this.avgPrice(leg) + targetPoints);
            this.save();
            return;
        }
        const extra = leg.filledQty - leg.targetSellQty;
        if (extra <= 0 || leg.targetSellPrice === undefined) return;
        leg.targetSellQty = leg.filledQty; // before the await: a second top-up pass must not sell the same extra again
        this.save();
        try {
            await OrderClient.getInstance().brokerPlaceLimitSellBare(this.userId, {
                broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: extra, price: leg.targetSellPrice, exchange: leg.exchange,
            });
        } catch (e) {
            leg.targetSellQty = leg.filledQty - extra;
            this.save();
            throw e;
        }
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: extra limit sell ${extra} @ ${leg.targetSellPrice} for the later fill`);
    }

    private async onTargetTick(leg: Leg, ltp: number): Promise<void> {
        const qty = leg.filledQty - leg.soldQty;
        if (leg.targetSellQty !== undefined || qty <= 0) return;
        const key = `target:${leg.broker}|${leg.tsym}`;
        if (this.retry.failures(key) > 0 ? !this.retry.due(key) : (leg.targetRetryAt ?? 0) > Date.now()) return;
        leg.targetSellQty = leg.filledQty; // claimed before any await: ticks arriving meanwhile cannot place a second sell
        // The trigger was the tick LTP; the sell itself is the central order price (the REST best offer, rounded up), not that LTP.
        let price: number;
        try {
            price = (await OrderClient.getInstance().getOrderPrice(this.userId, { tradingSymbol: leg.tsym, token: leg.token, exchange: leg.exchange, side: 'SELL', broker: leg.broker })).price;
        } catch (e: any) {
            leg.targetSellQty = undefined; // nothing placed: try again on a later tick
            const f = this.retry.fail(leg.broker, key, e);
            leg.targetRetryAt = Date.now() + f.delayMs;
            if (f.log) Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: could not read the order price for the target sell (${e?.message ?? e}) - retrying with back-off`);
            return;
        }
        leg.targetSellPrice = price;
        this.save();
        Log.log(`[${this.logTag}] TARGET reached on ${leg.broker} ${leg.tsym}: ltp ${ltp} >= ${leg.targetTrigger} - limit sell ${qty} @ ${price} (best offer)`);
        try {
            await OrderClient.getInstance().brokerPlaceLimitSellBare(this.userId, {
                broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: qty, price, exchange: leg.exchange,
            });
        } catch (e: any) {
            const msg = String(e?.message ?? e);
            if (msg.includes(NOT_PLACED_TAG)) {
                leg.targetSellQty = undefined; // definitely nothing placed: try again on a later tick
                leg.targetSellPrice = undefined;
                const f = this.retry.fail(leg.broker, key, e);
                leg.targetRetryAt = Date.now() + f.delayMs;
                this.save();
                if (f.log) Log.log(`[${this.logTag}] ${f.alert ? 'ALERT: ' : ''}${leg.broker} ${leg.tsym}: target sell refused (${msg}) - retrying with back-off`);
            } else {
                Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: target sell outcome UNKNOWN (${msg}) - it may be live at the broker; NOT retried, check by hand`);
            }
            return;
        }
        this.retry.forget(key);
    }

    // Target + stop on a filled leg: the broker-side protection (Kite GTT, ANT in-app exitMonitor) when attachProtection can place it,
    // else a resting limit sell at the target plus a tick-driven stop here. The stop is armed first (it needs only ticks), so if the
    // sell cannot be placed the downside is still covered and the error is thrown so the sell is retried.
    protected async protectLeg(leg: Leg, target: number, stop: number, note = ''): Promise<void> {
        const avg = this.avgPrice(leg);
        try {
            const res = await OrderClient.getInstance().attachProtection(this.userId, { broker: leg.broker as any, tradingSymbol: leg.tsym, targetPrice: target, stopLossPrice: stop });
            leg.exit = res.mode;
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym} qty=${leg.filledQty} avg=${avg.toFixed(2)}: target ${target} / stop ${stop} protected via ${res.mode}${res.gttTriggerId ? ' (GTT ' + res.gttTriggerId + ')' : ''}${note}`);
            return;
        } catch (e: any) {
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: no broker-side protection (${e?.message ?? e}) - using a resting target sell + tick-driven stop here`);
        }
        // Self-managed: the stop is armed first (it needs only ticks), then the target sell. If the sell cannot be placed the stop
        // still protects the downside and the error is thrown so the sell is retried.
        leg.stop = stop;
        this.save();
        this.armSelfStop(leg);
        await OrderClient.getInstance().brokerPlaceLimitSellBare(this.userId, {
            broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: leg.filledQty, price: target, exchange: leg.exchange,
        });
        leg.exit = 'self';
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: resting sell ${leg.filledQty} @ ${target}, stop ${stop} watched on ticks`);
    }

    // Starts the tick feed a tick-driven stop (leg.stop) needs. Ticks for every broker's contract come from the ANT feed.
    protected armSelfStop(leg: Leg): void {
        watchTokenOnSource('ant', leg.token, this, leg.exchange);
    }

    // Whether a leg on this contract still holds lots or has an entry open: the token router holds one watch per strategy, not per leg (each broker's
    // leg of a cycle shares it), so it stays while any such leg is left.
    protected tokenInUse(token: string, except?: Leg): boolean {
        return this.legs().some((l) => l !== except && l.token === token && (l.soldQty < l.filledQty || this.entryOpen(l)));
    }

    protected unwatch(leg: Leg): void {
        if (this.tokenInUse(leg.token, leg)) return;
        unwatchTokenOnSource('ant', leg.token, this, leg.exchange);
    }

    // Starts a cycle: one limit buy per configured broker. `priceFor` is asked once per broker for that broker's limit price; undefined = the central
    // order price (the REST best bid, asked of the order process at order time) - a strategy never computes an LTP-derived price itself. Only an
    // entry with its own deliberate price (an analyst's fixed entry, an original-price re-buy) passes a function.
    // The cycle key and every leg are persisted BEFORE the order goes out, so a crash or restart mid-way can never place it twice;
    // an order whose outcome is unknown is left as a leg and never retried blind.
    // `only` (optional): start the cycle on just these brokers and leave every other broker's legs untouched - for a strategy whose brokers act
    // independently (ExpiryStrategy). Without it, one cycle covers every configured broker and replaces all legs.
    protected async startCycle(key: string, entry: ResolvedEntry, budgetOf: (broker: string) => number, priceFor: ((c: { tsym: string; token: string; exchange: 'NFO' | 'BFO' }) => Promise<number>) | undefined, only?: string[]): Promise<void> {
        this.ensureLoaded();
        if (this.placing) return; // callers check cycleStarted(key) first and may have marked the key already
        if ((only ? this.legs().filter((l) => only.includes(l.broker)) : this.legs()).some((l) => this.isActive(l))) {
            Log.log(`[${this.logTag}] ${key}: a previous cycle is still live - not starting another`);
            this.state.keys.push(key);
            this.save();
            return;
        }
        this.placing = true;
        this.priceBandRefusal = false;
        try {
            if (!this.state.keys.includes(key)) this.state.keys.push(key);
            if (only) { for (const b of only) delete this.state.legs[b]; } else this.state.legs = {};
            if (!this.save()) { return; }
            const brokers = only ?? this.brokers();
            for (const broker of brokers) {
                try {
                    const perBroker = budgetOf(broker); // the amount is PER broker: each one buys with its own full budget
                    const contract = await OrderClient.getInstance().resolveOptionContract(this.userId, { broker: broker as any, index: entry.index, strike: entry.strike, right: entry.right, skipNearestExpiryDay: this.skipNearestExpiryDay(), expiryOffset: entry.expiryOffset });
                    const price = roundToTick(priceFor ? await priceFor(contract) : (await OrderClient.getInstance().getOrderPrice(this.userId, { tradingSymbol: contract.tsym, token: contract.token, exchange: contract.exchange, side: 'BUY', broker })).price);
                    const qty = this.sizeOrder(perBroker, price, entry.index);
                    if (!(price > 0) || qty <= 0) {
                        Log.log(`[${this.logTag}] ${key} ${broker} ${contract.tsym}: nothing to buy (price=${price}, budget=${perBroker}) - skipped`);
                        continue;
                    }
                    const sizes = splitIntoFreezeQtyChunks(qty, FREEZE_QTY[entry.index]);
                    const leg: Leg = { broker, tsym: contract.tsym, token: contract.token, exchange: contract.exchange, qty: sizes[0], price, status: 'placing', placedAt: Date.now(), filledQty: 0, boughtValue: 0, soldQty: 0, soldValue: 0, chunks: [] };
                    this.state.legs[broker] = leg;
                    if (!this.save()) { delete this.state.legs[broker]; continue; }
                    if (sizes.length > 1) Log.log(`[${this.logTag}] ${key} ${broker}: ${qty} is above one freeze quantity (${FREEZE_QTY[entry.index]}) - placed as ${sizes.length} orders: ${sizes.join(' + ')}`);
                    this.placingLegs.add(leg);
                    try {
                        for (let i = 0; i < sizes.length; i++) {
                            const chunkQty = sizes[i];
                            // Checked at the last moment: resolving, pricing or an earlier part can run past the entry end.
                            if (this.entryWindowEnded()) {
                                Log.log(`[${this.logTag}] ${key} ${broker} ${contract.tsym}: the entry end time has passed - ${i === 0 ? 'no buy placed' : `parts ${i + 1}-${sizes.length} not placed`}`);
                                if (i === 0) delete this.state.legs[broker];
                                break;
                            }
                            if (i > 0) { leg.qty += chunkQty; this.save(); } // counted before the order goes out: a fill can land before the call returns
                            try {
                                const { orderId } = await OrderClient.getInstance().placeLimitBuyBare(this.userId, contract.tsym, contract.token, chunkQty, price, contract.exchange, broker as any);
                                leg.chunks!.push({ id: String(orderId), qty: chunkQty, filled: 0 });
                                if (i === 0) leg.orderId = orderId;
                                if (leg.status === 'placing') leg.status = 'resting';
                                this.retry.forget(`entry:${broker}`);
                                this.save();
                                Log.log(`[${this.logTag}] ${key} ${broker}: limit BUY ${contract.tsym} qty=${chunkQty} @ ${price} placed (order ${orderId})${sizes.length > 1 ? ` [part ${i + 1}/${sizes.length}]` : ''}`);
                            } catch (e: any) {
                                const msg = String(e?.message ?? e);
                                const refused = msg.includes(NOT_PLACED_TAG);
                                if (i === 0) {
                                    leg.status = 'failed';
                                    leg.entryUnknown = !this.retry.fail(broker, `entry:${broker}`, e).permanent && !refused;
                                    if (refused && PRICE_BAND_REJECTION.test(msg)) {
                                        this.priceBandRefusal = true;
                                        Log.log(`[${this.logTag}] ALERT: ${key} ${broker}: entry price ${price} is above/below the broker's allowed price range for ${contract.tsym} (${msg}) - nothing placed; lower entryPrice/entryOffset to a price near the contract's LTP`);
                                    } else
                                    Log.log(refused
                                        ? `[${this.logTag}] ${key} ${broker}: entry refused (${msg}) - nothing placed`
                                        : `[${this.logTag}] ALERT: ${key} ${broker} ${contract.tsym}: entry order outcome UNKNOWN (${msg}) - it may be live at the broker; NOT retried, check by hand`);
                                } else if (refused) {
                                    leg.qty -= chunkQty; // definitely not placed: the entry is just smaller than sized
                                    Log.log(`[${this.logTag}] ALERT: ${key} ${broker} ${contract.tsym}: part ${i + 1}/${sizes.length} (${chunkQty}) refused (${msg}) - the entry is ${leg.qty} instead of ${qty}; the remaining parts were not placed`);
                                } else {
                                    Log.log(`[${this.logTag}] ALERT: ${key} ${broker} ${contract.tsym}: part ${i + 1}/${sizes.length} (${chunkQty}) outcome UNKNOWN (${msg}) - it may be live at the broker; NOT retried, the remaining parts were not placed, check by hand`);
                                }
                                break;
                            }
                        }
                    } finally {
                        this.placingLegs.delete(leg);
                    }
                    this.save();
                } catch (e: any) {
                    this.retry.fail(broker, `entry:${broker}`, e);
                    Log.log(`[${this.logTag}] ${key} ${broker}: could not start entry: ${e?.message ?? e}`);
                }
            }
            // Nothing live after the pass (every broker skipped or refused): the cycle is already over.
            await this.endIfIdle();
        } finally {
            this.placing = false;
        }
    }

    // ---- Strategy hooks ----

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        if (!this.enabled) return;
        this.ensureLoaded();
        try { await this.onNiftyTick(quote); } catch (e) { Log.log(`[${this.logTag}] tick handler failed:`, e); }
        const now = Date.now();
        if (this.busy || now - this.lastHousekeeping < HOUSEKEEPING_INTERVAL_MS) return;
        this.busy = true;
        this.lastHousekeeping = now;
        try { await this.housekeeping(); } catch (e) { Log.log(`[${this.logTag}] housekeeping failed:`, e); } finally { this.busy = false; }
    }

    canHandleOptionQuote(quote: OptionQuote): boolean {
        return this.legs().some((l) => l.token === String(quote.token) && l.status === 'filled' && (!!l.stop || (l.exit === 'target' && l.targetSellQty === undefined) || (!!l.halfTrail && l.soldQty < l.filledQty) || (!!l.checkpoint && l.soldQty < l.filledQty)));
    }

    // Tick-driven stop for a 'self' exit (used when a broker has no post-fill protection, or attaching it failed).
    async processOptionQuote(quote: OptionQuote): Promise<void> {
        if (!this.enabled) return;
        for (const leg of this.legs()) {
            if (leg.token !== String(quote.token) || leg.status !== 'filled' || leg.closing) continue;
            if (leg.exit === 'target' && leg.targetTrigger !== undefined && quote.ltp > 0 && quote.ltp >= leg.targetTrigger) {
                await this.onTargetTick(leg, quote.ltp);
                continue;
            }
            if (leg.halfTrail && leg.halfTrail.sellQty !== undefined && await this.onHalfTrailTick(leg, quote.ltp)) continue;
            if (leg.checkpoint) await this.onCheckpointTick(leg, quote.ltp);
            if (leg.closing || !leg.stop) continue;
            if (quote.ltp > 0 && quote.ltp <= leg.stop) {
                if (this.stopRestsAtPrice()) { await this.restStop(leg, quote.ltp); continue; } // silent once it rests
                Log.log(`[${this.logTag}] STOP hit on ${leg.broker} ${leg.tsym}: ltp ${quote.ltp} <= ${leg.stop}`);
                await this.closeLeg(leg, 'stop loss');
            }
        }
    }

    updateTrade = async (trade: Trade): Promise<void> => {
        if (!this.enabled) return;
        this.ensureLoaded();
        const leg = this.legFor(trade.tsym, trade.broker);
        if (!leg) return;
        const qty = Number(trade.quantity) || 0;
        const price = Number(trade.price) || 0;
        if (trade.action === 'Buy') {
            if (this.foreignEntryOrder(leg, trade.brokerOrderId)) {
                Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: Buy fill of ${qty} from order ${trade.brokerOrderId} is not this leg's entry order ${leg.orderId} - ignored (POST /reconcile adopts it if it really is ours)`);
                return;
            }
            const chunk = leg.chunks?.find((c) => c.id === String(trade.brokerOrderId));
            let bookQty = qty;
            if (chunk) {
                // One order can never fill more than it was placed for: anything above is a duplicate / mis-sized delivery, not a late fill.
                const room = Math.max(0, chunk.qty - chunk.filled);
                if (qty > room) {
                    Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: fill of ${qty} for order ${trade.brokerOrderId} exceeds what it has left (${room} of ${chunk.qty}) - booking ${room}`);
                    bookQty = room;
                }
                if (bookQty <= 0) return;
                chunk.filled += bookQty;
            }
            leg.filledQty += bookQty;
            leg.boughtValue += bookQty * price;
            if (leg.status === 'resting' || leg.status === 'placing') leg.status = 'filled';
            this.reopenIfLeft(leg);
            if (leg.exit && leg.filledQty > leg.qty) Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: a late entry fill took the position to ${leg.filledQty} (ordered ${leg.qty}) - extending the exit over the extra`);
            this.save();
            await this.protectFilled(leg);
        } else if (trade.action === 'Sell') {
            if (trade.brokerOrderId) this.noteSellFill(String(trade.brokerOrderId), qty);
            leg.soldQty += qty;
            leg.soldValue += qty * price;
            if (leg.soldQty >= leg.filledQty) {
                leg.status = 'closed';
                this.unwatch(leg);
                this.recordOutcomeOnce(leg);
            }
            const reopened = this.reopenIfLeft(leg); // the market close sold what it was sized for and more had filled meanwhile
            this.save();
            if (reopened) await this.protectFilled(leg);
            await this.endIfIdle();
        }
    };

    // Entry quantity that filled after (or beside) the sale of the earlier part (live 2026-12-01 12:32:06: the second freeze chunk, 65, booked
    // after the stop had closed the first 1755, was left with no sell and no stop watch): the leg is held again, so its exit, the stop watch and the
    // end-of-day close see it. A leg that was taken off at market (closeLeg) is closed for the rest too, once that close has sold its own quantity.
    private reopenIfLeft(leg: Leg): boolean {
        if (leg.soldQty >= leg.filledQty) return false;
        const closeDone = !!leg.closing && leg.closingFor !== undefined && leg.soldQty >= leg.closingFor;
        if (leg.status !== 'closed' && !closeDone) return false;
        leg.status = 'filled';
        if (leg.closing) { leg.closing = false; leg.closingFor = undefined; leg.closeAgain = true; }
        if (leg.stop) this.armSelfStop(leg);
        Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: ${leg.filledQty - leg.soldQty} filled that the sale did not cover - ${leg.closeAgain ? 'selling it as well' : 'placing its exit'}`);
        return true;
    }

    onOrderCancelled = async (n: OrderCancelledNotification): Promise<void> => {
        if (!this.enabled || n.action !== 'Buy') return;
        const leg = this.legFor(n.tradingSymbol, n.broker);
        if (!leg || leg.entryCancelled) return;
        if (this.foreignEntryOrder(leg, n.orderId)) {
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: ${n.reason} of order ${n.orderId} is not this leg's entry order ${leg.orderId} - ignored`);
            return;
        }
        const chunk = leg.chunks?.find((c) => c.id === String(n.orderId));
        if (chunk && leg.chunks!.length > 1) {
            // One of several entry orders ended: the entry shrinks by what that order never filled; it is over only when every order has ended.
            if (chunk.cancelled) return;
            chunk.cancelled = true;
            leg.qty = Math.max(leg.filledQty, leg.qty - Math.max(0, chunk.qty - chunk.filled));
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: entry order ${n.orderId} ${n.reason}${n.rejectReason ? ' (' + n.rejectReason + ')' : ''} - it filled ${chunk.filled} of ${chunk.qty}; entry now ${leg.qty} (filled ${leg.filledQty})`);
            if (!leg.chunks!.every((c) => c.cancelled)) { this.save(); return; }
        }
        leg.entryCancelled = true;
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: entry order ${n.reason}${n.rejectReason ? ' (' + n.rejectReason + ')' : ''} - filled ${leg.filledQty} of ${leg.qty}`);
        await this.afterEntryClosed(leg);
    };

    // Adopts positions the order process knows about (POST /reconcile): a fill missed while this process was down.
    async reconcile(): Promise<void> {
        this.ensureLoaded();
        await this.rolloverCheck; // the earlier days' leftovers are reported before today's reconcile
        let open: any[] = [];
        try { open = await OrderClient.getInstance().getOpenTrades(this.userId); } catch (e) { Log.log(`[${this.logTag}] reconcile: could not read open trades:`, e); throw e; } // fail the reconcile: returning would mark the strategy loaded with nothing reconciled
        let closedAny = false;
        // A leg the order side no longer holds that the platform's OWN order sold (a lock-profits sell that filled while this strategy was disabled and so
        // was not told) is booked as a normal close; only the lots no platform sell explains reach the 'closed outside the platform' ALERT below.
        if (await this.bookPlatformSoldLegs(open)) closedAny = true;
        for (const leg of this.legs()) {
            if (leg.status !== 'resting' && leg.status !== 'filled') continue;
            const held = open.filter((t) => t.tsym === leg.tsym && (t.broker ?? 'kite') === leg.broker).reduce((s, t) => s + Math.max(0, Number(t.quantity) || 0), 0);
            const row = open.find((t) => t.tsym === leg.tsym && (t.broker ?? 'kite') === leg.broker);
            const unsold = leg.filledQty - leg.soldQty;
            // Paper broker: its orders and positions live in the order process's memory only, so after a restart nothing is held and nothing
            // will ever fill: the leg is dropped (closed, neutral P&L) instead of keeping a stop / exit retry on a position that is gone.
            if (leg.broker === 'paper' && held === 0 && !row) {
                Log.log(`[${this.logTag}] reconcile: paper ${leg.tsym} is not held (paper state is in memory only and is lost on a restart) - dropping the leg`);
                leg.entryCancelled = true;
                leg.soldQty = leg.filledQty;
                leg.soldValue += unsold * (leg.filledQty > 0 ? leg.boughtValue / leg.filledQty : 0);
                leg.status = 'closed';
                leg.outcomeRecorded = true;
                this.unwatch(leg);
                this.save();
                closedAny = true;
                continue;
            }
            if (leg.status === 'filled' && unsold > 0 && held === 0 && !row && await this.closeBookedElsewhere(leg)) {
                // The order process holds no open trade for the leg AND has booked a close of the whole position (an intraday square-off, a sell in the
                // broker's app, an expiry: its reconcile books those). Left 'filled' the leg kept a tick stop / exit retry running on a position that is gone
                // (2026-11-11: ANT MomentumAtFixedTime leg squared off at 15:16). "No open trade" alone is NOT enough: a broker the reconcile skipped or could
                // not read (Prism with no enabled strategy on it, live 2026-11-11) also shows no row, and that closed a Prism leg the broker still held.
                // Neutral P&L: the real exit was not seen here.
                Log.log(`[${this.logTag}] ALERT: reconcile: ${leg.broker} ${leg.tsym} is no longer held by the broker (${unsold} left to sell) - closed outside the platform, marking the leg closed`);
                leg.soldQty = leg.filledQty;
                leg.soldValue += unsold * (leg.filledQty > 0 ? leg.boughtValue / leg.filledQty : 0);
                leg.status = 'closed';
                leg.outcomeRecorded = true;
                this.unwatch(leg);
                this.save();
                closedAny = true;
                continue;
            }
            if (held > leg.filledQty - leg.soldQty && row) {
                const missed = held - (leg.filledQty - leg.soldQty);
                Log.log(`[${this.logTag}] reconcile: ${leg.broker} ${leg.tsym} holds ${held}, ${missed} more than tracked - adopting`);
                leg.filledQty += missed;
                leg.boughtValue += missed * (Number(row.price) || leg.price);
                leg.status = 'filled';
                this.save();
                // The exit for the adopted quantity is NOT placed here (a reconcile never trades): housekeeping, driven by ticks, places it
                // (`!leg.exit` -> tryPlaceExit) or tops it up (`exitQty < filledQty` -> topUp).
            }
        }
        // Positions carried from an earlier day (2026-11-11): the per-day state starts empty, so a position of this user that no leg of today's
        // state knows would stay unmanaged (ensureLoaded only logs "check by hand" for yesterday's legs, and the DAY exit sell expired at the
        // close). Each becomes a 'filled' leg with no exit; housekeeping places its exit from ticks like for any other filled leg. Only a contract
        // with NO leg at all (in any status) is adopted, so today's own legs and their history are never duplicated.
        let adoptedAny = false;
        for (const t of open) {
            const qty = Math.max(0, Number(t.quantity) || 0);
            const broker = String(t.broker ?? 'kite');
            if (!(qty > 0) || !t.tsym || !t.token) continue;
            if (this.legs().some((l) => l.tsym === t.tsym && l.broker === broker)) continue;
            const price = Number(t.price) > 0 ? Number(t.price) : 0;
            const leg: Leg = {
                broker, tsym: t.tsym, token: String(t.token), exchange: exchangeForTsym(t.tsym) === 'BFO' ? 'BFO' : 'NFO',
                qty, price, status: 'filled', placedAt: Date.now(), filledQty: qty, boughtValue: qty * price, soldQty: 0, soldValue: 0, entryCancelled: true,
            };
            this.state.legs[`adopted:${broker}:${t.tsym}`] = leg;
            Log.log(`[${this.logTag}] ALERT: reconcile: ${broker} ${t.tsym} qty=${qty} @ ${price.toFixed(2)} is held by this strategy but no leg of today's state knows it (carried from an earlier day) - adopted as a filled leg; its exit is placed from ticks`);
            this.rewatch(leg);
            adoptedAny = true;
        }
        if (adoptedAny) this.save();
        if (closedAny) await this.endIfIdle();
    }

    // True when the order process has booked closes today for this leg's contract (this user, this broker) that add up to everything this user bought on the contract:
    // positive evidence that the position really left, as opposed to a position the order process never loaded.
    private async closeBookedElsewhere(leg: Leg): Promise<boolean> {
        try {
            const st = await OrderClient.getInstance().stats(this.userId);
            const closed = (st?.closedTrades ?? []).filter((c: any) => c.tsym === leg.tsym && (c.broker ?? 'kite') === leg.broker && (c.user ?? this.userId) === this.userId)
                .reduce((sum: number, c: any) => sum + (Number(c.quantity) || 0), 0);
            // Several legs (slots) can sit on one contract and the closed rows are per contract, so compare with everything bought on it by this user.
            const bought = this.legs().filter((l) => l.tsym === leg.tsym && l.broker === leg.broker).reduce((sum, l) => sum + l.filledQty, 0);
            return closed >= bought;
        } catch (e) {
            Log.log(`[${this.logTag}] reconcile: could not read the closed trades (${leg.broker} ${leg.tsym} stays tracked):`, e);
            return false;
        }
    }

    reset(): void {
        super.reset();
        this.ensureLoaded();
        const carried = this.state.carried; // a reset starts today's cycle again; it does not erase what earlier days left unresolved
        this.state = { day: localDayKey(), keys: [], legs: {}, sellIdsTracked: true, seenSells: [], ...(carried ? { carried } : {}) };
        this.loaded = true;
        this.retry.clear(); // no back-off from before the reset
        this.save();
    }

    // ---- internals ----

    private legFor(tsym: string, broker?: string): Leg | undefined {
        const b = broker ? String(broker).toLowerCase() : undefined;
        return this.legs().find((l) => l.tsym === tsym && (!b || l.broker === b) && l.status !== 'closed' && l.status !== 'failed' && l.status !== 'cancelled')
            ?? this.legs().find((l) => l.tsym === tsym && (!b || l.broker === b));
    }

    // A Buy fill or Buy cancellation belongs to a leg only if it comes from the leg's own entry order. A leg is found by (broker, tsym),
    // which alone cannot tell the entry order from another buy on the same contract. Not decidable (so accepted) when either id is
    // missing: the leg is still 'placing' (a fill can land before placeLimitBuyBare returns its id) or the event carries no order id.
    // Sell fills are not checked: the exits (GTT trigger, exitMonitor, chunked square-off) place sells whose ids this strategy never sees.
    private foreignEntryOrder(leg: Leg, orderId?: string): boolean {
        if (!orderId) return false;
        if (leg.chunks && leg.chunks.length > 0) return !this.placingLegs.has(leg) && !leg.chunks.some((c) => c.id === String(orderId));
        return !!leg.orderId && String(orderId) !== String(leg.orderId);
    }

    private noteSeenSells(ids: string[]): void {
        if (ids.length === 0) return;
        const seen = this.state.seenSells ?? (this.state.seenSells = []);
        for (const id of ids) {
            if (!seen.includes(id)) seen.push(id);
            delete this.state.sellQtys?.[id]; // accounted in full unless a fill event records its quantity right after
        }
    }

    // A sell fill event: its order is seen, for the quantity the events delivered (what the order sold beyond that stays unaccounted).
    private noteSellFill(orderId: string, qty: number): void {
        const before = this.state.sellQtys?.[orderId] ?? 0;
        this.noteSeenSells([orderId]);
        this.state.sellQtys = { ...(this.state.sellQtys ?? {}), [orderId]: before + qty };
    }

    // reconcile(): books, as normal closes, the lots of filled legs that the order side no longer holds and the platform's own sells explain. Same P&L
    // bookkeeping as updateTrade's Sell branch (soldQty / soldValue, outcome), no order and no follow-up. Returns true when a leg was closed by it.
    private async bookPlatformSoldLegs(open: any[]): Promise<boolean> {
        let closedAny = false;
        const brokers = Array.from(new Set(this.legs().filter((l) => l.status === 'filled' && l.broker !== 'paper').map((l) => l.broker)));
        for (const broker of brokers) {
            const mine = this.legs().filter((l) => l.broker === broker);
            const view = (l: Leg) => ({ id: `${l.broker}|${l.tsym}|${l.placedAt}`, tsym: l.tsym, qty: l.filledQty, soldQty: l.soldQty, status: l.status, ref: l });
            const gone = mine.filter((l) => l.status === 'filled' && l.filledQty - l.soldQty > 0
                && !open.some((t) => t.tsym === l.tsym && (t.broker ?? 'kite') === l.broker)).map(view);
            if (gone.length === 0) continue;
            await bookPlatformSoldLegs({
                tag: this.logTag, userId: this.userId, broker,
                legs: mine.map(view), gone,
                seenIds: this.state.sellIdsTracked ? new Set(this.state.seenSells ?? []) : null, partQty: this.state.sellQtys,
                markSeen: (ids) => this.noteSeenSells(ids),
                book: (v: any, qty: number, price: number) => {
                    const leg: Leg = v.ref;
                    leg.soldQty += qty;
                    leg.soldValue += qty * price;
                    if (leg.soldQty >= leg.filledQty) {
                        leg.status = 'closed';
                        leg.platformClosed = true;
                        this.unwatch(leg);
                        this.recordOutcomeOnce(leg);
                        closedAny = true;
                    }
                },
            });
        }
        if (closedAny) this.save();
        return closedAny;
    }

    private recordOutcomeOnce(leg: Leg): void {
        if (leg.outcomeRecorded || leg.filledQty <= 0) return;
        leg.outcomeRecorded = true;
        const pnl = leg.soldValue - leg.boughtValue * (leg.soldQty / leg.filledQty);
        this.recordOutcome(pnl >= 0 ? 'win' : 'loss', pnl);
    }

    // Whatever has filled so far is protected straight away - a partial fill must not sit bare until the rest arrives (or the entry is
    // cancelled at end of day). The first fill places the exit; later fills top it up.
    private async protectFilled(leg: Leg): Promise<void> {
        if (leg.closing || leg.filledQty <= 0) return;
        if (leg.closeAgain) { await this.closeLeg(leg, 'late entry fill of a closed position'); return; }
        if (leg.stopSell) { await this.restStop(leg); return; } // the stop has triggered: a later fill joins the stop sell, never a target sell
        if (!leg.exit) {
            await this.entryComplete(leg);
        } else if ((leg.exitQty ?? 0) < leg.filledQty) {
            await this.topUp(leg);
        }
    }

    private toppingUp = new Set<Leg>();
    private async topUp(leg: Leg): Promise<void> {
        if (this.toppingUp.has(leg) || leg.closing) return;
        // After a failure the retry backs off (5 s, 15 s, 45 s ... up to 5 min); a NEW fill (filledQty changed) is tried at once.
        const key = `topup:${leg.broker}|${leg.tsym}`;
        if (leg.topUpRetryAt !== undefined && leg.topUpFailedAt === leg.filledQty && (this.retry.failures(key) > 0 ? !this.retry.due(key) : Date.now() < leg.topUpRetryAt)) return;
        this.toppingUp.add(leg);
        try {
            let covered = leg.exitQty ?? 0;
            while (covered < leg.filledQty && !leg.closing) {
                const target = leg.filledQty; // a fill that lands while this runs is picked up by the next pass of the loop
                try {
                    await this.topUpExit(leg, target - covered);
                } catch (e: any) {
                    await this.topUpFailed(leg, covered, target, e);
                    break;
                }
                covered = target;
                leg.exitQty = covered;
                leg.topUpFails = undefined; leg.topUpRetryAt = undefined; leg.topUpFailedAt = undefined;
                this.retry.forget(key);
            }
        } finally {
            this.toppingUp.delete(leg);
        }
        this.save();
    }

    // A failed exit extension: back the retry off, alert only the first few times, and when the broker holds LESS than this leg believes (two failures
    // in a row agree) correct the leg down to the broker's position instead of retrying a sell that can never be placed.
    private async topUpFailed(leg: Leg, covered: number, target: number, e: any): Promise<void> {
        const fails = (leg.topUpFails ?? 0) + 1;
        leg.topUpFails = fails;
        leg.topUpFailedAt = leg.filledQty;
        const f = this.retry.fail(leg.broker, `topup:${leg.broker}|${leg.tsym}`, e);
        leg.topUpRetryAt = Date.now() + f.delayMs;
        const msg = `${leg.broker} ${leg.tsym}: could not extend the exit over ${target - covered} more filled (covered ${covered}/${leg.filledQty}) - that part is UNPROTECTED until the next retry (attempt ${fails}): ${e?.message ?? e}`;
        if (fails <= 3) Log.log(`[${this.logTag}] ${f.permanent ? '' : 'ALERT: '}${msg}`);
        else if (fails % 10 === 0) Log.log(`[${this.logTag}] ${msg}`);
        if (fails < 2) return;
        try {
            const open = await OrderClient.getInstance().getOpenTrades(this.userId);
            const held = open.filter((t) => t.tsym === leg.tsym && (t.broker ?? 'kite') === leg.broker).reduce((sum, t) => sum + Math.max(0, Number(t.quantity) || 0), 0);
            const tracked = leg.filledQty - leg.soldQty;
            if (held >= tracked || leg.filledQty !== leg.topUpFailedAt) return;
            const newFilled = held + leg.soldQty;
            Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: the broker holds ${held} but this leg tracked ${tracked} unsold (filled ${leg.filledQty}) - correcting the leg to filled ${newFilled}; no further exit extension is retried`);
            const avg = leg.filledQty > 0 ? leg.boughtValue / leg.filledQty : 0;
            leg.filledQty = newFilled;
            leg.boughtValue = avg * newFilled;
            if ((leg.exitQty ?? 0) > newFilled) leg.exitQty = newFilled;
            if ((leg.exitQty ?? 0) >= newFilled) { leg.topUpFails = undefined; leg.topUpRetryAt = undefined; leg.topUpFailedAt = undefined; }
            this.save();
        } catch (err) {
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: could not read the broker position to check the leg (${(err as any)?.message ?? err})`);
        }
    }

    private async entryComplete(leg: Leg): Promise<void> {
        if (leg.exit || leg.closing || leg.exitRetryAt === -1 || this.toppingUp.has(leg)) return;
        leg.exitRetryAt = -1; // placement in flight: housekeeping must not start a second one
        await this.tryPlaceExit(leg);
    }

    private async tryPlaceExit(leg: Leg): Promise<void> {
        leg.exitAttempts = (leg.exitAttempts ?? 0) + 1;
        const covered = leg.filledQty; // placeExit sizes off filledQty as it is now; a fill that lands during placement is topped up below
        try {
            await this.placeExit(leg);
            leg.exitRetryAt = undefined;
            this.retry.forget(`exit:${leg.broker}|${leg.tsym}`);
            if (leg.exit && leg.exit !== 'none') leg.exitQty = covered;
            if (leg.exit && leg.filledQty > covered) await this.topUp(leg);
        } catch (e: any) {
            const f = this.retry.fail(leg.broker, `exit:${leg.broker}|${leg.tsym}`, e);
            if (f.permanent) leg.exitAttempts--; // a refusal the broker has to lift never uses up the attempts
            leg.exitRetryAt = leg.exitAttempts >= MAX_EXIT_ATTEMPTS ? Number.MAX_SAFE_INTEGER : Date.now() + f.delayMs;
            Log.log(`[${this.logTag}] ${f.permanent ? '' : 'ALERT: '}${leg.broker} ${leg.tsym} qty=${leg.filledQty} FILLED but exit placement failed (attempt ${leg.exitAttempts}/${MAX_EXIT_ATTEMPTS}) - position is UNPROTECTED${leg.exitAttempts >= MAX_EXIT_ATTEMPTS ? ' and will NOT be retried' : ', retrying'}: ${e?.message ?? e}`);
        }
        this.save();
    }

    private exitDue(leg: Leg, now: number): boolean {
        // A top-up that replaces the exit clears leg.exit while it runs: a second placement beside it would attach twice (live 2026-12-10 12:25:23).
        if (this.toppingUp.has(leg) || leg.exitRetryAt === -1 || leg.exitRetryAt === Number.MAX_SAFE_INTEGER) return false;
        const key = `exit:${leg.broker}|${leg.tsym}`;
        return this.retry.failures(key) > 0 ? this.retry.due(key) : (leg.exitRetryAt ?? 0) <= now;
    }

    private async afterEntryClosed(leg: Leg): Promise<void> {
        if (leg.filledQty <= 0) {
            leg.status = 'cancelled';
            this.save();
            await this.endIfIdle();
            return;
        }
        leg.qty = leg.filledQty; // nothing more will fill
        // The filled part was already sold: the leg stays closed (reopening it would place an exit for a position that is gone).
        if (leg.status === 'closed' && leg.soldQty >= leg.filledQty) { this.save(); await this.endIfIdle(); return; }
        leg.status = 'filled';
        this.save();
        await this.entryComplete(leg);
    }

    // Cancels a resting entry. The cancel reports quantity that filled in its window; those fills are still delivered through
    // updateTrade, so the leg is only finished once they have all arrived.
    protected async cancelEntry(leg: Leg, why: string): Promise<void> {
        // A 'closed' leg (its filled part was sold) can still have the rest of its entry resting: that rest is cancelled like any other.
        if ((leg.status !== 'resting' && leg.status !== 'filled' && leg.status !== 'closed') || leg.entryCancelled || !this.entryOpen(leg)) return;
        const key = `cancel:${leg.broker}|${leg.tsym}`;
        if (!this.retry.due(key, isPastEodClose())) return;
        try {
            const res = await OrderClient.getInstance().cancelRestingLimitBuys(this.userId, { tradingSymbol: leg.tsym, broker: leg.broker as any });
            if (res.cancelFailed) {
                const f = this.retry.fail(leg.broker, key, res.error ?? 'cancel failed');
                if (f.log) Log.log(`[${this.logTag}] ${f.permanent ? '' : 'ALERT: '}${leg.broker} ${leg.tsym}: cancel of the entry (${why}) failed - the order may still be live; retrying with back-off${res.error ? ': ' + res.error : ''}`);
                return;
            }
            this.retry.forget(key);
            leg.entryCancelled = true;
            leg.qty = leg.filledQty + (res.filledQty || 0);
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: entry cancelled (${why}); filled ${leg.filledQty}${res.filledQty ? ' + ' + res.filledQty + ' in the cancel window' : ''}`);
            if (leg.qty <= 0) { leg.status = 'cancelled'; this.save(); await this.endIfIdle(); return; }
            this.save();
            if (leg.status === 'closed') { await this.endIfIdle(); return; } // fills from the cancel window reopen it when delivered (reopenIfLeft)
            if (leg.filledQty >= leg.qty) { leg.status = 'filled'; await this.entryComplete(leg); }
        } catch (e: any) {
            const f = this.retry.fail(leg.broker, key, e);
            if (f.log) Log.log(`[${this.logTag}] ${f.alert ? 'ALERT: ' : ''}${leg.broker} ${leg.tsym}: cancel of the entry (${why}) errored, retrying with back-off: ${e?.message ?? e}`);
        }
    }

    // Removes a filled leg's current exit (broker protection, resting target sell, tick stop) so housekeeping places a fresh one from the
    // current config. Returns false, leaving everything as it was, when the exit could not be removed cleanly (cancel failed, or part of it
    // filled meanwhile: the normal fill accounting then takes over and no new exit is placed over a changed quantity).
    protected async dropExit(leg: Leg): Promise<boolean> {
        if (leg.closing || leg.status !== 'filled' || !leg.exit || leg.exit === 'none') return true;
        try {
            if (leg.exit === 'gtt' || leg.exit === 'exitMonitor') {
                await OrderClient.getInstance().cancelProtection(this.userId, { broker: leg.broker as any, tradingSymbol: leg.tsym });
            }
            const c = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: leg.tsym, broker: leg.broker as any });
            if (c.cancelFailed || (c.filledQty || 0) > 0) {
                Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: could not replace the exit cleanly (${c.cancelFailed ? 'cancel failed' : c.filledQty + ' filled during the cancel'}) - left as it is, check by hand`);
                return false;
            }
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: ${leg.broker} ${leg.tsym}: removing the old exit failed (${e?.message ?? e}) - left as it is`);
            return false;
        }
        leg.exit = undefined;
        leg.exitQty = 0;
        leg.exitRetryAt = undefined;
        leg.exitAttempts = 0;
        leg.stop = undefined;
        this.save();
        return true;
    }

    // The calculated stop of a held leg (stopRestsAtPrice): the order side cancels the other resting sells and rests the open quantity as a limit
    // sell at the stop price (order/stopSell.ts). Nothing waits for the fill; the leg closes when it is delivered. Calls after it rests do nothing
    // unless more has filled; a failed placement is retried with back-off. After the end-of-day close is due, that close owns the exit.
    private restingStops = new Set<Leg>();
    protected async restStop(leg: Leg, ltp?: number): Promise<void> {
        if (leg.closing || this.restingStops.has(leg) || leg.soldQty >= leg.filledQty || isPastEodClose()) return;
        if (leg.stopSell && leg.stopSell.covered >= leg.filledQty) return;
        const price = leg.stop ?? leg.stopSell?.price;
        const guardKey = `stop:${leg.broker}|${leg.tsym}`;
        if (price === undefined || !(price > 0) || !this.retry.due(guardKey)) return;
        this.restingStops.add(leg);
        try {
            if (!leg.stopSell) {
                Log.log(`[${this.logTag}] STOP hit on ${leg.broker} ${leg.tsym}${ltp !== undefined ? `: ltp ${ltp} <= ${price}` : ''} - a limit sell at ${price} rests until filled (not re-priced)`);
                leg.stopSell = { price, covered: 0 };
                leg.exit = 'self';
                this.save();
            }
            const filled = leg.filledQty;
            const r = await OrderClient.getInstance().restStopSell(this.userId, { broker: leg.broker as any, tradingSymbol: leg.tsym, price });
            leg.stopSell = { price, covered: filled };
            this.retry.forget(guardKey);
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: stop sell resting for ${r.restingQuantity} (${r.placedQuantity} placed now) @ ${price}`);
        } catch (e: any) {
            const f = this.retry.fail(leg.broker, guardKey, e);
            if (f.log) Log.log(`[${this.logTag}] ${f.alert ? 'ALERT: ' : ''}${leg.broker} ${leg.tsym}: the stop sell at ${price} could not be placed (failure ${f.n}), retrying with back-off: ${e?.message ?? e}`);
        } finally {
            this.restingStops.delete(leg);
        }
        this.save();
    }

    // Takes a held leg off the book at market: removes the protection first (a surviving GTT could sell a flat account later), then
    // the resting target sell, then sells what is still held.
    // A failed close is retried with the shared back-off (10 s up to 5 min, 1 min past the end-of-day close; util/brokerRetry.ts), not on every
    // tick/housekeeping pass (live 2026-11-20: a never-short refusal looped twice a second elsewhere); logged on the 1st failure and every 10th.
    protected async closeLeg(leg: Leg, why: string): Promise<void> {
        if (leg.closing || leg.status !== 'filled' || this.restingStops.has(leg)) return;
        const guardKey = `close:${leg.broker}|${leg.tsym}`;
        if (!this.retry.due(guardKey, isPastEodClose())) return;
        leg.closing = true;
        try {
            if (leg.exit === 'gtt' || leg.exit === 'exitMonitor') {
                await OrderClient.getInstance().cancelProtection(this.userId, { broker: leg.broker as any, tradingSymbol: leg.tsym });
            }
            let alreadySold = 0;
            const c = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: leg.tsym, broker: leg.broker as any });
            if (c.cancelFailed) throw new Error(`could not cancel the resting target sell - selling now could oversell${c.error ? ': ' + c.error : ''}`);
            alreadySold = c.filledQty || 0;
            leg.closingFor = leg.filledQty;
            const remaining = leg.filledQty - leg.soldQty - alreadySold;
            if (remaining > 0) {
                Log.log(`[${this.logTag}] closing ${leg.broker} ${leg.tsym} qty=${remaining} (${why})`);
                await OrderClient.getInstance().chunkedSquareOff(this.userId, { tradingSymbol: leg.tsym, quantity: remaining, broker: leg.broker as any });
            }
            this.retry.forget(guardKey);
        } catch (e: any) {
            leg.closing = false; // retried after the back-off
            const f = this.retry.fail(leg.broker, guardKey, e);
            if (f.log) Log.log(`[${this.logTag}] ${f.alert ? 'ALERT: ' : ''}closing ${leg.broker} ${leg.tsym} (${why}) failed (failure ${f.n}), will retry with back-off: ${e?.message ?? e}`);
        }
        this.save();
    }

    private async housekeeping(): Promise<void> {
        const cfg = this.cfg() as any;
        const eod = isPastEodClose();
        const ended = this.entryWindowEnded();
        const timeoutMinutes = this.entryTimeoutMinutes();
        const timeoutMs = timeoutMinutes > 0 ? timeoutMinutes * 60_000 : 0;
        const now = Date.now();
        await this.endIfIdle();
        for (const leg of this.legs()) {
            // The entry order is still open: resting, part-filled ('filled'), or part-filled and already sold again ('closed'). The cancel is by
            // contract and broker, so a closed leg's rest is left alone while a newer leg of the same contract has its own entry or position.
            const entryOpen = leg.status !== 'placing' && this.entryOpen(leg)
                && (leg.status !== 'closed' || !this.legs().some((o) => o !== leg && o.tsym === leg.tsym && o.broker === leg.broker && (this.isActive(o) || this.entryOpen(o))));
            // The global max-profit latch is judged PER BROKER (each strategy instance on each broker against the cap): when it is set for (this
            // strategy, this leg's broker) the entry still resting on THAT broker is cancelled, so no fill after the trip opens a position nothing
            // locks (2026-11-16: an ANT entry placed 10:50:02 filled at 10:52 after the Prism trip at 10:50:10, which the then broker-wide cancel
            // would have covered by cancelling every broker; the other brokers' entries are not tripped and are left alone). The latch scope is the
            // canonical broker name (config brokers are normalised by configuredBrokersOf); a persisted leg.broker is normalised the same way.
            // Re-read each pass, so it holds across a restart and is retried (throttled) when the cancel fails; a disabled strategy never reaches here.
            if (entryOpen && !eod && now - (leg.latchCancelAt ?? 0) >= RETRY_BACKOFF_MS && await isGlobalMaxProfitLatched(this.userId, normalizeBrokerName(leg.broker))) {
                leg.latchCancelAt = now;
                Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: the global max profit is hit today on ${leg.broker} - cancelling the resting entry on that broker`);
                await this.cancelEntry(leg, 'global max profit hit');
                continue;
            }
            if (entryOpen && (eod || ended || (timeoutMs > 0 && now - leg.placedAt >= timeoutMs))) {
                await this.cancelEntry(leg, eod ? 'end of day' : ended ? 'entry end time' : `unfilled after ${timeoutMinutes} min`);
            }
            // Only once every share of the entry has arrived is the leg's size final: exit placement and the EOD close use it.
            // Exit placement and its top-up need only SOME fill (every filled share is protected as it arrives); the EOD close waits for the
            // final size so it never sells while the entry could still fill.
            if (leg.closeAgain) {
                if (!leg.closing) await this.closeLeg(leg, 'late entry fill of a closed position');
            } else if (leg.stopSell) {
                await this.restStop(leg); // retries a failed placement and covers later fills; does nothing while the stop sell rests
            } else if (leg.status === 'filled' && leg.filledQty > 0 && !leg.closing) {
                if (!leg.exit) { if (this.exitDue(leg, now)) await this.tryPlaceExit(leg); }
                else if (leg.exit && (leg.exitQty ?? 0) < leg.filledQty) await this.topUp(leg);
            }
            if (leg.status === 'filled' && leg.filledQty >= leg.qty && eod && !leg.closing) await this.closeLeg(leg, 'end of day');
            // Last, so it never delays an exit. A leg whose sold part closed it can still have entry quantity resting (entryOpen).
            if (!eod && leg.status !== 'placing' && this.entryOpen(leg)) await this.onEntryPending(leg, now);
        }
    }
}
