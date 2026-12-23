import { classifyRefusal, ownerSellCap } from './neverShortClass';
import { Trade } from '../../model/model';
import Log from '../../util/Log';
import { sleep } from '../../util/sleep';
import type { BrokerName } from '../../util/brokerName';

// ONE SELL AT A TIME per (broker, user, contract). A sell is invisible to every "is a sell already resting?" check (the pending tracker, the
// never-short guard's resting quantity) from the moment the broker call starts until it returns and the order is tracked (seconds on Prism).
// 2026-11-16 10:50: a target sell (protectLeg, 91.50) was in flight when the global max-profit trip asked the same question, saw nothing and
// placed a second full-quantity sell (90.50): two sells for one position. Every sell placement (limit or market) of a contract therefore runs
// under this lock, so the second one starts only after the first is tracked and then sees it (the guard clamps or refuses it). Not re-entrant:
// never call a locked sell from inside another one for the same key.
let SELL_LOCK_MAX_WAIT_MS = 60_000;
/** Test-only: shorten the bounded wait. Never called by production code. */
export function setSellLockMaxWaitMsForTest(ms: number): void { SELL_LOCK_MAX_WAIT_MS = ms > 0 ? ms : 60_000; }
const sellLocks = new Map<string, Promise<void>>();
export async function withSellLock<T>(broker: string, userId: string, tradingSymbol: string, fn: () => Promise<T>): Promise<T> {
    const key = `${broker}|${userId}|${tradingSymbol}`;
    const prev = sellLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    let tail = prev.then(() => mine);
    sellLocks.set(key, tail);
    // Bounded wait: one sell whose broker call hangs must not queue every later sell of this contract (a stop-loss, the 15:15 force close)
    // behind it forever. After the bound this one proceeds anyway (the never-short guard still protects against an over-sell).
    let waitTimer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([prev.then(() => false), new Promise<boolean>((r) => { waitTimer = setTimeout(() => r(true), SELL_LOCK_MAX_WAIT_MS); })]);
    if (waitTimer) clearTimeout(waitTimer);
    if (timedOut) {
        Log.log(`[order] ALERT: sell lock for ${key} still held after ${SELL_LOCK_MAX_WAIT_MS / 1000}s - proceeding without it`);
        // Later sells must queue behind THIS one, not behind the stuck holder (else each would wait another full bound).
        if (sellLocks.get(key) === tail) { tail = mine; sellLocks.set(key, tail); }
    }
    try {
        return await fn();
    } finally {
        release();
        if (sellLocks.get(key) === tail) sellLocks.delete(key);
    }
}

export type Exchange = 'NFO' | 'BFO' | 'NSE'; // NSE added for Breeze cash-equity orders
export type OptionExchange = Exclude<Exchange, 'NSE'>; // an option contract's exchange

// Thrown by every broker's cancelOrderOnX (kiteExecutor.ts, antExecutor.ts,
// prismExecutor.ts, breezeExecutor.ts) specifically when a post-cancel status
// recheck confirms the order actually filled, regardless of whether the
// broker's own cancel call succeeded or failed. A distinct type (not a plain
// Error) so a caller that must react differently to "already filled" than to
// a genuine cancel failure - e.g. orderProcess.ts's cancelAnyRestingLimitSell,
// which must skip a subsequent force-close squareOff for an already-filled
// position instead of double-selling it - can tell the two apart without
// string-matching an error message.
// filledQuantity is the actual confirmed-filled quantity as of the status
// recheck - NOT necessarily the order's full original quantity. A resting
// sell/buy can partially fill before the remainder is cancelled (Kite
// reports this as a 'CANCELLED' history record with a nonzero
// filled_quantity; AliceBlue/Breeze equivalently via filledQuantity/
// quantity-pending-cancelled), and a caller that assumes "already filled"
// always means "the whole order" will silently either double-sell the
// genuinely-still-open remainder or drop the real partial fill from
// bookkeeping entirely - see docs/status/gaps.md's "Partial-fill accounting" entry for
// the full incident history. Every caller of this error MUST use
// filledQuantity, never the order's own requested quantity, to decide how
// much is actually closed.
export class OrderAlreadyFilledError extends Error {
    readonly filledQuantity: number;
    constructor(orderId: string, filledQuantity: number) {
        super(`Order ${orderId} already filled (qty=${filledQuantity})`);
        this.name = 'OrderAlreadyFilledError';
        this.filledQuantity = filledQuantity;
    }
}

