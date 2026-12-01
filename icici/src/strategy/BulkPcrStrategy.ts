import GateLogger from '../util/GateLogger';
import { ORDER_MAY_BE_LIVE_TAG, NOT_PLACED_TAG } from '../ipc/orderProtocol';
import Log from '../util/Log';
import { localDayKey } from './dayKey';
import SerialWriter from './SerialWriter';
import { CALL, PUT, NIFTY_FREEZE_QUANTITY, SENSEX_FREEZE_QUANTITY, INDEX_LOT_SIZE, PCR_WINDOW_POINTS } from '../constants';
import { splitIntoFreezeQtyChunks } from '../util/quantityChunks';
import { NiftyQuote, OptionQuote, SensexQuote, Trade } from '../model/model';
import configService from '../prism/ConfigService';
import OrderClient from '../processes/strategies/OrderClient';
import Mongo from '../tools/mongo';
import { Strategy } from './strategy';
import { roundToTick } from '../util/tick';
import MomentumSignal from './MomentumSignal';
import { isPastMarketClose, isWithinTradingWindow } from '../util/marketHours';
import { isPastEodClose } from '../util/eodClose';
import { watchTokenOnSource, unwatchTokenOnSource } from '../processes/strategies/tokenRouter';
import { PnlStop } from './PnlStop';
import { resetTripEnabled, stepResetTrip, RESET_TRIP_POLL_MS, RELEASE_MESSAGE, profitLockoutText } from './resetTrip';
import { toPercentNumber } from '../prism/percentConfig';
import { TrailStop } from './TrailStop';
import { sleep } from '../util/sleep';
import { fetchOpenTradesWithRetry } from './openTrades';
import { recordExitReject, MARGIN_SHORTFALL_REASON_PATTERN, EXIT_REJECT_RETRY_DELAY_MS } from './exitRejectPolicy';
import { investmentForBroker } from '../prism/configVocabulary';
import { BrokerName, configuredBrokersOf, normalizeBrokerName, normalizePersistedBrokers } from '../util/brokerName';
import { exchangeForTsym } from '../util/underlyings';


// Minimum gap between resolveEntryRight attempts (PCR option-chain fetch +
// momentum's ATM subscribe/unsubscribe round trip). NiftyQuote ticks arrive
// several times a second, and without this throttle a momentum/PCR
// disagreement (which retries "on the next tick" by design) hammers ANT's
// getOptionChainPCR/OHLC endpoints at that same multi-per-second rate -
// live incident 2026-10-12: ~2-3 attempts/sec for several minutes 429'd
// AliceBlue's OHLC endpoint, which then made the real chunkedBuyIndex entry
// (once PCR/momentum finally agreed) fail outright with the same 429,
// landing the broker position in phase='error' for no reason other than
// this strategy's own call volume.
const ENTRY_ATTEMPT_THROTTLE_MS = 10_000;
// Deferred restore actions (see runDeferredRestoreActions) are looked at at most this often.
const DEFERRED_ACTION_THROTTLE_MS = 15_000;
// Minimum gap between retries of a pending pair-side buy (see retryPendingRebuys).
const REBUY_RETRY_THROTTLE_MS = 10_000;
// A buy that was rejected or unfilled is retried at most this many times (transient failures only; a margin
// rejection is never retried as-is - see onBuyNotFilled). Live 2026-10-22: ANT's hedge buy was retried 18 times.
const MAX_BUY_RETRIES = 3;
// Hedge top-up after a margin-shrunk buy (see topUpSlot): attempts per slot cycle and the gap between them.
const MAX_TOPUP_ATTEMPTS = 3;
const MAX_TOPUP_RESIZES = 3;
const TOPUP_RETRY_MS = 30_000;
// Headroom kept when shrinking a hedge to fit margin: the premium moves between attempts.
const MARGIN_RESIZE_BUFFER = 0.05;
// Lot sizes needed to round a reduced quantity down to a whole lot.
const LOT_SIZE = INDEX_LOT_SIZE;

// Hedge trail exit: how long a trail-exit limit may rest unfilled before it is re-priced to the tick, and how often
// a moving peak is written durably.
const TRAIL_REPRICE_AFTER_MS = 3000;
const TRAIL_PERSIST_THROTTLE_MS = 1000;
// A cancellation notice this soon after our own re-price cancel is that cancel's echo, not a genuine cancellation.
const TRAIL_CANCEL_ECHO_MS = 10_000;

const STATE_COLLECTION = 'bulkPcrStrategyState';

// chunkedBuyIndex/chunkedSquareOffLimit (orderProcess.ts) support all four
// brokers - ant and prism were added alongside BulkPcrAutoStartStrategy
// (the scheduled auto-arm wrapper) to let that wrapper run this strategy
// against ant/prism instead of kite/breeze.

// Brokers that run the opposite-direction pair: one slot per option side per broker
// (kite_call / kite_put, breeze_call, ant_put, ...). Prism stays a single slot.
const PAIR_BROKERS: ReadonlySet<BrokerName> = new Set<BrokerName>(['ant', 'kite', 'breeze']);
function isPairBroker(broker: BrokerName): boolean {
    return PAIR_BROKERS.has(broker);
}

// Positions key: a non-pair broker keeps one position under its own name; a pair broker holds
// one slot per option side (<broker>_call / <broker>_put).
function slotKey(broker: BrokerName, right?: string): string {
    return isPairBroker(broker) && right ? `${broker}_${right}` : broker;
}

// Inverse of slotKey: the broker a positions key belongs to (`ant_call` -> `ant`, `prism` -> `prism`).
function brokerOfKey(key: string): BrokerName {
    for (const b of PAIR_BROKERS) {
        if (key === b || key.startsWith(`${b}_`)) return b;
    }
    return key as BrokerName;
}

// The id live option ticks and resting-sell tracking are keyed on: the ANT common token for this
// contract. Every pair broker's chunkedBuyIndex result carries it - kite/ant return it as
// `token`, breeze as `feedToken` (its own `token` is Breeze's instrument id, which only Breeze's
// bookkeeping/squareOff paths understand).
function feedTokenOf(result: { token: unknown; feedToken?: unknown }): string {
    return String(result.feedToken ?? result.token);
}

// Derives CALL/PUT from an ANT tradingSymbol - ANT uses TWO different conventions
// depending on index, confirmed live 2026-10-21: NIFTY embeds the option-type letter
// right before the strike with nothing after it (e.g. 'NIFTY27OCT26C23000',
// 'NIFTY27OCT26P22950' - ends in digits, not a letter), while SENSEX/BFO uses a
// genuine trailing 'CE'/'PE' suffix after the strike (e.g. 'SENSEX26O2274300PE' -
// ends in letters). A plain `endsWith('PE')` (this file's own pre-existing
// legacy-migration check, and this fix's first draft) only matches the SENSEX
// convention and silently never matches a NIFTY put, always falling through to
// CALL. Stripping any trailing digit run first normalizes both conventions to the
// same shape ('...C'/'...P' or unchanged '...CE'/'...PE'), so one regex covers both.
function tsymRight(tsym: string): string {
    return /PE?$/.test(String(tsym).replace(/\d+$/, '')) ? PUT : CALL;
}

// True only for a buy failure that provably filled nothing - safe to retry. Ambiguous outcomes (ANT's "fill status unresolved",
// or any broker's [ORDER_MAY_BE_LIVE] tag from a fill wait whose cancel failed) and partial fills are never retried.
function isNothingBought(e: any): boolean {
    const message = typeof e?.message === 'string' ? e.message : '';
    // [ORDER_MAY_BE_LIVE]: a fill wait could not settle the order (e.g. its cancel failed) - it may still be resting or filled.
    if (message.includes('fill status unresolved') || message.includes(ORDER_MAY_BE_LIVE_TAG)) return false;
    // [NOT_PLACED]: the order process refused it before anything reached the broker (investment cap, loss limit, not
    // connected, validation...). Live 2026-10-30: a cap refusal of a re-buy was treated as "outcome unconfirmed" and latched
    // the slot in 'error', which blocked every later slot with a flat book.
    return message.includes('no available investment headroom to size an order from')
        || message.includes(NOT_PLACED_TAG)
        || /failed after filling 0\//.test(message);
}

// Parses an ANT margin rejection out of buyChunked's error text. The text embeds the broker order JSON, e.g.
//   ... REJECTED: {..."quantity":780,..."price":169.4,..."rejectionReason":"RED:Margin Shortfall:INR 32491.91 Available:INR 233123.35 for ..."...}
// Returns null if any field is missing (a non-ANT broker's wording differs), so the caller abandons instead of guessing.
function parseAntMarginReject(message: string): { quantity: number; price: number; shortfall: number } | null {
    const qty = /"quantity":\s*(\d+)/.exec(message);
    const price = /"price":\s*([0-9.]+)/.exec(message);
    const short = /Margin Shortfall:INR\s*([0-9.]+)/i.exec(message);
    if (!qty || !price || !short) return null;
    const quantity = Number(qty[1]);
    const p = Number(price[1]);
    const shortfall = Number(short[1]);
    if (!(quantity > 0) || !(p > 0) || !(shortfall > 0)) return null;
    return { quantity, price: p, shortfall };
}

interface BrokerPosition {
    broker: BrokerName;
    // Pair brokers only: the option side this slot holds (CALL | PUT).
    right?: string;
    // 'pending' = a side whose buy did not fill, retried off the other side's ticks.
    // 'resting': a re-buy limit order (see rebuyLimit / rebuy) is resting at the broker, nothing is held yet.
    phase: 'buying' | 'resting' | 'selling' | 'pending' | 'error' | 'done';
    // Set while eodSquareOff is cancelling this slot's resting sell. updateTrade ignores fills
    // meanwhile: the cancel's own filledQty already accounts for any chunk that filled during the
    // cancel, so counting those fills again would under-square-off.
    squaringOff?: boolean;
    // Order work a reconcile found but may not do itself (a reconcile never trades, user's rule 2026-11-11). Persisted; runDeferredRestoreActions()
    // does it from ticks, once the strategy is enabled, loaded and inside the trading window.
    deferredSettle?: boolean; // a persisted resting re-buy that must be cancelled (and whatever it filled protected)
    deferredExitQty?: number; // an exit sell to place for up to this quantity (the DAY sell expired, or no exit was ever placed)
    heldTsym: string | null;
    heldToken: string | null;
    entryAvg: number;
    targetQuantity: number;
    soldQty: number;
    soldValue: number;
    // Pair brokers only: quantity each buy of this side uses. The root's entry quantity; the opposite side
    // inherits the root's still-open quantity when it is opened. Re-buys reuse it.
    entryQuantity?: number;
    // Re-buys of this side after a +N fill so far this cycle (capped by the optional config key maxRebuysPerSlot).
    rebuys?: number;
    // Epoch ms of the last buy attempt - throttles retries of a 'pending' buy.
    lastBuyAttemptAt?: number;
    // Epoch ms when phase last transitioned to 'selling' - lets reconcile()
    // tell a genuinely still-resting exit apart from one that's certainly
    // gone: every resting sell chunk placed by chunkedSquareOffLimit is a DAY
    // order, which the exchange cancels/expires unfilled at EOD regardless of
    // what this app believes - see reconcile()'s use of this field.
    sellPlacedAt?: number;
    // Consecutive REJECTED re-placements, reset on a non-rejected cancellation or once the gap
    // since the last rejection exceeds EXIT_REJECT_STREAK_RESET_MS. Live incident 2026-10-15: a
    // position that had already been closed manually, outside this app, had its stale resting
    // exit resumed by reconcile() and then re-placed identically on every REJECTED response with
    // no cap - see onOrderCancelled's use of this field.
    //
    // KNOWN LIMITATION (found on review): this counts rejections per POSITION, not per
    // resting-sell chunk (chunkedSquareOffLimit can split a large exit into several concurrently-
    // resting orders). A handful of independent, one-off transient rejections spread across
    // different chunks could still add up and trip the cap. The time-window reset below
    // (exitLastRejectAt) narrows this but doesn't fully solve it for rejections that land close
    // together across different chunks. A real fix needs a stable per-chunk identity threaded
    // through re-placement, which doesn't exist anywhere in this codebase yet.
    exitRejectCount?: number;
    exitLastRejectAt?: number;
    // Failed buy attempts since the last successful buy of this slot (transient-failure retry cap).
    buyAttempts?: number;
    // True once this slot's buy was shrunk after a margin rejection (only one resize per slot).
    marginResized?: boolean;
    // Lots the margin-shrunk buy left out (original size - resized size). The slot's cycle tops them up later while the sibling is open
    // (topUpSlot); cleared when done, given up, or the sibling closed. Attempts/last attempt throttle it.
    topUpQty?: number;
    topUpAttempts?: number;
    lastTopUpAt?: number;
    // True when this slot's buy was given up for this cycle (margin, or retry cap). Blocks reopening the hedge.
    abandoned?: boolean;
    // True for the side opened by openOppositeSide (the hedge). Stays with the slot across its re-buys.
    hedge?: boolean;
    // Hedge trail exit (config hedgeTrailDistance). trail = persisted peak/armed state of the current cycle;
    // exitLimitPrice is set once the trail has fired and a limit exit is resting (undefined = nothing resting yet).
    trail?: { peak: number; armed: boolean };
    // Trail parameters fixed when this cycle's exit was set up (hedgeTrailDistance / ceil(slDistance/2) then). Their
    // presence is what makes the slot a trailing one, so a later config change cannot flip a live hedge between a
    // resting sell and the trail (double sell, or no sell at all).
    trailDistance?: number;
    trailTarget?: number;
    // Points the opposite (still open) leg sat below its entry when this hedge's buy started; the hedge target is half of it.
    hedgeAdverse?: number;
    // Epoch ms of our own last re-price cancel - the only window in which a cancellation notice is that cancel's echo.
    repriceCancelAt?: number;
    exitLimitPrice?: number;
    exitPlacedAt?: number;
    // In-memory only: a trail exit is being placed / re-priced right now (ticks must not start a second one).
    trailBusy?: boolean;
    // A re-buy after this side's exit sold out is a LIMIT buy of the SAME contract at the price it just sold at (its average
    // exit price), not a market buy of the current ATM. Set by onSlotSoldOut and kept until the re-buy fills or the slot ends,
    // so a retry of a re-buy that failed to place is a limit buy too. Never set on a first or hedge-opening buy.
    rebuyLimit?: { tsym: string; token: string; price: number };
    // The resting re-buy (phase 'resting'): its order ids (one per freeze-quantity chunk), the total quantity placed, and what has
    // filled so far (from fill notifications). Rests until it fills or the other side of the pair is no longer open.
    rebuy?: { orderIds: string[]; quantity: number; filledQty: number; filledValue: number };
    // In-memory only: the resting re-buy is being cancelled / settled right now (fill notifications are ignored meanwhile - the
    // settle reads the position back from the broker instead, so a fill is never counted twice).
    cancellingRebuy?: boolean;
    // In-memory only: Buy fills that arrive while the re-buy limit orders are still being placed (phase 'buying', `rebuy` not yet recorded).
    // They used to be dropped, leaving filled lots uncounted and unprotected; they are replayed once the re-buy is recorded.
    placingRebuy?: { tsym: string; fills: Trade[] };
}

interface PersistedState {
    positions: Partial<Record<BrokerName, BrokerPosition>>;
    // Day's realized P&L per pair broker, summed over every completed slot cycle today (maxProfit). Restored on
    // reconcile only when realizedDay is today.
    dayRealizedByBroker?: Partial<Record<BrokerName, number>>;
    // Brokers with a maxLossPerOrder-tripped order on realizedDay (derived from stoppedSlots; also what a state doc
    // written before per-order stops carries, where it means both sides). Second durable copy of the PnlStop latch:
    // reconcile re-trips these even if the strategyLatches read fails, so a restart can never re-enable a tripped broker.
    stoppedBrokers?: BrokerName[];
    // The exact orders (slot keys) whose maxLossPerOrder tripped on realizedDay. Authoritative when present.
    stoppedSlots?: string[];
    // Same as stoppedBrokers, for the maxProfit latch.
    profitStoppedBrokers?: BrokerName[];
    // Brokers latched by latchLiveRemainder on realizedDay.
    liveRemainderBrokers?: BrokerName[];
    // Rupees cut off each broker's investment cap by today's loss trips (cumulative), and the epoch ms at which a tripped broker's
    // loss lockout may be released (absent = locked for the day). Both only valid when realizedDay is today.
    cutsByBroker?: Partial<Record<BrokerName, number>>;
    lossCooldownUntil?: Partial<Record<BrokerName, number>>;
    // Max-profit lockout release (profitCooldownSeconds): when a profit-tripped broker may trade again, and the day P&L at the last release
    // (the profit target restarts from it). Both only valid when realizedDay is today.
    profitCooldownUntil?: Partial<Record<BrokerName, number>>;
    profitBaselineByBroker?: Partial<Record<BrokerName, number>>;
    profitFlatSince?: Partial<Record<BrokerName, number>>;
    realizedDay?: string;
}

function isSameCalendarDay(epochMs: number): boolean {
    const a = new Date(epochMs);
    const b = new Date();
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}


// A resting DAY-validity sell placed today is only still trustworthy as
// "resting" if today's market hasn't closed since it was placed - same
// calendar day alone isn't enough (a restart at, say, 20:00 the same day it
// was placed would otherwise wrongly treat an already-EOD-expired order as
// still resting). See reconcile()'s use of this below.
function isStillWithinSameTradingSession(epochMs: number): boolean {
    return isSameCalendarDay(epochMs) && !isPastMarketClose();
}

// One-shot large block order: buys a total quantity (config `quantity`,
// default 13975 = 215 lots x 65 - or -1, meaning "size it from maxInvestment
// instead of a fixed number": resolveChunkedBuyQuantity/
// resolveMaxInvestmentQuantity in orderProcess.ts/bookkeeping.ts compute the
// largest lot-aligned quantity that fits under `maxInvestment` once that
// broker's option premium is known) of a NIFTY option independently and in
// FULL on every configured broker (config `brokers: [kite, breeze]`,
// defaulting to kite) - not a split of one
// pooled quantity. One PCR-driven direction decision drives every broker's
// entry; each broker then runs its own entirely independent chunked
// buy -> immediate resting-limit exit -> fill-tracking lifecycle, tracked in
// `positions` (keyed by broker). The whole cycle only durably self-disables
// once EVERY configured broker's position has been fully sold - see
// updateTrade.
//
// Direction: if config `right` is 'call'/'put', use that fixed direction
// directly (no PCR check). If 'none' (default), PCR (put/call OI ratio)
// decides - reuses ContinuousStrategy's exact PCR>1-favors-PUT logic, but
// WITHOUT its PCR_RECHECK_MS/lastPcrCheckTime recheck-throttle, which exists
// there only because it re-evaluates repeatedly all day - this strategy
// fires at most once ever per arming, so a single direct fetch when the
// entry gate first clears is all that's needed. MomentumSignal (ANT
// depth-mode tbq/tsq order-book imbalance on the ATM CALL/PUT) always acts
// as an additional veto ahead of this - no config toggle, unlike
// ContinuousStrategy's optional momentumEnabled, since this strategy places
// a single large one-shot block order and the extra confirmation is worth
// always paying for. PCR still decides direction, but an ACTIVE
// disagreement from momentum blocks the entry for this tick (retried on the
// next one). Momentum unavailable/inconclusive never blocks by itself.
//
// NIFTY's exchange freeze quantity (1755, see NIFTY_FREEZE_QUANTITY in
// constants.ts) caps any single order - each broker's entry buy is placed
// via the shared, broker-agnostic buyChunked helper
// (src/processes/order/chunkedOrder.ts) through the IPC-exposed
// chunkedBuyIndex order-process handler, which splits into
// exchange-compliant chunks automatically and only returns once every chunk
// has filled. Each broker's exit sell is placed the same way via
// squareOffLimitChunked/chunkedSquareOffLimit, as soon as that broker's own
// buy resolves (see placeExitSell below) - as a resting LIMIT sell at that
// broker's own (entryAvg + targetPoints) price, NOT a market order. A blind
// market square-off is what caused the 2026-09-22 loss above (a single
// bad/stale tick falsely read as "target hit" sold straight into a loss,
// since a market order has no price floor); a resting LIMIT order can only
// ever fill at the target price or better, so that failure mode doesn't
// apply here regardless of when it's placed - there is deliberately no
// tick-based "confirm the target first" gate before placing it.
export default class BulkPcrStrategy extends Strategy {
    name = 'BulkPcrStrategy';

    // Outer one-shot reentrancy gate only - every broker's actual progress
    // lives in `positions`, keyed by broker, since brokers advance through
    // buying/selling/error/done entirely independently of each other.
    private phase: 'idle' | 'running' | 'done' = 'idle';
    // Keyed by slotKey: a non-pair broker's name, or <broker>_call / <broker>_put for a pair broker.
    private positions = new Map<string, BrokerPosition>();
    private momentum = new MomentumSignal();
    private gateLog = new GateLogger('[BulkPcrStrategy] gate:');
    private lastEntryAttemptTime = 0;
    // Most recent NIFTY tick seen by processNiftyQuote. enterOnBroker's one-shot retry reads
    // this (not the stale quote captured at the first attempt) so the direction and LTP it
    // re-resolves against are current.
    private lastNiftyQuote: NiftyQuote | null = null;

    // Each pair broker holds its own pair: one slot per option side (see slotKey). Entry, the
    // opposite-side opening and re-buys live in the methods further down.
    // Set once the EOD force-close has started - nothing new opens or re-buys after it.
    private eodDone = false;
    private writer = new SerialWriter('BulkPcrStrategy');
    // Day eodDone was set; it is a one-day latch, so a process left running overnight must clear it (see eodCheck).
    private eodDay = '';

