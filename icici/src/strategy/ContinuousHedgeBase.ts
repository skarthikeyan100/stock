import MomentumSignal from './MomentumSignal';
import { investmentForBroker } from '../prism/configVocabulary';
import { effectiveStartTime, isBeforeEntryStart } from '../util/entryStart';
import { BrokerRetry,isPermanentRejection } from '../util/brokerRetry';
import { NonFiniteAlert,profitTotalOf,shouldTrip } from './finiteGuard';
import * as fs from 'fs';
import * as path from 'path';
import Log from '../util/Log';
import GateLogger from '../util/GateLogger';
import { Strategy } from './strategy';
import { NiftyQuote,OptionQuote,Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import AntContractMaster from '../ant/AntContractMaster';
import { brokerLegOps,chunkedLegSell,LegContract } from './LegBrokerOps';
import ContractSelection,{ PCR_RECHECK_MS } from './ContractSelection';
import { isUnconfirmedBuyError } from './LegManager';
import { resolveUnconfirmedBuy as resolveUnconfirmedBuyShared,UnconfirmedBuyResolution,holdTickBriefly,buyStillWaiting,cancelBuysInFlight } from './unconfirmedBuy';
import { bookPlatformSoldLegs, settleSoldPart } from './platformSells';
import { carryOver,reportCarried,CarriedBatch,CarriedInput } from './dayRollover';
import { lostFollowUp,lostExitFollowUp } from './chainFollowUp';
import { LegExits,ExitHost,ExitReason,pointsRule,sellDriftReason } from './legExit';
import TrailExit from './TrailExit';
import { isInsufficientFunds } from './insufficientFunds';
import { isOverBudget } from '../util/buyBudget';
import { fetchOpenTradesWithRetry,heldQuantity } from './openTrades';
import { registerTrade,unregisterTrade } from '../processes/strategies/tokenRouter';
import { localDayKey } from './dayKey';
import { roundToTick } from '../util/tick';
import { roundDownToTick } from '../util/orderPriceCore';
import { clearPrice,tripSellPrice,keepTripSell,TripGuard,TRIP_FILL_WAIT_MS,isNonTransientRejection,MAX_NON_TRANSIENT,isCoveredByOthers,COVERED_RETRY_MS } from './maxProfitLock';
import { effectiveMaxProfit } from './effectiveMaxProfit';
import { profitLockoutText } from './resetTrip';
import { RestingSell,legRestingSells,noteRestingPlaced,noteRestingFilled,restingFromPending } from './restingCover';
import { expiryDayOverrideOf } from '../util/expirySkip';
import { isPastEodClose } from '../util/eodClose';
import { BrokerName,normalizeBrokerName } from '../util/brokerName';
import { NOT_PLACED_TAG,OrderCancelledNotification } from '../ipc/orderProtocol';
import { MOCK_BROKER,INDEX_LOT_SIZE,NIFTY_FREEZE_QUANTITY } from '../constants';

// Common code of SimpleContinuousStrategy, DoubledOnceSimpleContinuousStrategy, ScaledHedgedStrategy.
// What a strategy does differently is an override in its own class (the two Scaled ones share ScaledHedgeBase).



export const ROOT_MIN_PREMIUM = 100;
 // ContinuousStrategy's default; there is deliberately no config key for it
export const SELL_RETRY_MS = 10_000;
export const WAITING_HEDGE_RETRY_MS = 5_000;
export const PENDING_HEDGE_RETRY_MS = 30_000;
 // poll of a recorded unconfirmed hedge buy (the cancel notification settles it at once)
export const EOD_RETRY_MS = 5_000;
export const DEFAULT_STACK_RECOVERY_POINTS = 20;

export type Right = 'CE' | 'PE';

export interface SimpleLeg {
    id: string;
    broker?: string; // the broker the leg was bought at (absent on older legs: the block's configured broker); read by the day-rollover check
    carriedFromDay?: string; // the leg was taken back from an earlier day's state (dayRollover.ts); while open no new root is bought
    hadHedge?: boolean;      // carried leg: a hedge of it was recorded on an earlier day (not reported as "marked hedged but has no hedge leg")
    tsym: string;
    token: string;
    exchange: 'NFO' | 'BFO';
    strike: number;
    right: Right;
    role: 'root' | 'hedge';
    parentId?: string;
    entry: number; // weighted average entry price
    qty: number; // total bought (open or sold)
    soldQty: number; // sold so far (fill events)
    soldValue: number;
    hedged: boolean; // a hedge has been bought for this leg (or this leg is one)
    doubled?: boolean; // LEGACY (double-up removed 2026-11-13): only read from old state files, never written or used
    status: 'open' | 'closed';
    rootExit?: boolean; // CombinedProfit: this root reached its own profit and is being sold alone
    hedgeDue?: boolean; // CombinedProfit: this leg became the root after the other was sold at a profit: its hedge is bought at once
    sellQty: number; // quantity currently resting as a limit sell
    sellShortfall?: number; // quantity of the leg with NO resting sell although others rest (a placement the broker clamped, or a restart that found fewer resting sells than the leg holds): placed from the leg's ticks
    sellPrice: number;
    resting?: RestingSell[]; // what rests, per placement price: the max-profit total values that quantity at no more than it (restingCover.ts)
    lockPrice?: number; // since a max-profit trip: the price of its locked sell, never moved lower (maxProfitLock.ts). Persisted; cleared by the next trip
    niftyAt?: number; // Nifty LTP when this leg was bought (the stacking guard's reference; absent on adopted / older legs)
    hedgeSame?: boolean; // the held-back hedge follows the leg's direction (it closed at a profit) instead of going opposite
    hedgeWaiting?: boolean; // the hedge for this leg is held back by the stacking guard (retried from Nifty ticks once the leg is closed)
    doubleDue?: boolean; // LEGACY (double-up removed 2026-11-13): ignored, never triggers a buy
    pnlRef?: number; // price the maxProfit total values this leg from (a legacy double-up blended it); absent = its entry
    pnlRefPending?: boolean; // the maxProfit counting started while the leg was open: pnlRef is set from its next tick
    noFunds?: boolean; // this leg's hedge buy was given up: refused for insufficient funds, or rejected for any reason that is not a network error (2026-12-22); reported, never retried (`hedged` stays true)
    restarted?: boolean; // the FIRST order (root) closed at a profit with no hedge bought: no same-direction re-buy, the contract selection runs again for a new root
    lastLtp?: number; // last option tick (in memory use only; refreshed by ticks)
    peak?: number; // highest tick since the leg's entry (AddOnStop `trailPoints` only); persisted once it is at or above the leg's target
    exiting?: boolean; // an exit sell by a price rule went out and the follow-up has not run yet (legExit.ts; read by reconcile after a restart)
    // The hedge buy of this leg was UNCONFIRMED (timeout / cancel failed / broker unreadable) and may be live. `hedged` stays true meanwhile (no second
    // buy) and every buy of the strategy waits; the record is settled against the broker (cancelled with 0 filled -> `hedged` cleared and the hedge retried
    // through hedgeWaiting; filled -> adopted as the hedge child, never bought again). Persisted, so it survives a restart and a manual-review reset
    // (2026-11-25 Breeze L12: the flag stayed true with no hedge leg after the restart cleared the in-memory latch, so the leg hung unhedged).
    // `inFlight`: recorded BEFORE the buy call (which waits up to BUY_FILL_WAIT), so a restart in the middle of the wait cannot buy it twice.
    pendingHedge?: { tsym: string; token: string; exchange: 'NFO' | 'BFO'; strike: number; right: Right; premium: number; qty: number; same?: boolean; at: number; addToLegId?: string; heldBefore?: number; noFunds?: string; inFlight?: boolean };
    capBlocked?: number; // the maxInvestment that could not pay one lot of this leg's hedge: nothing is done until the configured value differs
    hedgeSteps?: number; // hedge buys made for this leg, one per `stop` step (absent on legs saved before the per-step re-hedge: normalised in the adverse trigger)
    addServed?: number; // AddOnStop: `stop` steps of this leg's fall already served (the hedge buy counts as the first step, then one add per further step); absent = not seen yet
    cancelSell?: boolean; // reconcile found this leg gone from the order side while a resting sell was recorded for it: that sell is cancelled from the tick path (a reconcile never trades)
    added?: boolean; // a later buy of the same contract was added to this leg (blended entry); the leg is no longer a never-hedged first order
    yielded?: boolean; // closed with nothing bought after it because the contract its follow-up would buy already had an open leg
    stopExit?: boolean; // the exit sell that went out was the completeStop one (legExit.ts): its fill restarts the hedge steps (restartStepsAfterStop)
    // Set on the legs that stay open when an opposite leg is exited by completeStop (restartStepsAfterStop); all persisted.
    ladderQty?: number; // quantity of the next hedge / follow-up bought for this leg (starts at initialQuantity), instead of the size from its own quantity
    levelFrom?: number; // price its hedge level is counted from, instead of its entry
    stepBase?: number; // DoubledOnceSimpleContinuous: child legs of this leg that do not count as used hedge steps (they were bought before the steps restarted)
    guardId?: string; // Stepped family: the open leg whose hedge step sized this leg when that is not its parent (a closed leg's follow-up); it counts as that leg's child for the steps
    levelReset?: boolean; // a hedge buy of this leg was already in flight / unconfirmed at the restart: the leg it creates is level 1
    ended?: boolean; // closed leg settled by a reset(): no follow-up of any kind (lost follow-up, stale hedged flag, queued hedge) is ever run for it; kept for P&L / sell ownership / fill matching
    avgDone?: number; // AveragingStrategy: adds made to this leg (the index of the next step)
    lastBuy?: number; // AveragingStrategy: price of the last buy of this leg (the next step is measured from it); absent = its entry
}

export interface State {
    day: string;
    legs: Record<string, SimpleLeg>;
    seq: number;
    pnlStarted?: boolean;
    cycleBase?: number; // CombinedProfit: realizedPnl when the current cycle began
    cycleClosing?: boolean; // CombinedProfit: the cycle target was reached, its legs are being sold
    realizedPnl: number;
    profitTripped: boolean;
    lossTripped?: boolean; // AveragingStrategy: maxLoss was reached: every leg closed, no new order until reset()
    rootNoFunds?: boolean; // the root buy was refused for insufficient funds: not retried today (reset() re-arms)
    pendingRoot?: PendingRootBuy; // the root buy in flight (it waits up to BUY_FILL_WAIT): persisted, so a restart mid-wait cannot buy a second root
    // Broker order ids of the sells this strategy's fill handler (or a reconcile that attributed a platform sell) already booked. sellIdsTracked is set only on a state
    // created by code that records them: a state without it is legacy and its reconcile falls back to quantities (see platformSells.ts).
    sellIdsTracked?: boolean;
    seenSells?: string[];
    freshStartOnEnable?: boolean; // set while the strategy is disabled; the first reconcile that finds it enabled starts it fresh (startFresh) and clears it
    sellQtys?: Record<string, number>; // quantity booked from each order's fill event (see platformSells.ts SeenSells.partQty)
    carried?: CarriedBatch[];
    pair?: { CE?: PairContract; PE?: PairContract };
    // AddOnStopSimpleContinuousStrategy: the right whose stop was served last (one add per step), the adds made, and an add buy still in flight / unconfirmed.
    lastAddTrigger?: Right;
    addSteps?: number;
    pendingAdd?: { tsym: string; token: string; exchange: 'NFO' | 'BFO'; right: Right; premium: number; qty: number; strike?: number; legId: string; triggerLegId: string; heldBefore: number; at: number; inFlight?: boolean; step?: number };
}
         // what earlier days left unresolved (see dayRollover.ts)

export type PendingRootBuy = { tsym: string; token: string; exchange: 'NFO' | 'BFO'; strike: number; right: Right; premium: number; qty: number; at: number };

export const opposite = (r: Right): Right => (r === 'CE' ? 'PE' : 'CE');
export const HEDGE_MULTIPLIER = 2;
 // V1: hedge quantity = HEDGE_MULTIPLIER x the causing leg quantity
export const PRICE_FRESH_MS = 10_000;
 // an open leg's tick older than this does not prove the hedge price condition (header 3)
export const DOUBLE_RETRY_MS = 30_000;

export interface PairContract { tradingSymbol: string; token: string; exchange: 'NFO' | 'BFO'; strike: number; premium: number }

export default abstract class ContinuousHedgeBase extends Strategy {
    // TODO processOptionQuote
    protected abstract runHedge(leg: SimpleLeg, reason: string, same: boolean): Promise<void>;
    protected abstract afterLegClosed(leg: SimpleLeg): Promise<void>;


    legTokenFeed = 'ant' as const;
 // legs carry ANT tokens whatever broker places the orders
    readonly reconcilesOnEnable = true;
 // sells filled while disabled are booked when it is enabled again

    protected state: State = { day: '', legs: {}, seq: 0, pnlStarted: true, realizedPnl: 0, profitTripped: false };

    protected loaded = false;

    protected lastNiftyLtp = 0;

    protected momentum = new MomentumSignal();
    protected selection = new ContractSelection(this, this.momentum);

    protected entering = false;

    protected settling = new Set<string>();
        // leg ids whose pending hedge buy is being settled against the broker
    protected lastPendingSettle = new Map<string, number>();

    protected manualReview = false;
 // an unconfirmed buy may be live: no new buys until a human looks and reset() clears it
    protected blocked = false;
      // reconcile could not read the open trades: no new entries
    protected pendingSides = new Set<Right>();
    // sides with a hedge buy in flight (not yet an open leg), so two hedges cannot both pass the one-per-side check
    protected tripGuard = new TripGuard();
 // retry backoff / fill-event wait of the maxProfit trip sells (in memory throttle only)
    protected placing = new Map<string, RestingSell>();
 // leg id -> the resting sell whose placement is in flight (it may already rest, or have filled)
    protected busy = new Set<string>();
           // leg ids with a hedge / sell placement in flight
    protected hedging = new Set<string>();
         // leg ids whose hedge buy is in flight (not `busy`: its sells, stop loss and close must not wait for the buy)
    protected rootInFlight = false;
                // the root buy is in flight (state.pendingRoot)
    protected settlingRoot = false;

    protected lastRootSettle = 0;

    protected lastSellAttempt = new Map<string, number>();

    protected brokerRetry = new BrokerRetry();
 // back-off and broker pause of refused sells / buys (util/brokerRetry.ts)
    protected exits = new LegExits();
 // market exits by a price rule (in-memory throttle only: the fill event closes the leg)
    protected lastEodAttempt = 0;
    protected lastStrandedCancel = 0;

    protected lastWaitingHedgeRetry = 0;

    protected gateLog = new GateLogger(`${this.tag} gate:`, PCR_RECHECK_MS);


    constructor(userId?: string) {
        super(userId);
    }


    receive(_oldStats: unknown, _newStats: unknown) {}


    protected get tag(): string { return `[${this.constructor.name}] [${this.userId}]`; }

    // For the shared helpers, which add the outer brackets themselves.
    protected get helperTag(): string { return `${this.constructor.name}] [${this.userId}`; }


    protected cfg(): any {
        return this.instanceConfig();
    }


    protected broker(): BrokerName | undefined {
        return (normalizeBrokerName(this.cfg()?.broker) || undefined) as BrokerName | undefined;
    }


    // The investment cap of THIS instance's broker: maxInvestmentByBroker[broker] when set, else maxInvestment (an instance is per broker, as is invested()).
    protected maxInvestmentCap(): number {
        const cfg = this.cfg();
        const broker = this.broker();
        return Number(broker ? investmentForBroker(cfg, broker) : cfg?.maxInvestment);
    }

    protected brokerOrKite(): BrokerName {
        return this.broker() ?? ('kite' as BrokerName);
    }


    // target (points): the distance of a leg's resting profit sell above its entry.
    protected targetGap(): number {
        return Number(this.cfg()?.target);
    }

    // What ends a leg at a profit is configured: without it no new root is bought.
    protected profitRuleSet(): boolean {
        return this.targetGap() > 0;
    }


    // stop (points): NOT an exit. The hedge trigger (entry - stop), the hedge level unit and the hedge size divisor.
    protected stopGap(): number {
        return Number(this.cfg()?.stop);
    }


    // completeStop (points, optional): a leg is exited in full when its price falls to entry - completeStop. Absent / 'none' / not a positive number = no stop loss.
    protected completeStop(): number {
        const v = Number(this.cfg()?.completeStop);
        return Number.isFinite(v) && v > 0 ? v : 0;
    }


    // Sell target of a leg: entry + target. The same for every leg.
    protected targetOf(leg: SimpleLeg): number {
        return roundToTick(leg.entry + this.targetGap());
    }

    // Full-exit distance of a leg: completeStop. 0 = no stop.
    protected completeStopDistance(_leg: SimpleLeg): number {
        return this.completeStop();
    }


    // Level of a hedge that protects `protectedLeg` (header 3b): how many `stop` steps it is below its entry. 1 when there is no such leg.
    protected hedgeLevelFor(protectedLeg: SimpleLeg | undefined): number {
        const pd = this.stopGap();
        const px = Number(protectedLeg?.lastLtp);
        if (!protectedLeg || !(pd > 0) || !(px > 0)) return 1;
        return Math.max(1, Math.floor(((protectedLeg.levelFrom ?? protectedLeg.entry) - px) / pd + 1e-9));
    }


    // completeStop rule (2026-12-11): once a leg is exited by its completeStop, the hedge steps start over. For an open leg of the OPPOSITE right the next hedge
    // is initialQuantity whatever its own size, later ones follow from that (ladderAfter), its level is counted from its price now. State only: runs where the fill is booked (live or reconcile), so it survives a restart.
    protected restartStepsAfterStop(stopped: SimpleLeg): void {
        const byStop = stopped.stopExit && stopped.soldValue / stopped.soldQty < stopped.entry;
        stopped.stopExit = undefined;
        if (!byStop) return;
        const lot = INDEX_LOT_SIZE.NIFTY;
        const initial = Math.floor(Number(this.cfg()?.initialQuantity) / lot) * lot;
        const legs = Object.values(this.state.legs);
        for (const l of legs) if (l.pendingHedge) l.levelReset = true;
        let survivor = false;
        for (const leg of this.openLegs()) {
            if (leg.right === stopped.right) continue;
            survivor = true;
            if (initial > 0) leg.ladderQty = initial;
            leg.levelFrom = leg.lastLtp && leg.lastLtp > 0 ? Math.min(leg.entry, leg.lastLtp) : leg.entry;
            // A cap that could not pay for the old size is tried again with the new one.
            if (leg.capBlocked !== undefined && !leg.noFunds && !leg.pendingHedge) { leg.capBlocked = undefined; leg.hedged = false; }
        }
        // The freed side is bought by the open leg's own protection, under its price condition: an older queued follow-up of a closed leg that wants
        // that side would take it first, at its own size and with no price condition, so it is dropped. The stopped leg's own follow-up is not touched.
        if (survivor) {
            for (const l of legs) {
                if (l === stopped || l.status !== 'closed' || !l.hedgeWaiting || l.hedged || l.pendingHedge) continue;
                if ((l.hedgeSame ? l.right : opposite(l.right)) !== stopped.right) continue;
                this.endFollowUp(l);
                Log.log(`${this.tag} the queued follow-up of ${l.tsym} (${l.id}) is dropped: ${stopped.right} was freed by a completeStop exit and is bought for the open leg`);
            }
        }
        Log.log(`${this.tag} ${stopped.tsym} (${stopped.id}) exited by completeStop: hedge steps restart${survivor && initial > 0 ? `, the next hedge of the open ${opposite(stopped.right)} leg is ${initial}` : ''}`);
    }


    // The ladder of a leg after a hedge of `bought` was filled for it: the same quantity (this strategy hedges 1x).
    protected ladderAfter(bought: number): number | undefined {
        return bought;
    }


    // maxProfit (rupees) is required in the block or as settings.maxProfit: no default here. Missing / not a positive number blocks every new entry (see the gate in
    // processNiftyQuote) and configValidation rejects such a config.
    protected maxProfit(): number {
        const own = this.cfg()?.maxProfit;
        // The block's own maxProfit (rupees) wins; without one, settings.maxProfit applies.
        return effectiveMaxProfit(own === undefined || own === null ? undefined : Number(own));
    }


    protected nonFiniteAlert = new NonFiniteAlert();


    // The maxProfit total of this broker's legs, CE and PE together: realized fills since counting started plus each open leg valued from its
    // pnlRef (entry when absent); the quantity covered by a resting sell is valued at no more than its price (restingCover.ts). A leg with no tick yet, still waiting for its reference tick, or with a non-numeric lastLtp / entry / pnlRef / quantity counts as 0
    // (the last kind is alerted, once per 10 min); a non-finite total never trips (finiteGuard.ts).
    protected profitTotal(): number {
        return profitTotalOf(this.userId, this.state.realizedPnl, this.openLegs().map((leg) => ({
            id: leg.id, remaining: this.remaining(leg), lastLtp: leg.lastLtp, ref: leg.pnlRef ?? leg.entry, pending: leg.pnlRefPending, resting: this.restingOf(leg),
        })), this.nonFiniteAlert);
    }


    // The leg's resting sells plus one whose placement is in flight.
    protected restingOf(leg: SimpleLeg): RestingSell[] {
        const inFlight = this.placing.get(leg.id);
        return inFlight ? [...legRestingSells(leg), inFlight] : legRestingSells(leg);
    }


    // Rebuilds the leg's resting record from the order side's pending sells; unreadable leaves it as it is.
    protected async readResting(leg: SimpleLeg): Promise<void> {
        try {
            leg.resting = restingFromPending(leg, await OrderClient.getInstance().getPendingSells(this.userId, this.brokerOrKite(), leg.tsym));
        } catch (e) {
            Log.log(`${this.tag} could not read the resting sells of ${leg.tsym}:`, e);
        }
    }


    // The legs the locked price of `leg` is computed over: another leg whose first sell is being placed counts at that price, as in the trip total.
    protected lockView(leg: SimpleLeg): SimpleLeg[] {
        return this.openLegs().map((l) => {
            const p = this.placing.get(l.id);
            return l !== leg && p && !(l.sellQty > 0) ? { ...l, sellQty: p.qty, sellPrice: p.price } : l;
        });
    }


    protected async checkMaxProfit(): Promise<void> {
        const cap = this.maxProfit();
        if (this.state.profitTripped || !(cap > 0)) return;
        const total = this.profitTotal();
        if (!shouldTrip(this.userId, total, cap, this.nonFiniteAlert)) return; // total >= cap, and only for a finite total (NaN must not trip)
        this.state.profitTripped = true; // synchronous, before any await: only one caller runs the close
        for (const leg of Object.values(this.state.legs)) delete leg.lockPrice; // a new trip locks its own prices
        this.save();
        Log.log(`${this.tag} MAX PROFIT TRIPPED - total=${Math.round(total)} threshold=${cap} (realized=${Math.round(this.state.realizedPnl)}) - closing every open leg of ${this.userId}, no new orders ${profitLockoutText()}`);
        await this.closeAllLegs('MAX PROFIT');
    }


    protected stateFile(): string {
        return path.join(__dirname, `../../.${this.constructor.name}.${this.userId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    }


    protected ensureLoaded(): void {
        const today = localDayKey();
        if (this.loaded && this.state.day === today) return;
        this.loaded = true;
        let fresh: State = { day: today, legs: {}, seq: 0, pnlStarted: true, realizedPnl: 0, profitTripped: false, sellIdsTracked: true, seenSells: [] };
        let earlier: State | null = null; // an earlier day's state: its open legs are checked against the platform's own sells (dayRollover.ts)
        try {
            const raw = JSON.parse(fs.readFileSync(this.stateFile(), 'utf8')) as State;
            if (raw?.day === today) {
                fresh = raw;
                if (fresh.pnlStarted !== true) {
                    // State written before maxProfit existed: start counting now, from zero, valuing the legs open now from their next tick.
                    fresh.pnlStarted = true;
                    fresh.realizedPnl = 0;
                    fresh.profitTripped = false;
                    for (const leg of Object.values(fresh.legs)) if (leg.status === 'open') { leg.pnlRef = undefined; leg.pnlRefPending = true; }
                }
            }
            else if (raw?.legs) earlier = raw;
        } catch { /* no file yet */ }
        this.state = fresh;
        if (earlier) {
            this.carryCounters(earlier);
            const carried = carryOver(earlier, this.carriedFrom(earlier));
            if (carried.length > 0) this.state.carried = carried;
        }
        this.rolloverCheck = this.checkCarried();
        for (const leg of this.openLegs()) this.watch(leg);
    }


    protected rolloverCheck: Promise<void> = Promise.resolve();


    // What the earlier day's state leaves unfinished: its open legs and its unconfirmed buys (pendingHedge, on an open or a closed leg). dayRollover.ts
    // reports each once and keeps its record in the new day's state. Nothing is settled at the broker here (that would cancel orders).
    protected carriedFrom(old: State): CarriedInput[] {
        const configured = this.brokerOrKite();
        const root = old.pendingRoot;
        const rootBuy: CarriedInput[] = root ? [{
            kind: 'pendingBuy' as const, broker: configured, tsym: root.tsym, open: true, remaining: root.qty, accounted: 0, record: { ...root },
            alert: `a root buy of ${root.qty} ${root.tsym} was still in flight when the day rolled over from ${old.day} - whether it filled is not known: check the broker's order book, trade book and position by hand`,
        }] : [];
        return rootBuy.concat(Object.values(old.legs).flatMap((l): CarriedInput[] => {
            const broker = l.broker ?? configured;
            const leg: CarriedInput = {
                broker, tsym: l.tsym, open: l.status === 'open',
                remaining: l.qty - l.soldQty, accounted: l.status === 'closed' ? l.qty : l.soldQty, record: l.status === 'open' ? this.carriedRecord(old, l) : l,
                alert: `${l.tsym} from ${old.day} was still open when the day rolled over - check the broker position by hand`,
            };
            const p = l.pendingHedge;
            if (!p) return [leg];
            return [leg, {
                kind: 'pendingBuy' as const, broker, tsym: p.tsym, open: true, remaining: p.qty, accounted: 0, record: { ...p, legId: l.id },
                alert: `an unconfirmed hedge buy of ${p.qty} ${p.tsym} (recorded on leg ${l.id} ${l.tsym}) was never settled before the day rolled over from ${old.day} - whether it filled is not known: check the broker's order book, trade book and position by hand`,
            }];
        }));
    }


    protected checkCarried(): Promise<void> {
        if (!this.state.carried?.length) return Promise.resolve();
        return reportCarried({
            tag: this.helperTag, userId: this.userId, batches: this.state.carried, persist: () => this.save(),
            carry: {
                openLegQty: (tsym) => this.heldInLegs(tsym),
                restore: (record, qty) => this.restoreCarried(record, qty),
                noteSells: (ids) => this.noteSeenSells(ids),
            },
        });
    }


    // What of an earlier day's state goes on with its open legs: leg ids stay unique and a served stop stays served.
    protected carryCounters(old: State): void {
        if (!Object.values(old.legs).some((l) => l.status === 'open')) return;
        this.state.seq = Math.max(this.state.seq, old.seq ?? 0);
        if (old.freshStartOnEnable) this.state.freshStartOnEnable = true;
        if (old.lastAddTrigger) this.state.lastAddTrigger = old.lastAddTrigger;
        if (old.addSteps) this.state.addSteps = old.addSteps;
    }


    // An open leg as the new day takes it back: its own entry, resting price and hedge state; what belonged to that day (locks, refusals, exits in
    // flight, last tick, sells) is dropped. The child legs that are not carried are taken off the step counts, so the hedge step stays what it was.
    // A leg that is no add counts as a root (as an adopted position does).
    protected carriedRecord(old: State, leg: SimpleLeg): SimpleLeg {
        const children = Object.values(old.legs).filter((c) => c.parentId === leg.id || c.guardId === leg.id);
        const goneBought = children.filter((c) => c.status !== 'open' && c.qty > 0).length;
        const goneSold = children.filter((c) => c.status === 'closed' && c.soldQty > 0).length;
        const r: SimpleLeg = { ...leg, carriedFromDay: old.day, role: leg.added ? leg.role : 'root', hadHedge: leg.hadHedge || children.length > 0 };
        if (goneBought > 0) r.stepBase = (leg.stepBase ?? 0) - goneBought;
        if (leg.noFunds || leg.capBlocked !== undefined) r.hedged = false; // refused that day: tried again
        delete r.noFunds; delete r.capBlocked; delete r.pendingHedge; delete r.hedgeWaiting; delete r.levelReset;
        delete r.lockPrice; delete r.exiting; delete r.stopExit; delete r.cancelSell; delete r.pnlRef; delete r.pnlRefPending;
        delete r.lastLtp; delete r.resting; delete r.peak;
        return r;
    }


    // Puts `qty` of a carried leg back (state only). Nothing rests until reconcile reads the order side's pending sells: a sell that expired overnight
    // is placed again from the ticks, at this leg's own target.
    protected restoreCarried(record: SimpleLeg, qty: number): void {
        const id = this.state.legs[record.id] ? this.newLegId() : record.id;
        const leg: SimpleLeg = { ...record, id, broker: record.broker ?? this.brokerOrKite(), qty, soldQty: 0, soldValue: 0, status: 'open', sellQty: 0, sellShortfall: 0 };
        this.state.legs[id] = leg;
        this.watch(leg);
    }


    protected save(): void {
        try {
            fs.writeFileSync(this.stateFile(), JSON.stringify(this.state));
        } catch (e: any) {
            Log.log(`${this.tag} ALERT: could not persist state: ${e?.message ?? e}`);
        }
    }


    // ---- helpers ----

    protected openLegs(): SimpleLeg[] {
        return Object.values(this.state.legs).filter((l) => l.status === 'open');
    }


    protected legByToken(token: string, tsym?: string): SimpleLeg | undefined {
        const open = this.openLegs();
        return open.find((l) => l.token === String(token)) ?? (tsym ? open.find((l) => l.tsym === tsym) : undefined);
    }


    // The open leg a sell fill that no exit of ours explains belongs to. Several legs may share a contract (an add of AddOnStop / Averaging is its own leg, with its
    // own target): then it is the one whose resting sell is at the fill's price (the nearest one), else the first.
    protected legOfSellFill(trade: Trade): SimpleLeg | undefined {
        const token = String(trade.token);
        const same = this.openLegs().filter((l) => l.token === token || (!!trade.tsym && l.tsym === trade.tsym));
        if (same.length <= 1) return same[0];
        const price = Number(trade.price);
        const resting = same.filter((l) => l.sellQty > 0 && l.sellPrice > 0);
        if (!(price > 0) || resting.length === 0) return same[0];
        return resting.reduce((best, l) => Math.abs(l.sellPrice - price) < Math.abs(best.sellPrice - price) ? l : best);
    }


    // What the open legs of one contract hold together.
    protected heldInLegs(tsym: string): number {
        return this.openLegs().filter((l) => l.tsym === tsym).reduce((sum, l) => sum + this.remaining(l), 0);
    }


    protected remaining(leg: SimpleLeg): number {
        return leg.qty - leg.soldQty;
    }


    protected invested(): number {
        return this.openLegs().reduce((sum, l) => sum + l.entry * this.remaining(l), 0);
    }


    // The part of maxInvestment still free. Hedge buys waiting for their fill count too: their cost is not in the open legs yet.
    protected investmentRoom(): number {
        const buying = Object.values(this.state.legs).reduce((sum, l) => sum + (this.hedging.has(l.id) && l.pendingHedge ? l.pendingHedge.qty * l.pendingHedge.premium : 0), 0);
        return this.maxInvestmentCap() - this.invested() - buying;
    }


    protected watch(leg: SimpleLeg): void {
        registerTrade(leg.token, this, undefined, leg.exchange);
    }


    // The token router holds one registration per strategy, not per leg: another open leg on the same contract keeps it (live 2026-12-28: a sibling's
    // close left an AddOnStop leg without ticks, so its trail and completeStop were not monitored).
    protected unwatch(leg: SimpleLeg): void {
        if (this.openLegs().some((l) => l !== leg && l.token === leg.token)) return;
        unregisterTrade(leg.token, this, undefined, leg.exchange);
    }


    protected newLegId(): string {
        this.state.seq += 1;
        return `L${this.state.seq}`;
    }


    protected isEod(): boolean {
        if (MOCK_BROKER) return false;
        return isPastEodClose();
    }


    // End of day or the maxProfit trip: no new order of any kind, every open leg is closed (retried from Nifty ticks).
    protected isStopped(): boolean {
        return this.isEod() || this.state.profitTripped === true || this.state.lossTripped === true;
    }


    // The order process refuses a buy with a tagged error: "definitely not placed" is safe to retry, anything else may be live.
    // Returns true for "definitely not placed". `latch` (default true) sets manual review for the may-be-live case; the hedge passes false
    // because it first tries to resolve the outcome against the broker (resolveUnconfirmedBuy) and latches only if that fails.
    protected noteBuyError(e: any, what: string, latch = true): boolean {
        const msg = String(e?.message ?? e);
        if (msg.includes(NOT_PLACED_TAG) && !isUnconfirmedBuyError(e)) return true; // definitely not placed
        // Anything else (unconfirmed fill, timeout, transport error) leaves the outcome unknown: it may be live.
        if (latch) {
            this.manualReview = true;
            Log.log(`${this.tag} ALERT: ${what} may be live at the broker - no new buys until it is reviewed and the strategy is reset: ${msg}`);
        }
        return false;
    }


    canHandleOptionQuote = (quote: OptionQuote): boolean => {
        this.ensureLoaded();
        return this.momentum.isTracking(String(quote.token)) || this.openLegs().some((l) => l.token === String(quote.token));
    };


    // Nothing else of the chain is live: no other open leg, no buy in flight or waiting, no root in flight.
    protected cycleIdle(leg: SimpleLeg): boolean {
        if (this.openLegs().some((l) => l.id !== leg.id) || this.pendingSides.size > 0 || this.hedging.size > 0 || !!this.state.pendingRoot) return false;
        return !Object.values(this.state.legs).some((l) => !!l.pendingHedge || (l.hedgeWaiting && !l.hedged));
    }

    // A leg closed at a profit with nothing else live: the cycle ends. Nothing is re-bought on the same side; the root gate opens (every closed root is
    // marked restarted) and the entry selection (see entryUsesPcr) picks the next root.
    protected restartCycle(leg: SimpleLeg): void {
        leg.hedged = true;
        leg.hedgeWaiting = false;
        leg.restarted = true;
        for (const l of Object.values(this.state.legs)) if (l.role === 'root' && l.status === 'closed' && !l.restarted) { l.restarted = true; l.hedged = true; l.hedgeWaiting = false; }
        this.save();
    }

    // Last option tick of each open leg (price and arrival time), for the price condition of a hedge.
    protected ticks = new WeakMap<SimpleLeg, { ltp: number; at: number }>();

    // Price condition of an open leg's hedge (header 3), proven only by a recent tick: at or below entry - stop.
    protected hedgePriceMet(leg: SimpleLeg): boolean {
        const t = this.ticks.get(leg);
        return !!t && Date.now() - t.at <= PRICE_FRESH_MS && t.ltp <= leg.entry - this.stopGap();
    }

    // A closed leg that nothing is to be bought for any more.
    protected endFollowUp(leg: SimpleLeg): void {
        leg.hedged = true;
        leg.hedgeWaiting = false;
        leg.capBlocked = undefined;
    }

    // A leg closed at target while exactly one other leg is open (header 3): the closed leg's own follow-up is over (nothing is bought for it); the OPEN leg is
    // protected (the opposite right, sized from the open leg), now if its price condition holds, else from its first tick that meets it.
    protected async protectOpenLeg(leg: SimpleLeg, open: SimpleLeg): Promise<void> {
        // 2026-12-04 rule: a leg closed at target while another leg is still open. The closed leg's job is done, so the OPEN leg gets the protection:
        // its opposite right is bought, sized from the open leg's own quantity (not the closed leg's), only under the price condition (header 3).
        this.endFollowUp(leg); // nothing is ever bought for the closed leg (side free, cap change, reconcile)
        // A hedge already in flight / unconfirmed / refused for funds / over the cap keeps its own handling.
        const free = !open.noFunds && open.capBlocked === undefined && !open.pendingHedge && !this.hedging.has(open.id);
        const now = free && this.hedgePriceMet(open);
        if (now) open.hedged = false; // re-armed: the open leg is hedged for this follow-up
        this.save();
        Log.log(`${this.tag} ${leg.tsym} closed at target while ${open.tsym} is open: ${now ? `the open leg is protected now (opposite right, ${this.hedgeSizeNote(open)})`
            : free ? `nothing bought until ${open.tsym} trades at or below ${(open.entry - this.stopGap()).toFixed(2)}` : `${open.tsym}'s own hedge state is left as it is`}`);
        if (now) await this.hedge(open, `open leg protected after ${leg.tsym} closed at target`, false);
    }

    // How the hedge of an open leg is sized, for the log of protectOpenLeg.
    protected hedgeSizeNote(open: SimpleLeg): string {
        return open.ladderQty ? `ladder quantity ${open.ladderQty}` : `sized from its quantity ${open.qty}`;
    }

    // ---- reconcile ----

    async reconcile(maxAttempts = 15, retryDelayMs = 2000): Promise<void> {
        this.ensureLoaded();
        const openTrades = await fetchOpenTradesWithRetry(this.userId, this.helperTag, maxAttempts, retryDelayMs);
        if (!openTrades) {
            Log.log(`${this.tag} reconcile: order query exhausted retries, blocking new entries until next restart`);
            this.blocked = true;
            return;
        }
        this.blocked = false;
        await this.rolloverCheck; // the earlier days' leftovers are reported before today's reconcile
        const byKey = new Map<string, Trade>();
        for (const t of openTrades) byKey.set(String(t.token), t);
        // What the broker no longer holds of a leg, wholly or in part (one chunk of a sell above the freeze quantity filled, the next not yet), that the
        // platform's OWN order sold (a lock-profits sell that filled while this strategy was disabled and so was not told) is booked as a normal sell
        // here; only what no platform sell explains is treated as sold outside the platform below.
        const heldOf = (leg: { tsym: string }): number => {
            const t = byKey.get((leg as SimpleLeg).token) ?? openTrades.find((x) => x.tsym === leg.tsym);
            return t && Number(t.quantity) > 0 ? Number(t.quantity) : 0;
        };
        await bookPlatformSoldLegs({
            tag: this.helperTag, userId: this.userId, broker: this.brokerOrKite(),
            legs: Object.values(this.state.legs),
            // A partly held leg only when it is the contract's one open leg (which of several sold cannot be told).
            gone: this.openLegs().filter((leg) => { const held = heldOf(leg); return held === 0 || (held < this.remaining(leg) && this.openLegs().filter((l) => l.tsym === leg.tsym).length === 1); }),
            held: heldOf,
            seenIds: this.state.sellIdsTracked ? new Set(this.state.seenSells ?? []) : null, partQty: this.state.sellQtys,
            markSeen: (ids, booked) => this.noteSeenSells(ids, booked),
            book: (leg, qty, price) => this.bookPlatformSell(leg, qty, price),
        });
        this.save();
        // Persisted open legs: the broker's quantity is the truth; a leg the broker no longer holds was sold meanwhile.
        const byTsym = new Map<string, SimpleLeg[]>();
        for (const l of this.openLegs()) byTsym.set(l.tsym, [...(byTsym.get(l.tsym) ?? []), l]);
        const pendingAddTsym = ((this as any).state.pendingAdd?.tsym) as string | undefined; // an unsettled add (AddOn) is not absorbed into a leg
        for (const leg of this.openLegs()) {
            if (leg.status !== 'open') continue; // closed with the other legs of its contract above
            const t = byKey.get(leg.token) ?? openTrades.find((x) => x.tsym === leg.tsym);
            if (!t || !(Number(t.quantity) > 0)) {
                // Its recorded resting sell may still rest at the broker and would sell ANOTHER user's lots of the contract on a shared account:
                // flagged here, cancelled from the Nifty-tick path (cancelStrandedSells; a reconcile never trades).
                if (leg.sellQty > 0) leg.cancelSell = true;
                this.closeOutside(leg, 'reconcile');
                continue;
            }
            const sharing = byTsym.get(leg.tsym) ?? [leg];
            if (sharing.length > 1 || leg.tsym === pendingAddTsym || leg.carriedFromDay) { // a carried leg keeps its own quantity too
                // Several legs hold this contract (an add is its own leg), or an add buy is still unsettled: the broker's quantity is shared out, the newest leg gives up
                // first when the broker holds less than the legs, a surplus is left to the add's settlement (or just reported). Nothing is absorbed into one leg.
                const brokerQty = Number(t.quantity);
                const total = sharing.reduce((sum, l) => sum + this.remaining(l), 0);
                if (brokerQty < total) {
                    let missing = total - brokerQty;
                    for (const l of [...sharing].reverse()) {
                        const cut = Math.min(missing, this.remaining(l));
                        if (cut <= 0) continue;
                        missing -= cut;
                        if (cut === this.remaining(l)) { if (l.sellQty > 0) l.cancelSell = true; this.closeOutside(l, 'reconcile'); } // cancelled once no leg holds the contract
                        else { l.qty = this.remaining(l) - cut; l.soldQty = 0; l.soldValue = 0; }
                    }
                    Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} holds ${brokerQty} of the ${total} recorded over ${sharing.length} legs - ${total - brokerQty} was sold outside the platform, continuing with the held quantity`);
                } else if (brokerQty > total && leg.tsym !== pendingAddTsym && leg === sharing[0]) {
                    Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} holds ${brokerQty} but the legs record ${total} - the extra ${brokerQty - total} belongs to no leg of this strategy`);
                }
                if (leg.status === 'open') this.watch(leg);
                continue;
            }
            if (Number(t.quantity) < this.remaining(leg)) {
                // Partly sold outside the platform (a sell in the broker's app, booked by the sync): the leg continues with what is held.
                Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} holds ${Number(t.quantity)} of the ${this.remaining(leg)} recorded - ${this.remaining(leg) - Number(t.quantity)} was sold outside the platform, continuing with the held quantity (its P&L is not in this strategy's realizedPnl)`);
            }
            settleSoldPart(this.tag, leg, (outcome, pnl) => this.recordOutcome(outcome, pnl));
            leg.qty = Number(t.quantity);
            leg.soldQty = 0;
            leg.soldValue = 0;
            this.watch(leg);
        }
        // Broker positions this strategy has no record of (state file lost): adopt them. hedged is inferred from the book -
        // a CE and a PE both open means the pair is already hedged.
        const known = new Set(this.openLegs().map((l) => l.token));
        const pendingTsyms = new Set(Object.values(this.state.legs).filter((l) => l.pendingHedge).map((l) => l.pendingHedge!.tsym)); // a pending hedge buy is settled from the broker, not adopted as an unknown position
        if (this.state.pendingRoot) pendingTsyms.add(this.state.pendingRoot.tsym); // likewise a root buy still in flight
        const orphans = openTrades.filter((t) => Number(t.quantity) > 0 && !pendingTsyms.has(t.tsym) && !known.has(String(t.token)) && !this.openLegs().some((l) => l.tsym === t.tsym));
        const rights = new Set<Right>();
        for (const l of this.openLegs()) rights.add(l.right);
        const adopted: SimpleLeg[] = [];
        for (const t of orphans) {
            const contract = AntContractMaster.getInstance().findByToken(String(t.token));
            const right: Right = contract?.optionType === 'PE' ? 'PE' : 'CE';
            rights.add(right);
            const leg: SimpleLeg = {
                id: this.newLegId(), broker: this.brokerOrKite(), tsym: t.tsym, token: String(t.token), exchange: contract?.exch === 'BFO' ? 'BFO' : 'NFO',
                strike: contract?.strike ?? 0, right, role: 'root', entry: Number(t.price ?? t.originalEntryPrice), qty: Number(t.quantity),
                soldQty: 0, soldValue: 0, hedged: false, status: 'open', sellQty: 0, sellPrice: 0,
            };
            this.state.legs[leg.id] = leg;
            adopted.push(leg);
            this.watch(leg);
            Log.log(`${this.tag} reconcile: adopted unknown broker position ${leg.tsym} qty=${leg.qty} entry=${leg.entry}`);
        }
        if (rights.size > 1) for (const l of adopted) l.hedged = true;
        // An open leg marked hedged with no child leg, no pending record and no open leg on the hedge side is either a legitimate no-child case (the
        // first order closed at a profit, an adopted pair) or the 2026-11-25 defect (a cancelled / unconfirmed hedge buy left hedged: true, from code
        // before pendingHedge was recorded). State alone cannot tell them from a manual exit, so nothing is cleared (a wrong clear could buy a second
        // hedge): it is only reported. A recorded pendingHedge is the unambiguous case and is settled against the broker (settlePendingHedges).
        for (const leg of this.openLegs()) {
            if (leg.hedged && !leg.noFunds && !leg.pendingHedge && !leg.restarted && !leg.hadHedge && !Object.values(this.state.legs).some((l) => l.parentId === leg.id) && !this.openLegs().some((l) => l.right === opposite(leg.right))) {
                Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} is open and marked hedged but has no hedge leg and no ${opposite(leg.right)} leg is open - check whether its hedge was ever filled (a strategy reset does not clear it; set hedged false in the state file to have it hedged on the next adverse move)`);
            }
        }
        // Which legs already have a resting sell (so ticks do not place a second one).
        for (const leg of this.openLegs()) {
            try {
                let pending = await OrderClient.getInstance().getPendingSells(this.userId, this.brokerOrKite(), leg.tsym);
                const sharing = this.openLegs().filter((l) => l.tsym === leg.tsym);
                if (sharing.length > 1) { // each resting sell belongs to the leg whose target is nearest its price
                    const expected = (l: SimpleLeg) => l.sellPrice > 0 ? l.sellPrice : this.targetOf(l);
                    pending = pending.filter((p) => {
                        const price = Number(p.price);
                        if (!(price > 0)) return leg === sharing[0];
                        const owner = sharing.reduce((best, l) => Math.abs(expected(l) - price) < Math.abs(expected(best) - price) ? l : best);
                        return owner === leg;
                    });
                }
                leg.resting = restingFromPending(leg, pending); // before the price below is assumed: an assumed price never caps the max-profit total
                leg.sellQty = pending.reduce((s, p) => s + Number(p.quantity || 0), 0);
                if (leg.resting.length && !leg.resting.some((r) => r.price === leg.sellPrice)) leg.sellPrice = leg.resting[0].price; // the order side's price wins over a stale record
                if (leg.sellQty > 0 && !leg.sellPrice) leg.sellPrice = this.targetOf(leg);
                // Some of the leg rests but not all of it (2026-11-11: a clamped placement after an old double-up left 325 of 650 resting): the rest is placed from ticks.
                leg.sellShortfall = leg.sellQty > 0 && leg.sellQty < this.remaining(leg) ? this.remaining(leg) - leg.sellQty : 0;
                if (leg.sellShortfall > 0) Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} holds ${this.remaining(leg)} but only ${leg.sellQty} rests as a sell - placing the other ${leg.sellShortfall} from ticks`);
            } catch (e) {
                Log.log(`${this.tag} reconcile: could not read pending sells for ${leg.tsym}; assuming none rest:`, e);
                leg.sellQty = 0;
            }
        }
        this.scheduleLostFollowUp(); // after every close above (platform sells booked, outside closes): state only
        this.save();
    }


    // Strategy.noteDisabled (strategies.ts, enabled true -> false): remembered in the state file, so a restart in between does not lose it.
    noteDisabled(): void {
        this.ensureLoaded();
        if (!this.state.freshStartOnEnable) { this.state.freshStartOnEnable = true; this.save(); }
    }


    // Called first by every scheduleLostFollowUp (the last step of each reconcile). Whenever a strategy is enabled again it starts fresh (2026-12-15): what
    // happened while it was disabled (platform lock-profits sells, the user's sells, GTT fills) leaves no queued or lost follow-up behind. A reconcile that finds
    // it still disabled only records that (a restart while disabled, or a config flipped while the process was down). Returns true when the caller must stop.
    protected freshStartOnEnable(): boolean {
        if (!this.enabled) { this.noteDisabled(); return true; }
        if (!this.state.freshStartOnEnable) return false;
        this.state.freshStartOnEnable = false;
        this.startFresh();
        return true;
    }


    // The new start of a re-enable: rearmAfterTrip without its latch / counter clearing (max-profit and max-loss latches are released on demand only). Every closed
    // leg is settled (follow-up ended, `ended`, never deleted); a closed root re-opens the root gate when nothing is live (a new root at initialQuantity); a live
    // leg stays tracked with its resting sell and exit rules, its next hedge starting at step 1 / initialQuantity. No order is placed.
    protected startFresh(): void {
        const all = Object.values(this.state.legs);
        const inFlight = (l: SimpleLeg) => !!l.pendingHedge || this.hedging.has(l.id);
        const live = all.filter((l) => l.status === 'open' || inFlight(l));
        const reopened = live.length > 0 ? [] : all.filter((l) => l.role === 'root' && l.status === 'closed' && !l.restarted);
        for (const l of reopened) l.restarted = true;
        for (const l of all) {
            if (l.status !== 'closed' || inFlight(l)) continue;
            this.endFollowUp(l);
            l.ended = true;
            l.exiting = undefined;
            l.stopExit = undefined;
        }
        for (const leg of this.openLegs()) this.restartLiveLegSteps(leg);
        this.save();
        Log.log(`${this.tag} ALERT: enabled again - starting fresh: closed legs settled with no follow-up, ${live.length} live/pending leg(s) kept${reopened.length ? `, root(s) ${reopened.map((l) => l.tsym).join(', ')} re-opened for a new selection` : ''}; their next hedge starts at step 1 / initialQuantity (max-profit / max-loss latches untouched)`);
    }


    // A closed leg whose follow-up was lost (see chainFollowUp.ts): marked for the persisted hedgeWaiting retry (state only: a reconcile places no order, the
    // Nifty-tick retry does the buying with every guard of hedge()). A first order that made its target is marked restarted exactly as afterLegClosed does.
    // Not while disabled or stopped (max-profit trip / EOD): the leg is then picked up by the first reconcile that finds the strategy enabled and running.
    protected scheduleLostFollowUp(): void {
        if (this.freshStartOnEnable()) return;
        if (!this.enabled || this.isStopped()) return;
        const legs = Object.values(this.state.legs);
        // A leg an exit rule was selling when the process restarted: its follow-up runs if it was never hedged, or if nothing else is live (the chain
        // would die behind the one-root gate).
        const exit = lostExitFollowUp(legs);
        const dead = !!exit && (!exit.leg.hedged || (!this.endedForFunds(exit.leg as SimpleLeg) && this.chainDead()));
        for (const l of legs) if (l.status === 'closed') l.exiting = undefined;
        const lost = lostFollowUp(legs) ?? (dead ? exit : null);
        if (!lost) return;
        const leg = lost.leg as SimpleLeg;
        if (lost.firstOrderProfit || (lost.same && this.cycleIdle(leg))) {
            this.restartCycle(leg);
            Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} (${leg.id}) closed at a profit with no hedge and its follow-up was never run - no same-direction re-buy, the contract selection runs again for a new root`);
        } else if (lost.same && this.openLegs().length === 1) {
            // Closed at target with exactly one other leg open: the live path (afterLegClosed -> protectOpenLeg) ends this leg's follow-up and protects the open leg
            // from its own ticks under the price condition. Queuing the same-right buy here bought it at once, sized from the closed leg, with no price condition.
            this.endFollowUp(leg);
            Log.log(`${this.tag} reconcile: ${leg.tsym} (${leg.id}) closed at target while ${this.openLegs()[0].tsym} is open: nothing queued, the open leg is hedged from its ticks when its price condition holds`);
        } else {
            leg.hedged = false;
            leg.hedgeWaiting = true;
            leg.hedgeSame = lost.same;
            Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} (${leg.id}) closed by the platform's own sell (${leg.soldQty} @ ${(leg.soldValue / leg.soldQty).toFixed(2)}, entry ${leg.entry.toFixed(2)}) with its follow-up never run - the hedge is queued (hedgeWaiting): the ${lost.same ? 'same' : 'opposite'} right is bought from the next Nifty ticks (a reconcile places no order)`);
        }
        this.save();
    }


    // One root per day; a leg carried over from an earlier day holds the slot while it is open.
    protected rootTaken(): boolean {
        return Object.values(this.state.legs).some((l) => (l.role === 'root' && !l.restarted) || (!!l.carriedFromDay && l.status === 'open'));
    }


    // ---- entry ----

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        this.ensureLoaded();
        this.lastNiftyLtp = quote.ltp;
        if (!this.enabled) { this.gateLog.log('disabled'); return; }
        await this.cancelStrandedSells();
        await this.settlePendingHedges(false); // an unconfirmed hedge buy is settled even at EOD / after the max-profit trip / during a manual review
        await this.settlePendingRoot(); // a root buy a restart left in flight, or one whose outcome was unknown
        if (this.isStopped()) {
            if (Date.now() - this.lastEodAttempt > EOD_RETRY_MS) {
                this.lastEodAttempt = Date.now();
                await this.closeAllLegs(this.isEod() ? 'EOD' : this.state.lossTripped && !this.state.profitTripped ? 'MAX LOSS' : 'MAX PROFIT');
            }
            return;
        }
        if (!this.isTimeInRange()) { this.gateLog.log('outside time window'); return; }
        { const blocked = this.buysBlockedReason(); if (blocked) { this.gateLog.log(`buys blocked: ${blocked}`); return; } }
        if (this.blocked || !this.stateLoaded) { this.gateLog.log('state not loaded / open trades unreadable'); return; }
        await this.retryWaitingHedges();
        if (this.entering) return;
        if (this.state.pendingRoot) { this.gateLog.log('an earlier root buy is not settled yet'); return; }
        const cfg = this.cfg();
        const qty = Number(cfg.initialQuantity);
        const maxInvestment = this.maxInvestmentCap();
        if (!(maxInvestment > 0) || !this.profitRuleSet() || !(this.stopGap() > 0) || !(this.maxProfit() > 0)) { this.gateLog.log('maxInvestment / target / stop / maxProfit not set'); return; }
        // One root per day: after it, every order is a hedge. Adopted legs count (reconcile gives them role 'root').
        // A root whose profit ended the first-order cycle (`restarted`) does not count: the selection starts over.
        if (this.state.rootNoFunds) { this.gateLog.log('root buy refused for insufficient funds - not retried today (reset re-arms)'); return; }
        if (this.rootTaken()) { this.gateLog.log('root already opened today'); return; }
        // Only a NEW root waits (the first one and a re-selection alike): settlement, exits, hedges and EOD close are all handled above or elsewhere.
        if (isBeforeEntryStart('10:00', new Date(), this.cfg()?.startTime)) { this.gateLog.log(`before start time ${effectiveStartTime('10:00', this.cfg()?.startTime)}`); return; }

        this.entering = true; // synchronous, before any await
        // The root buy may wait minutes for its fill: this tick handler returns meanwhile (`entering` holds the slot).
        await holdTickBriefly(this.enterRoot(quote, qty, maxInvestment), this.tag);
    }


    // true: the root side needs PCR and the order-book surplus to agree. false: the surplus alone picks it. SimpleContinuous (and its subclasses),
    // SteppedSimpleContinuous (and its subclasses) and ScaledHedged override it with their block key `entryUsesPcr` (default true).
    protected entryUsesPcr(): boolean {
        return true;
    }


    protected async enterRoot(quote: NiftyQuote, qty: number, maxInvestment: number): Promise<void> {
        try {
            if (!this.brokerRetry.due('root')) return; // a refused root buy waits out its back-off or its broker's pause
            const ops = brokerLegOps(() => this.cfg()?.broker);
            const picked = await this.selection.getContractByPcrAndSurplus(quote.ltp, this.toMillis(quote.ltt) ?? Date.now(), this.tag, ops, ROOT_MIN_PREMIUM, expiryDayOverrideOf(this.cfg()), this.entryUsesPcr());
            if (!picked) return;
            await this.openRoot(picked.right, quote.ltp, qty, maxInvestment, picked.contract);
        } catch (e) {
            Log.log(`${this.tag} root entry failed:`, e);
        } finally {
            this.entering = false;
        }
    }


    protected excludeStrikes(right: Right): number[] {
        return this.openLegs().filter((l) => l.right === right && l.strike > 0).map((l) => l.strike);
    }


    // The rupees the root buy is sized against, both here (premium) and in the order process (order price, util/buyBudget.ts). Hedges never read it.
    protected rootBudget(maxInvestment: number): number {
        return maxInvestment;
    }


    // true: a root of initialQuantity > 0 that the budget cannot pay for is cut to the whole lots it can; false: it is not bought.
    protected cutsRootToBudget(): boolean {
        return false;
    }


    protected async openRoot(right: Right, ltp: number, qty: number, maxInvestment: number, picked?: LegContract): Promise<void> {
        // due() claims the pause probe, so it is asked once per attempt: enterRoot asked already when it passes `picked`.
        if (!picked && !this.brokerRetry.due('root')) return;
        const ops = brokerLegOps(() => this.cfg()?.broker);
        const contract = picked ?? await ops.pickContract(this.userId, ltp, right, ROOT_MIN_PREMIUM, [], expiryDayOverrideOf(this.cfg()));
        const budget = this.rootBudget(maxInvestment);
        const capText = budget === maxInvestment ? `maxInvestment ${maxInvestment}` : `root budget ${budget} of maxInvestment ${maxInvestment}`;
        const lot = INDEX_LOT_SIZE.NIFTY;
        // Whole lots the budget pays for at the picked premium.
        const affordable = contract.premium > 0 ? Math.max(0, Math.floor((budget - this.invested()) / contract.premium / lot)) * lot : 0;
        if (!(qty > 0) || this.cutsRootToBudget()) {
            // initialQuantity <= 0: size by the investment, never above one exchange order (freeze quantity). > 0 with cutsRootToBudget: at most that.
            qty = qty > 0 ? Math.min(Math.floor(qty / lot) * lot, affordable) : Math.min(affordable, Math.floor(NIFTY_FREEZE_QUANTITY / lot) * lot);
            if (!(qty > 0)) {
                this.gateLog.log(`root ${contract.tradingSymbol} @${contract.premium}: ${capText} does not pay for one lot (${lot})`);
                return;
            }
        } else if (this.invested() + contract.premium * qty > budget) {
            this.gateLog.log(`root ${contract.tradingSymbol} @${contract.premium} x${qty} would exceed ${capText}`);
            return;
        }
        if (!this.enabled || this.buysBlocked()) return; // changed while the contract was being picked
        // Recorded before the buy (it waits up to BUY_FILL_WAIT), so a restart mid-wait settles this order instead of buying a second root.
        const pending: PendingRootBuy = { tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, premium: contract.premium, qty, at: Date.now() };
        this.state.pendingRoot = pending;
        this.rootInFlight = true;
        this.save();
        let leg: SimpleLeg;
        let unsettled = false; // the outcome is unknown: the record stays, so no second root is bought and settlePendingRoot settles this order later
        try {
            let trade: Trade;
            try {
                // The cap applies again at the order price: the premium this was sized from can be lower than the price the order goes in at.
                trade = await ops.buy(this.userId, contract.tradingSymbol, contract.token, qty, contract.exchange, contract.premium, budget - this.invested());
            } catch (e) {
                Log.log(`${this.tag} root buy failed:`, e);
                this.brokerRetry.fail(this.brokerOrKite(), 'root', e);
                if (this.noteBuyError(e, `root buy ${contract.tradingSymbol}`, false)) { // definitely not placed: the next tick may try again, except for funds
                    if (isInsufficientFunds(e)) this.giveUpRoot(contract.tradingSymbol, e);
                    return;
                }
                // Outcome unknown (IPC timeout / unconfirmed fill): settle it against the order side and the broker instead of parking the strategy.
                const res = await this.resolveUnconfirmedBuy(contract);
                if (res.kind === 'none') {
                    if (isInsufficientFunds(e)) { this.giveUpRoot(contract.tradingSymbol, e); return; }
                    Log.log(`${this.tag} root buy of ${contract.tradingSymbol} was cancelled with 0 filled - no position, a new root may be tried`);
                    return;
                }
                if (res.kind === 'unknown') {
                    unsettled = true;
                    this.manualReview = true;
                    Log.log(`${this.tag} ALERT: root buy ${contract.tradingSymbol} may be live at the broker (${res.why}) - no new buys until it is reviewed and the strategy is reset`);
                    return;
                }
                trade = Object.assign(new Trade(), { quantity: res.qty, price: res.price });
                Log.log(`${this.tag} root buy of ${contract.tradingSymbol} had filled after all: adopting qty=${res.qty} @${res.price}`);
            }
            this.state.pendingRoot = undefined; // saved together with the new leg (addLeg)
            leg = this.addLeg(trade, contract, right, 'root', false);
            this.brokerRetry.forget('root');
        } finally {
            this.rootInFlight = false;
            if (!unsettled && this.state.pendingRoot === pending) { this.state.pendingRoot = undefined; this.save(); }
        }
        Log.log(`${this.tag} root ${right} ${leg.tsym} qty=${leg.qty} @${leg.entry}`);
        await this.placeSell(leg);
    }


    // A root buy recorded as in flight that no call is waiting on (a restart in the middle of its wait, or an outcome that was unknown): left alone while it still rests inside the
    // wait, then settled from the broker like an unconfirmed hedge buy (nothing bought: a new root may be tried; bought: adopted as the root).
    protected async settlePendingRoot(): Promise<void> {
        const p = this.state.pendingRoot;
        if (!p || this.rootInFlight || this.settlingRoot || Date.now() - this.lastRootSettle < PENDING_HEDGE_RETRY_MS) return;
        this.lastRootSettle = Date.now();
        this.settlingRoot = true;
        try {
            if (!this.isStopped() && await buyStillWaiting(this.userId, this.brokerOrKite(), p.tsym, p.at)) return;
            const res = await this.resolveUnconfirmedBuy({ tradingSymbol: p.tsym, premium: p.premium });
            if (this.state.pendingRoot !== p) return;
            if (res.kind === 'unknown') { Log.log(`${this.tag} pending root buy ${p.tsym} still unresolved (${res.why}) - retrying`); return; }
            this.state.pendingRoot = undefined;
            if (res.kind === 'none') { this.save(); Log.log(`${this.tag} pending root buy ${p.tsym} was not filled - no position, a new root may be tried`); return; }
            const leg = this.addLeg(Object.assign(new Trade(), { quantity: res.qty, price: res.price }), { tradingSymbol: p.tsym, token: p.token, exchange: p.exchange, strike: p.strike, premium: p.premium }, p.right, 'root', false);
            Log.log(`${this.tag} pending root buy of ${p.tsym} had filled: adopted qty=${leg.qty} @${leg.entry}`);
            if (!this.isStopped()) await this.placeSell(leg); // when stopped the close-all path sells it
        } catch (e) {
            Log.log(`${this.tag} settling the pending root buy of ${p.tsym} failed, retrying:`, e);
        } finally {
            this.settlingRoot = false;
        }
    }


    protected addLeg(trade: Trade, contract: { tradingSymbol: string; token: string; exchange: 'NFO' | 'BFO'; strike: number; premium: number }, right: Right, role: 'root' | 'hedge', hedged: boolean, parentId?: string): SimpleLeg {
        const filled = Number(trade.quantity) > 0 ? Number(trade.quantity) : 0;
        const price = Number(trade.price) > 0 ? Number(trade.price) : contract.premium;
        const parent = parentId ? this.state.legs[parentId] : undefined;
        if (parent?.levelReset) parent.levelReset = undefined; // a hedge in flight at the restart does not use up the ladder
        else if (parent?.ladderQty !== undefined && filled > 0) parent.ladderQty = this.ladderAfter(filled);
        const leg: SimpleLeg = {
            id: this.newLegId(), broker: this.brokerOrKite(), tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, role,
            parentId, entry: price, qty: filled, soldQty: 0, soldValue: 0, hedged, status: 'open', sellQty: 0, sellPrice: 0,
            ...(this.lastNiftyLtp > 0 ? { niftyAt: this.lastNiftyLtp } : {}),
        };
        this.state.legs[leg.id] = leg;
        this.watch(leg);
        this.save();
        return leg;
    }


    // `booked` (from bookPlatformSoldLegs): per order, the quantity accounted for so far. Recorded as sellQtys, so a later fill under the same order id still
    // counts at the next reconcile; without it the order counted as booked in full and the rest of a partly filled order was closed neutral (P&L lost).
    protected noteSeenSells(ids: string[], booked?: Record<string, number>): void {
        if (ids.length === 0) return;
        const seen = this.state.seenSells ?? (this.state.seenSells = []);
        for (const id of ids) {
            if (!seen.includes(id)) seen.push(id);
            delete this.state.sellQtys?.[id]; // accounted in full unless a quantity is recorded (here or by a fill event right after)
            if (booked?.[id] !== undefined) this.state.sellQtys = { ...(this.state.sellQtys ?? {}), [id]: booked[id] };
        }
    }


    // A sell of `qty` @ price that the platform's own order made while this strategy was not told (reconcile only): the same P&L bookkeeping as updateTrade
    // (realizedPnl / the maxProfit total, the leg's sold quantity), but no hedge / re-entry / max-profit check - a reconcile places nothing.
    protected bookPlatformSell(leg: SimpleLeg, qty: number, price: number): void {
        const ref = leg.pnlRefPending ? price : (leg.pnlRef ?? leg.entry);
        this.state.realizedPnl += qty * (price - ref);
        noteRestingFilled(leg, qty);
        leg.soldQty += qty;
        leg.soldValue += qty * price;
        if (leg.soldQty < leg.qty) return; // the rest is closed neutral by the caller (no platform sell behind it)
        leg.status = 'closed';
        leg.sellQty = 0;
        leg.sellShortfall = 0;
        leg.hedgeWaiting = false;
        this.unwatch(leg);
        this.restartStepsAfterStop(leg);
        const avgSell = leg.soldValue / leg.soldQty;
        const pnl = (avgSell - leg.entry) * leg.qty;
        this.recordOutcome(pnl >= 0 ? 'win' : 'loss', pnl);
        Log.log(`${this.tag} ${leg.tsym} closed qty=${leg.qty} entry=${leg.entry.toFixed(2)} sell=${avgSell.toFixed(2)} pnl=${Math.round(pnl)}`);
    }


    // ---- resting sell ----

    // Cancels the resting sell of a leg that reconcile closed as "not held" (cancelSell): with no open leg of this strategy on the contract, nothing of this
    // user's can be sold by it, so it could only sell other users' lots on the same broker account (live 2026-11-18: 65 @188.25 beside SimpleContinuous's 585 long).
    // The flag is cleared only once the cancel went through; a failure is retried at most once a minute. Never runs while the strategy is disabled.
    protected async cancelStrandedSells(): Promise<void> {
        const stranded = Object.values(this.state.legs).filter((l) => l.status === 'closed' && l.cancelSell && !this.openLegs().some((o) => o.tsym === l.tsym));
        if (stranded.length === 0 || Date.now() - this.lastStrandedCancel < 60_000) return;
        this.lastStrandedCancel = Date.now();
        for (const leg of stranded) {
            try {
                const res = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: leg.tsym, broker: this.brokerOrKite() });
                if (res.cancelFailed) { Log.log(`${this.tag} ALERT: could not cancel the stranded resting sell of the closed leg ${leg.id} ${leg.tsym} - retried in a minute`); continue; }
                leg.cancelSell = false;
                this.save();
                Log.log(`${this.tag} cancelled the stranded resting sell of the closed leg ${leg.id} ${leg.tsym} (this strategy holds none of it)${res.filledQty > 0 ? ` - ALERT: ${res.filledQty} had filled meanwhile` : ''}`);
            } catch (e) {
                Log.log(`${this.tag} ALERT: stranded resting sell of ${leg.tsym} not cancelled (retried in a minute):`, e);
            }
        }
    }


    // A leg the order side no longer holds was sold outside the platform (the broker's app, an expiry, a square-off) and booked by the sync or
    // the order process's own reconcile. Marked closed so no tick, hedge or sell retry touches a position that is not there.
    // P&L accounting: NEUTRAL. The real exit was not seen here, so nothing is added to realizedPnl / the maxProfit total (the closedTrades rows
    // the sync booked carry the real P&L; booking it again here would double count it) and the leg's open value leaves the total with it.
    // A leg with part of it sold by fills is trimmed to that part: the rest was never its own (over-claimed at adoption) or was sold elsewhere.
    protected closeOutside(leg: SimpleLeg, why: string): void {
        Log.log(`${this.tag} ALERT: ${why}: ${leg.tsym} (${this.remaining(leg)} left to sell) is no longer held by the broker - closed outside the platform, marking the leg closed (neutral P&L, not added to realizedPnl)`);
        if (leg.soldQty > 0 && leg.soldQty < leg.qty) {
            Log.log(`${this.tag} ${why}: ${leg.tsym} (${leg.id}) trimmed from ${leg.qty} to the ${leg.soldQty} its own sells cover (their P&L is already booked)`);
            leg.qty = leg.soldQty;
        }
        leg.status = 'closed';
        leg.sellQty = 0;
        leg.sellShortfall = 0;
        leg.hedgeWaiting = false;
        this.unwatch(leg);
        this.save();
    }


    // A live-path close of a leg the order side no longer holds (a refused sell, a max-profit pass whose fill event never came). The platform's OWN sell may
    // be what emptied it, with its fill event not delivered to this strategy (live 2026-11-25 12:10: the ANT stop-loss sell filled and was booked by the order
    // process, the event waited behind the hedge buy in this strategy's fill queue, the 10 s retry was refused as nothing sellable and the leg was closed as an
    // outside close with its -9399 missing from realizedPnl): such a sell is booked as a normal close at its booked price, with the same follow-up as
    // updateTrade. Only what no platform sell explains is closed outside the platform (neutral, ALERT).
    protected async closeGone(leg: SimpleLeg, why: string): Promise<void> {
        if (leg.status !== 'open') return;
        const hedgeWaiting = leg.hedgeWaiting;
        try {
            await bookPlatformSoldLegs({
                tag: this.helperTag, userId: this.userId, broker: this.brokerOrKite(),
                legs: Object.values(this.state.legs), gone: [leg],
                seenIds: this.state.sellIdsTracked ? new Set(this.state.seenSells ?? []) : null, partQty: this.state.sellQtys,
                markSeen: (ids, booked) => this.noteSeenSells(ids, booked),
                book: (l, qty, price) => this.bookPlatformSell(l, qty, price),
            });
        } catch (e) {
            Log.log(`${this.tag} ${why}: could not look up the platform's own sells of ${leg.tsym}:`, e);
        }
        if ((leg.status as string) === 'closed') {
            leg.hedgeWaiting = hedgeWaiting; // bookPlatformSell clears it (a reconcile places nothing); a live close keeps it as updateTrade does
            this.save();
            await this.afterLegClosed(leg);
            return;
        }
        if (leg.status === 'open') this.closeOutside(leg, why); // not covered, or only in part: the rest has no platform sell behind it
    }


    // A sell refused as "nothing sellable" (the broker's never-short guard): the position is gone if the order side holds nothing for the leg.
    // Returns true when the leg was closed for that reason, so the caller stops retrying.
    protected async closeIfNotHeld(leg: SimpleLeg, e: unknown): Promise<boolean> {
        if (!/nothing sellable/.test(String((e as any)?.message ?? e))) return false;
        if (leg.status !== 'open') return true;
        if ((await heldQuantity(this.userId, leg.token, leg.tsym)) !== 0) return false;
        if (leg.status === 'open') await this.closeGone(leg, 'sell refused');
        return true;
    }


    // The never-short guard held a resting sell back because other users' resting sells on the same broker account cover the held lots: the tick path
    // retries every SELL_RETRY_MS and would ALERT each time (live 2026-11-18, 20+ times). One plain line, then the next try is COVERED_RETRY_MS away.
    protected waitCovered(leg: SimpleLeg, quantity: number): void {
        this.lastSellAttempt.set(leg.id, Date.now() + COVERED_RETRY_MS - SELL_RETRY_MS);
        Log.log(`${this.tag} resting sell of ${quantity} ${leg.tsym} waits - the held lots are covered by another user's resting sell on the same ${this.brokerOrKite()} account; next try in ${COVERED_RETRY_MS / 60000} min`);
    }


    // trailPoints (trailExit.ts): the trailing exit replaces the resting sell. Averaging has its own ladder and never trails.
    protected trailSupported(): boolean {
        return true;
    }


    protected trailPoints(): number {
        return this.trailSupported() ? TrailExit.points(this.cfg()) : 0;
    }


    protected async placeSell(leg: SimpleLeg): Promise<void> {
        if (this.trailPoints() > 0) return;
        if (leg.status !== 'open' || this.busy.has(leg.id)) return;
        const quantity = this.remaining(leg);
        if (quantity <= 0) return;
        this.busy.add(leg.id);
        this.lastSellAttempt.set(leg.id, Date.now());
        const price = this.targetOf(leg);
        this.placing.set(leg.id, { qty: quantity, price });
        try {
            const res = await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: leg.tsym, instrumentId: leg.token, quantity, price, broker: this.brokerOrKite(),
            });
            this.bookPlacedSell(leg, quantity, price, res);
            this.brokerRetry.forget(`sell:${leg.id}`);
        } catch (e) {
            this.placing.delete(leg.id); // refused: nothing is known to rest
            if (await this.closeIfNotHeld(leg, e)) return;
            if (isCoveredByOthers(e)) { this.waitCovered(leg, quantity); return; }
            const f = this.brokerRetry.fail(this.brokerOrKite(), `sell:${leg.id}`, e);
            if (f.log) Log.log(`${this.tag} ${f.alert ? 'ALERT: ' : ''}resting sell for ${leg.tsym} failed (failure ${f.n}, retried with back-off):`, e);
        } finally {
            this.placing.delete(leg.id);
            this.busy.delete(leg.id);
        }
    }


    // Books a resting-sell placement by the quantity the order process says it PLACED, not the requested one: Kite's never-short guard can clamp a
    // sell (live 2026-11-11 14:13: the buy of a double-up had just filled, the position read lagged, 325 of 650 were placed while the leg was
    // booked as fully covered). The unplaced rest becomes `sellShortfall`, placed from the leg's ticks.
    protected bookPlacedSell(leg: SimpleLeg, requested: number, price: number, res: any): void {
        const placed = Number(res?.placedQuantity);
        const got = Number.isFinite(placed) && placed >= 0 ? Math.min(placed, requested) : requested; // an executor that reports nothing placed-wise is taken as fully placed
        leg.sellQty = got;
        leg.sellShortfall = requested - got;
        leg.sellPrice = price;
        noteRestingPlaced(leg, got, price, false);
        this.save();
        Log.log(`${this.tag} resting sell ${leg.tsym} qty=${got} @${price}`);
        if (got < requested) Log.log(`${this.tag} ALERT: only ${got}/${requested} of ${leg.tsym} placed as a resting sell (clamped by the broker's guard) - placing the other ${requested - got} from ticks`);
    }


    // Places the quantity of a leg that has no resting sell while others rest (sellShortfall). Capped at what the leg still holds.
    protected async placeShortfall(leg: SimpleLeg): Promise<void> {
        if (this.trailPoints() > 0) return;
        if (leg.status !== 'open' || this.busy.has(leg.id)) return;
        const quantity = Math.min(leg.sellShortfall ?? 0, this.remaining(leg));
        if (quantity <= 0) { leg.sellShortfall = 0; return; }
        this.busy.add(leg.id);
        this.lastSellAttempt.set(leg.id, Date.now());
        const price = this.targetOf(leg);
        this.placing.set(leg.id, { qty: quantity, price });
        try {
            const res: any = await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: leg.tsym, instrumentId: leg.token, quantity, price, broker: this.brokerOrKite(),
            });
            const placed = Number(res?.placedQuantity);
            const got = Number.isFinite(placed) && placed >= 0 ? Math.min(placed, quantity) : quantity;
            noteRestingPlaced(leg, got, price, true);
            this.brokerRetry.forget(`sell:${leg.id}`);
            leg.sellQty += got;
            leg.sellShortfall = quantity - got;
            this.save();
            Log.log(`${this.tag} resting sell (rest of the leg) ${leg.tsym} qty=${got} @${price}${leg.sellShortfall > 0 ? `, ${leg.sellShortfall} still unplaced` : ''}`);
        } catch (e) {
            this.placing.delete(leg.id);
            if (String((e as any)?.message ?? e).includes('nothing sellable')) {
                // Kite's never-short guard: nothing is left to sell, so the whole position already rests (the platform's pending list had missed an order,
                // live 2026-11-11 14:15: two resting sells of 325 on a 650 leg). Not a gap: stop retrying.
                leg.sellShortfall = 0;
                await this.readResting(leg); // only what the order side tracks counts as resting in the max-profit total
                this.save();
                Log.log(`${this.tag} ${leg.tsym}: the broker has nothing left to sell, so the rest of the leg already rests - no further sell placed`);
            } else if (isCoveredByOthers(e)) {
                this.waitCovered(leg, quantity);
            } else {
                const f = this.brokerRetry.fail(this.brokerOrKite(), `sell:${leg.id}`, e);
                if (f.log) Log.log(`${this.tag} ${f.alert ? 'ALERT: ' : ''}resting sell for the rest of ${leg.tsym} (${quantity}) failed (failure ${f.n}, retried with back-off):`, e);
            }
        } finally {
            this.placing.delete(leg.id);
            this.busy.delete(leg.id);
        }
    }


    protected async legTick(leg: SimpleLeg, ltp: number): Promise<void> {
        if (leg.status === 'open' && this.trailPoints() > 0 && TrailExit.noteHigh(leg, ltp, this.targetOf(leg))) this.save();
        if (leg.status !== 'open' || this.exits.awaiting(leg)) return; // an exit sell is out: nothing else until its fill is booked
        const why = this.exitReason(leg, ltp);
        if (why) { await this.exits.run(this.exitHost(), leg, why); return; }
        // A leg whose sell never got placed (placement failed, or a restart found none resting) is retried; not while another leg of the contract is being sold.
        if (!this.exits.contractBusy(leg, this.openLegs())) {
            if (leg.sellQty === 0 && !this.busy.has(leg.id) && Date.now() - (this.lastSellAttempt.get(leg.id) ?? 0) > SELL_RETRY_MS && this.brokerRetry.due(`sell:${leg.id}`)) {
                await this.placeSell(leg);
            } else if ((leg.sellShortfall ?? 0) > 0 && leg.sellQty > 0 && !this.busy.has(leg.id) && Date.now() - (this.lastSellAttempt.get(leg.id) ?? 0) > SELL_RETRY_MS && this.brokerRetry.due(`sell:${leg.id}`)) {
                await this.placeShortfall(leg);
            }
        }
        if (ltp <= leg.entry - this.stopGap() && this.needsHedge(leg)) {
            // Down `stop` with no live opposite leg. A flagged leg (its earlier hedge closed or was lost) is named as such in the log.
            const reason = leg.hedged ? 'no open opposite leg' : 'adverse move';
            leg.hedged = false;
            await this.hedge(leg, reason);
        }
    }


    // Header 3: whether an open leg needs a hedge now. A leg never hedged always does (runHedge decides side, funds and in-flight buys). A flagged leg
    // needs one when no open leg of the opposite right exists, whatever its flag says: a hedge sell the strategy never saw (filled while it was
    // disabled, or lost in a network outage) leaves the flag set (2026-12-02 tick guard). A hedge that closed does not block a new one.
    protected needsHedge(leg: SimpleLeg): boolean {
        if (leg.status !== 'open') return false;
        if (!leg.hedged) return true;
        if (leg.hedgeWaiting || leg.pendingHedge || leg.noFunds) return false;
        if (this.hedging.has(leg.id) || this.busy.has(leg.id) || this.settling.has(leg.id) || this.pendingSides.has(opposite(leg.right))) return false;
        return !this.openLegs().some((l) => l.right === opposite(leg.right));
    }


    // The price rules that close an open leg at market (legExit.ts), whichever holds first: completeStop (the price against the entry) and sellDrift
    // (the price against the resting sell). The leg stays open until the sell's fill event closes it (updateTrade books the loss into realizedPnl and
    // the maxProfit total, then the normal follow-up of a closed leg runs).
    protected exitReason(leg: SimpleLeg, ltp: number): ExitReason | undefined {
        const sl = this.completeStopDistance(leg);
        if (sl > 0 && ltp <= leg.entry - sl) return { label: 'STOP LOSS', detail: `${leg.tsym} ${ltp} <= entry ${leg.entry.toFixed(2)} - completeStop ${sl} (configured ${this.completeStop()})` };
        return sellDriftReason(leg, ltp, pointsRule(this.cfg()?.sellDrift)) ?? TrailExit.reason(leg, ltp, this.targetOf(leg), this.trailPoints());
    }


    protected exitHost(): ExitHost<SimpleLeg> {
        return {
            userId: this.userId, tag: this.tag, broker: this.broker(), cancelBroker: this.brokerOrKite(), busy: this.busy, retryMs: SELL_RETRY_MS,
            openLegs: () => this.openLegs(), mayContinue: () => this.enabled && !this.isStopped(), save: () => this.save(),
            closeIfNotHeld: (leg, e) => this.closeIfNotHeld(leg, e), waitCovered: (leg, quantity) => this.waitCovered(leg, quantity),
        };
    }


    // ---- hedge ----

    protected onePerSide(): boolean {
        return this.cfg()?.onePositionPerSide === true;
    }


    // True when a new leg on `right` must wait.
    //  - onePositionPerSide: a leg on that side is open (or a hedge buy on it is in flight); a CE and a PE may coexist, two CEs or two PEs may
    //    not. The held-back hedge is retried until the side is free (retryWaitingHedges, every 5 s).
    //  - otherwise the stacking guard (maxLegsPerSide): waits while that side already has maxLegsPerSide open legs, until Nifty has moved back
    //    toward the root by stackRecoveryPoints from the most adverse level an open leg on the side was bought at (CE: the lowest Nifty, PE:
    //    the highest). With no usable reference (adopted legs, no tick yet) it does not block.
    protected sideBlocked(right: Right): boolean {
        if (this.onePerSide()) return this.pendingSides.has(right) || this.openLegs().some((l) => l.right === right);
        const cfg = this.cfg();
        const max = Number(cfg?.maxLegsPerSide);
        if (!(max > 0)) return false;
        const open = this.openLegs().filter((l) => l.right === right);
        if (open.length < max) return false;
        const refs = open.map((l) => Number(l.niftyAt)).filter((v) => v > 0);
        const nifty = this.lastNiftyLtp;
        if (!refs.length || !(nifty > 0)) return false;
        const recoveryCfg = Number(cfg?.stackRecoveryPoints);
        const recovery = Number.isFinite(recoveryCfg) && recoveryCfg >= 0 ? recoveryCfg : DEFAULT_STACK_RECOVERY_POINTS;
        const moved = right === 'CE' ? nifty - Math.min(...refs) : Math.max(...refs) - nifty;
        return moved < recovery;
    }


    // Hedges held back by the side check are retried from Nifty ticks. Closed legs always (they get no option ticks); with onePositionPerSide
    // open legs too (one may have bounced back above its adverse trigger by the time the side frees), otherwise open legs retry on their own ticks.
    protected async retryWaitingHedges(): Promise<void> {
        if (Date.now() - this.lastWaitingHedgeRetry < WAITING_HEDGE_RETRY_MS) return;
        this.lastWaitingHedgeRetry = Date.now();
        for (const leg of Object.values(this.state.legs)) {
            if (leg.hedgeWaiting && !leg.hedged && (leg.status === 'closed' || this.onePerSide())) await this.hedge(leg, this.onePerSide() ? 'side free' : 'stacking guard lifted', !!leg.hedgeSame);
        }
    }


    // An unconfirmed buy (timeout, unknown fill) is resolved against the broker: cancel what still rests, then read the live position.
    //   'none'    - nothing bought: safe to retry
    //   'filled'  - `qty` is held (at `price`): book it
    //   'unknown' - the broker could not be read or a cancel failed: a human must look
    protected async resolveUnconfirmedBuy(contract: { tradingSymbol: string; premium: number }, heldBefore = 0): Promise<UnconfirmedBuyResolution> {
        // What this strategy's open legs already hold of the contract is not part of the unconfirmed buy.
        const inLegs = this.openLegs().filter((l) => l.tsym === contract.tradingSymbol).reduce((sum, l) => sum + this.remaining(l), 0);
        return resolveUnconfirmedBuyShared(this.userId, this.brokerOrKite(), contract, Math.max(heldBefore, inLegs));
    }


    // The hedge buys of this strategy wait HEDGE_BUY_FILL_WAIT (30 s) and are then bought at the market (OrderClient.buyContractBare hedgeMarket): true in
    // SimpleContinuous and SteppedSimpleContinuous (and so DoubledOnce / DoubledAlways / SizedByNeed / AddOnStop), false elsewhere. Sizes the restart settle window.
    protected hedgeBuysAtMarket(): boolean { return false; }


    // Every buy waits while a human review is pending or a hedge buy is unconfirmed (it may be live: a second one would double-buy).
    protected buysBlocked(): boolean {
        return this.buysBlockedReason() !== undefined;
    }

    // Why buys are blocked (undefined = they are not), for the gate log: the gate names the actual cause instead of one fixed text that read
    // "manual review / unconfirmed hedge buy pending" while an AddOnStop add buy was merely in flight (live 2026-12-22 10:21, 10:32, 10:46).
    protected buysBlockedReason(): string | undefined {
        if (this.manualReview) return 'manual review pending (reset the strategy after checking the broker)';
        const leg = Object.values(this.state.legs).find((l) => !!l.pendingHedge && !this.hedging.has(l.id)); // a hedge buy still in flight blocks only its own leg / side
        return leg ? `unconfirmed hedge buy ${leg.pendingHedge!.tsym} for ${leg.tsym} not settled with the broker yet` : undefined;
    }


    // Settles the recorded unconfirmed hedge buys against the broker (cancel whatever still rests, read the live quantity):
    //   nothing bought -> `hedged` cleared and the hedge retried through hedgeWaiting (open leg: its own ticks / the Nifty-tick retry);
    //   bought -> the fill is adopted as the hedge child leg, never bought again;
    //   unreadable / cancel failed -> stays pending, retried (throttled).
    // `force` ignores the throttle (a cancel notification, a reset); `onlyTsym` limits it to that contract. A busy leg is skipped.
    protected async settlePendingHedges(force: boolean, onlyTsym?: string): Promise<void> {
        for (const leg of Object.values(this.state.legs)) {
            const p = leg.pendingHedge;
            if (!p || (onlyTsym && p.tsym !== onlyTsym) || this.busy.has(leg.id) || this.hedging.has(leg.id) || this.settling.has(leg.id)) continue;
            if (!force && Date.now() - (this.lastPendingSettle.get(leg.id) ?? 0) < PENDING_HEDGE_RETRY_MS) continue;
            this.lastPendingSettle.set(leg.id, Date.now());
            this.settling.add(leg.id);
            try {
                // Left in flight by a restart: not cancelled while it still rests inside its wait.
                if (p.inFlight && !this.isStopped() && await buyStillWaiting(this.userId, this.brokerOrKite(), p.tsym, p.at, this.hedgeBuysAtMarket())) continue;
                const res = await this.resolveUnconfirmedBuy({ tradingSymbol: p.tsym, premium: p.premium });
                if (leg.pendingHedge !== p) continue; // settled / reset meanwhile
                if (res.kind === 'unknown') { Log.log(`${this.tag} pending hedge buy ${p.tsym} of ${leg.tsym} still unresolved (${res.why}) - retrying`); continue; }
                leg.pendingHedge = undefined;
                if (res.kind === 'none') {
                    if (p.noFunds) { this.giveUpHedge(leg, p.tsym, p.noFunds); continue; }
                    leg.hedged = false; leg.hedgeWaiting = true; leg.hedgeSame = p.same;
                    this.lastWaitingHedgeRetry = 0; // retried on the next Nifty tick
                    this.save();
                    Log.log(`${this.tag} pending hedge buy ${p.tsym} was cancelled with 0 filled - hedge flag of ${leg.tsym} cleared, will retry`);
                    continue;
                }
                const adopted = Object.assign(new Trade(), { quantity: res.qty, price: res.price });
                const hedgeLeg = this.addLeg(adopted, { tradingSymbol: p.tsym, token: p.token, exchange: p.exchange, strike: p.strike, premium: p.premium }, p.right, 'hedge', false, leg.id);
                Log.log(`${this.tag} pending hedge buy of ${p.tsym} had filled: adopted qty=${hedgeLeg.qty} @${hedgeLeg.entry} as the hedge of ${leg.tsym}`);
                if (!this.isStopped()) await this.placeSell(hedgeLeg); // when stopped the close-all path sells it
            } catch (e) {
                Log.log(`${this.tag} settling the pending buy of ${p.tsym} failed, retrying:`, e);
            } finally {
                this.settling.delete(leg.id);
            }
        }
    }


    // A hedge buy refused for insufficient funds (see insufficientFunds.ts), or refused by the broker for any reason that is not a network error
    // (util/brokerRetry.ts isNetworkError; user's decision 2026-12-22), is reported once and never retried. The leg keeps `hedged` true (and is
    // marked `noFunds`, the persisted give-up flag), so no tick, retry or reconcile path buys for it again; its resting sell and exits are unaffected.
    protected giveUpHedge(leg: SimpleLeg, tsym: string, e: unknown): void {
        leg.hedged = true;
        leg.hedgeWaiting = false;
        leg.noFunds = true;
        this.save();
        Log.log(`${this.tag} ALERT: hedge buy ${tsym} for ${leg.tsym} (${this.userId}) ${isInsufficientFunds(e) ? 'refused for insufficient funds' : 'rejected (not a network error)'} - not retried: ${(e as any)?.message ?? e}`);
    }


    protected giveUpRoot(tsym: string, e: unknown): void {
        this.state.rootNoFunds = true;
        this.save();
        Log.log(`${this.tag} ALERT: root buy ${tsym} (${this.userId}) refused for insufficient funds - not retried today (reset re-arms): ${(e as any)?.message ?? e}`);
    }


    // `same`: follow the leg's direction (buy the same right) instead of the opposite one - used when the leg closed at a profit.
    // Returns when the hedge is done, or after BUY_TICK_HOLD while its buy still waits for the fill (holdTickBriefly): the leg's stop, sells and
    // close are not held up by it (`hedging`, `pendingSides` and `hedged` keep a second buy out).
    protected hedge(leg: SimpleLeg, reason: string, same = false): Promise<void> {
        return holdTickBriefly(this.runHedge(leg, reason, same), this.tag);
    }


    // ---- fills ----

    // Books a platform Sell fill onto its leg (synchronously: no broker call) and returns the follow-up (max-profit check, hedge / re-entry) still to run,
    // or undefined when nothing follows (not our leg, a partial chunk, an order already booked).
    protected bookSell(trade: Trade): (() => Promise<void>) | undefined {
        if (trade.action !== 'Sell') return undefined; // our own buys are handled synchronously where they are placed
        this.ensureLoaded();
        const orderId = trade.brokerOrderId ? String(trade.brokerOrderId) : undefined;
        // An order already booked (the live-path repair of closeGone, or a reconcile, booked it from the order process's own record) is not booked again:
        // a late event must not land on another open leg of the same contract.
        if (orderId && this.state.sellIdsTracked && (this.state.seenSells ?? []).includes(orderId)) return undefined;
        const leg = this.exits.soldLeg(this.openLegs(), String(trade.token), trade.tsym) ?? this.legOfSellFill(trade);
        if (!leg) return undefined;
        const qty = Number(trade.quantity);
        if (!(qty > 0)) return undefined;
        if (orderId) {
            this.noteSeenSells([orderId]);
            this.state.sellQtys = { ...(this.state.sellQtys ?? {}), [orderId]: qty }; // if the order sold more than this event, the rest stays unaccounted
        }
        // The maxProfit total: this fill's P&L from the leg's reference (a leg that was open when counting started and has had no tick yet: 0).
        const fillPrice = Number(trade.price);
        const ref = leg.pnlRefPending ? fillPrice : (leg.pnlRef ?? leg.entry);
        this.state.realizedPnl += qty * (fillPrice - ref);
        noteRestingFilled(leg, qty);
        leg.soldQty += qty;
        leg.soldValue += qty * Number(trade.price);
        if (leg.soldQty < leg.qty) { this.save(); return undefined; } // chunked sell: the rest is still resting
        leg.status = 'closed';
        leg.sellQty = 0;
        leg.sellShortfall = 0;
        this.unwatch(leg);
        const avgSell = leg.soldValue / leg.soldQty;
        const pnl = (avgSell - leg.entry) * leg.qty;
        this.recordOutcome(pnl >= 0 ? 'win' : 'loss', pnl);
        Log.log(`${this.tag} ${leg.tsym} closed qty=${leg.qty} entry=${leg.entry.toFixed(2)} sell=${avgSell.toFixed(2)} pnl=${Math.round(pnl)}`);
        this.restartStepsAfterStop(leg);
        this.save();
        return () => this.afterLegClosed(leg);
    }


    updateTrade = async (trade: Trade): Promise<void> => {
        const followUp = this.bookSell(trade);
        if (followUp) await followUp();
    };


    // The fill dispatch of the strategies process: the sell is booked at once and the follow-up (a hedge buy waits up to BUY_FILL_WAIT for its fill) runs detached.
    // Awaiting it inside the per-user fill queue held every later fill of this strategy behind the buy (live 2026-11-25 12:10: a stop-loss sell fill sat
    // 10 s in the queue, the strategy's own retry saw the position gone and closed the leg as an outside close without its P&L).
    onFillBooked = async (trade: Trade): Promise<void> => {
        const followUp = this.bookSell(trade);
        if (followUp) void followUp().catch((e) => Log.log(`${this.tag} ALERT: follow-up of a closed leg failed:`, e));
    };


    // This leg, or a leg bought after it, had its hedge refused for funds: the chain ended there on purpose, so no earlier leg continues it.
    protected endedForFunds(leg: SimpleLeg): boolean {
        return !!leg.noFunds || Object.values(this.state.legs).some((l) => l.parentId === leg.id && this.endedForFunds(l));
    }


    // No open leg, no hedge waiting to be placed and no hedge buy in flight: with the one-root-per-day gate shut nothing could ever place another order.
    protected chainDead(_leg?: SimpleLeg): boolean {
        if (this.openLegs().length > 0 || this.pendingSides.size > 0 || this.hedging.size > 0 || !!this.state.pendingRoot) return false;
        return !Object.values(this.state.legs).some((l) => (l.hedgeWaiting && !l.hedged) || !!l.pendingHedge); // a recorded unconfirmed hedge buy is settled, not re-bought
    }


    onOrderCancelled = async (n: OrderCancelledNotification): Promise<void> => {
        // A resting sell that was cancelled outside this strategy is re-placed by the tick retry (sellQty is reset here).
        // Only a cancelled SELL on that leg's own contract counts: a cancelled/unfilled hedge BUY (or a sell on
        // another contract) leaves every other leg's resting sell live, and resetting them made the tick retry try to
        // place a duplicate sell every 10 s (refused by the never-short guard, but an ALERT each time).
        if (n.action === 'Buy') {
            // A cancelled / rejected BUY matters only for a recorded unconfirmed hedge buy of that contract: settle it from the broker now.
            this.ensureLoaded();
            if (Object.values(this.state.legs).some((l) => l.pendingHedge?.tsym === n.tradingSymbol)) await this.settlePendingHedges(true, n.tradingSymbol);
            return;
        }
        if (n.action !== 'Sell') return;
        for (const leg of this.openLegs()) {
            if (leg.tsym !== n.tradingSymbol || leg.sellQty <= 0 || this.busy.has(leg.id)) continue;
            leg.sellQty = 0;
            leg.sellShortfall = 0; // the tick retry places the whole remainder
        }
    };


    // ---- EOD ----

    // The maxProfit exit of one open leg (user's rule 2026-11-13: lock the cap, never dump at the bid; 2026-11-13 10:53 the old cancel-and-sell-at-the-bid
    // booked 4732 on a 5044 trip of a 5000 cap). The trip is judged on the last tick; the exit is a limit sell at `clearPrice`, the price at which the
    // strategy total equals the cap, but never below the marketable floor (tripSellPrice: last tick LTP less 5%, tightening after a refusal): live 14:35
    // clearPrice was 41 on a 126 leg because other legs had already realized more than the cap, and the broker refused the price as outside the exchange
    // band. A resting sell stays when it sits at clearPrice or above it but at/below the market (keepTripSell); any other (below clearPrice locks less,
    // above the market sits out of reach, user's rule 2026-11-13 12:14) or none is cancelled - confirmed at the broker - and one limit sell for the unsold
    // quantity is placed. The leg stays open until the sell fills (updateTrade closes it); there is no drop to the bid (EOD closes whatever still rests).
    // Caller holds the leg's busy slot. Idempotent: it runs again every EOD_RETRY_MS from the Nifty ticks; a refused placement backs off (TripGuard).
    // After a cancel that reported a fill (live 14:35:21: all 195 of a leg sold while cancelling) the leg's fill events may not have arrived: nothing
    // is placed until the order side's held quantity agrees with the leg (or the events arrive and close it), bounded by TRIP_FILL_WAIT_MS.
    // Serialized per strategy: passes from successive ticks each walk the legs, and legs have separate busy slots, so two legs of one contract could be in a
    // cancel-all / place at once (live 2026-12-22 11:22: leg A's re-price cancelled every resting sell of the contract and zeroed its siblings' books while a
    // sibling's sell was still being placed -> a sell resting that no leg booked, and a fourth sell attempted for three legs, stopped only by the never-short guard).
    private tripChain: Promise<void> = Promise.resolve();
    protected async lockProfitOnLeg(leg: SimpleLeg, cap: number): Promise<void> {
        const run = this.tripChain.then(() => this.lockProfitOnLegLocked(leg, cap));
        this.tripChain = run.catch(() => undefined);
        return run;
    }

    private async lockProfitOnLegLocked(leg: SimpleLeg, cap: number): Promise<void> {
        if (leg.pnlRefPending) return; // valued from its next tick; the price that locks the cap is unknown until then
        if (this.remaining(leg) <= 0) return;
        if (!this.tripGuard.due(leg.id)) return; // a refused placement / cancel is retried with a growing delay, not every pass
        const clear = clearPrice(leg, this.lockView(leg), this.state.realizedPnl, cap);
        let prev: { qty: number; price: number } | undefined; // the resting sell this pass cancels: put back if its replacement is refused
        if (leg.sellQty > 0 && this.tripGuard.exhausted(leg.id)) return; // refused by the broker MAX_NON_TRANSIENT times: the resting sell stays, no more cancel/replace
        if (leg.sellQty > 0) {
            if (keepTripSell(leg.sellPrice, clear, leg.lastLtp, leg.lockPrice)) { // a retry pass never churns
                if (!(Number(leg.lockPrice) > 0)) { leg.lockPrice = leg.sellPrice; this.save(); } // the sell kept at the trip is its lock sell from here on
                const missing = Math.min(leg.sellShortfall ?? 0, this.remaining(leg) - leg.sellQty);
                if (missing > 0) await this.placeTripSell(leg, missing, leg.sellPrice, true, cap); // the unplaced rest rests at the same price
                return;
            }
            // Re-price pass over a resting trip sell the leg still books as resting: that sell may already have FILLED with its fill event not yet delivered
            // to this strategy (live 2026-11-23 10:02:38-42: filled 88.65, the next 5 s pass re-priced it; the cancel found nothing resting and reported no fill, so
            // a second full-size sell was placed for the closed leg, stopped only by Kite's never-short guard). Nothing is cancelled or placed while the order
            // side's held quantity is below what the leg still holds: the events book the fill (closing the leg) or, after TRIP_FILL_WAIT_MS, the leg is settled below.
            const heldNow = await heldQuantity(this.userId, leg.token, leg.tsym);
            if (leg.status !== 'open' || this.remaining(leg) <= 0) return; // the fill events arrived while the position was read
            if (heldNow !== undefined && heldNow < this.remaining(leg)) {
                this.tripGuard.markFill(leg.id);
                const expired = Date.now() - (this.tripGuard.fillWait(leg.id) ?? Date.now()) > TRIP_FILL_WAIT_MS;
                if (!expired) { Log.log(`${this.tag} MAX PROFIT: ${leg.tsym} is (partly) sold per the order side (held ${heldNow} of ${this.remaining(leg)}), waiting for its fill events before re-pricing (nothing cancelled or placed)`); return; }
                this.tripGuard.clearFill(leg.id);
                if (heldNow === 0) { await this.closeGone(leg, 'MAX PROFIT (fill events never arrived)'); return; }
            }
            const res = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: leg.tsym, broker: this.brokerOrKite() });
            if (res.cancelFailed) {
                const n = this.tripGuard.fail(leg.id, Date.now(), { broker: this.brokerOrKite(), error: res.error ?? 'cancel failed' });
                if (this.tripGuard.shouldLogFailure(n)) Log.log(`${this.tag} MAX PROFIT: could not cancel the resting sell of ${leg.tsym} (it may still fill), retrying with backoff (failure ${n})`);
                return;
            }
            if (leg.sellPrice > 0) prev = { qty: leg.sellQty, price: leg.sellPrice };
            leg.sellQty = 0;
            leg.sellShortfall = 0;
            for (const l of this.openLegs()) if (l.tsym === leg.tsym && l.id !== leg.id) { l.sellQty = 0; l.sellShortfall = 0; l.resting = []; } // the cancel took the other legs' resting sells of the contract too: they are placed again from their ticks
            this.save();
            if (res.filledQty > 0) {
                // Part (or all) of the old sell filled while it was cancelled: its fill events update soldQty (they may lag); the next pass sizes what is really left.
                this.tripGuard.markFill(leg.id);
                Log.log(`${this.tag} MAX PROFIT: ${res.filledQty} of ${leg.tsym} sold while cancelling the resting sell - the rest is re-priced on a later pass, once the fills are booked`);
                return;
            }
        }
        let quantity = this.remaining(leg);
        const since = this.tripGuard.fillWait(leg.id);
        if (since !== undefined) {
            const held = await heldQuantity(this.userId, leg.token, leg.tsym);
            if (leg.status !== 'open') { this.tripGuard.clearFill(leg.id); return; } // the fill events arrived meanwhile and closed it
            quantity = this.remaining(leg);
            const expired = Date.now() - since > TRIP_FILL_WAIT_MS;
            if (held === 0) {
                if (!expired) { Log.log(`${this.tag} MAX PROFIT: ${leg.tsym} is fully sold per the order side, waiting for its fill events (nothing placed)`); return; }
                this.tripGuard.clearFill(leg.id);
                await this.closeGone(leg, 'MAX PROFIT (fill events never arrived)');
                return;
            }
            if ((held === undefined || held < quantity) && !expired) return; // the fills are not booked on the leg yet: its remaining/realized would misprice the sell
            if (held !== undefined) quantity = Math.min(quantity, held);
            this.tripGuard.clearFill(leg.id);
        }
        if (quantity <= 0) return;
        const safe = this.tripGuard.safeQty(leg.id);
        if (safe !== undefined && safe > 0 && safe < quantity) quantity = safe; // the broker refused the whole leg once (funds/margin) but accepted this much before
        const attempt = this.tripGuard.attempts(leg.id);
        // Never below the trip's own earlier lock price (its sell may have been cancelled after a part fill).
        const price = Math.max(tripSellPrice(clearPrice(leg, this.lockView(leg), this.state.realizedPnl, cap), leg.lastLtp, attempt), Number(leg.lockPrice) || 0);
        await this.placeTripSell(leg, quantity, price, false, cap, prev);
    }


    // One limit sell for `quantity` of `leg` at `price` after a maxProfit trip. `add` = the leg already has a resting sell at this price and this is its unplaced rest.
    protected async placeTripSell(leg: SimpleLeg, quantity: number, price: number, add: boolean, cap: number, prev?: { qty: number; price: number }): Promise<void> {
        if (leg.status !== 'open' || this.remaining(leg) <= 0) return; // re-read: a fill event may have closed the leg since this pass was decided (never sell a closed leg)
        try {
            const res: any = await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: leg.tsym, instrumentId: leg.token, quantity, price, broker: this.brokerOrKite(), locked: true,
            });
            this.tripGuard.ok(leg.id);
            if (add) {
                const placed = Number(res?.placedQuantity);
                const got = Number.isFinite(placed) && placed >= 0 ? Math.min(placed, quantity) : quantity;
                noteRestingPlaced(leg, got, price, true);
                leg.sellQty += got;
                leg.sellShortfall = quantity - got;
                this.save();
            } else this.bookPlacedSell(leg, quantity, price, res);
            leg.lockPrice = price;
            this.save();
            Log.log(`${this.tag} MAX PROFIT: resting sell ${leg.tsym} qty=${quantity} @${price} (locks ${cap})`);
        } catch (e) {
            const nothingSellable = /nothing sellable/.test(String((e as any)?.message ?? e));
            if (add && nothingSellable) {
                leg.sellShortfall = 0; // the broker has nothing left to sell: the rest of the leg already rests
                this.save();
                return;
            }
            if (nothingSellable && leg.status === 'open') {
                // The never-short guard sees nothing to sell (live 14:35:29: the leg had just been sold, its fill event had not arrived). Held nothing: give the
                // event its grace, then close the leg; held something else: a resting sell this strategy does not know of, retried with backoff.
                if ((await heldQuantity(this.userId, leg.token, leg.tsym)) === 0) {
                    if (this.tripGuard.goneExpired(leg.id)) await this.closeGone(leg, 'MAX PROFIT sell refused');
                    else Log.log(`${this.tag} MAX PROFIT: ${leg.tsym} has nothing sellable at the broker - waiting for its fill events before closing the leg`);
                    return;
                }
            }
            const partialPlaced = !!(e as any)?.partial || /after placing [1-9]\d*\//.test(String((e as any)?.message ?? e)); // some chunks already rest: restoring would oversell
            if (isCoveredByOthers(e)) {
                // The held lots are covered by another user's resting sell on the same broker account (never-short guard): asking again changes nothing until
                // that order fills / is cancelled, so no ALERT and no 5-60 s retry storm - one plain line, the next try in COVERED_RETRY_MS. The locked
                // sell is not dropped: it is placed as soon as the guard lets it through.
                const n = this.tripGuard.coveredByOthers(leg.id);
                if (this.tripGuard.shouldLogCovered(n)) Log.log(`${this.tag} MAX PROFIT: the locked sell of ${quantity} ${leg.tsym} waits - the held lots are covered by another user's resting sell on the same ${this.brokerOrKite()} account; next try in ${COVERED_RETRY_MS / 60000} min (attempt ${n})`);
            } else if (isNonTransientRejection(e) && !isPermanentRejection(e)) {
                // The broker refused the order itself (funds / limit / margin / RMS): the same order can never succeed on a retry. One ALERT, a slow bounded
                // retry sized to what the broker accepted before (the sell just cancelled), and the cancelled sell is put back below so the leg is never bare.
                const n = this.tripGuard.failNonTransient(leg.id, prev?.qty);
                if (n <= MAX_NON_TRANSIENT)
                    Log.log(`${this.tag} ALERT: MAX PROFIT locked sell for ${leg.tsym} (${quantity} @${price}, ${this.brokerOrKite()}) REFUSED by the broker, not retryable as is (refusal ${n}/${MAX_NON_TRANSIENT}): ${(e as any)?.message ?? e}.` +
                    (this.tripGuard.exhausted(leg.id) ? ' No more cancel/replace while a resting sell is in place: manual review required.' : ` Next attempt in 2 min${prev ? ` sized to ${prev.qty}` : ''}.`));
            } else {
                const n = this.tripGuard.fail(leg.id, Date.now(), { broker: this.brokerOrKite(), error: e });
                if (this.tripGuard.shouldLogFailure(n)) Log.log(`${this.tag} ${isPermanentRejection(e) ? '' : 'ALERT: '}MAX PROFIT resting sell for ${leg.tsym} (${quantity} @${price}) failed (failure ${n}; retried with backoff, the price moves toward the live LTP):`, e);
            }
            if (prev && !add && !partialPlaced && leg.status === 'open' && leg.sellQty <= 0) await this.restoreCancelledSell(leg, prev);
        }
    }


    // The replacement of a cancelled resting sell was refused: re-place the cancelled one (same quantity and price, which the broker accepted before) so the
    // leg is not left without an exit. Not `locked`: it is the pre-trip sell. A failure here is an ALERT and the trip retry (backoff) continues.
    protected async restoreCancelledSell(leg: SimpleLeg, prev: { qty: number; price: number }): Promise<void> {
        const qty = Math.min(prev.qty, this.remaining(leg));
        if (qty <= 0) return;
        try {
            const res: any = await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: leg.tsym, instrumentId: leg.token, quantity: qty, price: prev.price, broker: this.brokerOrKite(),
            });
            this.bookPlacedSell(leg, qty, prev.price, res);
            Log.log(`${this.tag} MAX PROFIT: the locked sell was refused, the previous resting sell of ${leg.tsym} was put back (qty=${qty} @${prev.price}) so the leg stays protected`);
        } catch (e) {
            Log.log(`${this.tag} ALERT: MAX PROFIT: the locked sell of ${leg.tsym} was refused AND the previous resting sell (${qty} @${prev.price}) could not be put back - the leg has NO resting sell:`, e);
        }
    }


    // ---- grid (`grid: true`; default off = nothing here runs) ----
    // The grid never decides WHEN to buy: the strategy's own rules do. It only fixes the LIMIT PRICE of a hedge / follow-up buy those rules have already decided:
    // the grid of a right is its first buy of the day (the root or the first hedge of that right) plus multiples of `stop`; the buy rests at the grid price at or
    // below the price it would have been placed at (first 100, premium 113: limit 110; premium 125: limit 120), so each buy lands the exact distance from the first one.
    // The first buy of a right has no grid yet and keeps the normal order price. The order waits for the price to come back to the limit (the buy fill wait, then
    // the unconfirmed-buy path cancels it and the next tick decides again).

    // Overridden to false by a strategy with an add rule of its own (AveragingStrategy).
    protected gridSupported(): boolean {
        return true;
    }


    protected gridOn(): boolean {
        return this.gridSupported() && this.cfg()?.grid === true && this.stopGap() > 0;
    }


    // The limit price for a buy of `right` that would be placed at about `premium`; undefined = no grid (off, or `right` was never bought today): the normal order price.
    protected gridLimit(right: Right, premium: number): number | undefined {
        if (!this.gridOn() || !(premium > 0)) return undefined;
        const first = Object.values(this.state.legs).filter((l) => l.right === right && l.entry > 0).sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))[0];
        if (!first) return undefined;
        const stop = this.stopGap();
        const level = first.entry + stop * Math.floor((premium - first.entry) / stop + 1e-9);
        // On the 0.05 tick, rounded DOWN (the grid price is at or below the would-be price, and a buy never rests above it): an entry that is not on a tick (a fill average)
        // gave 24.33 and Kite rejected the hedge buy (16283, 2026-12-22 10:34).
        const onTick = roundDownToTick(level);
        return onTick > 0 ? onTick : undefined;
    }


    // The contracts of the buys still waiting for their fill.
    protected buysInFlight(): string[] {
        const root = this.rootInFlight && this.state.pendingRoot ? [this.state.pendingRoot.tsym] : [];
        return [...root, ...Object.values(this.state.legs).filter((l) => this.hedging.has(l.id) && l.pendingHedge).map((l) => l.pendingHedge!.tsym)];
    }


    protected async closeAllLegs(label: 'EOD' | 'MAX PROFIT' | 'MAX LOSS'): Promise<void> {
        const cap = this.maxProfit();
        // Not awaited: the exits below never wait for a buy. What had filled comes back through the waiting buy call and is closed by the next pass.
        const waiting = this.buysInFlight();
        if (waiting.length > 0) void cancelBuysInFlight(this.userId, this.brokerOrKite(), waiting, `${this.tag} ${label}:`);
        for (const leg of this.openLegs()) {
            if (leg.status !== 'open' || this.busy.has(leg.id) || this.exits.awaiting(leg)) continue; // an exit sell already out is not sold again
            const lock = label === 'MAX PROFIT' && cap > 0; // the locked sells have their own back-off (tripGuard)
            if (!lock && !this.brokerRetry.due(`close:${leg.id}`, true)) continue;
            this.busy.add(leg.id);
            try {
                if (lock) { await this.lockProfitOnLeg(leg, cap); continue; }
                let filled = 0;
                if (leg.sellQty > 0) {
                    const res = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: leg.tsym, broker: this.brokerOrKite() });
                    if (res.cancelFailed) {
                        const f = this.brokerRetry.fail(this.brokerOrKite(), `close:${leg.id}`, res.error ?? 'cancel failed');
                        if (f.log) Log.log(`${this.tag} ${label}: could not cancel the resting sell of ${leg.tsym} (failure ${f.n}), retrying with back-off`);
                        continue;
                    }
                    filled = res.filledQty;
                    leg.sellQty = 0;
                    leg.sellShortfall = 0;
                }
                const left = leg.qty - leg.soldQty - filled;
                if (left > 0) await chunkedLegSell(this.userId, leg.tsym, left, this.broker());
                leg.status = 'closed';
                this.unwatch(leg);
                this.save();
                this.brokerRetry.forget(`close:${leg.id}`);
                Log.log(`${this.tag} ${label}: closed ${leg.tsym}`);
            } catch (e) {
                const f = this.brokerRetry.fail(this.brokerOrKite(), `close:${leg.id}`, e);
                if (f.log) Log.log(`${this.tag} ${f.alert ? 'ALERT: ' : ''}${label} close of ${leg.tsym} failed (failure ${f.n}), retrying with back-off:`, e);
            } finally {
                this.busy.delete(leg.id);
            }
        }
    }


    // Clears the maxProfit trip and makes a reset a new start (closed legs ended, live legs' steps restart, counters zeroed): used by reset().
    protected rearmAfterTrip(why: string): void {
        // Re-arms maxProfit: counting starts again from zero (open legs are valued from their next tick).
        this.state.realizedPnl = 0;
        this.state.profitTripped = false;
        this.state.lossTripped = false;
        for (const leg of Object.values(this.state.legs)) if (leg.status === 'closed') leg.exiting = undefined; // a stopped chain is not revived from its exit
        for (const leg of this.openLegs()) { leg.pnlRef = undefined; leg.pnlRefPending = true; }
        // Opens the one-root gate: closed roots (e.g. closed by the MAX PROFIT lock) are marked `restarted` so the contract selection runs again for a
        // new root. Never while the chain is live: any open leg (a root or a hedge; a second root would make two live chains) or a closed leg whose
        // hedge buy is in flight / unconfirmed keeps the gate shut. The new root sizes from the free part of maxInvestment (invested() = open legs).
        const all = Object.values(this.state.legs);
        const inFlight = (l: SimpleLeg) => !!l.pendingHedge || this.hedging.has(l.id);
        const live = all.filter((l) => l.status === 'open' || inFlight(l));
        const reopened = live.length > 0 ? [] : all.filter((l) => l.role === 'root' && l.status === 'closed' && !l.restarted);
        for (const l of reopened) l.restarted = true; // the gate: the contract selection runs again for a new root
        // A reset is a NEW START (2026-12-15): every closed leg is settled. Its follow-up (queued hedge, lost follow-up, stale hedged flag) is over for good: `ended`
        // + hedged, never deleted (P&L, sell ownership, the next sync's fill matching still read it). A closed leg with a hedge buy in flight is left alone: that
        // buy is settled against the broker and its child adopted.
        for (const l of all) {
            if (l.status !== 'closed' || inFlight(l)) continue;
            this.endFollowUp(l);
            l.ended = true;
            l.exiting = undefined;
            l.stopExit = undefined;
        }
        // The live legs stay tracked with their resting sell and exit rules; only their hedge STEP count starts over (the next hedge of a live leg is step 1,
        // nothing is bought for it now and no placed quantity changes). `hedged` flags of live legs are untouched: no second hedge for an already hedged leg.
        for (const leg of this.openLegs()) this.restartLiveLegSteps(leg);
        this.wins = 0; this.losses = 0; this.timeouts = 0; this.totalPnL = 0; this.timeoutPnL = 0;
        if (reopened.length) Log.log(`${this.tag} ${why}: closed root(s) ${reopened.map((l) => l.tsym).join(', ')} re-opened for selection (root gate open, new root allowed)`);
        else if (live.length) Log.log(`${this.tag} ${why}: root gate left as is, ${live.length} live/pending leg(s): ${live.map((l) => l.tsym).join(', ')}`);
    }


    // Reset = new start for a live leg's hedge steps: the closed children it already has no longer count as used steps. Overridden where steps are counted from children.
    protected restartLiveLegSteps(leg: SimpleLeg): void {
        leg.stepBase = Object.values(this.state.legs).filter((c) => (c.parentId === leg.id || c.guardId === leg.id) && c.qty > 0).length;
    }


    // A reset starts the hedge SIZE over too (2026-12-15), as a completeStop restart does for the surviving legs: the next hedge of a live leg is initialQuantity
    // (ladderQty, persisted), its level counts from its price now, and a hedge already in flight is booked at level 1. Used by the strategies that size from steps /
    // levels (Stepped, DoubledOnce, DoubledAlways, Scaled): a live leg of 260 must not bring a 520 hedge into the fresh chain.
    protected restartLadderAfterReset(leg: SimpleLeg): void {
        const initial = Math.floor(Number(this.cfg()?.initialQuantity) / INDEX_LOT_SIZE.NIFTY) * INDEX_LOT_SIZE.NIFTY;
        if (initial > 0) leg.ladderQty = initial;
        leg.levelFrom = leg.lastLtp && leg.lastLtp > 0 ? Math.min(leg.entry, leg.lastLtp) : leg.entry;
        for (const l of Object.values(this.state.legs)) if (l.pendingHedge && l.status === 'closed') l.levelReset = true;
    }


    reset(): void {
        super.reset();
        this.rearmAfterTrip('reset');
        this.state.rootNoFunds = false;
        this.save();
        this.manualReview = false;
        this.brokerRetry.clear(); // a reset re-arms at once: no back-off from before it holds the next order
        if (!this.rootInFlight) this.entering = false; // a root buy still waiting for its fill keeps the slot
        this.busy.clear();
        if (this.enabled) void this.settlePendingHedges(true); // a reset after a human looked: resolve the recorded unconfirmed hedge buys against the broker now (disabled: no order action)
    }
}