// NEVER-SHORT GUARD for brokers whose client layer has none (Kite has its own in Kite.getSellableQuantity). How much of a
// contract can still be sold without going net short: the broker's live net long position minus quantity already resting in
// sells. 2026-10-19: strategies re-sold their tracked quantity on retries and mass closes while earlier sells had already filled,
// leaving a naked short. Refuses when nothing is sellable and clamps when the request exceeds it. A live position that cannot be
// read leaves the request unchanged (logged): refusing blind would block stop-loss exits on a transient API error.
export async function neverShortSellable(args: {
    label: string;
    quantity: number;
    livePosition: () => Promise<number>;
    restingSellQuantity: number;
    // Quantity other users' strategies already rest as sells on the same contract and broker ACCOUNT (the position is netted per account).
    otherUsersRestingSellQuantity?: number;
    // Re-read ONCE, 2.5 s later, when the live position cannot cover the requested sell, before refusing or clamping (one retry only, user's
    // rule 2026-11-30: repeated reads draw 429s). Only
    // for a sell placed right after the entry fill (a target sell, a sell-back), where the positions endpoint can lag the fill: flat
    // (nothing booked yet) or PARTIAL (2026-11-25 10:00:48: ANT 195-lot buy, positions still showed the first 65-lot partial fill, so
    // the target sell was clamped 195 -> 65). A shortfall that remains after the re-read clamps/refuses. Never for a stop-loss/EOD
    // exit, which must not wait.
    recheckIfFlat?: boolean;
    // One line saying whether a sell made outside the platform explains a 'nothing sellable' refusal (bookkeeping.explainNeverShort). Diagnostic only,
    // bounded to 8 s, never throws.
    explainRefusal?: () => Promise<string>;
    // Owner awareness (bookkeeping.ownerHoldings): the owner's own open lots in the platform's book and every OTHER platform owner's lots of the same contract on
    // this broker account. Several strategies/users share one account, whose net position is ONE number: a sell may never take another owner's lots, so
    // when others hold the contract the sell is capped at this owner's own free lots (ownerSellCap). Undefined = not known / single owner.
    ownerHeld?: number;
    othersHeld?: number;
}): Promise<number> {
    const others = args.otherUsersRestingSellQuantity ?? 0;
    let live: number;
    try {
        live = await args.livePosition();
        // A positions endpoint can lag a fill by a few seconds (a target sell placed right after the entry fill, a sell-back right
        // after its buy): before refusing on a flat reading, look once more.
        if (args.recheckIfFlat && Number.isFinite(live) && live - args.restingSellQuantity - others < args.quantity) {
            await new Promise((r) => setTimeout(r, 2500));
            live = await args.livePosition();
        }
    } catch (e) {
        Log.log(`[order] NEVER-SHORT GUARD: could not read the live position for ${args.label} - selling the requested ${args.quantity} unverified:`, e);
        return args.quantity;
    }
    if (!Number.isFinite(live)) return args.quantity;
    const sellable = live - args.restingSellQuantity - others;
    const facts = { requested: args.quantity, live, ownResting: args.restingSellQuantity, othersResting: others, ownHeld: args.ownerHeld, othersHeld: args.othersHeld };
    if (sellable <= 0 && others > 0 && live - args.restingSellQuantity > 0) {
        // Not "nothing sellable" (callers read that text as "this leg's whole quantity already rests"): the quantity is held but another user's
        // resting sells cover it. Retried by the caller with its backoff; it becomes placeable when that order fills or is cancelled.
        Log.log(`[order] NEVER-SHORT GUARD held back a sell of ${args.quantity} ${args.label}: live=${live}, own resting sells=${args.restingSellQuantity}, other users' resting sells=${others} on the same account (cause class: other-owner-resting)`);
        throw new Error(`NEVER-SHORT GUARD: ${args.label} - the ${live - args.restingSellQuantity} still held are covered by other users' resting sells (${others}) on this account - refusing to sell ${args.quantity} for now`);
    }
    if (sellable <= 0) {
        const { cls, real } = classifyRefusal(facts);
        // A duplicate exit attempt (the owner's own resting sells already cover the broker's lots) is the guard doing its job, not a data fault: no ALERT.
        Log.log(`[order] ${real ? 'ALERT: ' : ''}NEVER-SHORT GUARD refused a sell of ${args.quantity} ${args.label} - nothing sellable (live=${live}, resting sells=${args.restingSellQuantity}, other users'=${others}, cause class: ${cls})${real ? '; position tracking is out of sync with the broker' : '; the quantity already rests as the owner\'s own sell(s)'}`);
        if (real && args.explainRefusal) {
            let timer: NodeJS.Timeout | undefined;
            const why = await Promise.race([
                args.explainRefusal().catch((e: any) => `cause check failed: ${e?.message ?? e}`),
                new Promise<string>((r) => { timer = setTimeout(() => r('cause check timed out'), 8000); }),
            ]);
            if (timer) clearTimeout(timer);
            Log.log(`[order] NEVER-SHORT cause for ${args.label}: ${why}`);
        }
        throw new Error(`NEVER-SHORT GUARD: nothing sellable for ${args.label} (live=${live}, resting=${args.restingSellQuantity}) - refusing to sell ${args.quantity}`);
    }
    let allowed = sellable;
    let cappedByOwner = false;
    const cap = ownerSellCap({ own: args.ownerHeld ?? 0, others: args.othersHeld ?? 0 }, args.restingSellQuantity);
    if (cap !== undefined && cap < allowed) { allowed = cap; cappedByOwner = true; }
    if (allowed <= 0) {
        Log.log(`[order] ALERT: NEVER-SHORT GUARD refused a sell of ${args.quantity} ${args.label} - the owner's own lots (${args.ownerHeld}) are all reserved by its resting sells (${args.restingSellQuantity}) and other platform owners hold ${args.othersHeld} of the same contract on this account (cause class: other-owner-lots)`);
        throw new Error(`NEVER-SHORT GUARD: nothing sellable for ${args.label} (own lots ${args.ownerHeld}, own resting ${args.restingSellQuantity}, other owners' lots ${args.othersHeld}) - refusing to sell ${args.quantity}`);
    }
    if (args.quantity > allowed) {
        Log.log(`[order] ALERT: NEVER-SHORT GUARD clamped a sell of ${args.label} from ${args.quantity} to ${allowed} (live=${live}, own resting=${args.restingSellQuantity}, other users' resting=${others}${cappedByOwner ? `, own lots=${args.ownerHeld}, other owners' lots=${args.othersHeld}` : ''}; cause class: ${cappedByOwner ? 'other-owner-lots' : 'broker-short'}) - position tracking is out of sync with the broker`);
        return allowed;
    }
    return args.quantity;
}

// The "nothing left to sell" result of a square-off whose resting sells already closed the position: a zero-quantity, complete Sell.
export function emptyExitTrade(userId: string, tsym: string, broker: BrokerName): Trade {
    const done = new Trade();
    done.tsym = tsym;
    done.quantity = 0;
    done.price = 0;
    done.action = 'Sell';
    done.status = 'COMPLETE';
    done.user = userId;
    done.broker = broker;
    return done;
}

// Cancels a broker's resting limit sells on one contract ahead of a market-style exit (squareOff), so both cannot fill and
// oversell (e.g. BulkPcr's resting target chunks). Each cancel rechecks for a fill (OrderAlreadyFilledError); a fill that landed in
// the race window is not booked yet (the poller books it), so it is subtracted from the quantity to sell. A cancel that fails for
// any other reason leaves the resting order's state unknown, so this throws rather than risk a double-sell.
// `openQuantity` reads the live bookkeeping size, since the poller may book a fill (shrinking it) while a cancel is in flight.
export async function cancelRestingSellsAheadOfExit(args: {
    pending: { orderId: string; action: string; exchange?: OptionExchange }[];
    cancel: (orderId: string, exchange?: OptionExchange) => Promise<void>;
    openQuantity: () => number | undefined;
    requested: number;
    label: string;
}): Promise<{ quantity: number; cancelledAny: boolean }> {
    const resting = args.pending.filter((o) => o.action === 'Sell');
    if (resting.length === 0) return { quantity: args.requested, cancelledAny: false };
    const openBefore = args.openQuantity();
    let filledNotBooked = 0;
    let cancelledAny = false;
    for (const order of resting) {
        try {
            await args.cancel(order.orderId, order.exchange);
            cancelledAny = true;
        } catch (e) {
            if (e instanceof OrderAlreadyFilledError) filledNotBooked += e.filledQuantity;
            else throw e;
        }
    }
    const openNow = args.openQuantity();
    let quantity = args.requested;
    if (openBefore !== undefined && openNow !== undefined) {
        // The smaller of the two views is right in both orderings (fill booked during the cancel, or not yet booked).
        quantity = Math.min(quantity, openNow, openBefore - filledNotBooked);
    } else {
        quantity = Math.min(quantity, args.requested - filledNotBooked);
    }
    if (filledNotBooked > 0 || cancelledAny) Log.log(`[order] ${args.label}: resting sell(s) settled (cancelled=${cancelledAny}, filledNotBooked=${filledNotBooked}) - selling ${quantity}`);
    return { quantity, cancelledAny };
}

// Shared cancel-then-recheck implementation for every broker's cancelOrderOnX
// (kiteExecutor/antExecutor/prismExecutor/breezeExecutor) - factored out
// after the same fix (always recheck status regardless of cancel
// success/failure; throw OrderAlreadyFilledError on a confirmed fill rather
// than swallowing or returning normally) had to be applied to all four
// independently, and two real regressions (cancel-failed+filled swallowed;
// cancel-succeeded+filled not surfaced) slipped through on one file before
// being caught by review and only then backported to the others. Each
// broker still owns its own cancel/isFilled/untrack calls (the actual
// broker API shapes genuinely differ), just not the control flow around them.
export async function cancelOrderWithFillRecheck(params: Parameters<typeof cancelAndRecheck>[0] & {
    // The pending-order poller marks the order "cancelling" for the whole call: a poll that lands between the broker's cancel and
    // our untrack sees CANCELLED, and without the mark it would tell the cancelled listeners, which re-place an exit for quantity a
    // force-close is already selling. A marked order still has its fills booked; only the untrack/notify is left to this caller.
    beginCancel: () => void;
    endCancel: () => void;
    // Called when the recheck finds a fill in the race window (OrderAlreadyFilledError): the order stays tracked so the poller books
    // that fill, but its eventual CANCELLED status must not reach the cancelled listeners: every caller of an explicit cancel
    // (force-closes, squareOff-ahead-of-exit, the hedge hand-off) sells or owns the rest itself, and a re-placed exit would sell it
    // twice. Cleared by untrack.
    silenceListeners: () => void;
}): Promise<void> {
    params.beginCancel();
    try {
        // false = the second post-cancel read failed and the order was left tracked: the poller will book any late partial from the
        // CANCELLED status, but must not tell the cancelled listeners (this caller owns the remainder), same as after a race-window fill.
        if (!(await cancelAndRecheck(params))) params.silenceListeners();
    } catch (e) {
        if (e instanceof OrderAlreadyFilledError) params.silenceListeners();
        throw e;
    } finally {
        params.endCancel();
    }
}

export async function cancelAndRecheck(params: {
    orderId: string;
    label: string; // e.g. 'cancelOrderOnAnt' - only used for log lines
    cancel: () => Promise<void>;
    // Actual confirmed-filled quantity as of the recheck (0 = not filled at
    // all) - NOT a boolean. A partial fill (some quantity filled, the rest
    // genuinely cancelled) must return that partial number, not collapse it
    // to true/false - see OrderAlreadyFilledError's own comment for why.
    //
    // terminal: whether the order has reached a FINAL state at the broker
    // (COMPLETE, or CANCELLED/REJECTED with nothing still resting) as of
    // this same recheck - i.e. no further fills are possible without a new
    // order. This is load-bearing specifically when cancel() itself FAILED
    // (see below): a cancel() call failing does NOT by itself mean the
    // order reached a terminal state - it can just as easily mean the
    // cancel API call failed for an unrelated/transient reason (network,
    // rate-limit, auth) while the order is still genuinely resting at the
    // broker, able to fill further after this function returns. Confirmed
    // via code review: an earlier version treated ANY confirmed partial
    // fill (filledQuantity > 0) as proof the unfilled remainder was gone,
    // regardless of whether cancel() actually succeeded - which let a
    // caller (e.g. squareOffOnBreeze) place a brand-new order for that same
    // "remainder" while the ORIGINAL order was still live for it too,
    // risking a double-sell if both eventually fill.
    isFilled: () => Promise<{ filledQuantity: number; terminal: boolean }>;
    untrack: () => void;
}): Promise<boolean> { // true = untracked; false = left tracked because the second post-cancel read could not be completed
    let cancelFailed = false;
    let cancelError: unknown;
    try {
        await params.cancel();
    } catch (e) {
        cancelFailed = true;
        cancelError = e;
        // Two args (not interpolated into the message) so Log.log's own
        // Error handling (full stack, not just toString()) applies.
        Log.log(`[order] ${params.label}: cancel failed for ${params.orderId} - re-checking status:`, e);
    }
    // isFilled() is itself a real network call and can fail independently of
    // the cancel above. Two things must both be true to reach untrack() at
    // the bottom: the recheck must have POSITIVELY confirmed "not filled"
    // (not merely failed to confirm either way), and the cancel must not
    // have failed either. If isFilled() throws, rethrow immediately instead
    // of falling through - confirmed via code review (two rounds): an
    // earlier version defaulted the unconfirmed case to "not filled" and let
    // it reach untrack() unconditionally, silently dropping tracking of an
    // order whose actual status was never established; before that, an even
    // earlier version let the isFilled() throw silently replace cancelError.
    // Prioritize cancelError when both calls failed - it's the more specific,
    // more actionable of the two for diagnosing a live incident.
    let filledQuantity: number;
    let terminal: boolean;
    try {
        ({ filledQuantity, terminal } = await params.isFilled());
    } catch (e) {
        Log.log(`[order] ${params.label}: status recheck failed for ${params.orderId} - leaving tracked, status unconfirmed:`, e);
        throw cancelFailed ? cancelError : e;
    }
    // Ambiguous case: cancel() failed AND the recheck shows the order is
    // still genuinely open (not terminal) - we cannot tell whether the
    // unfilled remainder is gone or still resting live, so we must not let
    // the caller treat this as resolved either way (not "safely closed" via
    // OrderAlreadyFilledError, not "safely untracked"). Surface the original
    // cancel failure and leave the order tracked so the next poll/attempt
    // re-evaluates it, instead of guessing.
    if (cancelFailed && !terminal) {
        Log.log(`[order] ${params.label}: cancel failed for ${params.orderId} and it's still open at the broker (filled so far: ${filledQuantity}) - leaving tracked, NOT treating the remainder as resolved`);
        throw cancelError;
    }
    if (filledQuantity > 0) {
        Log.log(`[order] ${params.label}: ${params.orderId} filled (qty=${filledQuantity}) in the cancel race window - leaving tracked so the next poll records the fill`);
        throw new OrderAlreadyFilledError(params.orderId, filledQuantity);
    }
    // cancel() failed but the recheck shows the order FINAL (terminal) with nothing filled: it was already cancelled/rejected before
    // our cancel ran (e.g. the placing path's own timeout cancel, live 2026-11-25 10:20 Breeze 'Modification/Cancellation of Order is
    // not possible: Please verify the order status'). It is confirmed not live, so this is a successful cancel, not a failure
    // (cancelFailed && !terminal already threw above; a filled order threw OrderAlreadyFilledError). An unreadable status never gets
    // here: the recheck throwing rethrows the cancel error (fail-closed).
    if (cancelFailed) Log.log(`[order] ${params.label}: cancel of ${params.orderId} failed but the broker shows it final with 0 filled (already cancelled/rejected) - treating as cancelled`);
    // A partial fill that happened while the cancel was being processed may not be visible in the first read after it: look once more
    // before untracking, or the tracker (which would book the partial from the CANCELLED status) never sees it.
    await sleep(1500);
    try {
        const second = await params.isFilled();
        if (second.filledQuantity > 0) {
            Log.log(`[order] ${params.label}: ${params.orderId} showed a fill (qty=${second.filledQuantity}) on the second post-cancel read - leaving tracked so the next poll records it`);
            throw new OrderAlreadyFilledError(params.orderId, second.filledQuantity);
        }
    } catch (e) {
        if (e instanceof OrderAlreadyFilledError) throw e;
        // The cancel is confirmed clean, so this must not be reported as a failure; but the read exists to catch a partial fill the first
        // read missed, so on failure leave the order tracked (the poller books any partial from the CANCELLED status) instead of untracking.
        Log.log(`[order] ${params.label}: second post-cancel read of ${params.orderId} failed - cancel was confirmed, leaving tracked so polling resolves it:`, e);
        return false;
    }
    params.untrack();
    return true;
}

// Broker-agnostic order-placement contract - see kiteExecutor.ts,
// antExecutor.ts, prismExecutor.ts for the concrete implementations, and
// getBrokerExecutor() (bookkeeping.ts) for how a user's configured broker
// resolves to one of these. Deliberately excludes broker-specific mechanics
// (Kite's GTT/buy-halt latch, ANT's bracket/cover order fields and
// AntOrderNotifyStream push-fill detection, Prism's raw Noren order fields)
// and contract *resolution* (AntContractMaster/KiteContractMaster/
// PrismContractMaster all differ genuinely) - both stay internal to each
// executor. Only the "place/close/cancel/poll a resolved order" surface is
// common.
export interface BuyRequest {
    userId: string;
    tradingSymbol: string;
    brokerToken: string; // broker-specific contract id (ANT token / Kite instrument_token / Prism token) - already resolved by the caller, opaque here
    quantity: number;
    exchange: Exchange;
    maxCost?: number; // see BrokerExecutor.marketBuy
    limitPrice?: number; // see BrokerExecutor.marketBuy
    // Optional protection - when both are set, the implementation protects the
    // position however that broker natively can:
    //   Kite: places a GTT after entry (or registers an in-app exitMonitor
    //     watch instead, per the placing user's useGTT setting).
    //   ANT: places a native bracket order (BO) at entry instead of a plain order.
    //   Prism: places a native cover order (product_type 'H') at entry.
    // Omit both for an unprotected/"bare" buy (ContinuousStrategy's use case -
    // it self-monitors every leg's target/adverse-level thresholds itself).
    target?: number;
    completeStop?: number;
    // Kite-only (for now): when set, each chunk's resting limit buy is
    // cancelled early if live LTP drifts this many points above that chunk's
    // own limit price, rather than waiting out getFillPrice's full timeout.
    // Omitted (or any other broker) = today's unmodified timeout-only behavior.
    driftCancelPoints?: number;
}

export interface BrokerPosition {
    tradingSymbol: string;
    instrumentId: string;
    quantity: number;
    avgPrice: number;
    exchange: string;
}

export type OptionRight = 'CE' | 'PE';
export type OptionIndex = 'NIFTY' | 'SENSEX';

export interface ResolvedContract {
    tsym: string;
    token: string; // always the ANT common token, never a broker's own instrument id (tick routing keys off it)
    exchange: 'NFO' | 'BFO';
}

export interface BrokerExecutor {
    readonly brokerName: BrokerName;

    // "Bare" ops: a single order with no GTT/bracket/cover protection, for strategies that self-monitor their legs.
    // `instrumentToken` is the ANT common token carried on Trade.token (brokers that need their own id resolve it).
    enterShort(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, exchange: 'NFO' | 'BFO'): Promise<Trade>;
    buyToClose(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, exchange: 'NFO' | 'BFO'): Promise<Trade>;
    // maxCost: the order is cut to the whole lots that fit in it at the order price (util/buyBudget.ts), or refused when not even one does.
    // hedge: a SimpleContinuous-family hedge buy (Kite and Breeze only; other executors ignore it): `waitMs` is its fill wait instead of BUY_FILL_WAIT, `atMarket` prices
    // it at the best offer (marketable) instead of the best bid.
    marketBuy(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, exchange: 'NFO' | 'BFO', maxCost?: number, limitPrice?: number, hedge?: { waitMs: number; atMarket?: boolean }): Promise<Trade>;
    marketSell(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, exchange: 'NFO' | 'BFO'): Promise<Trade>;
    placeLimitBuy(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, price: number, exchange: 'NFO' | 'BFO'): Promise<{ orderId: string }>;

    // Net open quantity of a contract, read live from the broker.
    getLiveQuantity(tradingSymbol: string): Promise<number>;

    // Read-only contract lookups. resolveContract: strike + right -> contract (nearest expiry; `expiryOffset` 1 = the next expiry, 2 = the one after, and
    // an explicit offset is never bumped by skipNearestExpiryDay). getContractByPriceRange: the
    // contract whose premium is closest to (and not below) minPremium. `skipNearestExpiryDay` (optional, any strategy): true = on the nearest
    // expiry's own day use the next expiry, false = never, undefined = settings.skipNearestExpiryOnExpiryDay. Breeze honours it too: its tsym has no
    // expiry, so every later order on it resolves the expiry from the leg's ANT token (resolveBreezeContract), which carries the week.
    resolveContract(index: OptionIndex, strike: number, right: OptionRight, skipNearestExpiryDay?: boolean, expiryOffset?: number): Promise<ResolvedContract>;
    getContractByPriceRange(underlyingLtp: number, optionType: 'CE' | 'PE', index: OptionIndex, minPremium: number, excludeStrikes: Set<number>, skipNearestExpiryDay?: boolean, maxPremium?: number): Promise<any>;

    // This broker's resting limit orders on one contract (the pending-order tracker's view).
    findPendingOrders(userId: string, tradingSymbol: string): { orderId: string; action: 'Buy' | 'Sell'; quantity: number; exchange: OptionExchange; seenFilled?: number }[];

    buy(request: BuyRequest): Promise<Trade>;

    // Matches the signature kiteExecutor.squareOffOnKite/antExecutor.squareOffOnAnt
    // already both happen to share exactly today - no change needed to this shape.
    // minSellPrice: a target exit's floor. Every chunk sells at or above it (the target is never reduced); a chunk whose market price is
    // below it rests at the floor instead of selling lower. Omitted for stop-loss and manual exits.
    squareOff(userId: string, tradingSymbol: string, quantity: number, exchange: Exchange, minSellPrice?: number): Promise<Trade>;

    // Optional: a sell above one freeze order, placed as orders of at most `freezeQty` WITHOUT waiting for the earlier fills; each fill is
    // booked as it arrives. Returns one Trade for what was confirmed sold and throws squareOffChunked's chunk errors. Kite implements it.
    squareOffSplit?(userId: string, tradingSymbol: string, quantity: number, exchange: Exchange, freezeQty: number, minSellPrice?: number): Promise<Trade>;

    // Optional: places a resting LIMIT sell at `limitPrice` instead of squareOff's
    // immediate (market or current-bid) exit - for a caller that must lock in a
    // specific price rather than accept whatever squareOff's own pricing gets
    // filled at (see BulkPcrStrategy's target-hit exit, added 2026-09-22 after a
    // blind MARKET square-off filled below entry on a stray tick). Returns as
    // soon as the order is resting, NOT once filled - the fill round-trips back
    // later via each broker's own pending-limit-order poller into the normal
    // bookkeeping.recordFill -> onFill -> strategy.updateTrade path. instrumentId
    // is the broker-agnostic token (ANT commonToken) already carried on Trade.token
    // for this position, needed by the pending-order tracker for the eventual fill.
    // Required: all four executors implement it.
    // `quantity` (when present) is what was actually placed: Kite's never-short guard can clamp a sell below the request.
    squareOffLimit(userId: string, tradingSymbol: string, instrumentId: string, quantity: number, exchange: Exchange, limitPrice: number): Promise<{ orderId: string; quantity?: number }>;

    // Changes the limit price of a resting sell in place (one broker write: lock profits re-prices instead of cancelling and placing again).
    // `quantity` is the order's own total quantity, which some brokers require on a modify. Throws when the broker refuses (the order is
    // then unchanged or already over: the caller cancels it with the fill re-check). The pending tracker's price follows a successful call.
    modifyLimitSell(userId: string, tradingSymbol: string, orderId: string, quantity: number, price: number, exchange: OptionExchange): Promise<void>;

    // Each broker's cancelOrderOnX implementation throws OrderAlreadyFilledError
    // (not a plain Error) specifically when its post-cancel status recheck
    // confirms the order actually filled, regardless of whether the broker's
    // own cancel call itself succeeded or failed - callers that must not then
    // also force-close the same quantity (e.g. cancelAnyRestingLimitSell)
    // check for this type to tell "already closed, don't touch again" apart
    // from a genuine cancel failure that still leaves the position open.
    // `exchange` (when the caller knows it, e.g. from the pending-order tracker) is used by brokers whose cancel API needs it (Breeze).
    cancelOrder(orderId: string, exchange?: OptionExchange): Promise<void>;
}

// After a cancel that raced a fill the order stays TRACKED until the poller books the fill and untracks it; the never-short guard counts a tracked
// sell as resting, so a replacement sell placed at once is refused (live 2026-11-20 11:44:19, lock-profits re-price: 'live=195, resting sells=455').
// Waits, bounded, until none of `orderIds` is tracked any more. Returns false (with an ALERT) when the wait ran out.
export const RACED_FILL_WAIT_MS = { max: 45_000, step: 500 }; // object so a unit test can shorten it
export async function waitUntilNotResting(findPending: () => { orderId: string }[], orderIds: string[], label: string): Promise<boolean> {
    const deadline = Date.now() + RACED_FILL_WAIT_MS.max;
    const stillTracked = () => findPending().some((o) => orderIds.includes(o.orderId));
    while (stillTracked()) {
        if (Date.now() >= deadline) {
            Log.log(`[order] ALERT: ${label}: order(s) ${orderIds.join(',')} filled in the cancel race but are still counted as resting after ${RACED_FILL_WAIT_MS.max / 1000}s (fill not booked yet) - continuing; a replacement sell may be refused by the never-short guard until the fill is booked`);
            return false;
        }
        await new Promise((r) => setTimeout(r, RACED_FILL_WAIT_MS.step));
    }
    Log.log(`[order] ${label}: raced fill(s) ${orderIds.join(',')} booked and no longer resting - continuing`);
    return true;
}