    // Per-order loss stop (maxLossPerOrder). One PnlStop latch per order, i.e. per slot key (<broker>_call / <broker>_put),
    // each measured on its own open P&L: a call's loss is never offset by the put's gain. When an order breaches the cap
    // only THAT order is closed; its broker is locked out for the rest of the day (no new entries or re-buys, and
    // BulkPcrAutoStartStrategy skips it), while the other order keeps its resting exit. Worst case is cap x orders.
    // Cleared only by admin reset or the day rollover.
    private stops = new Map<string, PnlStop>();
    // Per-broker profit stop (maxProfit). Unlike the loss stop it is cumulative per broker for the whole day: the day's
    // realized P&L of every slot cycle plus what open slots have already sold (see dayPnl: open slots marked below entry hold it back). Reaching +maxProfit closes that
    // broker's open slots and locks it out for the rest of the day, exactly like a loss trip. Its own latch (scope
    // `<broker>:maxProfit`), so a loss trip and a profit trip never share a field.
    private profitStops = new Map<BrokerName, PnlStop>();
    // Day's realized P&L per pair broker over every completed slot cycle today - what maxProfit is measured against.
    // Survives a re-arm (reset({keepStops})) and is cleared only by an admin reset or the day rollover.
    private dayRealizedByBroker = new Map<BrokerName, number>();
    // Today's cumulative cut off each broker's investment cap (`lossInvestmentCut` per loss trip), and when each loss-tripped broker's
    // lockout may be released (`lossCooldownSeconds` after the trip). Durable in the state doc; cleared by the day rollover or an admin reset.
    private cutsByBroker = new Map<BrokerName, number>();
    private lossCooldownUntil = new Map<BrokerName, number>();
    private releaseTimers = new Map<BrokerName, NodeJS.Timeout>();
    // Max-profit counterpart (`profitCooldownSeconds`, default 0 = locked for the day): when each profit-tripped broker may trade again,
    // and the day P&L at its last release, which the profit stop is measured from afterwards so it does not trip again on the same profit.
    private profitCooldownUntil = new Map<BrokerName, number>();
    private profitBaselineByBroker = new Map<BrokerName, number>();
    private profitReleaseTimers = new Map<BrokerName, NodeJS.Timeout>();
    // settings.resetTripEnabled: since when each profit-tripped broker has been flat (durable), and the timer that checks it.
    private profitFlatSince = new Map<BrokerName, number>();
    private profitFlatTimers = new Map<BrokerName, NodeJS.Timeout>();
    // Last tick price per slot key, in memory only. Feeds the unrealized part of the stop check.
    private lastLtpByKey = new Map<string, number>();
    // Local day the stop accumulators belong to. A rollover clears them (see ensureToday).
    private statsDay = '';
    // Slots whose resting exit is being placed right now. closeBroker skips them; placeExitSellAtTargetPrice
    // closes the slot itself once placement returns, so a sell placed after the cancel cannot be left resting.
    // A counter, not a Set: two placements for one slot overlapping (an onOrderCancelled re-placement during an in-flight placement) must keep the
    // key present until BOTH finish, or closeBroker would run while the second is still placing.
    private placingKeys = new (class {
        private counts = new Map<string, number>();
        add(k: string): void { this.counts.set(k, (this.counts.get(k) ?? 0) + 1); }
        delete(k: string): void { const n = (this.counts.get(k) ?? 0) - 1; if (n > 0) this.counts.set(k, n); else this.counts.delete(k); }
        has(k: string): boolean { return (this.counts.get(k) ?? 0) > 0; }
    })();
    // True while reconcile() runs. A restored stop only blocks new buys after a restart (maxloss.md B3.7),
    // so the in-flight stop handling in placeExitSellAtTargetPrice is skipped then.
    private reconciling = false;
    // Brokers a restart found locked out for today that still hold slots: closed by runDeferredRestoreActions. Rebuilt by every reconcile from the
    // persisted latches and slots (not an operator control).
    private pendingLockout = new Set<BrokerName>();
    private deferredBusy = false;
    private lastDeferredAt = 0;

    receive(oldStats, newStats) {}

    // A lone slot (per pair broker) that falls this far below its entry opens that broker's opposite side.
    // Optional config key; defaults to 10 points.
    // Underlying this instance trades: config `index: SENSEX` (BFO options) or NIFTY (default).
    private index(): 'NIFTY' | 'SENSEX' {
        return this.cfg().index as 'NIFTY' | 'SENSEX'; // validated at config load (validateConfigFile)
    }

    private slDistance(): number {
        return this.cfg().slDistance;
    }

    // Config `driftCancelPoints` (default 10, 0 = off): how far price may run from a limit order of ours before the strategy acts. One key
    // for the one purpose: a chunked entry cancels its remaining chunks, a resting re-buy's limit is cancelled and, while the hedge is
    // still needed, re-placed at the new price (checkRebuyDrift).
    private driftCancelPoints(): number {
        const n = Number(this.cfg().driftCancelPoints ?? 10);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }

    // Hedge trail exit (docs/status/scope.md): config `hedgeTrailDistance` (points below the peak). Unset / 0 = off, and the hedge
    // keeps its fixed targetPoints resting sell exactly as before.
    private hedgeTrailDistance(): number {
        const n = Number(this.cfg().hedgeTrailDistance);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }

    // Config `hedgeTargetFraction` (default 0.5): the share of the opposite leg's loss a trailing hedge aims to win back.
    private hedgeTargetFraction(): number {
        const n = Number(this.cfg().hedgeTargetFraction);
        return Number.isFinite(n) && n > 0 ? n : 0.5;
    }

    // Target of a trailing hedge: hedgeTargetFraction (default half) of the points the opposite leg is below its entry, rounded up
    // (CE bought 100, at 90 -> 5; at 80 -> 10 with the default). Falls back to slDistance when that leg's price is unknown. It arms the trail.
    private hedgeTarget(pos?: BrokerPosition): number {
        const adverse = pos?.hedgeAdverse;
        return Math.ceil((adverse !== undefined && adverse > 0 ? adverse : this.slDistance()) * this.hedgeTargetFraction());
    }

    // How far the broker's other open leg is below its entry right now (0 when unknown or not below).
    private oppositeAdverse(pos: BrokerPosition): number {
        const other = this.slotsOf(pos.broker).find((p) => p.right !== pos.right && p.phase !== 'done' && p.heldToken);
        const ltp = other ? this.lastLtpByKey.get(this.keyOf(other)) : undefined;
        return other && ltp !== undefined ? Math.max(0, other.entryAvg - ltp) : 0;
    }

    // The slot's trail applies: a pair-broker hedge leg while hedgeTrailDistance is set.
    private isTrailSlot(pos: BrokerPosition): boolean {
        return pos.hedge === true && isPairBroker(pos.broker) && (pos.trailDistance ?? 0) > 0;
    }

    // Points above entry the slot's exit is anchored to: the trailing hedge's target, else the fixed targetPoints.
    private targetPointsFor(pos: BrokerPosition): number {
        return this.isTrailSlot(pos) ? pos.trailTarget ?? this.hedgeTarget(pos) : this.cfg().targetPoints;
    }

    // One TrailStop per slot (never shared), restored from the persisted peak the first time it is needed.
    private trails = new Map<string, TrailStop>();
    private lastTrailPersistAt = new Map<string, number>();
    private trailFor(pos: BrokerPosition): TrailStop {
        const key = this.keyOf(pos);
        let trail = this.trails.get(key);
        if (!trail) {
            trail = new TrailStop({ getTrailDistance: () => pos.trailDistance ?? 0, getActivation: () => pos.trailTarget ?? this.hedgeTarget(pos) });
            trail.restore(pos.trail);
            this.trails.set(key, trail);
        }
        return trail;
    }

    // Not configService.getStrategyConfig(type) - that returns only the FIRST
    // config.yml entry of this type, regardless of userId. config.yml can
    // configure multiple instances of this strategy under distinct userId
    // values, and each instance must read its OWN block, not silently inherit
    // whichever instance's block happens to be listed first. Same (cfg.userId
    // || type) === userId convention exitMonitor.ts's isSelfManagedTradeUser
    // and durablyDisable below already use for the identical type-vs-instance
    // distinction.
    private cfg() {
        return configService.getInstanceConfig('BulkPcrStrategy', this.userId);
    }

    // `brokers: [kite, breeze]` (new, multi-broker) takes priority when
    // present and non-empty; defaults to kite (the single `broker:` key is removed). Deduped and
    // lowercased so a config typo/duplicate can't silently double-run a
    // broker.
    private configuredBrokers(): BrokerName[] {
        return configuredBrokersOf(this.cfg());
    }

    // Throttled gate-visibility logging, same shape as ContinuousStrategy's
    // logGateOnce - low-value here since this strategy only ever transitions
    // through its phases once, but keeps the "why isn't it firing" question
    // answerable from orchestrator.log the same way as every other strategy.
    private logGateOnce(reason: string): void {
        this.gateLog.log(reason);
    }

    // Brokers where an entry stopped early and the cancel of its unfilled remainder FAILED: that remainder may still fill at the
    // broker with no exit on it. A latched broker takes no new entry, hedge or re-buy, the cycle is never judged complete, and
    // hasBrokerError() reports it. Durable (state doc) for the day like the loss lockouts and kept across a re-arm; cleared by an admin
    // reset or at the day rollover (an unfilled DAY order expires with its session) - a human should check the broker meanwhile.
    private liveRemainder = new Set<BrokerName>();

    // Public: BulkPcrAutoStartStrategy does not arm a latched broker.
    isLiveRemainderLatched(broker: string): boolean {
        return this.liveRemainder.has(broker as BrokerName);
    }

    private latchLiveRemainder(broker: BrokerName, what: string, bookedQty: number): void {
        this.ensureToday(); // stamp the latch with today's day (persisted as realizedDay)
        this.liveRemainder.add(broker);
        this.persistState();
        Log.log(`[BulkPcrStrategy] [${broker}] ALERT: the cancel of the unfilled remainder of the ${what} FAILED - it may still be resting live and fill later; the exit covers only the ${bookedQty} booked qty and this broker takes no new entry, hedge or re-buy until reviewed (admin reset)`);
    }

    // Persists one BrokerPosition per configured broker, keyed by broker -
    // lets reconcile() tell 'selling' (a limit-sell exit is already resting
    // at that broker - re-placing it on restart would risk a SECOND exit for
    // the same quantity) apart from 'error' (something failed and needs
    // manual review - re-placing an exit automatically on restart would be
    // just as wrong, whether the failure was a partial buy or a
    // partial/failed sell) on a PER-BROKER basis - one broker can be resting
    // fine while a different broker sits in 'error' needing manual review.
    // Fire-and-forget, same convention as bookkeeping's own Mongo writes
    // elsewhere.
    private persistState(): Promise<void> {
        const positions: Partial<Record<BrokerName, BrokerPosition>> = {};
        // squaringOff is in-memory only: persisted true would survive a crash mid-close and block updateTrade after restart.
        for (const [broker, pos] of this.positions) {
            const { squaringOff: _inFlight, trailBusy: _trailInFlight, cancellingRebuy: _cancelInFlight, placingRebuy: _placingRebuy, ...durable } = pos;
            positions[broker] = durable as BrokerPosition;
        }
        // Over EVERY pair broker, not only the configured ones: AutoStart narrows `brokers:` after a broker's lockout tripped, and a lockout
        // dropped from this document here was forgotten by a restart (the broker then traded again after its loss lock-out).
        const stoppedSlots = Array.from(PAIR_BROKERS).flatMap((b) => [slotKey(b, CALL), slotKey(b, PUT)]).filter((k) => this.stops.get(k)?.isLatched() === true);
        const stoppedBrokers = Array.from(PAIR_BROKERS).filter((b) => stoppedSlots.some((k) => brokerOfKey(k) === b));
        const profitStoppedBrokers = Array.from(PAIR_BROKERS).filter((b) => this.profitStops.get(b)?.isLatched() === true);
        // The document is snapshotted now; the writes themselves run strictly in call order (SerialWriter), so an
        // older snapshot can never land after a newer one.
        const doc = {
            userId: this.userId,
            positions,
            dayRealizedByBroker: Object.fromEntries(this.dayRealizedByBroker),
            stoppedBrokers,
            stoppedSlots,
            profitStoppedBrokers,
            liveRemainderBrokers: Array.from(this.liveRemainder),
            cutsByBroker: Object.fromEntries(this.cutsByBroker),
            lossCooldownUntil: Object.fromEntries(this.lossCooldownUntil),
            profitCooldownUntil: Object.fromEntries(this.profitCooldownUntil),
            profitBaselineByBroker: Object.fromEntries(this.profitBaselineByBroker),
            profitFlatSince: Object.fromEntries(this.profitFlatSince),
            realizedDay: this.statsDay,
        };
        return this.writer.enqueue(() => Mongo.getInstance()?.db.collection(STATE_COLLECTION).replaceOne({ userId: this.userId }, doc, { upsert: true }));
    }

    private async loadState(): Promise<PersistedState | null> {
        try {
            const doc = await Mongo.getInstance()?.db.collection(STATE_COLLECTION).findOne({ userId: this.userId });
            return doc ? normalizePersistedBrokers(doc as any) : null;
        } catch (e) {
            Log.log('[BulkPcrStrategy] loadState failed:', e);
            return null;
        }
    }

    // Rolls the stop accumulators over at the local day boundary. A long-running process would otherwise
    // carry yesterday's realized P&L and tripped latch into today (the latch itself is day-keyed in Mongo).
    private ensureToday(): void {
        const today = localDayKey();
        if (today === this.statsDay) return;
        this.statsDay = today;
        const hadLatch = this.liveRemainder.size > 0;
        if (hadLatch) Log.log(`[BulkPcrStrategy] day rolled over - clearing the possibly-live remainder latch for ${Array.from(this.liveRemainder).join(', ')} (a DAY order does not outlive its session)`);
        this.liveRemainder.clear(); // the latch is for the day, like the loss lockouts
        this.dayRealizedByBroker.clear();
        this.profitBaselineByBroker.clear();
        this.clearLossCooldowns();
        this.stops.clear();
        this.profitStops.clear();
        this.trails.clear();
        this.lastTrailPersistAt.clear();
        if (hadLatch) this.persistState(); // the state doc must not keep yesterday's latch
    }

    // The slot keys of every configured pair broker's two sides.
    private sideKeys(): string[] {
        return this.configuredBrokers().filter(isPairBroker).flatMap((b) => [slotKey(b, CALL), slotKey(b, PUT)]);
    }

    // maxLossPerDay (removed 2026-10-22), maxLoss and maxLossPerTrade (replaced by the per-order maxLossPerOrder) are
    // ignored, with a once-only warning, so the operator notices.
    private legacyLossKeyWarned = false;
    private warnIfLegacyLossKey(): void {
        const cfg = this.cfg();
        const legacyKey = cfg.maxLossPerDay != null ? 'maxLossPerDay' : cfg.maxLoss != null ? 'maxLoss' : cfg.maxLossPerTrade != null ? 'maxLossPerTrade' : null;
        if (legacyKey === null || this.legacyLossKeyWarned) return;
        this.legacyLossKeyWarned = true;
        Log.log(`[BulkPcrStrategy] WARN: config key ${legacyKey}=${JSON.stringify(cfg[legacyKey])} is REMOVED and ignored - the loss stop is now maxLossPerOrder (each order's own open loss; a breach closes that order and locks the broker out for the day). Rename/remove it in config.yml.`);
    }

    // maxLossPerOrder latch for one order (slot key).
    private stopFor(key: string): PnlStop {
        this.ensureToday();
        let stop = this.stops.get(key);
        if (!stop) {
            stop = new PnlStop({
                ownerType: 'BulkPcrStrategy',
                userId: this.userId,
                scope: key,
                kind: 'loss',
                getCapPct: () => this.cfg().maxLossPerOrder,
                // The configured cap, not the cut one: a loss-trip cut shrinks what may be bought, but the stop of the next order must not
                // tighten with it (live 2026-11-02: 10k -> 8k -> 6.4k -> 5.6k, later cycles stopped out sooner).
                getMaxInvestment: () => this.baseCap(brokerOfKey(key)),
            });
            this.stops.set(key, stop);
        }
        return stop;
    }

    // The broker's configured investment cap (config `maxInvestmentByBroker`; keys may use a broker alias such as zerodha).
    private baseCap(broker: BrokerName): number {
        return investmentForBroker(this.cfg(), broker);
    }

    // The cap in force today: the configured one less every loss-trip cut so far. The loss and profit percentages are taken of it.
    private effectiveCap(broker: BrokerName): number {
        return this.baseCap(broker) - (this.cutsByBroker.get(broker) ?? 0);
    }

    // Tells the order process this broker's current cap (it gates buys and sizes `quantity: -1` per broker). Fire-and-forget: the
    // strategy re-sends it on every restart (loadStopLatches).
    private pushCap(broker: BrokerName): void {
        OrderClient.getInstance().setBrokerInvestmentCap(this.userId, broker, this.effectiveCap(broker))
            .catch((e) => Log.log(`[BulkPcrStrategy] [${broker}] ALERT: could not push the investment cap ${this.effectiveCap(broker)} to the order process - it keeps enforcing the previous cap:`, e));
    }

    private clearLossCooldowns(): void {
        for (const t of this.releaseTimers.values()) clearTimeout(t);
        this.releaseTimers.clear();
        this.cutsByBroker.clear();
        this.lossCooldownUntil.clear();
        for (const t of this.profitReleaseTimers.values()) clearTimeout(t);
        this.profitReleaseTimers.clear();
        this.profitCooldownUntil.clear();
        for (const t of this.profitFlatTimers.values()) clearTimeout(t);
        this.profitFlatTimers.clear();
        this.profitFlatSince.clear();
    }

    // A broker's maxLossPerOrder just tripped (called once per broker per check): cut its cap and start the cooldown after which the
    // lockout is released (lossCooldownSeconds = 0: no release, locked for the day). Durable via the persistState that lockOutBroker does.
    private onLossTrip(broker: BrokerName): void {
        this.cutsByBroker.set(broker, (this.cutsByBroker.get(broker) ?? 0) + (Number(this.cfg().lossInvestmentCut) || 0)); // an absent key would make the cap NaN
        const cooldownMs = (Number(this.cfg().lossCooldownSeconds) || 0) * 1000; // absent/NaN = no cooldown, locked for the day (fail closed)
        Log.log(`[BulkPcrStrategy] [${broker}] loss trip: investment cap ${this.baseCap(broker)} cut to ${this.effectiveCap(broker)}${cooldownMs > 0 ? `, lockout released in ${cooldownMs / 1000}s` : ', locked out for the rest of the day (no cooldown)'}`);
        this.pushCap(broker);
        if (cooldownMs > 0) {
            this.lossCooldownUntil.set(broker, Date.now() + cooldownMs);
            this.scheduleRelease(broker);
        }
    }

    private scheduleRelease(broker: BrokerName, delayMs?: number): void {
        const until = this.lossCooldownUntil.get(broker);
        if (until === undefined) return;
        clearTimeout(this.releaseTimers.get(broker));
        const timer = setTimeout(() => { void this.maybeReleaseLoss(broker); }, delayMs ?? Math.max(0, until - Date.now()));
        timer.unref();
        this.releaseTimers.set(broker, timer);
    }

    // Anything of this broker still being opened or closed: releasing now would let a late buy keep its position (buyAndExit squares
    // off only while the broker is stopped) or leave the tripped order's close half done.
    private brokerBusy(broker: BrokerName): boolean {
        return this.slotsOf(broker).some((p) => p.squaringOff || this.placingKeys.has(this.keyOf(p))
            || p.phase === 'buying' || p.phase === 'pending' || p.phase === 'resting' || (p.phase === 'selling' && this.mustClose(p)));
    }

    // Releases a loss-tripped broker's lockout once its cooldown has elapsed. It stays locked for the day when maxProfit also tripped,
    // when the cut left no cap, or when the latch state is unreadable; it waits while the broker is still closing or a restart reconcile runs.
    private async maybeReleaseLoss(broker: BrokerName): Promise<void> {
        const until = this.lossCooldownUntil.get(broker);
        if (until === undefined || this.eodDone) return;
        if (Date.now() < until) { this.scheduleRelease(broker); return; }
        const keys = [slotKey(broker, CALL), slotKey(broker, PUT)];
        const giveUp = (why: string) => {
            Log.log(`[BulkPcrStrategy] [${broker}] loss lockout NOT released (${why}) - locked out for the rest of the day`);
            this.lossCooldownUntil.delete(broker);
            this.persistState();
        };
        if (this.profitStopFor(broker).isTripped()) {
            if (this.profitCooldownUntil.has(broker) || resetTripEnabled()) { this.scheduleRelease(broker, 5000); return; } // the profit lockout will release too: wait for it
            return giveUp('maxProfit also tripped');
        }
        if (!(this.effectiveCap(broker) > 0)) return giveUp(`investment cap is ${this.effectiveCap(broker)} after the cuts`);
        if (keys.some((k) => this.stopFor(k).isTripped() && !this.stopFor(k).isLatched())) return giveUp('lockout state unreadable');
        if (this.reconciling || this.brokerBusy(broker)) { this.scheduleRelease(broker, 5000); return; }
        this.lossCooldownUntil.delete(broker);
        for (const k of keys) await this.stopFor(k).release();
        await this.persistState();
        Log.log(`[BulkPcrStrategy] [${broker}] loss cooldown over - lockout released, investment cap ${this.effectiveCap(broker)}`);
    }

    // A broker's maxProfit just tripped (once per trip): start the cooldown after which the lockout is released and the profit target
    // restarts (profitCooldownSeconds = 0: no release, locked for the day). Durable via the persistState that lockOutBroker does.
    private onProfitTrip(broker: BrokerName): void {
        this.profitFlatSince.delete(broker);
        this.scheduleFlatRelease(broker);
        const cooldownMs = Number(this.cfg().profitCooldownSeconds ?? 0) * 1000;
        if (!(cooldownMs > 0)) return;
        this.profitCooldownUntil.set(broker, Date.now() + cooldownMs);
        Log.log(`[BulkPcrStrategy] [${broker}] profit trip: lockout released in ${cooldownMs / 1000}s once flat, the profit target then restarts from there`);
        this.scheduleProfitRelease(broker);
    }

    private scheduleProfitRelease(broker: BrokerName, delayMs?: number): void {
        const until = this.profitCooldownUntil.get(broker);
        if (until === undefined) return;
        clearTimeout(this.profitReleaseTimers.get(broker));
        const timer = setTimeout(() => { void this.maybeReleaseProfit(broker); }, delayMs ?? Math.max(0, until - Date.now()));
        timer.unref();
        this.profitReleaseTimers.set(broker, timer);
    }

    // Releases a profit-tripped broker's lockout once its cooldown has elapsed and it is flat. The profit stop is then measured from the
    // day P&L at this moment, so the profit that caused the lockout is not counted again. Waits while the broker is still closing or a
    // restart reconcile runs; a lockout that could not be read back stays locked for the day.
    private async maybeReleaseProfit(broker: BrokerName): Promise<void> {
        const until = this.profitCooldownUntil.get(broker);
        if (until === undefined || this.eodDone) return;
        if (resetTripEnabled()) { this.scheduleProfitRelease(broker, RESET_TRIP_POLL_MS); return; } // the 10-minutes-after-flat rule replaces the cooldown
        if (Date.now() < until) { this.scheduleProfitRelease(broker); return; }
        const stop = this.profitStopFor(broker);
        if (stop.isTripped() && !stop.isLatched()) {
            Log.log(`[BulkPcrStrategy] [${broker}] profit lockout NOT released (state unreadable) - locked out for the rest of the day`);
            this.profitCooldownUntil.delete(broker);
            this.persistState();
            return;
        }
        if (this.reconciling || this.brokerBusy(broker)) { this.scheduleProfitRelease(broker, 5000); return; }
        this.profitCooldownUntil.delete(broker);
        this.profitBaselineByBroker.set(broker, this.dayPnl(broker));
        await stop.release();
        await this.persistState();
        Log.log(`[BulkPcrStrategy] [${broker}] profit cooldown over - lockout released, the profit target restarts from day P&L ${Math.round(this.dayPnl(broker))}`);
    }

