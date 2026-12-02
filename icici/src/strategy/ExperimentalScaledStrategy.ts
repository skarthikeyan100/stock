// ExperimentalScaledStrategy: a COPY of ScaledHedgedStrategy (ScaledHedgedStrategy itself is unchanged) with ONE difference (Rule 1). Its own `name`, log
// prefix, state file (.ExperimentalScaledStrategy.<userId>.json) and config type; everything else is exactly ScaledHedgedStrategy (rules A-G described
// further down: resting sell at entry + priceDiff, sell and re-buy, max-profit realized + unrealized latch, overall lock, never-short guard, enabled:false
// semantics, hedge waiting, one open leg per contract / per side, unconfirmed-buy settling, EOD close, reconcile places no order).
//
// THE SINGLE DIFFERENCE vs ScaledHedgedStrategy
//   RULE 1 (quantity of a RE-BUY: a same-direction re-buy after a target fill, hedge(leg, reason, same = true), and ANY later buy of a right whose newest
//      leg in the current cycle closed at a profit, soldAtProfit - user's rule 2026-11-30): `initialQuantity` when no leg of the OPPOSITE right is open.
//      When an opposite-right leg is open (one open leg per side, so it is unambiguous):
//      (opposite.entry - opposite.lastLtp) / priceDiff * initialQuantity - NO "initialQuantity +" term (user's rule 2026-11-26) - whole lots, never below
//      initialQuantity (a drop under priceDiff, or an opposite leg at / above its entry, buys initialQuantity), capped at the freeze quantity.
//      initialQuantity 130, priceDiff 10, PE bought at 200 now 180: 20/10 x 130 = 260. maxInvestment (capQuantity) still cuts it. So a waiting PE hedge
//      released by the CE target fill buys the CE from the PE's fall alone, and so does a PE that reaches its trigger after the CE was sold. The first buy
//      of a right in a cycle, and a buy of a right whose newest leg closed at a loss or outside the platform, keep the ScaledHedgedStrategy formula
//      (initialQuantity + drop / priceDiff * initialQuantity) on the leg being hedged.
//   NO ADD MODE: the class sells at entry + priceDiff through the resting sell and re-buys exactly like ScaledHedgedStrategy.
//   Step stop (`slDistance`, 2026-12-02, legExit.ts stepStopDistance): 50 for a leg holding initialQuantity, falling by priceDiff for each further
//      initialQuantity the leg holds (260 -> 40, 390 -> 30, ...), never below priceDiff. A leg whose price falls to entry - its stop is sold at market.
//   `sellDrift` (ScaledHedgedStrategy rule H) applies: a leg whose resting sell is that many points above its price is sold at market.
//
import { BrokerRetry, isPermanentRejection } from '../util/brokerRetry';
import { NonFiniteAlert, profitTotalOf, shouldTrip } from './finiteGuard';
import * as fs from 'fs';
import * as path from 'path';
import Log from '../util/Log';
import GateLogger from '../util/GateLogger';
import { Strategy } from './strategy';
import { NiftyQuote, OptionQuote, Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import AntContractMaster from '../ant/AntContractMaster';
import { brokerLegOps, chunkedLegSell } from './LegBrokerOps';
import { isUnconfirmedBuyError } from './LegManager';
import { resolveUnconfirmedBuy as resolveUnconfirmedBuyShared, UnconfirmedBuyResolution, holdTickBriefly, buyStillWaiting, cancelBuysInFlight } from './unconfirmedBuy';
import { bookPlatformSoldLegs } from './platformSells';
import { carryOver, reportCarried, CarriedBatch, CarriedInput } from './dayRollover';
import { lostFollowUp, lostExitFollowUp } from './chainFollowUp';
import { LegExits, ExitHost, ExitReason, pointsRule, sellDriftReason, stepStopReason, stepTargetDistance } from './legExit';
import { isInsufficientFunds } from './insufficientFunds';
import { fetchOpenTradesWithRetry, heldQuantity } from './openTrades';
import { registerTrade, unregisterTrade } from '../processes/strategies/tokenRouter';
import { localDayKey } from './dayKey';
import { roundToTick, NFO_TICK_SIZE } from '../util/tick';
import { clearPrice, tripSellPrice, keepTripSell, TripGuard, TRIP_FILL_WAIT_MS, isNonTransientRejection, MAX_NON_TRANSIENT, isCoveredByOthers, COVERED_RETRY_MS } from './maxProfitLock';
import { effectiveMaxProfit } from './effectiveMaxProfit';
import { resetTripEnabled, stepResetTrip, hasRestingOrders, RESET_TRIP_POLL_MS, RELEASE_MESSAGE, profitLockoutText } from './resetTrip';
import { RestingSell, legRestingSells, noteRestingPlaced, noteRestingFilled, restingFromPending } from './restingCover';
import { expiryDayOverrideOf } from '../util/expirySkip';
import { isPastEodClose } from '../util/eodClose';
import { entryStartTime, isBeforeEntryStart } from '../util/entryStart';
import { BrokerName, normalizeBrokerName } from '../util/brokerName';
import { NOT_PLACED_TAG, OrderCancelledNotification } from '../ipc/orderProtocol';
import { MOCK_BROKER, PCR_WINDOW_POINTS, INDEX_LOT_SIZE, NIFTY_FREEZE_QUANTITY } from '../constants';

// ExperimentalScaledStrategy: derived from SimpleContinuousStrategy (a separate class, SimpleContinuousStrategy is unchanged apart from rule E). Differences:
//   A. The root buys `initialQuantity` (e.g. 65), never the whole maxInvestment (onePositionPerSide no longer sizes the root).
//   B. A hedge buys initialQuantity + (leg entry - leg price now) / priceDiff * initialQuantity, floored to whole lots (never below
//      initialQuantity): a CE that fell by priceDiff gets a PE of 2 x initialQuantity (65 + 10/10 x 65 = 130). A hedge opened by a target
//      fill (the leg is at or above its entry) buys initialQuantity. In this class a same-direction re-buy is sized by RULE 1 above.
//   C. NO double-up. Instead, when a leg falls by priceDiff the OPPOSITE option is bought again (a hedge leg that falls buys the CE again).
//   D. Only ONE CE contract and ONE PE contract are used per cycle: the root's contract and the contract of the first hedge (ATM at that time).
//      Every later buy of a right uses that same contract: if its leg is open NOTHING is bought (no add; one leg per contract per cycle, the
//      resting sell stays at the original average + priceDiff, nothing is re-armed; user's rule 2026-11-17); if it is closed a new leg opens.
//   F. maxInvestment is honoured by EVERY buy (root, hedge, add): a buy is cut to the whole lots that still fit under the cap (cost basis of the open
//      legs + the new buy at the contract's latest price), or skipped (held back and retried) when not even one lot fits.
//   G. A same-direction re-buy (after a target fill) is skipped when that contract already has an open leg.
//   E. (also in SimpleContinuousStrategy) When the FIRST order (root) closes at a profit with no hedge ever bought, it does not buy the same
//      direction again: the contract selection (PCR direction, premium floor, ATM pick) runs again for a new root and a new CE/PE pair.
// NOTE (review 2026-11-24): the numbered list below is the ORIGINAL description. Where it contradicts rules A-G above or the code, A-G and
// the code win: the root is `initialQuantity` (item 1's onePositionPerSide sizing is gone), item 5's double-up add no longer happens (a hedge's
// profitable sell does not add to the parent), maxInvestment gates EVERY buy (item 6), and `onePositionPerSide` is ignored (item 7's first mode:
// one open leg per right is always enforced).
// ExperimentalScaledStrategy (config keys: initialQuantity, maxInvestment, priceDiff, plus enabled/brokers):
//   1. PCR gives the direction of the ROOT entry (PCR > 1 -> PE, else CE), `initialQuantity` at market. There is ONE root per day;
//      every later order is a hedge or a double-up. With `onePositionPerSide: true` `initialQuantity` is IGNORED: the root buys as many whole
//      lots as the free part of `maxInvestment` pays for at the picked premium (capped at the NIFTY freeze quantity).
//   2. Right after the fill a resting limit sell is placed at entry + priceDiff.
//   3. EVERY leg (root or hedge) is hedged exactly once, by buying the opposite option at the strike nearest the money for the same quantity, either when its price
//      falls to entry - priceDiff (adverse) or when its resting sell fills (target met, at the then-current price). The hedge buy is a
//      leg of its own with its own resting sell at its entry + priceDiff, and it is hedged once in turn, so the chain is unlimited.
//      A leg whose sell fills at a profit is followed by the SAME right (follow the direction), root and hedge legs alike; a hedge
//      triggered by an adverse move (nothing sold) or by a sell at a loss buys the opposite right. This is fixed, not configurable.
//   4. There is no stop loss: a leg ends only through its resting sell (or the EOD close).
//   5. When a hedge leg's sell fills at a profit and the leg that caused it (its parent) is still open, the parent is doubled ONCE
//      per leg (the same contract is bought again for the parent's quantity, its resting sell is re-placed for the new total at the
//      new average + priceDiff). maxInvestment does not gate it (2026-11-11).
//   5b. `maxProfit` (REQUIRED, rupees, per broker, no default in code): when the day's realized + unrealized P&L of this broker's legs, CE and PE
//      together, reaches it, every open leg is closed and the strategy stays idle for the rest of the day, or with settings.resetTripEnabled until 10 minutes after it is flat (resetTrip.ts) (persisted in the state file). The
//      total is measured from the start of counting (first load of a state file without the fields, or reset()), not from the morning: a leg
//      that was already open then is valued from its first tick after it (`pnlRef`), so it does not carry its earlier P&L into the total.
//   6. maxInvestment (per broker) gates the root only. Hedge buys and the double-up ignore it (a hedge refused by the cap would leave a
//      leg unprotected).
//   7. Stacking limits, two modes:
//      - `onePositionPerSide: true` (config flag, off by default): at most ONE open leg per side. A CE and a PE may coexist, but while a CE is
//        open no other CE order (hedge) is placed, likewise PE. The hedge waits un-placed (leg stays un-hedged, retried every 5 s) until the
//        side is free. The double-up (5) adds to the SAME open contract, so it does not make a second leg. maxLegsPerSide is ignored.
//      - otherwise, maxLegsPerSide (optional) stops the chain stacking one side in a trend: a new leg on a side that already has that many
//        open legs waits (the leg stays un-hedged and is retried on later ticks) until Nifty has moved back toward the root, i.e. at least
//        stackRecoveryPoints (default 20) away from the most adverse Nifty level at which an open leg on that side was bought (a CE side
//        stacks as Nifty falls, so it needs Nifty to be that far ABOVE its lowest entry level; a PE side the mirror image).
//   8. A hedge buy whose outcome is unconfirmed (timeout) is resolved against the broker instead of freezing the strategy: the resting
//      buy is cancelled and the live position read. Nothing bought -> the hedge flag is cleared and the hedge is retried; bought ->
//      the position is adopted as the hedge leg; unreadable -> manual review, as before.
//   9. The one-time double-up flag is set only when the double-up actually happens. A double-up skipped (cap, cancel failure, buy
//      refused) stays due and is retried from the parent's ticks (every DOUBLE_RETRY_MS) until it happens or the parent closes.
// State (hedged / doubled / quantities) is kept per day in a JSON file and checked against the broker's open trades at reconcile.
// NOTE (2026-11-26): a buy refused for INSUFFICIENT FUNDS / MARGIN (insufficientFunds.ts) is reported with one ALERT and never retried: a hedge leaves its leg
// marked `noFunds`, a root sets `rootNoFunds` (no root for the rest of the day; reset() re-arms). Every other refusal is retried as before.

const PCR_RECHECK_MS = 5 * 60 * 1000;
const ROOT_MIN_PREMIUM = 100; // ContinuousStrategy's default; there is deliberately no config key for it
const SELL_RETRY_MS = 10_000;
const DOUBLE_RETRY_MS = 30_000;
const WAITING_HEDGE_RETRY_MS = 5_000;
const PENDING_HEDGE_RETRY_MS = 30_000; // poll of a recorded unconfirmed hedge / add buy (the cancel notification settles it at once)
const EOD_RETRY_MS = 5_000;
const DEFAULT_STACK_RECOVERY_POINTS = 20;

type Right = 'CE' | 'PE';

export interface SimpleLeg {
    id: string;
    broker?: string;     // the broker the leg was bought at (absent on older legs: the block's configured broker); read by the day-rollover check
    tsym: string;
    token: string;
    exchange: 'NFO' | 'BFO';
    strike: number;
    right: Right;
    role: 'root' | 'hedge';
    parentId?: string;
    entry: number;       // weighted average entry price
    qty: number;         // total bought (open or sold)
    soldQty: number;     // sold so far (fill events)
    soldValue: number;
    hedged: boolean;     // a hedge has been bought for this leg (or this leg is one)
    doubled: boolean;    // the one-time double-up has been done (original legs only)
    status: 'open' | 'closed';
    sellQty: number;     // quantity currently resting as a limit sell
    sellShortfall?: number; // quantity of the leg with NO resting sell although others rest (a placement the broker clamped, or a restart that found fewer resting sells than the leg holds): placed from the leg's ticks
    sellPrice: number;
    resting?: RestingSell[]; // what rests, per placement price: the max-profit total values that quantity at no more than it (restingCover.ts)
    lockPrice?: number; // since a max-profit trip: the price of its locked sell, never moved lower (maxProfitLock.ts). Persisted; cleared by the next trip
    niftyAt?: number;    // Nifty LTP when this leg was bought (the stacking guard's reference; absent on adopted / older legs)
    hedgeSame?: boolean; // the held-back hedge follows the leg's direction (it closed at a profit) instead of going opposite
    hedgeWaiting?: boolean; // the hedge for this leg is held back by the stacking guard (retried from Nifty ticks once the leg is closed)
    doubleDue?: boolean; // a profitable hedge sell asked for this (parent) leg to be doubled and it has not happened yet
    pnlRef?: number;        // price the maxProfit total values this leg from (blended on a double-up); absent = its entry
    pnlRefPending?: boolean; // the maxProfit counting started while the leg was open: pnlRef is set from its next tick
    cancelSell?: boolean;   // reconcile found this leg gone from the order side while a resting sell was recorded for it: that sell is cancelled from the tick path (a reconcile never trades)
    noFunds?: boolean;      // this leg's hedge buy was refused for insufficient funds: reported, never retried (`hedged` stays true)
    restarted?: boolean;    // the FIRST order (root) closed at a profit with no hedge bought: no same-direction re-buy, the contract selection runs again for a new root
    added?: boolean;        // a later buy of the same contract was added to this leg (blended entry); the leg is no longer a never-hedged first order
    lastLtp?: number;       // last option tick (in memory use only; refreshed by ticks)
    yielded?: boolean;      // closed with nothing bought after it because the contract its follow-up would buy already had an open leg
    exiting?: boolean;      // an exit sell by a price rule went out and the follow-up has not run yet (legExit.ts; read by reconcile after a restart)
    // The hedge buy (or the add buy `addToLegId`) of this leg was UNCONFIRMED (timeout / cancel failed / broker unreadable) and may be live. `hedged` stays
    // true meanwhile (no second buy), every buy of the strategy waits, and the record is settled against the broker (cancelled with 0 filled -> `hedged`
    // cleared, retried; filled or part filled -> the fill is adopted, never bought again). Persisted, so it survives a restart.
    // `inFlight`: recorded BEFORE the buy call (which waits up to BUY_FILL_WAIT), so a restart in the middle of the wait cannot buy it twice.
    pendingHedge?: { tsym: string; token: string; exchange: 'NFO' | 'BFO'; strike: number; right: Right; premium: number; qty: number; addToLegId?: string; heldBefore?: number; at: number; noFunds?: string; same?: boolean; inFlight?: boolean };
}

interface PairContract { tradingSymbol: string; token: string; exchange: 'NFO' | 'BFO'; strike: number; premium: number }
interface State { day: string; legs: Record<string, SimpleLeg>; pair?: { CE?: PairContract; PE?: PairContract }; seq: number; pnlStarted?: boolean; realizedPnl: number; profitTripped: boolean;
    rootNoFunds?: boolean; // the root buy was refused for insufficient funds: not retried today (reset() re-arms)
    profitFlatSince?: number; // since when the tripped strategy has been flat (settings.resetTripEnabled, see resetTrip.ts)
    pendingRoot?: PendingRootBuy; // the root buy in flight (it waits up to BUY_FILL_WAIT): persisted, so a restart mid-wait cannot buy a second root
    // Broker order ids of the sells this strategy's fill handler (or a reconcile that attributed a platform sell) already booked. sellIdsTracked is set only on a state
    // created by code that records them: a state without it is legacy and its reconcile falls back to quantities (see platformSells.ts).
    sellIdsTracked?: boolean; seenSells?: string[];
    sellQtys?: Record<string, number>; // quantity booked from each order's fill event (see platformSells.ts SeenSells.partQty)
    carried?: CarriedBatch[] }         // what earlier days left unresolved (see dayRollover.ts)

type PendingRootBuy = { tsym: string; token: string; exchange: 'NFO' | 'BFO'; strike: number; right: Right; premium: number; qty: number; at: number };

const opposite = (r: Right): Right => (r === 'CE' ? 'PE' : 'CE');

export default class ExperimentalScaledStrategy extends Strategy {
    name = 'ExperimentalScaledStrategy';
    legTokenFeed = 'ant' as const; // legs carry ANT tokens whatever broker places the orders
    readonly reconcilesOnEnable = true; // sells filled while disabled are booked when it is enabled again

    private state: State = { day: '', legs: {}, seq: 0, pnlStarted: true, realizedPnl: 0, profitTripped: false };
    private loaded = false;
    private lastNiftyLtp = 0;
    private capHeld = new Set<string>(); // legs whose hedge is waiting for maxInvestment room (no log spam on each retry)
    private pairPx = new Map<string, number>(); // latest tick price of each contract of the pair (open or not), for the maxInvestment check
    private lastPcr: { value: number; at: number } | null = null;
    private entering = false;
    private manualReview = false; // an unconfirmed buy may be live: no new buys until a human looks and reset() clears it
    private blocked = false;      // reconcile could not read the open trades: no new entries
    private pendingSides = new Set<Right>();    // sides with a hedge buy in flight (not yet an open leg), so two hedges cannot both pass the one-per-side check
    private tripGuard = new TripGuard(); // retry backoff / fill-event wait of the maxProfit trip sells (in memory throttle only)
    private settling = new Set<string>();        // leg ids whose pending hedge / add buy is being settled against the broker
    private lastPendingSettle = new Map<string, number>();
    private placing = new Map<string, RestingSell>(); // leg id -> the resting sell whose placement is in flight (it may already rest, or have filled)
    private busy = new Set<string>();           // leg ids with a hedge / double-up / sell placement in flight
    private hedging = new Set<string>();         // leg ids whose hedge buy is in flight (not `busy`: its sells, stop loss and close must not wait for the buy)
    private rootInFlight = false;                // the root buy is in flight (state.pendingRoot)
    private settlingRoot = false;
    private lastRootSettle = 0;
    private lastSellAttempt = new Map<string, number>();
    private brokerRetry = new BrokerRetry(); // back-off and broker pause of refused sells / buys (util/brokerRetry.ts)
    private exits = new LegExits(); // market exits by a price rule (in-memory throttle only: the fill event closes the leg)
    private lastEodAttempt = 0;
    private checkingFlat = false;
    private lastFlatCheck = 0;
    private lastStrandedCancel = 0;
    private lastWaitingHedgeRetry = 0;
    private lastDoubleAttempt = new Map<string, number>();
    private gateLog = new GateLogger(`${this.tag} gate:`, PCR_RECHECK_MS);

    constructor(userId?: string) {
        super(userId);
    }

    receive(_oldStats: unknown, _newStats: unknown) {}

    // Every log line names the type AND the instance: the per-broker instances of one block share the type (2026-11-26: the status script could not tell
    // their lines apart). The type stays first, so the existing log filters (`<Type>]`) still match.
    private get tag(): string { return `[ExperimentalScaledStrategy] [${this.userId}]`; }
    // For the shared helpers, which add the outer brackets themselves.
    private get helperTag(): string { return `ExperimentalScaledStrategy] [${this.userId}`; }

    private cfg(): any {
        return this.instanceConfig();
    }

    private broker(): BrokerName | undefined {
        return (normalizeBrokerName(this.cfg()?.broker) || undefined) as BrokerName | undefined;
    }

    private brokerOrKite(): BrokerName {
        return this.broker() ?? ('kite' as BrokerName);
    }

    private priceDiff(): number {
        return Number(this.cfg()?.priceDiff);
    }

    // The distance of a leg's resting sell above its entry: priceDiff, plus 5 for each further initialQuantity the leg holds (legExit.ts stepTargetDistance).
    private targetDistance(leg: SimpleLeg): number {
        return stepTargetDistance(leg.qty, Number(this.cfg()?.initialQuantity), this.priceDiff());
    }

    // maxProfit (rupees) is required in the block or as settings.maxProfit: no default here. Missing / not a positive number blocks every new entry (see the gate in
    // processNiftyQuote) and configValidation rejects such a config.
    private maxProfit(): number {
        const own = this.cfg()?.maxProfit;
        // The block's own maxProfit (rupees) wins; without one, settings.maxProfit applies.
        return effectiveMaxProfit(own === undefined || own === null ? undefined : Number(own));
    }

    private nonFiniteAlert = new NonFiniteAlert();

    // The maxProfit total of this broker's legs, CE and PE together: realized fills since counting started plus each open leg valued from its
    // pnlRef (entry when absent); the quantity covered by a resting sell is valued at no more than its price (restingCover.ts). A leg with no tick yet, still waiting for its reference tick, or with a non-numeric lastLtp / entry / pnlRef / quantity counts as 0
    // (the last kind is alerted, once per 10 min); a non-finite total never trips (finiteGuard.ts).
    private profitTotal(): number {
        return profitTotalOf(this.userId, this.state.realizedPnl, this.openLegs().map((leg) => ({
            id: leg.id, remaining: this.remaining(leg), lastLtp: leg.lastLtp, ref: leg.pnlRef ?? leg.entry, pending: leg.pnlRefPending, resting: this.restingOf(leg),
        })), this.nonFiniteAlert);
    }

    // The leg's resting sells plus one whose placement is in flight.
    private restingOf(leg: SimpleLeg): RestingSell[] {
        const inFlight = this.placing.get(leg.id);
        return inFlight ? [...legRestingSells(leg), inFlight] : legRestingSells(leg);
    }

    // Rebuilds the leg's resting record from the order side's pending sells; unreadable leaves it as it is.
    private async readResting(leg: SimpleLeg): Promise<void> {
        try {
            leg.resting = restingFromPending(leg, await OrderClient.getInstance().getPendingSells(this.userId, this.brokerOrKite(), leg.tsym));
        } catch (e) {
            Log.log(`${this.tag} could not read the resting sells of ${leg.tsym}:`, e);
        }
    }

    // The legs the locked price of `leg` is computed over: another leg whose first sell is being placed counts at that price, as in the trip total.
    private lockView(leg: SimpleLeg): SimpleLeg[] {
        return this.openLegs().map((l) => {
            const p = this.placing.get(l.id);
            return l !== leg && p && !(l.sellQty > 0) ? { ...l, sellQty: p.qty, sellPrice: p.price } : l;
        });
    }

    private async checkMaxProfit(): Promise<void> {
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

    // ---- persistence ----

    private stateFile(): string {
        return path.join(__dirname, `../../.ExperimentalScaledStrategy.${this.userId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    }

    private ensureLoaded(): void {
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
            const carried = carryOver(earlier, this.carriedFrom(earlier));
            if (carried.length > 0) this.state.carried = carried;
        }
        this.rolloverCheck = this.checkCarried();
        for (const leg of this.openLegs()) this.watch(leg);
        for (const c of [this.state.pair?.CE, this.state.pair?.PE]) if (c) registerTrade(c.token, this, undefined, c.exchange);
    }

    private rolloverCheck: Promise<void> = Promise.resolve();

    // What the earlier day's state leaves unfinished: its open legs and its unconfirmed buys (pendingHedge, on an open or a closed leg). dayRollover.ts
    // reports each once and keeps its record in the new day's state. Nothing is settled at the broker here (that would cancel orders).
    private carriedFrom(old: State): CarriedInput[] {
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
                remaining: l.qty - l.soldQty, accounted: l.status === 'closed' ? l.qty : l.soldQty, record: l,
                alert: `${l.tsym} from ${old.day} was still open when the day rolled over - check the broker position by hand`,
            };
            const p = l.pendingHedge;
            if (!p) return [leg];
            return [leg, {
                kind: 'pendingBuy' as const, broker, tsym: p.tsym, open: true, remaining: p.qty, accounted: 0, record: { ...p, legId: l.id },
                alert: `an unconfirmed ${p.addToLegId ? 'add' : 'hedge'} buy of ${p.qty} ${p.tsym} (recorded on leg ${l.id} ${l.tsym}) was never settled before the day rolled over from ${old.day} - whether it filled is not known: check the broker's order book, trade book and position by hand`,
            }];
        }));
    }

    private checkCarried(): Promise<void> {
        if (!this.state.carried?.length) return Promise.resolve();
        return reportCarried({ tag: this.helperTag, userId: this.userId, batches: this.state.carried, persist: () => this.save() });
    }

    private save(): void {
        try {
            fs.writeFileSync(this.stateFile(), JSON.stringify(this.state));
        } catch (e: any) {
            Log.log(`${this.tag} ALERT: could not persist state: ${e?.message ?? e}`);
        }
    }

    // ---- helpers ----

    private openLegs(): SimpleLeg[] {
        return Object.values(this.state.legs).filter((l) => l.status === 'open');
    }

    private legByToken(token: string, tsym?: string): SimpleLeg | undefined {
        const open = this.openLegs();
        return open.find((l) => l.token === String(token)) ?? (tsym ? open.find((l) => l.tsym === tsym) : undefined);
    }

    private remaining(leg: SimpleLeg): number {
        return leg.qty - leg.soldQty;
    }

    private invested(): number {
        return this.openLegs().reduce((sum, l) => sum + l.entry * this.remaining(l), 0);
    }

    private watch(leg: SimpleLeg): void {
        registerTrade(leg.token, this, undefined, leg.exchange);
    }

    private isPairToken(token: string): boolean {
        return token === this.state.pair?.CE?.token || token === this.state.pair?.PE?.token;
    }

    // The two contracts of the cycle stay subscribed while they have no open leg, so the maxInvestment check prices a re-buy from a live tick.
    private unwatch(leg: SimpleLeg): void {
        if (this.isPairToken(leg.token)) return;
        unregisterTrade(leg.token, this, undefined, leg.exchange);
    }

    private setPair(pair: { CE?: PairContract; PE?: PairContract }): void {
        const old = this.state.pair;
        this.state.pair = pair;
        for (const c of [pair.CE, pair.PE]) if (c) registerTrade(c.token, this, undefined, c.exchange);
        for (const c of [old?.CE, old?.PE]) {
            if (c && !this.isPairToken(c.token) && !this.openLegs().some((l) => l.token === c.token)) unregisterTrade(c.token, this, undefined, c.exchange);
        }
    }

    private newLegId(): string {
        this.state.seq += 1;
        return `L${this.state.seq}`;
    }

    private isEod(): boolean {
        if (MOCK_BROKER) return false;
        return isPastEodClose();
    }

    // End of day or the maxProfit trip: no new order of any kind, every open leg is closed (retried from Nifty ticks).
    private isStopped(): boolean {
        return this.isEod() || this.state.profitTripped === true;
    }

    // The order process refuses a buy with a tagged error: "definitely not placed" is safe to retry, anything else may be live.
    // Returns true for "definitely not placed". `latch` (default true) sets manual review for the may-be-live case; the hedge passes false
    // because it first tries to resolve the outcome against the broker (resolveUnconfirmedBuy) and latches only if that fails.
    private noteBuyError(e: any, what: string, latch = true): boolean {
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
        const t = String(quote.token);
        return this.openLegs().some((l) => l.token === t) || t === this.state.pair?.CE?.token || t === this.state.pair?.PE?.token;
    };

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
        // A leg the broker no longer holds that the platform's OWN order sold (a lock-profits sell that filled while this strategy was disabled and so
        // was not told) is booked as a normal close here; only what no platform sell explains is closed outside the platform below.
        await bookPlatformSoldLegs({
            tag: this.helperTag, userId: this.userId, broker: this.brokerOrKite(),
            legs: Object.values(this.state.legs),
            gone: this.openLegs().filter((leg) => { const t = byKey.get(leg.token) ?? openTrades.find((x) => x.tsym === leg.tsym); return !t || !(Number(t.quantity) > 0); }),
            seenIds: this.state.sellIdsTracked ? new Set(this.state.seenSells ?? []) : null, partQty: this.state.sellQtys,
            markSeen: (ids) => this.noteSeenSells(ids),
            book: (leg, qty, price) => this.bookPlatformSell(leg, qty, price),
        });
        this.save();
        // Persisted open legs: the broker's quantity is the truth; a leg the broker no longer holds was sold meanwhile.
        for (const leg of this.openLegs()) {
            const t = byKey.get(leg.token) ?? openTrades.find((x) => x.tsym === leg.tsym);
            if (!t || !(Number(t.quantity) > 0)) {
                // The order side holds nothing for this leg any more (e.g. the books were corrected: the lots were never this user's). Its recorded resting sell
                // may still rest at the broker and would sell ANOTHER user's lots of the same contract on a shared account: flagged here, cancelled from the tick path.
                if (leg.sellQty > 0) leg.cancelSell = true;
                this.closeOutside(leg, 'reconcile');
                continue;
            }
            if (Number(t.quantity) < this.remaining(leg)) {
                // Partly sold outside the platform (a sell in the broker's app, booked by the sync): the leg continues with what is held.
                Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} holds ${Number(t.quantity)} of the ${this.remaining(leg)} recorded - ${this.remaining(leg) - Number(t.quantity)} was sold outside the platform, continuing with the held quantity (its P&L is not in this strategy's realizedPnl)`);
            }
            const pendingAdd = Object.values(this.state.legs).some((l) => l.pendingHedge?.addToLegId === leg.id);
            if (pendingAdd && Number(t.quantity) > this.remaining(leg)) {
                Log.log(`${this.tag} reconcile: ${leg.tsym} holds ${Number(t.quantity)} > ${this.remaining(leg)} recorded and an add buy is pending - the quantity is booked when that buy is settled`);
                this.watch(leg);
                continue;
            }
            leg.qty = Number(t.quantity);
            leg.soldQty = 0;
            leg.soldValue = 0;
            this.watch(leg);
        }
        // Broker positions this strategy has no record of (state file lost): adopt them. hedged is inferred from the book -
        // a CE and a PE both open means the pair is already hedged; doubled is set so an adopted leg is never doubled.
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
                strike: contract?.strike ?? 0, right, role: 'root', entry: Number(t.originalEntryPrice ?? t.price), qty: Number(t.quantity),
                soldQty: 0, soldValue: 0, hedged: false, doubled: true, status: 'open', sellQty: 0, sellPrice: 0,
            };
            this.state.legs[leg.id] = leg;
            adopted.push(leg);
            this.watch(leg);
            Log.log(`${this.tag} reconcile: adopted unknown broker position ${leg.tsym} qty=${leg.qty} entry=${leg.entry}`);
        }
        if (rights.size > 1) for (const l of adopted) l.hedged = true;
        // An open leg marked hedged with no child leg, no pending record and no open leg on the hedge side is either a legitimate no-child case (first
        // order closed at a profit, same-contract no-re-buy, an adopted pair) or the 2026-11-17 defect (a cancelled, never-filled hedge left hedged: true).
        // They cannot be told apart from state alone, so nothing is cleared (a wrong clear could buy a second hedge): it is only reported.
        for (const leg of this.openLegs()) {
            if (leg.hedged && !leg.noFunds && !leg.pendingHedge && !leg.restarted && !Object.values(this.state.legs).some((l) => l.parentId === leg.id) && !this.openLegs().some((l) => l.right === opposite(leg.right))) {
                Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} is open and marked hedged but has no hedge leg and no ${opposite(leg.right)} leg is open - check whether its hedge was ever filled (state file: set hedged false to have it hedged on the next adverse move)`);
            }
        }
        // Which legs already have a resting sell (so ticks do not place a second one).
        for (const leg of this.openLegs()) {
            try {
                const pending = await OrderClient.getInstance().getPendingSells(this.userId, this.brokerOrKite(), leg.tsym);
                leg.resting = restingFromPending(leg, pending); // before the price below is assumed: an assumed price never caps the max-profit total
                leg.sellQty = pending.reduce((s, p) => s + Number(p.quantity || 0), 0);
                if (leg.resting.length && !leg.resting.some((r) => r.price === leg.sellPrice)) leg.sellPrice = leg.resting[0].price; // the order side's price wins over a stale record
                if (leg.sellQty > 0 && !leg.sellPrice) leg.sellPrice = roundToTick(leg.entry + this.targetDistance(leg));
                // Some of the leg rests but not all of it (2026-11-11: a clamped placement after a double-up left 325 of 650 resting): the rest is placed from ticks.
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

    // A closed leg whose follow-up was lost (see chainFollowUp.ts): marked for the persisted hedgeWaiting retry (state only: a reconcile places no order, the
    // Nifty-tick retry does the buying with every guard of hedge()). A first order that made its target is marked restarted exactly as afterLegClosed does.
    // Not while disabled or stopped (max-profit trip / EOD): the leg is then picked up by the first reconcile that finds the strategy enabled and running.
    private scheduleLostFollowUp(): void {
        if (!this.enabled || this.isStopped()) return;
        const legs = Object.values(this.state.legs);
        // A leg an exit rule was selling when the process restarted: its follow-up runs if it was never hedged, or if nothing else is live (the chain
        // would die behind the one-root gate).
        const exit = lostExitFollowUp(legs);
        const dead = !!exit && (!exit.leg.hedged || (!(exit.leg as SimpleLeg).noFunds && this.chainDead(exit.leg as SimpleLeg)));
        for (const l of legs) if (l.status === 'closed') l.exiting = undefined;
        const lost = lostFollowUp(legs) ?? (dead ? exit : null);
        if (!lost) return;
        const leg = lost.leg as SimpleLeg;
        if (lost.firstOrderProfit) {
            leg.hedged = true;
            leg.restarted = true;
            Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} (${leg.id}) closed at a profit with no hedge and its follow-up was never run - no same-direction re-buy, the contract selection runs again for a new root`);
        } else {
            leg.hedged = false;
            leg.hedgeWaiting = true;
            leg.hedgeSame = lost.same;
            Log.log(`${this.tag} ALERT: reconcile: ${leg.tsym} (${leg.id}) closed by the platform's own sell (${leg.soldQty} @ ${(leg.soldValue / leg.soldQty).toFixed(2)}, entry ${leg.entry.toFixed(2)}) with its follow-up never run - the hedge is queued (hedgeWaiting): the ${lost.same ? 'same' : 'opposite'} right is bought from the next Nifty ticks (a reconcile places no order)`);
        }
        this.save();
    }

    // ---- entry ----

    private pcrRetryAt = 0;

    private async direction(quote: NiftyQuote): Promise<Right | null> {
        const now = this.toMillis(quote.ltt) ?? Date.now();
        if (!this.lastPcr || now - this.lastPcr.at >= PCR_RECHECK_MS) {
            if (now < this.pcrRetryAt) return null; // a failed fetch is retried at most every 30 s, not on every tick (two REST calls each)
            try {
                const value = await OrderClient.getInstance().getPCR(this.userId, 'NIFTY', quote.ltp, PCR_WINDOW_POINTS);
                if (value == null || !Number.isFinite(value)) { this.pcrRetryAt = now + 30_000; return null; } // a NaN PCR must not silently pick CE
                this.lastPcr = { value, at: now };
            } catch (e) {
                this.pcrRetryAt = now + 30_000;
                Log.log(`${this.tag} PCR check failed, blocking entry (fail-closed):`, e);
                this.lastPcr = null;
                return null;
            }
        }
        return this.lastPcr.value > 1 ? 'PE' : 'CE';
    }

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        this.ensureLoaded();
        this.lastNiftyLtp = quote.ltp;
        if (!this.enabled) { this.gateLog.log('disabled'); return; }
        await this.cancelStrandedSells();
        await this.settlePendingHedges(false); // an unconfirmed hedge buy is settled even at EOD / after the max-profit trip (a fill is then closed with the rest)
        await this.settlePendingRoot(); // a root buy a restart left in flight, or one whose outcome was unknown
        if (this.isStopped()) {
            if (await this.releaseTripWhenFlat()) return; // released: the next tick runs the normal entry path
            if (Date.now() - this.lastEodAttempt > EOD_RETRY_MS) {
                this.lastEodAttempt = Date.now();
                await this.closeAllLegs(this.isEod() ? 'EOD' : 'MAX PROFIT');
            }
            return;
        }
        if (!this.isTimeInRange()) { this.gateLog.log('outside time window'); return; }
        if (isBeforeEntryStart('10:00')) { this.gateLog.log(`before settings.entryStartTime ${entryStartTime() ?? '10:00'}`); return; }
        if (this.buysBlocked()) { this.gateLog.log('manual review / unconfirmed hedge buy pending'); return; }
        if (this.blocked || !this.stateLoaded) { this.gateLog.log('state not loaded / open trades unreadable'); return; }
        await this.retryWaitingHedges();
        if (this.entering) return;
        if (this.state.pendingRoot) { this.gateLog.log('an earlier root buy is not settled yet'); return; }
        const cfg = this.cfg();
        const qty = Number(cfg.initialQuantity);
        const maxInvestment = Number(cfg.maxInvestment);
        if (!(qty > 0) || !(maxInvestment > 0) || !(this.priceDiff() > 0) || !(this.maxProfit() > 0)) { this.gateLog.log('initialQuantity / maxInvestment / priceDiff / maxProfit not set'); return; }
        // One root per day: after it, every order is a hedge (or a double-up). Adopted legs count (reconcile gives them role 'root').
        // A root whose profit ended the first-order cycle (`restarted`) does not count: the selection starts over.
        if (this.state.rootNoFunds) { this.gateLog.log('root buy refused for insufficient funds - not retried today (reset re-arms)'); return; }
        if (Object.values(this.state.legs).some((l) => l.role === 'root' && !l.restarted)) { this.gateLog.log('root already opened today'); return; }

        this.entering = true; // synchronous, before any await
        // The root buy may wait minutes for its fill: this tick handler returns meanwhile (`entering` holds the slot).
        await holdTickBriefly(this.enterRoot(quote, qty, maxInvestment), this.tag);
    }

    private async enterRoot(quote: NiftyQuote, qty: number, maxInvestment: number): Promise<void> {
        try {
            const right = await this.direction(quote);
            if (right == null) return;
            await this.openRoot(right, quote.ltp, qty, maxInvestment);
        } catch (e) {
            Log.log(`${this.tag} root entry failed:`, e);
        } finally {
            this.entering = false;
        }
    }

    // Cancels the resting sell of a leg that reconcile closed as "not held": with no open leg of this strategy on the contract, nothing of this user's can
    // be sold by it, so it could only sell other users' lots on the same broker account (live 2026-11-18: 65 @188.25 beside SimpleContinuous's 585 long).
    // The flag is cleared only once the cancel went through; a failure is retried at most once a minute. Never runs while the strategy is disabled.
    private async cancelStrandedSells(): Promise<void> {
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

    private excludeStrikes(right: Right): number[] {
        return this.openLegs().filter((l) => l.right === right && l.strike > 0).map((l) => l.strike);
    }

    private async openRoot(right: Right, ltp: number, qty: number, maxInvestment: number): Promise<void> {
        if (!this.brokerRetry.due('root')) return; // a refused root buy waits out its back-off or its broker's pause
        const ops = brokerLegOps(() => this.cfg()?.broker);
        const contract = await ops.pickContract(this.userId, ltp, right, ROOT_MIN_PREMIUM, [], expiryDayOverrideOf(this.cfg()));
        // Scaled (A): the root is initialQuantity, whatever onePositionPerSide says. Whole lots, never above one exchange order.
        const lot = INDEX_LOT_SIZE.NIFTY;
        qty = Math.min(Math.floor(qty / lot) * lot, Math.floor(NIFTY_FREEZE_QUANTITY / lot) * lot);
        if (!(qty > 0)) {
            this.gateLog.log(`root ${contract.tradingSymbol}: initialQuantity is below one lot (${lot})`);
            return;
        }
        if (this.invested() + contract.premium * qty > maxInvestment) {
            this.gateLog.log(`root ${contract.tradingSymbol} @${contract.premium} x${qty} would exceed maxInvestment`);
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
                trade = await ops.buy(this.userId, contract.tradingSymbol, contract.token, qty, contract.exchange, contract.premium, maxInvestment - this.invested());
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
        this.setPair({ [right]: { tradingSymbol: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, premium: contract.premium } });
        this.save();
        Log.log(`${this.tag} root ${right} ${leg.tsym} qty=${leg.qty} @${leg.entry}`);
        await this.placeSell(leg);
    }

    // A root buy recorded as in flight that no call is waiting on (a restart in the middle of its wait, or an outcome that was unknown): left alone while it still rests inside the
    // wait, then settled from the broker like an unconfirmed hedge buy (nothing bought: a new root may be tried; bought: adopted as the root).
    private async settlePendingRoot(): Promise<void> {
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
            this.setPair({ [p.right]: { tradingSymbol: p.tsym, token: p.token, exchange: p.exchange, strike: p.strike, premium: p.premium } });
            this.save();
            Log.log(`${this.tag} pending root buy of ${p.tsym} had filled: adopted qty=${leg.qty} @${leg.entry}`);
            if (!this.isStopped()) await this.placeSell(leg); // when stopped the close-all path sells it
        } catch (e) {
            Log.log(`${this.tag} settling the pending root buy of ${p.tsym} failed, retrying:`, e);
        } finally {
            this.settlingRoot = false;
        }
    }

    private addLeg(trade: Trade, contract: { tradingSymbol: string; token: string; exchange: 'NFO' | 'BFO'; strike: number; premium: number }, right: Right, role: 'root' | 'hedge', hedged: boolean, parentId?: string): SimpleLeg {
        const filled = Number(trade.quantity) > 0 ? Number(trade.quantity) : 0;
        const price = Number(trade.price) > 0 ? Number(trade.price) : contract.premium;
        const leg: SimpleLeg = {
            id: this.newLegId(), broker: this.brokerOrKite(), tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, role,
            parentId, entry: price, qty: filled, soldQty: 0, soldValue: 0, hedged, doubled: false, status: 'open', sellQty: 0, sellPrice: 0,
            ...(this.lastNiftyLtp > 0 ? { niftyAt: this.lastNiftyLtp } : {}),
        };
        this.state.legs[leg.id] = leg;
        this.watch(leg);
        this.save();
        return leg;
    }

    private noteSeenSells(ids: string[]): void {
        if (ids.length === 0) return;
        const seen = this.state.seenSells ?? (this.state.seenSells = []);
        for (const id of ids) {
            if (!seen.includes(id)) seen.push(id);
            delete this.state.sellQtys?.[id]; // accounted in full unless a fill event records its quantity right after
        }
    }

    // A sell of `qty` @ price that the platform's own order made while this strategy was not told (reconcile only): the same P&L bookkeeping as updateTrade
    // (realizedPnl / the maxProfit total, the leg's sold quantity), but no hedge / re-entry / max-profit check - a reconcile places nothing.
    private bookPlatformSell(leg: SimpleLeg, qty: number, price: number): void {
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
        leg.doubleDue = false;
        this.unwatch(leg);
        const avgSell = leg.soldValue / leg.soldQty;
        const pnl = (avgSell - leg.entry) * leg.qty;
        this.recordOutcome(pnl >= 0 ? 'win' : 'loss', pnl);
        Log.log(`${this.tag} ${leg.tsym} closed qty=${leg.qty} entry=${leg.entry.toFixed(2)} sell=${avgSell.toFixed(2)} pnl=${Math.round(pnl)}`);
    }

    // ---- resting sell ----

    // A leg the order side no longer holds was sold outside the platform (the broker's app, an expiry, a square-off) and booked by the sync or
    // the order process's own reconcile. Marked closed so no tick, hedge, double-up or sell retry touches a position that is not there.
    // P&L accounting: NEUTRAL. The real exit was not seen here, so nothing is added to realizedPnl / the maxProfit total (the closedTrades rows
    // the sync booked carry the real P&L; booking it again here would double count it) and the leg's open value leaves the total with it.
    private closeOutside(leg: SimpleLeg, why: string): void {
        Log.log(`${this.tag} ALERT: ${why}: ${leg.tsym} (${this.remaining(leg)} left to sell) is no longer held by the broker - closed outside the platform, marking the leg closed (neutral P&L, not added to realizedPnl)`);
        leg.status = 'closed';
        leg.sellQty = 0;
        leg.sellShortfall = 0;
        leg.doubleDue = false;
        leg.hedgeWaiting = false;
        this.unwatch(leg);
        this.save();
    }

    // A live-path close of a leg the order side no longer holds (a refused sell, a max-profit pass whose fill event never came). The platform's OWN sell may
    // be what emptied it, with its fill event not delivered to this strategy (live 2026-11-25 12:10, SimpleContinuousStrategy-ANT: the stop-loss sell filled and
    // was booked by the order process, the event waited behind the hedge buy in the fill queue, the retry was refused as nothing sellable and the leg was closed
    // as an outside close without its P&L): such a sell is booked as a normal close at its booked price, with the same follow-up as updateTrade.
    // Only what no platform sell explains is closed outside the platform (neutral, ALERT).
    private async closeGone(leg: SimpleLeg, why: string): Promise<void> {
        if (leg.status !== 'open') return;
        const hedgeWaiting = leg.hedgeWaiting;
        try {
            await bookPlatformSoldLegs({
                tag: this.helperTag, userId: this.userId, broker: this.brokerOrKite(),
                legs: Object.values(this.state.legs), gone: [leg],
                seenIds: this.state.sellIdsTracked ? new Set(this.state.seenSells ?? []) : null, partQty: this.state.sellQtys,
                markSeen: (ids) => this.noteSeenSells(ids),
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
    private async closeIfNotHeld(leg: SimpleLeg, e: unknown): Promise<boolean> {
        if (!/nothing sellable/.test(String((e as any)?.message ?? e))) return false;
        if (leg.status !== 'open') return true;
        if ((await heldQuantity(this.userId, leg.token, leg.tsym)) !== 0) return false;
        if (leg.status === 'open') await this.closeGone(leg, 'sell refused');
        return true;
    }

    // The never-short guard held a resting sell back because other users' resting sells on the same broker account cover the held lots: the tick path
    // retries every SELL_RETRY_MS and would ALERT each time (live 2026-11-18, 20+ times). One plain line, then the next try is COVERED_RETRY_MS away.
    private waitCovered(leg: SimpleLeg, quantity: number): void {
        this.lastSellAttempt.set(leg.id, Date.now() + COVERED_RETRY_MS - SELL_RETRY_MS);
        Log.log(`${this.tag} resting sell of ${quantity} ${leg.tsym} waits - the held lots are covered by another user's resting sell on the same ${this.brokerOrKite()} account; next try in ${COVERED_RETRY_MS / 60000} min`);
    }

    private async placeSell(leg: SimpleLeg): Promise<void> {
        if (leg.status !== 'open' || this.busy.has(leg.id)) return;
        const quantity = this.remaining(leg);
        if (quantity <= 0) return;
        this.busy.add(leg.id);
        this.lastSellAttempt.set(leg.id, Date.now());
        const price = roundToTick(leg.entry + this.targetDistance(leg));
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
    private bookPlacedSell(leg: SimpleLeg, requested: number, price: number, res: any): void {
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
    private async placeShortfall(leg: SimpleLeg): Promise<void> {
        if (leg.status !== 'open' || this.busy.has(leg.id)) return;
        const quantity = Math.min(leg.sellShortfall ?? 0, this.remaining(leg));
        if (quantity <= 0) { leg.sellShortfall = 0; return; }
        this.busy.add(leg.id);
        this.lastSellAttempt.set(leg.id, Date.now());
        const price = roundToTick(leg.entry + this.targetDistance(leg));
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

    // ---- ticks ----

    processOptionQuote = async (quote: OptionQuote): Promise<void> => {
        if (quote.ltp > 0) this.pairPx.set(String(quote.token), quote.ltp);
        const leg = this.legByToken(String(quote.token));
        if (!leg || !(quote.ltp > 0)) return;
        leg.lastLtp = quote.ltp;
        if (leg.pnlRefPending) { leg.pnlRef = quote.ltp; leg.pnlRefPending = false; this.save(); }
        if (this.isStopped()) return;
        await this.checkMaxProfit();
        if (this.isStopped()) return;
        if (this.exits.awaiting(leg)) return; // an exit sell is out: nothing else until its fill is booked
        const why = this.exitReason(leg, quote.ltp);
        if (why) { await this.exits.run(this.exitHost(), leg, why); return; }
        // A leg whose sell never got placed (placement failed, or a restart found none resting) is retried.
        if (leg.sellQty === 0 && !this.busy.has(leg.id) && Date.now() - (this.lastSellAttempt.get(leg.id) ?? 0) > SELL_RETRY_MS && this.brokerRetry.due(`sell:${leg.id}`)) {
            await this.placeSell(leg);
        } else if ((leg.sellShortfall ?? 0) > 0 && leg.sellQty > 0 && !this.busy.has(leg.id) && Date.now() - (this.lastSellAttempt.get(leg.id) ?? 0) > SELL_RETRY_MS && this.brokerRetry.due(`sell:${leg.id}`)) {
            await this.placeShortfall(leg);
        }
        if (!leg.hedged && quote.ltp <= leg.entry - this.priceDiff()) {
            await this.hedge(leg, 'adverse move');
        }
    };

    // sellDrift (legExit.ts): the leg is closed at market once its resting sell is that many points above its price. The leg stays open until the
    // sell's fill event closes it, then the normal follow-up of a closed leg runs.
    // The price rules that close an open leg at market (legExit.ts), whichever holds first: the step stop (slDistance, by the leg's quantity) and
    // sellDrift (the price against the resting sell).
    private exitReason(leg: SimpleLeg, ltp: number): ExitReason | undefined {
        const base = Number(this.cfg()?.initialQuantity);
        return stepStopReason(leg, ltp, base, pointsRule(this.cfg()?.slDistance), this.priceDiff())
            ?? sellDriftReason(leg, ltp, pointsRule(this.cfg()?.sellDrift));
    }

    private exitHost(): ExitHost<SimpleLeg> {
        return {
            userId: this.userId, tag: this.tag, broker: this.broker(), cancelBroker: this.brokerOrKite(), busy: this.busy, retryMs: SELL_RETRY_MS,
            openLegs: () => this.openLegs(), mayContinue: () => this.enabled && !this.isStopped(), save: () => this.save(),
            closeIfNotHeld: (leg, e) => this.closeIfNotHeld(leg, e), waitCovered: (leg, quantity) => this.waitCovered(leg, quantity),
        };
    }

    // ---- hedge ----

    // ALWAYS true here (the config key onePositionPerSide is ignored): one CE and one PE contract per cycle means at most one open leg per right,
    // and the pendingSides guard is what keeps two concurrent buys (a re-buy and an opposite-leg hedge) from creating two legs on one contract.
    private onePerSide(): boolean {
        return true;
    }

    // True when a new leg on `right` must wait.
    //  - onePositionPerSide: a leg on that side is open (or a hedge buy on it is in flight); a CE and a PE may coexist, two CEs or two PEs may
    //    not. The held-back hedge is retried until the side is free (retryWaitingHedges, every 5 s).
    //  - otherwise the stacking guard (maxLegsPerSide): waits while that side already has maxLegsPerSide open legs, until Nifty has moved back
    //    toward the root by stackRecoveryPoints from the most adverse level an open leg on the side was bought at (CE: the lowest Nifty, PE:
    //    the highest). With no usable reference (adopted legs, no tick yet) it does not block.
    private sideBlocked(right: Right): boolean {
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
    private async retryWaitingHedges(): Promise<void> {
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
    private async resolveUnconfirmedBuy(contract: { tradingSymbol: string; premium: number }, heldBefore = 0): Promise<UnconfirmedBuyResolution> {
        return resolveUnconfirmedBuyShared(this.userId, this.brokerOrKite(), contract, heldBefore);
    }

    // The part of maxInvestment still free. Hedge buys waiting for their fill count too: their cost is not in the open legs yet.
    private investmentRoom(): number {
        const buying = Object.values(this.state.legs).reduce((sum, l) => sum + (this.hedging.has(l.id) && l.pendingHedge ? l.pendingHedge.qty * l.pendingHedge.premium : 0), 0);
        return Number(this.cfg()?.maxInvestment) - this.invested() - buying;
    }

    // Scaled (F): the quantity of a buy of `contract` that fits under maxInvestment (whole lots), at most `qty`; 0 = not even one lot.
    private capQuantity(qty: number, contract: { token: string; premium: number }): number {
        const lot = INDEX_LOT_SIZE.NIFTY;
        const price = this.pairPx.get(String(contract.token)) ?? contract.premium;
        const room = this.investmentRoom();
        if (!(price > 0)) return qty;
        const lots = Math.floor(room / (price * lot));
        return Math.max(0, Math.min(qty, lots * lot));
    }

    // Scaled (B): hedge quantity = initialQuantity + (entry - price now) / priceDiff * initialQuantity, in whole lots, at least initialQuantity.
    private hedgeQuantity(leg: SimpleLeg): number {
        const base = Number(this.cfg()?.initialQuantity);
        return this.boundedQuantity(base + this.dropSteps(leg) * base);
    }

    // Rule 1: is a buy of `right` now a RE-BUY, i.e. did the newest leg of that right in the current cycle close with its whole quantity sold above its
    // entry? The cycle starts at the oldest root not marked `restarted`, so an earlier cycle's profit never shrinks a new cycle's first hedge. Read from
    // the persisted legs: it holds after a restart and however late the buy comes. An outside close (nothing sold) or a loss is not a re-buy.
    private soldAtProfit(right: Right): boolean {
        const seq = (l: SimpleLeg) => Number(l.id.slice(1)); // ids are L<seq>
        const legs = Object.values(this.state.legs);
        const start = Math.min(...legs.filter((l) => l.role === 'root' && !l.restarted).map(seq)); // no such root: Infinity, no leg qualifies
        const last = legs.filter((l) => l.right === right && seq(l) >= start).sort((a, b) => seq(b) - seq(a))[0];
        return !!last && last.status === 'closed' && last.soldQty >= last.qty && last.soldValue / last.soldQty > last.entry;
    }

    // Rule 1: the quantity of a re-buy of `right` after its target fill: initialQuantity when no leg of the opposite right is open, else
    // (that open leg's drop / priceDiff) * initialQuantity, without the "initialQuantity +" of a hedge (one open leg per side, so there is at most one).
    private rebuyQuantity(right: Right): number {
        const base = Number(this.cfg()?.initialQuantity);
        const opp = this.openLegs().find((l) => l.right === opposite(right));
        return opp ? this.boundedQuantity(this.dropSteps(opp) * base) : base;
    }

    // How many priceDiff the leg is below its entry (fractional; 0 at or above the entry, or with no price yet).
    private dropSteps(leg: SimpleLeg): number {
        const drop = Math.max(0, leg.entry - (Number(leg.lastLtp) > 0 ? Number(leg.lastLtp) : leg.entry));
        return drop / this.priceDiff();
    }

    // Whole lots (floored), never below initialQuantity, never above one exchange order (freeze quantity).
    private boundedQuantity(raw: number): number {
        const base = Number(this.cfg()?.initialQuantity);
        const lot = INDEX_LOT_SIZE.NIFTY;
        const q = Math.floor(raw / lot + 1e-9) * lot;
        return Math.min(Math.max(q, base), Math.floor(NIFTY_FREEZE_QUANTITY / lot) * lot);
    }

    // A buy refused for insufficient funds is reported once and never retried (see insufficientFunds.ts). The leg keeps `hedged` true, so no tick,
    // retry or reconcile path buys for it again; its resting sell and exits are unaffected.
    private giveUpHedge(leg: SimpleLeg, tsym: string, e: unknown): void {
        leg.hedged = true;
        leg.hedgeWaiting = false;
        leg.noFunds = true;
        this.save();
        Log.log(`${this.tag} ALERT: hedge buy ${tsym} for ${leg.tsym} (${this.userId}) refused for insufficient funds - not retried: ${(e as any)?.message ?? e}`);
    }

    private giveUpRoot(tsym: string, e: unknown): void {
        this.state.rootNoFunds = true;
        this.save();
        Log.log(`${this.tag} ALERT: root buy ${tsym} (${this.userId}) refused for insufficient funds - not retried today (reset re-arms): ${(e as any)?.message ?? e}`);
    }

    // `same`: follow the leg's direction (buy the same right) instead of the opposite one - used when the leg closed at a profit.
    // Returns when the hedge is done, or after BUY_TICK_HOLD while its buy still waits for the fill (holdTickBriefly): the leg's stop, sells and
    // close are not held up by it (`hedging`, `pendingSides` and `hedged` keep a second buy out).
    private hedge(leg: SimpleLeg, reason: string, same = false): Promise<void> {
        return holdTickBriefly(this.runHedge(leg, reason, same), this.tag);
    }

    private async runHedge(leg: SimpleLeg, reason: string, same: boolean): Promise<void> {
        if (leg.hedged || this.busy.has(leg.id) || !this.enabled || this.isStopped()) return;
        if (this.buysBlocked()) {
            // A closed leg gets no option ticks: its follow-up waits for the Nifty-tick retry instead of being lost.
            if (leg.status === 'closed' && !leg.hedgeWaiting) { leg.hedgeWaiting = true; leg.hedgeSame = same; this.save(); }
            return;
        }
        const right = same ? leg.right : opposite(leg.right);
        const fixed = this.state.pair?.[right];
        const openSame = fixed ? this.openLegs().find((l) => l.token === fixed.token) : undefined; // the fixed contract's leg is open: the buy is ADDED to it
        if (same && openSame) {
            // Scaled (G): the same contract already has an open leg: no re-buy.
            leg.hedged = true;
            if (leg.status === 'closed') leg.yielded = true;
            this.save();
            Log.log(`${this.tag} no re-buy of ${openSame.tsym} after ${leg.tsym} (${reason}): that contract already has an open leg`);
            return;
        }
        if (openSame) {
            // Scaled (D, 2026-11-17): the fixed contract of that right already has an open leg: NOTHING is bought (no add, no new leg), and the open
            // leg's resting sell is left untouched. The leg is NOT marked hedged (2026-11-17 replay: the PE re-buy went adverse while the CE was
            // open, was marked hedged for good, and when the CE sold at +650 nothing was ever bought again, leaving the PE open all day): it waits
            // (hedgeWaiting) and the hedge is bought once that contract has no open leg, from this leg's own ticks while it is still adverse or
            // from Nifty ticks (the same retry as the side-occupied wait below).
            if (leg.status === 'closed') {
                // A closed leg has nothing left to protect, and the open leg of that contract already is the position: nothing follows it.
                leg.hedged = true;
                leg.hedgeWaiting = false;
                leg.yielded = true; // the open leg carries the chain on: when it closes, its own parent link to this leg does not end it (chainDead)
                this.save();
                Log.log(`${this.tag} no add to ${openSame.tsym} for ${leg.tsym} (${reason}): that contract already has an open leg (one leg per contract per cycle)`);
                return;
            }
            if (!leg.hedgeWaiting) {
                leg.hedgeWaiting = true;
                leg.hedgeSame = same;
                this.save();
                Log.log(`${this.tag} no add to ${openSame.tsym} for ${leg.tsym} (${reason}): that contract already has an open leg (one leg per contract per cycle) - the hedge waits until it is closed`);
            }
            return;
        }
        if (this.sideBlocked(right)) {
            // Stacking guard / side occupied: leave the leg un-hedged. An open leg is retried by its own ticks, a closed one from Nifty ticks.
            if (!leg.hedgeWaiting) {
                leg.hedgeWaiting = true;
                leg.hedgeSame = same;
                this.save();
                Log.log(`${this.tag} hedge of ${leg.tsym} (${reason}) held back: ${this.onePerSide() ? `a ${right} leg is already open (onePositionPerSide)` : `${this.openLegs().filter((l) => l.right === right).length} ${right} legs already open (maxLegsPerSide ${this.cfg()?.maxLegsPerSide}) and Nifty ${this.lastNiftyLtp} has not moved back toward the root`}`);
            }
            return;
        }
        if (!this.brokerRetry.due(`hedge:${leg.id}`)) { // a refused hedge buy waits out its back-off or its broker's pause
            if (leg.status === 'closed' && !leg.hedgeWaiting) { leg.hedgeWaiting = true; leg.hedgeSame = same; this.save(); }
            return;
        }
        if (leg.hedgeWaiting) { leg.hedgeWaiting = false; if (!this.capHeld.has(leg.id)) Log.log(`${this.tag} hedge of ${leg.tsym} released (${reason})`); }
        leg.hedged = true; // synchronous, before any await: a second tick must not buy a second hedge
        if (this.onePerSide()) this.pendingSides.add(right); // same synchronous section as the sideBlocked check above
        this.hedging.add(leg.id);
        this.save();
        try {
            const ops = brokerLegOps(() => this.cfg()?.broker);
            // The hedge is the opposite option at the strike nearest the money (pickContract walks ATM first, then out of / in the money). The
            // premium floor of 1 only skips a strike with no price. A strike already held on that side is skipped (one position per contract).
            const contract: PairContract = fixed ?? await ops.pickContract(this.userId, this.lastNiftyLtp, right, 1, this.excludeStrikes(right), expiryDayOverrideOf(this.cfg()));
            if (!fixed) {
                this.setPair({ ...(this.state.pair ?? {}), [right]: { tradingSymbol: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, premium: contract.premium } });
                this.save();
            }
            const wanted = same || this.soldAtProfit(right) ? this.rebuyQuantity(right) : this.hedgeQuantity(leg); // rule 1: a re-buy is sized from the OPPOSITE open leg without the "initialQuantity +" term
            const hedgeQty = this.capQuantity(wanted, contract);
            if (hedgeQty <= 0) {
                // Scaled (F): not even one lot fits under maxInvestment: held back, retried (own ticks / Nifty ticks) when room appears.
                leg.hedged = false;
                leg.hedgeWaiting = true; leg.hedgeSame = same;
                if (!this.capHeld.has(leg.id)) { this.capHeld.add(leg.id); Log.log(`${this.tag} hedge of ${leg.tsym} (${reason}) held back: maxInvestment ${this.cfg()?.maxInvestment} leaves no room for one lot of ${contract.tradingSymbol} (open cost ${Math.round(this.invested())})`); }
                this.save();
                return;
            }
            this.capHeld.delete(leg.id);
            if (hedgeQty < wanted) Log.log(`${this.tag} hedge quantity of ${contract.tradingSymbol} cut ${wanted} -> ${hedgeQty} by maxInvestment`);
            const room = this.investmentRoom(); // before this hedge is recorded as pending: its own cost is not taken off twice
            // Recorded before the buy (it waits up to BUY_FILL_WAIT), so a restart mid-wait settles this order instead of buying a second hedge.
            leg.pendingHedge = { tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, premium: contract.premium, qty: hedgeQty, same, at: Date.now(), inFlight: true };
            this.save();
            let trade: Trade;
            try {
                trade = await OrderClient.getInstance().buyContractBare(this.userId, contract.tradingSymbol, contract.token, hedgeQty, contract.exchange, contract.premium, this.broker(), { maxCost: room });
            } catch (e) {
                if (this.noteBuyError(e, `hedge buy ${contract.tradingSymbol}`, false)) {
                    leg.pendingHedge = undefined;
                    if (isInsufficientFunds(e)) { this.giveUpHedge(leg, contract.tradingSymbol, e); return; }
                    this.brokerRetry.fail(this.brokerOrKite(), `hedge:${leg.id}`, e);
                    leg.hedged = false; leg.hedgeWaiting = true; leg.hedgeSame = same; this.lastWaitingHedgeRetry = Date.now() + 25_000; /* ~30 s between retries of a failed hedge */ // nothing was placed: retried from the open leg's ticks, or (closed leg) the Nifty-tick retry
                    Log.log(`${this.tag} hedge buy failed (not placed, will retry):`, e);
                    this.save();
                    return;
                }
                // Outcome unknown (timeout / unconfirmed fill): ask the broker instead of freezing the chain.
                Log.log(`${this.tag} hedge buy of ${contract.tradingSymbol} unconfirmed (${(e as any)?.message ?? e}) - checking the broker`);
                const res = await this.resolveUnconfirmedBuy(contract);
                if (res.kind === 'none') {
                    leg.pendingHedge = undefined;
                    if (isInsufficientFunds(e)) { this.giveUpHedge(leg, contract.tradingSymbol, e); return; }
                    this.brokerRetry.fail(this.brokerOrKite(), `hedge:${leg.id}`, e);
                    leg.hedged = false; leg.hedgeWaiting = true; leg.hedgeSame = same; this.lastWaitingHedgeRetry = Date.now() + 25_000; /* ~30 s between retries of a failed hedge */ // cancelled with 0 filled: the hedge is retried (a closed leg only by the Nifty-tick retry)
                    Log.log(`${this.tag} hedge buy of ${contract.tradingSymbol} was cancelled with 0 filled - hedge flag of ${leg.tsym} cleared, will retry`);
                    this.save();
                    return;
                }
                if (res.kind === 'unknown') {
                    // hedged stays true (no second buy) but the order is RECORDED: it is settled from the broker (cancelled -> hedged cleared and
                    // retried, filled -> adopted) by the cancel notification / the Nifty-tick poll, also after a restart. No buy meanwhile.
                    leg.pendingHedge = { tsym: contract.tradingSymbol, token: contract.token, exchange: contract.exchange, strike: contract.strike, right, premium: contract.premium, qty: hedgeQty, at: Date.now(), ...(isInsufficientFunds(e) ? { noFunds: String((e as any)?.message ?? e) } : {}) };
                    Log.log(`${this.tag} ALERT: hedge buy ${contract.tradingSymbol} may be live at the broker (${res.why}) - recorded as pending on ${leg.tsym}; no new buys until it is settled from the broker`);
                    this.save();
                    return;
                }
                leg.pendingHedge = undefined; // saved together with the new leg (addLeg)
                const adopted = new Trade();
                adopted.quantity = res.qty;
                adopted.price = res.price;
                const hedgeLeg = this.addLeg(adopted, contract, right, 'hedge', false, leg.id);
                Log.log(`${this.tag} hedge buy of ${contract.tradingSymbol} had filled after all: adopted qty=${hedgeLeg.qty} @${hedgeLeg.entry} as the hedge of ${leg.tsym}`);
                await this.placeSell(hedgeLeg);
                return;
            }
            leg.pendingHedge = undefined; // saved together with the new leg (addLeg)
            const hedgeLeg = this.addLeg(trade, contract, right, 'hedge', false, leg.id);
            this.brokerRetry.forget(`hedge:${leg.id}`);
            Log.log(`${this.tag} hedged ${leg.tsym} (${reason}) with ${hedgeLeg.tsym} qty=${hedgeLeg.qty} @${hedgeLeg.entry}`);
            await this.placeSell(hedgeLeg);
        } catch (e) {
            // pickContract failed before any order: allow a retry.
            this.brokerRetry.fail(this.brokerOrKite(), `hedge:${leg.id}`, e);
            leg.hedged = false; leg.hedgeWaiting = true; leg.hedgeSame = same; this.lastWaitingHedgeRetry = Date.now() + 25_000; /* ~30 s between retries of a failed hedge */ // a closed leg gets no option ticks: the Nifty-tick retry picks this up
            this.save();
            Log.log(`${this.tag} hedge contract lookup failed, will retry:`, e);
        } finally {
            this.pendingSides.delete(right);
            this.hedging.delete(leg.id);
        }
    }

    // ---- fills ----

    // Books a platform Sell fill onto its leg (synchronously) and returns the follow-up (max-profit check, hedge / re-entry) still to run, or undefined.
    private bookSell(trade: Trade): (() => Promise<void>) | undefined {
        if (trade.action !== 'Sell') return undefined; // our own buys are handled synchronously where they are placed
        this.ensureLoaded();
        const orderId = trade.brokerOrderId ? String(trade.brokerOrderId) : undefined;
        // An order already booked (closeGone / reconcile booked it from the order process's own record) is not booked again.
        if (orderId && this.state.sellIdsTracked && (this.state.seenSells ?? []).includes(orderId)) return undefined;
        const leg = this.exits.soldLeg(this.openLegs(), String(trade.token), trade.tsym) ?? this.legByToken(String(trade.token), trade.tsym);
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
        this.save();
        return () => this.afterLegClosed(leg);
    }

    updateTrade = async (trade: Trade): Promise<void> => {
        const followUp = this.bookSell(trade);
        if (followUp) await followUp();
    };

    // The strategies process's fill dispatch: the sell is booked at once, the follow-up (a hedge buy waits for its fill) runs detached so it cannot hold
    // this user's later fills in the queue (see SimpleContinuousStrategy.onFillBooked).
    onFillBooked = async (trade: Trade): Promise<void> => {
        const followUp = this.bookSell(trade);
        if (followUp) void followUp().catch((e) => Log.log(`${this.tag} ALERT: follow-up of a closed leg failed:`, e));
    };

    // What follows a leg that just closed: the max-profit check, then the hedge / re-entry.
    private async afterLegClosed(leg: SimpleLeg): Promise<void> {
        const avgSell = leg.soldValue / leg.soldQty;
        // Closed: the exit that sold it may still hold its slot (the fill arrives before that call returns) and must not swallow the follow-up.
        this.busy.delete(leg.id);
        await this.checkMaxProfit();
        if (this.isStopped()) return;
        // Closed at a profit: follow the direction (buy the same right again); closed at a loss: buy the opposite right. An adverse-move
        // hedge (the leg still open, the "stop" case) is always the opposite right. Fixed behaviour, deliberately not configurable.
        const same = avgSell > leg.entry;
        if (!leg.hedged && !leg.hedgeWaiting && !leg.added && leg.role === 'root' && same) { // `added`: a root that had quantity added is no longer a never-hedged first order
            // The very first order made its target before any hedge was needed: do NOT buy the same direction again. It is marked hedged (nothing
            // follows it) and `restarted`, so the root gate opens and the next Nifty tick runs the contract selection (PCR direction, premium floor,
            // ATM pick) again for a fresh root.
            leg.hedged = true;
            leg.restarted = true;
            this.save();
            Log.log(`${this.tag} first order ${leg.tsym} closed at a profit with no hedge: no same-direction re-buy, the contract selection runs again for a new root`);
        } else if (!leg.hedged) await this.hedge(leg, same ? 'target met' : 'closed at a loss', same);
        else if (!leg.restarted && !leg.noFunds && this.chainDead(leg)) {
            // The chain's last leg closed carrying a stale `hedged` flag (a hedge buy that was cancelled unfilled left it true with no hedge leg; same defect as
            // SimpleContinuousStrategy 2026-11-25 Breeze). Nothing is open, waiting or in flight and no leg follows this one: clear the flag and hedge from it now
            // (a loss buys the opposite right, a profit the same one). hedge() keeps every guard (fixed contract, side check, maxInvestment, duplicate protection).
            leg.hedged = false;
            this.save();
            Log.log(`${this.tag} ${leg.tsym} closed as the last leg of the chain with a stale hedged flag and nothing open: continuing the cycle from it`);
            await this.hedge(leg, same ? 'target met' : 'stop loss', same);
        }
        if (leg.exiting) { leg.exiting = undefined; this.save(); } // the follow-up has run
    }

    // No open leg, no hedge waiting or in flight, no leg bought after this one that still carries the chain, and no hedge buy being placed: nothing could ever
    // place another order. A leg bought after it that handed the chain to an open leg (`yielded`, and whatever led only to such legs) does not carry it.
    private chainDead(leg: SimpleLeg): boolean {
        if (this.openLegs().length > 0 || this.pendingSides.size > 0 || this.busy.size > 0 || this.hedging.size > 0 || this.entering || !!this.state.pendingRoot) return false;
        const all = Object.values(this.state.legs);
        const handedOn = (l: SimpleLeg): boolean => {
            if (l.yielded) return true;
            const children = all.filter((c) => c.parentId === l.id);
            return children.length > 0 && children.every(handedOn);
        };
        if (all.some((l) => l.parentId === leg.id && !handedOn(l))) return false;
        return !all.some((l) => (l.hedgeWaiting && !l.hedged) || !!l.pendingHedge);
    }

    onOrderCancelled = async (n: OrderCancelledNotification): Promise<void> => {
        // A resting sell that was cancelled outside this strategy is re-placed by the tick retry (sellQty is reset here).
        // Only a cancelled SELL on that leg's own contract counts: a cancelled/unfilled hedge or double-up BUY (or a sell on
        // another contract) leaves every other leg's resting sell live, and resetting them made the tick retry try to
        // place a duplicate sell every 10 s (refused by the never-short guard, but an ALERT each time).
        if (n.action === 'Buy') {
            // A cancelled / rejected BUY matters only for a recorded unconfirmed hedge (or add) buy of that contract: settle it from the broker now
            // (cancelled with 0 filled -> hedged cleared; part filled -> the fill is adopted). Any other cancelled buy is not ours to act on.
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

    // ---- unconfirmed hedge / add buys ----

    // Every buy waits while a human review is pending or a hedge / add buy is unconfirmed (it may be live: a second one would double-buy).
    private buysBlocked(): boolean {
        return this.manualReview || Object.values(this.state.legs).some((l) => !!l.pendingHedge && !this.hedging.has(l.id)); // a hedge buy still in flight blocks only its own leg / side
    }

    // Settles the recorded unconfirmed hedge / add buys against the broker (cancel whatever still rests, read the live quantity):
    //   nothing bought  -> the leg's `hedged` is cleared (the hedge is retried; an add leaves the parent to its own sell retry);
    //   bought (part or all) -> the fill is adopted as the hedge child leg (or booked onto the parent), never bought again;
    //   unreadable / cancel failed -> stays pending, retried (throttled).
    // `force` ignores the throttle (a cancel notification); `onlyTsym` limits it to that contract. A legs's busy slot keeps it away from a hedge in flight.
    private async settlePendingHedges(force: boolean, onlyTsym?: string): Promise<void> {
        for (const leg of Object.values(this.state.legs)) {
            const p = leg.pendingHedge;
            if (!p || (onlyTsym && p.tsym !== onlyTsym) || this.busy.has(leg.id) || this.hedging.has(leg.id) || this.settling.has(leg.id)) continue;
            if (!force && Date.now() - (this.lastPendingSettle.get(leg.id) ?? 0) < PENDING_HEDGE_RETRY_MS) continue;
            this.lastPendingSettle.set(leg.id, Date.now());
            this.settling.add(leg.id);
            try {
                // Left in flight by a restart: not cancelled while it still rests inside its wait.
                if (p.inFlight && !this.isStopped() && await buyStillWaiting(this.userId, this.brokerOrKite(), p.tsym, p.at)) continue;
                const parent = p.addToLegId ? this.state.legs[p.addToLegId] : undefined;
                const held = p.addToLegId ? (p.heldBefore ?? (parent ? this.remaining(parent) : 0)) : 0;
                const res = await this.resolveUnconfirmedBuy({ tradingSymbol: p.tsym, premium: p.premium }, held);
                if (leg.pendingHedge !== p) continue; // settled / reset meanwhile
                if (res.kind === 'unknown') { Log.log(`${this.tag} pending ${p.addToLegId ? 'add' : 'hedge'} buy ${p.tsym} of ${leg.tsym} still unresolved (${res.why}) - retrying`); continue; }
                leg.pendingHedge = undefined;
                if (res.kind === 'none') {
                    if (p.noFunds) { this.giveUpHedge(leg, p.tsym, p.noFunds); continue; }
                    leg.hedged = false;
                    leg.hedgeWaiting = !!p.inFlight; // a buy a restart left in flight: retried like a failed hedge (a closed leg only from Nifty ticks)
                    if (p.inFlight) leg.hedgeSame = !!p.same;
                    this.save();
                    Log.log(`${this.tag} pending ${p.addToLegId ? 'add' : 'hedge'} buy ${p.tsym} was cancelled with 0 filled - hedge flag of ${leg.tsym} cleared, will retry`);
                    continue;
                }
                if (p.addToLegId) {
                    if (parent && parent.status === 'open') {
                        this.bookAdd(parent, res.qty, res.price, leg, 'unconfirmed add settled');
                        if (!this.isStopped()) { this.busy.add(parent.id); try { await this.placeSellQty(parent, this.remaining(parent)); } finally { this.busy.delete(parent.id); } }
                    } else {
                        Log.log(`${this.tag} ALERT: the add buy of ${p.tsym} (+${res.qty} @${res.price}) filled but its leg is no longer open - check the broker position by hand`);
                        this.save();
                    }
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

    // ---- settling an add buy recorded before 2026-11-17 ----
    // The strategy no longer ADDS to an open leg (one leg per contract per cycle); bookAdd only books an add buy that an older process left pending/live at the broker.

    // Books `got` more of the parent's contract at `price`: blended entry, re-armed hedge trigger (the leg that caused the add stays hedged).
    private bookAdd(parent: SimpleLeg, got: number, price: number, trigger: SimpleLeg, reason: string): void {
        if (got > 0) {
            if (parent.pnlRefPending) { parent.pnlRef = price; parent.pnlRefPending = false; }
            else if (parent.pnlRef != null) parent.pnlRef = (parent.pnlRef * parent.qty + price * got) / (parent.qty + got);
        }
        parent.entry = (parent.entry * parent.qty + price * got) / (parent.qty + got);
        parent.qty += got;
        parent.added = true;
        parent.hedged = false; // re-armed from the new average
        parent.hedgeWaiting = false;
        this.save();
        Log.log(`${this.tag} added to ${parent.tsym}: +${got} @${price} (${trigger.tsym} fell ${this.priceDiff()}: ${reason}), now qty=${parent.qty} avg=${parent.entry.toFixed(2)}`);
    }

    // placeSell for a given quantity while the caller already holds the leg's busy slot.
    private async placeSellQty(leg: SimpleLeg, quantity: number): Promise<void> {
        if (quantity <= 0 || leg.status !== 'open') return;
        const price = roundToTick(leg.entry + this.targetDistance(leg));
        this.placing.set(leg.id, { qty: quantity, price });
        try {
            const res = await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: leg.tsym, instrumentId: leg.token, quantity, price, broker: this.brokerOrKite(),
            });
            this.bookPlacedSell(leg, quantity, price, res);
        } catch (e) {
            Log.log(`${this.tag} ALERT: resting sell for ${leg.tsym} failed (tick retry follows):`, e);
        } finally {
            this.placing.delete(leg.id);
        }
    }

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
    private async lockProfitOnLeg(leg: SimpleLeg, cap: number): Promise<void> {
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
    private async placeTripSell(leg: SimpleLeg, quantity: number, price: number, add: boolean, cap: number, prev?: { qty: number; price: number }): Promise<void> {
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
    private async restoreCancelledSell(leg: SimpleLeg, prev: { qty: number; price: number }): Promise<void> {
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

    // The contracts of the buys still waiting for their fill.
    private buysInFlight(): string[] {
        const root = this.rootInFlight && this.state.pendingRoot ? [this.state.pendingRoot.tsym] : [];
        return [...root, ...Object.values(this.state.legs).filter((l) => this.hedging.has(l.id) && l.pendingHedge).map((l) => l.pendingHedge!.tsym)];
    }

    private async closeAllLegs(label: 'EOD' | 'MAX PROFIT'): Promise<void> {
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

    // Nothing open, resting in this strategy's own records, in flight or unconfirmed.
    private flatInState(): boolean {
        return this.openLegs().length === 0 && !this.state.pendingRoot && !this.rootInFlight && !this.entering && !this.manualReview
            && this.hedging.size === 0 && this.pendingSides.size === 0 && this.busy.size === 0 && this.placing.size === 0
            && !Object.values(this.state.legs).some((l) => !!l.pendingHedge || !!l.cancelSell);
    }

    // settings.resetTripEnabled (resetTrip.ts): releases the maxProfit latch once the tripped strategy has been flat for 10 minutes, checked from
    // the Nifty ticks (so only while enabled). True on the call that released it.
    private async releaseTripWhenFlat(): Promise<boolean> {
        if (!this.state.profitTripped || this.isEod() || this.checkingFlat) return false;
        if (!resetTripEnabled()) {
            if (this.state.profitFlatSince !== undefined) { this.state.profitFlatSince = undefined; this.save(); }
            return false;
        }
        if (Date.now() - this.lastFlatCheck < RESET_TRIP_POLL_MS) return false;
        if (!this.stateLoaded || this.blocked) return false;
        this.lastFlatCheck = Date.now();
        this.checkingFlat = true;
        try {
            const state = this.state;
            let flat = this.flatInState();
            if (flat) flat = !(await hasRestingOrders(this.userId, this.brokerOrKite(), Object.values(state.legs).map((l) => l.tsym)));
            if (state !== this.state || !state.profitTripped || !this.enabled || this.isEod()) return false; // changed while the orders were read
            const step = stepResetTrip(flat && this.flatInState(), state.profitFlatSince);
            if (step.flatSince !== state.profitFlatSince) { state.profitFlatSince = step.flatSince; this.save(); }
            if (!step.due) return false;
            this.rearmAfterTrip('max-profit release');
            this.save();
            Log.log(`${this.tag} ${RELEASE_MESSAGE}`);
            return true;
        } catch (e) {
            Log.log(`${this.tag} max-profit release: the pending orders could not be read, staying locked:`, e);
            return false;
        } finally {
            this.checkingFlat = false;
        }
    }

    // Clears the maxProfit trip: used by reset() and by the automatic release.
    private rearmAfterTrip(why: string): void {
        // Re-arms maxProfit: counting starts again from zero (open legs are valued from their next tick).
        this.state.realizedPnl = 0;
        this.state.profitTripped = false;
        this.state.profitFlatSince = undefined;
        for (const leg of Object.values(this.state.legs)) if (leg.status === 'closed') leg.exiting = undefined; // a stopped chain is not revived from its exit
        for (const leg of this.openLegs()) { leg.pnlRef = undefined; leg.pnlRefPending = true; }
        // Opens the one-root gate: closed roots (e.g. closed by the MAX PROFIT lock) are marked `restarted` so the contract selection runs again for a
        // new root. Never while the chain is live: any open leg (a root, a hedge or a double-up; open includes a leg whose trip sell is still resting, a
        // second root would make two live chains), a closed leg whose hedge is still held back (hedgeWaiting) or one with an unconfirmed hedge/add buy
        // (pendingHedge) keeps the gate shut. The new root sizes from the free part of maxInvestment (invested() = open legs).
        const live = Object.values(this.state.legs).filter((l) => l.status === 'open' || (l.hedgeWaiting && !l.hedged) || !!l.pendingHedge);
        const reopened = live.length > 0 ? [] : Object.values(this.state.legs).filter((l) => l.role === 'root' && l.status === 'closed' && !l.restarted);
        for (const l of reopened) { l.restarted = true; l.hedged = true; l.hedgeWaiting = false; } // hedged: nothing follows the closed root
        // A re-arm after a stop (max-profit trip / EOD): the closed leaves that were never hedged are deliberate chain ends, not lost follow-ups (scheduleLostFollowUp must not revive them).
        { const parents = new Set(Object.values(this.state.legs).map((l) => l.parentId).filter(Boolean)); for (const l of Object.values(this.state.legs)) if (l.status === 'closed' && !l.hedged && !l.hedgeWaiting && !l.pendingHedge && !parents.has(l.id)) l.hedged = true; }
        if (reopened.length) Log.log(`${this.tag} ${why}: closed root(s) ${reopened.map((l) => l.tsym).join(', ')} re-opened for selection (root gate open, new root allowed)`);
        else if (live.length) Log.log(`${this.tag} ${why}: root gate left as is, ${live.length} live/pending leg(s): ${live.map((l) => l.tsym).join(', ')}`);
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
        if (this.enabled) void this.settlePendingHedges(true); // a reset after a human looked: resolve the recorded unconfirmed buys against the broker now (disabled: no order action)
    }
}