    // The timer of the automatic release (settings.resetTripEnabled, resetTrip.ts), running while a broker's profit latch is tripped.
    private scheduleFlatRelease(broker: BrokerName): void {
        clearTimeout(this.profitFlatTimers.get(broker));
        const timer = setTimeout(() => { void this.maybeReleaseFlatProfit(broker); }, RESET_TRIP_POLL_MS);
        timer.unref?.();
        this.profitFlatTimers.set(broker, timer);
    }

    // Releases a broker's profit latch once it has been flat (every slot done, nothing in flight or possibly live) for 10 minutes; the target then
    // restarts from the day P&L at that moment. Never while disabled, after EOD, during a reconcile or with an unreadable latch.
    private async maybeReleaseFlatProfit(broker: BrokerName): Promise<void> {
        const stop = this.profitStopFor(broker);
        if (!stop.isTripped()) return;
        if (!resetTripEnabled()) {
            if (this.profitFlatSince.delete(broker)) this.persistState();
            this.scheduleFlatRelease(broker);
            return;
        }
        if (!this.enabled || this.eodDone || isPastEodClose() || this.reconciling || !stop.isLatched()) { this.scheduleFlatRelease(broker); return; }
        const flat = !this.brokerBusy(broker) && !this.liveRemainder.has(broker) && this.slotsOf(broker).every((p) => p.phase === 'done');
        const before = this.profitFlatSince.get(broker);
        const step = stepResetTrip(flat, before);
        if (!step.due) {
            if (step.flatSince === undefined) this.profitFlatSince.delete(broker); else this.profitFlatSince.set(broker, step.flatSince);
            if (step.flatSince !== before) this.persistState();
            this.scheduleFlatRelease(broker);
            return;
        }
        this.profitFlatSince.delete(broker);
        clearTimeout(this.profitReleaseTimers.get(broker));
        this.profitCooldownUntil.delete(broker);
        this.profitBaselineByBroker.set(broker, this.dayPnl(broker));
        await stop.release();
        await this.persistState();
        Log.log(`[BulkPcrStrategy] [${broker}] ${RELEASE_MESSAGE} (day P&L so far ${Math.round(this.dayPnl(broker))})`);
    }

    // Either side of the broker has a tripped order stop.
    private lossTripped(broker: BrokerName): boolean {
        return [slotKey(broker, CALL), slotKey(broker, PUT)].some((k) => this.stopFor(k).isTripped());
    }

    // Slots a lockout closes: all of them for a maxProfit trip, otherwise only the orders whose own cap tripped.
    private mustClose(pos: BrokerPosition): boolean {
        if (this.profitStopFor(pos.broker).isTripped()) return true;
        return pos.right !== undefined && this.stopFor(this.keyOf(pos)).isTripped();
    }

    // maxProfit latch for one broker. Same owner/userId as the loss latch, distinct scope so the two never collide.
    private profitStopFor(broker: BrokerName): PnlStop {
        this.ensureToday();
        let stop = this.profitStops.get(broker);
        if (!stop) {
            stop = new PnlStop({
                ownerType: 'BulkPcrStrategy',
                userId: this.userId,
                scope: `${broker}:maxProfit`,
                kind: 'profit',
                getCapPct: () => this.cfg().maxProfit,
                getMaxInvestment: () => this.effectiveCap(broker),
            });
            this.profitStops.set(broker, stop);
        }
        return stop;
    }

    // Public: BulkPcrAutoStartStrategy skips a locked-out broker before arming it, and entries/re-buys skip it too.
    // Either the loss stop or the profit stop locks the broker out.
    isBrokerStopped(broker: string): boolean {
        if (!isPairBroker(broker as BrokerName)) return false;
        return this.lossTripped(broker as BrokerName) || this.profitStopFor(broker as BrokerName).isTripped();
    }

    // Restores today's lockouts for every configured pair broker. Called from reconcile() and by the auto-start before
    // it arms, so a restart never re-enables a locked-out broker. Two durable copies are consulted: the strategyLatches
    // doc (PnlStop) and this strategy's own state doc (stoppedBrokers). If neither can be read the broker stays
    // closed (fail-closed) until a later load succeeds.
    async loadStopLatches(): Promise<void> {
        this.warnIfLegacyLossKey();
        const persisted = await this.loadState();
        const stateDayIsToday = persisted?.realizedDay === localDayKey();
        // The realized P&L the stops are measured against (order for maxLossPerOrder, day for maxProfit). Restored here
        // rather than only in reconcile(), because the auto-start calls this before arming on a freshly started process.
        this.ensureToday();
        if (persisted?.realizedDay === this.statsDay) {
            // Only where memory has no entry yet: a live process's in-memory total is never older than a read made
            // while it was running, so it must not be overwritten by one.
            for (const [broker, pnl] of Object.entries(persisted.dayRealizedByBroker ?? {})) {
                if (Number.isFinite(Number(pnl)) && !this.dayRealizedByBroker.has(broker as BrokerName)) this.dayRealizedByBroker.set(broker as BrokerName, Number(pnl));
            }
        }
        if (stateDayIsToday) {
            for (const broker of persisted?.liveRemainderBrokers ?? []) {
                if (!this.liveRemainder.has(broker)) Log.log(`[BulkPcrStrategy] [${broker}] ALERT: restored a possibly-live entry remainder latch - no new entry, hedge or re-buy until an admin reset`);
                this.liveRemainder.add(broker);
            }
        }
        if (stateDayIsToday) {
            // Only where memory has no entry yet (as for dayRealizedByBroker): a live process is never older than a read made while it ran.
            for (const [broker, cut] of Object.entries(persisted?.cutsByBroker ?? {})) {
                if (!this.cutsByBroker.has(broker as BrokerName)) this.cutsByBroker.set(broker as BrokerName, Number(cut));
            }
            for (const [broker, until] of Object.entries(persisted?.lossCooldownUntil ?? {})) {
                if (!this.lossCooldownUntil.has(broker as BrokerName)) this.lossCooldownUntil.set(broker as BrokerName, Number(until));
            }
            for (const [broker, until] of Object.entries(persisted?.profitCooldownUntil ?? {})) {
                if (!this.profitCooldownUntil.has(broker as BrokerName)) this.profitCooldownUntil.set(broker as BrokerName, Number(until));
            }
            for (const [broker, base] of Object.entries(persisted?.profitBaselineByBroker ?? {})) {
                if (Number.isFinite(Number(base)) && !this.profitBaselineByBroker.has(broker as BrokerName)) this.profitBaselineByBroker.set(broker as BrokerName, Number(base));
            }
            for (const [broker, since] of Object.entries(persisted?.profitFlatSince ?? {})) {
                if (!this.profitFlatSince.has(broker as BrokerName)) this.profitFlatSince.set(broker as BrokerName, Number(since));
            }
        }
        for (const broker of PAIR_BROKERS) { // every pair broker: a broker AutoStart dropped from `brokers:` keeps today's lockout
            if (this.cutsByBroker.has(broker)) this.pushCap(broker);
            for (const side of [CALL, PUT]) {
                const key = slotKey(broker, side);
                const stop = this.stopFor(key);
                const latchReadOk = await stop.load();
                // A state doc written before per-order stops has no stoppedSlots: its broker lockout meant both orders.
                const fromStateDoc = persisted?.stoppedSlots ? persisted.stoppedSlots.includes(key) : persisted?.stoppedBrokers?.includes(broker) === true;
                if (stateDayIsToday && fromStateDoc) {
                    stop.markTripped();
                    Log.log(`[BulkPcrStrategy] [${key}] restored today's maxLossPerOrder lockout from the state doc - staying locked out`);
                }
                if (!latchReadOk && stop.isTripped() && !stop.isLatched()) {
                    Log.log(`[BulkPcrStrategy] [${key}] ALERT: lockout state unreadable - broker held closed until it can be read`);
                }
            }
            const profitStop = this.profitStopFor(broker);
            const profitLatchReadOk = await profitStop.load();
            if (stateDayIsToday && persisted?.profitStoppedBrokers?.includes(broker)) {
                profitStop.markTripped();
                Log.log(`[BulkPcrStrategy] [${broker}] restored today's maxProfit lockout from the state doc - staying locked out`);
            }
            if (!profitLatchReadOk && profitStop.isTripped() && !profitStop.isLatched()) {
                Log.log(`[BulkPcrStrategy] [${broker}] ALERT: profit lockout state unreadable - broker held closed until it can be read`);
            }
            if (profitStop.isTripped()) this.scheduleFlatRelease(broker);
        }
        // A restored cooldown: release now if it already elapsed (outside reconcile, so the auto-start sees the broker free), else wait it out.
        // During reconcile the release waits until the restored positions are in and the lockout has closed what it must.
        for (const broker of Array.from(this.lossCooldownUntil.keys())) {
            if (!this.reconciling && this.lossCooldownUntil.get(broker)! <= Date.now()) await this.maybeReleaseLoss(broker);
            else this.scheduleRelease(broker);
        }
        for (const broker of Array.from(this.profitCooldownUntil.keys())) {
            if (!this.reconciling && this.profitCooldownUntil.get(broker)! <= Date.now()) await this.maybeReleaseProfit(broker);
            else this.scheduleProfitRelease(broker);
        }
    }

    // Books one slot cycle's realized P&L against the broker's current trade (loss cap) and the day (profit cap).
    private bookRealized(broker: BrokerName, pnl: number): void {
        if (!isPairBroker(broker)) return;
        if (!Number.isFinite(pnl)) {
            Log.log(`[BulkPcrStrategy] [${broker}] ALERT: realized P&L is not a finite number (${pnl}) - NOT booked into the trade loss cap or the day's profit cap`);
            return;
        }
        this.ensureToday();
        this.dayRealizedByBroker.set(broker, (this.dayRealizedByBroker.get(broker) ?? 0) + pnl);
        this.persistState();
    }

    // Part of one broker's open selling slots that is already realized: what each slot has sold so far, against its
    // entry. Uses fill prices only, never a tick. Slots in 'error' are excluded: what they still hold is unknown (see
    // maxloss.md B3.2), so counting them could trip falsely.
    private soldPartPnl(broker: BrokerName): number {
        let total = 0;
        for (const pos of this.slotsOf(broker)) {
            if (pos.phase !== 'selling' || !pos.heldTsym) continue;
            total += pos.soldValue - pos.soldQty * pos.entryAvg;
        }
        return total;
    }

    // Unrealized part of one broker's open selling slots: the open quantity marked at its last tick. A slot with no tick
    // yet adds 0 - a price is never guessed. 'error' slots are excluded, as in soldPartPnl.
    private slotUnrealized(pos: BrokerPosition): number {
        if (pos.phase !== 'selling' || !pos.heldTsym) return 0;
        const ltp = this.lastLtpByKey.get(this.keyOf(pos));
        const open = pos.targetQuantity - pos.soldQty;
        return open > 0 && ltp !== undefined && Number.isFinite(ltp) && ltp > 0 ? (ltp - pos.entryAvg) * open : 0;
    }

    private unrealizedPnl(broker: BrokerName): number {
        return this.slotsOf(broker).reduce((total, pos) => total + this.slotUnrealized(pos), 0);
    }


    // The figure the profit cap is measured against: the day's realized P&L (every completed slot cycle plus what open
    // slots have already sold), but only while the open slots, marked at their last tick, would not pull it back under.
    // Tripping closes the broker's other open slots at limit, so the cap must hold with those closes included: the
    // smaller of realized and realized-plus-unrealized is returned, and a slot marked above its resting sell never
    // counts as profit.
    private dayPnl(broker: BrokerName): number {
        const realized = (this.dayRealizedByBroker.get(broker) ?? 0) + this.soldPartPnl(broker);
        return Math.min(realized, realized + this.unrealizedPnl(broker));
    }

    // Synchronous latch check for one broker, both caps. True only on the call that trips one of them, so the caller
    // starts the lockout exactly once. Nothing trips after EOD (the EOD close already covers every slot).
    private tripIfBreached(broker: BrokerName): boolean {
        if (!isPairBroker(broker) || this.eodDone) return false;
        // Every order is evaluated (no short-circuit): two orders can breach on the same tick and both must latch.
        let lossTripped = false;
        for (const pos of this.slotsOf(broker)) {
            if (pos.right === undefined) continue;
            if (this.stopFor(this.keyOf(pos)).evaluate(this.slotUnrealized(pos))) lossTripped = true;
        }
        if (lossTripped) this.onLossTrip(broker); // one cut and one cooldown per broker, even if both orders breached together
        const profitTripped = this.profitStopFor(broker).evaluate(this.dayPnl(broker) - (this.profitBaselineByBroker.get(broker) ?? 0));
        if (profitTripped) this.onProfitTrip(broker);
        return lossTripped || profitTripped;
    }

    // See file header for the momentum-veto rationale.
    private static readonly MOMENTUM_TIMEOUT_MS = 3000;

    private async resolveEntryRight(quote: NiftyQuote, configuredRight?: string): Promise<string | null> {
        if (configuredRight && configuredRight !== 'none') return configuredRight; // explicit direction - skip PCR entirely
        try {
            const pcr = await OrderClient.getInstance().getPCR(this.userId, this.index(), quote.ltp, this.index() === 'SENSEX' ? PCR_WINDOW_POINTS * 3 : PCR_WINDOW_POINTS);
            const pcrFavors = pcr > 1 ? PUT : CALL;
            Log.log(`[BulkPcrStrategy] PCR=${pcr.toFixed(3)} -> resolved direction ${pcrFavors}`);

            const momentumFavors = await this.momentum.getDirection(this, quote.ltp, BulkPcrStrategy.MOMENTUM_TIMEOUT_MS, this.index());
            if (momentumFavors != null && momentumFavors !== pcrFavors) {
                Log.log(`[BulkPcrStrategy] Momentum (${momentumFavors}) disagrees with PCR (${pcrFavors}) - blocking entry this window`);
                return null;
            }
            Log.log(`[BulkPcrStrategy] Momentum ${momentumFavors == null ? 'unavailable/inconclusive - PCR alone decides' : `(${momentumFavors}) agrees with PCR`}`);
            return pcrFavors;
        } catch (e) {
            Log.log('[BulkPcrStrategy] PCR check failed, blocking entry (fail-closed):', e);
            return null;
        }
    }

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        if (this.index() !== 'NIFTY') { await this.eodCheck(); return; } // SENSEX instance: entry runs off SENSEX ticks, but NIFTY ticks still drive the EOD check
        await this.processUnderlyingQuote(quote);
    }

    async processSensexQuote(quote: SensexQuote): Promise<void> {
        if (this.index() !== 'SENSEX') return;
        await this.processUnderlyingQuote(quote as unknown as NiftyQuote);
    }

    // Records an exit the reconcile found missing; the order itself is placed by runDeferredRestoreActions().
    private deferExit(key: string, quantity: number): void {
        const pos = this.positions.get(key);
        if (!pos || !(quantity > 0)) return;
        pos.deferredExitQty = quantity;
        this.persistState();
    }

    // The order work reconcile() found but must not do itself (user's rule, 2026-11-11: a reconcile never trades): closing a locked-out broker's
    // slots, cancelling a persisted resting re-buy, and (re)placing an exit sell that expired with the previous day's DAY order or was never placed.
    // Runs from the underlying tick, only for an enabled, loaded strategy (the dispatcher's gate) inside the trading window, never while a
    // reconcile runs and not after the EOD close started (eodCloseSlots / eodRetrySkippedSlots own the slots then). Before placing an exit it
    // re-reads the resting sells and the open quantity, so a survivor is adopted instead of doubled and the size never exceeds what is held.
    private async runDeferredRestoreActions(): Promise<void> {
        if (this.reconciling || this.deferredBusy || this.eodDone || isPastMarketClose() || !isWithinTradingWindow()) return;
        const any = this.pendingLockout.size > 0 || Array.from(this.positions.values()).some((p) => p.deferredSettle || (p.deferredExitQty ?? 0) > 0);
        if (!any) return;
        const now = Date.now();
        if (now - this.lastDeferredAt < DEFERRED_ACTION_THROTTLE_MS) return;
        this.lastDeferredAt = now;
        this.deferredBusy = true;
        try {
            for (const b of Array.from(this.pendingLockout)) {
                this.pendingLockout.delete(b);
                await this.lockOutBroker(b, 'restart found this broker locked out for today').catch((e) => Log.log(`[BulkPcrStrategy] [${b}] deferred lockout close failed:`, e));
            }
            for (const [key, pos] of Array.from(this.positions.entries())) {
                if (pos.deferredSettle) {
                    pos.deferredSettle = undefined;
                    this.persistState();
                    await this.settleRestingRebuy(pos).catch((e) => Log.log(`[BulkPcrStrategy] [${pos.broker}] deferred re-buy settle failed:`, e));
                    continue;
                }
                const wanted = pos.deferredExitQty ?? 0;
                if (!(wanted > 0) || this.placingKeys.has(key) || pos.squaringOff || !pos.heldTsym) continue;
                if (pos.phase !== 'selling' && pos.phase !== 'buying') { pos.deferredExitQty = undefined; this.persistState(); continue; }
                const pending = await OrderClient.getInstance().getPendingSells(this.userId, pos.broker, pos.heldTsym).catch((e) => {
                    Log.log(`[BulkPcrStrategy] [${pos.broker}] deferred exit for ${pos.heldTsym}: could not read resting sells (kept, retried):`, e);
                    return null;
                });
                if (!pending) continue; // unreadable is not "nothing resting": a second sell on top of a live one oversells
                const resting = pending.reduce((sum: number, o: { quantity: number }) => sum + o.quantity, 0);
                if (resting > 0) {
                    pos.deferredExitQty = undefined;
                    pos.phase = 'selling';
                    pos.targetQuantity = resting;
                    pos.soldQty = 0;
                    pos.soldValue = 0;
                    pos.sellPlacedAt = Date.now();
                    this.persistState();
                    this.watchSlot(pos);
                    Log.log(`[BulkPcrStrategy] [${pos.broker}] deferred exit for ${pos.heldTsym}: an exit sell (qty=${resting}) is already resting - resuming its fill watch instead of placing another`);
                    continue;
                }
                const open: any[] | null = await OrderClient.getInstance().getOpenTrades(this.userId).catch(() => null);
                if (!open) continue;
                const held = open.find((t: any) => t.broker === pos.broker && t.tsym === pos.heldTsym);
                pos.deferredExitQty = undefined;
                if (!held || !(Number(held.quantity) > 0)) {
                    pos.phase = 'done';
                    this.persistState();
                    Log.log(`[BulkPcrStrategy] [${pos.broker}] deferred exit for ${pos.heldTsym}: the position is no longer held - no exit placed, slot closed`);
                    continue;
                }
                const quantity = Math.min(wanted, Number(held.quantity));
                this.persistState();
                Log.log(`[BulkPcrStrategy] [${pos.broker}] deferred exit for ${pos.heldTsym}: placing the exit sell for ${quantity} (wanted ${wanted}, held ${held.quantity})`);
                if (pos.phase === 'selling') await this.placeExitSellAtTargetPrice(key, quantity, false);
                else await this.placeExitSell(key, quantity);
                this.finishIfFlat(); // a stop/EOD during the placement closed it at once: the cycle may now be over
            }
        } finally {
            this.deferredBusy = false;
        }
    }

    private async eodCheck(): Promise<void> {
        if (this.eodDone && this.eodDay !== localDayKey()) this.eodDone = false;
        if (!this.eodDone && this.pairSlots().length > 0) {
            // settings.eodCloseTime ('HH:mm') like every other strategy; this one's own default stays 15:15.
            if (isPastEodClose('15:15')) {
                this.eodDone = true;
                this.eodDay = localDayKey();
                Log.log('[BulkPcrStrategy] EOD cutoff reached - force-closing open pair slot(s)');
                await this.eodCloseSlots();
            }
        } else if (this.eodDone) {
            await this.eodRetrySkippedSlots();
        }
    }

    // eodCloseSlots skips a slot whose exit is being placed and relies on the placement's tail to close it; that tail
    // is itself skipped during a reconcile. Any slot still selling after the pass is closed here, on a later tick.
    private async eodRetrySkippedSlots(): Promise<void> {
        if (this.reconciling) return;
        let closed = false;
        for (const pos of this.pairSlots()) {
            if (pos.phase !== 'selling' || pos.squaringOff || pos.trailBusy || this.placingKeys.has(this.keyOf(pos))) continue;
            await this.eodSquareOff(pos);
            if (pos.phase !== 'selling') closed = true;
        }
        if (closed) {
            this.persistState();
            this.finishIfFlat();
        }
    }

    // A failed exit placement is left 'selling' once the EOD close is due: eodSquareOff cancels whatever chunks did
    // rest and squares off the unsold remainder, instead of carrying the position past the close in 'error'.
    private markPlacementFailed(pos: BrokerPosition): void {
        if (this.eodDone) return;
        pos.phase = 'error';
    }

    private async processUnderlyingQuote(quote: NiftyQuote): Promise<void> {
        this.lastNiftyQuote = quote;

        // EOD force-close of open pair slots - checked before the phase==='idle' gate below, since by
        // the time a slot exists the outer phase is already 'running' and would return first.
        // One-shot via eodDone; a NIFTY/SENSEX tick after 15:15 is frequent enough that no interval
        // poll is needed. Shared with the SENSEX-instance early-return path above (processNiftyQuote) -
        // found on review: this used to duplicate the cutoff check inline instead of calling eodCheck(),
        // which would have silently diverged the next time the cutoff changed in only one place.
        await this.eodCheck();
        await this.runDeferredRestoreActions();

        if (!this.enabled) { this.logGateOnce('disabled'); return; }
        if (!this.stateLoaded) { this.logGateOnce('state not reconciled yet'); return; } // a restart mid-cycle looks idle until reconcile restores the slots
        if (this.phase !== 'idle') { this.logGateOnce(`entry already in progress or done (phase=${this.phase})`); return; }
        if (!this.isTimeInRange()) { this.logGateOnce('outside time window'); return; }

        const now = Date.now();
        if (now - this.lastEntryAttemptTime < ENTRY_ATTEMPT_THROTTLE_MS) return; // see ENTRY_ATTEMPT_THROTTLE_MS comment
        this.lastEntryAttemptTime = now;

        this.logGateOnce('gates clear - attempting entry');

        // Reentrancy guard set synchronously here, BEFORE the PCR/momentum
        // resolution below awaits - resolveEntryRight makes async IPC calls,
        // and a second tick arriving during that gap would otherwise still
        // see phase='idle' (this used to be set only after the await, which
        // let concurrent ticks race past the idle-check together and each
        // launch their own chunkedBuyIndex call - observed live 2026-09-21,
        // caused multiple duplicate block buys before Breeze's own rate
        // limit accidentally capped the damage).
        this.phase = 'running';

        const cfg = this.cfg();
        const configuredRight = cfg.right && cfg.right !== 'none' ? cfg.right : undefined;
        const right = await this.resolveEntryRight(quote, configuredRight);
        if (right == null) { this.phase = 'idle'; return; } // retried on the next tick

        const quantity = cfg.quantity as number; // required by validateConfigFile; no default (a hidden one once bought ~215 lots)
        // A loss-stopped broker takes no new entry (maxloss.md B3.6).
        const brokers = this.configuredBrokers().filter((b) => !this.isBrokerStopped(b));
        if (brokers.length === 0) {
            this.logGateOnce('every configured broker is loss-stopped - not entering');
            this.phase = 'done';
            return;
        }
        Log.log(`[BulkPcrStrategy] Entering ${right} qty=${quantity} independently on: ${brokers.join(', ')}`);

        // allSettled, not all - one broker's entry failing must not abort a
        // different broker's already-in-flight buy. Each broker's own
        // success/failure is handled entirely inside enterOnBroker.
        await Promise.allSettled(brokers.map((broker) => this.enterOnBroker(broker, right, quantity, quote.ltp)));
    }

    // One broker's entire entry: buy the full configured quantity on this
    // broker only, then immediately place this broker's own resting exit
    // sell. Independent of every other broker's own enterOnBroker call -
    // failure here only marks THIS broker's position 'error', never touches
    // another broker's state.
    //
    // Note: bookkeeping's investment/lot caps (canPlaceOrder) are per-USER,
    // not per-broker, and this.userId is the same across every concurrent
    // call here - so with 2+ brokers configured, `maxInvestment` is a
    // COMBINED cap across all of them, not a per-broker one. Size it for the
    // full combined exposure, or a later broker's chunkedBuyIndex call can
    // legitimately get rejected on "max investment" purely because an
    // earlier one already reserved its own share of the same cap - this is
    // the capital gate working as designed, not a bug, but easy to be
    // surprised by if `maxInvestment` was only ever sized for one broker.
    // With `quantity: -1` this gets sharper: each broker's chunkedBuyIndex
    // independently computes "max quantity for the FULL maxInvestment" (see
    // bookkeeping.resolveMaxInvestmentQuantity), so 2+ concurrently-entering
    // brokers can together request well over maxInvestment before either's
    // fill lands and reduces the other's headroom - see that method's
    // comment. Only safe today because config.yml's `brokers` list is a
    // single entry.
    private async enterOnBroker(broker: BrokerName, right: string, quantity: number, niftyLtp: number, isRetry: boolean = false): Promise<void> {
        if (this.liveRemainder.has(broker)) {
            Log.log(`[BulkPcrStrategy] [${broker}] ${right} entry skipped: an earlier entry's unfilled remainder may still be live at this broker - manual review required`);
            return;
        }
        const key = slotKey(broker, right);
        this.positions.set(key, {
            broker,
            right: isPairBroker(broker) ? right : undefined,
            phase: 'buying',
            heldTsym: null,
            heldToken: null,
            entryAvg: 0,
            targetQuantity: 0,
            soldQty: 0,
            soldValue: 0,
        });

        try {
            const result = await OrderClient.getInstance().chunkedBuyIndex(this.userId, { right, quantity, niftyLtp, broker, driftCancelPoints: this.driftCancelPoints(), index: this.index() });
            const pos = this.positions.get(key)!;
            pos.heldTsym = result.tsym;
            pos.heldToken = feedTokenOf(result);
            pos.entryAvg = result.avgPrice;
            Log.log(`[BulkPcrStrategy] [${broker}] Entry complete: ${pos.heldTsym} qty=${result.quantity} avg=${pos.entryAvg}`);
            if (result.orderMayBeLive) this.latchLiveRemainder(broker, `${pos.heldTsym} entry`, result.quantity);
            pos.entryQuantity = result.quantity;
            await this.placeExitSell(key, result.quantity);
            this.finishIfFlat();
        } catch (e: any) {
            // Distinguish "nothing was bought" from a real broker-order-level problem, and
            // auto-retry only the former - a persistent/ambiguous failure still needs the same
            // manual review as before. Two safe-to-retry shapes seen live, both meaning no
            // broker order resulted in any fill at all:
            //  - sizing/pricing failed before any order was placed at all
            //    (resolveChunkedBuyQuantity, orderProcess.ts - this exact message, thrown
            //    BEFORE placeOrderWithPendingGuard ever runs) - live incident 2026-10-15, an
            //    ANT OHLC 429 outlasted the sizing quote's retry budget.
            //  - an order WAS placed but resolveUnconfirmedAntBuy (antExecutor.ts) cancelled it
            //    and confirmed via the trade book that it filled 0 - buyChunked (chunkedOrder.ts)
            //    wraps this as "failed after filling 0/<requested>" - live incident 2026-10-15,
            //    the 12:35 slot's order never got a fill before the order-notify AND REST-fallback
            //    polls both timed out, and was genuinely unfilled when cancelled.
            // Explicitly EXCLUDED: resolveUnconfirmedAntBuy's own ambiguous-outcome throws all
            // contain "fill status unresolved" (cancel failed, bracket/cover parent left
            // untouched, trade-book read failed, etc.) - those must stay a hard stop, and so must
            // any partial fill ("failed after filling N/<requested>" with N>0 - there's a real,
            // unmonitored position at stake then, not nothing). One retry only (isRetry).
            const message = typeof e?.message === 'string' ? e.message : '';
            const nothingWasBought = isNothingBought(e);
            if (nothingWasBought && MARGIN_SHORTFALL_REASON_PATTERN.test(message)) {
                // Deterministic: waiting 10s and re-sending the same order cannot succeed.
                Log.log(`[BulkPcrStrategy] [${broker}] ALERT: ${right} entry rejected for margin - not retrying: ${message.slice(0, 200)}`);
                const slot = this.positions.get(key);
                if (slot) { slot.phase = 'done'; slot.abandoned = true; }
                this.persistState();
                this.finishIfFlat();
                return;
            }
            if (nothingWasBought && !isRetry) {
                Log.log(`[BulkPcrStrategy] [${broker}] Chunked entry failed with nothing bought - retrying once in 10s: ${message || e}`);
                await sleep(10000);
                // A loss/profit lockout or the EOD close may have started during the wait: the retry must not buy into it. Nothing was bought, so the slot is simply done.
                if (this.eodDone || (isPairBroker(broker) && this.isBrokerStopped(broker))) {
                    Log.log(`[BulkPcrStrategy] [${broker}] Retry cancelled: the broker was stopped / EOD started during the 10s wait - nothing bought, slot done`);
                    const stoppedPos = this.positions.get(key);
                    if (stoppedPos) stoppedPos.phase = 'done';
                    this.persistState();
                    this.finishIfFlat();
                    return;
                }
                // The first attempt's PCR read and LTP are stale by now (the order-notify wait,
                // cancel and 10s sleep can be ~2 min). Re-resolve direction and use the latest
                // tick's LTP. Proceed with whatever direction is confirmed now, even if it
                // differs from the original - the first order was confirmed cancelled-unfilled,
                // so there is no position in the old direction to unwind.
                const latest = this.lastNiftyQuote;
                const retryRight = latest ? await this.resolveEntryRight(latest, this.cfg().right !== 'none' ? this.cfg().right : undefined) : null;
                if (latest == null || retryRight == null) {
                    Log.log(`[BulkPcrStrategy] [${broker}] Retry aborted: no confirmed direction on re-resolution - manual review required`);
                    const pos = this.positions.get(key);
                    if (pos) pos.phase = 'error';
                    this.persistState();
                    return;
                }
                if (retryRight !== right) {
                    Log.log(`[BulkPcrStrategy] [${broker}] Direction changed on retry: ${right} -> ${retryRight}`);
                }
                this.positions.delete(key);
                await this.enterOnBroker(broker, retryRight, quantity, latest.ltp, true);
                return;
            }
            if (nothingWasBought && isRetry) {
                // Both attempts were confirmed cancelled-unfilled: no position exists, so there is nothing to
                // review - mark this slot 'done' (a legitimate "finished, nothing held" terminal state, same
                // as the 'pending'->'done' EOD case below) instead of latching 'error' (which blocked every
                // later autostart slot until a manual reset, live 2026-10-19 SENSEX). Deliberately NOT deleted
                // from `this.positions` - allBrokersFinished() requires at least one slot per configured
                // broker to consider that broker finished; deleting it left that broker permanently
                // unaccounted for, so a different broker's later, perfectly normal completion could never
                // flip this.phase to 'done' either (found on review). finishIfFlat() reuses the exact same
                // "every configured broker finished" check the normal full-sell completion path uses -
                // BulkPcrAutoStartStrategy's target.reset() (called before every scheduled re-arm, and which
                // force-sets config `enabled: true` regardless) already makes durablyDisable()'s config
                // write here a non-issue for the next scheduled slot.
                Log.log(`[BulkPcrStrategy] [${broker}] Entry retry also filled nothing - no position, marking slot done: ${message}`);
                const slot = this.positions.get(key);
                if (slot) slot.phase = 'done';
                this.persistState();
                this.finishIfFlat();
                return;
            }
            Log.log(`[BulkPcrStrategy] [${broker}] Chunked entry failed - manual review required:`, e);
            const pos = this.positions.get(key);
            if (pos) pos.phase = 'error';
            this.persistState(); // so reconcile() on restart knows this broker needs manual review, not an auto-placed exit
        }
    }

    // Shared logic for placing a resting limit exit sell at a slot's target price. Factored out so
    // the first placement, a cancellation re-placement and a restart re-placement all use the same
    // price-rounding/chunking code. `key` is the slot's positions key (see slotKey).
    private async placeExitSellAtTargetPrice(key: string, quantity: number, resetProgress: boolean = true): Promise<void> {
        const pos = this.positions.get(key);
        if (!pos) return; // defensive - should always exist by the time this is called
        const broker = pos.broker;

        // entryAvg is a multi-chunk weighted average (buyChunked's
        // filledValue/filledQty) and essentially never lands on an exact
        // multiple of NFO's 0.05 tick size, so entryAvg + targetPoints must
        // be rounded before it's used as an order price - confirmed live
        // 2026-09-23: an unrounded price was REJECTED by Kite on all 8
        // resting sell chunks, leaving the full position with no exit order
        // at all. Same helper kiteExecutor.ts/antExecutor.ts already use
        // for this.
        if (resetProgress) {
            // First-time placement: reset progress counters
            pos.soldQty = 0;
            pos.soldValue = 0;
            pos.targetQuantity = quantity;
            // A new cycle starts its trail from scratch.
            pos.trail = undefined;
            pos.exitLimitPrice = undefined;
            pos.exitPlacedAt = undefined;
            pos.repriceCancelAt = undefined;
            this.trails.delete(key);
            this.lastTrailPersistAt.delete(key);
            const trailDistance = this.hedgeTrailDistance();
            pos.trailDistance = pos.hedge === true && trailDistance > 0 ? trailDistance : undefined;
            pos.trailTarget = pos.trailDistance ? this.hedgeTarget(pos) : undefined;
        }
        // A trail exit that already fired keeps its own limit on a re-placement; otherwise entry + target.
        const targetPrice = pos.exitLimitPrice ?? roundToTick(pos.entryAvg + this.targetPointsFor(pos));
        // Cancellation re-placement: keep soldQty/soldValue/targetQuantity untouched,
        // just re-place the chunk that was orphaned by cancellation

        if (!this.reconciling && ((isPairBroker(broker) && this.mustClose(pos)) || this.eodDone)) {
            // Stopped (or the EOD close already ran) while this buy was in flight: square the fill off instead of
            // resting a new sell - nothing else would ever close a position that completed after the 15:15 close.
            pos.phase = 'selling';
            await this.eodSquareOff(pos);
            return;
        }

        pos.phase = 'selling'; // synchronous, before any await
        pos.sellPlacedAt = Date.now();
        if (this.isTrailSlot(pos) && pos.exitLimitPrice === undefined) {
            // Trailing hedge: nothing rests. Reaching the target only arms the trail; the exit is a limit order placed
            // from the ticks (handleTrailTick), so just make sure the ticks arrive.
            Log.log(`[BulkPcrStrategy] [${broker}] ${pos.heldTsym} qty=${quantity} is a trailing hedge - no resting sell; trail arms at ${roundToTick(pos.entryAvg + this.targetPointsFor(pos))} and trails ${pos.trailDistance} points below the peak`);
            this.persistState();
            this.watchSlot(pos);
            return;
        }
        Log.log(`[BulkPcrStrategy] [${broker}] Placing resting limit sell for ${pos.heldTsym} qty=${quantity} @ ${targetPrice}`);
        this.persistState();

        this.placingKeys.add(key);
        try {
            // Resting LIMIT sell at the target price, not a market order -
            // either fills at (at least) the intended profit, or doesn't
            // fill at all if the market never actually gets there. See the
            // file header comment for why this replaced a blind market
            // square-off. Returns once the chunks are placed, not once
            // filled; completion is handled in updateTrade below as fills
            // arrive asynchronously.
            await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: pos.heldTsym!,
                instrumentId: pos.heldToken!,
                quantity,
                price: targetPrice,
                broker,
            });
            Log.log(`[BulkPcrStrategy] [${broker}] Limit sell chunks resting for ${pos.heldTsym} @ ${targetPrice} - waiting for fills`);
            // Watch the held token so its option ticks reach processOptionQuote - a pair slot needs
            // them for the slDistance check that opens the opposite side (tokenRouter only routes
            // ticks for watched/registered tokens).
            this.watchSlot(pos);
        } catch (e) {
            Log.log(`[BulkPcrStrategy] [${broker}] Chunked limit-sell placement failed - manual review required:`, e);
            this.markPlacementFailed(pos);
            this.persistState();
        } finally {
            this.placingKeys.delete(key);
        }
        // The stop may have tripped while this sell was being placed; closeBroker skipped this slot then,
        // so close it now that the resting sell is known. Never during a restart's reconcile (B3.7).
        if (!this.reconciling && isPairBroker(broker) && this.isBrokerStopped(broker)) {
            await this.closeBroker(broker);
        } else if (!this.reconciling && this.eodDone && pos.phase === 'selling' && !pos.squaringOff) {
            await this.eodSquareOff(pos); // the EOD close ran while this sell was being placed and skipped this slot
        }
    }

    // Trail check for one trailing hedge slot, on its own tick. Before the exit fires it feeds the TrailStop; once a
    // limit exit is resting it only watches for that limit being left behind by a fast fall (re-price).
    private async handleTrailTick(pos: BrokerPosition, ltp: number): Promise<void> {
        const key = this.keyOf(pos);
        if (pos.phase !== 'selling' || pos.squaringOff || pos.trailBusy || this.eodDone || this.placingKeys.has(key)) return;
        if (pos.exitLimitPrice !== undefined) {
            await this.maybeRepriceTrailExit(pos, ltp);
            return;
        }
        const trail = this.trailFor(pos);
        const decision = trail.onTick(pos.entryAvg, ltp);
        if (decision.action === 'hold') {
            if (decision.changed) {
                const wasArmed = pos.trail?.armed === true;
                pos.trail = trail.snapshot();
                const now = Date.now();
                // Arming is always durable; later peak moves at most once per throttle window.
                if (!wasArmed || now - (this.lastTrailPersistAt.get(key) ?? 0) >= TRAIL_PERSIST_THROTTLE_MS) {
                    this.lastTrailPersistAt.set(key, now);
                    if (!wasArmed) Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.heldTsym} reached the hedge target (entry ${pos.entryAvg}, ltp ${ltp}) - trail armed, no sell yet`);
                    this.persistState();
                }
            }
            return;
        }
        pos.trail = trail.snapshot();
        await this.fireTrailExit(pos, ltp, decision.peak, decision.exitLevel);
    }

    // The trail fired: rest a LIMIT sell for what is still open. Priced at the tick (marketable), never below the
    // entry, so a fast fall cannot leave it resting above the market, and the trail never sells at a loss.
    private async fireTrailExit(pos: BrokerPosition, ltp: number, peak: number, level: number): Promise<void> {
        const key = this.keyOf(pos);
        const remaining = pos.targetQuantity - pos.soldQty;
        if (!(remaining > 0)) return;
        const price = Math.max(roundToTick(ltp), roundToTick(pos.entryAvg));
        pos.trailBusy = true;
        this.placingKeys.add(key);
        pos.exitLimitPrice = price;
        pos.exitPlacedAt = Date.now();
        Log.log(`[BulkPcrStrategy] [${pos.broker}] TRAIL EXIT ${pos.heldTsym}: peak ${peak}, exit level ${level}, ltp ${ltp} - limit sell qty=${remaining} @ ${price}`);
        this.persistState();
        try {
            await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                tradingSymbol: pos.heldTsym!, instrumentId: pos.heldToken!, quantity: remaining, price, broker: pos.broker,
            });
        } catch (e) {
            Log.log(`[BulkPcrStrategy] [${pos.broker}] Trail limit-sell placement failed - manual review required:`, e);
            this.markPlacementFailed(pos);
            this.persistState();
        } finally {
            pos.trailBusy = false;
            this.placingKeys.delete(key);
        }
        await this.closeIfLockedAfterPlacement(pos);
    }

    // A stop or the EOD close may have run while an exit was being placed; closeBroker/eodCloseSlots skipped this slot then.
    private async closeIfLockedAfterPlacement(pos: BrokerPosition): Promise<void> {
        if (this.reconciling || pos.phase !== 'selling') return;
        if (this.eodDone) {
            if (!pos.squaringOff) await this.eodSquareOff(pos);
        } else if (isPairBroker(pos.broker) && this.isBrokerStopped(pos.broker)) {
            await this.closeBroker(pos.broker);
        }
    }

    // A limit exit left behind by a fast fall (the price is now under it) is cancelled and re-placed at the tick, after
    // a short wait, and never below the entry.
    private async maybeRepriceTrailExit(pos: BrokerPosition, ltp: number): Promise<void> {
        const current = pos.exitLimitPrice!;
        if (!(ltp < current)) return;
        if (Date.now() - (pos.exitPlacedAt ?? 0) < TRAIL_REPRICE_AFTER_MS) return;
        const price = roundToTick(ltp);
        if (!(price < current) || price < roundToTick(pos.entryAvg)) return;
        await this.repriceTrailExit(pos, price);
    }

    private async repriceTrailExit(pos: BrokerPosition, price: number): Promise<void> {
        const key = this.keyOf(pos);
        const tsym = pos.heldTsym!;
        const broker = pos.broker;
        const oldPrice = pos.exitLimitPrice!;
        // Held across the cancel: updateTrade ignores fills meanwhile and the cancel's own filledQty accounts for any
        // chunk that filled during it (same contract as eodSquareOff).
        pos.trailBusy = true;
        pos.squaringOff = true;
        this.placingKeys.add(key);
        let soldOut = false;
        try {
            let cancelResult: { filledQty: number; cancelFailed: boolean };
            try {
                cancelResult = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: tsym, broker });
            } catch (e) {
                cancelResult = { filledQty: 0, cancelFailed: true };
                Log.log(`[BulkPcrStrategy] [${broker}] trail re-price cancel request failed for ${tsym}:`, e);
            }
            pos.soldQty += cancelResult.filledQty;
            pos.soldValue += cancelResult.filledQty * oldPrice;
            pos.repriceCancelAt = Date.now();
            // The cancel's fills are booked above; from here fills belong to the NEW order (a marketable limit can fill
            // while it is still being placed), so updateTrade must count them again.
            pos.squaringOff = false;
            this.persistState();
            if (pos.soldQty >= pos.targetQuantity) {
                soldOut = true; // everything filled before/while the cancel went through: the cycle is complete
            } else if (cancelResult.cancelFailed) {
                pos.phase = 'error';
                Log.log(`[BulkPcrStrategy] [${broker}] ALERT: trail exit re-price of ${tsym} aborted, resting sell cancel failed - manual review required`);
                this.persistState();
            } else {
                const remaining = pos.targetQuantity - pos.soldQty;
                pos.exitLimitPrice = price;
                pos.exitPlacedAt = Date.now();
                Log.log(`[BulkPcrStrategy] [${broker}] TRAIL RE-PRICE ${tsym}: ltp fell through the limit @ ${oldPrice} - limit sell qty=${remaining} @ ${price}`);
                this.persistState();
                try {
                    await OrderClient.getInstance().chunkedSquareOffLimit(this.userId, {
                        tradingSymbol: tsym, instrumentId: pos.heldToken!, quantity: remaining, price, broker,
                    });
                } catch (e) {
                    Log.log(`[BulkPcrStrategy] [${broker}] Trail re-price placement failed - manual review required:`, e);
                    this.markPlacementFailed(pos);
                    this.persistState();
                }
            }
        } finally {
            pos.squaringOff = false;
            pos.trailBusy = false;
            this.placingKeys.delete(key);
        }
        if (soldOut) {
            Log.log(`[BulkPcrStrategy] [${broker}] Exit complete: ${tsym} qty=${pos.soldQty} (filled during the trail re-price)`);
            this.onSlotSoldOut(pos);
            return;
        }
        await this.closeIfLockedAfterPlacement(pos);
    }

    // Places a slot's resting LIMIT exit sell once its full bought quantity is confirmed. Called from
    // enterOnBroker, buyAndExit, and reconcile() when a restart lands between "buy filled" and "sell placed".
    private async placeExitSell(key: string, quantity: number): Promise<void> {
        await this.placeExitSellAtTargetPrice(key, quantity, true);
    }

    // Momentum-only tick consumer PLUS every pair slot's own token - a pair slot is ticked
    // so processOptionQuote can observe the slDistance adverse move that opens its opposite side.
    canHandleOptionQuote(quote: OptionQuote): boolean {
        const token = String(quote.token);
        if (this.momentum.isTracking(token)) return true;
        return this.pairSlots().some((p) => p.heldToken === token && p.phase !== 'done');
    }

    // The opposite-direction pair (see the file header), run independently by each pair broker:
    // at most one slot per side per broker. A lone slot that falls slDistance below its entry opens
    // that broker's opposite side, once. From then on each side re-buys its own side the moment its
    // +2 sell fills, while the other side is still active - so each broker never has more than two
    // open trades, one per direction. All brokers hold the same ATM token, so one tick is offered
    // to every matching slot.
    async processOptionQuote(quote: OptionQuote): Promise<void> {
        const token = String(quote.token);
        if (this.momentum.isTracking(token)) {
            this.momentum.onTick(quote);
            return;
        }
        if (this.eodDone) return;
        // A resting re-buy limit watches its own contract's price for drift away from the limit.
        if (quote.ltp > 0 && Number.isFinite(quote.ltp)) {
            for (const slot of this.pairSlots().filter((p) => p.heldToken === token && p.phase === 'resting' && !p.cancellingRebuy)) {
                await this.checkRebuyDrift(slot, quote.ltp);
            }
        }
        const matches = this.pairSlots().filter((p) => p.heldToken === token && p.phase === 'selling');
        if (matches.length === 0) return;

        // A tick without a usable price (undefined/NaN/0, e.g. a depth-only tick) must never reach the hedge
        // trigger below: `undefined > x` and `0 > x` are both false, which would read as "far below entry".
        if (!(quote.ltp > 0 && Number.isFinite(quote.ltp))) return;
        for (const slot of matches) this.lastLtpByKey.set(this.keyOf(slot), quote.ltp);
        // Stop check before any hedge logic, so a broker tripped by this tick never opens its opposite side.
        const tripped = Array.from(new Set(matches.map((m) => m.broker))).filter((b) => this.tripIfBreached(b));
        await Promise.all(tripped.map((b) => this.lockOutBroker(b, 'maxLossPerOrder or maxProfit breached on a tick')));

        this.retryPendingRebuys();
        this.maybeTopUpHedges();

        // Trailing hedges run on their own ticks, whether or not their broker is stopped (a surviving leg still exits).
        for (const slot of matches) {
            if (this.isTrailSlot(slot)) await this.handleTrailTick(slot, quote.ltp);
        }

        for (const slot of matches) {
            if (this.isBrokerStopped(slot.broker)) continue;
            if (this.slotsOf(slot.broker).some((p) => p.abandoned)) continue; // hedge given up this cycle
            // Once both sides of this broker exist its pair is complete - this tick does nothing more
            // for it. A 'done' side (already fully sold out, e.g. from an earlier cycle) doesn't count
            // as "existing" here - same convention onSlotSoldOut's sibling check and canHandleOptionQuote
            // already use (phase !== 'done') - found live 2026-10-21: a stale 'done' PE record from a prior
            // cycle was otherwise permanently counted as a second active side, blocking this lone CE
            // slot from ever opening its hedge no matter how far price moved.
            if (this.slotsOf(slot.broker).filter((p) => p.phase !== 'done').length !== 1) continue;
            const hedgeBy = this.hedgeRule(slot, quote.ltp);
            if (!hedgeBy) continue;
            await this.openOppositeSide(slot, hedgeBy);
        }
    }

    private pairSlots(): BrokerPosition[] {
        return Array.from(this.positions.values()).filter((p) => isPairBroker(p.broker));
    }

    private slotsOf(broker: BrokerName): BrokerPosition[] {
        return this.pairSlots().filter((p) => p.broker === broker);
    }

    // Fills arrive by tsym for a pair broker (two sides can both be open), and by broker name for
    // every other broker - whose single position is keyed by that name.
    private slotFor(broker: BrokerName, tsym: string): BrokerPosition | undefined {
        if (!isPairBroker(broker)) return this.positions.get(broker);
        return this.slotsOf(broker).find((p) => p.heldTsym === tsym);
    }

    private keyOf(pos: BrokerPosition): string {
        return slotKey(pos.broker, pos.right);
    }

    // Starts tick routing for a slot's held token. Idempotent (tokenRouter refcounts per strategy).
    // Pair brokers only: a non-pair slot is never ticked by its held token.
    private watchSlot(pos: BrokerPosition): void {
        if (!isPairBroker(pos.broker) || !pos.heldToken) return;
        watchTokenOnSource('ant', pos.heldToken, this, exchangeForTsym(pos.heldTsym));
    }

    // Stops tick routing for a slot's held token - but only if no other pair slot still holds the
    // same token (brokers share one ATM contract, so unwatching it for one slot would silently
    // starve the others of their adverse-move ticks).
    private unwatchSlot(pos: BrokerPosition, exceptKey?: string): void {
        if (!isPairBroker(pos.broker) || !pos.heldToken) return;
        const stillHeld = Array.from(this.positions.entries()).some(([k, p]) =>
            k !== exceptKey && p !== pos && isPairBroker(p.broker) && p.phase !== 'done' && p.heldToken === pos.heldToken
        );
        if (stillHeld) return;
        unwatchTokenOnSource('ant', pos.heldToken, this, exchangeForTsym(pos.heldTsym));
    }

    // The order's loss stop in rupees (maxLossPerOrder % of the broker's cap in force), or null when the stop is off.
    private lossStopRupees(broker: BrokerName): number | null {
        const pct = toPercentNumber(this.cfg().maxLossPerOrder);
        const cap = this.baseCap(broker); // the configured cap: see stopFor
        return pct !== null && pct > 0 && cap > 0 ? (pct / 100) * cap : null;
    }

    // Why the opposite side should open now, or null. Two rules, either one is enough:
    //  - points: the slot is slDistance below its entry (the original rule);
    //  - rupees: its open loss reached hedgeAtPercentOfStop % of its own rupee loss stop. The stop is in rupees but the hedge was
    //    only in points, and with quantity sized as cap / premium the stop works out to about 10% of the premium in points (9 at a
    //    91 premium), so below ~100 the stop always fired before a 10-point hedge could open (live 2026-10-29).
    private hedgeRule(slot: BrokerPosition, ltp: number): 'points' | 'rupees' | null {
        if (ltp <= slot.entryAvg - this.slDistance()) return 'points';
        const pct = Number(this.cfg().hedgeAtPercentOfStop ?? 50);
        const stop = this.lossStopRupees(slot.broker);
        if (!(pct > 0) || stop === null) return null;
        return this.slotUnrealized(slot) <= -(pct / 100) * stop ? 'rupees' : null;
    }

    // Opens the opposite side against a lone slot that moved slDistance against its entry. Sized to
    // the lone slot's still-open quantity. The lone slot's own +2 sell is never cancelled.
    private async openOppositeSide(slot: BrokerPosition, rule: 'points' | 'rupees' = 'points'): Promise<void> {
        if (this.isBrokerStopped(slot.broker)) return;
        if (this.liveRemainder.has(slot.broker)) return; // a possibly-live remainder is already outstanding on this broker
        const right = slot.right === CALL ? PUT : CALL;
        const remaining = slot.targetQuantity - slot.soldQty;
        if (remaining <= 0) return;
        const key = slotKey(slot.broker, right);
        // Registered as 'buying' synchronously, before any await - a second tick for the same
        // adverse move then sees two slots and does nothing.
        this.positions.set(key, {
            broker: slot.broker, right, phase: 'buying', heldTsym: null, heldToken: null,
            entryAvg: 0, targetQuantity: 0, soldQty: 0, soldValue: 0, entryQuantity: remaining, hedge: true,
        });
        const stopRupees = this.lossStopRupees(slot.broker);
        Log.log(`[BulkPcrStrategy] [${slot.broker}] ${slot.heldTsym} ${rule === 'points' ? `is ${this.slDistance()} points below its entry ${slot.entryAvg}` : `open loss ${Math.round(-this.slotUnrealized(slot))} reached hedgeAtPercentOfStop=${this.cfg().hedgeAtPercentOfStop ?? 50}% of its ${Math.round(stopRupees ?? 0)} stop (entry ${slot.entryAvg})`} - opening ${right} qty=${remaining} against it`);
        await this.buyAndExit(key);
    }

    // Buys one pair-broker side and rests its +2 exit. Used for the opposite-side opening, for a
    // re-buy after a +2 fill, and for retries of either. 'buying' is set synchronously before any
    // await (the callers rely on it to block a duplicate buy for the same side).
    private async buyAndExit(key: string): Promise<void> {
        const pos = this.positions.get(key);
        if (!pos || !pos.right || !(pos.entryQuantity && pos.entryQuantity > 0)) return;
        if (this.liveRemainder.has(pos.broker)) {
            Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.right} re-buy skipped: an earlier entry's unfilled remainder may still be live at the broker - manual review required`);
            // A side still waiting to re-buy would otherwise be retried (and skipped) on every tick: it holds nothing, so it ends here.
            if (pos.phase === 'pending') {
                this.abandonBuy(pos, 'a possibly-live remainder is outstanding on this broker');
                this.persistState();
            }
            return;
        }

        if (this.isBrokerStopped(pos.broker)) {
            // Stopped before this buy started: nothing is bought, so the side simply ends.
            pos.phase = 'done';
            this.persistState();
            this.finishIfFlat();
            return;
        }

        if (pos.rebuyLimit) {
            await this.placeRestingRebuy(key);
            return;
        }

        const niftyLtp = this.lastNiftyQuote?.ltp ?? 0;
        if (!(niftyLtp > 0)) {
            pos.phase = 'pending';
            this.persistState();
            this.logGateOnce(`[${pos.broker}] ${pos.right} buy: no NIFTY price yet - waiting for the next tick`);
            return;
        }

        pos.phase = 'buying';
        pos.lastBuyAttemptAt = Date.now();
        if (pos.hedge === true) pos.hedgeAdverse = this.oppositeAdverse(pos) || pos.hedgeAdverse;
        this.persistState();
        try {
            // Same chunked buy the root entry uses: splits above the exchange freeze quantity and
            // returns only once every chunk has filled.
            const result = await OrderClient.getInstance().chunkedBuyIndex(this.userId, {
                right: pos.right, quantity: pos.entryQuantity, niftyLtp, broker: pos.broker, index: this.index(),
                driftCancelPoints: this.driftCancelPoints(),
                // The opposite-side hedge may take the broker over its cap (the root already cost most of it): the hedge is what limits the loss.
                ...(pos.hedge === true ? { hedgeRebuy: true } : {}),
            });
            // Re-buy rolled to a new contract: stop watching the old token (if no other slot still
            // holds it). Exchange is the OLD heldTsym's, which the unwatch needs.
            const oldToken = pos.heldToken;
            if (oldToken && oldToken !== feedTokenOf(result)) this.unwatchSlot({ ...pos, heldToken: oldToken }, key);
            pos.heldTsym = result.tsym;
            pos.heldToken = feedTokenOf(result);
            pos.entryAvg = result.avgPrice;
            pos.buyAttempts = 0;
            Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.right} entry complete: ${pos.heldTsym} qty=${result.quantity} avg=${pos.entryAvg}`);
            if (result.orderMayBeLive) this.latchLiveRemainder(pos.broker, `${pos.heldTsym} re-buy`, result.quantity);
            if (this.eodDone || this.mustClose(pos)) {
                // EOD or the loss stop started while this buy was in flight - square it off now, don't rest a sell.
                pos.targetQuantity = result.quantity;
                pos.soldQty = 0;
                pos.soldValue = 0;
                pos.phase = 'selling';
                await this.eodSquareOff(pos);
            } else {
                await this.placeExitSell(key, result.quantity);
            }
        } catch (e: any) {
            const message = typeof e?.message === 'string' ? e.message : String(e);
            if (isNothingBought(e)) {
                this.onBuyNotFilled(pos, message);
            } else {
                pos.phase = 'error';
                this.latchLiveRemainder(pos.broker, `${pos.right} re-buy (outcome unconfirmed)`, 0);
                Log.log(`[BulkPcrStrategy] [${pos.broker}] ALERT: ${pos.right} buy outcome unconfirmed or partially filled - position may be LIVE and UNPROTECTED, manual review required: ${message}`);
            }
        }
        this.persistState();
        this.finishIfFlat();
    }

    // True while a side holds a position (or its first buy is still being market-filled): the other side of the pair may keep
    // re-buying against it. A side that is only RESTING a re-buy limit holds nothing, so it does not count.
    private holdsOrIsBuying(pos: BrokerPosition): boolean {
        return pos.phase === 'selling' || (pos.phase === 'buying' && !pos.rebuyLimit);
    }

    // Rests the re-buy: a LIMIT buy of the same contract at pos.rebuyLimit.price for pos.entryQuantity, split into freeze-quantity
    // chunks (one order each). Returns once the orders are placed; the fills arrive later through updateTrade -> onRebuyFill.
    // It rests until it fills, or the other side of the pair is no longer open (settleRestingRebuy), or the broker is stopped / EOD.
    // `carry` (a drift re-place): quantity already bought by the cancelled limit; only `entryQuantity - carry.filledQty` is placed again.
    private async placeRestingRebuy(key: string, carry?: { filledQty: number; filledValue: number }): Promise<void> {
        const pos = this.positions.get(key);
        if (!pos || !pos.rebuyLimit || !(pos.entryQuantity && pos.entryQuantity > 0)) return;
        const carriedQty = carry?.filledQty ?? 0;
        const carriedValue = carry?.filledValue ?? 0;
        const toPlace = pos.entryQuantity - carriedQty;
        // What was already bought is exited as a normal position if the rest cannot be (re)placed.
        const exitCarried = async () => this.completeRebuy(pos, carriedQty, carriedValue / carriedQty);
        const { tsym, token, price } = pos.rebuyLimit;
        const broker = pos.broker;
        const sibling = this.slotsOf(broker).find((p) => p.right !== pos.right);
        if (!sibling || !this.holdsOrIsBuying(sibling)) {
            // The other side closed before this (re)try: nothing to hedge against, so the side simply ends.
            if (carriedQty > 0) { await exitCarried(); return; }
            pos.rebuyLimit = undefined;
            pos.phase = 'done';
            this.persistState();
            this.finishIfFlat();
            return;
        }
        pos.phase = 'buying';
        pos.lastBuyAttemptAt = Date.now();
        pos.placingRebuy = { tsym, fills: [] };
        this.persistState();
        const exchange = exchangeForTsym(tsym);
        const chunks = splitIntoFreezeQtyChunks(toPlace, exchange === 'BFO' ? SENSEX_FREEZE_QUANTITY : NIFTY_FREEZE_QUANTITY);
        const orderIds: string[] = [];
        let placedQty = 0;
        let failure: any;
        for (let i = 0; i < chunks.length; i++) {
            if (i > 0) await sleep(1000); // order-rate spacing, same reason as the order process's chunk throttle
            try {
                const { orderId } = await OrderClient.getInstance().placeLimitBuyBare(this.userId, tsym, token, chunks[i], price, exchange, broker, { hedgeRebuy: true });
                orderIds.push(orderId);
                placedQty += chunks[i];
            } catch (e) {
                failure = e;
                break;
            }
        }
        if (orderIds.length === 0) {
            const message = typeof failure?.message === 'string' ? failure.message : String(failure);
            // This attempt placed no order, so a Buy fill buffered while placing belongs to something else (an earlier cancelled limit, a manual
            // buy): never replay it into a re-buy that does not exist, and never drop it silently either.
            const strayFills = pos.placingRebuy?.fills ?? [];
            pos.placingRebuy = undefined;
            for (const f of strayFills) Log.log(`[BulkPcrStrategy] [${broker}] ALERT: ${pos.right} Buy fill ${f.tsym} qty=${f.quantity} @ ${f.price} arrived while the re-buy limit was being placed, but the placement placed no order - not attributed to this re-buy, manual review required`);
            if (carriedQty > 0) {
                Log.log(`[BulkPcrStrategy] [${broker}] ALERT: ${pos.right} re-buy re-place @ ${price} failed (${message}) - exiting the ${carriedQty} already bought`);
                await exitCarried();
                return;
            }
            if (isNothingBought(failure)) {
                this.onBuyNotFilled(pos, message);
            } else {
                pos.phase = 'error';
                this.latchLiveRemainder(broker, `${pos.right} re-buy limit (placement outcome unconfirmed)`, 0); // keeps recoverFlatErrors from clearing a slot whose order may still fill
                Log.log(`[BulkPcrStrategy] [${broker}] ALERT: ${pos.right} re-buy limit placement outcome unconfirmed - an order may be LIVE, manual review required: ${message}`);
            }
            this.persistState();
            this.finishIfFlat();
            return;
        }
        if (failure) {
            // Chunks 1..i are resting; the rest was not placed. The resting part is kept as the re-buy (smaller than asked).
            Log.log(`[BulkPcrStrategy] [${broker}] ALERT: ${pos.right} re-buy limit placed only ${placedQty}/${toPlace} (${orderIds.length}/${chunks.length} orders) - keeping the placed part: ${failure?.message ?? failure}`);
        }
        pos.buyAttempts = 0;
        pos.rebuy = { orderIds, quantity: carriedQty + placedQty, filledQty: carriedQty, filledValue: carriedValue };
        pos.phase = 'resting';
        const earlyFills = pos.placingRebuy?.fills ?? [];
        pos.placingRebuy = undefined;
        for (const f of earlyFills) await this.onRebuyFill(f, pos); // fills that landed while the chunks were still being placed
        if (pos.phase !== 'resting') return; // the early fills completed the re-buy
        this.watchSlot(pos); // its ticks drive checkRebuyDrift (idempotent: the contract is usually still watched from the sold cycle)
        Log.log(`[BulkPcrStrategy] [${broker}] ${tsym} re-buy limit resting: qty=${placedQty} @ ${price} (${orderIds.length} order(s))${carriedQty > 0 ? `, ${carriedQty} already bought` : ''}`);
        this.persistState();
        // The other side may have closed, or a stop / EOD may have started, while the orders were being placed.
        const stillHedged = this.slotsOf(broker).some((p) => p !== pos && this.holdsOrIsBuying(p));
        if (this.eodDone || this.mustClose(pos) || this.isBrokerStopped(broker) || !stillHedged) {
            await this.settleRestingRebuy(pos);
        }
    }

    // A buy fill for a resting re-buy (any chunk, possibly partial). Complete once the whole placed quantity has filled.
    private async onRebuyFill(trade: Trade, pos: BrokerPosition): Promise<void> {
        const rebuy = pos.rebuy;
        if (pos.phase !== 'resting' || !rebuy || pos.cancellingRebuy || trade.tsym !== pos.rebuyLimit?.tsym) return;
        rebuy.filledQty += trade.quantity;
        rebuy.filledValue += trade.quantity * trade.price;
        Log.log(`[BulkPcrStrategy] [${pos.broker}] Re-buy fill: ${trade.tsym} qty=${trade.quantity} @ ${trade.price} (bought ${rebuy.filledQty}/${rebuy.quantity})`);
        this.persistState();
        if (rebuy.filledQty < rebuy.quantity) return;
        await this.completeRebuy(pos, rebuy.filledQty, rebuy.filledValue / rebuy.filledQty);
    }

    // The resting re-buy is now a held position of `quantity` at `avg`: rest its +N exit (or square it off if a stop / EOD started).
    private async completeRebuy(pos: BrokerPosition, quantity: number, avg: number): Promise<void> {
        const key = this.keyOf(pos);
        pos.phase = 'buying'; // synchronous, before any await: a second fill notification finds the slot no longer resting
        pos.entryAvg = avg;
        pos.rebuy = undefined;
        pos.rebuyLimit = undefined;
        pos.buyAttempts = 0;
        // Same refresh buyAndExit does before a market buy: the trailing hedge's target is half the other leg's current adverse move.
        if (pos.hedge === true) pos.hedgeAdverse = this.oppositeAdverse(pos) || pos.hedgeAdverse;
        Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.right} entry complete: ${pos.heldTsym} qty=${quantity} avg=${avg} (re-buy limit)`);
        try {
            await this.placeExitSell(key, quantity);
        } catch (e) {
            pos.phase = 'error';
            Log.log(`[BulkPcrStrategy] [${pos.broker}] ALERT: exit placement after the re-buy fill failed - position may be LIVE and UNPROTECTED, manual review required:`, e);
        }
        this.persistState();
        this.finishIfFlat();
    }

    // Ends a resting re-buy: cancels its orders and keeps whatever filled. Called when the other side of the pair is no longer open
    // (the rest would be a naked, unhedged buy), at EOD and on a stop. What is held afterwards is read back from the broker (a fill
    // in the cancel window may not have been notified yet) and gets the normal +N exit; nothing held ends the side for the cycle.
    private async settleRestingRebuy(pos: BrokerPosition): Promise<void> {
        const rebuy = pos.rebuy;
        if (pos.phase !== 'resting' || !rebuy || pos.cancellingRebuy) return;
        const broker = pos.broker;
        const tsym = pos.rebuyLimit?.tsym ?? pos.heldTsym!;
        pos.cancellingRebuy = true;
        let held: number | null;
        try {
            held = await this.cancelRestingRebuy(pos);
        } finally {
            pos.cancellingRebuy = false;
        }
        if (held === null) return;
        if (held > 0) {
            const avg = rebuy.filledQty > 0 ? rebuy.filledValue / rebuy.filledQty : pos.rebuyLimit!.price;
            Log.log(`[BulkPcrStrategy] [${broker}] re-buy of ${tsym} cancelled with ${held}/${rebuy.quantity} filled - exiting what was bought`);
            await this.completeRebuy(pos, held, avg);
            return;
        }
        Log.log(`[BulkPcrStrategy] [${broker}] re-buy of ${tsym} cancelled unfilled - ${pos.right} stays out for this cycle`);
        pos.rebuy = undefined;
        pos.rebuyLimit = undefined;
        pos.phase = 'done';
        this.persistState();
        this.finishIfFlat();
    }

    // Cancels a slot's resting re-buy orders and returns the quantity held afterwards (0 = nothing filled), or null when the cancel
    // FAILED (the order may still fill: the slot is put in 'error' and the broker latched, so the caller must not touch it further).
    // The caller holds pos.cancellingRebuy, so fill notifications are ignored meanwhile and nothing is counted twice.
    private async cancelRestingRebuy(pos: BrokerPosition): Promise<number | null> {
        const rebuy = pos.rebuy!;
        const broker = pos.broker;
        const tsym = pos.rebuyLimit?.tsym ?? pos.heldTsym!;
        let cancelResult: { filledQty: number; cancelFailed: boolean };
        try {
            cancelResult = await OrderClient.getInstance().cancelRestingLimitBuys(this.userId, { tradingSymbol: tsym, broker });
        } catch (e) {
            cancelResult = { filledQty: 0, cancelFailed: true };
            Log.log(`[BulkPcrStrategy] [${broker}] re-buy cancel request failed for ${tsym}:`, e);
        }
        if (cancelResult.cancelFailed) {
            // The resting order's state is unknown: it may still fill. Same treatment as a failed entry-remainder cancel.
            pos.phase = 'error';
            this.latchLiveRemainder(broker, `${tsym} resting re-buy`, rebuy.filledQty);
            Log.log(`[BulkPcrStrategy] [${broker}] ALERT: the resting re-buy of ${tsym} could not be cancelled - it may fill later; manual review required`);
            this.persistState();
            return null;
        }
        let live = 0;
        try {
            live = await OrderClient.getInstance().getLiveQuantity(this.userId, broker, tsym);
        } catch (e) {
            Log.log(`[BulkPcrStrategy] [${broker}] could not read the live quantity of ${tsym} after the re-buy cancel - using the notified fills:`, e);
        }
        // Max, not sum: all three count the same fills, and the largest is the least likely to leave a held lot unprotected.
        return Math.min(rebuy.quantity, Math.max(live, rebuy.filledQty, cancelResult.filledQty));
    }

    // Tick of a resting re-buy's contract. Once it trades more than driftCancelPoints above the limit the limit is stale (it would
    // never fill): while the hedge is still needed - the other side is still held and still below its entry - cancel it and rest
    // a new limit at the current price; otherwise give the side up (settle).
    private async checkRebuyDrift(pos: BrokerPosition, ltp: number): Promise<void> {
        const limit = pos.rebuyLimit;
        const drift = this.driftCancelPoints();
        if (!limit || !pos.rebuy || pos.cancellingRebuy || drift <= 0 || ltp - limit.price <= drift) return;
        const other = this.slotsOf(pos.broker).find((p) => p !== pos && p.phase === 'selling');
        const otherLtp = other ? this.lastLtpByKey.get(this.keyOf(other)) : undefined;
        const stillNeeded = other !== undefined && otherLtp !== undefined && otherLtp < other.entryAvg
            && !this.eodDone && !this.isBrokerStopped(pos.broker) && !this.mustClose(pos);
        if (!stillNeeded) {
            Log.log(`[BulkPcrStrategy] [${pos.broker}] ${limit.tsym} is ${ltp} vs re-buy limit ${limit.price} (drift > ${drift}) and the ${other?.right ?? 'other'} side no longer needs a hedge - cancelling the re-buy`);
            await this.settleRestingRebuy(pos);
            return;
        }
        await this.replaceRestingRebuy(pos, ltp);
    }

    // Cancels the stale resting limit and rests a new one at the current price for what is still unbought. What the cancelled
    // limit already bought is carried (partial fills across chunks), not re-bought.
    private async replaceRestingRebuy(pos: BrokerPosition, ltp: number): Promise<void> {
        const rebuy = pos.rebuy;
        if (pos.phase !== 'resting' || !rebuy || !pos.rebuyLimit || pos.cancellingRebuy) return;
        const key = this.keyOf(pos);
        const oldPrice = pos.rebuyLimit.price;
        pos.cancellingRebuy = true; // synchronous, before any await: a second tick finds a replace already in flight
        let held: number | null;
        try {
            held = await this.cancelRestingRebuy(pos);
        } finally {
            pos.cancellingRebuy = false;
        }
        if (held === null) return;
        // Fills the cancel window added beyond the notified ones are priced at the old limit (they filled at or below it).
        const filledValue = rebuy.filledValue + Math.max(0, held - rebuy.filledQty) * oldPrice;
        if (held >= rebuy.quantity) {
            Log.log(`[BulkPcrStrategy] [${pos.broker}] re-buy of ${pos.rebuyLimit.tsym} filled in full while being re-placed - exiting it`);
            await this.completeRebuy(pos, held, filledValue / held);
            return;
        }
        const newPrice = roundToTick(ltp);
        Log.log(`[BulkPcrStrategy] [${pos.broker}] re-buy limit for ${pos.rebuyLimit.tsym} drifted: ltp ${ltp} vs limit ${oldPrice} - re-placing ${rebuy.quantity - held} @ ${newPrice} (${held} already bought)`);
        pos.rebuyLimit = { ...pos.rebuyLimit, price: newPrice };
        pos.rebuy = undefined;
        pos.phase = 'buying'; // placeRestingRebuy takes it back to 'resting'
        await this.placeRestingRebuy(key, held > 0 ? { filledQty: held, filledValue } : undefined);
    }

    // Any resting re-buy whose broker has no open opposite side left is cancelled (a re-buy rests only to hedge a held position).
    private sweepRestingRebuys(): void {
        for (const pos of this.pairSlots()) {
            if (pos.phase !== 'resting' || pos.cancellingRebuy) continue;
            const hedged = this.slotsOf(pos.broker).some((p) => p !== pos && this.holdsOrIsBuying(p));
            if (hedged && !this.eodDone && !this.isBrokerStopped(pos.broker) && !this.mustClose(pos)) continue;
            this.settleRestingRebuy(pos).catch((e) => Log.log(`[BulkPcrStrategy] [${pos.broker}] settling the resting re-buy failed:`, e));
        }
    }

    // A buy provably filled nothing. A margin rejection is deterministic: the identical order can never succeed, so
    // it is never retried as-is (live 2026-10-22: 18 identical rejected ANT hedge buys). It gets ONE smaller attempt
    // when the rejection can be parsed; anything else retries a capped number of times with doubling backoff.
    private onBuyNotFilled(pos: BrokerPosition, message: string): void {
        pos.buyAttempts = (pos.buyAttempts ?? 0) + 1;
        if (MARGIN_SHORTFALL_REASON_PATTERN.test(message)) {
            const reduced = pos.marginResized ? null : this.marginReducedQuantity(pos, message);
            if (reduced !== null) {
                Log.log(`[BulkPcrStrategy] [${pos.broker}] ALERT: ${pos.right} buy rejected for margin - retrying ONCE with reduced qty ${pos.entryQuantity} -> ${reduced}`);
                pos.topUpQty = (pos.entryQuantity ?? reduced) - reduced; // topped up later, see topUpSlot
                pos.topUpAttempts = 0;
                pos.entryQuantity = reduced;
                pos.marginResized = true;
                pos.phase = 'pending';
                pos.lastBuyAttemptAt = 0; // retry on the next tick instead of waiting out the throttle
                return;
            }
            this.abandonBuy(pos, pos.marginResized ? 'margin rejection again after the reduced-size attempt' : 'margin rejection and no affordable reduced size');
            return;
        }
        // MAX_BUY_RETRIES retries after the first failure: failures 1..3 retry (waits 10s, 20s, 40s), failure 4 gives up.
        if (pos.buyAttempts > MAX_BUY_RETRIES) {
            this.abandonBuy(pos, `${pos.buyAttempts} failed attempts: ${message.slice(0, 200)}`);
            return;
        }
        pos.phase = 'pending';
        Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.right} buy did not fill - will retry on the next tick (attempt ${pos.buyAttempts}/${MAX_BUY_RETRIES + 1}): ${message}`);
    }

    // Quantity that fits the margin the broker implied, rounded down to a whole lot, or null if none fits.
    // usable = price x qty - shortfall (what the rejection says WAS affordable); keep a 5% buffer.
    private marginReducedQuantity(pos: BrokerPosition, message: string): number | null {
        return this.marginReducedFor(pos.entryQuantity, message);
    }

    private marginReducedFor(quantity: number | undefined, message: string): number | null {
        const parsed = parseAntMarginReject(message);
        if (!parsed) return null;
        const lot = LOT_SIZE[this.index()];
        if (!(quantity && quantity % lot === 0)) return null; // unexpected size: do not guess
        const usable = parsed.price * parsed.quantity - parsed.shortfall;
        const units = Math.floor((usable * (1 - MARGIN_RESIZE_BUFFER)) / parsed.price);
        const reduced = Math.floor(units / lot) * lot;
        return reduced >= lot && reduced < quantity ? reduced : null;
    }

    // Tick hook: starts a top-up for a margin-shrunk hedge whose sibling is still open (one at a time per slot, throttled, capped).
    private maybeTopUpHedges(): void {
        if (this.eodDone || this.reconciling) return;
        for (const pos of this.pairSlots()) {
            if (!(pos.topUpQty && pos.topUpQty > 0)) continue;
            const key = this.keyOf(pos);
            const sibling = this.slotsOf(pos.broker).find((p) => p.right !== pos.right);
            if (pos.phase === 'done' || !sibling || !this.holdsOrIsBuying(sibling) || this.isBrokerStopped(pos.broker) || pos.abandoned) {
                Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.right} hedge top-up of ${pos.topUpQty} dropped: the hedge or its sibling is no longer open`);
                pos.topUpQty = 0;
                this.persistState();
                continue;
            }
            if (pos.phase !== 'selling' || pos.squaringOff || pos.trailBusy || this.placingKeys.has(key)) continue;
            if (this.isTrailSlot(pos)) {
                Log.log(`[BulkPcrStrategy] [${pos.broker}] ALERT: ${pos.right} hedge is a trailing hedge - ${pos.topUpQty} lots of its margin-shrunk size are NOT topped up (no resting sell to merge into)`);
                pos.topUpQty = 0;
                this.persistState();
                continue;
            }
            if (this.liveRemainder.has(pos.broker) || !pos.heldTsym || !pos.heldToken) continue;
            if (Date.now() - (pos.lastTopUpAt ?? 0) < TOPUP_RETRY_MS) continue;
            this.topUpSlot(key).catch((e) => Log.log(`[BulkPcrStrategy] [${pos.broker}] hedge top-up failed:`, e));
        }
    }

    // Buys the lots a margin rejection left out of a hedge, on the SAME contract, and merges them into the slot's one exit. The order
    // mirrors repriceTrailExit: cancel the resting sell first (fills during the cancel are booked, updateTrade ignores fills meanwhile),
    // buy, then re-place ONE resting sell for everything still open at the blended entry. A buy that fails changes nothing but the
    // attempt count (the original exit is re-placed as it was).
    private async topUpSlot(key: string): Promise<void> {
        const pos = this.positions.get(key);
        if (!pos || !(pos.topUpQty && pos.topUpQty > 0) || !pos.heldTsym || !pos.heldToken) return;
        const broker = pos.broker;
        const tsym = pos.heldTsym;
        const client = OrderClient.getInstance();
        pos.topUpAttempts = (pos.topUpAttempts ?? 0) + 1;
        pos.lastTopUpAt = Date.now();
        const oldPrice = pos.exitLimitPrice ?? roundToTick(pos.entryAvg + this.targetPointsFor(pos));
        pos.squaringOff = true; // held across the cancel only, like eodSquareOff / repriceTrailExit
        this.placingKeys.add(key);
        let soldOut = false;
        try {
            let cancelResult: { filledQty: number; cancelFailed: boolean };
            try {
                cancelResult = await client.cancelRestingLimitSells(this.userId, { tradingSymbol: tsym, broker });
            } catch (e) {
                cancelResult = { filledQty: 0, cancelFailed: true };
                Log.log(`[BulkPcrStrategy] [${broker}] hedge top-up cancel request failed for ${tsym}:`, e);
            }
            pos.soldQty += cancelResult.filledQty;
            pos.soldValue += cancelResult.filledQty * oldPrice;
            pos.repriceCancelAt = Date.now();
            pos.squaringOff = false;
            this.persistState();
            if (pos.soldQty >= pos.targetQuantity) {
                soldOut = true; // the whole exit filled before/while the cancel went through: nothing left to hedge up
                pos.topUpQty = 0;
            } else if (cancelResult.cancelFailed) {
                pos.phase = 'error';
                pos.topUpQty = 0;
                Log.log(`[BulkPcrStrategy] [${broker}] ALERT: hedge top-up of ${tsym} aborted, resting sell cancel failed - manual review required`);
                this.persistState();
            } else {
                await this.buyTopUp(pos, tsym);
                // Whatever happened, the slot's exit is re-placed for everything still open (original size if the buy bought nothing).
                const remaining = pos.targetQuantity - pos.soldQty;
                if (remaining > 0) await this.placeExitSellAtTargetPrice(key, remaining, false);
                this.finishIfFlat();
            }
        } finally {
            pos.squaringOff = false;
            this.placingKeys.delete(key);
        }
        if (soldOut) {
            Log.log(`[BulkPcrStrategy] [${broker}] Exit complete: ${tsym} qty=${pos.soldQty} (filled during the hedge top-up cancel)`);
            this.onSlotSoldOut(pos);
        }
    }

    // The buy half of topUpSlot: one attempt at the missing lots, and one smaller attempt when ANT's margin rejection shows what fits.
    private async buyTopUp(pos: BrokerPosition, tsym: string): Promise<void> {
        const broker = pos.broker;
        const exchange = exchangeForTsym(tsym);
        let qty = pos.topUpQty!;
        let resizes = 0; // each rejection states what the broker could afford: re-size from it (up to MAX_TOPUP_RESIZES) instead of giving up after one
        for (;;) {
            try {
                const trade = await OrderClient.getInstance().buyContractBare(this.userId, tsym, pos.heldToken!, qty, exchange, undefined, broker, { hedgeRebuy: true });
                const bought = Number(trade?.quantity) || 0;
                const price = Number(trade?.price) || 0;
                if (!(bought > 0) || !(price > 0)) throw new Error(`top-up buy returned no fill (${JSON.stringify(trade)})`);
                const total = pos.targetQuantity + bought;
                pos.entryAvg = (pos.targetQuantity * pos.entryAvg + bought * price) / total;
                pos.targetQuantity = total;
                pos.entryQuantity = total; // the slot now holds the topped-up size (a stale value sized the later re-buy/exit wrongly)
                pos.topUpQty = Math.max(0, pos.topUpQty! - bought);
                if (pos.topUpQty < LOT_SIZE[this.index()]) pos.topUpQty = 0;
                Log.log(`[BulkPcrStrategy] [${broker}] ${pos.right} hedge topped up: +${bought} ${tsym} @ ${price} - now ${total} lots, entry avg ${pos.entryAvg.toFixed(2)}${pos.topUpQty ? `, ${pos.topUpQty} still to add` : ''}`);
                this.persistState();
                return;
            } catch (e: any) {
                const message = typeof e?.message === 'string' ? e.message : String(e);
                if (isNothingBought(e) && MARGIN_SHORTFALL_REASON_PATTERN.test(message) && resizes < MAX_TOPUP_RESIZES) {
                    const reduced = this.marginReducedFor(qty, message);
                    if (reduced !== null) {
                        resizes++;
                        Log.log(`[BulkPcrStrategy] [${broker}] ${pos.right} hedge top-up rejected for margin - retrying with ${qty} -> ${reduced}`);
                        qty = reduced;
                        continue;
                    }
                }
                if (!isNothingBought(e)) {
                    // Possibly part-filled or unconfirmed: an unknown quantity may be held that this slot does not track.
                    // The slot stays 'selling' (the exit for the known lots is re-placed and its fills must still count); the broker is
                    // latched for manual review through the live-remainder latch instead.
                    pos.topUpQty = 0;
                    this.ensureToday();
                    this.liveRemainder.add(broker);
                    Log.log(`[BulkPcrStrategy] [${broker}] ALERT: ${pos.right} hedge top-up outcome unconfirmed - extra lots may be LIVE and UNPROTECTED, manual review required: ${message}`);
                } else if ((pos.topUpAttempts ?? 0) >= MAX_TOPUP_ATTEMPTS) {
                    Log.log(`[BulkPcrStrategy] [${broker}] ALERT: ${pos.right} hedge top-up gave up after ${pos.topUpAttempts} attempts - UNHEDGED quantity ${pos.topUpQty} (hedge holds ${pos.targetQuantity}): ${message.slice(0, 200)}`);
                    pos.topUpQty = 0;
                } else {
                    Log.log(`[BulkPcrStrategy] [${broker}] ${pos.right} hedge top-up attempt ${pos.topUpAttempts}/${MAX_TOPUP_ATTEMPTS} bought nothing - retrying in ${TOPUP_RETRY_MS / 1000}s: ${message.slice(0, 200)}`);
                }
                this.persistState();
                return;
            }
        }
    }

    // Gives up this side's buy for the rest of the cycle. 'done' + abandoned: nothing is held, the other side's
    // resting +2 sell is left alone, and openOppositeSide will not reopen this hedge (see its guard).
    private abandonBuy(pos: BrokerPosition, why: string): void {
        pos.phase = 'done';
        pos.abandoned = true;
        pos.rebuyLimit = undefined;
        Log.log(`[BulkPcrStrategy] [${pos.broker}] ALERT: ${pos.right} buy abandoned for this cycle - ${why}`);
    }

    // A side whose buy did not fill is 'pending'. It is retried off the still-active side's ticks,
    // throttled so a failing buy doesn't fire on every tick.
    private retryPendingRebuys(): void {
        if (this.eodDone) return;
        for (const pos of this.pairSlots()) {
            if (pos.phase !== 'pending') continue;
            if (this.isBrokerStopped(pos.broker)) {
                pos.phase = 'done'; // stopped: this side never buys again today
                this.persistState();
                this.finishIfFlat();
                continue;
            }
            // Doubling backoff per failed attempt (10s, 20s, 40s), so a failing buy never fires every tick.
            const wait = REBUY_RETRY_THROTTLE_MS * 2 ** Math.max(0, (pos.buyAttempts ?? 1) - 1);
            if (Date.now() - (pos.lastBuyAttemptAt ?? 0) < wait) continue;
            this.buyAndExit(this.keyOf(pos)).catch((e) => Log.log(`[BulkPcrStrategy] [${pos.broker}] pending buy retry failed:`, e));
        }
    }

    // A slot's +2 exit has fully filled. If the opposite side (same broker) is still active, this
    // side re-buys immediately and rests its own +2 again. Otherwise there is nothing left to re-buy.
    private onSlotSoldOut(pos: BrokerPosition): void {
        // This cycle is over: its realized P&L goes into the current trade's total, then the slot's live price is dropped.
        this.bookRealized(pos.broker, pos.soldValue - pos.soldQty * pos.entryAvg);
        this.lastLtpByKey.delete(this.keyOf(pos));
        pos.phase = 'done';
        this.persistState();
        // A realized loss can cross the line with no tick, so check before deciding on the re-buy below.
        const tripped = this.tripIfBreached(pos.broker);
        if (isPairBroker(pos.broker) && !this.eodDone) {
            const sibling = this.slotsOf(pos.broker).find((p) => p.right !== pos.right);
            const maxRebuys = Number((this.cfg() as any).maxRebuysPerSlot);
            if (sibling && this.holdsOrIsBuying(sibling) && !this.isBrokerStopped(pos.broker) && maxRebuys > 0 && (pos.rebuys ?? 0) >= maxRebuys) {
                Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.right} +N filled but it was already re-bought ${pos.rebuys} time(s) (maxRebuysPerSlot=${maxRebuys}) - not re-buying; ${sibling.right} stays open`);
            } else if (sibling && this.holdsOrIsBuying(sibling) && !this.isBrokerStopped(pos.broker)) {
                pos.rebuys = (pos.rebuys ?? 0) + 1;
                // Re-buy the SAME contract with a limit at the price it just sold at (average exit price).
                const soldAvg = pos.soldQty > 0 ? roundToTick(pos.soldValue / pos.soldQty) : 0;
                if (pos.heldTsym && pos.heldToken && soldAvg > 0) pos.rebuyLimit = { tsym: pos.heldTsym, token: pos.heldToken, price: soldAvg };
                Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.right} +2 filled while ${sibling.right} is still open - re-buying ${pos.right}${pos.rebuyLimit ? ` with a limit @ ${pos.rebuyLimit.price} (its sold price)` : ''}`);
                this.buyAndExit(this.keyOf(pos)).catch((e) => Log.log(`[BulkPcrStrategy] [${pos.broker}] re-buy failed:`, e));
            }
        }
        if (tripped) {
            this.lockOutBroker(pos.broker, 'maxLossPerOrder or maxProfit breached on a realized fill').catch((e) => Log.log(`[BulkPcrStrategy] [${pos.broker}] lockout close failed:`, e));
        }
        this.finishIfFlat();
    }

    // A broker with an order that breached maxLossPerOrder or whose day breached maxProfit: its lockout is made durable (both copies) before its open slots are
    // closed, so a restart in between cannot re-enable it. The in-memory latch already blocks every new buy and re-buy.
    private async lockOutBroker(broker: BrokerName, reason: string): Promise<void> {
        Log.log(`[BulkPcrStrategy] [${broker}] LOCKED OUT ${this.profitStopFor(broker).isTripped() ? profitLockoutText() : 'for the rest of the day'} (${reason}) - closing this broker's open slots at limit`);
        // Only a real breach is written durably (a latch that merely failed to load is not a breach).
        for (const key of [slotKey(broker, CALL), slotKey(broker, PUT)]) {
            if (this.stopFor(key).isLatched()) await this.stopFor(key).persist();
        }
        if (this.profitStopFor(broker).isLatched()) await this.profitStopFor(broker).persist();
        await this.persistState();
        await this.closeBroker(broker);
    }

    // Closes every open slot of a loss-stopped broker: cancels its resting +N sell, then squares off the rest at
    // limit (eodSquareOff). Only acts on 'selling' slots that are not already being closed or placed; a 'buying'
    // slot is squared off by buyAndExit when its buy returns, and a slot still being placed is closed by
    // placeExitSellAtTargetPrice once placement returns. Safe to call repeatedly.
    private async closeBroker(broker: BrokerName): Promise<void> {
        for (const pos of this.slotsOf(broker)) {
            const key = this.keyOf(pos);
            if (pos.phase === 'selling') {
                // A per-order loss trip closes only the tripped order; the other keeps its exit (maxProfit closes all).
                if (!this.mustClose(pos)) continue;
                if (pos.squaringOff || this.placingKeys.has(key)) continue;
                await this.eodSquareOff(pos);
            } else if (pos.phase === 'resting') {
                await this.settleRestingRebuy(pos); // cancels the resting re-buy; anything it filled is squared off by the stop
            } else if (pos.phase === 'pending') {
                pos.phase = 'done'; // nothing held - the buy never filled
            } else if (pos.phase === 'error') {
                Log.log(`[BulkPcrStrategy] [${broker}] stop: ${pos.right} slot is in error - skipped, manual review required`);
            }
        }
        this.persistState();
        this.finishIfFlat();
    }

    // EOD force-close of one pair slot: pull its resting +2 sells, then square off what's still
    // open. The resting-order cancellations and fills that follow are ignored (see onOrderCancelled).
    // The cancel and square-off go through that slot's own broker.
    private async eodSquareOff(pos: BrokerPosition): Promise<void> {
        if (pos.squaringOff) return; // already being closed by another path
        const tsym = pos.heldTsym!;
        const broker = pos.broker;
        // Held across the whole close, not just the cancel: updateTrade ignores fills while squaringOff, so
        // this cycle is counted exactly once - the cancel's filledQty below plus the square-off's own average.
        // Counting the square-off's fills via updateTrade as well would double-book the cycle's realized P&L.
        pos.squaringOff = true;
        try {
            let cancelResult: { filledQty: number; cancelFailed: boolean };
            try {
                cancelResult = await OrderClient.getInstance().cancelRestingLimitSells(this.userId, { tradingSymbol: tsym, broker });
            } catch (e) {
                cancelResult = { filledQty: 0, cancelFailed: true };
                Log.log(`[BulkPcrStrategy] [${broker}] EOD cancel request failed for ${tsym}:`, e);
            }
            // Book the cancel-window fills first (even if another chunk's cancel failed): they are sold.
            // They filled at the resting limit price, so that prices them for the logged average.
            const exitPrice = pos.exitLimitPrice ?? pos.entryAvg + this.targetPointsFor(pos);
            pos.soldQty += cancelResult.filledQty;
            pos.soldValue += cancelResult.filledQty * exitPrice;
            this.persistState();
            if (pos.soldQty >= pos.targetQuantity) {
                // Everything already sold (resting fills, incl. the cancel window): nothing to square off,
                // whatever happened to a cancel. This is the cycle's only booking.
                pos.phase = 'done';
                Log.log(`[BulkPcrStrategy] [${broker}] EOD: ${tsym} already fully sold (${pos.soldQty}/${pos.targetQuantity}) - nothing to square off`);
                this.bookRealized(broker, pos.soldValue - pos.soldQty * pos.entryAvg);
                this.lastLtpByKey.delete(this.keyOf(pos));
                this.persistState();
                return;
            }
            if (cancelResult.cancelFailed) {
                pos.phase = 'error';
                Log.log(`[BulkPcrStrategy] [${broker}] ALERT: EOD force-close of ${tsym} aborted, resting sell cancel failed - manual review required`);
                this.persistState();
                return;
            }
            const remaining = pos.targetQuantity - pos.soldQty;
            try {
                let squareOffAvg: number | undefined;
                if (remaining > 0) {
                    if (broker !== 'ant' && broker !== 'kite' && broker !== 'breeze') {
                        throw new Error(`EOD square-off: broker '${broker}' does not run a pair`);
                    }
                    // Chunked for every broker: one order above the exchange freeze quantity is rejected outright.
                    const res = await OrderClient.getInstance().chunkedSquareOff(this.userId, { tradingSymbol: tsym, quantity: remaining, broker });
                    if (Number(res?.quantity ?? remaining) < remaining) {
                        throw new Error(`only ${res.quantity}/${remaining} confirmed sold (rest unconfirmed, still being re-priced)`);
                    }
                    squareOffAvg = res?.avgPrice;
                }
                // Realized for the cycle: the cancel-window part (above) plus the square-off part at its own average.
                // If the average is missing, estimate from the last tick and say so in the log.
                let sellPrice = squareOffAvg;
                if (remaining > 0 && !(Number.isFinite(sellPrice) && sellPrice! > 0)) {
                    sellPrice = this.lastLtpByKey.get(this.keyOf(pos)) ?? pos.entryAvg;
                    Log.log(`[BulkPcrStrategy] [${broker}] ${tsym} square-off gave no average price - booking exit at ${sellPrice} (estimated)`);
                }
                const squaredOffPnl = remaining > 0 ? remaining * (sellPrice! - pos.entryAvg) : 0;
                this.bookRealized(broker, pos.soldValue - pos.soldQty * pos.entryAvg + squaredOffPnl);
                this.lastLtpByKey.delete(this.keyOf(pos));
                // A fill notification may already have completed the slot via updateTrade/onSlotSoldOut.
                if (pos.phase === 'selling') pos.phase = 'done';
                if (remaining > 0) Log.log(`[BulkPcrStrategy] [${broker}] Close fill: ${tsym} qty=${remaining} @${sellPrice}`);
                Log.log(`[BulkPcrStrategy] [${broker}] EOD force-close: ${tsym} squared off qty=${Math.max(remaining, 0)}`);
            } catch (e) {
                // Nothing is booked: the square-off's fills are unknown, and a retry would double count.
                if (pos.phase === 'selling') pos.phase = 'error'; // a fill may already have completed the slot
                Log.log(`[BulkPcrStrategy] [${broker}] ALERT: EOD square-off failed for ${tsym} - manual review required:`, e);
            }
            this.persistState();
        } finally {
            pos.squaringOff = false;
        }
    }

    private async eodCloseSlots(): Promise<void> {
        for (const pos of this.pairSlots()) {
            if (pos.phase === 'selling') {
                // A slot whose resting sell is still being placed is closed by placeExitSellAtTargetPrice once the
                // placement returns (cancelling now would race the chunks being placed).
                if (this.placingKeys.has(this.keyOf(pos))) continue;
                await this.eodSquareOff(pos);
            }
            else if (pos.phase === 'resting') await this.settleRestingRebuy(pos); // eodDone: anything it filled is squared off at once
            else if (pos.phase === 'pending') pos.phase = 'done'; // nothing held - the buy never filled
            else if (pos.phase === 'error') Log.log(`[BulkPcrStrategy] [${pos.broker}] EOD: ${pos.right} slot is in error - skipped, manual review required`);
        }
        this.persistState();
        this.finishIfFlat();
    }

    // True once every configured broker has at least one slot and none is still buying, selling,
    // or in error. A 'pending' side only counts as finished when no other side is still active.
    private allBrokersFinished(): boolean {
        return this.configuredBrokers().every((b) => {
            if (this.liveRemainder.has(b)) return false; // a remainder may still fill: the cycle is not over
            const slots = Array.from(this.positions.values()).filter((p) => p.broker === b);
            if (slots.length === 0) return false;
            const anyActive = slots.some((p) => p.phase === 'selling' || p.phase === 'buying' || p.phase === 'resting' || p.phase === 'error');
            return !anyActive && slots.every((p) => p.phase === 'done' || p.phase === 'pending');
        });
    }

    private finishIfFlat(): void {
        this.sweepRestingRebuys();
        if (this.allBrokersFinished()) this.durablyDisable('Cycle complete on every configured broker');
    }


    // Fills for an exit come back here asynchronously, one chunk at a time, potentially far apart -
    // a resting limit sell only fills once the market actually reaches the target price. A slot is
    // complete once its full sold quantity is confirmed; onSlotSoldOut decides what follows.
    updateTrade = async (trade: Trade): Promise<void> => {
        const broker = trade.broker as BrokerName | undefined;
        if (!broker) return; // untagged fill - can't attribute to a position, ignore defensively
        const pos = this.slotFor(broker, trade.tsym);
        if (pos && pos.phase === 'resting' && trade.action === 'Buy') {
            await this.onRebuyFill(trade, pos);
            return;
        }
        if (pos && pos.phase === 'buying' && pos.placingRebuy && trade.action === 'Buy' && trade.tsym === pos.placingRebuy.tsym) {
            pos.placingRebuy.fills.push(trade); // the re-buy limit is still being placed: replay once it is recorded
            return;
        }
        if (!pos || pos.phase !== 'selling' || pos.squaringOff) return;
        if (trade.action !== 'Sell' || trade.tsym !== pos.heldTsym) return;

        pos.soldQty += trade.quantity;
        pos.soldValue += trade.quantity * trade.price;
        Log.log(`[BulkPcrStrategy] [${broker}] Exit fill: ${trade.tsym} qty=${trade.quantity} @ ${trade.price} (sold ${pos.soldQty}/${pos.targetQuantity})`);
        this.persistState();
        if (pos.soldQty < pos.targetQuantity) return; // more chunks still resting for this slot

        const avgExit = pos.soldValue / pos.soldQty;
        Log.log(`[BulkPcrStrategy] [${broker}] Exit complete: ${pos.heldTsym} qty=${pos.soldQty} avgExit=${avgExit}`);
        this.onSlotSoldOut(pos);
    };

    // Durable self-disable - mirrors GoodMorningStrategy.ts's exact pattern
    // (configService.writeConfig), since an in-memory-only this.enabled = false
    // would be silently overwritten back to config.yml's static enabled: true
    // on the next restart (StrategyFactory.createStrategy always does
    // strategy.enabled = config.enabled after construction). Shared by
    // updateTrade (every broker's exit filled normally) and reconcile (a
    // restart discovers every broker was already fully closed at the broker -
    // see reconcile's 2026-10-15 bug-fix comment: without this, a position
    // closed outside the app left this.phase stuck at 'running' forever,
    // since nothing else would ever flip it to 'done').
    private durablyDisable(reason: string): void {
        // Found on review: reconcile()'s own allBrokersFinished check and finishIfFlat
        // can both observe "every broker done" and both call this - reconcile() awaits network
        // calls per broker with nothing excluding a fill notification from landing mid-loop. Both
        // calls were already idempotent (same end state either way), but this guard skips the
        // redundant config write and avoids a second, confusing "already fully closed at the
        // broker on restart" log line for what was actually just a normal fill.
        if (this.phase === 'done') return;
        // Unwatch every pair slot's held token - a no-op for any that was never watched.
        for (const slot of this.pairSlots()) {
            if (slot.heldToken) unwatchTokenOnSource('ant', slot.heldToken, this, exchangeForTsym(slot.heldTsym));
        }
        // Not configService.getStrategyConfig(type) - see cfg()'s comment above for why;
        // this call site was missed when that fix landed. A second instance under a
        // different userId must disable ITS OWN entry, not whichever is listed first.
        const liveCfg = configService.findInstanceConfig('BulkPcrStrategy', this.userId);
        if (!liveCfg) {
            Log.log(`[BulkPcrStrategy] ALERT: durablyDisable could not find this instance's own config.yml entry - NOT persisted, flip enabled: false manually.`);
            this.enabled = false;
            this.phase = 'done';
            return;
        }
        liveCfg.enabled = false;
        configService.writeConfig(configService.getConfig());
        this.enabled = false; // stop in-memory immediately too - config.yml only gets re-read on next restart
        this.phase = 'done';
        Log.log(`[BulkPcrStrategy] ${reason} - durably disabled. Flip enabled: true in config.yml manually to arm another run.`);
    }

    // Called when a resting limit order (e.g. an exit sell) is cancelled/rejected,
    // typically because a DAY-validity order expires unfilled at end of session.
    // Re-places a resting sell for the cancelled quantity at the same target price,
    // without disturbing already-filled or still-resting chunks.
    onOrderCancelled = async (notification: any): Promise<void> => {
        const broker = notification.broker as BrokerName | undefined;
        if (!broker) return;
        // Pair-broker slots are found by their held tsym (both sides can be open); every other broker
        // has a single position keyed by its name.
        const pos = this.slotFor(broker, notification.tradingSymbol);

        // Ignore if this notification doesn't match an open/selling position we care about. Also
        // ignored once the EOD force-close has started - its own cancellations must not be re-placed.
        // A cancelled BUY on a contract being sold is not our resting sell: nothing to re-place or flag.
        if (!pos || notification.action === 'Buy' || pos.phase !== 'selling' || pos.heldTsym !== notification.tradingSymbol) {
            return;
        }
        if (this.eodDone) {
            // The EOD close's own cancellations are never re-placed (squaringOff). But a slot the EOD pass did not
            // close (its sell was placed after the cutoff) just lost its only protection: close it now.
            if (!pos.squaringOff && !this.placingKeys.has(this.keyOf(pos))) await this.eodSquareOff(pos);
            return;
        }
        // Cancellations from the loss stop's own close (squaringOff) must not be re-placed. For a stopped
        // broker a cancellation we did not make leaves the position unprotected, so flag it for manual review.
        if (pos.squaringOff) return;
        // Echo of our own trail re-price cancel arriving after the flag cleared: re-placing would double the exit.
        if (pos.repriceCancelAt !== undefined && notification.reason !== 'REJECTED' && Date.now() - pos.repriceCancelAt < TRAIL_CANCEL_ECHO_MS) return;
        if (this.mustClose(pos)) {
            Log.log(`[BulkPcrStrategy] [${pos.broker}] ALERT: resting sell for ${notification.tradingSymbol} cancelled while the loss stop is active - NOT re-placing, manual review required`);
            return;
        }

        const rejectReason: string | undefined = notification.rejectReason;
        if (notification.reason === 'REJECTED') {
            const now = Date.now();
            // Found on review: a streak of well-separated, one-off rejections (e.g. from
            // different resting chunks, each failing for its own unrelated transient reason)
            // must not accumulate toward the cap the same way a tight, genuinely-stuck loop
            // would (the actual 2026-10-15 incident: 4 rejections in under 30s). Reset the
            // streak if the gap since the last rejection is too large to plausibly be the same
            // problem - see BrokerPosition.exitRejectCount's comment for the remaining gap this
            // doesn't fully close (no per-chunk identity exists to solve it precisely).
            const verdict = recordExitReject(pos, rejectReason, now);
            if (verdict === 'marginShortfall') {
                // A margin/shortfall rejection means there's nothing left to sell against - most likely the position was already closed
                // outside the app (see exitRejectPolicy.ts for the incident). Retrying would just repeat the same rejection forever.
                Log.log(`[BulkPcrStrategy] [${broker}] Exit sell for ${notification.tradingSymbol} REJECTED (${rejectReason}) - looks like a margin/shortfall rejection, likely because the position is already closed at the broker. NOT re-placing - manual review required.`);
                pos.phase = 'error';
                this.persistState();
                return;
            }

            if (verdict === 'tooMany') {
                Log.log(`[BulkPcrStrategy] [${broker}] Exit sell for ${notification.tradingSymbol} REJECTED ${pos.exitRejectCount} times in a row (${rejectReason ?? 'no reason given'}) - giving up on auto re-placement. Manual review required.`);
                pos.phase = 'error';
                this.persistState();
                return;
            }
        } else {
            pos.exitRejectCount = 0; // a plain (non-rejected) cancellation, e.g. EOD expiry - not a rejection streak
            pos.exitLastRejectAt = undefined;
        }

        Log.log(`[BulkPcrStrategy] [${broker}] Order cancelled: ${notification.tradingSymbol} qty=${notification.quantity} (${notification.reason}${rejectReason ? `: ${rejectReason}` : ''}) - re-placing resting sell`);
        if ((pos.exitRejectCount ?? 0) > 1) {
            // Back off before resubmitting a repeat rejection, instead of tight-looping
            // identical orders (2026-10-15: 4 resubmissions in under 30s with no delay).
            await sleep(EXIT_REJECT_RETRY_DELAY_MS);
        }
        await this.placeExitSellAtTargetPrice(this.keyOf(pos), notification.quantity, false);
    };


    // Restart-safety: without this, a restart mid-cycle would reset phase to
    // 'idle' in memory and could fire a SECOND live block buy on the next
    // PCR-aligned tick. Runs independently per configured broker - one
    // broker can be resting fine while a different broker sits in 'error'
    // needing manual review, or a third was never even attempted yet.
    // Mirrors ContinuousStrategy.reconcile()'s retry shape.
    //
    // The 2026-10-21 race (`order`'s socket accepting connections before its startup broker-position restore finished, so a successful
    // getOpenTrades() returned an empty list and a live position was missed) is closed by the startup sequence: strategies are only
    // reconciled after `order` has loaded the brokers' positions (strategiesProcess.startupReconcile).
    async reconcile(maxAttempts = 15, retryDelayMs = 2000): Promise<void> {
        this.reconciling = true;
        try {
            await this.reconcileBody(maxAttempts, retryDelayMs);
        } finally {
            this.reconciling = false;
        }
    }

    private async reconcileBody(maxAttempts: number, retryDelayMs: number): Promise<void> {
        this.pendingLockout.clear();
        const persisted = await this.loadState();
        // Loss-stop state first, before any slot is rebuilt: the current trade's realized P&L (only if it was saved today)
        // and each pair broker's lockout. A restored lockout blocks new buys; open slots of a locked-out broker are closed
        // once the slots are rebuilt (see the end of this method).
        this.ensureToday();
        await this.loadStopLatches();
        const brokers = this.configuredBrokers();
        let anyRestored = false;

        // getOpenTrades(userId) returns the SAME full list regardless of
        // which broker is asking (bookkeeping.trades filtered by user only,
        // each entry separately tagged with its own broker) - fetched at
        // most once, lazily, the first time any broker actually needs it
        // below, and reused for every other broker that also needs it.
        // Avoids both a redundant IPC round-trip per broker and (more
        // importantly) doubling the worst-case retry-exhaustion latency if
        // the order-process IPC channel is down at startup - a query that's
        // already proven to fail 15 times for broker A tells us nothing new
        // by failing 15 more times for broker B.
        let openTradesFetch: Promise<any[] | undefined> | null = null;
        const getOpenTradesOnce = (): Promise<any[] | undefined> => {
            if (!openTradesFetch) {
                openTradesFetch = fetchOpenTradesWithRetry(this.userId, 'BulkPcrStrategy', maxAttempts, retryDelayMs).then((trades) => {
                    if (!trades) Log.log('[BulkPcrStrategy] reconcile: order query exhausted retries - failing closed for every broker still pending reconciliation');
                    return trades;
                });
            }
            return openTradesFetch;
        };

        // Pair brokers are restored per side (<broker>_call / <broker>_put). A pre-pair bare-name
        // record (e.g. 'ant', 'kite') is migrated to its side (inferred from the tsym's CE/PE
        // suffix); anything else non-done is kept as a manual-review slot.
        const persistedPositions: Record<string, any> = { ...(persisted?.positions ?? {}) };
        for (const b of PAIR_BROKERS) {
            const legacy = persistedPositions[b];
            if (!legacy) continue;
            delete persistedPositions[b];
            if (legacy.phase === 'done') continue;
            if (legacy.phase === 'selling' && legacy.heldTsym) {
                const right = tsymRight(legacy.heldTsym);
                persistedPositions[slotKey(b, right)] = { ...legacy, broker: b, right, entryQuantity: legacy.targetQuantity };
            } else {
                persistedPositions[`${b}_legacy`] = { ...legacy, broker: b, phase: 'error' };
            }
        }
        const keys = new Set<string>();
        for (const b of brokers) {
            if (isPairBroker(b)) { keys.add(slotKey(b, CALL)); keys.add(slotKey(b, PUT)); }
            else keys.add(b);
        }
        for (const k of Object.keys(persistedPositions)) keys.add(k);

        // A finished slot (done/pending) saved on an earlier day is a closed cycle: restoring it left allBrokersFinished() false forever
        // for any configured broker with no slot (e.g. 'ant'), so the strategy sat in phase 'running' and every scheduled slot skipped
        // (2026-10-30 10:35-10:45). Unfinished slots from an earlier day are still restored, since they may be live at a broker.
        const persistedIsToday = persisted?.realizedDay === localDayKey();
        for (const key of keys) {
            const broker = brokerOfKey(key);
            const savedPos = persistedPositions[key];
            const persistedPos = !persistedIsToday && (savedPos?.phase === 'done' || savedPos?.phase === 'pending') ? undefined : savedPos;

            // Which side (CALL/PUT) this key represents, if any - derived from the key's own
            // structure (see slotKey() above), not from the broker's name. Every branch below is
            // driven by this value instead of a broker-name check.
            const keyRight = key !== broker ? (key === slotKey(broker, PUT) ? PUT : CALL) : undefined;

            if (persistedPos && (persistedPos.phase === 'done' || persistedPos.phase === 'pending')) {
                this.positions.set(key, { ...persistedPos });
                anyRestored = true;
                continue;
            }

            if (persistedPos?.phase === 'resting') {
                // A re-buy limit was resting at the broker when this process last stopped. Its hedge state (the other side) is
                // not known yet and a stale DAY order must not linger, so cancel it and keep whatever it filled (read back from
                // the broker), which then gets its normal exit.
                const pos: BrokerPosition = { ...persistedPos };
                this.positions.set(key, pos);
                anyRestored = true;
                if (pos.rebuy && pos.heldTsym) {
                    Log.log(`[BulkPcrStrategy] [${broker}] reconcile: a re-buy limit for ${pos.heldTsym} was resting (${pos.rebuy.filledQty}/${pos.rebuy.quantity} filled) - cancelling it and keeping what filled`);
                    // Cancelling the resting re-buy and protecting what it filled are orders: deferred to runDeferredRestoreActions.
                    pos.deferredSettle = true;
                    this.persistState();
                } else {
                    pos.phase = 'error';
                    Log.log(`[BulkPcrStrategy] [${broker}] ALERT: reconcile: persisted 'resting' re-buy has no order record - manual review required`);
                    this.persistState();
                }
                continue;
            }

            if (persistedPos?.phase === 'selling') {
                // A limit-sell exit was already resting for this broker when
                // this process last shut down. The broker-side pending-order
                // trackers (pendingLimitOrders.ts / breezePendingLimitOrders.ts)
                // are independently restart-safe and will keep polling that
                // same resting order to completion, feeding fills back
                // through updateTrade as usual. Falling through to the
                // 'error'/open-trades branches below instead would risk
                // calling placeExitSell again and placing a SECOND limit sell
                // for the same already-resting quantity - an oversell if both
                // eventually filled.
                //
                // BUT every resting sell chunk is a DAY order - the exchange
                // cancels/expires it unfilled at EOD regardless of what this
                // app believes. If sellPlacedAt is missing (persisted before
                // this field existed), falls on an earlier calendar day than
                // now, OR falls on today but today's market has already
                // closed since (a same-day restart after 15:25 - calendar
                // date alone isn't enough), the resting order is certainly
                // gone already, not "still resting" - live incident
                // 2026-09-24: both the Kite and Breeze legs' chunks from
                // 23-Sep expired unfilled at that day's EOD (Breeze's own
                // order book showed status "Expired" on all of them), leaving
                // the position with zero exit protection into the next day.
                // Detected here rather than trusted, and re-placed for the
                // remaining unsold quantity (soldQty/soldValue preserved, not
                // reset).
                //
                // Before any of that: confirm the position is still genuinely open at the
                // broker at all. Live incident 2026-10-15 - a position that had already been
                // squared off manually, outside this app, had its stale 'selling' state
                // resumed here purely from this persisted Mongo doc with no broker
                // confirmation, then (once the resting sell was rejected as a naked short with
                // no position to cover it) looped re-placing the identical doomed sell forever.
                // getOpenTrades is the same broker-truth signal the 'buying'/never-attempted
                // branch below already trusts - reused here rather than adding a second
                // broker-facing path. A failed query can't confirm either way, so it does NOT
                // treat the position as closed - that would be worse than the bug it's fixing.
                const openTrades = await getOpenTradesOnce();
                const matchingOpenTrade = openTrades?.find((t: any) => t.broker === broker && t.tsym === persistedPos.heldTsym);
                const stillOpenAtBroker = openTrades === undefined || matchingOpenTrade != null;
                if (!stillOpenAtBroker) {
                    Log.log(`[BulkPcrStrategy] [${broker}] reconcile: persisted exit state for ${persistedPos.heldTsym} says 'selling', but no matching open position was found at the broker - treating it as already closed and clearing the stale exit state (NOT resuming fill-watch or re-placing)`);
                    this.positions.set(key, { ...persistedPos, phase: 'done' });
                    anyRestored = true;
                    this.persistState();
                    continue;
                }

                // Considered on review: unlike the previous-trading-day branch below, this one
                // places no new order - it only resumes the poller's watch on a sell that's
                // ALREADY resting at the broker at whatever quantity it was given when placed.
                // The quantity-clamp fix below (liveOpenQty) exists because THAT branch chooses a
                // fresh quantity to place; there's nothing to clamp here since no placement
                // decision is made in this branch at all. A stale soldQty/targetQuantity here
                // only affects bookkeeping of a fill already in flight, not a new order size.
                const placedSameDay = persistedPos.sellPlacedAt != null && isStillWithinSameTradingSession(persistedPos.sellPlacedAt);
                if (placedSameDay) {
                    const pos = { ...persistedPos };
                    this.positions.set(key, pos);
                    anyRestored = true;
                    // The comment above this branch assumes the tick subscription survived the
                    // restart - true for THIS process (strategies), but not for the separate
                    // `data` process, which loses its own in-memory subscription map on its own
                    // restart. Found live 2026-10-21: after a restart cycle that touched both
                    // processes, this branch kept resuming 'selling' correctly but never
                    // re-subscribed, so no option tick ever reached processOptionQuote again -
                    // the opposite-side hedge trigger silently went dead despite the position
                    // otherwise looking perfectly healthy. watchTokenOnSource is idempotent
                    // (tokenRouter dedupes by refcount), so calling it here even when the
                    // subscription did survive is harmless.
                    this.watchSlot(pos);
                    if (this.isTrailSlot(pos) && pos.exitLimitPrice !== undefined) {
                        // The fired trail exit is persisted before its order is placed: confirm it is really resting,
                        // else forget it so the (restored, armed) trail fires again instead of waiting on nothing.
                        const resting = (await OrderClient.getInstance().getPendingSells(this.userId, broker, persistedPos.heldTsym).catch((e) => {
                            // Unreadable is not "nothing resting": leave the recorded trail exit in place (no second exit is placed).
                            Log.log(`[BulkPcrStrategy] [${broker}] reconcile: could not read resting sells for ${persistedPos.heldTsym} - keeping the recorded trail exit:`, e);
                            return null;
                        }))
                            ?.reduce((sum, o) => sum + o.quantity, 0);
                        if (resting === 0) {
                            Log.log(`[BulkPcrStrategy] [${broker}] reconcile: trail exit for ${persistedPos.heldTsym} was recorded but nothing is resting at the broker - the trail will fire again`);
                            pos.exitLimitPrice = undefined;
                            pos.exitPlacedAt = undefined;
                            this.persistState();
                        }
                    }
                    Log.log(`[BulkPcrStrategy] [${broker}] reconcile: restored in-flight limit-sell exit for ${persistedPos.heldTsym} (${persistedPos.soldQty}/${persistedPos.targetQuantity} filled so far) - resuming fill watch`);
                    continue;
                }

                if (isPastMarketClose()) {
                    // reconcile() itself is running after hours (e.g. an
                    // evening restart) - re-placing now would hit a closed
                    // exchange and fail immediately, same reason
                    // pendingLimitOrders.ts/breezePendingLimitOrders.ts defer
                    // an EOD-detected cancellation instead of re-placing
                    // on the spot. Restore the position as-is (still
                    // 'selling', no live resting order at the broker) without
                    // attempting a doomed placement - the next restart's
                    // reconcile() re-evaluates this exact branch and will
                    // succeed once it runs during market hours.
                    this.positions.set(key, { ...persistedPos });
                    anyRestored = true;
                    this.deferExit(key, persistedPos.targetQuantity - persistedPos.soldQty);
                    Log.log(`[BulkPcrStrategy] [${broker}] reconcile: persisted limit-sell exit for ${persistedPos.heldTsym} expired unfilled at EOD, but market is currently closed - deferring re-placement to the next restart during market hours (NOT auto-placing now)`);
                    continue;
                }

                let remaining = persistedPos.targetQuantity - persistedPos.soldQty;
                // BUG FIX 2026-10-15 (found on review): stillOpenAtBroker above only checks
                // WHETHER a position exists, not whether its quantity still covers the persisted
                // "remaining" amount. A partial manual sell outside the app between restarts
                // (e.g. targetQuantity=100, soldQty=40 persisted, but the user manually sold 30
                // of the remaining 60 at the broker) would otherwise re-place a sell for the
                // stale 60 - a naked short for the 30 that's no longer held. Clamp to whatever
                // the broker actually still shows open for this exact (broker, tsym).
                const liveOpenQty = matchingOpenTrade?.quantity;
                if (liveOpenQty != null && liveOpenQty < remaining) {
                    Log.log(`[BulkPcrStrategy] [${broker}] reconcile: persisted remaining qty=${remaining} for ${persistedPos.heldTsym} exceeds what the broker actually shows open (${liveOpenQty}) - some may have been sold outside the app; clamping to ${liveOpenQty}`);
                    remaining = liveOpenQty;
                }
                Log.log(`[BulkPcrStrategy] [${broker}] reconcile: persisted limit-sell exit for ${persistedPos.heldTsym} was placed on a previous trading day (sellPlacedAt=${persistedPos.sellPlacedAt ?? 'unset'}) - DAY-order validity means it has certainly expired unfilled at the broker; re-placing exit for remaining qty=${remaining}`);
                this.positions.set(key, { ...persistedPos });
                anyRestored = true;
                // A reconcile never trades: the re-placement is deferred to runDeferredRestoreActions (ticks, strategy enabled and loaded).
                this.deferExit(key, remaining);
                Log.log(`[BulkPcrStrategy] [${broker}] reconcile: exit re-placement for ${persistedPos.heldTsym} (remaining qty=${remaining}) deferred to housekeeping`);
                continue;
            }

            if (persistedPos) {
                // Any persisted phase reaching here is neither 'done'/'pending' nor
                // 'selling' (both handled above, and 'selling' always continues) - so
                // it's 'buying' (caught mid-buy, fill unknown - no tsym to reconcile
                // against), an already-'error' slot from a prior run, or a legacy shape.
                // getOpenTrades below can't tell "clean buy done, exit never attempted"
                // apart from "exit partially placed then failed" - blindly calling
                // placeExitSell here could place a SECOND resting sell on top of chunks
                // already resting from a failed attempt, an oversell if both fill. Fail
                // closed for every broker: stay in/move to 'error' and require the
                // manual review the original failure already called for. Skips the
                // redundant persistState() write if it was already 'error' - no actual
                // state change to record.
                //
                // EXCEPTION (live 2026-10-21): an 'error' slot that still has its tsym
                // recorded is worth one broker-truth check before giving up on it - the
                // exact incident that landed here was a duplicate-sell rejection on top
                // of a sell that was ALREADY resting and fine; the position itself was
                // never actually broken. Reusing the same getPendingSells check the
                // fresh-no-persisted-state fallback below already uses for this reason.
                if (persistedPos.phase === 'error' && persistedPos.heldTsym) {
                    const pendingSells: { quantity: number }[] = await OrderClient.getInstance()
                        .getPendingSells(this.userId, broker, persistedPos.heldTsym)
                        .catch((e) => {
                            // Unreadable reads as nothing resting, which leaves the slot in 'error' (manual review) - never a new exit.
                            Log.log(`[BulkPcrStrategy] [${broker}] reconcile: could not read resting sells for errored ${persistedPos.heldTsym} - leaving it for manual review:`, e);
                            return [] as { quantity: number }[];
                        });
                    const alreadyResting = pendingSells.reduce((sum, o) => sum + o.quantity, 0);
                    if (alreadyResting > 0) {
                        const pos: BrokerPosition = {
                            ...persistedPos,
                            phase: 'selling',
                            targetQuantity: alreadyResting,
                            soldQty: 0,
                            soldValue: 0,
                            sellPlacedAt: Date.now(),
                            // Reset the rejection streak - onOrderCancelled only guards on
                            // phase !== 'selling' (line ~887), so leaving the old count/
                            // timestamp in place would let the very next rejection
                            // immediately re-trip MAX_EXIT_REJECT_RETRIES and bounce
                            // straight back to 'error'.
                            exitRejectCount: 0,
                            exitLastRejectAt: undefined,
                        };
                        this.positions.set(key, pos);
                        anyRestored = true;
                        this.persistState();
                        // Same reason placeExitSellAtTargetPrice/the alreadyResting fallback
                        // below call this - ticks must reach processOptionQuote or the
                        // opposite-side hedge trigger can never evaluate.
                        this.watchSlot(pos);
                        Log.log(`[BulkPcrStrategy] [${broker}] reconcile: ${key} was 'error' but a resting exit sell for ${persistedPos.heldTsym} (qty=${alreadyResting}) is still confirmed at the broker - resuming fill watch instead of manual review`);
                        continue;
                    }
                }
                const alreadyError = persistedPos.phase === 'error';
                this.positions.set(key, { ...persistedPos, phase: 'error' });
                anyRestored = true;
                if (!alreadyError) this.persistState();
                Log.log(`[BulkPcrStrategy] [${broker}] reconcile: ${key} was '${persistedPos.phase}' at shutdown - manual review required, NOT auto-placing anything`);
                continue;
            }

            // Reached only when there's no persisted record at all for this key (every
            // persisted phase - done/pending/selling/anything else - was handled and
            // `continue`d above) - check the live broker/Mongo truth for a position a
            // crash left with a genuinely never-attempted exit.
            const openTrades = await getOpenTradesOnce();
            if (!openTrades) {
                Log.log(`[BulkPcrStrategy] [${broker}] reconcile: order query exhausted retries - failing closed`);
                this.positions.set(key, { broker, phase: 'error', heldTsym: null, heldToken: null, entryAvg: 0, targetQuantity: 0, soldQty: 0, soldValue: 0 });
                anyRestored = true;
                continue;
            }

            // getOpenTrades(userId) returns one entry per broker this user holds a
            // position on - except when this key represents one side of a two-sided
            // broker, where the other side can independently also be open under the
            // SAME broker name at once (ant's actual incident 2026-10-21: both legs
            // naked simultaneously). tsymRight() - the only reliable per-side signal,
            // since a buy Trade never sets `right` (see antExecutor.ts) - disambiguates
            // which of the two this key should claim. For a single-sided broker,
            // keyRight is undefined and this reduces to the original broker-only match.
            const brokerTrade = openTrades.find((t: any) =>
                t.broker === broker && (keyRight == null || tsymRight(t.tsym) === keyRight)
            );
            if (!brokerTrade) continue; // nothing open for this broker/side - stays untracked

            anyRestored = true;
            this.positions.set(key, {
                broker,
                phase: 'buying',
                heldTsym: brokerTrade.tsym,
                heldToken: String(brokerTrade.token),
                entryAvg: brokerTrade.price,
                targetQuantity: 0,
                soldQty: 0,
                soldValue: 0,
                // Only meaningful for a key that represents a side - right/entryQuantity
                // are never read for a single-sided broker slot (every reference to
                // pos.right/pos.entryQuantity in this file is inside ant-only rebuy/
                // opposite-side logic). entryQuantity must be the real open quantity so
                // a later +2 fill correctly triggers a rebuy (buyAndExit's guard
                // requires entryQuantity > 0).
                ...(keyRight != null ? { right: keyRight, entryQuantity: brokerTrade.quantity } : {}),
            });

            // Before placing a brand-new exit sell, check whether one already survived
            // from before whatever crash left this key with no persisted state (live
            // 2026-10-21: placeExitSellAtTargetPrice had run successfully once, earlier,
            // before the restart that triggered this whole reconcile path - the resting
            // sell it placed was still live at the broker). Placing a second sell on top
            // of it would oversell (offer more than brokerTrade.quantity against what's
            // actually held), which the broker reads as a naked short needing full margin
            // for the excess - this is what actually caused that incident's "Margin
            // Shortfall" rejection, not a broker netting bug. Broker-uniform (same check,
            // same shape, for every broker - degrades to "nothing pending" and the normal
            // placeExitSell path for a broker with no survivor).
            let pendingSells: { quantity: number }[] | null = null;
            for (let attempt = 1; attempt <= 3 && !pendingSells; attempt++) {
                pendingSells = await OrderClient.getInstance().getPendingSells(this.userId, broker, brokerTrade.tsym).catch((e) => {
                    Log.log(`[BulkPcrStrategy] [${broker}] reconcile: could not read resting sells for ${brokerTrade.tsym} (attempt ${attempt}/3):`, e);
                    return null;
                });
                if (!pendingSells && attempt < 3) await new Promise((r) => setTimeout(r, 1500));
            }
            if (!pendingSells) {
                // An unreadable answer is not "nothing resting": placing a second exit on top of a live one oversells (margin shortfall).
                const failedPos = this.positions.get(key)!;
                failedPos.phase = 'error';
                this.persistState();
                Log.log(`[BulkPcrStrategy] [${broker}] ALERT: reconcile could not confirm whether an exit sell is already resting for ${brokerTrade.tsym} - no exit placed, manual review required`);
                continue;
            }
            const alreadyResting = pendingSells.reduce((sum, o) => sum + o.quantity, 0);
            if (alreadyResting > 0) {
                const pos = this.positions.get(key)!;
                pos.phase = 'selling';
                pos.targetQuantity = alreadyResting;
                pos.soldQty = 0;
                pos.soldValue = 0;
                pos.sellPlacedAt = Date.now();
                this.persistState();
                // Same reason placeExitSellAtTargetPrice does this on its own success
                // path - ticks must reach processOptionQuote regardless of which path
                // confirmed the exit is in place, or the opposite-side hedge trigger can
                // never evaluate even once price has already moved past slDistance.
                this.watchSlot(pos);
                Log.log(`[BulkPcrStrategy] [${broker}] reconcile: found an already-resting exit sell for ${brokerTrade.tsym} (qty=${alreadyResting}) - resuming fill watch instead of placing a duplicate`);
                continue;
            }

            if (isPastMarketClose()) {
                // Same reasoning as the persisted 'selling' branch above: a
                // crash between the buy fill and the first placeExitSell call
                // (never persisted mid-flight, since 'buying' isn't a phase
                // this.persistState() is called for) can leave a live open
                // position with zero exit protection. If reconcile() itself
                // is running after hours, placing now would hit a closed
                // exchange and fail into phase='error' - defer instead; the
                // next restart's reconcile() re-runs this exact branch during
                // market hours and will place it then.
                Log.log(`[BulkPcrStrategy] [${broker}] reconcile: found open position ${brokerTrade.tsym} avg=${brokerTrade.price} qty=${brokerTrade.quantity} with no exit ever attempted, but market is currently closed - deferring exit placement to the next restart during market hours (NOT auto-placing now)`);
                this.deferExit(key, brokerTrade.quantity);
                continue;
            }

            Log.log(`[BulkPcrStrategy] [${broker}] reconcile: restored open position ${brokerTrade.tsym} avg=${brokerTrade.price} qty=${brokerTrade.quantity} - exit sell deferred to housekeeping (a reconcile never trades)`);
            this.deferExit(key, brokerTrade.quantity);
        }

        // BUG FIX 2026-10-15 (found on review): blindly setting 'running' whenever anyRestored
        // overrode the stillOpenAtBroker branch's per-broker phase='done' - nothing else would
        // ever flip the outer phase back to 'done' (that normally only happens via updateTrade's
        // allDone check, which this restart path never reaches), so isRunning() would report
        // true FOREVER and hasBrokerError() would report false (the broker position is 'done',
        // not 'error') - a silent, permanent hang invisible to BulkPcrAutoStartStrategy, which
        // has no way to tell it apart from a healthy in-progress cycle.
        if (anyRestored && this.allBrokersFinished()) {
            // Already disabled: nothing to persist (durablyDisable rewrites config.yml); just finish the cycle.
            if (this.enabled) this.durablyDisable('reconcile: every configured broker was already fully closed at the broker on restart');
            else this.phase = 'done';
        } else if (anyRestored) {
            this.phase = 'running';
        }
        // A broker locked out for today never resumes on restart: a restored open exit or pending slot is closed now,
        // so a crash between the trip and its close cannot leave a locked-out broker holding a position.
        for (const b of this.configuredBrokers()) {
            if (!isPairBroker(b) || !this.isBrokerStopped(b)) continue;
            if (!this.slotsOf(b).some((p) => (p.phase === 'selling' && this.mustClose(p)) || p.phase === 'pending')) continue;
            // Closing the positions is trading: deferred to runDeferredRestoreActions.
            this.pendingLockout.add(b);
            Log.log(`[BulkPcrStrategy] [${b}] reconcile: this broker is locked out for today and still holds slots - closing deferred to housekeeping`);
        }
    }

    // Exposes the outer one-shot reentrancy gate to callers outside this
    // class (BulkPcrAutoStartStrategy, the scheduled auto-arm wrapper) that
    // need to know "is a cycle actively in flight right now" before
    // deciding to re-arm. phase='done' (finished, waiting to be reset) and
    // phase='idle' (never run / already reset) both correctly report false -
    // both are safe states to re-arm from.
    isRunning(): boolean {
        return this.phase === 'running';
    }

    // isRunning() alone can't tell a healthy in-flight cycle apart from a
    // permanently stuck one: once any configured broker's position enters
    // phase='error' (a failed chunked buy or failed limit-sell placement),
    // the outer phase can never reach 'done' (requires EVERY broker 'done')
    // and reconcile() re-forces it back to 'running' on every restart too -
    // so isRunning() stays true indefinitely until a human calls reset()
    // after the manual review the 'error' phase already demands (see
    // enterOnBroker/placeExitSellAtTargetPrice's "manual review required"
    // logging). Exposed so BulkPcrAutoStartStrategy can log this case
    // distinctly from an ordinary "already running - skipping" line, which
    // otherwise looks identical for both.
    hasBrokerError(): boolean {
        // A latched broker the current cycle does not use (an auto-start re-arm drops it from the list) is not this cycle's problem.
        const used = this.configuredBrokers();
        return Array.from(this.liveRemainder).some((b) => used.includes(b)) || Array.from(this.positions.values()).some((p) => p.phase === 'error');
    }

    // Brokers that have a slot in 'error' or a possibly-live-remainder latch (the ones an auto-start must not arm).
    erroredBrokers(): BrokerName[] {
        const out = new Set<BrokerName>(this.liveRemainder);
        for (const p of this.positions.values()) if (p.phase === 'error') out.add(p.broker);
        return Array.from(out);
    }

    // Clears 'error' slots that provably hold nothing: the broker's live quantity of the slot's contract is 0 and this app tracks
    // no pending sell for it (live 2026-10-30: a flat book stayed latched for 11 slots until an admin reset). A slot whose contract
    // was never resolved (heldTsym null), a broker with a possibly-live-remainder latch, or any read failure stays latched - that is
    // the manual-review case. Returns true when no errored slot is left.
    async recoverFlatErrors(): Promise<boolean> {
        const client = OrderClient.getInstance();
        let changed = false;
        for (const [key, pos] of Array.from(this.positions.entries())) {
            if (pos.phase !== 'error' || !pos.heldTsym || this.liveRemainder.has(pos.broker)) continue;
            try {
                const [live, pendingSells] = await Promise.all([
                    client.getLiveQuantity(this.userId, pos.broker, pos.heldTsym),
                    client.getPendingSells(this.userId, pos.broker, pos.heldTsym),
                ]);
                if (live !== 0 || pendingSells.length > 0) continue;
            } catch (e: any) {
                Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.heldTsym} error slot kept: could not confirm it is flat: ${e?.message ?? e}`);
                continue;
            }
            Log.log(`[BulkPcrStrategy] [${pos.broker}] ${pos.heldTsym} error slot ${key} is flat at the broker with no pending sell - cleared to done`);
            pos.phase = 'done';
            pos.abandoned = true;
            pos.rebuyLimit = undefined;
            changed = true;
        }
        if (changed) {
            this.persistState();
            this.finishIfFlat();
        }
        return !this.hasBrokerError();
    }

    // keepStops: the auto-start re-arm path. It keeps today's loss-stop latches and realized P&L (the stop
    // must survive a re-arm). Without it (admin reset) the stops and latches are cleared; the day's realized P&L is kept too
    // (maxProfit / maxLoss keep measuring the real day) unless clearPnl is set.
    reset(opts?: { keepStops?: boolean; clearPnl?: boolean }): void {
        // The day's realized P&L (maxProfit) is not touched by a re-arm - it is cleared only by the admin reset below.
        this.phase = 'idle';
        // Stop tick routing for every held token before the slots are forgotten, or the tokens stay subscribed
        // (and routed to this strategy) for the life of the process.
        const heldSlots = Array.from(this.positions.values());
        this.positions.clear(); // first: unwatchSlot keeps a token while any other tracked slot still holds it
        for (const slot of heldSlots) this.unwatchSlot(slot);
        this.lastLtpByKey.clear();
        this.trails.clear();
        this.lastTrailPersistAt.clear();
        if (opts?.keepStops) {
            // Re-saves the state with no positions. Lockouts stay: a broker locked out today is not re-armed today.
            this.persistState();
            Log.log(`[${this.userId}] Reset for re-arm (day's lockouts and day P&L kept)`);
            return;
        }
        // A latch object exists only once its broker was evaluated since the process started, so after a restart the
        // maps can be missing a broker whose lockout is still persisted. Create all of them so clear() reaches every one.
        for (const broker of PAIR_BROKERS) {
            this.stopFor(slotKey(broker, CALL));
            this.stopFor(slotKey(broker, PUT));
            this.profitStopFor(broker);
        }
        for (const stop of this.stops.values()) void stop.clear();
        for (const stop of this.profitStops.values()) void stop.clear();
        this.stops.clear();
        this.profitStops.clear();
        if (opts?.clearPnl) { this.dayRealizedByBroker.clear(); this.profitBaselineByBroker.clear(); }
        this.clearLossCooldowns();
        for (const broker of this.configuredBrokers()) if (isPairBroker(broker)) this.pushCap(broker); // back to the configured cap
        this.liveRemainder.clear();
        if (opts?.clearPnl) {
            this.writer.enqueue(() => Mongo.getInstance()?.db.collection(STATE_COLLECTION).deleteOne({ userId: this.userId }));
        } else {
            void this.persistState(); // the state doc without positions or latches, still carrying the day's realized P&L
        }
        Log.log(`[${this.userId}] Reset via admin request${opts?.clearPnl ? ' (day P&L cleared too)' : ' (day P&L kept)'}`);
    }
}
