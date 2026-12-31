import Log from '../../util/Log';
import { savePaperClosedTrade } from './paperStore';
import { ceilToTick, roundToTick } from '../../util/tick';
import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import Mongo from '../../tools/mongo';
import { ObjectId } from 'mongodb';
import { readOpenContracts, saveOpenContracts, type OpenContract } from './openContracts';
import Kite from '../../kite/Kite';
import ANT from '../../ant/ANT';
import Breeze from '../../breeze/Breeze';
import BreezeContractMaster, { indexNameFor, breezeTsym, breezeLegacyTsym } from '../../breeze/BreezeContractMaster';
import { Trade } from '../../model/model';
import { UserContext, closeUserAccount, isAdminEmail } from '../../user';
import { isRealUser } from '../../util/realUser';
import { beginnerBuy, beginnerQuantity } from '../../beginnerBuy';
import { PUT, CALL, UNKNOWN_USER_LOSS_LIMIT, DEFAULT_LOT_LIMIT, DEFAULT_MAX_INVESTMENT, INDEX_LOT_SIZE, NIFTY_FREEZE_QUANTITY, SENSEX_FREEZE_QUANTITY } from '../../constants';
import * as exitMonitor from './exitMonitor';
import { collapseFillsByOrderId, netFifoLots, pairFillsFifo, netWithShortCover, averageCost } from './fillNetting';
import { recordOrderOwner, loadOrderOwners, loadOrderOwnerRows } from './orderOwners';
import { setOwnerHoldingsLookup } from './neverShortClass';
import { foreignSellExcess, soleSellWhenFlat, piecesForShortfall } from './foreignSells';
import { ForeignSellWatch, type WatchReason } from './foreignSellWatch';
import { antOrderAveragePrices } from '../../ant/tradeBook';
import { timedFillsFromKite, timedFillsFromAnt, timedFillsFromBreeze, timedFillsFromPrism, describeRowKeys, parseBrokerTime, type TimedBook } from './timedFills';
import configService from '../../prism/ConfigService';
import { drawdownDecision } from '../../prism/percentConfig';
import { levelRules, normalizeLevel } from '../../levelRules';
import { lossBudgetStop, lossBudgetStopPrice, effectiveLimits, EffectiveLimits } from '../../levelLimits';
import { startOfWeek } from '../../util/weekWindow';
import AntContractMaster from '../../ant/AntContractMaster';
import { normalizeBrokerName, normalizeBrokerList } from '../../util/brokerName';
import { lastLiveDayMs } from '../../util/optionTsym';
import { localDayKey } from '../../strategy/dayKey';
import { isWithinTradingWindow } from '../../util/marketHours';
import { exchangeForTsym } from '../../util/underlyings';
import { isGlobalMaxProfitLatched } from '../../strategy/globalMaxProfitLatch';
import type { BrokerName } from '../../util/brokerName';
import { platformShareOfFills, openCostByContract, brokerImpliedRealized, platformRealizedByContract, compareRealized, likelyCause, type BookFill, type OpenLot } from '../../util/realizedReconcile';
import { orderKey, orderKeyOf, orderIdFilter, stampOrderKey, noteOrderId } from '../../util/orderKey';

// One row of a broker's position list, normalised across the four brokers (see OrderBookkeeping.readBrokerRows). `tsyms` and `tokens` are every
// spelling/id the platform may have stored for the contract; `soldQty`/`soldValue` are TODAY's sells at the broker (absent where the broker does not report them).
type BrokerRow = { tsyms: string[]; tokens: string[]; qty: number; soldQty?: number; soldValue?: number; ltp?: number };
type BrokerKey = BrokerName;
// One contract where the platform's open quantity exceeds the broker's net, with what a non-platform sell explains (bookForeignSellShortfall).
interface ForeignShortfall { tsym: string; platformQty: number; brokerQty: number; shortfall: number; excessQty: number; foreignBuyQty: number; foreignSellQty: number; pieces: ReturnType<typeof foreignSellExcess>['pieces']; untimedOrders: string[]; mixedProducts: boolean; ambiguousTsym: boolean }
type BrokerFill = { orderId: string; action: 'Buy' | 'Sell'; tsym: string; token?: string; qty: number; price: number };
export type EodMismatchKind = 'unattributedFill' | 'partialUnattributable' | 'brokerExcess' | 'brokerShort' | 'sellWithoutBuy' | 'realizedGap';
export type RealizedDiffRow = { broker: string; tsym: string; brokerRealized: number; platformRealized: number; diff: number; tolerance: number; cause: string };
export type EodMismatch = { kind: EodMismatchKind; broker: BrokerKey; tsym: string; brokerQty?: number; mongoQty?: number; note?: string };
export type EodBrokerReport = { ok: boolean; skipped?: string; error?: string; attributed?: number; bookedFills: number; bookedFlat: number; repairedClosed: number; mismatches: EodMismatch[] };
export type MongoRestoreResult = { ok: boolean; restored: number; contracts: number; skippedExpired: string[]; skippedUnknownToken: string[]; skippedNoToken: string[]; error?: string };

// Open-P&L pricing gets a short budget: it runs inside every buy's drawdown check, so a slow quote must not stall an order.
const OPEN_PNL_TIMEOUT_MS = 4_000;
const OPEN_PNL_LOG_EVERY_MS = 60_000;
// Per-source budgets inside that total: the ANT REST quote (ANT_HTTP_TIMEOUT_MS is 15 s, which on 2026-11-19 hung on one contract at every
// check and left the loss counted as 0), then the position's own broker last price. Both rows are priced in parallel.
const OPEN_PNL_ANT_QUOTE_MS = 2_000;
const OPEN_PNL_BROKER_PRICE_MS = 1_500;
// A price last seen live this recently still stands in when both live sources fail.
const OPEN_PNL_STALE_PRICE_MS = 120_000;
// A contract with a live GTT: a sell on it may be the GTT's own exit, which the GTT poll (60 s) books; the foreign-sell check leaves such a sell alone this long.
const GTT_EXIT_GRACE_MS = 2 * 60_000;
// Event-driven non-platform-sell booking (see OrderBookkeeping.foreignWatch). Settle: long enough for the platform's own fill booking that is about to land
// (the confirm step adds a second broker read 3 s later); a refusal waits less, its caller is already stuck. One run per (broker, contract) per 15 s.
const FOREIGN_WATCH_SETTLE_MS = 5_000;
const FOREIGN_WATCH_REFUSAL_SETTLE_MS = 2_000;
const FOREIGN_WATCH_MAX_WAIT_MS = 20_000;
const FOREIGN_WATCH_MIN_GAP_MS = 15_000;
interface ForeignOutcome { state: 'booked' | 'already' | 'untimed' | 'mixed' | 'none' | 'multi'; text: string; at: number; orders: string[] }

// Local YYYY-MM-DD, same key as PnlStop's latch day.
function dayKeyLocal(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Order-process-local replacement for Monitor's bookkeeping (trades/closedTrades,
// risk limits, order<->user attribution, P&L). Ported from src/monitor.ts, with
// everything quote-driven removed: no AntStream subscribe/unsubscribe. Target/SL
// exits are a GTT placed once at entry (see kiteExecutor.ts) for users with
// useGTT=true; for useGTT=false users, exitMonitor.ts watches the tick feed
// piped in from `data` (see orderProcess.ts) and squares off in-app instead.
// Strategy notification (Monitor.strategyMap) is replaced by fillListeners,
// pushed out over the order<->strategies IPC socket by orderProcess.ts.

// Breeze's underlying breezeconnect SDK calls have no configured HTTP
// timeout anywhere (unlike ANT's ANT_HTTP_TIMEOUT_MS-bound axios instance or
// kiteconnect's own default) - a hung/slow Breeze call inside
// reconcileBreezePositions would otherwise never resolve, and since
// orderProcess.ts's canPlaceOrder/squareOff/openTrades/placeOrderWithPendingGuard
// all now await reconcileInFlight (see that file's comment), a stuck Breeze
// reconcile would block every user's order placement AND square-off/
// emergency-stop indefinitely, not just Breeze's own. Bounds the promise so
// reconcileBreezePositions's existing catch-and-continue behavior (see below)
// kicks in on a timeout too, same as a genuine rejection.
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type FillListener = (userId: string, trade: Trade) => void;
type PositionsChangedListener = () => void;
type DrawdownBreachListener = (userId: string) => void;

interface UserSettings {
    lossLimit: number;
    lotLimit?: number;
    // Per-user overrides of the global levelRules limits (rupees; maxTrades a count); undefined = the global value (see effectiveLimits).
    weeklyLossLimit?: number;
    perTradeLossLimit?: number;
    maxProfit?: number;
    maxTrades?: number;
    maxInvestment?: number;
    // Per-broker investment caps (BulkPcr `maxInvestmentByBroker`, keyed by canonical broker name). A broker without an entry uses maxInvestment.
    maxInvestmentByBroker?: Record<string, number>;
    investmentMode?: string;
    accountCapital?: number;
    useGTT?: boolean;
    broker?: 'kite' | 'ant' | 'breeze';
    brokers?: string[]; // a frontend buy is placed independently on each (admin only); a multi-broker strategy block's list (see getUserBrokers)
    perOrderCap?: number;
    strategyCapital?: number;
    manualTarget?: number;
    manualCompleteStop?: number;
    proficiencyLevel?: 'beginner' | 'advanced'; // picks settings.levelRules
    contractor?: boolean; // a contractor-portal user (role 'contractor'): sized from forecast.orders.maxInvestment
    accountClosed?: boolean;
    closedAtMs?: number; // when this process closed the account (see updateUserSettings)
}

// One reservation per in-flight, not-yet-resolved buy request. A Set<string>
// can't represent two concurrent pending orders for the same user (a second
// add() is a no-op, and a single delete() would wipe out both) - that's
// exactly the gap this whole fix closes, so this must be a per-user list.
interface PendingOrder {
    orderId?: string; // set for a resting limit buy once placed, so its fill or cancel releases THIS reservation (see releaseReservationForOrder)
    filledInContext?: boolean; // a fill booked inside the owning request already consumed part of estimatedValue
    estimatedLots: number;  // always 1: a conservative reservation - real
                             // quantity isn't always known yet (see buyIndex/
                             // antBuyIndex, which resolve it inside the
                             // broker executor)
    estimatedValue: number; // mirrors canPlaceOrder's estimatedOrderValue
                             // param; 0 when the caller didn't have one
                             // (buyIndex/antBuyIndex) - those get lot-limit
                             // protection while pending but not investment-
                             // limit protection
    broker?: string;        // which broker this reservation is for - lets
                             // releasePending/pendingValue scope to the same
                             // (user, broker) pair maxInvestment now gates on
                             // (see canPlaceOrder's own comment); undefined
                             // for a caller that never resolved one (treated
                             // as "any broker" by the broker-scoped filters)
}

// Bound on any Mongo call the fill path awaits. A hung socket must not stall
// fill handling; a timed-out ledger read resolves to the caller's fallback
// (drawdown reads then report 'unknown' - buys blocked, nothing liquidated).
const LEDGER_TIMEOUT_MS = 5_000;
// A closed-trade row that keeps failing is retried until it lands (flushed on every fill and on a timer);
// the failure is logged at error level every this-many attempts rather than on each one.
const CLOSED_ROW_ERROR_LOG_EVERY = 20;
const CLOSED_ROW_FLUSH_INTERVAL_MS = 60_000;
const RECENTLY_LANDED_MS = 30_000;
function withFallbackTimeout<T, F>(p: Promise<T>, ms: number, fallback: F, label: string): Promise<T | F> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<F>((resolve) => {
        timer = setTimeout(() => {
            Log.log(`[order] ${label} timed out after ${ms}ms`);
            resolve(fallback);
        }, ms);
    });
    return Promise.race([p.finally(() => clearTimeout(timer)), timeout]);
}

class OrderBookkeeping {
    trades: Trade[] = [];
    closedTrades: Trade[] = [];
    // Separate ledger for a strategy's legitimate SHORT positions (e.g. ButterflyStrategy's
    // sell-to-open legs) - deliberately NOT `trades` above, which every existing Buy/Sell
    // branch in _processTradeEvent treats as long-only (see recordShortFill's own comment).
    // Keyed identically to `trades`: (tsym, user, broker).
    shortTrades: Trade[] = [];
    private orderUserMap: Map<string, string> = new Map();
    private pendingOrdersByTsym: Map<string, string[]> = new Map();
    userPnL: Map<string, number> = new Map();
    pendingOrders: Map<string, PendingOrder[]> = new Map();
    // Square-off (exit/sell) in-flight guard, keyed by `${userId}:${tsym}` -
    // set synchronously at the very top of squareOffOnAnt (antExecutor.ts),
    // before any await, and released in a finally block there. Prevents a
    // manual square-off and exitMonitor's (or the drawdown-breach handler's)
    // auto-triggered exit from both issuing a live SELL order for the same
    // trade when they fire close together. Entirely separate from
    // pendingUsers/pendingOrders (the BUY-side reservation, unrelated - square-off
    // never goes through canPlaceOrder) - do not merge the two.
    pendingSquareOffs: Set<string> = new Set();
    // brokerOrderId values already processed by recordFill, so a redelivered
    // fill event (reconnect replay, webhook retry) doesn't double-book P&L.
    // In-memory/per-process-lifetime only - matches this file's existing
    // in-memory-state conventions (see CLAUDE.md).
    private processedFillIds: Set<string> = new Set();
    // Fill ids whose booking threw after the raw doc may have been written (see recordFill).
    private failedBookingFillIds: Set<string> = new Set();
    // Buys booked in part while their order could still fill (Trade.partOfLiveOrder): the quantity and value of the order booked so far, so a later
    // report of its cumulative fill books only the rest. After a restart the stored fill docs say the same (storedLiveBuy).
    private livePartialBuys: Map<string, { quantity: number; value: number }> = new Map();
    // Fill ids whose Sell/Buy was verifiably applied to the in-memory position in this process (set only after _processTradeEvent returned). The ONLY
    // proof a parked-Sell entry may be cleared by id on an early return: "processed" (id claimed, possibly mid-booking) or "stored in Mongo" (raw doc
    // exists, memory not proven) are not. When unsure the entry stays parked: an extra ALERT is acceptable, a lost one is not.
    // Only SELL ids are recorded (a parked entry is always a Sell), through markSellBooked. Growth: processedFillIds is never pruned either (no delete
    // other than the failed-booking release), so this set, a subset of it, lives and grows the same way - per process.
    private bookedFillIds: Set<string> = new Set();
    // The ONE place a Sell is declared booked into this process's memory: records the proof and clears that order's parked entry.
    private markSellBooked(id: string | undefined | null, broker: string | undefined): void {
        if (id == null || id === '') return;
        this.bookedFillIds.add(this.fk(broker, id)); // broker|id: ANT and Prism issue colliding Noren-style ids
        this.dropParked(this.fk(broker, id));
    }
    // Sell fills that arrived with an unusable price and were deliberately NOT booked (see recordFill); cleared when the same order is later booked.
    private unresolvedFills: Map<string, { tsym: string; user: string; broker?: string; quantity: number; brokerOrderId?: string; at: Date; alertedAt?: number; seen: number }> = new Map();
    private unresolvedKey(t: { broker?: string; user?: string; tsym: string }): string { return `${t.broker ?? 'kite'}|${t.user || 'Default'}|${t.tsym}`; }
    // A parked Sell is keyed broker|orderId (a bare id collided across brokers: one broker's booking cleared another broker's parked Sell).
    private parkedKey(t: { broker?: string; user?: string; tsym: string; quantity: number; brokerOrderId?: string }): string {
        return t.brokerOrderId != null ? this.fk(t.broker, t.brokerOrderId) : `${this.unresolvedKey(t)}|noid|${Number(t.quantity)}`;
    }
    // One entry per distinct fill. The Trade event carries no stable identity besides brokerOrderId (no exchange trade id / fill time), so an
    // id-less fill is keyed broker|user|tsym|qty: a redelivery (poller / sync every cycle) refreshes that entry instead of adding one. Two
    // genuinely distinct id-less unpriced Sells of the same size on one contract collapse into one entry (accepted: the alert still shows).
    private static readonly MAX_UNRESOLVED = 200;
    // Parked entries are mirrored in Mongo ('unresolvedSells', _id = the map key): written on park, deleted on every clear, reloaded by
    // restoreOpenTradesFromMongo. Without it an order-process restart (which restores open positions from Mongo and reads no broker) lost the
    // parked Sell, its repeated ALERT and the trade-book sync trigger while the position stayed open. Write failures are logged, memory still holds.
    private persistParked(key: string): void {
        const f = this.unresolvedFills.get(key);
        if (!f) return;
        try {
            const col = Mongo.getInstance()?.db?.collection('unresolvedSells');
            if (!col) return;
            const { alertedAt: _a, ...doc } = f;
            Promise.resolve(col.replaceOne({ _id: key } as any, { ...doc, updatedAt: new Date() } as any, { upsert: true }))
                .catch((e: any) => Log.log(`[order] ALERT: could not persist parked Sell ${key} (memory still holds it; lost on restart):`, e?.message ?? e));
        } catch (e: any) { Log.log(`[order] ALERT: could not persist parked Sell ${key}:`, e?.message ?? e); }
    }
    private dropParked(key: string): void {
        if (!this.unresolvedFills.delete(key)) return;
        try {
            const col = Mongo.getInstance()?.db?.collection('unresolvedSells');
            if (!col) return;
            Promise.resolve(col.deleteOne({ _id: key } as any))
                .catch((e: any) => Log.log(`[order] ALERT: could not delete persisted parked Sell ${key} (it may reappear after a restart):`, e?.message ?? e));
        } catch (e: any) { Log.log(`[order] ALERT: could not delete persisted parked Sell ${key}:`, e?.message ?? e); }
    }
    // Startup (called at the end of restoreOpenTradesFromMongo, after positions are restored). Reloads today's parked Sells whose contract is still
    // open for that broker/user; entries from an earlier day or for a contract that is flat now are moot and are deleted.
    async restoreUnresolvedSells(): Promise<number> {
        let n = 0;
        try {
            const col = Mongo.getInstance()?.db?.collection('unresolvedSells');
            if (!col) return 0;
            const rows: any[] = await col.find({}).toArray();
            for (const r of rows) {
                let key = String(r._id);
                const broker = r.broker ?? 'kite', user = r.user || 'Default';
                // A row whose _id is not the canonical '<broker>:<orderId>' (written with the bare order id, or with the interim 'broker|id' form) is re-keyed
                // to it (the old document is removed below). Id-less rows keep their own key.
                const legacyKey = r.brokerOrderId != null && key !== this.fk(broker, r.brokerOrderId) ? key : undefined;
                if (legacyKey) key = this.fk(broker, r.brokerOrderId);
                if (this.unresolvedFills.has(key)) continue;
                const at = new Date(r.at);
                const open = this.trades.some((x) => (x.broker ?? 'kite') === broker && (x.user || 'Default') === user && x.tsym === r.tsym && Number(x.quantity) > 0);
                if (!open || !(at.getTime() >= OrderBookkeeping.startOfDay().getTime())) { await col.deleteOne({ _id: r._id } as any); continue; }
                this.unresolvedFills.set(key, { tsym: r.tsym, user, broker: r.broker, quantity: Number(r.quantity), brokerOrderId: r.brokerOrderId, at, seen: Number(r.seen) || 1 });
                if (legacyKey) { this.persistParked(key); await col.deleteOne({ _id: r._id } as any); }
                n++;
            }
            if (n > 0) Log.log(`[order] ALERT: ${n} parked unresolved Sell(s) restored from Mongo after a restart (position still open, Sell not booked): ${this.getUnresolvedFills().map((f) => `${f.user} ${f.tsym} qty ${f.quantity} order ${f.brokerOrderId ?? 'unknown'}`).join('; ')}`);
        } catch (e: any) {
            Log.log('[order] ALERT: could not reload parked unresolved Sells from Mongo:', e?.message ?? e);
        }
        return n;
    }
    private parkUnresolvedSell(t: Trade): void {
        const key = this.parkedKey(t);
        const prev = this.unresolvedFills.get(key);
        this.unresolvedFills.set(key, { tsym: t.tsym, user: t.user || 'Default', broker: t.broker, quantity: Number(t.quantity), brokerOrderId: t.brokerOrderId, at: prev?.at ?? new Date(), alertedAt: prev?.alertedAt, seen: (prev?.seen ?? 0) + 1 });
        this.persistParked(key);
        while (this.unresolvedFills.size > OrderBookkeeping.MAX_UNRESOLVED) {
            const oldest = this.unresolvedFills.keys().next().value as string;
            const ev = this.unresolvedFills.get(oldest);
            this.dropParked(oldest);
            Log.log(`[order] ALERT: unresolved-sell list is full (${OrderBookkeeping.MAX_UNRESOLVED}); evicted the oldest parked Sell without it being booked: user ${ev?.user}, ${ev?.tsym}, broker ${ev?.broker ?? 'kite'}, qty ${ev?.quantity}, order ${ev?.brokerOrderId ?? 'unknown'}${OrderBookkeeping.seenText(ev) ? `, ${OrderBookkeeping.seenText(ev)}` : ''}`);
        }
    }
    // Called only after a Sell was newly booked. Clears (a) the parked entry of this same order id, (b) an id-less parked entry of the same
    // broker/user/tsym and the same quantity, (c) every parked entry of the broker/user/tsym once the tracked position is flat. Booking the
    // same fill as pieces (parked 75, booked 50+25) cannot match by quantity, and decrementing a parked quantity by any booked Sell would
    // wrongly shrink it for an unrelated Sell; flat is the unambiguous proof that no unbooked sold quantity remains for that contract.
    // The already-processed early return calls clearParkedSellById, but ONLY when this process verifiably booked that id into memory (bookedFillIds):
    // an id claimed by a delivery still mid-booking (which may yet throw) or one merely found stored in Mongo proves nothing and stays parked. Only
    // that order's own entry may go - never the quantity or flat rules, which are limited to a Sell booked just now. (An unpriced redelivery returns before it.)
    private clearParkedSellById(t: Trade): void {
        if (t.action === 'Sell' && t.brokerOrderId != null && this.bookedFillIds.has(this.fk(t.broker, t.brokerOrderId))) this.dropParked(this.fk(t.broker, t.brokerOrderId));
    }
    // hadRow: the contract had a tracked row when this Sell was booked. A Sell against an untracked contract booked nothing, so it is no proof
    // the contract is flat (untracked != closed): the flat rule is skipped then.
    private clearParkedSells(t: Trade, hadRow = true): void {
        if (!hadRow) return; // a Sell that reduced no tracked row proves nothing was booked: every parked entry stays
        if (t.brokerOrderId != null) this.dropParked(this.fk(t.broker, t.brokerOrderId));
        this.dropParked(`${this.unresolvedKey(t)}|noid|${Number(t.quantity)}`);
        const broker = t.broker ?? 'kite', user = t.user || 'Default';
        if (this.trades.some((x) => (x.broker ?? 'kite') === broker && (x.user || 'Default') === user && x.tsym === t.tsym && Number(x.quantity) > 0)) return;
        for (const [k, v] of this.unresolvedFills) {
            if ((v.broker ?? 'kite') !== broker || v.user !== user || v.tsym !== t.tsym) continue;
            Log.log(`[order] Parked Sell dropped by the flat rule (${t.tsym} is flat after order ${t.brokerOrderId ?? 'unknown'}): user ${v.user}, broker ${broker}, qty ${v.quantity}, order ${v.brokerOrderId ?? 'unknown'}, seen ${v.seen}x`);
            this.dropParked(k);
        }
    }
    // An entry with an order id counts redeliveries of that order; only an id-less entry merges distinct same-size sells.
    // `seen` counts every delivery including the first, so an id-bearing entry reports seen-1 redeliveries ('' when there were none).
    private static seenText(f?: { brokerOrderId?: string; seen: number }): string {
        if (!f) return 'seen 0x';
        if (f.brokerOrderId != null) return f.seen > 1 ? `redelivered ${f.seen - 1}x` : '';
        return `seen ${f.seen}x`;
    }
    getUnresolvedFills() { return [...this.unresolvedFills.values()]; }
    // Set by the order process: asked (debounced there) to re-read the broker's trade book when a Sell is parked for an unusable price.
    private unresolvedSellHandler?: (broker: string, tsym: string) => void;
    setUnresolvedSellHandler(fn: ((broker: string, tsym: string) => void) | undefined): void { this.unresolvedSellHandler = fn; }
    // Repeated ALERT (once per `repeatMs` per order) for a parked Sell still unbooked after `ageMs`. Returns the entries alerted.
    alertStaleUnresolvedFills(now = Date.now(), ageMs = 15 * 60_000, repeatMs = 15 * 60_000) {
        const out: { tsym: string; user: string; broker?: string; quantity: number; brokerOrderId?: string; at: Date; seen: number }[] = [];
        for (const f of this.unresolvedFills.values()) {
            if (now - f.at.getTime() < ageMs) continue;
            if (f.alertedAt !== undefined && now - f.alertedAt < repeatMs) continue;
            f.alertedAt = now;
            Log.log(`[order] ALERT: Sell fill still NOT booked after ${Math.round((now - f.at.getTime()) / 60_000)} min (unusable price): user ${f.user}, ${f.tsym}, broker ${f.broker ?? 'kite'}, qty ${f.quantity}, order ${f.brokerOrderId ?? 'unknown'}${f.seen > 1 ? (f.brokerOrderId != null ? `, ${OrderBookkeeping.seenText(f)}` : `, seen ${f.seen}x (same-size id-less sells collapse into this entry)`) : ''} - the position is still open in memory; this entry clears only when this process books that Sell into a tracked position (a redelivery with a usable price, or a sync from the broker's trade book); a restart restore does not clear it, otherwise book it manually`);
            out.push(f);
        }
        return out;
    }
    // Raw-doc inserts still in flight, by broker order id: a retry waits for them so its stored-doc lookup is not racing the write.
    private pendingFillInserts: Map<string, Promise<unknown>> = new Map();
    // Per-session, per-user set of drawdown-warning thresholds (80, 100) already
    // notified, so a losing streak doesn't spam a fresh notification per trade.
    private notifiedThresholds: Map<string, Set<number>> = new Map();
    // The session figure (userPnL) and the 80%/100% warnings are per trading day: a process left running overnight must not compare a
    // multi-day total with the per-session loss limit. (The drawdown BLOCK reads closedTrades by day/week and was never affected.)
    private pnlDay = localDayKey();
    private rollPnlDay(): void {
        const today = localDayKey();
        if (today === this.pnlDay) return;
        this.pnlDay = today;
        this.userPnL.clear();
        this.notifiedThresholds.clear();
    }
    userSettingsCache: Map<string, UserSettings> = new Map();
    private fillListeners: FillListener[] = [];
    // Broker order ids of sells the BROKER itself executed (a GTT target/stop that fired), booked by the GTT poll. Not stored in Mongo. A fill
    // listener (mirror.ts) reads it to tell a broker-side exit, which the matching admin GTT performs by itself, from a sell this platform placed.
    // Keyed broker|orderId (a Prism/ANT order with the same bare id is not a GTT exit); use markGttExit / isBrokerOwnedExit / gttFiredId.
    private readonly brokerOwnedExitOrderIds = new Set<string>();
    // Sell order id -> id of the Kite GTT whose trigger placed it (set by the GTT poll before it books the exit). recordFill reads it: a GTT-fired exit
    // sold ONE lot, so the row's other GTTs (the other lots' exits) stay live while lots remain.
    private readonly gttFiredOrders = new Map<string, number>();
    /** Ids of GTTs the platform saw fire (this process): never untracked broker GTTs. */
    firedGttIds(): number[] { return Array.from(this.gttFiredOrders.values()); }
    // Sells of the admin's own lots beside a mirrored copy (splitSell.ts): booking one leaves the position's GTT (the copy's) alive.
    private keepGttSells = new Set<string>();
    keepGttsOn(broker: string, orderId: string | number): void { this.keepGttSells.add(this.fk(broker, orderId)); }
    markGttExit(broker: string, orderId: string | number, gttId: number): void { const k = this.fk(broker, orderId); this.brokerOwnedExitOrderIds.add(k); this.gttFiredOrders.set(k, gttId); }
    isBrokerOwnedExit(broker: string | undefined, orderId: string | number | undefined): boolean { return orderId != null && orderId !== '' && this.brokerOwnedExitOrderIds.has(this.fk(broker, orderId)); }
    // Kite GTT support injected by kiteExecutor (this module cannot import it): the order ids that triggered GTTs of the platform's open rows placed
    // at the broker (those sells are the platform's own, whether or not the GTT poll has booked them yet), and a poll that books them.
    private gttSupport?: { exitOrderIds: () => Promise<Set<string>>; poll: () => Promise<void>; bookOrphan: (trade: Trade, gtt: any) => Promise<boolean> };
    registerGttSupport(s: { exitOrderIds: () => Promise<Set<string>>; poll: () => Promise<void>; bookOrphan: (trade: Trade, gtt: any) => Promise<boolean> }): void { this.gttSupport = s; }

    /** Open quantity the platform holds on one contract of one broker ACCOUNT, split into `userId`'s own rows and every other platform owner's. Rows are
     *  keyed (broker, contract, owner): two brokers sharing an instrument token, or two owners on one contract name, never share a row. */
    ownerHoldings(broker: string, tsym: string, userId: string): { own: number; others: number; otherOwners: number } {
        let own = 0, others = 0; const owners = new Set<string>();
        for (const t of this.trades) {
            if ((t.broker ?? 'kite') !== broker || t.tsym !== tsym) continue;
            const q = Number(t.quantity);
            if (!(q > 0)) continue;
            if (t.user === userId) own += q; else { others += q; owners.add(t.user); }
        }
        return { own, others, otherOwners: owners.size };
    }
    private positionsChangedListeners: PositionsChangedListener[] = [];
    private drawdownBreachListeners: DrawdownBreachListener[] = [];

    /** True when this broker order id was already booked (or is being booked) in this process. */
    // Fill-identity key. Broker order ids are only unique WITHIN a broker: ANT (Alice Blue) and Shoonya/Prism both issue Noren-style numbers
    // (live 2026-11-25: ANT buy 26112500161991 collided with a Prism buy of another contract stored at 11:17, so the ANT fill was dropped as
    // 'already stored in Mongo' and never registered in memory). Every fill dedupe set/lookup is therefore scoped by broker.
    // Mongo filter for a broker's rows: Kite rows may carry a legacy 'Zerodha' spelling, rows older than the broker field carry none.
    private static brokerFilter(broker: string): any { return { $in: broker === 'kite' ? ['kite', /^\s*zerodha\s*$/i, null] : [broker, null] }; }
    // The ONE key every in-memory order-id set/map uses: `<broker>:<orderId>` (util/orderKey.ts).
    private fk(broker: string | undefined, id: string | number): string { return orderKey(broker, id); }
    isFillProcessed(orderId: string, broker: string = 'kite'): boolean { return this.processedFillIds.has(this.fk(broker, orderId)); }

    onFill(listener: FillListener) {
        this.fillListeners.push(listener);
    }

    // Registered from orderProcess.ts (which has access to both broker
    // executors - bookkeeping.ts can't import them, they already import it,
    // same problem exitMonitor.ts's onExit(broker, handler) solves). Fired
    // from _processTradeEvent when a closing trade pushes the user past the
    // daily or weekly drawdown limit, so the listener can square off their
    // remaining open positions.
    onDrawdownBreach(listener: DrawdownBreachListener) {
        this.drawdownBreachListeners.push(listener);
    }

    // Broader than onFill - fires on every trades/closedTrades mutation
    // (fills, closes, and target/SL edits), not just completed fills. Feeds
    // GET /positionstream's per-user SSE push in the frontend process.
    onPositionsChanged(listener: PositionsChangedListener) {
        this.positionsChangedListeners.push(listener);
    }

    private notifyPositionsChanged() {
        for (const l of this.positionsChangedListeners) {
            try { l(); } catch (e) { Log.log('[order] ALERT: a positions-changed listener threw (the others still ran):', e); }
        }
    }

    // Public entry point for callers outside this class that can't call
    // notifyPositionsChanged() directly (see exitMonitor.ts's onPriceUpdate,
    // wired up in orderProcess.ts - exitMonitor.ts can't import this module
    // directly, since this module already imports exitMonitor.ts).
    triggerPositionsChanged(): void {
        this.notifyPositionsChanged();
    }

    // `settings` may still carry the pre-migration names (a frontend/strategies process on the previous build): they are mapped on entry.
    updateUserSettings(user: string, rawSettings: UserSettings & { investmentAmount?: number; allottedCapital?: number }) {
        const { investmentAmount, allottedCapital, ...settings } = rawSettings;
        if (settings.accountCapital === undefined && investmentAmount !== undefined) settings.accountCapital = investmentAmount;
        if (settings.strategyCapital === undefined && allottedCapital !== undefined) settings.strategyCapital = allottedCapital;
        // A closure this process made moments ago may not be in the user document yet, so a push built from a document that has not
        // caught up must not re-open the account. Once the closure is older than the persist window the document is authoritative
        // again, which is how an admin clearing accountClosed in Mongo takes effect without a restart.
        const prev = this.userSettingsCache.get(user);
        const recentlyClosed = prev?.accountClosed === true && Date.now() - (prev.closedAtMs ?? 0) < 60_000;
        const closed = settings.accountClosed === true || recentlyClosed;
        this.userSettingsCache.set(user, { ...settings, accountClosed: closed, closedAtMs: closed ? (prev?.closedAtMs ?? Date.now()) : undefined });
    }

    // The limits a real user is held to: the admin's per-user value, else the global levelRules percent of their capital (src/levelLimits.ts).
    effectiveLimitsFor(user: string): EffectiveLimits {
        const c = this.userSettingsCache.get(user);
        return effectiveLimits({ lossLimit: isRealUser(user) ? c?.lossLimit : undefined, weeklyLossLimit: c?.weeklyLossLimit, perTradeLossLimit: c?.perTradeLossLimit, maxProfit: c?.maxProfit, maxTrades: c?.maxTrades },
            c?.proficiencyLevel, c?.accountCapital, configService.getConfig().settings as any);
    }

    getUserLossLimit(user: string): number {
        if (isRealUser(user) && !this.isContractorUser(user)) return this.effectiveLimitsFor(user).dailyLoss;
        return this.userSettingsCache.get(user)?.lossLimit ?? UNKNOWN_USER_LOSS_LIMIT;
    }

    getUserLotLimit(user: string): number {
        return this.userSettingsCache.get(user)?.lotLimit ?? DEFAULT_LOT_LIMIT;
    }

    // `broker` selects that broker's own cap: today's runtime override (a BulkPcr loss-trip cut, see setBrokerInvestmentCap), else the
    // configured per-broker cap, else the user's single cap. Without `broker` it is the user's single cap.
    getUserMaxInvestment(user: string, broker?: string): number {
        const settings = this.userSettingsCache.get(user);
        if (broker) {
            const override = this.brokerCapOverride.get(`${user}|${broker}`);
            if (override && override.day === localDayKey()) return override.cap;
            const configured = settings?.maxInvestmentByBroker?.[broker];
            if (configured !== undefined) return configured;
        }
        return settings?.maxInvestment ?? DEFAULT_MAX_INVESTMENT;
    }

    // Runtime per-(user, broker) cap for the rest of the local day. Kept apart from userSettingsCache because a config reload
    // replaces that whole entry (updateUserSettings) and must not undo the day's cuts; a stale day's override is ignored.
    private brokerCapOverride = new Map<string, { day: string; cap: number }>();
    setBrokerInvestmentCap(user: string, broker: string, cap: number): void {
        this.brokerCapOverride.set(`${user}|${broker}`, { day: localDayKey(), cap });
    }

    getUserUseGTT(user: string): boolean {
        return this.userSettingsCache.get(user)?.useGTT ?? true;
    }

    // A strategy with no explicit `userId:` in config.yml runs under its own
    // type name as a pseudo-user (StrategyFactory.createStrategy: userId =
    // config.userId || config.type) - there's no real per-email user account
    // for that pseudo-user, so userSettingsCache (populated from the Users
    // collection, keyed by email) never has an entry for it, and every
    // strategy's own `broker:` config field was silently ignored, always
    // falling back to the 'kite' default below regardless of what was
    // configured. Used only as a FALLBACK, after userSettingsCache, in
    // getUserBroker below - a real user's own account-level broker
    // preference must still win over a strategy's config broker if that
    // strategy was ever given an explicit `userId:` equal to a real email
    // (config's broker overriding a human's own setting with no log/error
    // would be a silent, surprising precedence hazard otherwise).
    private getStrategyConfigBroker(user: string): 'kite' | 'ant' | 'breeze' | undefined {
        const strategy = configService.getInstances().find((s) => (s.userId || s.type) === user);
        return strategy?.broker ? (normalizeBrokerName(strategy.broker) as 'kite' | 'ant' | 'breeze') : undefined;
    }

    getUserBroker(user: string): 'kite' | 'ant' | 'breeze' {
        const userBroker = this.userSettingsCache.get(user)?.broker;
        return userBroker ? (normalizeBrokerName(userBroker) as 'kite' | 'ant' | 'breeze') : this.getStrategyConfigBroker(user) ?? 'kite';
    }

    // The brokers a user trades on, each independently: `brokers` when set (a real user's: admin only, enforced where it is saved; a strategy
    // pseudo-user's: its block's list, when it names several - may include prism / paper), else just the user's one broker. Always at least one.
    getUserBrokers(user: string): BrokerName[] {
        const list = Array.from(new Set(normalizeBrokerList(this.userSettingsCache.get(user)?.brokers))) as BrokerName[];
        return list.length > 0 ? list : [this.getUserBroker(user)];
    }

    // A user on several brokers has every limit (lot limit, account capital, sizing) counted PER BROKER, like a strategy's maxInvestment:
    // each broker's leg must not be blocked by, or sized against, what the other brokers hold. undefined = the user-wide count (one broker).
    private limitScope(user: string, broker?: string): string | undefined {
        return broker !== undefined && this.getUserBrokers(user).length > 1 ? broker : undefined;
    }

    getUserPerOrderCap(user: string): number | undefined {
        return this.userSettingsCache.get(user)?.perOrderCap;
    }

    // undefined signals "no per-user override" - callers fall back to their
    // own strategy-level config.yml value (see ContinuousStrategy.capitalCheck).
    getUserAllottedCapital(user: string): number | undefined {
        return this.userSettingsCache.get(user)?.strategyCapital;
    }

    // undefined signals "no per-user override" - callers fall back to
    // config.yml's global settings.manualTarget/manualCompleteStop (see
    // kiteExecutor.ts/antExecutor.ts's target/stopLoss point resolution).
    getUserTargetPoints(user: string): number | undefined {
        return this.userSettingsCache.get(user)?.manualTarget;
    }

    getUserStopLossPoints(user: string): number | undefined {
        return this.userSettingsCache.get(user)?.manualCompleteStop;
    }

    getUserContext(email: string): UserContext {
        const cache = this.userSettingsCache.get(email);
        const accountCapital = cache?.accountCapital ?? 0;
        return {
            email,
            lossLimit: cache?.lossLimit ?? UNKNOWN_USER_LOSS_LIMIT,
            lotLimit: cache?.lotLimit ?? DEFAULT_LOT_LIMIT,
            investmentMode: (cache?.investmentMode ?? 'investmentAmount') as 'lotCount' | 'investmentAmount',
            accountCapital,
            availableAmount: accountCapital - this.getCurrentInvestment(email),
        };
    }

    // Fallback only - callers that already resolved a contract from a broker's own contract
    // master (AntContractMaster/KiteContractMaster/BreezeContractMaster) should pass that
    // contract's own lotSize instead (see orderProcess.ts's resolveChunkedBuyQuantity), since
    // this name-based guess doesn't recognize every index and a wrong guess sizes an order to
    // a quantity the broker rejects as not a multiple of the real lot size (live 2026-10-21,
    // SENSEX sized against this 65 default instead of its real 20).
    getInstrumentLotSize(tsym: string): number {
        if (tsym.startsWith('BANKNIFTY')) return 15;
        if (tsym.startsWith('FINNIFTY')) return 25;
        if (tsym.startsWith('SENSEX')) return INDEX_LOT_SIZE.SENSEX;
        return INDEX_LOT_SIZE.NIFTY;
    }

    // Broker-agnostic manual-buy sizing: an explicit quantity always wins; otherwise a user on investmentMode='investmentAmount' gets as
    // many lots as their remaining capital (net of pending reservations) covers at the given price, and everyone else one lot. One lot
    // is the documented floor, and every fallback to it is logged. The capital-derived lots are then clamped, each clamp logged, to what
    // the account may actually place: the per-order cap and (only when `clampToFreeze`) the exchange freeze quantity; a frontend manual buy is NOT clamped to it, the executor splits it into freeze-sized orders. There
    // is deliberately NO lot-count cap in this mode (user decision 2026-11-13): only capital, per-order cap and the freeze limit apply. `contractLotSize` is the resolved contract's own lot size (preferred over the
    // name-based guess, see getInstrumentLotSize).
    // `contractorBudget` (contractors only): the rupees this one order may use, replacing forecast.orders.maxInvestment for it (a Research Analyst's first
    // recommendation order gets a share of it, Add More the rest). `strict`: refuse when it does not buy one whole lot, instead of the one-lot floor.
    // A Beginner (a real, known account that is neither Advanced, a contractor nor an admin): buys by settings.beginnerBuy.
    isBeginnerBuyer(userId: string): boolean {
        const cache = this.userSettingsCache.get(userId);
        return !!cache && isRealUser(userId) && !this.isContractorUser(userId) && !isAdminEmail(userId) && normalizeLevel(cache.proficiencyLevel) !== 'advanced';
    }

    // settings.beginnerBuy.investmentAmount in whole lots, but never fewer than the minimum quantity: the amount picks the strike (beginnerBuy.ts)
    // and is not a limit on the order. The account capital left and the per-order cap are limits: refused when they cannot cover the minimum.
    private resolveBeginnerQuantity(userId: string, tsym: string, price: number, lotSize: number, broker?: string): number {
        const ctx = this.getUserContext(userId);
        const { investmentAmount, minQuantity } = beginnerBuy(configService.getConfig().settings as any);
        let limit = this.getUserPerOrderCap(userId) ?? Infinity;
        if (ctx.accountCapital > 0) {
            const scope = this.limitScope(userId, broker);
            limit = Math.min(limit, ctx.accountCapital - this.getCurrentInvestment(userId, scope) - this.pendingValue(userId, scope));
        }
        const quantity = beginnerQuantity(price, lotSize, investmentAmount, minQuantity, limit);
        if (!quantity) throw Object.assign(new Error(`${tsym} at ${price > 0 ? price : 'no usable price'}: the minimum quantity of ${minQuantity} cannot be bought${limit < Infinity ? ` within Rs ${Math.max(0, Math.floor(limit))}` : ''} - not placed`), { orderNotPlaced: true });
        Log.log(`[order] beginner buy sizing for ${userId} ${tsym}: ${quantity} @ ${price} (amount ${investmentAmount}, limit ${limit})`);
        return quantity;
    }

    resolveManualBuyQuantity(userId: string, tsym: string, price: number, explicitQuantity?: number, contractLotSize?: number, stopLossPoints?: number, contractorBudget?: { amount: number; strict?: boolean }, clampToFreeze = true, broker?: string): number {
        if (explicitQuantity != null) return explicitQuantity;
        const lotSize = contractLotSize && contractLotSize > 0 ? contractLotSize : this.getInstrumentLotSize(tsym);
        if (this.isContractorUser(userId)) return this.resolveContractorQuantity(userId, tsym, price, lotSize, contractorBudget);
        if (this.isBeginnerBuyer(userId)) {
            const quantity = this.resolveBeginnerQuantity(userId, tsym, price, lotSize, broker);
            const freeze = tsym.startsWith('SENSEX') ? SENSEX_FREEZE_QUANTITY : NIFTY_FREEZE_QUANTITY;
            return clampToFreeze ? Math.min(quantity, Math.floor(freeze / lotSize) * lotSize) : quantity;
        }
        const ctx = this.getUserContext(userId);
        if (ctx.investmentMode !== 'investmentAmount') {
            // Lot count is the size of ONE order (not a daily cap): a real user buys that many lots each time.
            return isRealUser(userId) ? lotSize * Math.max(1, Math.floor(this.userSettingsCache.get(userId)?.lotLimit ?? 1)) : lotSize;
        }
        if (!(price > 0)) {
            Log.log(`[order] manual buy sizing for ${userId} ${tsym}: no usable price (${price}) - falling back to one lot (${lotSize})`);
            return lotSize;
        }
        const scope = this.limitScope(userId, broker);
        const available = scope === undefined ? ctx.availableAmount - this.pendingValue(userId) : ctx.accountCapital - this.getCurrentInvestment(userId, scope) - this.pendingValue(userId, scope);
        if (!(available > 0)) {
            Log.log(`[order] manual buy sizing for ${userId} ${tsym}: no capital left (account ${ctx.accountCapital}, available ${available}) - falling back to one lot (${lotSize})`);
            return lotSize;
        }
        const perLot = price * lotSize;
        let lots = Math.max(1, Math.floor(available / perLot));
        const capitalLots = lots;
        const perOrderCap = this.getUserPerOrderCap(userId);
        if (perOrderCap !== undefined && lots * perLot > perOrderCap) lots = Math.max(1, Math.floor(perOrderCap / perLot));
        // The per-trade loss budget (levelRules.maxLossPerTradePercent) does NOT shrink the quantity (user decision 2026-11-25): the order is sized from the
        // capital above. It is enforced as an exit instead - see lossBudgetStopPoints / tightenStopToLossBudget.
        // `clampToFreeze` false (frontend manual buys, 2026-11-17): the quantity may exceed one exchange freeze order because the executor
        // places it as several orders (chunkedOrder.manualBuyChunked). A caller that places ONE order (a resting limit entry) keeps the clamp.
        if (clampToFreeze) {
            const freeze = tsym.startsWith('SENSEX') ? SENSEX_FREEZE_QUANTITY : NIFTY_FREEZE_QUANTITY;
            lots = Math.max(1, Math.min(lots, Math.floor(freeze / lotSize)));
        }
        Log.log(`[order] manual buy sizing for ${userId} ${tsym}: ${lots} lot(s) x ${lotSize} @ ${price} (capital allows ${capitalLots}, available ${available}${perOrderCap !== undefined ? `, per-order cap ${perOrderCap}` : ''}${lots < capitalLots ? ' - clamped by the account limits' : ''})`);
        return lots * lotSize;
    }

    // The rupees one trade of this user may lose (their own per-trade limit, else levelRules.<level>.maxLossPerTradePercent x accountCapital), for a
    // real account only: not a contractor (own budget path), not a strategy's pseudo-user; no limit and no capital -> undefined (no budget).
    lossBudgetFor(user: string): number | undefined {
        if (this.isContractorUser(user) || this.isStrategyUser(user)) return undefined;
        const cache = this.userSettingsCache.get(user);
        if (!cache) return undefined;
        const budget = this.effectiveLimitsFor(user).perTradeLoss;
        return budget > 0 ? budget : undefined;
    }

    // The stop distance (points) to attach to a frontend manual buy of `quantity` at `price` so the position is SOLD when its loss reaches the loss
    // budget: the nearer of the order's / user's / global stop and the budget distance for the whole position (this buy plus any open position on the
    // same contract and broker: an add-more is budgeted against the combined position). Returns the configured stop unchanged when no budget applies
    // (explicit quantity, contractor, strategy, lotCount mode). Callers pass the result as the order's stopLossPoints.
    lossBudgetStopPoints(userId: string, broker: string, tsym: string, quantity: number, price: number, stopLossPoints: number | undefined, explicitQuantity?: number): number | undefined {
        if (explicitQuantity != null) return stopLossPoints;
        const configured = stopLossPoints ?? this.getUserStopLossPoints(userId) ?? (Number(configService.getConfig().settings?.manualCompleteStop) || undefined);
        const budget = this.lossBudgetFor(userId);
        if (budget === undefined) return stopLossPoints;
        const own = this.trades.find((t) => t.tsym === tsym && t.user === userId && (t.broker ?? 'kite') === broker);
        const r = lossBudgetStop({ budget, newQty: quantity, price, stopPoints: configured, existingQty: own?.quantity, existingAvg: own?.price });
        if (!r) return stopLossPoints;
        if (r.belowTick) Log.log(`[order] ALERT: loss budget ${Math.round(budget)} over ${quantity + (own?.quantity ?? 0)} qty of ${tsym} (${userId}) is under one tick per share - the stop is held at one tick (${r.points}); the position cannot be held to the budget`);
        Log.log(`[order] loss budget ${Math.round(budget)} for ${userId} ${tsym}: qty ${quantity}${own ? ` + open ${own.quantity}` : ''} @ ${price} -> stop ${r.points} pts${r.tightened ? ` (tightened from ${configured ?? 'unset'})` : ' (the configured stop is already tighter)'}`);
        return r.points;
    }

    // After a manual buy has booked (every chunk, an add-more) and on restart restore: the merged position's stop is raised, never lowered, to the loss
    // budget stop for its WHOLE quantity and average cost, re-armed in the exit monitor. A looser broker exit (Kite GTT of an earlier lot, ANT bracket) gets an in-app hard stop at the budget stop (trade.hardStopPrice); kiteExecutor.reprotectToBudget replaces the GTTs. Returns true when it changed.
    tightenStopToLossBudget(userId: string, broker: string, tsym: string): boolean {
        const row = this.trades.find((t) => t.tsym === tsym && t.user === userId && (t.broker ?? 'kite') === broker);
        const budget = this.lossBudgetFor(userId);
        if (!row || budget === undefined || row.strategy || row.stopLossPrice == null || !(row.quantity > 0)) return false;
        const need = lossBudgetStopPrice(budget, row.quantity, row.price);
        if (need === undefined || !(need > row.stopLossPrice + 1e-9)) return false;
        Log.log(`[order] loss budget ${Math.round(budget)}: stop of ${tsym} (${userId}, ${broker}) raised ${row.stopLossPrice} -> ${need} for the whole position (${row.quantity} @ ${row.price})`);
        row.stopLossPrice = need;
        const exchange = exchangeForTsym(tsym);
        const gtt = row.gttTriggerId;
        // A broker-owned exit (a Kite GTT placed for an earlier lot, an ANT bracket) still holds its looser stop. The in-app monitor is armed at
        // once as a hard backup at the budget stop (exitMonitor honours trade.hardStopPrice even when watch-only); for a Kite GTT the executor then
        // replaces the broker exit (kiteExecutor.reprotectToBudget) and clears the backup once one GTT at the budget stop covers the position.
        if (gtt != null || row.antOrderNo) {
            row.hardStopPrice = need;
            Log.log(`[order] ALERT: ${tsym} (${userId}) holds ${gtt != null ? `Kite GTT ${gtt}` : 'an ANT bracket'} with its earlier, looser stop - the in-app monitor sells at the loss budget stop ${need} as a hard backup${gtt != null ? ' while the GTT is replaced for the whole position' : ' (the bracket itself cannot be re-priced)'}`);
        }
        if (row.token && (broker === 'kite' || broker === 'ant' || broker === 'breeze')) exitMonitor.registerTrade(row, exchange, broker, gtt != null || !!row.antOrderNo);
        this.notifyTargetStopLossChanged();
        return true;
    }

    // Used by chunkedBuyIndex (orderProcess.ts) when a caller passes
    // quantity: -1, meaning "spend whatever investment headroom is left" -
    // mirrors resolveManualBuyQuantity's lot-sizing-from-available-capital
    // math above, but driven by maxInvestment/getCurrentInvestment (the cap
    // BulkPcrStrategy-style pseudo-users actually use - see canPlaceOrder's
    // own comment) rather than investmentAmount/availableAmount, which only
    // real per-user accounts have configured. Nets out pendingValue() too
    // (not just confirmed trades), same as canPlaceOrder's own check.
    //
    // `broker` scopes getCurrentInvestment/pendingValue to that broker only -
    // maxInvestment is checked per (user, broker), not per user alone (see
    // canPlaceOrder's comment), so two configured brokers for the same
    // strategy pseudo-user (BulkPcrStrategy.enterOnBroker fires every
    // configured broker concurrently via Promise.allSettled) each size
    // against their OWN headroom instead of racing a single shared pool -
    // this closes the "together request up to ~2x maxInvestment" gap this
    // comment used to describe for the multi-broker case. A narrower race
    // remains WITHIN one broker: two concurrent chunkedBuyIndex calls for the
    // same (user, broker) whose own async price-fetches are both in flight
    // before either reaches markPending can still each compute against the
    // same full, undebited per-broker headroom - canPlaceOrder's post-hoc
    // ratchet check only blocks a THIRD such call once pending+current has
    // already reached that broker's cap, it does not shrink an in-flight one.
    // Returns 0 (never negative, never a fraction of a lot) when there's no
    // headroom left or the price/lotSize inputs are non-positive, so callers
    // can treat 0 as "nothing to buy" uniformly instead of special-casing
    // negative/NaN.
    resolveMaxInvestmentQuantity(user: string, pricePerUnit: number, lotSize: number, broker?: string): number {
        if (!(pricePerUnit > 0) || !(lotSize > 0)) return 0;
        const available = this.getUserMaxInvestment(user, broker) - this.getCurrentInvestment(user, broker) - this.pendingValue(user, broker);
        if (available <= 0) return 0;
        const lots = Math.floor(available / (pricePerUnit * lotSize));
        return lots * lotSize;
    }

    getTradedLots(user: string, broker?: string): number {
        return this.trades
            .filter((t) => t.user === user && (broker === undefined || (t.broker ?? 'kite') === broker))
            .reduce((sum, t) => sum + Math.ceil(t.quantity / this.getInstrumentLotSize(t.tsym)), 0);
    }

    hasActiveTrade(user: string): boolean {
        return this.trades.some((t) => t.user === user) || (this.pendingOrders.get(user)?.length ?? 0) > 0;
    }

    getOpenTrades(user: string): Trade[] {
        return this.trades.filter((t) => t.user === user);
    }

    // `broker` scopes the sum to this user's trades on that broker only - see
    // canPlaceOrder's own comment for why maxInvestment is now checked per
    // (user, broker). Omitted, sums across every broker (the original,
    // user-wide behavior still used by callers - e.g. getUserContext - that
    // intentionally want the whole-user total).
    getCurrentInvestment(user: string, broker?: string): number {
        return this.trades
            .filter((t) => t.user === user && (broker === undefined || (t.broker ?? 'kite') === broker)) // an untagged trade is a kite one, as in getTradedLots
            .reduce((sum, t) => sum + t.price * t.quantity, 0);
    }

    // Called by orderProcess.ts immediately after canPlaceOrder() returns
    // allowed:true and before the broker call, so a concurrent canPlaceOrder()
    // call for the same user sees this reservation for the duration of the
    // broker round trip - this is what closes the race where two concurrent
    // requests both read only confirmed trades and both pass. Every
    // markPending() must be paired with exactly one releasePending() call -
    // either from the fill path (_processTradeEvent, already wired) or from
    // orderProcess.ts's failure path (placeOrderWithPendingGuard) - or the
    // reservation leaks and this user is blocked until the next fill.
    markPending(user: string, estimatedOrderValue?: number, broker?: string): PendingOrder {
        const list = this.pendingOrders.get(user) ?? [];
        const entry: PendingOrder = { estimatedLots: 1, estimatedValue: estimatedOrderValue ?? 0, broker };
        list.push(entry);
        this.pendingOrders.set(user, list);
        return entry;
    }

    // The reservation owned by the request currently being placed (set by runWithReservation). A chunked order
    // records one fill per chunk, each calling releasePending: inside the owning request's async context those
    // releases target ITS reservation (a no-op once gone) instead of draining other in-flight requests' entries.
    private reservationContext = new AsyncLocalStorage<{ user: string; entry: PendingOrder }>();

    runWithReservation<T>(user: string, entry: PendingOrder, fn: () => Promise<T>): Promise<T> {
        return this.reservationContext.run({ user, entry }, fn);
    }

    // Releases exactly this reservation (by identity); no-op if it was already released.
    releaseReservation(user: string, entry: PendingOrder): void {
        const list = this.pendingOrders.get(user);
        if (!list) return;
        const idx = list.indexOf(entry);
        if (idx === -1) return;
        list.splice(idx, 1);
        if (list.length === 0) this.pendingOrders.delete(user);
    }

    // Releases the reservation a resting limit buy took when it was placed (matched by broker order id). Returns false when no
    // reservation carries that id (already released by its fill, a market buy, or lost in a restart). A cancelled or rejected
    // resting buy never fills, so without this its reservation leaked until restart: 2026-10-28 ~150k of phantom pending value
    // made ContinuousStrategy's max-investment gate reject every hedge for an open leg.
    // Scoped by broker when both sides know theirs: an ANT fill whose Noren-style id equals a resting Prism buy's must not release that reservation.
    releaseReservationForOrder(orderId: string, broker?: string): boolean {
        const id = String(orderId);
        const b = broker ? normalizeBrokerName(broker) : undefined;
        for (const [user, list] of this.pendingOrders) {
            const idx = list.findIndex((p) => p.orderId === id && (!b || !p.broker || normalizeBrokerName(p.broker) === b));
            if (idx === -1) continue;
            list.splice(idx, 1);
            if (list.length === 0) this.pendingOrders.delete(user);
            return true;
        }
        return false;
    }

    // Releases exactly one pending reservation for `user` - never all of them -
    // so releasing/resolving one in-flight order can't silently drop a
    // different, still-in-flight order's reservation for the same user. Safe
    // to call when nothing is pending (no-op), so both the fill path and
    // orderProcess's failure path can call it unconditionally.
    //
    // When `broker` is given, releases the oldest reservation tagged with
    // THAT broker, not just the oldest overall - a plain user-wide FIFO would
    // otherwise sometimes release a different broker's reservation (e.g. two
    // concurrent legs for the same strategy pseudo-user on kite and
    // breeze), permanently leaking the broker whose own order this call is
    // actually for while wrongly freeing up headroom for the other. Falls
    // back to the oldest entry overall if no entry tagged with this broker is
    // found (e.g. broker omitted, or every pending caller for this user left
    // it undefined) - matches the old plain-FIFO behavior for single-broker
    // users.
    releasePending(user: string, broker?: string, filledValue?: number): void {
        const ctx = this.reservationContext.getStore();
        if (ctx && ctx.user === user) {
            // A chunked request books one fill per chunk: consume only that chunk's value so the unfilled remainder stays reserved
            // (releasing it all on the first chunk let a concurrent request pass the investment gate against that headroom). The
            // caller releases the residual once the request returns (placeOrderWithPendingGuard).
            if (filledValue !== undefined && Number.isFinite(filledValue) && filledValue > 0 && ctx.entry.estimatedValue > filledValue) {
                ctx.entry.estimatedValue -= filledValue;
                ctx.entry.filledInContext = true;
                return;
            }
            this.releaseReservation(user, ctx.entry);
            return;
        }
        const list = this.pendingOrders.get(user);
        if (!list || list.length === 0) return;
        const idx = broker !== undefined ? list.findIndex((p) => p.broker === broker) : 0;
        list.splice(idx === -1 ? 0 : idx, 1);
        if (list.length === 0) this.pendingOrders.delete(user);
    }

    private pendingLots(user: string, broker?: string): number {
        return (this.pendingOrders.get(user) ?? []).filter((p) => broker === undefined || p.broker === broker).reduce((sum, p) => sum + p.estimatedLots, 0);
    }

    // `broker` scopes the sum to reservations tagged with that broker only -
    // see canPlaceOrder's own comment on why maxInvestment is now checked per
    // (user, broker), not per user alone. Omitted (undefined), it sums every
    // pending reservation for this user regardless of broker - the original,
    // user-wide behavior still used by callers that don't need per-broker
    // scoping.
    private pendingValue(user: string, broker?: string): number {
        return (this.pendingOrders.get(user) ?? [])
            .filter((p) => broker === undefined || p.broker === broker)
            .reduce((sum, p) => sum + p.estimatedValue, 0);
    }

    private static startOfDay(): Date {
        const d = new Date();
        d.setHours(0, 0, 0, 0);
        return d;
    }

    // Local midnight of a YYYY-MM-DD day key (dayKey.ts); today's when absent or unreadable (the narrower period).
    private static startOfDayKey(day?: string): Date {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? '');
        return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : OrderBookkeeping.startOfDay();
    }

    // Realized P&L only (not unrealized/open-position exposure), summed from
    // the closedTrades collection (see persistClosedTrade) rather than the
    // in-memory, never-resetting userPnL map, so the daily/weekly window is
    // correct across process restarts. Returns 0 (never blocks) on a Mongo
    // hiccup - matches this file's existing "don't let Mongo block live
    // trading" convention (see persistClosedTrade's comment).
    // Returns null when the ledger cannot be read. Callers that gate on this
    // (the drawdown checks) must fail closed on null, not treat it as zero loss.
    private async getRealizedPnLSince(user: string, since: Date): Promise<number | null> {
        try {
            const db = Mongo.getInstance()?.db;
            if (!db) return null;
            // recentlyLanded keeps just-written rows visible briefly, so a row that commits after the
            // find scanned but leaves unpersistedClosed before the second snapshot is still counted.
            type HeldRow = { user: string; realizedPnL: number; exitTime: Date };
            const snapshotHeld = (): [string, HeldRow][] => {
                const cutoff = Date.now() - RECENTLY_LANDED_MS;
                for (const [id, r] of this.recentlyLanded) if (r.at < cutoff) this.recentlyLanded.delete(id);
                return [...this.unpersistedClosed.entries(), ...this.recentlyLanded.entries()]
                    .filter(([, p]) => p.user === user && p.exitTime >= since);
            };
            // Snapshot held rows both BEFORE and AFTER the read, unioned by _id. Before: covers a row
            // whose insert commits after the find but returns (and leaves the map) before the second
            // snapshot. After: covers a row added while the find was running. Anything in either
            // snapshot that the read also returned is deduped below.
            const before = snapshotHeld();
            const rows = await withFallbackTimeout(
                db.collection('closedTrades').find({ user, exitTime: { $gte: since } }).toArray(),
                LEDGER_TIMEOUT_MS, null, 'closedTrades read');
            if (rows === null) return null;
            const heldSnapshot = [...new Map<string, HeldRow>([...before, ...snapshotHeld()]).entries()];
            // Held rows that have already landed are counted once, by their _id.
            const landed = new Set(rows.map((r) => String(r._id)));
            const held = heldSnapshot
                .filter(([id]) => !landed.has(id))
                .reduce((sum, [, p]) => sum + (Number(p.realizedPnL) || 0), 0); // sanitised like the Mongo rows below
            return rows.reduce((sum, r) => sum + (r.realizedPnL || 0), 0) + held;
        } catch (e) {
            Log.log('[order] getRealizedPnLSince failed - drawdown check will block until it can be read:', e);
            return null;
        }
    }

    // Only users with an investmentAmount configured are subject to these -
    // strategy pseudo-users (see orderProcess.ts loadUserLimits) never get
    // investmentAmount populated, and 25%/50% of an unset (0) amount would
    // instantly block every automated strategy.
    // 'unknown' means the ledger could not be read. New buys are blocked on
    // anything other than 'ok'; the sell-side liquidation trigger acts only on
    // a definite 'breached' - an unreadable ledger must never close positions.
    // True when `user` is a configured strategy instance (a pseudo-user), not a real account.
    isContractorUser(user: string): boolean {
        return this.userSettingsCache.get(user)?.contractor === true;
    }

    // A contractor has no account capital: each of their trades is sized from the budget in config.yml (forecast.orders.maxInvestment, rupees
    // per trade, default 100000 as the old per-contractor strategy blocks had), as many whole lots as it buys (at least one), under the freeze quantity.
    resolveContractorQuantity(userId: string, tsym: string, price: number, lotSize: number, override?: { amount: number; strict?: boolean }): number {
        const configured = Number((configService.getConfig() as any)?.forecast?.orders?.maxInvestment);
        const budget = override ? override.amount : Number.isFinite(configured) && configured > 0 ? configured : 100000;
        const freeze = tsym.startsWith('SENSEX') ? SENSEX_FREEZE_QUANTITY : NIFTY_FREEZE_QUANTITY;
        const freezeLots = Math.max(1, Math.floor(freeze / lotSize));
        if (override?.strict && !(price > 0 && budget >= price * lotSize)) {
            throw new Error(`the budget left (${Math.round(budget)}) does not buy one lot of ${tsym} (${lotSize} x ${price}) - not placed`);
        }
        const lots = price > 0 ? Math.max(1, Math.min(freezeLots, Math.floor(budget / (price * lotSize)))) : 1;
        Log.log(`[order] contractor buy sizing for ${userId} ${tsym}: ${lots} lot(s) x ${lotSize} @ ${price} (budget ${budget})`);
        return lots * lotSize;
    }

    isStrategyUser(user: string): boolean {
        return configService.getInstances().some((s) => (s.userId || s.type) === user);
    }

    async drawdownState(user: string, window: 'daily' | 'weekly'): Promise<'ok' | 'breached' | 'unknown'> {
        // The account drawdown limits are for real users only. A strategy runs under its own loss stops (maxLoss, maxLossPerOrder, ...), and a
        // strategy instance must never be blocked or liquidated by them, whatever accountCapital happens to be cached for its id.
        if (this.isStrategyUser(user) || this.isContractorUser(user)) return 'ok'; // a contractor has its own drawdown rule (src/contractors/drawdown.ts)
        // The limit in rupees: the user's own, else the global percent of their capital. No limit and no capital: nothing to hold them to.
        const eff = this.effectiveLimitsFor(user);
        const limit = window === 'daily' ? eff.dailyLoss : eff.weeklyLoss;
        if (!(limit > 0)) return 'ok';
        // Once today's daily breach is latched it stays breached for the day, even if the position that caused it closed at a better price.
        if (window === 'daily' && this.drawdownLatched(user)) return 'breached';
        const total = window === 'daily' ? await this.dailyTotalPnl(user) : await this.getRealizedPnLSince(user, startOfWeek());
        return drawdownDecision(total, limit, 100);
    }

    // Today's P&L of a user: realized plus open positions at live prices (maxloss.md B4.2; a failed price adds 0); null when the ledger cannot be read.
    private async dailyTotalPnl(user: string): Promise<number | null> {
        const pnl = await this.getRealizedPnLSince(user, OrderBookkeeping.startOfDay());
        const unrealized = await withFallbackTimeout(this.getOpenUnrealizedPnL(user), OPEN_PNL_TIMEOUT_MS, null, 'open P&L pricing');
        return pnl === null ? null : pnl + (unrealized ?? 0);
    }

    // Open P&L of this user's positions at live ANT prices (maxloss.md B4.1). Long: (ltp - price) * qty; short: the reverse.
    // The token comes from the trading symbol via AntContractMaster.findByAnyBrokerTradingSymbol, not Trade.token: Kite and Breeze rows carry
    // their own broker's instrument token there, which ANT would price as a different contract, and the ANT master only spells a symbol its own
    // way, so Kite / Breeze / Prism symbols are read into (underlying, expiry, strike, side) first (util/optionTsym.ts). A contract listed on
    // two brokers is quoted once. Returns null when no row could be priced. Never throws; a row that cannot be priced counts as 0 (a failed
    // quote must never by itself breach the limit) but is named in a rate-limited ALERT, so an unpriced position is never silent.
    private openPnlLogAt = 0;
    private openPnlAlertAt = new Map<string, number>();
    private alertUnpriced(user: string, trade: Trade, why: string): void {
        const key = `${user}|${trade.broker ?? ''}|${trade.tsym}`;
        if (Date.now() - (this.openPnlAlertAt.get(key) ?? 0) < OPEN_PNL_LOG_EVERY_MS * 5) return;
        this.openPnlAlertAt.set(key, Date.now());
        Log.log(`[order] ALERT: open P&L for ${user}: ${trade.tsym} on ${trade.broker ?? 'unknown broker'} (qty ${trade.quantity}) cannot be priced live (${why}) - counted as 0 in the daily drawdown, so its open loss is NOT limited until it is priced`);
    }
    // The broker's own last prices (tsym -> ltp), wired by orderProcess (brokerLastPrices). Independent of ANT's REST quote.
    private brokerPriceSource?: (broker: string) => Promise<Map<string, number>>;
    setBrokerPriceSource(fn: (broker: string) => Promise<Map<string, number>>): void { this.brokerPriceSource = fn; }
    private lastGoodPrice = new Map<string, { price: number; at: number }>(); // ANT token -> last live price
    async getOpenUnrealizedPnL(user: string): Promise<number | null> {
        // Only positions still open: a closed row (quantity 0) is not a position and is never alerted on.
        const rows: Array<{ trade: Trade; sign: 1 | -1 }> = [
            ...this.trades.filter((t) => t.user === user && Number(t.quantity) > 0).map((trade) => ({ trade, sign: 1 as const })),
            ...this.shortTrades.filter((t) => t.user === user && Number(t.quantity) > 0).map((trade) => ({ trade, sign: -1 as const })),
        ];
        if (rows.length === 0) return 0;
        const quotes = new Map<string, Promise<number>>(); // one live quote per token, shared by every row on it
        const brokerPrices = new Map<string, Promise<Map<string, number> | null>>(); // one positions read per broker
        const brokerPriceFor = (trade: Trade): Promise<number | null> => {
            const broker = String(trade.broker ?? '');
            const src = this.brokerPriceSource;
            if (!broker || !src) return Promise.resolve(null);
            let p = brokerPrices.get(broker);
            if (!p) {
                p = withFallbackTimeout(src(broker), OPEN_PNL_BROKER_PRICE_MS, null, `open P&L ${broker} position prices`).catch(() => null);
                brokerPrices.set(broker, p);
            }
            return p.then((m) => { const v = m?.get(trade.tsym); return v != null && v > 0 ? v : null; });
        };
        // Per row: ANT quote -> the broker's own last price -> a price seen live in the last OPEN_PNL_STALE_PRICE_MS. null = unpriced (reason).
        const priceRow = async (trade: Trade): Promise<{ price: number } | { why: string }> => {
            let token: string | undefined;
            let why = '';
            try {
                const exch = exchangeForTsym(trade.tsym);
                token = AntContractMaster.getInstance().findByAnyBrokerTradingSymbol(trade.tsym, exch)?.token;
                if (!token) return { why: 'no ANT contract matches this trading symbol' };
                let ltp = quotes.get(token);
                if (!ltp) {
                    ltp = withTimeout(ANT.getInstance().getLiveQuote(exch, token).then((q) => q.ltp), OPEN_PNL_ANT_QUOTE_MS, 'ANT quote');
                    quotes.set(token, ltp);
                }
                const price = await ltp;
                if (price > 0) { this.lastGoodPrice.set(token, { price, at: Date.now() }); return { price }; }
                why = `ANT returned price ${price}`;
            } catch (e: any) {
                why = `ANT quote failed: ${e?.message ?? e}`;
                if (token) quotes.delete(token); // a failed quote is retried on the next call, not cached
            }
            const own = await brokerPriceFor(trade);
            if (own != null) return { price: own };
            const seen = token ? this.lastGoodPrice.get(token) : undefined;
            if (seen && Date.now() - seen.at <= OPEN_PNL_STALE_PRICE_MS) return { price: seen.price };
            return { why };
        };
        const results = await Promise.all(rows.map(async ({ trade, sign }) => {
            if (!Number.isFinite(trade.price) || !(Number(trade.quantity) > 0)) return { trade, sign, out: { why: `unusable entry price ${trade.price} or quantity ${trade.quantity}` } as { why: string } };
            return { trade, sign, out: await priceRow(trade) };
        }));
        let total = 0;
        let priced = 0;
        let failed = 0;
        for (const { trade, sign, out } of results) {
            // The pricing awaits can span a sell: a row closed meanwhile is no longer a position (skip silently, no alert, no 0 counted).
            const qty = Number(trade.quantity);
            if (!(qty > 0)) continue;
            if ('why' in out) { failed++; this.alertUnpriced(user, trade, out.why); continue; }
            total += sign * (out.price - trade.price) * qty;
            priced++;
        }
        if (failed > 0 && Date.now() - this.openPnlLogAt > OPEN_PNL_LOG_EVERY_MS) {
            this.openPnlLogAt = Date.now();
            Log.log(`[order] open P&L for ${user}: ${failed}/${rows.length} position(s) could not be priced live - counted as 0`);
        }
        return priced === 0 ? null : total;
    }

    // Users whose daily drawdown breached today (maxloss.md B4.4). Persisted so a restart keeps buys blocked.
    private drawdownLatchedDay = new Map<string, string>();
    private drawdownLatched(user: string): boolean {
        return this.drawdownLatchedDay.get(user) === dayKeyLocal();
    }

    private latchDrawdown(user: string): void {
        const day = dayKeyLocal();
        this.drawdownLatchedDay.set(user, day);
        Mongo.getInstance()?.db.collection('strategyLatches')
            .updateOne({ ownerType: 'user', userId: user, scope: 'drawdown', day }, { $set: { updatedAt: new Date() } }, { upsert: true })
            .catch((e) => Log.log(`[order] drawdown latch write failed for ${user} (in-memory latch still holds):`, e));
    }

    // Startup: restores today's drawdown latches. A read failure leaves them unset but logs loudly.
    async loadDrawdownLatches(): Promise<void> {
        try {
            const day = dayKeyLocal();
            const rows = await Mongo.getInstance()?.db.collection('strategyLatches')
                .find({ ownerType: 'user', scope: 'drawdown', day }).toArray();
            for (const r of rows ?? []) this.drawdownLatchedDay.set(String(r.userId), day);
            if (rows?.length) Log.log(`[order] drawdown latch restored for today: ${rows.map((r: any) => r.userId).join(', ')}`);
        } catch (e) {
            Log.log('[order] ALERT: could not read drawdown latches - continuing UNLATCHED (realized check still applies):', e);
        }
    }

    // Periodic daily-drawdown evaluation for users with open positions (maxloss.md B4.3): open P&L moves between fills.
    // Per-user in-flight guard so a slow pass never overlaps the next tick for the same user.
    private drawdownEvalInFlight = new Set<string>();
    async evaluateOpenDrawdowns(): Promise<void> {
        const users = new Set([...this.trades, ...this.shortTrades].map((t) => t.user));
        for (const user of users) {
            if (this.isStrategyUser(user) || !this.userSettingsCache.get(user)?.accountCapital) continue; // strategy pseudo-users are skipped by design
            if (this.drawdownEvalInFlight.has(user)) continue;
            this.drawdownEvalInFlight.add(user);
            try {
                await this.checkBreachAndNotify(user);
            } finally {
                this.drawdownEvalInFlight.delete(user);
            }
        }
    }

    // Runs the daily/weekly check after a fill and acts on it. 'breached' fires
    // the liquidation listeners; 'unknown' (ledger unreadable) schedules a
    // re-check. Only a definite breach liquidates.
    private async checkBreachAndNotify(user: string): Promise<void> {
        try {
            // Not awaited: held rows are counted in the read below either way, so a slow flush must not stall the decision.
            this.flushUnpersistedClosed().catch((e) => Log.log('[order] flush of held closedTrades failed:', e));
            const daily = await this.drawdownState(user, 'daily');
            // Evaluated even when the daily limit is breached: the weekly breach closes the account and a latched
            // daily breach would otherwise mask it for the rest of the day.
            const weekly = await this.drawdownState(user, 'weekly');
            if (weekly === 'breached') this.closeAccountForWeeklyBreach(user);
            if (daily === 'breached' || weekly === 'breached') {
                if (daily === 'breached' && !this.drawdownLatched(user)) this.latchDrawdown(user);
                this.cancelDrawdownRecheck(user);
                for (const l of this.drawdownBreachListeners) l(user);
            } else if (daily === 'unknown' || weekly === 'unknown') {
                this.scheduleDrawdownRecheck(user);
            }
        } catch (e) {
            // A failed check must not silently drop enforcement: re-check later.
            Log.log('[order] drawdown check failed for', user, '- re-checking:', e);
            this.scheduleDrawdownRecheck(user);
        }
    }

    // Weekly drawdown breach closes the account: the user document is kept and flagged accountClosed, and
    // canPlaceOrder rejects every new order for a closed account. The cache flag is set synchronously so the
    // block is immediate; the Mongo write is retried on the next breach evaluation if it fails.
    private closeAccountForWeeklyBreach(user: string): void {
        const settings = this.userSettingsCache.get(user);
        if (!settings || settings.accountClosed) return;
        settings.accountClosed = true;
        settings.closedAtMs = Date.now();
        const reason = `Weekly loss limit of ${levelRules(configService.getConfig().settings as any, settings.proficiencyLevel).maxWeeklyDrawdownPercent}% breached`;
        Log.log(`[order] Account closed for ${user}: ${reason}`);
        closeUserAccount(user, reason).catch((e) => {
            settings.accountClosed = false;
            Log.log(`[order] Failed to persist account closure for ${user} (will retry on the next breach check):`, e);
        });
    }

    private drawdownRecheckTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private cancelDrawdownRecheck(user: string): void {
        const timer = this.drawdownRecheckTimers.get(user);
        if (timer) clearTimeout(timer);
        this.drawdownRecheckTimers.delete(user);
    }

    // While the ledger is unreadable, re-check every 60s. Does not give up while
    // the user still has open positions - a breach during an outage must still be
    // enforced once reads succeed. Stops once nothing is open.
    private scheduleDrawdownRecheck(user: string): void {
        if (this.drawdownRecheckTimers.has(user)) return;
        const timer = setTimeout(async () => {
            this.drawdownRecheckTimers.delete(user);
            const hasOpen = this.trades.some((t) => t.user === user) || this.shortTrades.some((t) => t.user === user);
            if (!hasOpen) return;
            try {
                await this.checkBreachAndNotify(user);
            } catch (e) {
                Log.log('[order] drawdown re-check failed for', user, e);
                this.scheduleDrawdownRecheck(user);
            }
        }, 60_000);
        this.drawdownRecheckTimers.set(user, timer);
    }

    // estimatedOrderValue is necessarily approximate for index-based buys
    // (niftyLtp * quantity - the real option premium isn't known until
    // contract selection) but exact for buyContract's price * quantity.
    // Strategy TYPES (not literal userId strings) that get the capital-only
    // exemption below - resolved via config.yml's own `type` field, keyed by
    // (userId || type), rather than a hardcoded userId literal. A literal
    // check (`user === 'BulkPcrStrategy'`) silently stops matching the
    // moment a second instance of that type is configured under its own
    // `userId` (e.g. 'BulkPcr-NIFTY'/'BulkPcr-SENSEX') - exactly the
    // type-vs-instance gap BulkPcrStrategy.cfg()/ButterflyStrategy.cfg()
    // already guard against for their OWN config reads; this is the same
    // mistake, just inside the shared risk gate instead of a strategy's own
    // config lookup.
    private static readonly CAPITAL_ONLY_EXEMPT_TYPES = ['ContinuousStrategy', 'SimpleContinuousStrategy', 'SizedByNeedSimpleContinuousStrategy', 'SteppedSimpleContinuousStrategy', 'DoubledOnceSimpleContinuousStrategy', 'DoubledAlwaysSimpleContinuousStrategy', 'AddOnStopSimpleContinuousStrategy', 'CombinedProfitSimpleContinuousStrategy', 'AveragingStrategy', 'ScaledHedgedStrategy', 'BulkPcrStrategy', 'HourlyStrategy', 'ExpiryStrategy', 'ExpiryRocStrategy',
        // Stock-option strategies, capped by their own maxInvestment: the 10-lot limit guesses a NIFTY lot size for a stock.
        'ResultsGapStrategy', 'TopStockOptionsOpeningGapStrategy',
        // The other LimitEntryStrategy types: sized by their own maxInvestment / quantity and freeze-split like ExpiryStrategy, so the default
        // 10-lot limit refused later parts (live 2026-12-08, GammaBurst-NIFTY part 7/7 at 136/10 lots).
        'GammaBurstStrategy', 'HighLowStrategy', 'RangeBreakoutStrategy', 'AverageSkewStrategy', 'BreakoutStrategy', 'EmaCrossoverStrategy', 'NextWeekStrategy', 'MomentumAtFixedTimeStrategy', 'NiftyChangeStrategy', 'OptimizedTradeStrategy', 'RecommendationStrategy',
        'WeeklyStraddleStrategy', // two legs, sized by its own quantity
        'MartingaleStrategy']; // doubles its holdings at every stop

    private isCapitalOnlyExemptUser(user: string): boolean {
        const cfg = configService.getInstances().find((s) => (s.userId || s.type) === user);
        return !!cfg && OrderBookkeeping.CAPITAL_ONLY_EXEMPT_TYPES.includes(cfg.type);
    }

    // `broker`, when given, scopes the maxInvestment check to this user's
    // trades/pending reservations on THAT broker only, instead of pooling
    // every broker a multi-broker strategy pseudo-user trades under one
    // shared cap - e.g. TopStockOptionsOpeningGapStrategy/BulkPcrStrategy
    // running the same userId across kite/breeze/ant, each with its own
    // maxInvestment headroom rather than racing (and potentially starving
    // each other out of) one pooled number. Every OTHER check here (lot
    // limit, per-order cap, drawdown, daily trade count) stays user-wide -
    // only capital usage is broker-scoped, since those others are either
    // already no-ops for strategy pseudo-users (see this function's own
    // exemption comment) or are deliberately meant to bound the user as a
    // whole regardless of which broker a given leg happens to run on.
    // skipInvestmentCap: honoured only for the capital-only-exempt strategy pseudo-users below (BulkPcr's hedge re-buy, which re-opens a slot the
    // cap already counted: live 2026-10-30 a cap refusal left a put naked). Every other gate, and every other user, is unchanged.
    async canPlaceOrder(user: string, estimatedOrderValue?: number, broker?: string, skipInvestmentCap = false): Promise<{ allowed: boolean; reason?: string }> {
        // Global settings.maxProfit tripped for this strategy on this broker today: no new buy of any kind (entry, hedge, average, refill).
        if (await isGlobalMaxProfitLatched(user, broker)) {
            return { allowed: false, reason: `'${user}'${broker ? ` (${broker})` : ''} hit the global maxProfit today - no new orders for the rest of the day (admin reset re-arms it)` };
        }
        // ContinuousStrategy manages its own risk (per-leg averaging/hedging,
        // its own allottedCapital gate in ContinuousStrategy.capitalCheck())
        // and was hitting the shared daily-trade-count limit on ordinary
        // multi-leg activity - at the user's request, only the capital-usage
        // check below still gates it; lot limit, per-order cap, drawdown
        // breach, and the trade-count limit are skipped entirely.
        //
        // BulkPcrStrategy gets the same exemption, at the user's request
        // 2026-09-23 - it hit the (since removed) shared trade-count limit
        // purely from live testing, and it already self-manages via its own
        // `maxInvestment` config field, same as ContinuousStrategy. Lot
        // limit is a non-issue for it anyway (getTradedLots only counts
        // currently-open trades, which reset to 0 every time a cycle fully
        // sells out), and per-order cap/drawdown are already no-ops for any
        // strategy pseudo-user (see drawdownState's comment - they
        // never have investmentAmount configured).
        // HourlyStrategy gets the same exemption for the same reason - its own
        // `quantity: -1` config sentinel (same value BulkPcrStrategy uses, not
        // a separate per-type magic number) sizes off this same
        // maxInvestment-only gate.
        if (this.isCapitalOnlyExemptUser(user)) {
            const currentInvestment = this.getCurrentInvestment(user, broker) + this.pendingValue(user, broker);
            const maxInvestment = this.getUserMaxInvestment(user, broker);
            if (currentInvestment >= maxInvestment) {
                if (skipInvestmentCap) {
                    Log.log(`[order] hedge re-buy for '${user}'${broker ? ` (${broker})` : ''} allowed over the max-investment cap (${currentInvestment}/${maxInvestment}): it re-opens a slot the cap already counted`);
                    return { allowed: true };
                }
                return { allowed: false, reason: `User '${user}'${broker ? ` (${broker})` : ''} has reached max investment (${currentInvestment}/${maxInvestment}).` };
            }
            return { allowed: true };
        }
        // The lot limit is a lotCount-mode rule. In investmentAmount mode ('as many lots as my capital allows') there is no lot-count cap:
        // the account capital (net of open positions and pending orders) is the limit instead, checked just below.
        const ctx = this.getUserContext(user);
        // (An account with no capital configured has no capital limit to take the lot limit's place, so it keeps the lot limit.)
        if (ctx.investmentMode === 'investmentAmount' && ctx.accountCapital > 0) {
            const scope = this.limitScope(user, broker);
            const capitalLeft = ctx.accountCapital - this.getCurrentInvestment(user, scope) - this.pendingValue(user, scope);
            if (!(capitalLeft > 0)) {
                return { allowed: false, reason: `User '${user}' has no capital left (account capital ${ctx.accountCapital}, in use ${ctx.accountCapital - capitalLeft}).` };
            }
        } else if (!isRealUser(user)) {
            // Only a strategy has a daily lot cap; a real user's Lot Count is the size of one order (resolveManualBuyQuantity).
            const scope = this.limitScope(user, broker);
            const tradedLots = this.getTradedLots(user, scope) + this.pendingLots(user, scope);
            const lotLimit = this.getUserLotLimit(user);
            if (tradedLots >= lotLimit) {
                return { allowed: false, reason: `User '${user}' has reached the lot limit (${tradedLots}/${lotLimit} lots).` };
            }
        }
        // A real user in investmentAmount mode is capped by their account capital (checked above), never by maxInvestment: that field is only
        // set for strategy pseudo-users, so for a real user it was the 100000 default and blocked a 200000-capital account at ~100000 used.
        const cappedByAccountCapital = ctx.investmentMode === 'investmentAmount' && ctx.accountCapital > 0 && this.userSettingsCache.get(user)?.maxInvestment === undefined;
        const currentInvestment = this.getCurrentInvestment(user, broker) + this.pendingValue(user, broker);
        const maxInvestment = this.getUserMaxInvestment(user, broker);
        if (!cappedByAccountCapital && currentInvestment >= maxInvestment) {
            return { allowed: false, reason: `User '${user}'${broker ? ` (${broker})` : ''} has reached max investment (${currentInvestment}/${maxInvestment}).` };
        }
        const perOrderCap = this.getUserPerOrderCap(user);
        if (estimatedOrderValue !== undefined && perOrderCap !== undefined && estimatedOrderValue > perOrderCap) {
            return { allowed: false, reason: `Order value ₹${estimatedOrderValue.toFixed(2)} exceeds per-order cap ₹${perOrderCap}.` };
        }
        if (this.userSettingsCache.get(user)?.accountClosed) {
            const reason = `User '${user}' account is closed (weekly loss limit breached).`;
            this.logOrderRejection(user, reason);
            return { allowed: false, reason };
        }
        const dailyDrawdown = await this.drawdownState(user, 'daily');
        if (dailyDrawdown !== 'ok') {
            const reason = dailyDrawdown === 'breached'
                ? `User '${user}' has reached the maximum daily drawdown.`
                : `User '${user}' daily drawdown could not be verified (trade ledger unreadable) - buys blocked.`;
            this.logOrderRejection(user, reason);
            return { allowed: false, reason };
        }
        const weeklyDrawdown = await this.drawdownState(user, 'weekly');
        if (weeklyDrawdown === 'breached') this.closeAccountForWeeklyBreach(user);
        if (weeklyDrawdown !== 'ok') {
            const reason = weeklyDrawdown === 'breached'
                ? `User '${user}' has reached the maximum weekly drawdown.`
                : `User '${user}' weekly drawdown could not be verified (trade ledger unreadable) - buys blocked.`;
            this.logOrderRejection(user, reason);
            return { allowed: false, reason };
        }
        // Max profit of the day (the user's own, else the global percent of capital): no new buy once today's P&L (realized + open) has reached it. Real users only.
        if (isRealUser(user) && !this.isContractorUser(user)) {
            const maxProfit = this.effectiveLimitsFor(user).maxProfit;
            if (maxProfit > 0) {
                const total = await this.dailyTotalPnl(user);
                if (total !== null && total >= maxProfit) {
                    const reason = `User '${user}' has reached the maximum profit for the day (₹${total.toFixed(2)} of ₹${maxProfit.toFixed(2)}) - no new orders today.`;
                    this.logOrderRejection(user, reason);
                    return { allowed: false, reason };
                }
            }
        }
        return { allowed: true };
    }

    // `order` writes drawdown notifications directly to Mongo (own connection)
    // but can't push SSE itself - SSE terminates in the `frontend` process,
    // which polls the `notifications` collection for unread items instead
    // (see server.ts's /notificationstream). Only fires once per threshold
    // per session so a losing streak doesn't spam a notification per trade.
    private checkDrawdownNotification(user: string, cumulative: number) {
        const limit = this.getUserLossLimit(user);
        if (limit <= 0 || cumulative >= 0) return;
        const pctOfLimit = (-cumulative / limit) * 100;
        const notified = this.notifiedThresholds.get(user) ?? new Set<number>();
        for (const [threshold, type] of [[100, 'drawdown_breach'], [80, 'drawdown_warning']] as const) {
            if (pctOfLimit >= threshold && !notified.has(threshold)) {
                // Only what was actually crossed: an 80% warning must not mark the 100% breach as already sent.
                notified.add(threshold);
                if (threshold === 100) notified.add(80); // a breach implies the warning was passed
                Mongo.getInstance()?.db.collection('notifications').insertOne({
                    user,
                    type,
                    message: `You've reached ${pctOfLimit.toFixed(0)}% of your session loss limit (₹${(-cumulative).toFixed(2)} of ₹${limit}).`,
                    read: false,
                    createdAt: new Date(),
                }).catch((e) => Log.log('[order] Failed to write drawdown notification for', user, ':', e));
                break; // higher threshold implies the lower one - only notify the highest newly-crossed
            }
        }
        this.notifiedThresholds.set(user, notified);
    }

    // Captures the day/cumulative-P&L/threshold numbers already in the
    // rejection reason string, structured, so a trader-facing "why was this
    // order rejected" screen can be built without re-deriving them later.
    // Fire-and-forget, same-process insert (order has its own Mongo connection).
    private logOrderRejection(user: string, reason: string) {
        Mongo.getInstance()?.db.collection('payoutDecisionLog').insertOne({
            user,
            type: 'order_rejected',
            reason,
            detail: {
                cumulativePnL: this.userPnL.get(user) || 0,
                lossLimitThreshold: this.getUserLossLimit(user),
            },
            createdAt: new Date(),
        }).catch((e) => Log.log('[order] Failed to log order rejection for', user, ':', e));
    }

    trackPendingOrder(tsym: string, user: string) {
        const queue = this.pendingOrdersByTsym.get(tsym) || [];
        queue.push(user);
        this.pendingOrdersByTsym.set(tsym, queue);
    }

    clearPendingOrder(tsym: string, user: string) {
        const queue = this.pendingOrdersByTsym.get(tsym);
        if (!queue) return;
        const idx = queue.indexOf(user);
        if (idx !== -1) queue.splice(idx, 1);
        if (queue.length === 0) this.pendingOrdersByTsym.delete(tsym);
    }

    // Keyed broker|orderNo (ANT and Prism share Noren-style ids); only Prism's own placement path tracks orders here, hence the default.
    trackOrder(orderNo: string, user: string, broker: string = 'prism') {
        this.orderUserMap.set(this.fk(broker, orderNo), user);
        recordOrderOwner(orderNo, user, broker); // orderUserMap dies with the process; the ledger does not
    }

    resolveUser(orderNo: string, tsym?: string, broker: string = 'prism'): string {
        if (orderNo) {
            const user = this.orderUserMap.get(this.fk(broker, orderNo));
            if (user) return user;
        }
        if (tsym) {
            const queue = this.pendingOrdersByTsym.get(tsym);
            if (queue && queue.length > 0) return queue[0];
        }
        return 'Default';
    }

    clearOrder(orderNo: string, broker: string = 'prism') {
        if (orderNo) this.orderUserMap.delete(this.fk(broker, orderNo));
    }

    refreshTrades(trades: Trade[]) {
        this.trades = trades;
        this.trades.forEach((t) => (t.lastTradePrice = t.price));
    }

    // True when a raw fill doc for this broker order and side is already in Mongo. Fails open (false) if Mongo is unreadable:
    // a fill must never be dropped just because the lookup failed.
    private async fillAlreadyStored(tradeEvent: Trade): Promise<boolean> {
        try {
            const db = Mongo.getInstance()?.db;
            if (!db || !tradeEvent.brokerOrderId) return false;
            // Scoped to the broker by the composite key; a doc written before brokerOrderKey existed matches on broker + raw id (a doc with no broker
            // field at all matches for the broker being processed), never on another broker's id (orderIdFilter).
            const hit = await db.collection('Trade').findOne({ action: tradeEvent.action, ...orderIdFilter(tradeEvent.broker, tradeEvent.brokerOrderId) }, { projection: { _id: 1 } });
            return !!hit;
        } catch (e) {
            Log.log('[order] fillAlreadyStored: Mongo lookup failed (treating as not stored):', tradeEvent.brokerOrderId, e);
            return false;
        }
    }

    // The stored fill docs of a buy that was booked in part while its order could still fill: their total. Undefined for any other order, or when
    // Mongo cannot be read (the order then counts as booked, as before).
    private async storedLiveBuy(tradeEvent: Trade): Promise<{ quantity: number; value: number } | undefined> {
        try {
            const db = Mongo.getInstance()?.db;
            if (!db || tradeEvent.action !== 'Buy' || !tradeEvent.brokerOrderId) return undefined;
            const docs: any[] = await db.collection('Trade').find({ action: 'Buy', ...orderIdFilter(tradeEvent.broker, tradeEvent.brokerOrderId) }).toArray();
            if (!docs.some((d) => d.partOfLiveOrder)) return undefined;
            return docs.reduce((a, d) => ({ quantity: a.quantity + (Number(d.quantity) || 0), value: a.value + (Number(d.quantity) || 0) * (Number(d.price) || 0) }), { quantity: 0, value: 0 });
        } catch (e) {
            Log.log('[order] storedLiveBuy: Mongo lookup failed:', tradeEvent.brokerOrderId, e);
            return undefined;
        }
    }

    // The part of a cumulative fill report that is not booked yet, priced so that the order's average price stays its own.
    private restOfOrder(report: Trade, booked: { quantity: number; value: number }): Trade {
        const quantity = report.quantity - booked.quantity;
        const price = (report.quantity * report.price - booked.value) / quantity;
        Log.log(`[order] Broker order ${report.brokerOrderId} (${report.tsym}) filled further: ${report.quantity} in all, ${booked.quantity} booked before - booking the other ${quantity}`);
        return Object.assign(new Trade(), report, { quantity, price: price > 0 ? price : report.price, bookedBefore: booked.quantity });
    }

    // Records a fill directly (used by the Kite buy/GTT-trigger path, which
    // doesn't go through Prism's websocket 'om' message shape at all).
    async recordFill(tradeEvent: Trade, notify = true): Promise<void> {
        this.rollPnlDay();
        // A NaN/negative price or a non-positive quantity would poison the aggregate average, every later P&L and the investment gate
        // (NaN >= cap is false, so the gate opens). Quantity cannot be repaired. recordFill has no broker context (callers pass the price they
        // read from the order / trade book), so an unusable price cannot be recovered here.
        if (!(Number(tradeEvent.quantity) > 0)) {
            Log.log(`[order] ALERT: ignoring fill with unusable quantity ${tradeEvent.quantity} (${tradeEvent.tsym}, order ${tradeEvent.brokerOrderId})`);
            return;
        }
        if (!Number.isFinite(Number(tradeEvent.price)) || Number(tradeEvent.price) < 0) {
            if (tradeEvent.action === 'Sell') {
                // A Sell booked at 0 would book (0 - entry) * qty as realized loss and feed the drawdown/lockout. Do not book it: no realizedPnL, no
                // userPnL, no Trade doc, no change to the tracked position, and the order id is NOT claimed so a later redelivery of this fill
                // (poller, trade-book sync) with a usable price is booked normally. The unresolved fill stays visible via getUnresolvedFills().
                // A redelivery of a Sell this process already claimed or booked (a duplicate with a bad price) must not be parked: nothing could ever
                // clear that entry (the Sell is booked), giving a false 'NOT booked' ALERT and a trade-book sync until restart.
                const dupId = tradeEvent.brokerOrderId;
                if (dupId != null && (this.processedFillIds.has(this.fk(tradeEvent.broker, dupId)) || this.bookedFillIds.has(this.fk(tradeEvent.broker, dupId)))) {
                    Log.log(`[order] Ignoring redelivered Sell for broker order ${dupId} (${tradeEvent.tsym}) with unusable price ${tradeEvent.price} - already processed, not parked`);
                    return;
                }
                Log.log(`[order] ALERT: Sell fill price ${tradeEvent.price} is unusable (${tradeEvent.tsym}, user ${tradeEvent.user}, order ${tradeEvent.brokerOrderId}, qty ${tradeEvent.quantity}) - NOT booked; position left open in memory, reconcile against the broker / book it with the real price`);
                this.parkUnresolvedSell(tradeEvent);
                // Actively resolve: ask the order process to re-read the broker's trade book (it debounces and respects the in-flight sync guards).
                try { this.unresolvedSellHandler?.(tradeEvent.broker ?? 'kite', tradeEvent.tsym); } catch (e) { Log.log('[order] unresolved-sell handler threw:', e); }
                return;
            }
            // A Buy is still booked (at 0, which callers already treat as "unknown price"): the shares are really held, and an untracked position
            // would escape the never-short guard, exit monitoring and the investment gate; a 0 entry only understates cost until reviewed.
            Log.log(`[order] ALERT: fill price ${tradeEvent.price} is unusable (${tradeEvent.tsym}, order ${tradeEvent.brokerOrderId}) - booking it at 0, manual review required`);
            tradeEvent.price = 0;
        }
        let skipInsert = false;
        const id = tradeEvent.brokerOrderId;
        const key = id ? this.fk(tradeEvent.broker, id) : '';
        if (id && tradeEvent.broker !== 'paper') noteOrderId(tradeEvent.broker, id); // INFO line when another broker used this id string today
        // Paper broker (in-memory only): nothing is read from or written to Mongo; the id is still claimed so a redelivered fill is ignored.
        const paper = tradeEvent.broker === 'paper';
        // `report` is what the caller delivered (the order's cumulative fill); `earlier` is the part of it already booked, when only the rest is booked.
        const report = tradeEvent;
        const total = { quantity: Number(report.quantity), value: Number(report.quantity) * Number(report.price) };
        let earlier: { quantity: number; value: number } | undefined;
        if (id && paper) {
            if (this.processedFillIds.has(key)) { this.clearParkedSellById(tradeEvent); return; }
            this.processedFillIds.add(key);
        } else if (id && this.processedFillIds.has(key)) {
            const booked = tradeEvent.action === 'Buy' ? this.livePartialBuys.get(key) : undefined;
            if (!booked || !(total.quantity > booked.quantity)) {
                Log.log(`[order] Ignoring redelivered fill for broker order ${id} (${tradeEvent.tsym}) - already processed`);
                this.clearParkedSellById(tradeEvent);
                return;
            }
            earlier = booked;
            this.livePartialBuys.set(key, total); // claimed before any await, like the id itself
        } else if (id) {
            // Claim the id BEFORE the first await: the Mongo lookup below yields, and two concurrent deliveries of the same
            // order (exit path + poller) would otherwise both pass has() and both book it.
            this.processedFillIds.add(key);
            if (tradeEvent.action === 'Buy' && tradeEvent.partOfLiveOrder) this.livePartialBuys.set(key, total);
            try {
                // Let an in-flight raw-doc insert for this order settle so the lookup below does not race the write (bounded: a hung
                // driver call must not wedge the claimed id).
                const inflight = this.pendingFillInserts.get(key);
                if (inflight) await Promise.race([inflight, new Promise((r) => setTimeout(r, 5000))]);
                // processedFillIds dies with the process; the raw fill doc does not. A restart used to forget it, so the same broker
                // order was booked a second time (real 2026-10-27: one Kite sell sat in Mongo under two users).
                if (await this.fillAlreadyStored(tradeEvent)) {
                    const stored = this.failedBookingFillIds.has(key) ? undefined : await this.storedLiveBuy(tradeEvent);
                    if (stored && total.quantity > stored.quantity) {
                        earlier = stored; // after a restart: only a part of this order is stored, book the rest
                        this.livePartialBuys.set(key, total);
                    } else if (!this.failedBookingFillIds.has(key)) {
                        if (stored) this.livePartialBuys.set(key, stored); else this.livePartialBuys.delete(key);
                        // The stored raw doc does not prove THIS process's memory was reduced (the restore never replaces a tracked row), so a
                        // parked entry is cleared here ONLY when bookedFillIds has the id (a restore never adds ids); otherwise it stays until booked or flat.
                        this.clearParkedSellById(tradeEvent);
                        Log.log(`[order] Ignoring fill for broker order ${id} (${tradeEvent.tsym}) - already stored in Mongo`);
                        return; // id stays claimed
                    } else {
                        // A previous attempt wrote the raw doc then threw before the in-memory update: this retry must update memory
                        // but not insert the doc a second time (restore nets Buy docs, a duplicate would double the position).
                        skipInsert = true;
                    }
                }
                // First writer wins: resting orders were recorded at placement, so this only fills in the owner of orders that fill
                // in the same call that placed them.
                recordOrderOwner(id, tradeEvent.user, tradeEvent.broker ?? 'kite');
            } catch (e) {
                this.processedFillIds.delete(key);
                this.livePartialBuys.delete(key);
                throw e;
            }
        }
        if (earlier) tradeEvent = this.restOfOrder(report, earlier);
        // hadRow: an OPEN row (quantity > 0) existed, so this Sell reduced a position; a zero-quantity row proves nothing about flatness.
        // Matches tsym ONLY, on purpose: _processTradeEvent reduces a row by tsym+user+broker, so a token-only match (different tsym) would not
        // reduce anything and must not count as proof. (The sync paths build their event from the holder's own tsym, so their token match is safe.)
        const hadRow = this.trades.some((x) => (x.broker ?? 'kite') === (tradeEvent.broker ?? 'kite') && (x.user || 'Default') === (tradeEvent.user || 'Default') && x.tsym === tradeEvent.tsym && Number(x.quantity) > 0);
        try {
            await this._processTradeEvent(tradeEvent, skipInsert);
        } catch (e) {
            // Not booked in memory: release the id so a retry is processed instead of silently dropped as a duplicate, and
            // remember that the raw doc may already exist so the retry does not mistake it for a completed booking.
            if (earlier) {
                this.livePartialBuys.set(key, earlier); // only the rest failed: the earlier part stays booked and the id claimed
            } else if (id) {
                this.processedFillIds.delete(key);
                this.livePartialBuys.delete(key);
                this.failedBookingFillIds.add(key);
            }
            throw e;
        }
        if (id) { this.failedBookingFillIds.delete(key); if (tradeEvent.action === 'Sell' && hadRow) this.markSellBooked(id, tradeEvent.broker); }
        // Newly booked (every duplicate / already-stored path returned above): only now may a parked Sell be cleared.
        if (tradeEvent.action === 'Sell') this.clearParkedSells(tradeEvent, hadRow);
        // One throwing listener must not skip the rest (the strategy notification) after the position is already booked.
        // notify=false: the caller books its own leg from the answer (bookAdoptedBuy), a notification would book it twice.
        for (const l of notify ? this.fillListeners : []) {
            try { l(tradeEvent.user || 'Default', tradeEvent); } catch (e) { Log.log(`[order] ALERT: a fill listener threw for ${tradeEvent.tsym} order ${tradeEvent.brokerOrderId} (the other listeners still ran):`, e); }
        }
        // 'Whenever another trade happens': any booked trade of this broker and contract re-checks it for a non-platform sell (debounced; a sell booked by
        // the check itself does not re-trigger it).
        if (tradeEvent.broker && tradeEvent.broker !== 'paper' && !(id != null && this.foreignBookedIds.has(this.fk(tradeEvent.broker, id)))) this.foreignWatch.request(tradeEvent.broker as BrokerKey, tradeEvent.tsym, 'own-trade');
    }

    // Dedicated recorder for a strategy's own SellToOpen/BuyToClose fills (e.g.
    // ButterflyStrategy's short legs). Never routes through _processTradeEvent's Buy/Sell
    // branches: those assume every Buy opens/adds-to a long and every Sell reduces an
    // existing long-trades entry (no-op, zero audit trail, if none exists) - a BuyToClose
    // recorded as a plain 'Buy' there would hit the "no existing entry" case and wrongly
    // create a phantom open-long that nothing ever naturally closes. Additive only - every
    // other strategy's bookkeeping behavior via recordFill/_processTradeEvent is untouched.
    async recordShortFill(tradeEvent: Trade): Promise<void> {
        this.rollPnlDay();
        if (tradeEvent.brokerOrderId) {
            if (this.processedFillIds.has(this.fk(tradeEvent.broker, tradeEvent.brokerOrderId))) {
                Log.log(`[order] Ignoring redelivered short fill for broker order ${tradeEvent.brokerOrderId} (${tradeEvent.tsym}) - already processed`);
                return;
            }
            this.processedFillIds.add(this.fk(tradeEvent.broker, tradeEvent.brokerOrderId));
        }
        Log.log(`[order] ${tradeEvent.action} (short) ${tradeEvent.tsym} qty=${tradeEvent.quantity} price=${tradeEvent.price} status=${tradeEvent.status}`);
        tradeEvent.entryTime = new Date();
        stampOrderKey(tradeEvent);
        Mongo.getInstance()?.insert(tradeEvent).catch((e) => {
            Log.log('[order] Mongo insert failed for short fill (continuing without persistence):', tradeEvent.tsym, e);
        });

        if (tradeEvent.action === 'SellToOpen') {
            const idx = this.shortTrades.findIndex((t) => t.tsym === tradeEvent.tsym && t.user === tradeEvent.user && t.broker === tradeEvent.broker);
            if (idx === -1) {
                this.shortTrades.push(Object.assign(new Trade(), tradeEvent)); // a copy: later merges must not change this fill's quantity (see the Buy branch)
            } else {
                const t = this.shortTrades[idx];
                const traded = t.quantity * t.price;
                const newTraded = tradeEvent.quantity * tradeEvent.price;
                t.quantity += tradeEvent.quantity;
                t.price = (traded + newTraded) / t.quantity;
            }
        } else if (tradeEvent.action === 'BuyToClose') {
            const idx = this.shortTrades.findIndex((t) => t.tsym === tradeEvent.tsym && t.user === tradeEvent.user && t.broker === tradeEvent.broker);
            if (idx === -1) {
                Log.log(`[order] WARNING: BuyToClose for ${tradeEvent.tsym} (${tradeEvent.user}) has no matching SellToOpen entry - dropping (no phantom position created)`);
                this.notifyPositionsChanged();
                return;
            }
            const shortTrade = this.shortTrades[idx];
            // Clamp, same discipline _processTradeEvent's long-side Sell branch uses - a
            // strategy bug or a desynced close must never go negative here.
            const closeQty = Math.min(tradeEvent.quantity, shortTrade.quantity);
            if (tradeEvent.quantity > shortTrade.quantity) {
                Log.log(`[order] WARNING: BuyToClose qty ${tradeEvent.quantity} for ${tradeEvent.tsym} (${tradeEvent.user}) exceeds tracked short qty ${shortTrade.quantity} - clamping`);
            }
            // Reversed vs. the long P&L formula in _processTradeEvent: a short profits when
            // price falls (sold high, bought back low).
            const realizedPnL = (shortTrade.price - tradeEvent.price) * closeQty;
            const user = shortTrade.user || 'Default';
            const cumulative = (this.userPnL.get(user) || 0) + realizedPnL;
            this.userPnL.set(user, cumulative);
            this.checkDrawdownNotification(user, cumulative);

            const closedPortion = new Trade();
            closedPortion.tsym = shortTrade.tsym;
            closedPortion.token = shortTrade.token;
            closedPortion.quantity = closeQty;
            closedPortion.price = shortTrade.price;
            closedPortion.action = 'BuyToClose';
            closedPortion.user = user;
            closedPortion.broker = shortTrade.broker;
            closedPortion.open = false;
            closedPortion.realizedPnL = realizedPnL;
            closedPortion.entryTime = shortTrade.entryTime;
            closedPortion.exitTime = new Date();
            closedPortion.strategy = shortTrade.strategy;
            this.closedTrades.push(closedPortion);
            this.persistClosedTrade(closedPortion, user, tradeEvent.price);

            shortTrade.quantity -= closeQty;
            if (shortTrade.quantity <= 0) this.shortTrades.splice(idx, 1);
        } else {
            Log.log(`[order] WARNING: recordShortFill called with unexpected action '${tradeEvent.action}' for ${tradeEvent.tsym} - ignoring (expected SellToOpen/BuyToClose)`);
            return;
        }
        this.notifyPositionsChanged();
    }

    // Prism/Shoonya websocket 'om' message shape - kept for the legacy order path.
    async updateTradeFromPrismMessage(data: any): Promise<Trade | void> {
        // Every fill row of the account arrives here, the platform's and the user's own (app) orders alike. An order that is not the platform's (not placed
        // by this process, not tracked, not booked, not in the owner ledger) is never booked as the 'Default' user (it used to be: a foreign fill of the
        // account would have become a 'Default' trade); a SELL of it triggers the non-platform-sell attribution instead.
        if (data.flqty != undefined && data.norenordno) {
            const foreign = await this.noteBrokerOrderEvent('prism', { orderId: String(data.norenordno), side: data.trantype === 'S' ? 'Sell' : data.trantype === 'B' ? 'Buy' : null, tsym: data.tsym ? String(data.tsym) : undefined, filled: true, fillAt: parseBrokerTime(data.fltm) });
            if (foreign) { Log.log(`[order] prism order ${data.norenordno} (${data.trantype} ${data.tsym}) is not the platform's - not booked as a platform fill`); return; }
        }
        if (data.flqty == undefined) return;
        // After a restart orderUserMap is empty, so the persisted ledger answers before the contract-name guess of resolveUser (live 2026-12-07: a
        // resting sell placed before a restart was booked as 'Default', and the sync then closed the strategy's leg a second time at an estimate).
        const id = String(data.norenordno ?? '');
        const user = this.orderUserMap.get(this.fk('prism', id)) ?? (await loadOrderOwners([id], 'prism')).get(id) ?? this.resolveUser(id, data.tsym);

        const tradeEvent = new Trade();
        tradeEvent.tsym = data.tsym as string;
        tradeEvent.quantity = parseInt(data.qty);
        // The order's average (avgprc, cumulative) first: flprc is only the last chunk's price when the order filled in several chunks.
        tradeEvent.price = parseFloat(data.avgprc ?? data.flprc);
        tradeEvent.action = data.trantype == 'S' ? 'Sell' : 'Buy';
        tradeEvent.status = data.status;
        tradeEvent.right = /PE$/i.test(tradeEvent.tsym) ? PUT : CALL;
        tradeEvent.user = user;
        tradeEvent.broker = 'prism';
        tradeEvent.brokerOrderId = data.norenordno;
        if (tradeEvent.action == 'Buy') tradeEvent.lastTradePrice = tradeEvent.price;

        const isCompleted = data.fillshares == data.qty && data.status == 'COMPLETE';
        if (!isCompleted) return;

        this.clearOrder(data.norenordno);
        await this.recordFill(tradeEvent);
        return tradeEvent;
    }

    private async _processTradeEvent(tradeEvent: Trade, skipInsert = false) {
        Log.log(`[order] ${tradeEvent.action} ${tradeEvent.tsym} qty=${tradeEvent.quantity} price=${tradeEvent.price} status=${tradeEvent.status}`);
        // Every raw fill doc needs a real entryTime, not just a token's first
        // fill - restoreOneOpenTrade's `entryTime: { $gte: startOfDay() }`
        // query otherwise silently excludes later same-day fills (e.g. an
        // averaging buy) from restart recovery.
        tradeEvent.entryTime = new Date();
        // A fill doc without the contract token (a manual square-off builds its Sell from tsym alone) is invisible to the token-filtered restore:
        // the Buy then restored as still open after a restart (live 2026-11-13, a 325-lot put booked closed twice). Take the token (and right /
        // strategy) from the position this fill acts on, BEFORE the raw doc is inserted.
        if (tradeEvent.token == null || String(tradeEvent.token) === '') {
            const own = this.trades.find((t) => t.tsym == tradeEvent.tsym && t.user == tradeEvent.user && t.broker == tradeEvent.broker);
            if (own?.token) tradeEvent.token = own.token;
            if (own && tradeEvent.right == null && own.right != null) tradeEvent.right = own.right;
            if (own && tradeEvent.strategy == null && own.strategy != null) tradeEvent.strategy = own.strategy;
        }
        // Fire-and-forget, same convention as checkDrawdownNotification/
        // persistClosedTrade elsewhere in this class - never let a Mongo
        // hiccup block live bookkeeping. The .catch() (not a try/catch,
        // which cannot catch a rejection from a promise that isn't awaited)
        // is what actually prevents an unhandled promise rejection from
        // crashing the `order` process on a transient Mongo error.
        if (!skipInsert && tradeEvent.broker !== 'paper') {
            stampOrderKey(tradeEvent); // persisted brokerOrderKey = '<broker>:<raw id>' beside the raw brokerOrderId (indexed; the fill dedupe reads it)
            // A lost raw doc means a restart cannot restore this fill (a Buy never comes back as a position, a Sell leaves a closed one open):
            // retry twice before giving up with an ALERT. A duplicate-key error on a retry just means an earlier attempt did land.
            const insertWithRetry = async (): Promise<void> => {
                for (let attempt = 1; ; attempt++) {
                    try { await Mongo.getInstance()!.insert(tradeEvent); return; }
                    catch (e: any) {
                        if (e?.code === 11000) return;
                        if (attempt >= 3) { Log.log(`[order] ALERT: Mongo insert of the ${tradeEvent.action} fill ${tradeEvent.tsym} (order ${tradeEvent.brokerOrderId}) failed ${attempt} times - memory is right but a restart would NOT restore it; run the sync:`, e); return; }
                        Log.log(`[order] Mongo insert failed for trade event ${tradeEvent.tsym} (attempt ${attempt}/3), retrying:`, e?.message ?? e);
                        await new Promise((r) => setTimeout(r, attempt * 1500));
                    }
                }
            };
            const p = Mongo.getInstance() ? insertWithRetry() : undefined;
            const oid = tradeEvent.brokerOrderId ? this.fk(tradeEvent.broker, tradeEvent.brokerOrderId) : undefined;
            if (p && oid) {
                // Chained with any earlier insert for the same order so a retry waits for all of them, not just the latest.
                const prior = this.pendingFillInserts.get(oid);
                const tracked: Promise<unknown> = (prior ? Promise.all([prior, p]) : p).finally(() => { if (this.pendingFillInserts.get(oid) === tracked) this.pendingFillInserts.delete(oid); });
                this.pendingFillInserts.set(oid, tracked);
            }
        }

        if (tradeEvent.action == 'Buy') {
            // A resting buy's own reservation first (by order id); otherwise the FIFO/in-context release as before.
            // The rest of an order already booked in part releases no other order's reservation.
            if (!(tradeEvent.brokerOrderId && this.releaseReservationForOrder(tradeEvent.brokerOrderId, tradeEvent.broker)) && !tradeEvent.bookedBefore) {
                this.releasePending(tradeEvent.user || 'Default', tradeEvent.broker, tradeEvent.quantity * tradeEvent.price);
            }
            const index = this.trades.findIndex((t) => t.tsym == tradeEvent.tsym && t.user == tradeEvent.user && t.broker == tradeEvent.broker);
            if (index == -1) {
                // A COPY is stored: the open row is an aggregate that later buys of the contract add their quantity to. Storing the fill's own
                // object let a second fill of the same contract (two freeze-quantity parts filling in the same instant) raise this fill's quantity
                // before its listeners ran, so strategies were told 2470 for the 1755 part and booked the 715 part twice (2026-11-23 14:18).
                this.trades.push(Object.assign(new Trade(), tradeEvent, tradeEvent.brokerOrderId ? { buyOrderIds: [String(tradeEvent.brokerOrderId)] } : {}));
            } else {
                const trade = this.trades[index];
                // The newest buy's ANT product: it differs only when the older row is an earlier day's INTRADAY one the broker already squared off.
                if (tradeEvent.product) trade.product = tradeEvent.product;
                if (tradeEvent.brokerOrderId && !(trade.buyOrderIds ?? []).includes(String(tradeEvent.brokerOrderId))) trade.buyOrderIds = [...(trade.buyOrderIds ?? []), String(tradeEvent.brokerOrderId)];
                const traded = trade.quantity * trade.price;
                const newTraded = tradeEvent.quantity * tradeEvent.price;
                trade.quantity += tradeEvent.quantity;
                trade.price = (traded + newTraded) / trade.quantity;
                // A later buy that brought its own GTT: the merged row can hold only one primary id, and dropping the other would leave
                // that trigger live with nothing ever deleting it (it sells without the never-short guard).
                for (const id of [tradeEvent.gttTriggerId, ...(tradeEvent.extraGttTriggerIds ?? [])]) {
                    if (id == null) continue;
                    if (trade.gttTriggerId == null) trade.gttTriggerId = id;
                    else if (trade.gttTriggerId !== id && !(trade.extraGttTriggerIds ?? []).includes(id)) trade.extraGttTriggerIds = [...(trade.extraGttTriggerIds ?? []), id];
                }
            }
            // A buy that fills after a breach (a pending order) must not stay open
            // uncovered: the same check that runs on sells liquidates it.
            // Not awaited: the ledger reads must not delay this fill's publication.
            this.checkBreachAndNotify(tradeEvent.user || 'Default').catch((e) => Log.log('[order] breach check failed after buy fill:', e));
        } else {
            const index = this.trades.findIndex((t) => t.tsym == tradeEvent.tsym && t.user == tradeEvent.user && t.broker == tradeEvent.broker);
            if (index != -1) {
                const buyTrade = this.trades[index];
                const user = buyTrade.user || 'Default';

                // A single tsym+user entry here is an aggregate over every buy
                // seen for that contract (see the Buy branch above) - a strategy
                // that stacks multiple concurrent legs on the same contract
                // (e.g. ContinuousStrategy's spawn levels) can sell less than
                // the full aggregate in one fill. Reduce by the sold quantity
                // instead of closing the whole aggregate, so the remainder
                // stays tracked as open (was previously deleted outright on any
                // sell, silently orphaning the rest of the position from
                // bookkeeping - and therefore from capitalCheck/getCurrentInvestment
                // - even though it was still open at the broker).
                let sellQty = tradeEvent.quantity;
                if (sellQty > buyTrade.quantity) {
                    Log.log(`[order] WARNING: sell qty ${sellQty} for ${tradeEvent.tsym} (${user}) exceeds tracked open qty ${buyTrade.quantity} - clamping; bookkeeping may be desynced from the broker`);
                    sellQty = buyTrade.quantity;
                }

                const realizedPnL = (tradeEvent.price - buyTrade.price) * sellQty;
                const cumulative = (this.userPnL.get(user) || 0) + realizedPnL;
                this.userPnL.set(user, cumulative);
                Log.log(`[order] User '${user}' closed. P&L: ${realizedPnL.toFixed(2)}, Cumulative: ${cumulative.toFixed(2)}`);
                this.checkDrawdownNotification(user, cumulative);

                const closedPortion = new Trade();
                closedPortion.tsym = buyTrade.tsym;
                closedPortion.token = buyTrade.token;
                closedPortion.right = buyTrade.right;
                closedPortion.quantity = sellQty;
                closedPortion.price = buyTrade.price;
                closedPortion.action = 'Sell';
                closedPortion.user = user;
                closedPortion.broker = buyTrade.broker;
                closedPortion.open = false;
                closedPortion.realizedPnL = realizedPnL;
                closedPortion.entryTime = buyTrade.entryTime;
                closedPortion.exitTime = new Date();
                closedPortion.strategy = buyTrade.strategy;
                this.closedTrades.push(closedPortion);
                // Position state is updated BEFORE any await: other fills run while
                // this one awaits, and must see this fill's quantity and removal.
                buyTrade.quantity -= sellQty;
                // A Kite GTT bypasses the never-short guard: left live after this exit it could sell a flat (or smaller) account short, and a
                // GTT sized for the old quantity is wrong for what remains. The GTT's own fill (pollGttFills) clears the id before booking.
                let gttsToRelease = [buyTrade.gttTriggerId, ...(buyTrade.extraGttTriggerIds ?? [])].filter((id): id is number => id != null);
                // A GTT's own exit (the poll removed the fired id from the row first) sold ONE lot: the row's other GTTs are the other lots' broker
                // exits and stay live while lots remain (releasing them handed those lots to the in-app monitor, and a fired-but-unbooked one was lost).
                // Nothing left: whatever is still live must go (it would sell a flat account short).
                if (tradeEvent.brokerOrderId && this.gttFiredOrders.has(this.fk(tradeEvent.broker, tradeEvent.brokerOrderId)) && buyTrade.quantity > 0) gttsToRelease = [];
                if (tradeEvent.brokerOrderId && this.keepGttSells.has(this.fk(tradeEvent.broker, tradeEvent.brokerOrderId)) && buyTrade.quantity > 0) gttsToRelease = [];
                if (gttsToRelease.length > 0) {
                    buyTrade.gttTriggerId = undefined as any;
                    buyTrade.extraGttTriggerIds = undefined;
                    this.trackGttRelease(this.releaseGtt(buyTrade, gttsToRelease));
                }
                if (buyTrade.quantity <= 0) {
                    this.trades.splice(index, 1);
                    if (buyTrade.token) exitMonitor.unregisterTrade(user, buyTrade.token, buyTrade.broker === 'ant' || buyTrade.broker === 'prism' || buyTrade.broker === 'kite' ? buyTrade.broker : undefined);
                }

                // Not awaited: the row is counted from memory (unpersistedClosed) while its
                // write is in flight, so the breach check needs no wait on the ledger write.
                this.persistClosedTrade(closedPortion, user, tradeEvent.price, tradeEvent);
                this.checkBreachAndNotify(user);
            } else if (tradeEvent.user && tradeEvent.broker && tradeEvent.broker !== 'paper') {
                // No open position in memory for this Sell, so no closed-trade row is written here. The raw fill is stored; once its insert has
                // landed, rebuild this contract's closes from the fills (a no-op when Mongo holds no Buy for it, i.e. a foreign sell).
                Log.log(`[order] ALERT: Sell ${tradeEvent.tsym} qty=${tradeEvent.quantity} price=${tradeEvent.price} (${tradeEvent.user}, ${tradeEvent.broker}) has no open position in memory - the fill is stored; repairing its closed trade from Mongo`);
                const inserted = tradeEvent.brokerOrderId ? this.pendingFillInserts.get(this.fk(tradeEvent.broker, tradeEvent.brokerOrderId)) : undefined;
                void Promise.resolve(inserted).catch(() => undefined)
                    .then(() => this.repairClosedTradesFromFills(tradeEvent.broker as BrokerKey, [], { lookbackDays: 1, only: { user: tradeEvent.user as string, tsym: tradeEvent.tsym } }))
                    .catch((e) => Log.log('[order] closed-trade repair after an unmatched Sell failed:', e?.message ?? e));
            }
        }
        this.notifyPositionsChanged();
    }

    private gttReleases = new Set<Promise<void>>();
    private trackGttRelease(p: Promise<void>): void {
        this.gttReleases.add(p);
        p.finally(() => this.gttReleases.delete(p));
    }
    // Resolves once every GTT delete started by a Sell fill has finished (tests; the order process never needs to wait).
    async whenGttReleased(): Promise<void> {
        while (this.gttReleases.size > 0) await Promise.all([...this.gttReleases]);
    }

    // Deletes the GTT of a position that has just been sold from, then hands what is left (if anything) to the in-app exit monitor.
    // Releases every GTT a tracked trade still carries when that trade is dropped or cut by a path other than a booked Sell (a GTT bypasses
    // the never-short guard: one left live, or sized for a larger quantity, can sell more than is held).
    private releaseTradeGtts(t: Trade): void {
        const ids = [t.gttTriggerId, ...(t.extraGttTriggerIds ?? [])].filter((id): id is number => id != null);
        if (ids.length === 0) return;
        t.gttTriggerId = undefined as any;
        t.extraGttTriggerIds = undefined;
        this.trackGttRelease(this.releaseGtt(t, ids));
    }

    private async releaseGtt(trade: Trade, gttTriggerIds: number[]): Promise<void> {
        for (const gttTriggerId of gttTriggerIds) {
            try {
                await Kite.getInstance().deleteGTT(gttTriggerId);
                Log.log(`[order] GTT ${gttTriggerId} for ${trade.tsym} (${trade.user}) deleted - the position was sold from outside the GTT`);
            } catch (e) {
                // A GTT that already fired (its own sell is the fill being booked) cannot be deleted: only an ACTIVE one is a danger.
                let stillActive = true;
                try {
                    const live: any[] = await Kite.getInstance().getGTTs();
                    const g = live.find((x) => x.id === gttTriggerId);
                    stillActive = !!g && g.status === 'active';
                    // It FIRED while this other sell was booked (a manual/in-app exit racing the broker's own): its sell is real and the platform's
                    // own. Booked as such (never left to be read as 'a sell outside the platform'); when nothing is left to book it against, the
                    // account was sold twice and that is a real inconsistency.
                    if (g && g.status === 'triggered') {
                        let booked = false;
                        try { booked = (await this.gttSupport?.bookOrphan(trade, g)) ?? false; } catch (be) { Log.log(`[order] booking the exit of fired GTT ${gttTriggerId} (${trade.tsym}, ${trade.user}) failed:`, be); }
                        if (!booked) Log.log(`[order] ALERT: GTT ${gttTriggerId} for ${trade.tsym} (${trade.user}) FIRED at the broker while the platform sold the same position (cause class: gtt-and-exit-both-sold) - its sell could not be booked against an open lot; the account may be short`);
                    }
                } catch { /* cannot tell: assume it is live */ }
                if (stillActive) Log.log(`[order] ALERT: GTT ${gttTriggerId} for ${trade.tsym} (${trade.user}) could NOT be deleted after a sell and may still be live - delete it by hand in Kite:`, e);
            }
        }
        if (trade.quantity > 0 && trade.token && (trade.targetPrice != null || trade.stopLossPrice != null)) {
            exitMonitor.registerTrade(trade, exchangeForTsym(trade.tsym), 'kite'); // replaces the watch-only entry: the in-app monitor now owns the exit
        }
    }

    // Called once at order-process startup: this.closedTrades is in-memory
    // only and doesn't survive a restart, but the 'closedTrades' Mongo
    // collection (see persistClosedTrade) is the durable record of every
    // realized trade. Reloads today's closed trades back into memory so
    // /closedtrades and /positionstream (both served from this.closedTrades,
    // not Mongo) don't go blank on every restart even though the trades were
    // never actually lost. Scoped to today (not all-time) to match the
    // existing "today" convention used elsewhere in this file (drawdown
    // checks, daily trade limit) and to keep the reload bounded.
    async loadClosedTradesFromMongo(): Promise<void> {
        try {
            const db = Mongo.getInstance()?.db;
            if (!db) return;
            const rows = await db.collection('closedTrades').find({ exitTime: { $gte: OrderBookkeeping.startOfDay() } }).toArray();
            for (const row of rows) {
                const trade = new Trade();
                trade.tsym = row.tsym;
                trade.token = row.token;
                trade.right = row.right ?? (/PE$/i.test(row.tsym ?? '') ? PUT : /CE$/i.test(row.tsym ?? '') ? CALL : undefined);
                trade.quantity = row.quantity;
                trade.price = row.entryPrice;
                trade.lastTradePrice = row.exitPrice;
                trade.action = 'Sell';
                trade.status = 'COMPLETE';
                trade.user = row.user;
                trade.broker = normalizeBrokerName(row.broker) as any;
                trade.open = false;
                trade.realizedPnL = row.realizedPnL;
                trade.entryTime = row.entryTime;
                trade.exitTime = row.exitTime;
                trade.strategy = row.strategy;
                this.closedTrades.push(trade);
            }
            if (rows.length > 0) {
                Log.log(`[order] Reloaded ${rows.length} closed trade(s) from Mongo for today`);
            }
        } catch (e) {
            Log.log('[order] loadClosedTradesFromMongo failed (not blocking startup):', e);
        }
    }

    // Called once at order-process startup, alongside loadClosedTradesFromMongo:
    // this.trades (currently-open positions) is in-memory only and has no
    // closedTrades-style durable "open positions" collection to reload from -
    // every fill, Buy AND Sell, gets its own raw insertOne into Mongo's `Trade`
    // collection (see _processTradeEvent), with no open/closed flag or linkage
    // between them. Not safely queryable as "current open positions" on its
    // own (would require replaying/netting fills, exactly the kind of fragile
    // logic to avoid for a live-money restore path).
    //
    // Design: the broker is ground truth for *which* contracts are actually
    // open right now, immune to any of our own process restarts. For each
    // open broker position, restoreOpenTradesForTsym (below) recovers the
    // app-only fields the broker doesn't know (user/targetPrice/
    // stopLossPrice/gttTriggerId/strategy/antOrderNo/prismCoverOrderNo) from
    // Mongo's raw Buy fills - finalizeEntry (kiteExecutor.ts/
    // antExecutor.ts)/prismExecutor.ts's buyOnPrism always set those on the
    // Trade object before calling recordFill, so the raw Mongo insert
    // already captured them. Split per-user (not just per-tsym) - see that
    // function's own comment for why that split matters once more than one
    // app user can share a broker.
    // Was NIFTY-only ("this app only trades NIFTY index options") until
    // TopStockOptionsOpeningGapStrategy started trading individual stock
    // options over ANT too - a hardcoded NIFTY-prefix filter here silently
    // excluded every one of its positions from reconcileAntPositions,
    // dropping them from bookkeeping.trades on any order-process restart (and
    // from restoreOpenTradesForTsym's resulting Mongo-event processing, which
    // is what feeds the realized-P&L bookkeeping on the eventual exit fill).
    // Broadened to any option contract (CE/PE), relying on
    // restoreOpenTradesForTsym's own per-tsym Mongo lookup (below) - not this
    // filter - as the real guard against the 2026-09-03 incident (unrelated
    // stock-option/other-index positions placed outside the app, e.g. AMBER,
    // BANKNIFTY): a tsym with no matching app-originated Buy doc in Mongo
    // restores nothing and just logs a WARNING (restoreOpenTradesForTsym's
    // `restored.length === 0` branch), so broadening the candidate set here
    // doesn't let a genuinely foreign broker position back in.
    // ANT uses TWO different tsym conventions depending on index, confirmed live
    // 2026-10-21: SENSEX/BFO has a genuine trailing 'CE'/'PE' suffix after the strike
    // (e.g. 'SENSEX26O2274300PE'), but NIFTY embeds the option-type letter right
    // before the strike with nothing after it (e.g. 'NIFTY27OCT26C23000',
    // '...P22950' - ends in digits, never 'CE'/'PE'). The old endsWith-only check
    // silently excluded every NIFTY ANT option position from reconcileAntPositions,
    // dropping them from bookkeeping.trades (and therefore every strategy's own
    // reconcile()/getOpenTrades view) on every order-process restart - the real root
    // cause of a live incident where a naked BulkPcr-NIFTY call was invisible to
    // reconcile() no matter how long the order process had been warm, since this
    // gate ran before any per-tsym Mongo lookup ever got a chance to run.
    private static isOptionContract(tsym: string | undefined): boolean {
        if (typeof tsym !== 'string') return false;
        if (tsym.endsWith('CE') || tsym.endsWith('PE')) return true;
        return /[CP]\d+$/.test(tsym);
    }

    // A restored position's stop is held to the loss budget too (the raw fill docs hold the stop each fill was placed with).
    private capRestoredStop(trade: Trade): void {
        const budget = this.lossBudgetFor(trade.user);
        if (budget === undefined || trade.strategy || trade.stopLossPrice == null || !(trade.quantity > 0)) return;
        const need = lossBudgetStopPrice(budget, trade.quantity, trade.price);
        if (need !== undefined && need > trade.stopLossPrice + 1e-9) {
            Log.log(`[order] loss budget ${Math.round(budget)}: restored stop of ${trade.tsym} (${trade.user}) raised ${trade.stopLossPrice} -> ${need}`);
            trade.stopLossPrice = need;
            // An ANT bracket keeps the stop it was placed with: the in-app monitor is the hard backup at the budget stop. (A Kite GTT's stop is
            // read from the broker by the GTT poll, kiteExecutor.checkGttsAgainstBudget.)
            if (trade.antOrderNo) trade.hardStopPrice = need;
        }
    }

    private mergeRestored(restored: Trade[]): void {
        for (const trade of restored) {
            // Same guard as ContinuousStrategy's Fix 4 (legsByToken collision) -
            // never silently merge two broker-reported open positions on the
            // same token into one bookkeeping entry.
            if (this.trades.some((t) => t.token === trade.token && t.user === trade.user && t.broker === trade.broker)) {
                Log.log(`[order] loadOpenTradesFromBroker: REFUSING to add duplicate - token ${trade.token} (${trade.tsym}) already restored for user ${trade.user}`);
                continue;
            }
            this.trades.push(trade);
        }
        if (restored.length > 0) {
            Log.log(`[order] Reloaded ${restored.length} open trade(s) from broker`);
            exitMonitor.reconcileFromTrades(this.trades);
        }
    }

    // Run only by the explicit 'reconcileBrokerPositions' step (POST /reconcile)
    // - not at startup or on login. A stale/expired session at the time of an
    // earlier run must not leave real open positions untracked; the user re-runs
    // it after a login (2026-09-03
    // incident: session was invalid at startup, a same-session re-login later
    // fixed it, but nothing re-ran this, so bookkeeping.trades stayed empty
    // against 4 real open Kite positions).
    // Returns true only when the broker's positions were fetched and restored;
    // false means this broker could not be read (reported back to the
    // POST /reconcile caller).
    async reconcileKitePositions(): Promise<boolean> {
        const restored: Trade[] = [];
        try {
            const positions = await Kite.getInstance().getPositions();
            const open = (positions?.net || []).filter((p: any) => p.quantity !== 0 && OrderBookkeeping.isOptionContract(p.tradingsymbol));
            for (const p of open) {
                restored.push(...(await this.restoreOpenTradesForTsym(p.tradingsymbol, p.quantity, p.instrument_token != null ? String(p.instrument_token) : undefined, 'kite', { avg: p.average_price, ltp: p.last_price })));
            }
        } catch (e) {
            Log.log('[order] reconcileKitePositions: Kite getPositions failed (continuing without restore):', e?.message ?? e);
            return false;
        }
        this.mergeRestored(restored);
        await this.bookForeignSellShortfall('kite', { notifyStrategies: false, graceMs: 0, confirm: false }); // a manual sell that took the platform's lots: at its trade-book price, before the flat-position close below
        await this.syncExternalClosesSafe('kite'); // a position the broker closed on its own is booked (the readers above only add)
        return true;
    }

    // Caveat, not yet live-verified: ANT's getPositions() return shape is
    // untyped/`any` and hasn't been confirmed against a real response - same
    // caveat ToDo.md already carries for AntOrderNotifyStream's norenordno/
    // flprc fields. The field names below were confirmed live 2026-10-21 against a
    // real GET /open-api/od/v1/positions response (ANT.getPositions()): quantity is
    // `netQuantity`, the instrument token is `instrumentId` - NOT `netQty`/`netqty`/
    // `token`, which was this function's previous never-observed guess and meant
    // `Number(p.netQty ?? p.netqty ?? 0)` always fell through to the `?? 0` default,
    // so this filter excluded every single ANT position regardless of quantity or
    // symbol - reconcileAntPositions had never actually restored anything. Called
    // both at startup and reactively after a successful ANT login (see
    // reconcileKitePositions's comment for why).
    async reconcileAntPositions(): Promise<boolean> {
        const restored: Trade[] = [];
        try {
            const positions = await ANT.getInstance().getPositions({ strict: true });
            const list = Array.isArray(positions) ? positions : [];
            const open = list.filter((p: any) => Number(p.netQuantity ?? 0) !== 0 && OrderBookkeeping.isOptionContract(p.tradingSymbol));
            for (const p of open) {
                const tsym = p.tradingSymbol;
                const qty = Number(p.netQuantity);
                const token = p.instrumentId != null ? String(p.instrumentId) : undefined;
                restored.push(...(await this.restoreOpenTradesForTsym(tsym, qty, token, 'ant', { avg: p.netAveragePrice, ltp: p.ltp })));
            }
        } catch (e) {
            Log.log('[order] reconcileAntPositions: ANT getPositions failed (continuing without restore):', e?.message ?? e);
            return false;
        }
        this.mergeRestored(restored);
        await this.bookForeignSellShortfall('ant', { notifyStrategies: false, graceMs: 0, confirm: false }); // a manual sell that took the platform's lots: at its trade-book price, before the flat-position close below
        await this.syncExternalClosesSafe('ant'); // a position the broker closed on its own is booked (the readers above only add)
        return true;
    }

    // Mirrors reconcileAntPositions's shape exactly. Without this, restarting
    // `order` while a LegManager-driven strategy (ContinuousStrategy/
    // SupportResistanceStrategy) has an open Breeze leg would leave
    // bookkeeping.trades empty for it - the strategy's own restart-reconcile
    // (LegManager.restoreFromOpenTrades) never runs since it only fires when
    // OrderClient.getOpenTrades reports something to restore, so it would
    // silently open a duplicate root leg while the real one sits open and
    // untracked at the broker. Field names (stock_code/expiry_date/
    // strike_price/right/quantity) confirmed live 2026-09-17 against a real
    // open position - see breezeExecutor.ts's getPositionsOnBreeze comment.
    // The tokens that identify one Breeze position's exact contract (expiry included) in the Mongo fills: the ANT-native token (what a
    // bare Breeze buy stores as Trade.token) and Breeze's own. Empty when the contract cannot be resolved (the restore then keeps the old
    // tsym-wide behaviour).
    private async breezeContractTokens(p: any, optionType: 'CE' | 'PE'): Promise<string[]> {
        const tokens: string[] = [];
        try {
            const strike = Number(p.strike_price);
            const rec = await BreezeContractMaster.getInstance().findOption(String(p.stock_code), String(p.expiry_date), strike, optionType);
            if (rec?.token) tokens.push(String(rec.token));
            const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(p.expiry_date));
            const month = m ? ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2].toLowerCase()) : -1;
            if (m && month >= 0 && rec) {
                const ant = AntContractMaster.getInstance().findOption({ symbol: indexNameFor(String(p.stock_code)), exch: rec.exchange, strike: String(strike), optionType, expiryEpochMs: Date.UTC(Number(m[3]), month, Number(m[1])) });
                if (ant?.token) tokens.push(String(ant.token));
            }
        } catch (e: any) {
            Log.log(`[order] reconcileBreezePositions: could not resolve the contract tokens of ${p.stock_code} ${p.expiry_date} ${p.strike_price} ${optionType} (${e?.message ?? e}) - restoring by trading symbol only`);
        }
        return tokens;
    }

    async reconcileBreezePositions(): Promise<boolean> {
        const restored: Trade[] = [];
        try {
            // No valid session = positions can't be read, so this is NOT reconciled
            // (a logged-out Breeze must be logged in before it can be reconciled).
            if (!(await withTimeout(Breeze.getInstance().hasValidSession(), 15000, 'Breeze hasValidSession'))) return false;
            const result = await withTimeout(Breeze.getInstance().getPortfolioPositions(), 15000, 'Breeze getPortfolioPositions');
            const rows = Array.isArray(result?.Success) ? result.Success : [];
            for (const p of rows) {
                const optionType = p.right === 'Call' ? 'CE' : p.right === 'Put' ? 'PE' : undefined;
                if (!optionType) continue;
                const tsym = breezeTsym(String(p.stock_code), String(p.expiry_date), p.strike_price, optionType);
                const qty = Number(p.quantity ?? 0);
                if (qty === 0 || !OrderBookkeeping.isOptionContract(tsym)) continue;
                restored.push(...(await this.restoreOpenTradesForTsym(tsym, qty, undefined, 'breeze', { avg: p.average_price, ltp: p.ltp }, await this.breezeContractTokens(p, optionType), [breezeLegacyTsym(String(p.stock_code), p.strike_price, optionType), `${p.stock_code}${p.strike_price}${optionType}`])));
            }
        } catch (e) {
            Log.log('[order] reconcileBreezePositions: Breeze getPortfolioPositions failed (continuing without restore):', e?.message ?? e);
            return false;
        }
        this.mergeRestored(restored);
        await this.bookForeignSellShortfall('breeze', { notifyStrategies: false, graceMs: 0, confirm: false }); // a manual sell that took the platform's lots: at its trade-book price, before the flat-position close below
        await this.syncExternalClosesSafe('breeze'); // a position the broker closed on its own is booked (the readers above only add)
        return true;
    }

    // Mirrors reconcileAntPositions: without it a restart leaves bookkeeping.trades empty for an open prism leg and the owning
    // strategy's own reconcile() concludes "no longer held by the broker" and closes the leg in its state. Prism position rows
    // (Shoonya position book): tsym, netqty, netavgprc, token, lp (ltp).
    async reconcilePrismPositions(): Promise<boolean> {
        const restored: Trade[] = [];
        try {
            // Lazy import: prism.ts imports this module, so a top-level import here would be a cycle.
            const Prism = (await import('../../prism')).default;
            // No valid session = positions can't be read, so this is NOT reconciled (log in to Shoonya first).
            if (!(await withTimeout(Prism.getInstance().hasValidSession(), 15000, 'Prism hasValidSession'))) return false;
            const list = await withTimeout(Prism.getInstance().getPositions({ strict: true }), 15000, 'Prism getPositions');
            const open = list.filter((p: any) => Number(p.netqty ?? 0) !== 0 && OrderBookkeeping.isOptionContract(p.tsym));
            for (const p of open) {
                restored.push(...(await this.restoreOpenTradesForTsym(p.tsym, Number(p.netqty), p.token != null ? String(p.token) : undefined, 'prism', { avg: p.netavgprc, ltp: p.lp })));
            }
        } catch (e: any) {
            Log.log('[order] reconcilePrismPositions: Prism getPositions failed (continuing without restore):', e?.message ?? e);
            return false;
        }
        this.mergeRestored(restored);
        await this.bookForeignSellShortfall('prism', { notifyStrategies: false, graceMs: 0, confirm: false }); // a manual sell that took the platform's lots: at its trade-book price, before the flat-position close below
        await this.syncExternalClosesSafe('prism'); // a position the broker closed on its own is booked (the readers above only add)
        return true;
    }

    // Rebuilds `trades` from Mongo ALONE - no broker read, no login (user's design, 2026-11-11: a restart restores from Mongo; the end-of-day
    // sync / `npm run sync` is what keeps Mongo equal to the brokers). Every (broker, token) with a Buy in the last `lookbackDays` goes through the
    // same per-user FIFO restore the broker-driven reconcile uses, with no broker quantity to cap against (restoreOpenTradesForTsym's `null` mode).
    // Contracts that expired before today are skipped (an expired contract still open per Mongo is a record that was never closed, not a position;
    // the end-of-day sync reports it), as are unknown contracts with nothing open, and docs without a token or open ones whose token the contract master
    // does not know (ALERT: not restored).
    // Idempotent: mergeRestored refuses a user+token+broker that is already tracked.
    // `incremental` (startup): read only the contracts of the stored open-contracts snapshot plus those bought since it was taken (openContracts.ts).
    // `snapshotOnly` (after a sync): the full pass, only to store the snapshot - nothing is added to the books.
    async restoreOpenTradesFromMongo(opts: { lookbackDays?: number; incremental?: boolean; snapshotOnly?: boolean } = {}): Promise<MongoRestoreResult> {
        const result: MongoRestoreResult = { ok: false, restored: 0, contracts: 0, skippedExpired: [], skippedUnknownToken: [], skippedNoToken: [] };
        const db = Mongo.getInstance()?.db;
        if (!db) { result.error = 'Mongo is not available'; return result; }
        try {
            const since = new Date(Date.now() - (opts.lookbackDays ?? 120) * 86400000);
            const asOf = new Date();
            const snapshot = opts.incremental ? await readOpenContracts(db) : null;
            // _id time = when the doc was written, so a fill booked late with an old entryTime is still seen.
            const filter = snapshot
                ? { action: 'Buy', _id: { $gte: ObjectId.createFromTime(Math.floor(snapshot.since.getTime() / 1000)) } }
                : { action: 'Buy', entryTime: { $gte: since } };
            const docs: any[] = await db.collection('Trade').find(filter).project({ tsym: 1, token: 1, broker: 1 }).sort({ entryTime: 1 }).toArray();
            const groups = new Map<string, { broker: BrokerKey; token?: string; newest: string; tsyms: Set<string> }>();
            for (const c of snapshot?.contracts ?? []) {
                groups.set(`${c.broker}|${c.token ?? 'tsym:' + c.newest}`, { broker: c.broker as BrokerKey, token: c.token, newest: c.newest, tsyms: new Set(c.tsyms) });
            }
            const stillOpen: OpenContract[] = []; // what the next restart must read again
            const keep = (g: { broker: BrokerKey; token?: string; newest: string; tsyms: Set<string> }) => stillOpen.push({ broker: g.broker, token: g.token, newest: g.newest, tsyms: Array.from(g.tsyms) });
            for (const d of docs) {
                if (!d.tsym) continue;
                const brokerName = d.broker == null || String(d.broker).trim() === '' ? 'kite' : normalizeBrokerName(d.broker);
                if (brokerName !== 'kite' && brokerName !== 'ant' && brokerName !== 'breeze' && brokerName !== 'prism') continue;
                const token = d.token != null && String(d.token) !== '' ? String(d.token) : undefined;
                const key = `${brokerName}|${token ?? 'tsym:' + d.tsym}`;
                const g = groups.get(key) ?? { broker: brokerName as BrokerKey, token, newest: String(d.tsym), tsyms: new Set<string>() };
                g.newest = String(d.tsym);
                g.tsyms.add(String(d.tsym));
                groups.set(key, g);
            }
            const todayStartUtc = Math.floor(Date.now() / 86400000) * 86400000;
            const restored: Trade[] = [];
            for (const g of groups.values()) {
                if (!OrderBookkeeping.isOptionContract(g.newest)) continue;
                if (!g.token) { result.skippedNoToken.push(`${g.broker}:${g.newest}`); keep(g); continue; }
                const contract = AntContractMaster.getInstance().findByToken(g.token);
                if (!contract) {
                    // An expired contract drops out of the masters, so "unknown" may just be "expired": read the expiry off the tsym (any broker's spelling).
                    // Only a tsym whose expiry cannot be read, or that is not yet past, is a live position that cannot be restored (ALERT).
                    const lastLive = lastLiveDayMs(g.newest);
                    if (lastLive !== undefined && lastLive < todayStartUtc) result.skippedExpired.push(`${g.broker}:${g.newest}`);
                    // A tsym with no expiry in it (a Breeze row from before 2026-11-09) cannot say it expired - but with every user's lots sold there is
                    // nothing to restore at all (live 2026-12-01: breeze NIFTY24950CE, expired 17 Nov and flat, ALERTed on every restart).
                    else if (await this.mongoContractIsFlat(db, g.broker, g.token, since)) result.skippedExpired.push(`${g.broker}:${g.newest}`);
                    else { result.skippedUnknownToken.push(`${g.broker}:${g.newest}(${g.token})`); keep(g); }
                    continue;
                }
                if (contract.expiryMs < todayStartUtc) { result.skippedExpired.push(`${g.broker}:${g.newest}`); continue; }
                result.contracts++;
                const others = Array.from(g.tsyms).filter((t) => t !== g.newest);
                const state = { ambiguous: false };
                const open = await this.restoreOpenTradesForTsym(g.newest, null, g.token, g.broker, undefined, [g.token], others.length > 0 ? others : undefined, state);
                if (open.length > 0 || state.ambiguous) keep(g); // ambiguous: kept so its ALERT repeats until it is reviewed
                restored.push(...open);
            }
            await saveOpenContracts(db, asOf, stillOpen);
            if (opts.snapshotOnly) { result.ok = true; return result; }
            this.mergeRestored(restored);
            await this.restoreShortTradesFromMongo(db);
            await this.restoreUnresolvedSells();
            result.restored = restored.length;
            result.ok = true;
            Log.log(`[order] Restored ${restored.length} open trade(s) from Mongo alone (${result.contracts} live contract(s) with a recent Buy; no broker was read)`);
            // A restore that silently drops a contract would leave a held position unmanaged: say so for every kind of skip that is not an expiry.
            if (result.skippedNoToken.length > 0) Log.log(`[order] ALERT: restore from Mongo: Buy docs without a token were NOT restored (${result.skippedNoToken.join(', ')}) - check them by hand`);
            if (result.skippedUnknownToken.length > 0) Log.log(`[order] ALERT: restore from Mongo: contracts unknown to the contract master were NOT restored (${result.skippedUnknownToken.join(', ')}) - refresh the contract master and restart`);
            if (result.skippedExpired.length > 0) Log.log(`[order] restore from Mongo: ${result.skippedExpired.length} expired contract(s) skipped (${result.skippedExpired.slice(0, 6).join(', ')}${result.skippedExpired.length > 6 ? ', ...' : ''})`);
        } catch (e: any) {
            result.error = e?.message ?? String(e);
            Log.log('[order] ALERT: restore from Mongo failed - no trade was restored:', e);
        }
        return result;
    }

    // True when, per user, the stored Buys of (broker, token) since `since` are all matched by stored Sells. False when anything is open or it cannot be read.
    private async mongoContractIsFlat(db: any, broker: BrokerKey, token: string, since: Date): Promise<boolean> {
        try {
            const fills: any[] = await db.collection('Trade').find({ token, broker: OrderBookkeeping.brokerFilter(broker), action: { $in: ['Buy', 'Sell'] }, entryTime: { $gte: since } }).project({ user: 1, action: 1, quantity: 1 }).toArray();
            const net = new Map<string, number>();
            for (const f of fills) net.set(String(f.user), (net.get(String(f.user)) ?? 0) + (f.action === 'Buy' ? 1 : -1) * (Number(f.quantity) || 0));
            return fills.length > 0 && Array.from(net.values()).every((q) => q <= 0);
        } catch (e: any) {
            Log.log('[order] restore from Mongo: fills of an unknown contract not readable:', e?.message ?? e);
            return false;
        }
    }

    // ButterflyStrategy's short legs are not in `trades` and used to be lost on a restart (the expiry sweep and the drawdown buy-to-close loops
    // iterate shortTrades, and a later BuyToClose found nothing to close and booked no P&L). Rebuilds today's open shorts from the raw
    // SellToOpen / BuyToClose docs (today's, plus carry-forward ANT ones from any day), netted per user + broker + contract. Never replaces a short already tracked.
    private async restoreShortTradesFromMongo(db: any): Promise<void> {
        try {
            const docs: any[] = await db.collection('Trade').find({ action: { $in: ['SellToOpen', 'BuyToClose'] }, $or: [{ entryTime: { $gte: OrderBookkeeping.startOfDay() } }, { product: 'LONGTERM' }] }).sort({ entryTime: 1 }).toArray();
            const nets = new Map<string, { doc: any; qty: number; value: number }>();
            for (const d of docs) {
                const broker = d.broker == null || String(d.broker).trim() === '' ? 'kite' : normalizeBrokerName(d.broker);
                const key = `${d.user}|${broker}|${d.tsym}`;
                const n = nets.get(key) ?? { doc: { ...d, broker }, qty: 0, value: 0 };
                const q = Number(d.quantity) || 0;
                if (d.action === 'SellToOpen') { n.qty += q; n.value += q * (Number(d.price) || 0); }
                else if (n.qty > 0) { const avg = n.value / n.qty; const c = Math.min(q, n.qty); n.qty -= c; n.value -= c * avg; }
                nets.set(key, n);
            }
            let restored = 0;
            for (const n of nets.values()) {
                if (!(n.qty > 0)) continue;
                const exists = this.shortTrades.some((t) => t.tsym === n.doc.tsym && t.user === n.doc.user && t.broker === n.doc.broker);
                if (exists) continue;
                const t = Object.assign(new Trade(), n.doc, { quantity: n.qty, price: n.value / n.qty, action: 'SellToOpen' });
                delete (t as any)._id;
                this.shortTrades.push(t);
                restored++;
                Log.log(`[order] restored short leg ${t.tsym} (${t.user}, ${t.broker}) qty=${t.quantity} @ ${t.price.toFixed(2)} from Mongo`);
            }
            if (restored > 0) this.notifyPositionsChanged();
        } catch (e: any) {
            Log.log('[order] ALERT: restoring short legs from Mongo failed - an open short would be unmanaged after this restart:', e?.message ?? e);
        }
    }

    // ---- Closes that happened outside the platform (2026-11-11) ----
    // The reconcile*Positions readers above only ADD what a broker still holds. A tracked trade whose broker position went flat on its own - AliceBlue's
    // intraday (MIS) square-off at ~15:16, a sell in the broker's own app, an expiry - therefore stayed "open" in `trades` for the life of the order
    // process: the status showed it open with a made-up unrealized P&L, strategies kept it as held, its realized P&L was never booked, and Mongo had a
    // Buy with no Sell (so a later restart's FIFO restore saw a "cost basis uncertain" contract). POST /reconcile did not repair it (live 2026-11-11,
    // ANT NIFTY17NOV26C25400 390 sold by the broker at 15:16, still open at 15:22).
    // syncExternalCloses books such a close as a normal Sell fill (raw Mongo doc, closedTrades row, realized P&L, exit-monitor unregister) WITHOUT
    // notifying the strategies' fill listeners: a reconcile must place nothing, and a strategy would answer a loss-close with a hedge buy. The strategies
    // learn of it from their own reconcile(), which reads the open trades afterwards. Only a contract that is FLAT at the broker is closed: a smaller
    // but non-zero broker quantity is alerted (see below), never guessed at.
    private flatSeen = new Map<string, number>(); // "<broker>|<user>|<tsym>" -> when the periodic sync first saw it flat
    private partialAlerted = new Map<string, string>(); // "<broker>|<tsym>" -> "<tracked>/<held>" last alerted

    private static num(v: unknown): number | undefined {
        const n = Number(v);
        return v != null && v !== '' && Number.isFinite(n) ? n : undefined;
    }

    // The broker's position list as BrokerRows, or null when it cannot be read or is not a list (a failed read must never look like "everything flat").
    private async readBrokerRows(broker: BrokerKey): Promise<BrokerRow[] | null> {
        const num = OrderBookkeeping.num;
        try {
            if (broker === 'kite') {
                const net = (await Kite.getInstance().getPositions())?.net;
                if (!Array.isArray(net)) return null;
                return net.map((p: any) => ({ tsyms: [String(p.tradingsymbol)], tokens: p.instrument_token != null ? [String(p.instrument_token)] : [], qty: Number(p.quantity ?? 0), soldQty: num(p.sell_quantity), soldValue: num(p.sell_value), ltp: num(p.last_price) }));
            }
            if (broker === 'ant') {
                const list = await ANT.getInstance().getPositions({ strict: true }); // a non-Ok envelope throws (-> null below), never reads as flat
                if (!Array.isArray(list)) return null;
                return list.map((p: any) => ({ tsyms: [String(p.tradingSymbol)], tokens: p.instrumentId != null ? [String(p.instrumentId)] : [], qty: Number(p.netQuantity ?? 0), soldQty: num(p.daySellQuantity), soldValue: num(p.daySellValue), ltp: num(p.ltp) }));
            }
            if (broker === 'breeze') {
                if (!(await withTimeout(Breeze.getInstance().hasValidSession(), 15000, 'Breeze hasValidSession'))) return null;
                const result = await withTimeout(Breeze.getInstance().getPortfolioPositions(), 15000, 'Breeze getPortfolioPositions');
                if (!Array.isArray(result?.Success)) return null;
                const rows: BrokerRow[] = [];
                for (const p of result.Success) {
                    const optionType = p.right === 'Call' ? 'CE' : p.right === 'Put' ? 'PE' : undefined;
                    if (!optionType) continue;
                    rows.push({
                        tsyms: [breezeTsym(String(p.stock_code), String(p.expiry_date), p.strike_price, optionType), breezeLegacyTsym(String(p.stock_code), p.strike_price, optionType), `${p.stock_code}${p.strike_price}${optionType}`],
                        tokens: await this.breezeContractTokens(p, optionType), qty: Number(p.quantity ?? 0), ltp: num(p.ltp),
                    });
                }
                return rows;
            }
            const Prism = (await import('../../prism')).default;
            if (!(await withTimeout(Prism.getInstance().hasValidSession(), 15000, 'Prism hasValidSession'))) return null;
            const list = await withTimeout(Prism.getInstance().getPositions({ strict: true }), 15000, 'Prism getPositions');
            if (!Array.isArray(list)) return null;
            return list.map((p: any) => ({ tsyms: [String(p.tsym)], tokens: p.token != null ? [String(p.token)] : [], qty: Number(p.netqty ?? 0), soldQty: num(p.daysellqty), soldValue: num(p.daysellamt), ltp: num(p.lp) }));
        } catch (e: any) {
            Log.log(`[order] readBrokerRows(${broker}): positions not readable (no close is booked from this read):`, e?.message ?? e);
            return null;
        }
    }

    private static rowsFor(rows: BrokerRow[], t: Trade): BrokerRow[] {
        return rows.filter((r) => r.tsyms.includes(t.tsym) || (t.token != null && r.tokens.includes(String(t.token))));
    }

    // `since` (YYYY-MM-DD) widens "today" to the start of that day: a strategy's day-rollover check of legs an earlier day's state left open (dayRollover.ts).
    // The sells of one contract that the PLATFORM itself placed for `user` today (a strategy asks for them in its reconcile to tell a leg its own order sold
    // - e.g. a lock-profits limit sell that filled while the strategy was disabled and so never saw the fill - from one closed outside the platform).
    // Evidence = a Sell fill in Mongo's `Trade` (user + broker + contract, in that period) whose order id the order-owner ledger names for the SAME user and does not
    // mark `foreign` (a broker-side sell booked against the user's lots: bookForeignSellShortfall, the BROKER-SYNC close). A fill with no order id, no
    // ledger row or another owner is not evidence. Fills of one order id are summed (qty, qty-weighted price). The paper broker has no Mongo rows and no
    // foreign sells: its own closed trades in memory are the record. Oldest first. null when the evidence cannot be read.
    async platformSells(user: string, broker: BrokerKey | 'paper', tsym: string, since?: string): Promise<{ orderId: string; quantity: number; price: number; at: number }[] | null> {
        if (broker === 'paper') {
            const rows = this.closedTrades.filter((c) => c.action === 'Sell' && c.broker === 'paper' && c.user === user && c.tsym === tsym && Number(c.quantity) > 0);
            return rows.map((c, i) => ({ orderId: `paper:${new Date(c.exitTime).getTime()}:${i}`, quantity: Number(c.quantity), price: Number(c.price) + (Number(c.realizedPnL) || 0) / Number(c.quantity), at: new Date(c.exitTime).getTime() }))
                .sort((a, b) => a.at - b.at);
        }
        const db = Mongo.getInstance()?.db;
        if (!db) return null;
        try {
            // A fill leaves the in-memory position before its raw doc insert lands, and a strategy asks right after that fill (live 2026-12-24
            // 13:46:15: the 325 part of a 2080 lock sell was not found and the leg was closed as an outside close): let the in-flight inserts settle (bounded).
            if (this.pendingFillInserts.size > 0) {
                let timer: NodeJS.Timeout | undefined;
                await Promise.race([Promise.all([...this.pendingFillInserts.values()]).catch(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, 5000); })]);
                clearTimeout(timer!);
            }
            const brokerMatch = { $or: [{ broker: broker === 'kite' ? { $in: ['kite', /^\s*zerodha\s*$/i] } : broker }, { broker: { $exists: false } }] };
            const docs: any[] = await db.collection('Trade').find({ user, tsym, action: 'Sell', brokerOrderId: { $exists: true, $nin: [null, ''] }, entryTime: { $gte: OrderBookkeeping.startOfDayKey(since) }, ...brokerMatch }).sort({ entryTime: 1 }).toArray();
            const ids = Array.from(new Set(docs.map((d) => String(d.brokerOrderId)).filter((id) => !id.startsWith('BROKER-SYNC-'))));
            if (ids.length === 0) return [];
            const ledger: any[] = await loadOrderOwnerRows(ids, broker);
            const own = new Set(ledger.filter((r) => String(r.user) === user && r.foreign !== true).map((r) => String(r.orderId)));
            const byOrder = new Map<string, { orderId: string; quantity: number; value: number; at: number }>();
            for (const d of docs) {
                const id = String(d.brokerOrderId);
                if (!own.has(id)) continue;
                const q = Number(d.quantity) || 0;
                if (!(q > 0)) continue;
                const cur = byOrder.get(id) ?? { orderId: id, quantity: 0, value: 0, at: new Date(d.entryTime).getTime() };
                cur.quantity += q; cur.value += q * (Number(d.price) || 0);
                byOrder.set(id, cur);
            }
            return Array.from(byOrder.values()).map((o) => ({ orderId: o.orderId, quantity: o.quantity, price: o.value / o.quantity, at: o.at }));
        } catch (e: any) {
            Log.log('[order] platformSells: Mongo read failed:', e?.message ?? e);
            return null;
        }
    }

    // Today's sells already in Mongo for the contract (every user), so the broker's sell totals minus these are the sells nobody booked.
    private async bookedSellsToday(broker: BrokerKey, tsyms: string[]): Promise<{ qty: number; value: number } | null> {
        const db = Mongo.getInstance()?.db;
        if (!db) return null;
        try {
            const brokerMatch = { $or: [{ broker: broker === 'kite' ? { $in: ['kite', /^\s*zerodha\s*$/i] } : broker }, { broker: { $exists: false } }] };
            const docs: any[] = await db.collection('Trade').find({ tsym: { $in: tsyms }, action: 'Sell', entryTime: { $gte: OrderBookkeeping.startOfDay() }, ...brokerMatch }).toArray();
            let qty = 0, value = 0;
            for (const d of docs) { const q = Number(d.quantity) || 0; qty += q; value += q * (Number(d.price) || 0); }
            return { qty, value };
        } catch (e: any) {
            Log.log('[order] bookedSellsToday: Mongo read failed:', e?.message ?? e);
            return null;
        }
    }

    // The price an unbooked broker-side sell of `qty` was done at: the broker's sell totals for today minus what is booked, when that leaves exactly
    // `qty`; otherwise the broker's last price (flagged ESTIMATED - the realized P&L of that close is approximate), else the entry price (zero P&L).
    private async impliedExternalSell(broker: BrokerKey, rows: BrokerRow[], qty: number, t: Trade): Promise<{ price: number; how: string }> {
        const withTotals = rows.filter((r) => r.soldQty != null && r.soldValue != null);
        if (rows.length > 0 && withTotals.length === rows.length) {
            const booked = await this.bookedSellsToday(broker, Array.from(new Set(rows.flatMap((r) => r.tsyms))));
            if (booked) {
                const sold = withTotals.reduce((s, r) => s + (r.soldQty as number), 0) - booked.qty;
                const value = withTotals.reduce((s, r) => s + (r.soldValue as number), 0) - booked.value;
                if (Math.abs(sold - qty) <= 0.5 && value > 0) return { price: value / sold, how: "from the broker's sell totals" };
            }
        }
        const ltp = rows.map((r) => r.ltp).find((v) => v != null && v > 0);
        return ltp != null ? { price: ltp, how: "ESTIMATED at the broker's last price" } : { price: t.price, how: 'ESTIMATED at the entry price (no P&L)' };
    }

    // Lots bought TODAY (per Mongo, netted the same way the restore does) on contracts the broker no longer holds and that `trades` does not track: the
    // close happened while no process was tracking them (before a restart, or while `order` was down), so nothing in memory can be matched against it.
    // Today only: an older open lot with no matching close is an expiry or a lost record, not "a close that happened today". Built as open Trades so the
    // normal Sell path can close them; the caller pushes them into `trades` right before booking.
    private async mongoOpenLotsFlatAtBroker(broker: BrokerKey, rows: BrokerRow[]): Promise<Trade[]> {
        const db = Mongo.getInstance()?.db;
        if (!db) return [];
        try {
            const brokerMatch = { $or: [{ broker: broker === 'kite' ? { $in: ['kite', /^\s*zerodha\s*$/i] } : broker }, { broker: { $exists: false } }] };
            const docs: any[] = await db.collection('Trade').find({ action: { $in: ['Buy', 'Sell'] }, entryTime: { $gte: OrderBookkeeping.startOfDay() }, ...brokerMatch }).sort({ entryTime: 1 }).toArray();
            const byTsym = new Map<string, any[]>();
            for (const d of docs) byTsym.set(String(d.tsym), [...(byTsym.get(String(d.tsym)) ?? []), d]);
            const out: Trade[] = [];
            for (const [tsym, fills] of byTsym) {
                if (!OrderBookkeeping.isOptionContract(tsym)) continue;
                const probe = Object.assign(new Trade(), { tsym, token: fills.find((f) => f.token != null)?.token });
                if (OrderBookkeeping.rowsFor(rows, probe).reduce((sum, r) => sum + r.qty, 0) !== 0) continue; // still held: the restore owns it
                const owners = await loadOrderOwners(Array.from(new Set(fills.map((f) => f.brokerOrderId).filter(Boolean).map(String))), broker);
                const { fills: owned, ambiguousOrderIds } = collapseFillsByOrderId(fills, (id) => owners.get(id));
                if (ambiguousOrderIds.length > 0) continue; // an order booked under several users: not guessed at (the restore holds it for review too)
                for (const user of Array.from(new Set(owned.map((f: any) => String(f.user))))) {
                    if (this.trades.some((t) => t.broker === broker && t.user === user && t.tsym === tsym)) continue; // tracked: the in-memory pass handles it
                    const open = netFifoLots<any>(owned.filter((f: any) => String(f.user) === user)).filter((l) => l.remaining > 0);
                    if (open.length === 0) continue;
                    const qty = open.reduce((sum, l) => sum + l.remaining, 0);
                    const first = open[0].doc;
                    const t = new Trade();
                    t.tsym = tsym; t.token = first.token ?? probe.token ?? ''; t.right = first.right; t.quantity = qty;
                    t.price = averageCost<any>(owned.filter((f: any) => String(f.user) === user)).price; // average cost, as the live books
                    t.action = 'Buy'; t.status = 'COMPLETE'; t.user = user; t.broker = broker; t.open = true;
                    t.strategy = first.strategy; t.entryTime = first.entryTime; t.originalEntryPrice = Number(first.price); t.originalEntryQuantity = Number(first.quantity);
                    out.push(t);
                }
            }
            return out;
        } catch (e: any) {
            Log.log('[order] mongoOpenLotsFlatAtBroker failed (no backfill):', e?.message ?? e);
            return [];
        }
    }

    // What Mongo's fills (Buys netted FIFO against Sells, this user, this contract) still show open for a tracked trade. 'unknown' = Mongo holds no Buy
    // doc of this user for it (nothing to net against: the caller keeps its old behaviour); 'unreadable' = Mongo/ownership could not be read.
    private async mongoOpenQuantity(t: Trade): Promise<number | 'unknown' | 'unreadable'> {
        try {
            if (!Mongo.getInstance()?.db) return 'unreadable';
            const broker = (t.broker ?? 'kite') as BrokerKey;
            const loaded = await this.loadContractFills(t.tsym, broker, t.token ? [String(t.token)] : undefined);
            if (loaded.ambiguous) return 'unreadable';
            const mine = loaded.ownedFills.filter((f: any) => f.user === t.user);
            if (!mine.some((f: any) => f.action === 'Buy')) return 'unknown';
            return netFifoLots<any>(mine).reduce((sum, l) => sum + l.remaining, 0);
        } catch (e: any) {
            Log.log('[order] mongoOpenQuantity: Mongo read failed:', e?.message ?? e);
            return 'unreadable';
        }
    }

    // Books one tracked trade as sold at `price` through the normal Sell path (no strategy notification, see above).
    private async bookExternalSell(t: Trade, price: number, how: string): Promise<void> {
        const ev = new Trade();
        ev.tsym = t.tsym; ev.token = t.token; ev.right = t.right; ev.quantity = t.quantity; ev.price = price;
        ev.action = 'Sell'; ev.status = 'COMPLETE'; ev.user = t.user; ev.broker = t.broker; ev.strategy = t.strategy;
        ev.brokerOrderId = `BROKER-SYNC-${t.broker}-${t.tsym}-${Date.now()}`;
        recordOrderOwner(ev.brokerOrderId, ev.user, ev.broker ?? 'kite', { foreign: true });
        Log.log(`[order] ALERT: ${t.user} ${t.tsym} (${t.broker}) qty=${t.quantity} was closed outside the platform (the broker position is flat) - booked as a sell @ ${price.toFixed(2)} ${how}; entry ${Number(t.price).toFixed(2)}`);
        const broker = (t.broker ?? 'kite') as BrokerKey;
        await this.outsideClose?.mark(broker, ev.user, ev.tsym);
        await this._processTradeEvent(ev);
        void this.outsideClose?.run(broker, ev.user, ev.tsym);
    }

    // Closes every tracked trade of `broker` whose contract is flat at the broker. `minFlatMs` > 0 (the periodic run) also requires the contract to have
    // been seen flat for that long, so an own sell whose fill notification is still on its way is booked by that fill, not by this. Returns how many
    // trades were booked. Never throws (see syncExternalClosesSafe).
    async syncExternalCloses(broker: BrokerKey, minFlatMs = 0): Promise<number> {
        const tracked = () => this.trades.filter((t) => t.broker === broker && Number(t.quantity) > 0);
        const prefix = `${broker}|`;
        const explicit = minFlatMs === 0; // a reconcile (startup / POST /reconcile), not the periodic run: also backfills closes from Mongo
        if (tracked().length === 0 && !explicit) {
            for (const k of Array.from(this.flatSeen.keys())) if (k.startsWith(prefix)) this.flatSeen.delete(k);
            return 0;
        }
        const heldOf = (rows: BrokerRow[], t: Trade) => OrderBookkeeping.rowsFor(rows, t).reduce((s, r) => s + r.qty, 0);
        const rows1 = await this.readBrokerRows(broker);
        if (!rows1) return 0; // unreadable: nothing is concluded from it
        const ghosts = new Set<Trade>(explicit ? await this.mongoOpenLotsFlatAtBroker(broker, rows1) : []);
        let candidates = [...tracked().filter((t) => heldOf(rows1, t) === 0), ...ghosts];
        // A broker quantity smaller than (but not zero against) what is tracked: part of it left outside the platform. Which user's share it was cannot be
        // told, so it is alerted (once per change), not booked.
        const byTsym = new Map<string, Trade[]>();
        for (const t of tracked()) byTsym.set(t.tsym, [...(byTsym.get(t.tsym) ?? []), t]);
        for (const [tsym, ts] of byTsym) {
            const held = heldOf(rows1, ts[0]);
            const total = ts.reduce((s, t) => s + Number(t.quantity), 0);
            const key = `${broker}|${tsym}`;
            if (held > 0 && held < total) {
                const state = `${total}/${held}`;
                if (this.partialAlerted.get(key) !== state) {
                    this.partialAlerted.set(key, state);
                    Log.log(`[order] ALERT: ${tsym} (${broker}) is tracked at ${total} but the broker holds only ${held} - part of it was closed outside the platform; not adjusted (which user's share is unknown), POST /reconcile after fixing by hand`);
                }
            } else this.partialAlerted.delete(key);
        }
        const flatKey = (t: Trade) => `${broker}|${t.user}|${t.tsym}`;
        for (const k of Array.from(this.flatSeen.keys())) if (k.startsWith(prefix) && !candidates.some((t) => flatKey(t) === k)) this.flatSeen.delete(k);
        if (candidates.length === 0) return 0;
        // Confirmation read: a lagging or glitchy list must not close a position the broker still holds.
        await new Promise((r) => setTimeout(r, 3000));
        const rows2 = await this.readBrokerRows(broker);
        if (!rows2) return 0;
        const now = Date.now();
        candidates = candidates.filter((t) => (ghosts.has(t) || this.trades.includes(t)) && Number(t.quantity) > 0 && heldOf(rows2, t) === 0);
        for (const t of candidates) if (!this.flatSeen.has(flatKey(t))) this.flatSeen.set(flatKey(t), now);
        candidates = candidates.filter((t) => now - (this.flatSeen.get(flatKey(t)) ?? now) >= minFlatMs);
        if (candidates.length === 0) return 0;
        const groups = new Map<string, Trade[]>();
        for (const t of candidates) groups.set(t.tsym, [...(groups.get(t.tsym) ?? []), t]);
        let booked = 0;
        for (const [, ts] of groups) {
            // A sell the PLATFORM placed itself (owner ledger / tracked order) that filled but is not booked yet (live 2026-12-02 SimpleContinuousStrategy-Breeze:
            // 130 of a 455 square-off filled @ 160.10 before its cancel and was booked here as 'closed outside the platform' @ the entry price) is booked from
            // that order's real fill, never as an estimate: those lots left by our own order. When its fill cannot be read yet, nothing is booked this run.
            let ownSellPending = false;
            if (!ghosts.has(ts[0])) {
                try {
                    const fills = await this.readBrokerFills(broker);
                    const have = fills ? await this.mongoFillKeys(broker) : null;
                    if (fills && have) {
                        const sample = ts[0];
                        const cand = fills.filter((f) => f.action === 'Sell' && (f.tsym === sample.tsym || (f.token != null && sample.token != null && String(f.token) === String(sample.token)))
                            && !have.keys.has(`Sell|${this.fk(broker, f.orderId)}`) && !this.processedFillIds.has(this.fk(broker, f.orderId)));
                        const owners = await loadOrderOwners(cand.map((f) => f.orderId), broker);
                        const mine = cand.filter((f) => { const o = owners.get(f.orderId); return o !== undefined && ts.some((t) => t.user === o); });
                        if (mine.length > 0) {
                            const n = await this.bookMissingSellFills(broker, mine, rows2, []);
                            booked += n;
                            ownSellPending = n === 0;
                        }
                    }
                } catch (e: any) {
                    Log.log(`[order] syncExternalCloses ${broker} ${ts[0].tsym}: own-sell check failed (nothing booked as external this run):`, e?.message ?? e);
                    ownSellPending = true;
                }
            }
            if (ownSellPending) continue;
            const live = ts.filter((t) => (ghosts.has(t) || this.trades.includes(t)) && Number(t.quantity) > 0); // a fill may have closed one while the price was looked up
            if (live.length === 0) continue;
            const qty = live.reduce((s, t) => s + Number(t.quantity), 0);
            const { price, how } = await this.impliedExternalSell(broker, OrderBookkeeping.rowsFor(rows2, live[0]), qty, live[0]);
            for (const t of live) {
                if (!(Number(t.quantity) > 0)) continue;
                if (ghosts.has(t)) {
                    // Re-check at the last moment: a restore or a live buy may have tracked this user+contract since the Mongo read.
                    if (this.trades.some((x) => x.broker === broker && x.user === t.user && x.tsym === t.tsym)) continue;
                    this.trades.push(t);
                    Log.log(`[order] ALERT: ${t.user} ${t.tsym} (${broker}) qty=${t.quantity} was bought today, is flat at the broker and was never booked as closed - backfilling the close`);
                } else if (!this.trades.includes(t)) continue;
                // Idempotency: never book a second close for a lot Mongo already shows closed (live 2026-11-13: a position the platform had closed
                // by a manual square-off was restored as open after a restart and then booked again at an estimated price, -12967 on top of the real
                // loss). The fills in Mongo are the record: what they still show open is all that may be closed here.
                const mongoOpen = await this.mongoOpenQuantity(t);
                if (mongoOpen === 'unreadable') {
                    Log.log(`[order] ALERT: ${t.user} ${t.tsym} (${broker}) is flat at the broker but Mongo's fills could not be read to confirm it is still open - NOT booked a close; run the sync again`);
                    continue;
                }
                if (mongoOpen !== 'unknown' && mongoOpen <= 0) {
                    const idx = this.trades.indexOf(t);
                    if (idx !== -1) {
                        this.trades.splice(idx, 1);
                        if (t.token) exitMonitor.unregisterTrade(t.user, t.token, t.broker === 'ant' || t.broker === 'prism' || t.broker === 'kite' ? t.broker : undefined);
                    }
                    this.releaseTradeGtts(t);
                    Log.log(`[order] ALERT: ${t.user} ${t.tsym} (${broker}) qty=${t.quantity} was tracked as open but Mongo's fills show it already closed (a Sell is booked) - dropped from memory, NO second close booked`);
                    this.flatSeen.delete(flatKey(t));
                    this.notifyPositionsChanged();
                    continue;
                }
                if (mongoOpen !== 'unknown' && mongoOpen < Number(t.quantity)) {
                    Log.log(`[order] ALERT: ${t.user} ${t.tsym} (${broker}) tracked qty ${t.quantity} but Mongo's fills show only ${mongoOpen} still open - closing ${mongoOpen}`);
                    t.quantity = mongoOpen;
                }
                await this.bookExternalSell(t, price, how);
                this.flatSeen.delete(flatKey(t));
                booked++;
            }
        }
        return booked;
    }

    // ---- Non-platform sells that took the platform's lots (2026-11-20, user decision; all brokers) ----
    // A sale made outside the platform (the broker's own app) is the user's own business and is never booked - EXCEPT the part that came out of lots the
    // platform's book holds: when the broker's net quantity of a contract is below what the platform's open trades hold, and non-platform SELL fills in the
    // broker's trade book exceed the user's own manual buys of that contract (see foreignSells.ts), that shortfall IS a sale of the platform's lots. It is
    // booked as a Sell of the platform's open trade at the ACTUAL trade-book price (P&L = (fill - entry) x qty), under the fill's broker order id (so it is
    // booked once: recordFill / Mongo already know the id after the first time, across polls, restarts and `npm run sync`), and - when `notifyStrategies` -
    // through the normal fill path so the strategy's leg closes like any sale. Quantity booked = min(platform open - broker net, the unexplained manual
    // sells), newest sells first, never more than the platform holds. Several users holding the contract cannot be told apart: ALERT only.
    // Per broker (timedFills.ts): kite trade book; ant trade book and breeze trade list (fill time auto-detected, ALERT only while no time field is found);
    // prism ORDER book (it has no trade book wired). Live poll: kite only (kiteExecutor.reconcileManualSells); ant/prism/breeze run it from the sync
    // (`eodRepairBroker`, `npm run sync`) and from the broker reconcile, none of them has a manual-sell poll.
    private foreignShortfallAlerted = new Map<string, string>();
    // Order ids (`<broker>|<id>`) of non-platform rows whose trade book gave no time: bookMissingSellFills may use its logged single-holder fallback for them.
    private untimedForeignOrders = new Set<string>();

    // Platform-placed (this process) order ids of a broker: the broker client's placed-order set. The owner ledger / Mongo / processedFillIds cover the rest.
    private async clientOwnOrderTest(broker: BrokerKey): Promise<(id: string) => boolean> {
        if (broker === 'kite') return (id) => Kite.getInstance().isOwnOrder(id);
        if (broker === 'ant') return (id) => ANT.getInstance().isOwnOrder(id);
        if (broker === 'breeze') return (id) => Breeze.getInstance().isOwnOrder(id);
        const Prism = (await import('../../prism')).default;
        return (id) => Prism.getInstance().isOwnOrder(id);
    }

    // The broker's executed rows with fill times. null = unreadable. Never throws.
    private async readTimedFills(broker: BrokerKey): Promise<TimedBook | null> {
        const book = await this.readTimedFillsRaw(broker);
        return book ? this.applyEventFillTimes(broker, book) : book;
    }

    // A row the trade book gave no time for (ant/breeze until their time field is confirmed, item 126) takes the fill time the order-update stream
    // delivered for that order (ant `fltm`, a real fill time seen in the 2026-11-20 rows; breeze push messageDate+messageTime, the push's own time, so
    // an approximation of the fill time). No stream time seen for the order (e.g. the stream was down) = the row stays untimed and nothing is booked.
    private applyEventFillTimes(broker: BrokerKey, book: TimedBook): TimedBook {
        if (book.untimed.length === 0) return book;
        const fills = [...book.fills]; const untimed: TimedBook['untimed'] = [];
        for (const u of book.untimed) {
            const at = this.eventFillTimes.get(this.fk(broker, u.orderId));
            if (at != null && u.action && (u.qty ?? 0) > 0) fills.push({ orderId: u.orderId, tradeId: u.tradeId ?? u.orderId, action: u.action, tsym: u.tsym, qty: u.qty!, price: u.price ?? 0, at, token: u.token, aliases: u.aliases });
            else untimed.push(u);
        }
        return { fills, untimed };
    }

    private async readTimedFillsRaw(broker: BrokerKey): Promise<TimedBook | null> {
        try {
            let rows: any[];
            if (broker === 'kite') {
                const r = await Kite.getInstance().getTrades();
                if (!Array.isArray(r)) return null;
                return timedFillsFromKite(r);
            }
            if (broker === 'ant') {
                const r = await ANT.getInstance().getTrades({ strict: true });
                if (!Array.isArray(r)) return null;
                rows = r;
                const keys = describeRowKeys('ant', rows); if (keys) Log.log(`[order] ${keys}`);
                return timedFillsFromAnt(rows);
            }
            if (broker === 'breeze') {
                if (!(await withTimeout(Breeze.getInstance().hasValidSession(), 15000, 'Breeze hasValidSession'))) return null;
                const from = new Date(); from.setHours(0, 0, 0, 0);
                let result: any;
                try {
                    result = await withTimeout(Breeze.getInstance().getTradeListAllExchanges({ fromDate: from.toISOString(), toDate: new Date().toISOString() }), 20000, 'Breeze getTradeList');
                } catch (e: any) {
                    if (/No Data Found/i.test(String(e?.message ?? e))) return { fills: [], untimed: [] };
                    throw e;
                }
                if (!Array.isArray(result?.Success)) return null;
                const keys = describeRowKeys('breeze', result.Success); if (keys) Log.log(`[order] ${keys}`);
                return timedFillsFromBreeze(result.Success);
            }
            const Prism = (await import('../../prism')).default;
            if (!(await withTimeout(Prism.getInstance().hasValidSession(), 15000, 'Prism hasValidSession'))) return null;
            const book = await withTimeout(Prism.getInstance().getOrderBook(), 20000, 'Prism getOrderBook');
            if (!Array.isArray(book)) return null;
            return timedFillsFromPrism(book);
        } catch (e: any) {
            Log.log(`[order] readTimedFills(${broker}): trade book not readable:`, e?.message ?? e);
            return null;
        }
    }

    // Contracts where the platform's open quantity exceeds the broker's net, with the non-platform sells that explain it. Reads only.
    private async foreignShortfalls(broker: BrokerKey, opts: { isOwnOrder?: (orderId: string) => boolean; graceMs?: number; onlyTsym?: string }, rows: BrokerRow[]): Promise<ForeignShortfall[] | null> {
        const byTsym = new Map<string, Trade[]>();
        for (const t of this.trades) if (t.broker === broker && Number(t.quantity) > 0 && (!opts.onlyTsym || opts.onlyTsym === '*' || t.tsym === opts.onlyTsym)) byTsym.set(t.tsym, [...(byTsym.get(t.tsym) ?? []), t]);
        const short: { tsym: string; platformQty: number; brokerQty: number; shortfall: number; ts: Trade[]; since: number; mixed: boolean }[] = [];
        for (const [tsym, ts] of byTsym) {
            const platformQty = ts.reduce((s, t) => s + Number(t.quantity), 0);
            const matched = OrderBookkeeping.rowsFor(rows, ts[0]);
            const brokerQty = Math.max(0, matched.reduce((s, r) => s + r.qty, 0));
            // A short row next to a long row (the same contract held in two products, one of them sold by hand: ant INTRADAY/LONGTERM, prism MIS/NRML) nets
            // to a smaller number without any of the platform's lots leaving: the aggregate cannot tell, so it is never booked.
            const mixed = matched.some((r) => r.qty < 0) && matched.some((r) => r.qty > 0);
            // The platform's lots exist from its earliest open buy on: a sell before that cannot have taken them (the booking time is a little after the
            // fill, so a few seconds of slack). No entry time known = no lower bound.
            const times = ts.map((t) => (t.entryTime ? new Date(t.entryTime).getTime() : NaN)).filter((n) => Number.isFinite(n));
            const since = times.length === ts.length ? Math.min(...times) - 5000 : -Infinity;
            if (platformQty > brokerQty) short.push({ tsym, platformQty, brokerQty, shortfall: platformQty - brokerQty, ts, since, mixed });
        }
        if (short.length === 0) return [];
        // The platform's tracked resting sells as of NOW: one of them may be booked (and untracked) while the trade book is read.
        const restingSellIds = () => { try { return (this.pendingSource?.(broker) ?? []).filter((o) => o.action === 'Sell').map((o) => String(o.orderId)); } catch { return []; } };
        const restingBefore = restingSellIds();
        const book = await this.readTimedFills(broker);
        if (!book) return null;
        const have = await this.mongoFillKeys(broker);
        if (!have) return null;
        // A book row belongs to a platform contract by tsym, by the broker's token, or (breeze) by an old expiry-less spelling. An alias-only match is
        // ambiguous when the book holds two expiries behind that spelling.
        const belongs = (x: { tsym: string; ts: Trade[] }, f: { tsym: string; aliases?: string[]; token?: string }) =>
            f.tsym === x.tsym || (f.token != null && x.ts.some((t) => t.token != null && String(t.token) === f.token)) || (f.aliases?.includes(x.tsym) ?? false);
        const wanted = book.fills.filter((f) => short.some((x) => belongs(x, f)));
        const owners = await loadOrderOwners(Array.from(new Set([...wanted, ...book.untimed.filter((u) => short.some((x) => belongs(x, u)))].map((f) => f.orderId))), broker);
        const own = opts.isOwnOrder ?? await this.clientOwnOrderTest(broker);
        const extraOwn = this.extraOwnOrderTests.get(broker);
        // A sell that a triggered Kite GTT of one of the platform's own rows placed is the platform's (cause class: gtt-fired). Until the GTT poll books
        // it the platform does not know the order id, so it is learnt from the GTT book here and the poll is asked to book it - it must never become
        // 'a sell made outside the platform' (live 2026-11-25 12:30: the second lot's GTT of a merged row).
        let gttOwn = new Set<string>();
        if (broker === 'kite' && this.gttSupport) {
            try { gttOwn = await this.gttSupport.exitOrderIds(); } catch { /* unreadable: the other tests decide */ }
            const unbooked = Array.from(gttOwn).filter((id) => !this.processedFillIds.has(this.fk(broker, id)));
            if (unbooked.length > 0) { void this.gttSupport.poll().catch(() => undefined); }
        }
        const isPlatform = (id: string) => have.keys.has(`Buy|${this.fk(broker, id)}`) || have.keys.has(`Sell|${this.fk(broker, id)}`) || owners.has(id) || this.processedFillIds.has(this.fk(broker, id)) || own(id) || (extraOwn?.(id) ?? false) || gttOwn.has(id);
        const graceFor = (x: { ts: Trade[] }) => x.ts.some((t) => t.gttTriggerId != null) ? Math.max(opts.graceMs ?? 0, GTT_EXIT_GRACE_MS) : (opts.graceMs ?? 0); // a GTT-triggered exit is booked by the GTT poll: its sell order id is unknown to the platform until then
        // The platform's OWN sell that filled and is not booked yet (live 2026-12-01 11:41:24: a resting 1495 sell, booked 10 s later) leaves the broker
        // short of the books for a moment: those lots are explained, whatever non-platform sells (or rows without a fill time) the book also holds.
        const resting = new Set([...restingBefore, ...restingSellIds()]);
        const unbookedOwn = (id: string) => resting.has(id) || ((own(id) || (extraOwn?.(id) ?? false)) && !this.processedFillIds.has(this.fk(broker, id)) && !have.keys.has(`Sell|${this.fk(broker, id)}`));
        for (const x of short) {
            const filled = [...book.fills, ...book.untimed].filter((f) => f.action === 'Sell' && belongs(x, f) && unbookedOwn(f.orderId)).reduce((sum, f) => sum + (Number(f.qty) || 0), 0);
            x.shortfall -= filled;
            if (filled > 0) Log.log(`[order] ${x.tsym} (${broker}): the broker is short of the books while ${filled} sold by the platform's own order(s) is not booked yet - those lots are explained`);
        }
        return short.filter((x) => x.shortfall > 0).map((x) => {
            const maxSellAt = Date.now() - graceFor(x);
            const mine = wanted.filter((f) => belongs(x, f));
            const canon = new Set(mine.filter((f) => f.tsym !== x.tsym && f.aliases?.includes(x.tsym)).map((f) => f.tsym));
            const ambiguous = !mine.some((f) => f.tsym === x.tsym) && canon.size > 1;
            const untimed = book.untimed.filter((u) => !isPlatform(u.orderId) && belongs(x, u)).map((u) => u.orderId);
            for (const id of untimed) this.untimedForeignOrders.add(this.fk(broker, id));
            // Rows without a fill time block the time-ordered attribution, except where quantities alone settle it (soleSellWhenFlat). A sell time that IS
            // known must still lie after the platform's buy and outside the settle window.
            const sole = untimed.length > 0 && !x.mixed && !ambiguous
                ? soleSellWhenFlat([...mine, ...book.untimed.filter((u) => belongs(x, u))].filter((f) => !isPlatform(f.orderId)), x.platformQty, x.brokerQty, x.shortfall)
                : null;
            const settled = sole && (sole.sellAt == null || (sole.sellAt >= x.since && sole.sellAt <= maxSellAt)) ? sole : null;
            if (settled) untimed.length = 0;
            const e = settled ?? foreignSellExcess(mine, isPlatform, maxSellAt, x.since);
            const blocked = untimed.length > 0 || x.mixed || ambiguous;
            return { tsym: x.tsym, platformQty: x.platformQty, brokerQty: x.brokerQty, shortfall: x.shortfall, excessQty: blocked ? 0 : e.excessQty, foreignBuyQty: e.foreignBuyQty, foreignSellQty: e.foreignSellQty, pieces: blocked ? [] : e.pieces, untimedOrders: untimed, mixedProducts: x.mixed, ambiguousTsym: ambiguous };
        });
    }

    // One concise line for the NEVER-SHORT refusal: does a non-platform sell explain the mismatch between the platform's book and the broker? Never throws.
    async explainNeverShort(broker: BrokerKey, tsym: string, isOwnOrder?: (orderId: string) => boolean): Promise<string> {
        this.requestNeverShortRepair(broker, tsym); // every broker's guard calls this on a refusal: the refusal is also the trigger to repair the data
        try {
            const rows = await this.readBrokerRows(broker);
            if (!rows) return 'cause unknown (broker positions not readable)';
            const r = (await this.foreignShortfalls(broker, { isOwnOrder }, rows))?.find((x) => x.tsym === tsym);
            if (r === undefined) {
                const held = this.trades.filter((t) => t.broker === broker && t.tsym === tsym && Number(t.quantity) > 0).reduce((s, t) => s + Number(t.quantity), 0);
                return held > 0 ? `platform holds ${held} and the broker holds at least that - the sell is covered by resting sells or another cause, not a non-platform sell` : 'the platform holds nothing on this contract (position tracking of the caller is stale)';
            }
            if (r.untimedOrders.length > 0) return `platform holds ${r.platformQty}, broker net ${r.brokerQty} (short ${r.shortfall}); the ${broker} trade book gave no fill time for non-platform order(s) ${r.untimedOrders.join(', ')}, so whether a non-platform sell explains it cannot be told`;
            if (r.mixedProducts) return `platform holds ${r.platformQty}, broker net ${r.brokerQty} (short ${r.shortfall}); the contract is held long in one product and short in another at the broker, so the net cannot be attributed`;
            if (r.ambiguousTsym) return `platform holds ${r.platformQty}, broker net ${r.brokerQty}; the platform trade carries an expiry-less contract name and the trade book holds several expiries behind it - cannot be attributed`;
            if (r.excessQty <= 0) return `platform holds ${r.platformQty}, broker net ${r.brokerQty}, no non-platform sell beyond the user's own buys (manual buys ${r.foreignBuyQty}, manual sells ${r.foreignSellQty}) - not explained by a non-platform sell`;
            return `YES, a non-platform sell explains it: platform holds ${r.platformQty}, broker net ${r.brokerQty} (short ${r.shortfall}); manual buys ${r.foreignBuyQty}, manual sells ${r.foreignSellQty}, ${r.excessQty} sold beyond the manual buys in order(s) ${r.pieces.map((p) => `${p.orderId} (${p.qty} @ ${p.price.toFixed(2)})`).join(', ')}`;
        } catch (e: any) {
            return `cause check failed: ${e?.message ?? e}`;
        }
    }

    // ---- Event-driven trigger (2026-11-20 user decision) -------------------------------------------------------------------------------------------
    // WHEN the booking above runs. Triggers (all feed `foreignWatch`, which debounces per (broker, contract), serialises per broker and allows one run per
    // contract per FOREIGN_WATCH_MIN_GAP_MS):
    //   1. a fill event of a NON-platform SELL on the broker's order-update stream (ant order-notify WS, prism WS, breeze order-notification WS):
    //      `noteBrokerOrderEvent`;
    //   2. the platform booking ANY trade of that broker and contract (`recordFill`, the 'whenever another trade happens' rule);
    //   3. a NEVER-SHORT 'nothing sellable' refusal for the contract (`explainNeverShort` is called by every broker's guard on a refusal: it requests the
    //      repair) -> `repairAfterRefusal` says in one line what the repair did;
    //   4. a safety poll (`pollForeignSells`, orderProcess.ts) while the platform holds open lots of the broker (no poll when flat).
    // Every run is bookForeignSellShortfall with confirm=true (two broker reads 3 s apart must agree) and notifyStrategies=true (recordFill, so the
    // strategy's leg closes and the retrying caller stops), idempotent by broker order id (processedFillIds / Mongo / owner ledger).
    private foreignWatch = new ForeignSellWatch(
        (broker, tsym, reasons) => this.runForeignCheck(broker as BrokerKey, tsym, reasons),
        { settleMs: FOREIGN_WATCH_SETTLE_MS, maxWaitMs: FOREIGN_WATCH_MAX_WAIT_MS, minGapMs: FOREIGN_WATCH_MIN_GAP_MS, onError: (b, t, e: any) => Log.log(`[order] foreign-sell check ${b} ${t} failed:`, e?.message ?? e) },
    );
    // Extra own-order tests per broker (tracked pending orders), registered by the executors: the owner ledger covers them after a restart.
    private extraOwnOrderTests = new Map<BrokerKey, (orderId: string) => boolean>();
    // The platform's pending (resting) orders of a broker, injected by the order process (the trackers live in modules that import this one).
    private pendingSource?: (broker: BrokerKey) => { orderId: string; userId: string; tradingSymbol: string; action: 'Buy' | 'Sell'; quantity: number }[];
    setPendingOrderSource(fn: (broker: BrokerKey) => { orderId: string; userId: string; tradingSymbol: string; action: 'Buy' | 'Sell'; quantity: number }[]): void {
        this.pendingSource = fn;
        for (const b of ['kite', 'ant', 'breeze', 'prism'] as BrokerKey[]) {
            const prev = this.extraOwnOrderTests.get(b);
            this.extraOwnOrderTests.set(b, (id) => (prev?.(id) ?? false) || (this.pendingSource?.(b).some((o) => o.orderId === id) ?? false));
        }
    }
    // Resting sell quantity per user on one contract, from the pending-order trackers (an order found there is the platform's and has an owner).
    private restingSellsByUser(broker: BrokerKey, tsym: string): Map<string, number> {
        const m = new Map<string, number>();
        try { for (const o of this.pendingSource?.(broker) ?? []) if (o.action === 'Sell' && o.tradingSymbol === tsym) m.set(o.userId, (m.get(o.userId) ?? 0) + Number(o.quantity)); } catch { /* none known */ }
        return m;
    }
    // Told about a close made outside the platform: `mark` before it is booked, `run` after (restingSellTrim.ts cancels the sells left resting).
    private outsideClose?: { mark: (broker: BrokerKey, userId: string, tsym: string) => Promise<void>; run: (broker: BrokerKey, userId: string, tsym: string) => Promise<void> };
    onOutsideClose(h: { mark: (broker: BrokerKey, userId: string, tsym: string) => Promise<void>; run: (broker: BrokerKey, userId: string, tsym: string) => Promise<void> }): void { this.outsideClose = h; }
    registerOwnOrderTest(broker: BrokerKey, test: (orderId: string) => boolean): void { this.extraOwnOrderTests.set(broker, test); }
    // Fill times learnt from the order-update streams (`<broker>|<order id>` -> epoch ms): complete a trade-book row that has no time.
    private eventFillTimes = new Map<string, number>();
    private foreignOutcomes = new Map<string, ForeignOutcome>();
    private refusalAlertAt = new Map<string, number>();
    private foreignBookedIds = new Set<string>(); // broker:order keys booked by bookForeignSellShortfall (they do not re-trigger it)

    // Called once the order process has finished its startup reconcile: before that nothing may be booked from an event.
    enableForeignSellWatch(): void { this.foreignWatch.enable(); }
    stopForeignSellWatch(): void { this.foreignWatch.stop(); }
    foreignWatchRuns(): number { return this.foreignWatch.runs; }
    foreignWatchPending(): number { return this.foreignWatch.pending(); }

    // True when the platform has, in memory, a trade of this broker (and contract unless '*').
    private holdsOpen(broker: BrokerKey, tsym: string): boolean {
        return this.trades.some((t) => t.broker === broker && Number(t.quantity) > 0 && (tsym === '*' || t.tsym === tsym));
    }

    // Safety poll: only brokers the platform holds open lots of (flat = no call at all, not even a scheduled check). Rate-limited by the watch.
    pollForeignSells(): void {
        if (!this.foreignWatch.isEnabled() || !isWithinTradingWindow()) return;
        const brokers = new Set<BrokerKey>();
        for (const t of this.trades) if (Number(t.quantity) > 0 && t.broker && t.broker !== 'paper') brokers.add(t.broker as BrokerKey);
        for (const b of brokers) this.foreignWatch.request(b, '*', 'poll', 0);
    }

    // One order-update row of a broker's stream. `fillAt` = the row's own fill time when it carries one. A fill of a SELL whose order id is not the
    // platform's (not placed by this process, not booked, not in the owner ledger, not a tracked pending order) triggers the check. Returns true when the
    // order is NOT the platform's (the prism handler then does not book it as the 'Default' user). Never throws.
    async noteBrokerOrderEvent(broker: BrokerKey, row: { orderId: string; side: 'Buy' | 'Sell' | null; tsym?: string; filled: boolean; fillAt?: number | null }): Promise<boolean> {
        try {
            const id = String(row.orderId ?? '');
            if (!id) return false;
            if (this.processedFillIds.has(this.fk(broker, id)) || this.orderUserMap.has(this.fk(broker, id))) return false;
            if (row.fillAt != null && Number.isFinite(row.fillAt) && row.filled) this.eventFillTimes.set(this.fk(broker, id), row.fillAt);
            const own = (await this.clientOwnOrderTest(broker))(id) || (this.extraOwnOrderTests.get(broker)?.(id) ?? false);
            if (own) return false;
            if ((await loadOrderOwners([id], broker)).has(id)) return false;
            if (row.side === 'Sell' && row.filled && (row.tsym ? this.holdsOpen(broker, row.tsym) : this.holdsOpen(broker, '*'))) {
                this.foreignWatch.request(broker, row.tsym ?? '*', 'foreign-sell-event');
            }
            return true;
        } catch (e: any) {
            Log.log(`[order] noteBrokerOrderEvent(${broker}) failed:`, e?.message ?? e);
            return false;
        }
    }

    // A NEVER-SHORT 'nothing sellable' refusal for (broker, contract): repair the platform's data now (rate-limited, never once per refused call).
    requestNeverShortRepair(broker: BrokerKey, tsym: string): void {
        this.foreignWatch.request(broker, tsym, 'refusal', FOREIGN_WATCH_REFUSAL_SETTLE_MS);
    }

    private async runForeignCheck(broker: BrokerKey, tsym: string, reasons: WatchReason[]): Promise<void> {
        const refusal = reasons.includes('refusal');
        if (!this.holdsOpen(broker, tsym)) {
            if (refusal) this.reportRepair(broker, tsym, 'flat', `the platform's own book holds nothing on this contract, so no non-platform sell can be booked against it: the refused caller's leg/position tracking is stale (nothing sold, nothing booked); LegManager's broker reconcile (cf6602f) or the strategy's reconcile must close it`);
            return;
        }
        this.foreignOutcomes.delete(`${broker}|${tsym}`);
        const booked = await this.bookForeignSellShortfall(broker, { notifyStrategies: true, graceMs: FOREIGN_WATCH_SETTLE_MS, confirm: true, onlyTsym: tsym, quiet: !refusal });
        if (!refusal) return;
        const targets = tsym === '*' ? [] : [tsym];
        for (const t of targets) {
            const o = this.foreignOutcomes.get(`${broker}|${t}`);
            if (o && o.state === 'booked') this.reportRepair(broker, t, 'booked', `a sell made outside the platform took the platform's lots: ${o.text} - the platform's book now matches the broker and the strategy was told (the leg closes now, the retry stops)`);
            else if (o && o.state === 'already') this.reportRepair(broker, t, 'already', `${o.text}; the platform's book already matches (nothing booked twice)`);
            else if (o) this.reportRepair(broker, t, o.state, `NOT explained by a booked non-platform sell (${o.text}); ${o.state === 'untimed' ? 'a human must check the trade book' : o.state === 'multi' ? 'a human must settle it (POST /reconcile)' : o.state === 'mixed' ? 'a human must check the products at the broker' : 'a stale leg/lock: LegManager (cf6602f) or the strategy reconcile, or a human, must fix the data'} - nothing guessed, nothing booked`);
            else this.reportRepair(broker, t, 'covered', `platform holds ${this.trades.filter((x) => x.broker === broker && x.tsym === t && Number(x.quantity) > 0).reduce((a, x) => a + Number(x.quantity), 0)} and the broker holds at least that (or the broker could not be read): no lots are missing, so the refusal comes from RESTING sells at the broker (the guard counts sellable = held - resting sells) or an unreadable read; nothing was booked and no order was cancelled`);
        }
        if (booked > 0) Log.log(`[order] NEVER-SHORT repair ${broker} ${tsym}: ${booked} sell(s) booked`);
    }

    // The one line after a repair; the ALERT (once per contract per 10 min) is for the cases a human or a reconcile must fix.
    private reportRepair(broker: BrokerKey, tsym: string, state: string, text: string): void {
        Log.log(`[order] NEVER-SHORT repair ${broker} ${tsym}: ${text}`);
        if (state === 'booked' || state === 'already') return;
        const key = `${broker}|${tsym}`;
        if (Date.now() - (this.refusalAlertAt.get(key) ?? 0) < 10 * 60_000) return;
        this.refusalAlertAt.set(key, Date.now());
        Log.log(`[order] ALERT: NEVER-SHORT refusal for ${tsym} (${broker}) is not a non-platform sell the platform can book (${state}) - a human or the LegManager/strategy reconcile must fix the data`);
    }

    // After a broker position read that found no shortfall: the contract is covered (the repair line then says so). Only for a contract-specific check.
    private markCovered(broker: BrokerKey, onlyTsym: string | undefined, _rows: BrokerRow[]): void {
        if (onlyTsym && onlyTsym !== '*') this.foreignOutcomes.delete(`${broker}|${onlyTsym}`);
    }

    // Books the shortfall described above. Returns the number of sells booked. Never throws. `confirm` re-reads the broker 3 s later and books only
    // what both reads agree on (the live poll); the sync passes confirm=false after its own reads.
    async bookForeignSellShortfall(broker: BrokerKey, opts: { notifyStrategies: boolean; isOwnOrder?: (orderId: string) => boolean; graceMs?: number; confirm?: boolean; onlyTsym?: string; quiet?: boolean }): Promise<number> {
        try {
            if (!this.trades.some((t) => t.broker === broker && Number(t.quantity) > 0 && (!opts.onlyTsym || opts.onlyTsym === '*' || t.tsym === opts.onlyTsym))) return 0;
            const rows1 = await this.readBrokerRows(broker);
            if (!rows1) return 0;
            let found = await this.foreignShortfalls(broker, opts, rows1);
            if (found && found.length === 0) this.markCovered(broker, opts.onlyTsym, rows1);
            if (!found || found.length === 0) return 0;
            if (found.some((x) => x.excessQty > 0) && opts.confirm) {
                await new Promise((r) => setTimeout(r, 3000));
                const rows2 = await this.readBrokerRows(broker);
                if (!rows2) return 0;
                found = await this.foreignShortfalls(broker, opts, rows2);
                if (!found) return 0;
                if (found.length === 0) { this.markCovered(broker, opts.onlyTsym, rows2); return 0; } // the second read disagrees: the first was a transient (own booking landing)
            }
            let booked = 0;
            // What this check found per contract, for the NEVER-SHORT repair's one-line report (repairAfterRefusal).
            const outcome = (f: ForeignShortfall, state: ForeignOutcome['state'], text: string, orders: string[] = []) => this.foreignOutcomes.set(`${broker}|${f.tsym}`, { state, text, at: Date.now(), orders });
            const alertOnce = (f: ForeignShortfall, state: string, msg: string) => {
                if (this.foreignShortfallAlerted.get(`${broker}|${f.tsym}`) === state) return;
                this.foreignShortfallAlerted.set(`${broker}|${f.tsym}`, state);
                Log.log(`[order] ALERT: ${f.tsym} (${broker}) ${msg}`);
            };
            for (const f of found) {
                const holders = this.trades.filter((t) => t.broker === broker && t.tsym === f.tsym && Number(t.quantity) > 0);
                let users = Array.from(new Set(holders.map((t) => t.user)));
                if (f.untimedOrders.length > 0) {
                    outcome(f, 'untimed', `the ${broker} trade book gave no fill time for non-platform order(s) ${f.untimedOrders.join(', ')}`);
                    alertOnce(f, `untimed:${f.platformQty}/${f.brokerQty}/${f.untimedOrders.join(',')}`, `platform holds ${f.platformQty}, broker net ${f.brokerQty} (short ${f.shortfall}), but the ${broker} trade book carries no fill time for non-platform order(s) ${f.untimedOrders.join(', ')} - which sells took the platform's lots cannot be told - nothing booked`);
                    continue;
                }
                if (f.mixedProducts || f.ambiguousTsym) {
                    outcome(f, 'mixed', f.mixedProducts ? 'the contract is long in one product and short in another at the broker' : 'the platform trade has an expiry-less contract name and the trade book holds several expiries behind it');
                    alertOnce(f, `mixed:${f.platformQty}/${f.brokerQty}`, f.mixedProducts
                        ? `platform holds ${f.platformQty}, broker net ${f.brokerQty}: the contract is long in one product and short in another at the broker, the net cannot be attributed to a sell of the platform's lots - nothing booked`
                        : `platform holds ${f.platformQty}, broker net ${f.brokerQty}: the platform trade has an expiry-less contract name and the trade book holds several expiries behind it - nothing booked`);
                    continue;
                }
                if (f.excessQty <= 0) {
                    outcome(f, 'none', `platform holds ${f.platformQty}, broker net ${f.brokerQty} (short ${f.shortfall}) and no non-platform sell beyond the user's own buys explains it (manual buys ${f.foreignBuyQty}, manual sells ${f.foreignSellQty}; a sell newer than the settle window or on a GTT contract is not counted yet)`);
                    if (!opts.quiet) alertOnce(f, `none:${f.platformQty}/${f.brokerQty}`, `platform holds ${f.platformQty}, broker net ${f.brokerQty}, but no non-platform sell beyond the user's own manual buys explains the ${f.shortfall} missing (manual buys ${f.foreignBuyQty}, manual sells ${f.foreignSellQty}) - nothing booked`);
                    continue;
                }
                let q = Math.min(f.shortfall, f.excessQty);
                if (users.length !== 1) {
                    // Several platform users hold the contract: whose lots did the non-platform sell take? Evidence only (user rule 2026-11-20): a user whose
                    // held lots are all covered by a LIVE resting sell of the platform is accounted for (that sell still holds them at the broker); only a
                    // user with lots free of any resting sell can be the one whose lots are missing. One candidate = booked against it; several = booked only
                    // when exactly one candidate's free quantity equals the excess; otherwise ALERT naming the candidates, never a guess.
                    const resting = this.restingSellsByUser(broker, f.tsym);
                    const cands = users.map((u) => {
                        const held = holders.filter((t) => t.user === u).reduce((a, t) => a + Number(t.quantity), 0);
                        const rest = Math.min(held, resting.get(u) ?? 0);
                        return { user: u, held, rest, free: held - rest };
                    });
                    const free = cands.filter((c) => c.free > 0);
                    const exact = free.filter((c) => c.free === q);
                    const pick = free.length === 1 ? free[0] : exact.length === 1 ? exact[0] : undefined;
                    const how = free.length === 1 ? 'the only holder with lots free of a resting sell' : 'the only holder whose free quantity equals the excess';
                    if (!pick) {
                        const list = cands.map((c) => `${c.user} holds ${c.held}, resting sells ${c.rest}, free ${c.free}`).join('; ');
                        outcome(f, 'multi', `${users.length} users hold the contract and the evidence does not separate them (${list}; excess ${f.excessQty}, shortfall ${f.shortfall})`);
                        alertOnce(f, `multi:${f.platformQty}/${f.brokerQty}/${f.excessQty}`, `a non-platform sell took ${q} lots out of the platform's book, but the owner of the lots cannot be told from the evidence (order ids, resting sells, open trades): ${list}; no candidate is the only one free of a resting sell and none holds exactly ${q} free - nothing booked, POST /reconcile after settling it by hand`);
                        continue;
                    }
                    Log.log(`[order] ${f.tsym} (${broker}): ${users.length} users hold the contract; the non-platform sell of ${q} is attributed to ${pick.user} (${how}: ${cands.map((c) => `${c.user} held ${c.held} resting ${c.rest}`).join('; ')})`);
                    users = [pick.user];
                    q = Math.min(q, pick.free);
                }
                const bookedOrders: string[] = [];
                for (const piece of piecesForShortfall(f.pieces, q)) {
                    const id = piece.orderId;
                    if (this.processedFillIds.has(this.fk(broker, id)) || await this.fillAlreadyStored({ brokerOrderId: id, action: 'Sell', broker } as Trade)) continue; // booked before: never twice
                    const target = this.trades.find((t) => t.broker === broker && t.tsym === f.tsym && t.user === users[0] && Number(t.quantity) > 0);
                    if (!target) continue;
                    const qty = Math.min(piece.qty, Number(target.quantity));
                    if (!(qty > 0)) continue;
                    const ev = new Trade();
                    ev.tsym = target.tsym; ev.token = target.token; ev.right = target.right; ev.quantity = qty; ev.price = piece.price;
                    ev.action = 'Sell'; ev.status = 'COMPLETE'; ev.user = target.user; ev.broker = broker; ev.strategy = target.strategy; ev.brokerOrderId = id;
                    Log.log(`[order] ALERT: ${target.user} ${target.tsym} (${broker}) - a sell made outside the platform (order ${id}, trade ${piece.tradeIds.join('/')}) took ${qty} of the platform's lots (platform held ${f.platformQty}, broker net ${f.brokerQty}; manual buys ${f.foreignBuyQty}, manual sells ${f.foreignSellQty}) - booking it as a sell @ ${piece.price.toFixed(2)} (entry ${Number(target.price).toFixed(2)}, P&L ${((piece.price - Number(target.price)) * qty).toFixed(2)})`);
                    await this.outsideClose?.mark(broker, ev.user, ev.tsym);
                    recordOrderOwner(id, ev.user, broker, { foreign: true });
                    this.foreignBookedIds.add(this.fk(broker, id));
                    if (opts.notifyStrategies) await this.recordFill(ev);
                    else {
                        this.processedFillIds.add(this.fk(broker, id));
                        const hadQty = Number(target.quantity) > 0; try { await this._processTradeEvent(ev); if (hadQty) this.markSellBooked(id, broker); } catch (e) { this.processedFillIds.delete(this.fk(broker, id)); throw e; }
                    }
                    booked++;
                    bookedOrders.push(`${id} (${qty} @ ${piece.price.toFixed(2)})`);
                }
                outcome(f, bookedOrders.length > 0 ? 'booked' : 'already', bookedOrders.length > 0 ? `booked ${bookedOrders.join(', ')}` : 'the non-platform sell(s) were already booked', bookedOrders);
                this.foreignShortfallAlerted.delete(`${broker}|${f.tsym}`);
                if (bookedOrders.length > 0) void this.outsideClose?.run(broker, users[0], f.tsym);
            }
            return booked;
        } catch (e: any) {
            Log.log(`[order] bookForeignSellShortfall(${broker}) failed (nothing further booked):`, e?.message ?? e);
            return 0;
        }
    }

    // ---- End-of-day repair (2026-11-11): broker trade book + positions -> Mongo ----
    // One central job (user's design): after the close, and on demand (`npm run sync`), look at Mongo and at what each broker says it did today
    // (trade book / order book fills, open positions) and update Mongo to match. It reads brokers and writes Mongo and bookkeeping only; it places no
    // order and does not notify strategies. Closes the broker made on its own are booked from the broker's own fills at their exact price; what cannot
    // be attributed with evidence is REPORTED, never guessed into Mongo.

    // Today's (and the last days') executed fills as the broker reports them, one row per broker order (partial fills of one order summed). null =
    // unreadable. Kite/ANT/Breeze have a trade book; Prism has none wired, but its order book carries the filled quantity and average price.
    private async readBrokerFills(broker: BrokerKey): Promise<BrokerFill[] | null> {
        const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
        const sum = (rows: { orderId: string; action: 'Buy' | 'Sell'; tsym: string; token?: string; qty: number; price: number }[]): BrokerFill[] => {
            const by = new Map<string, BrokerFill & { value: number }>();
            for (const r of rows) {
                if (!r.orderId || !(r.qty > 0)) continue;
                const k = `${r.action}|${r.orderId}`;
                const cur = by.get(k) ?? { orderId: r.orderId, action: r.action, tsym: r.tsym, token: r.token, qty: 0, price: 0, value: 0 };
                cur.qty += r.qty; cur.value += r.qty * r.price; by.set(k, cur);
            }
            return Array.from(by.values()).map(({ value, ...f }) => ({ ...f, price: f.qty > 0 ? value / f.qty : 0 }));
        };
        const act = (v: unknown): 'Buy' | 'Sell' | null => { const t = String(v ?? '').trim().toUpperCase(); return t === 'BUY' || t === 'B' ? 'Buy' : t === 'SELL' || t === 'S' ? 'Sell' : null; };
        try {
            if (broker === 'kite') {
                const rows = await Kite.getInstance().getTrades();
                if (!Array.isArray(rows)) return null;
                return sum(rows.flatMap((r: any) => { const a = act(r.transaction_type); return a ? [{ orderId: String(r.order_id ?? ''), action: a, tsym: String(r.tradingsymbol), qty: num(r.quantity), price: num(r.average_price) }] : []; }));
            }
            if (broker === 'ant') {
                const rows = await ANT.getInstance().getTrades({ strict: true });
                if (!Array.isArray(rows)) return null;
                const antAvg = antOrderAveragePrices(rows); // tradedPrice is a cumulative average per row: the order's average is its last row's price
                return sum(rows.flatMap((r: any) => { const a = act(r.transactionType); return a ? [{ orderId: String(r.brokerOrderId ?? ''), action: a, tsym: String(r.tradingSymbol), token: r.instrumentId != null ? String(r.instrumentId) : undefined, qty: num(r.filledQuantity), price: antAvg.get(String(r.brokerOrderId)) ?? num(r.tradedPrice) }] : []; }));
            }
            if (broker === 'breeze') {
                if (!(await withTimeout(Breeze.getInstance().hasValidSession(), 15000, 'Breeze hasValidSession'))) return null;
                const from = new Date(); from.setHours(0, 0, 0, 0);
                let result: any;
                try {
                    result = await withTimeout(Breeze.getInstance().getTradeListAllExchanges({ fromDate: from.toISOString(), toDate: new Date().toISOString() }), 20000, 'Breeze getTradeList');
                } catch (e: any) {
                    // Breeze answers an EMPTY trade list with Error 'No Data Found' (live every sync on a day Breeze traded nothing): that is a readable, empty book.
                    if (/No Data Found/i.test(String(e?.message ?? e))) return [];
                    throw e;
                }
                if (!Array.isArray(result?.Success)) return null;
                return sum(result.Success.flatMap((r: any) => {
                    const a = act(r.action); const optionType = r.right === 'Call' ? 'CE' : r.right === 'Put' ? 'PE' : undefined;
                    if (!a || !optionType) return [];
                    return [{ orderId: String(r.order_id ?? ''), action: a, tsym: breezeTsym(String(r.stock_code), String(r.expiry_date), r.strike_price, optionType), qty: num(r.quantity), price: num(r.average_cost ?? r.average_price) }];
                }));
            }
            const Prism = (await import('../../prism')).default;
            if (!(await withTimeout(Prism.getInstance().hasValidSession(), 15000, 'Prism hasValidSession'))) return null;
            const book = await withTimeout(Prism.getInstance().getOrderBook(), 20000, 'Prism getOrderBook');
            if (!Array.isArray(book)) return null;
            return sum(book.flatMap((r: any) => { const a = act(r.trantype); return a && String(r.status).toUpperCase() === 'COMPLETE' ? [{ orderId: String(r.norenordno ?? ''), action: a, tsym: String(r.tsym), token: r.token != null ? String(r.token) : undefined, qty: num(r.fillshares ?? r.qty), price: num(r.avgprc) }] : []; }));
        } catch (e: any) {
            Log.log(`[order] readBrokerFills(${broker}): trade book not readable:`, e?.message ?? e);
            return null;
        }
    }

    // `${action}|${brokerOrderId}` of every fill Mongo already holds for this broker over the last days (a Breeze trade list spans several days).
    private async mongoFillKeys(broker: BrokerKey): Promise<{ keys: Set<string>; tsyms: Set<string> } | null> {
        const db = Mongo.getInstance()?.db;
        if (!db) return null;
        try {
            const brokerMatch = { $or: [{ broker: broker === 'kite' ? { $in: ['kite', /^\s*zerodha\s*$/i] } : broker }, { broker: { $exists: false } }] };
            const docs: any[] = await db.collection('Trade').find({ brokerOrderId: { $exists: true, $ne: null }, entryTime: { $gte: new Date(Date.now() - 8 * 86400000) }, ...brokerMatch }).project({ brokerOrderId: 1, brokerOrderKey: 1, broker: 1, action: 1, tsym: 1 }).toArray();
            return { keys: new Set(docs.map((d) => `${d.action}|${d.brokerOrderKey ?? orderKey(d.broker ?? broker, d.brokerOrderId)}`)), tsyms: new Set(docs.map((d) => String(d.tsym))) };
        } catch (e: any) {
            Log.log('[order] mongoFillKeys: Mongo read failed:', e?.message ?? e);
            return null;
        }
    }

    // A strategy found a lot at the broker that its entry order (outcome unknown: the call failed with no answer) really bought, and no fill was ever
    // booked (live 2026-12-02 Expiry-NIFTY: the Buy of 195 @ 192.80 never reached Mongo, so the later sell had no Buy and no closed trade was written). The
    // missing Buy is booked here as a normal fill, so Mongo, the later sell and the end-of-day sync agree: the broker's own unbooked Buy fill(s) of this
    // contract (not owned by another user, not stored, not claimed) up to what this user's books still lack, under their real order id and price; when
    // the trade book cannot be read or has none, a fill of `fallbackPrice` under a synthetic id (reported). Nothing is booked when this user's books
    // already hold `quantity` (a second attempt, a restart). No strategy notification: the caller books its own leg from the answer.
    async bookAdoptedBuy(p: { user: string; broker: BrokerKey; tradingSymbol: string; token: string; quantity: number; fallbackPrice: number }): Promise<{ booked: number; price: number }> {
        const { user, broker, tradingSymbol: tsym } = p;
        const mine = this.trades.filter((t) => t.tsym === tsym && t.user === user && (t.broker ?? 'kite') === broker && Number(t.quantity) > 0).reduce((s, t) => s + Number(t.quantity), 0);
        let need = Math.max(0, Math.floor(Number(p.quantity) || 0) - mine);
        if (need <= 0) return { booked: 0, price: p.fallbackPrice };
        const make = (qty: number, price: number, orderId: string): Trade => {
            const t = new Trade();
            t.tsym = tsym; t.token = p.token; t.quantity = qty; t.price = price; t.lastTradePrice = price;
            t.action = 'Buy'; t.status = 'COMPLETE'; t.user = user; t.broker = broker; t.brokerOrderId = orderId;
            return t;
        };
        let value = 0; let got = 0;
        const fills = await this.readBrokerFills(broker).catch(() => null);
        const have = fills ? await this.mongoFillKeys(broker) : null;
        if (fills && have) {
            const cand = fills.filter((f) => f.action === 'Buy' && f.tsym === tsym && !have.keys.has(`Buy|${this.fk(broker, f.orderId)}`) && !this.processedFillIds.has(this.fk(broker, f.orderId)));
            const owners = await loadOrderOwners(cand.map((f) => f.orderId), broker);
            const mineOrNobody = cand.filter((f) => { const o = owners.get(f.orderId); return !o || o === user; });
            // The fill that is exactly the quantity wanted first, then the others in book order.
            mineOrNobody.sort((a, b) => Number(b.qty === need) - Number(a.qty === need));
            for (const f of mineOrNobody) {
                if (need <= 0) break;
                const q = Math.min(f.qty, need);
                recordOrderOwner(f.orderId, user, broker);
                await this.recordFill(make(q, f.price > 0 ? f.price : p.fallbackPrice, f.orderId), false);
                Log.log(`[order] ALERT: ${broker} ${user} ${tsym}: a Buy of ${q} @ ${f.price.toFixed(2)} (order ${f.orderId}) was at the broker but never booked (the entry's outcome was unknown) - booked as ${user}'s fill`);
                need -= q; got += q; value += q * (f.price > 0 ? f.price : p.fallbackPrice);
            }
        }
        if (need > 0) {
            const id = `adopted-${tsym}-${user}-${Date.now()}`;
            await this.recordFill(make(need, p.fallbackPrice, id), false);
            Log.log(`[order] ALERT: ${broker} ${user} ${tsym}: ${need} held at the broker for an entry of unknown outcome have no readable Buy fill - booked ${need} @ ${p.fallbackPrice.toFixed(2)} under ${id}; the end-of-day sync may still list the broker's own Buy as unattributed`);
            got += need; value += need * p.fallbackPrice;
        }
        return { booked: got, price: got > 0 ? value / got : p.fallbackPrice };
    }

    // Books a Sell the broker reports but Mongo does not have, to the user whose tracked position it closed: the order-owner ledger names the owner, or the
    // contract has exactly one holder. The sell must also fit what the broker still holds (tracked - sold >= held), otherwise it was already booked under
    // another id, or belongs to something this platform does not track, and is only reported. Buys that Mongo lacks are only reported.
    private async bookMissingSellFills(broker: BrokerKey, fills: BrokerFill[], rows: BrokerRow[], mismatches: EodMismatch[]): Promise<number> {
        const have = await this.mongoFillKeys(broker);
        if (!have) return 0;
        const missing = fills.filter((f) => !have.keys.has(`${f.action}|${this.fk(broker, f.orderId)}`));
        if (missing.length === 0) return 0;
        const owners = await loadOrderOwners(Array.from(new Set(missing.map((f) => f.orderId))), broker);
        let booked = 0;
        for (const f of missing) {
            // A fill on a contract this platform never traded (in the last days) is the user's own trade in the broker's app: not ours to report.
            if (!have.tsyms.has(f.tsym) && !this.trades.some((t) => t.broker === broker && (t.tsym === f.tsym || (f.token != null && String(t.token) === f.token)))) continue;
            const holders = this.trades.filter((t) => t.broker === broker && Number(t.quantity) > 0 && (t.tsym === f.tsym || (f.token != null && String(t.token) === f.token)));
            const trackedTotal = holders.reduce((sum, t) => sum + Number(t.quantity), 0);
            const held = OrderBookkeeping.rowsFor(rows, Object.assign(new Trade(), { tsym: f.tsym, token: f.token })).reduce((sum, r) => sum + r.qty, 0);
            // Nothing is tracked on the contract and the broker holds none of it: a round trip nobody here depends on (typically the user's own trades in the
            // broker's app on a contract the platform also traded earlier) - not worth a report line.
            if (trackedTotal === 0 && held === 0) continue;
            if (f.action === 'Buy') {
                mismatches.push({ kind: 'unattributedFill', broker, tsym: f.tsym, note: `a Buy of ${f.qty} @ ${f.price.toFixed(2)} (order ${f.orderId}) is at the broker but not in Mongo - not booked, check it` });
                continue;
            }
            const owner = owners.get(f.orderId);
            // A sell with no recorded owner is a non-platform sell: whether it took the platform's lots is decided by bookForeignSellShortfall (it separates
            // the user's own manual buys from the platform's lots, by fill time), not guessed here from "exactly one holder" - that guess booked the WRONG
            // manual sell on 2026-11-20. The one fallback: an order whose trade-book row carried no fill time (untimedForeignOrders: ant/breeze until their time
            // field is known), where the old single-holder rule still applies, logged as a fallback.
            let target = owner ? holders.find((t) => t.user === owner) : undefined;
            if (!owner && holders.length === 1 && this.untimedForeignOrders.has(this.fk(broker, f.orderId))) {
                target = holders[0];
                Log.log(`[order] ALERT: EOD sync ${broker}: FALLBACK single-holder attribution of order ${f.orderId} (${f.tsym}) - the ${broker} trade book gave no fill time for it, so the time-aware attribution could not run`);
            }
            const qty = target ? Math.min(f.qty, Number(target.quantity)) : 0;
            if (!target || !(qty > 0) || trackedTotal - qty < held) {
                mismatches.push({ kind: 'unattributedFill', broker, tsym: f.tsym, brokerQty: held, mongoQty: trackedTotal, note: `a Sell of ${f.qty} @ ${f.price.toFixed(2)} (order ${f.orderId}) is at the broker but not in Mongo and cannot be attributed with evidence - not booked` });
                continue;
            }
            const ev = new Trade();
            ev.tsym = target.tsym; ev.token = target.token; ev.right = target.right; ev.quantity = qty; ev.price = f.price;
            ev.action = 'Sell'; ev.status = 'COMPLETE'; ev.user = target.user; ev.broker = broker; ev.strategy = target.strategy; ev.brokerOrderId = f.orderId;
            recordOrderOwner(f.orderId, ev.user, broker);
            // Claim the id like the sibling foreign-sell sync: a live delivery of the same order must not book it a second time.
            if (this.processedFillIds.has(this.fk(broker, f.orderId))) continue;
            Log.log(`[order] ALERT: EOD sync ${broker}: ${target.user} ${target.tsym} - a Sell of ${qty} @ ${f.price.toFixed(2)} (order ${f.orderId}) is in the broker's own fills but was never booked - booking it now`);
            // A sell that is still a TRACKED resting order of the platform (the 15 s poll has not seen it fill yet) goes through recordFill like the poll's own
            // booking: the strategy that owns the leg is told. Booking it here silently (the sync tells no strategy) claimed the order id, the poll's recordFill then
            // dropped it as 'already processed' and the strategy never learnt of its own fill (live 2026-11-25 12:48: ScaledHedged PE sell filled 12:48:24, the sync
            // booked it 12:48:31, the strategy kept the leg open and its hedge was lost). A fill whose order is no longer tracked is booked silently as before.
            let live = false;
            try { live = (this.pendingSource?.(broker) ?? []).some((o) => o.orderId === f.orderId && o.action === 'Sell'); } catch { live = false; }
            if (live) {
                Log.log(`[order] EOD sync ${broker}: order ${f.orderId} (${target.tsym}) is a resting order of ${target.user} that filled before the poll saw it - delivered like a polled fill (the strategy is told)`);
                await this.recordFill(ev);
                booked++;
                continue;
            }
            if (!owner) await this.outsideClose?.mark(broker, ev.user, ev.tsym);
            this.processedFillIds.add(this.fk(broker, f.orderId));
            const hadQty = Number(target.quantity) > 0; // captured before the booking mutates the row
            try { await this._processTradeEvent(ev); } catch (e) { this.processedFillIds.delete(this.fk(broker, f.orderId)); throw e; }
            if (hadQty) this.markSellBooked(f.orderId, broker);
            if (!owner) void this.outsideClose?.run(broker, ev.user, ev.tsym);
            booked++;
        }
        return booked;
    }

    // Same-day proof that the platform's books agree with the broker's fills, per contract (util/realizedReconcile.ts: sell value - buy value of the
    // platform's fills = closed-trade realized - open-lot cost, tolerance 1.5 rupees x lots, whatever the pairing). The user's own orders at the broker are
    // left out except the quantity the platform booked from them, so a manual trade raises nothing. A contract that differs becomes a `realizedGap` mismatch,
    // logged as an ALERT by the caller with the likely cause: a dropped fill (no raw Trade doc, with the order-id collision named when another broker holds the
    // same id), a stored Sell with no closedTrades row, or a duplicated / mis-priced booking. Today's rows only; a contract carried over from an earlier day is
    // left out. Read-only; never throws.
    async collectRealizedMismatches(broker: BrokerKey, out: EodMismatch[]): Promise<RealizedDiffRow[]> {
        const diffs: RealizedDiffRow[] = [];
        try {
            const db = Mongo.getInstance()?.db;
            if (!db) return diffs;
            const book = await this.readTimedFills(broker);
            if (!book) return diffs;
            const day0 = OrderBookkeeping.startOfDay().getTime();
            const todays = book.fills.filter((f) => f.at >= day0);
            if (broker === 'breeze' && book.untimed.length > 0) { Log.log(`[order] realized check ${broker}: ${book.untimed.length} trade-book row(s) have no fill time, today's fills cannot be told apart - not compared`); return diffs; }
            const closed: any[] = await db.collection('closedTrades').find({ broker: OrderBookkeeping.brokerFilter(broker), exitTime: { $gte: OrderBookkeeping.startOfDay() } }).toArray();
            const open = [...this.trades.map((t) => ({ t, short: false })), ...this.shortTrades.map((t) => ({ t, short: true }))].filter((o) => o.t.broker === broker && Number(o.t.quantity) > 0);
            const before = (at: unknown) => !!at && new Date(at as any).getTime() < day0;
            const carried = new Set<string>([...closed.filter((r) => before(r.entryTime)).map((r) => String(r.tsym)), ...open.filter((o) => before(o.t.entryTime)).map((o) => o.t.tsym)]);
            const platformMap = platformRealizedByContract(closed.filter((r) => !carried.has(String(r.tsym))));
            // A Breeze fill may be spelled with an old expiry-less tsym on the platform side: use whichever spelling the platform's rows carry.
            const spell = (f: { tsym: string; aliases?: string[]; token?: string }) => {
                const known = (tsym: string) => platformMap.has(tsym) || open.some((o) => o.t.tsym === tsym);
                if (known(f.tsym)) return f.tsym;
                return (f.aliases ?? []).find(known) ?? open.find((o) => f.token != null && o.t.token != null && String(o.t.token) === f.token)?.t.tsym ?? f.tsym;
            };
            // ANT's trade book names the UNDERLYING ('NIFTY') in tradingSymbol: the contract is its instrument id, resolved through the contract master.
            const contractOf = (f: { tsym: string; token?: string }) => (broker === 'ant' && f.token ? AntContractMaster.getInstance().findByToken(f.token)?.tradingSymbol : undefined) ?? f.tsym;
            const fills: BookFill[] = todays.filter((f) => f.qty > 0).map((f) => ({ tsym: spell({ ...f, tsym: contractOf(f) }), action: f.action, qty: f.qty, price: f.price, orderId: f.orderId, at: f.at }));
            const have = await this.mongoFillKeys(broker);
            if (!have) return diffs;
            const ids = [...new Set(fills.map((f) => String(f.orderId)))];
            // Quantity stored per side and order (a short leg's SellToOpen / BuyToClose is a sell / buy).
            const stored = new Map<string, number>();
            const sideOf = (action: string) => (/^sell/i.test(action) ? 'Sell' : 'Buy');
            const docs: any[] = ids.length ? await db.collection('Trade').find({ brokerOrderId: { $in: ids }, broker: OrderBookkeeping.brokerFilter(broker) }).project({ brokerOrderId: 1, brokerOrderKey: 1, broker: 1, action: 1, quantity: 1 }).toArray() : [];
            for (const d of docs) {
                const k = `${sideOf(String(d.action))}|${d.brokerOrderKey ?? this.fk(d.broker ?? broker, d.brokerOrderId)}`;
                stored.set(k, (stored.get(k) ?? 0) + (Number(d.quantity) || 0));
            }
            // Which orders are the platform's own: the owner ledger (not marked foreign), this process's placed and tracked orders, a triggered GTT's order.
            const owners = await loadOrderOwners(ids, broker);
            const foreign = new Set((await loadOrderOwnerRows(ids, broker)).filter((r) => r.foreign === true).map((r) => String(r.orderId)));
            const own = await this.clientOwnOrderTest(broker);
            const extraOwn = this.extraOwnOrderTests.get(broker);
            let gttOwn = new Set<string>();
            if (broker === 'kite' && this.gttSupport) { try { gttOwn = await this.gttSupport.exitOrderIds(); } catch { /* the other tests decide */ } }
            const placed = (id: string) => !foreign.has(id) && !this.foreignBookedIds.has(this.fk(broker, id)) && (owners.has(id) || own(id) || (extraOwn?.(id) ?? false) || gttOwn.has(id));
            const share = platformShareOfFills(fills.filter((f) => !carried.has(f.tsym)), placed, (action, id) => stored.get(`${action}|${this.fk(broker, id)}`) ?? 0);
            const openCost = openCostByContract(open.map((o): OpenLot => ({ tsym: o.t.tsym, quantity: Number(o.t.quantity), price: Number(o.t.price), short: o.short })));
            const soldQty = (tsym: string) => share.filter((f) => f.tsym === tsym && f.action === 'Sell').reduce((a, f) => a + f.qty, 0) || share.filter((f) => f.tsym === tsym).reduce((a, f) => a + f.qty, 0);
            const gaps = compareRealized(broker, brokerImpliedRealized(share, platformMap, openCost), platformMap, soldQty);
            for (const g of gaps) {
                const mine = share.filter((f) => f.tsym === g.tsym);
                let other = new Set<string>();
                try {
                    const mineIds = [...new Set(mine.map((f) => String(f.orderId)))];
                    const rows: any[] = mineIds.length ? await db.collection('Trade').find({ brokerOrderId: { $in: mineIds }, broker: { $nin: [broker, null] } }).project({ brokerOrderId: 1 }).toArray() : [];
                    other = new Set(rows.map((r) => String(r.brokerOrderId)));
                } catch { /* evidence only */ }
                const storedSell = (await db.collection('Trade').find({ tsym: g.tsym, action: 'Sell', broker: OrderBookkeeping.brokerFilter(broker), entryTime: { $gte: OrderBookkeeping.startOfDay() } }).project({ quantity: 1 }).toArray()).reduce((a: number, r: any) => a + (Number(r.quantity) || 0), 0);
                const closedQty = closed.filter((r) => String(r.tsym) === g.tsym).reduce((a, r) => a + (Number(r.quantity) || 0), 0);
                const sellsNoRow = storedSell > closedQty ? [`stored sell qty ${storedSell} > closed qty ${closedQty}`] : [];
                const cause = likelyCause(mine, new Set([...have.keys, ...stored.keys()]), (id) => this.fk(broker, id), other, g.diff, sellsNoRow);
                diffs.push({ ...g, cause });
                out.push({ kind: 'realizedGap', broker, tsym: g.tsym, note: `broker fills imply realized ${g.brokerRealized.toFixed(2)} vs platform closedTrades ${g.platformRealized.toFixed(2)} (platform - broker ${g.diff.toFixed(2)}, tolerance ${g.tolerance.toFixed(2)}): ${cause}` });
            }
        } catch (e: any) {
            Log.log(`[order] realized check ${broker} failed (the sync continues):`, e?.message ?? e);
        }
        return diffs;
    }

    // Report-only differences between Mongo-derived positions and the broker (after the booking above).
    private collectEodMismatches(broker: BrokerKey, rows: BrokerRow[], out: EodMismatch[]): void {
        const byTsym = new Map<string, Trade[]>();
        for (const t of this.trades) if (t.broker === broker && Number(t.quantity) > 0) byTsym.set(t.tsym, [...(byTsym.get(t.tsym) ?? []), t]);
        for (const [tsym, ts] of byTsym) {
            const held = OrderBookkeeping.rowsFor(rows, ts[0]).reduce((sum, r) => sum + r.qty, 0);
            const total = ts.reduce((sum, t) => sum + Number(t.quantity), 0);
            if (held > 0 && held < total) out.push({ kind: 'partialUnattributable', broker, tsym, brokerQty: held, mongoQty: total, note: 'part of the position was closed outside the platform; which user\'s share is unknown' });
            else if (held > total) out.push({ kind: 'brokerExcess', broker, tsym, brokerQty: held, mongoQty: total });
        }
        for (const r of rows) {
            if (r.qty < 0) out.push({ kind: 'brokerShort', broker, tsym: r.tsyms[0], brokerQty: r.qty, note: 'net short at the broker' });
            else if (r.qty > 0 && !this.trades.some((t) => t.broker === broker && Number(t.quantity) > 0 && (r.tsyms.includes(t.tsym) || (t.token != null && r.tokens.includes(String(t.token)))))) {
                out.push({ kind: 'brokerExcess', broker, tsym: r.tsyms[0], brokerQty: r.qty, mongoQty: 0, note: 'held at the broker with no open position in Mongo (a manual trade, or a Buy that was never recorded)' });
            }
        }
    }

    // ---- Attribution by order id (2026-11-18) ----
    // Every broker order has one owner (the order-owner ledger, written when the order is placed), so what each USER holds on a contract is his buys minus
    // his sells by order id, whatever the broker aggregate says. The sync used to give up when the tracked quantity of a contract exceeded the broker's
    // ("partialUnattributable ... which user's share is unknown"; "sellWithoutBuy"): live 2026-11-18 ScaledHedged-Breeze's root buy hit a 429, the strategy
    // adopted 65 of SimpleContinuous-Breeze's lots, sold them (order ...2103, no Buy before it in Mongo) and later bought and sold more; Mongo held every
    // fill with its order id, the plain FIFO netting dropped the leading Sell and kept a phantom open leg (tracked 650 vs broker 585).
    // For each contract whose tracked total differs from the broker position: the per-user nets (fillNetting.netWithShortCover) are used ONLY when they
    // add up exactly to the broker position, every fill carries an order id and no order id is ambiguous. Then (1) a Sell that preceded the Buy that covers
    // it is written as a closed trade (a short round trip, P&L = sell - buy, one row per sell/buy pair, idempotent), (2) a user tracked above his net is
    // reduced to it (a net of zero drops the position from memory and from the exit monitor). Anything else (a manual order, a missing order id, nets that
    // do not add up) is left as it is and stays reported - never guessed. Mongo / bookkeeping only: it places and cancels no order and notifies no strategy;
    // the strategies read the corrected books on their next reconcile (`npm run sync -- --strategies`). Same code for the 15:45 sync and `npm run sync`.
    async attributeByOrderIds(broker: BrokerKey, mismatches: EodMismatch[] = []): Promise<number> {
        const db = Mongo.getInstance()?.db;
        if (!db) return 0;
        const rows = await this.readBrokerRows(broker);
        if (!rows) return 0;
        let corrected = 0;
        const byTsym = new Map<string, Trade[]>();
        for (const t of this.trades) if (t.broker === broker && Number(t.quantity) > 0) byTsym.set(t.tsym, [...(byTsym.get(t.tsym) ?? []), t]);
        for (const [tsym, ts] of byTsym) {
            try {
                const held = OrderBookkeeping.rowsFor(rows, ts[0]).reduce((sum, r) => sum + r.qty, 0);
                const total = ts.reduce((sum, t) => sum + Number(t.quantity), 0);
                if (held === total || !(held >= 0)) continue; // consistent (or a broker short: not this repair)
                const loaded = await this.loadContractFills(tsym, broker, ts[0].token ? [String(ts[0].token)] : undefined);
                if (loaded.ambiguous || loaded.ownedFills.length === 0 || loaded.ownedFills.some((f: any) => !f.brokerOrderId)) continue;
                const users = Array.from(new Set(loaded.ownedFills.map((f: any) => String(f.user))));
                const nets = new Map<string, ReturnType<typeof netWithShortCover<any>>>();
                let sum = 0;
                for (const u of users) {
                    const r = netWithShortCover<any>(loaded.ownedFills.filter((f: any) => String(f.user) === u));
                    nets.set(u, r);
                    sum += r.open.reduce((a, l) => a + l.remaining, 0);
                }
                if (sum !== held) continue; // the order ids do not account for the broker position (a manual order, a partial): reported as before
                for (const [u, r] of nets) {
                    for (const sp of r.shortPieces) {
                        const exists = await db.collection('closedTrades').findOne({ user: u, tsym, shortFirst: true, buyOrderId: String(sp.buy.brokerOrderId), broker: OrderBookkeeping.brokerFilter(broker), ...orderIdFilter(broker, String(sp.sell.brokerOrderId), 'sellOrderId') });
                        if (exists) continue;
                        const sellPx = Number(sp.sell.price), buyPx = Number(sp.buy.price);
                        const pnl = (sellPx - buyPx) * sp.qty;
                        const row = {
                            _id: randomUUID(), user: u, tsym, token: sp.buy.token ?? sp.sell.token, right: sp.buy.right ?? sp.sell.right, quantity: sp.qty,
                            entryPrice: sellPx, exitPrice: buyPx, realizedPnL: pnl, entryTime: sp.sell.entryTime, exitTime: sp.buy.entryTime,
                            strategy: sp.sell.strategy ?? sp.buy.strategy, broker: normalizeBrokerName(String(sp.buy.broker ?? broker)) ?? broker,
                            createdAt: new Date(), shortFirst: true, sellOrderId: String(sp.sell.brokerOrderId), buyOrderId: String(sp.buy.brokerOrderId),
                            brokerOrderKey: orderKey(sp.sell.broker ?? broker, String(sp.sell.brokerOrderId)), buyOrderKey: orderKey(sp.buy.broker ?? broker, String(sp.buy.brokerOrderId)), // the SELL's composite key (closedTrades.brokerOrderKey) and the buy's
                        };
                        await db.collection('closedTrades').insertOne(row as any);
                        corrected++;
                        Log.log(`[order] ALERT: order-id attribution ${broker}: ${u} ${tsym} - sold ${sp.qty} @ ${sellPx.toFixed(2)} (order ${row.sellOrderId}) before buying them back @ ${buyPx.toFixed(2)} (order ${row.buyOrderId}) - wrote the closed trade, P&L ${pnl.toFixed(2)}`);
                        if (new Date(row.exitTime) >= OrderBookkeeping.startOfDay()) {
                            const t = new Trade();
                            t.tsym = tsym; t.token = row.token; t.right = row.right; t.quantity = sp.qty; t.price = sellPx; t.action = 'Sell'; t.user = u; t.broker = row.broker as any;
                            t.open = false; t.realizedPnL = pnl; t.entryTime = row.entryTime; t.exitTime = row.exitTime; t.strategy = row.strategy;
                            this.closedTrades.push(t);
                            this.userPnL.set(u, (this.userPnL.get(u) || 0) + pnl);
                        }
                    }
                    const mine = this.trades.filter((t) => t.broker === broker && t.tsym === tsym && t.user === u && Number(t.quantity) > 0);
                    const trackedQty = mine.reduce((a, t) => a + Number(t.quantity), 0);
                    const netQty = r.open.reduce((a, l) => a + l.remaining, 0);
                    if (trackedQty > netQty) {
                        let excess = trackedQty - netQty;
                        for (const t of [...mine].reverse()) { // the newest lot goes first
                            if (excess <= 0) break;
                            const cut = Math.min(excess, Number(t.quantity));
                            excess -= cut;
                            this.releaseTradeGtts(t); // a whole drop leaves its GTT live; a cut leaves it sized for the old quantity
                            if (cut >= Number(t.quantity)) {
                                const idx = this.trades.indexOf(t);
                                if (idx !== -1) this.trades.splice(idx, 1);
                                if (t.token) exitMonitor.unregisterTrade(t.user, t.token, t.broker === 'ant' || t.broker === 'prism' || t.broker === 'kite' ? t.broker : undefined);
                            } else t.quantity = Number(t.quantity) - cut;
                        }
                        corrected++;
                        Log.log(`[order] ALERT: order-id attribution ${broker}: ${u} ${tsym} was tracked at ${trackedQty} but his own order ids net to ${netQty} (the broker holds ${held} in all, the users' nets add up to it) - corrected to ${netQty}`);
                    } else if (trackedQty < netQty) {
                        Log.log(`[order] order-id attribution ${broker}: ${u} ${tsym} is tracked at ${trackedQty} but his order ids net to ${netQty} - not raised here (the broker reconcile restores it)`);
                    }
                }
                this.notifyPositionsChanged();
            } catch (e: any) {
                Log.log(`[order] attributeByOrderIds(${broker}, ${tsym}) failed (left as it was):`, e?.message ?? e);
                mismatches.push({ kind: 'partialUnattributable', broker, tsym, note: `order-id attribution failed: ${e?.message ?? e}` });
            }
        }
        return corrected;
    }

    // A Sell fill in Mongo's `Trade` with no closedTrades row is a close the books lost: _processTradeEvent writes the row only when the open
    // position is in memory, so a fill that arrived while memory did not hold it (a restart whose restore did not run, 2026-11-11 16:19: Breeze
    // Momentum 25400CE sold at 150 for -35,139) left only the raw fill. Rebuilds each contract's closes from its fills (FIFO, per user, one order
    // id counted once for its owner) over the last `lookbackDays` days, and writes a closedTrades row for every close that has none. Mongo only:
    // no broker read, no order. A row already there is matched on user/contract/quantity/exit time (+-5 min) and left alone, so it is safe to
    // run again. A Sell with no Buy before it is reported (`sellWithoutBuy`), never turned into a closed trade. `only` limits it to one contract.
    async repairClosedTradesFromFills(broker: BrokerKey, mismatches: EodMismatch[] = [], opts: { lookbackDays?: number; only?: { user: string; tsym: string } } = {}): Promise<number> {
        const db = Mongo.getInstance()?.db;
        if (!db) return 0;
        // A close still waiting for its write must not look missing (it would be written twice): land the held rows first.
        await this.flushUnpersistedClosed().catch(() => undefined);
        if (this.unpersistedClosed.size > 0) { mismatches.push({ kind: 'sellWithoutBuy', broker, tsym: '*', note: 'closed-trade rows are still waiting to be written to Mongo - repair skipped, run the sync again' }); return 0; }
        const since = OrderBookkeeping.startOfDay();
        since.setDate(since.getDate() - (opts.lookbackDays ?? 7));
        const brokerMatch: any = broker === 'kite' ? { $in: ['kite', /^\s*zerodha\s*$/i] } : broker;
        const sellFilter: any = { action: 'Sell', broker: brokerMatch, entryTime: { $gte: since } };
        if (opts.only) { sellFilter.user = opts.only.user; sellFilter.tsym = opts.only.tsym; }
        const sells: any[] = await db.collection('Trade').find(sellFilter).toArray();
        const contracts = new Map<string, { user: string; tsym: string; token?: string }>();
        for (const s of sells) {
            if (!s.user || !s.tsym) continue;
            contracts.set(`${s.user}|${s.tsym}|${s.token ?? ''}`, { user: String(s.user), tsym: String(s.tsym), token: s.token != null ? String(s.token) : undefined });
        }
        let inserted = 0;
        for (const c of contracts.values()) {
            const fillFilter: any = { tsym: c.tsym, action: { $in: ['Buy', 'Sell'] }, broker: brokerMatch };
            const all: any[] = await db.collection('Trade').find(fillFilter).sort({ entryTime: 1 }).toArray();
            // One tsym can name several contracts (a Breeze tsym had no expiry before 2026-11-09): the token keeps them apart when both sides carry one.
            const ofContract = c.token ? all.filter((f) => f.token == null || String(f.token) === c.token) : all;
            const owners = await loadOrderOwners(Array.from(new Set(ofContract.map((f) => f.brokerOrderId).filter(Boolean).map(String))), broker);
            const { fills, ambiguousOrderIds } = collapseFillsByOrderId(ofContract, (id) => owners.get(id));
            if (ambiguousOrderIds.length > 0) {
                mismatches.push({ kind: 'sellWithoutBuy', broker, tsym: c.tsym, note: `broker order(s) ${ambiguousOrderIds.join(', ')} are booked under more than one user with no recorded owner - closed trades of this contract not repaired` });
                continue;
            }
            const userFills = fills.filter((f) => f.user === c.user);
            const { pieces, unmatched } = pairFillsFifo(userFills); // which sells closed something (FIFO); the entry price is the average cost below
            const { sellCost } = averageCost(userFills);
            for (const u of unmatched) {
                // A Sell that came before the Buy that covers it was written as a short round trip by attributeByOrderIds (per-user order-id nets): not a gap.
                if (u.sell.brokerOrderId && await db.collection('closedTrades').findOne({ user: c.user, tsym: c.tsym, shortFirst: true, broker: OrderBookkeeping.brokerFilter(broker), ...orderIdFilter(broker, String(u.sell.brokerOrderId), 'sellOrderId') })) continue;
                if (new Date(u.sell.entryTime) >= since) mismatches.push({ kind: 'sellWithoutBuy', broker, tsym: c.tsym, mongoQty: u.qty, note: `${c.user}: a Sell of ${u.qty} @ ${Number(u.sell.price).toFixed(2)} (order ${u.sell.brokerOrderId ?? '-'}) has no Buy before it in Mongo - no closed trade written` });
            }
            const wanted = pieces.filter((p) => new Date(p.sell.entryTime) >= since);
            if (wanted.length === 0) continue;
            const rows: any[] = await db.collection('closedTrades').find({ user: c.user, tsym: c.tsym, broker: brokerMatch, shortFirst: { $ne: true }, $or: [{ exitTime: { $gte: new Date(since.getTime() - 3600_000) } }, { repairedFromFills: true }] }).toArray();
            const used = new Set<any>();
            for (const p of wanted) {
                const at = new Date(p.sell.entryTime).getTime();
                let best: any; let bestGap = 5 * 60_000 + 1;
                // A row this repair wrote earlier is recognised by the sell it was written for, whatever day it was dated to.
                const byOrder = p.sell.brokerOrderId ? rows.find((r) => !used.has(r) && (r.brokerOrderKey != null ? r.brokerOrderKey === orderKey(broker, String(p.sell.brokerOrderId)) : r.sellOrderId != null && String(r.sellOrderId) === String(p.sell.brokerOrderId)) && Number(r.quantity) === p.qty) : undefined;
                if (byOrder) { used.add(byOrder); continue; }
                for (const r of rows) {
                    if (used.has(r) || Number(r.quantity) !== p.qty) continue;
                    if (c.token && r.token != null && String(r.token) !== c.token) continue;
                    const gap = Math.abs(new Date(r.exitTime).getTime() - at);
                    if (gap < bestGap) { best = r; bestGap = gap; }
                }
                if (best) { used.add(best); continue; }
                const exitPrice = Number(p.sell.price);
                const entryPrice = sellCost.get(p.sell) ?? p.entryPrice;
                const pnl = (exitPrice - entryPrice) * p.qty;
                // A Breeze order id starts with its placement date (YYYYMMDD...). A Day order cannot fill on a later day, so a fill booked after
                // that day (the notification only reached the books on a later one) closed on the order's own day: dated at that day's close.
                const bookedAt = new Date(p.sell.entryTime);
                let exitAt = bookedAt; let exitApprox = false;
                const od = broker === 'breeze' ? /^(\d{4})(\d{2})(\d{2})/.exec(String(p.sell.brokerOrderId ?? '')) : null;
                if (od) {
                    const placedClose = new Date(`${od[1]}-${od[2]}-${od[3]}T15:30:00+05:30`);
                    if (!isNaN(placedClose.getTime()) && placedClose.getTime() < bookedAt.getTime() - 3600_000) { exitAt = placedClose; exitApprox = true; }
                }
                const row = {
                    _id: randomUUID(), user: c.user, tsym: c.tsym, token: p.buy.token ?? p.sell.token, right: p.buy.right ?? p.sell.right, quantity: p.qty,
                    entryPrice, exitPrice, realizedPnL: pnl, entryTime: p.buy.entryTime, exitTime: exitAt, ...(exitApprox ? { exitTimeApprox: true, bookedAt } : {}),
                    strategy: p.buy.strategy ?? p.sell.strategy, broker: normalizeBrokerName(String(p.sell.broker ?? broker)) ?? broker,
                    createdAt: new Date(), repairedFromFills: true, sellOrderId: p.sell.brokerOrderId,
                    ...(p.sell.brokerOrderId ? { brokerOrderKey: orderKey(p.sell.broker ?? broker, String(p.sell.brokerOrderId)) } : {}),
                };
                await db.collection('closedTrades').insertOne(row as any);
                inserted++;
                Log.log(`[order] ALERT: closed-trade repair ${broker}: ${c.user} ${c.tsym} - the Sell of ${p.qty} @ ${exitPrice.toFixed(2)} (order ${p.sell.brokerOrderId ?? '-'}, ${new Date(p.sell.entryTime).toISOString()}) had no closed-trade row - wrote one, P&L ${pnl.toFixed(2)}${exitApprox ? ` (dated to the order's own day ${exitAt.toISOString()})` : ''}`);
                if (new Date(row.exitTime) >= OrderBookkeeping.startOfDay()) {
                    const t = new Trade();
                    t.tsym = row.tsym; t.token = row.token; t.right = row.right; t.quantity = row.quantity; t.price = row.entryPrice; t.action = 'Sell';
                    t.user = row.user; t.broker = row.broker as any; t.open = false; t.realizedPnL = pnl; t.entryTime = row.entryTime; t.exitTime = row.exitTime; t.strategy = row.strategy;
                    this.closedTrades.push(t);
                    this.userPnL.set(c.user, (this.userPnL.get(c.user) || 0) + pnl);
                }
            }
        }
        if (inserted > 0) this.notifyPositionsChanged();
        return inserted;
    }

    // One broker's end-of-day repair. Never throws.
    // skipImpliedCloses: do not book flat closes at an implied price (used by the automatic intraday re-read for a parked Sell: it may only book fills the broker
    // really reports; implied-price closes stay with the scheduled EOD sync and the user's on-demand POST /sync).
    async eodRepairBroker(broker: BrokerKey, opts: { skipImpliedCloses?: boolean } = {}): Promise<EodBrokerReport> {
        const report: EodBrokerReport = { ok: false, bookedFills: 0, bookedFlat: 0, repairedClosed: 0, mismatches: [] };
        try {
            const restored = await this.restoreOpenTradesFromMongo(); // idempotent: memory must equal Mongo before it is compared with the broker
            if (!restored.ok) { report.error = `restore from Mongo failed: ${restored.error}`; return report; }
            // Mongo-only, so it runs before (and whether or not) the broker can be read: a Sell fill that never got its closed-trade row.
            // Per-user order-id nets first: a contract whose tracked quantity differs from the broker's is attributed to the user who placed each order.
            report.attributed = await this.attributeByOrderIds(broker, report.mismatches);
            report.repairedClosed = await this.repairClosedTradesFromFills(broker, report.mismatches);
            const rows = await this.readBrokerRows(broker);
            if (!rows) {
                if (!this.trades.some((t) => t.broker === broker && Number(t.quantity) > 0)) { report.ok = true; report.skipped = 'broker not readable (no valid session?) and nothing is open on it in Mongo'; return report; }
                report.error = 'positions not readable (no valid session?) while Mongo has open lots on this broker';
                Log.log(`[order] ALERT: EOD sync ${broker}: ${report.error}`);
                return report;
            }
            // Sells made outside the platform that took the platform's lots: booked at the trade-book price BEFORE the flat-position sync, which would
            // otherwise close them at an implied price. No strategy is notified (a sync places nothing); they learn from their own reconcile.
            report.bookedFills += await this.bookForeignSellShortfall(broker, { notifyStrategies: false, graceMs: 0, confirm: false });
            const fills = await this.readBrokerFills(broker);
            if (fills) report.bookedFills += await this.bookMissingSellFills(broker, fills, rows, report.mismatches);
            else report.mismatches.push({ kind: 'unattributedFill', broker, tsym: '*', note: 'the broker trade book could not be read - closes were booked from position totals only' });
            if (!opts.skipImpliedCloses) report.bookedFlat = await this.syncExternalCloses(broker, 0); // contracts flat at the broker with no exact fill: implied price
            this.collectEodMismatches(broker, (await this.readBrokerRows(broker)) ?? rows, report.mismatches);
            await this.collectRealizedMismatches(broker, report.mismatches);
            for (const m of report.mismatches) Log.log(`[order] ALERT: EOD sync ${broker}: ${m.kind} ${m.tsym}${m.brokerQty != null ? ` broker=${m.brokerQty}` : ''}${m.mongoQty != null ? ` mongo=${m.mongoQty}` : ''}${m.note ? ' - ' + m.note : ''}`);
            report.ok = true;
        } catch (e: any) {
            report.error = e?.message ?? String(e);
            Log.log(`[order] ALERT: EOD sync ${broker} failed:`, e);
        }
        return report;
    }

    async syncExternalClosesSafe(broker: BrokerKey, minFlatMs = 0): Promise<number> {
        try {
            return await this.syncExternalCloses(broker, minFlatMs);
        } catch (e: any) {
            Log.log(`[order] syncExternalCloses(${broker}) failed (reconcile continues):`, e?.message ?? e);
            return 0;
        }
    }

    // Recovers the app-only fields (user/target/stopLoss/gttTriggerId/strategy)
    // for one broker-reported open position, from the most recent Buy fill(s)
    // in Mongo's raw `Trade` collection - one restored Trade PER distinct
    // user who holds it, not one merged Trade for the whole tsym. The broker
    // only reports one aggregate position per contract (it has no concept of
    // "app user" at all), so if two different app users both hold the same
    // contract via the same shared broker, treating it as a single position
    // would attribute the whole thing to whichever user's Buy doc is most
    // recent, silently losing the other user's tracked position - this was a
    // known, deliberately-deferred risk ("very low likelihood on this
    // single-account setup") until the multi-user-per-broker model made it a
    // real, expected scenario. Returns an empty array (logged loudly, not
    // thrown) when no matching doc exists for any user - a manual trade
    // placed outside the app, or a failed insert - so the caller can leave it
    // visibly untracked rather than guessing at its fields.
    // `broker` scopes every query here alongside tsym/user - without it, two
    // brokers holding the identical tsym+user (e.g. BulkPcrStrategy trading
    // NIFTY23450PE on both Kite and Breeze at once) would pool both
    // brokers' Mongo Buy/Sell docs into one blended restored position on
    // restart, corrupting quantity/avgPrice and losing which broker a
    // resting exit order belongs to.
    // Every fill (Buy and Sell, all users) of one contract on one broker, collapsed so each broker order id counts once for its owner, plus the users
    // who ever bought it. Shared by the restore and by the sync's "already closed in Mongo?" check, so both read a contract the same way.
    // An order id booked under several users with no ledger answer is returned as `ambiguous` (never guessed at).
    private async loadContractFills(tsym: string, broker: BrokerKey, contractTokens?: string[], alsoTsyms?: string[]): Promise<{ users: string[]; ownedFills: any[]; ambiguous?: string[] }> {
        const db = Mongo.getInstance()?.db;
        if (!db) return { users: [], ownedFills: [] };
        // 'zerodha' = rows persisted before the Kite rename (scripts/migrate-broker-names.js); a fieldless legacy doc belongs to the broker being read.
        const brokerOrLegacy = { $or: [{ broker: broker === 'kite' ? { $in: ['kite', /^\s*zerodha\s*$/i] } : broker }, { broker: { $exists: false } }] };
        // `alsoTsyms`: older spellings of the same contract (a Breeze tsym had no expiry before 2026-11-09); the token filter below keeps two
        // expiries that shared the old spelling apart.
        const tsymMatch = alsoTsyms && alsoTsyms.length > 0 ? { $in: [tsym, ...alsoTsyms] } : tsym;
        let users: string[] = await db.collection('Trade').distinct('user', { tsym: tsymMatch, action: 'Buy', ...brokerOrLegacy });
        const allTsymFills: any[] = await db.collection('Trade')
            .find({ tsym: tsymMatch, action: { $in: ['Buy', 'Sell'] }, ...brokerOrLegacy })
            .sort({ entryTime: 1 })
            .toArray();
        // One tsym can name SEVERAL contracts (a Breeze tsym has no expiry): the fills that carry one of the wanted tokens are the contract's. A fill
        // with NO token (a Sell written by a manual square-off before 2026-11-13, rows from before the token was stored) belongs to it too when no
        // fill of this tsym carries a different token (the tsym then names one contract); dropping it left a closed position open after a restart.
        let allFills = allTsymFills;
        if (contractTokens && contractTokens.length > 0) {
            const wanted = new Set(contractTokens.map(String));
            const hasToken = (f: any) => f.token != null && String(f.token) !== '';
            const byContract = allTsymFills.filter((f: any) => hasToken(f) && wanted.has(String(f.token)));
            if (byContract.length > 0) {
                const otherContract = allTsymFills.some((f: any) => hasToken(f) && !wanted.has(String(f.token)));
                allFills = otherContract ? byContract : allTsymFills;
                users = Array.from(new Set(allFills.filter((f: any) => f.action === 'Buy').map((f: any) => String(f.user))));
            }
        }
        const owners = await loadOrderOwners(Array.from(new Set(allFills.map((f: any) => f.brokerOrderId).filter(Boolean).map(String))), broker);
        const { fills: ownedFills, ambiguousOrderIds } = collapseFillsByOrderId(allFills, (id) => owners.get(id));
        if (ambiguousOrderIds.length > 0) return { users, ownedFills, ambiguous: ambiguousOrderIds };
        return { users, ownedFills };
    }

    private async restoreOpenTradesForTsym(tsym: string, brokerQuantity: number | null, brokerToken: string | undefined, broker: BrokerName, brokerView?: { avg?: unknown; ltp?: unknown }, contractTokens?: string[], alsoTsyms?: string[], state?: { ambiguous: boolean }): Promise<Trade[]> {
        const db = Mongo.getInstance()?.db;
        if (!db || !tsym) return [];

        // Every user who has ever bought this tsym on this broker - each
        // reconciled independently below (including their own last-Sell
        // boundary), so one user's Sell can no longer wrongly close the
        // boundary calculation for a *different* user's still-open position on
        // the same tsym (the previous single-query version scoped the
        // last-Sell boundary globally across all users, not per user - a
        // second latent bug this fixes at the same time).
        // `alsoTsyms`: older spellings of the same contract (a Breeze tsym had no expiry before 2026-11-09); the token filter below keeps two
        // expiries that shared the old spelling apart.
        const loaded = await this.loadContractFills(tsym, broker, contractTokens, alsoTsyms);
        if (loaded.ambiguous) {
            if (state) state.ambiguous = true;
            Log.log(`[order] loadOpenTradesFromBroker: ALERT - ${tsym} (${broker}) has broker order(s) booked under more than one user with no recorded owner (${loaded.ambiguous.join(', ')}) - restoring NOTHING for this contract, manual review required`);
            return [];
        }
        const { users, ownedFills } = loaded;

        // The plain FIFO below drops a Sell that has no Buy before it, so a user who sold first (a strategy that adopted another strategy's lots after a
        // 429 and sold them, live 2026-11-18) restores a Buy that his order ids net to zero. When the broker quantity is known and FIFO does not add up to
        // it but the per-user order-id nets (a leading Sell covered by the later Buys) do, those nets are the position (never guessed: any fill without an
        // order id, an ambiguous order, or nets that still differ from the broker keep the FIFO result and its alerts).
        let coverLots: Map<string, { doc: any; remaining: number }[]> | null = null;
        if (brokerQuantity != null && Number.isFinite(brokerQuantity) && brokerQuantity >= 0 && ownedFills.length > 0 && ownedFills.every((f: any) => f.brokerOrderId)) {
            const fillUsers = Array.from(new Set(ownedFills.map((f: any) => String(f.user))));
            const fifoSum = fillUsers.reduce((sum, u) => sum + netFifoLots<any>(ownedFills.filter((f: any) => f.user === u)).reduce((a, l) => a + l.remaining, 0), 0);
            if (fifoSum !== brokerQuantity) {
                const m = new Map<string, { doc: any; remaining: number }[]>();
                let coverSum = 0;
                for (const u of fillUsers) {
                    const open = netWithShortCover<any>(ownedFills.filter((f: any) => f.user === u)).open;
                    m.set(u, open);
                    coverSum += open.reduce((a, l) => a + l.remaining, 0);
                }
                if (coverSum === brokerQuantity) {
                    coverLots = m;
                    Log.log(`[order] loadOpenTradesFromBroker: ${tsym} (${broker}) FIFO nets to ${fifoSum} but the broker holds ${brokerQuantity}; the per-user order-id nets (a Sell before its covering Buy counted) add up to exactly ${brokerQuantity} - restoring those: ${Array.from(m).map(([u, l]) => `${u}=${l.reduce((a, x) => a + x.remaining, 0)}`).join(', ')}`);
                }
            }
        }
        // Mongo-only restore (no broker quantity to check): a user whose short round trip was already written by attributeByOrderIds (it only writes it
        // when the order-id nets added up to the broker position) is netted the same way, so a restart does not bring the phantom position back.
        const shortVerified = new Set<string>();
        if (brokerQuantity == null) {
            try {
                for (const u of await db.collection('closedTrades').distinct('user', { tsym: { $in: [tsym, ...(alsoTsyms ?? [])] }, shortFirst: true })) shortVerified.add(String(u));
            } catch (e: any) { Log.log('[order] restore: shortFirst rows not readable (plain FIFO used):', e?.message ?? e); }
        }
        const restored: Trade[] = [];
        let totalRestoredQty = 0;
        for (const user of users) {
            // A same-tsym position can close and reopen (e.g. ContinuousStrategy's
            // root-refill re-enters the identical contract right after a
            // target-hit sell) - all-time Buy docs for this tsym can therefore
            // span multiple unrelated legs. Scope to only the Buy docs after the
            // most recent Sell (if any), so a closed leg's old fills never bleed
            // into the currently-open leg's restored price/quantity.
            //
            // Deliberately NOT bounded to "today" (startOfDay()) on either query
            // below: this app carries NRML/overnight positions across multiple
            // days (ContinuousStrategy), and a position opened yesterday but
            // still open today has no Buy doc within a same-day window - fixed
            // 2026-09-03 after exactly that scenario left 3 real overnight NIFTY
            // legs untracked despite having been opened by this app the day
            // before. tsym already encodes the specific contract (strike+expiry),
            // so an unbounded search can't cross-match a different contract.
            // Net the fills FIFO: every Sell (including a PARTIAL one - a partly-sold leg is still open for the
            // rest) consumes the oldest remaining Buy lots, so what's left is the position actually still held.
            // The old "buys after the last Sell" boundary ignored partial sells and restored the full quantity.
            const userFills = ownedFills.filter((f: any) => f.user === user);
            const coversShort = !!coverLots || shortVerified.has(user);
            const lots = coverLots ? (coverLots.get(user) ?? []) : shortVerified.has(user) ? netWithShortCover<any>(userFills).open : netFifoLots<any>(userFills);
            // newest-first, same orientation the rest of this block expects; quantity = what is still held per lot
            const rows = lots.map((l) => ({ ...l.doc, quantity: l.remaining, originalQuantity: Number(l.doc.quantity) })).reverse();
            const row = rows[0];
            if (!row) continue; // this user's position on this tsym is fully closed

            // A multi-fill position (e.g. ContinuousStrategy's tryAverageLevel
            // averaging into an existing leg) has one Buy doc per fill, not one
            // per position. The price is the running weighted average over the
            // fills, as _processTradeEvent keeps it live - NOT the blend of the
            // FIFO-surviving lots (see averageCost).
            const totalQty = rows.reduce((sum, r) => sum + r.quantity, 0);
            const blendedPrice = averageCost<any>(userFills, coversShort).price;
            // The earliest surviving fill (rows is sorted newest-first) is this
            // leg's true original entry - distinct from the blended price/current
            // broker total above. See originalEntryPrice/originalEntryQuantity's
            // doc comments on Trade (model.ts) for why ContinuousStrategy.reconcile()
            // needs both.
            const firstFill = rows[rows.length - 1];
            const trade = new Trade();
            trade.tsym = tsym;
            // Prefer the common/ANT-native token already recorded on the Mongo doc
            // (trade.token is always ANT-native since the 2026-08-27 fix - see
            // ToDo.md) over the broker's own token, which may use a different
            // scheme (e.g. Kite's instrument_token).
            trade.token = row.token ?? brokerToken ?? '';
            trade.right = row.right ?? (/PE$/i.test(row.tsym ?? '') ? PUT : /CE$/i.test(row.tsym ?? '') ? CALL : undefined);
            trade.quantity = totalQty; // this user's own portion, not the broker's aggregate total
            trade.price = blendedPrice;
            // The broker's last price, not the cost: nothing refreshes lastTradePrice for a row restored here until a tick arrives (and
            // none arrives while its strategy is disabled), so seeding it with the cost made every stop and P&L read "flat" (live
            // 2026-10-29: restored puts showed no loss while the market was 15 points under them).
            const brokerLtp = Number(brokerView?.ltp);
            trade.lastTradePrice = brokerLtp > 0 ? brokerLtp : blendedPrice;
            trade.originalEntryPrice = firstFill.price;
            trade.originalEntryQuantity = firstFill.originalQuantity ?? firstFill.quantity;
            trade.action = 'Buy';
            trade.status = 'COMPLETE';
            trade.user = user;
            trade.broker = broker;
            trade.open = true;
            // An old row may hold an off-tick level (averaged price + points): put it on the tick (target up, stop to nearest).
            trade.targetPrice = row.targetPrice != null ? ceilToTick(row.targetPrice) : row.targetPrice;
            trade.stopLossPrice = row.stopLossPrice != null ? roundToTick(row.stopLossPrice) : row.stopLossPrice;
            this.capRestoredStop(trade);
            // Every surviving lot may carry its own GTT (separate buys): keep them ALL so each is released on the exit, not just the newest lot's.
            const gttIds = Array.from(new Set(rows.flatMap((r: any) => [r.gttTriggerId, ...(r.extraGttTriggerIds ?? [])]).filter((g: any) => g != null)));
            trade.gttTriggerId = row.gttTriggerId ?? (gttIds[0] as any);
            const extraGtts = gttIds.filter((g: any) => g !== trade.gttTriggerId);
            if (extraGtts.length > 0) trade.extraGttTriggerIds = extraGtts as number[];
            trade.antOrderNo = row.antOrderNo;
            trade.product = row.product;
            trade.prismCoverOrderNo = row.prismCoverOrderNo;
            trade.strategy = row.strategy;
            trade.entryTime = firstFill.entryTime ?? row.entryTime; // the position's earliest surviving lot, not the newest

            restored.push(trade);
            totalRestoredQty += totalQty;
        }

        // Mongo-only restore (restoreOpenTradesFromMongo, brokerQuantity === null): the FIFO net IS the position, there is no broker quantity or
        // average to cross-check against, cap at or compare with.
        if (brokerQuantity == null) return restored;

        // Cost cross-check. The cost above is a FIFO net of Mongo buys and sells, which assumes exits consume the oldest lots; when an
        // exit sold the newest lot instead (a restart-orphaned older lot, live 2026-10-29: puts bought near 105-108 restored at 91) the
        // surviving lot gets the wrong cost and every stop and P&L built on it is wrong. The broker's own average is a different
        // blend, but it is independent of that assumption: when the two differ by more than 5%, say so and use the HIGHER of the two
        // (the cautious one for a long's loss stop). Only for a single owner - the broker average spans every owner's lots.
        const brokerAvg = Number(brokerView?.avg);
        // Only when this owner holds the broker's WHOLE position: if the broker holds more (another strategy's lots on the same contract), its
        // average blends their fills and says nothing about this owner's cost (2026-11-02: 85.85 FIFO vs 73.44 broker average, a false alert).
        if (restored.length === 1 && totalRestoredQty === brokerQuantity && brokerAvg > 0 && Math.abs(restored[0].price - brokerAvg) / brokerAvg > 0.05) {
            const fifoCost = restored[0].price;
            const used = Math.max(fifoCost, brokerAvg);
            Log.log(`[order] loadOpenTradesFromBroker: ALERT - ${tsym} (${broker}) cost basis uncertain: Mongo FIFO says ${fifoCost.toFixed(2)}, broker average ${brokerAvg.toFixed(2)} - using ${used.toFixed(2)}; stops and realized P&L for this position are measured from it`);
            restored[0].price = used;
        }

        if (totalRestoredQty > brokerQuantity) {
            if (!(brokerQuantity > 0)) {
                Log.log(`[order] loadOpenTradesFromBroker: ALERT - ${tsym} (${broker}) broker quantity is ${brokerQuantity} (not a long position) but Mongo restores ${totalRestoredQty} - restoring NOTHING, manual review required`);
                return [];
            }
            if (restored.length > 1) {
                // Several owners and the missing exit cannot be attributed to any one of them: guessing would size one user's exits
                // from another's lots. Restore nothing and leave it for review.
                Log.log(`[order] loadOpenTradesFromBroker: ALERT - ${tsym} (${broker}) restores to ${totalRestoredQty} across ${restored.length} users but the broker holds only ${brokerQuantity} - restoring NOTHING for this contract, manual review required`);
                return [];
            }
            // One owner, more restored than the broker holds (typically a Sell fill doc that never reached Mongo, or an exit made
            // outside this system). The broker is ground truth: cap at what it holds, so exits are never sized past the real
            // position, but keep the position monitored rather than leaving real exposure with no stop or target.
            Log.log(`[order] loadOpenTradesFromBroker: ALERT - ${tsym} (${broker}) restores to ${totalRestoredQty} but the broker holds only ${brokerQuantity} - capping at the broker quantity, manual review required`);
            restored[0].quantity = brokerQuantity;
            totalRestoredQty = brokerQuantity;
        }
        if (restored.length === 0) {
            Log.log(`[order] loadOpenTradesFromBroker: WARNING - broker reports an open position on ${tsym} (qty=${brokerQuantity}) with no matching Mongo Buy doc for any user - leaving untracked`);
        } else if (totalRestoredQty !== brokerQuantity) {
            Log.log(`[order] loadOpenTradesFromBroker: WARNING - broker reports ${brokerQuantity} total on ${tsym} but Mongo reconciliation across ${restored.length} user(s) totals ${totalRestoredQty} - broker is ground truth for aggregate size, but the per-user split above may be stale/wrong`);
        }

        return restored;
    }

    // Additive, purpose-built realized-P&L ledger - distinct from the raw
    // per-fill insert in _processTradeEvent (that's a fill log, this is one
    // row per closed position, with entry/exit timestamps). Feeds payout
    // history and drawdown-breach explanations (see src/payout.ts). Never
    // let a Mongo hiccup block live bookkeeping - the row is held in
    // unpersistedClosed until its write is confirmed, and the breach check
    // counts it from there, so the write is never awaited on the fill path.
    private unpersistedClosed = new Map<string, { user: string; realizedPnL: number; exitTime: Date; row: Record<string, any>; attempts: number; inFlight: boolean }>();

    // Never throws: a failure here must not reject the fill handler after
    // position state has already changed.
    // `closer` = the Sell fill that closed it (its order id is written as sellOrderId with the composite brokerOrderKey, so a closed-trade row is traceable to
    // the exact (broker, order); a short cover has no sell id).
    private async persistClosedTrade(trade: Trade, user: string, exitPrice: number, closer?: Trade): Promise<boolean> {
        if (trade.broker === 'paper') { savePaperClosedTrade({ ...trade, user }); return true; } // its own collection, never the real ledger
        const id = randomUUID();
        const row = {
            _id: id,
            user,
            tsym: trade.tsym,
            token: trade.token,
            right: trade.right,
            quantity: trade.quantity,
            entryPrice: trade.price,
            exitPrice,
            realizedPnL: trade.realizedPnL,
            entryTime: trade.entryTime,
            exitTime: trade.exitTime,
            strategy: trade.strategy,
            broker: trade.broker,
            createdAt: new Date(),
            ...(closer?.action === 'Sell' && closer.brokerOrderId ? { sellOrderId: String(closer.brokerOrderId), brokerOrderKey: orderKey(closer.broker ?? trade.broker, String(closer.brokerOrderId)) } : {}),
        };
        this.unpersistedClosed.set(id, { user, realizedPnL: trade.realizedPnL || 0, exitTime: trade.exitTime, row, attempts: 0, inFlight: false });
        this.ensureClosedRowFlushTimer();
        return this.writeClosedRow(id);
    }

    // Writes one held row. The _id makes this idempotent: a duplicate-key error
    // means an earlier attempt (e.g. one that outlived a timeout) already landed.
    // Never more than one insert in flight per row (a flush and the immediate write
    // would otherwise both send it). A timed-out insert stays in flight until it
    // settles - and clears the row itself if it lands late - and is still safe to
    // retry because _id is unique.
    private async writeClosedRow(id: string): Promise<boolean> {
        const entry = this.unpersistedClosed.get(id);
        if (!entry || entry.inFlight) return !entry;
        try {
            const col = Mongo.getInstance()?.db?.collection('closedTrades');
            if (!col) return false;
            entry.inFlight = true;
            // Promise.resolve().then turns a synchronous throw from insertOne into a rejection,
            // so the settled chain below always runs and clears inFlight.
            const settled = Promise.resolve().then(() => col.insertOne(entry.row)).then(
                () => ({ ok: true as const }),
                (error: any) => ({ ok: false as const, error }),
            ).then((outcome) => {
                entry.inFlight = false;
                // Only a duplicate on _id means this row already landed; a duplicate on any other unique index is a real failure.
                const keys = Object.keys((outcome as any).error?.keyPattern ?? (outcome as any).error?.keyValue ?? {});
                const landed = outcome.ok || ((outcome as any).error?.code === 11000 && keys.length === 1 && keys[0] === '_id');
                if (landed) {
                    this.recentlyLanded.set(id, { user: entry.user, realizedPnL: entry.realizedPnL, exitTime: entry.exitTime, at: Date.now() });
                    this.unpersistedClosed.delete(id);
                }
                return { ...outcome, landed };
            });
            const outcome = await withFallbackTimeout(settled, LEDGER_TIMEOUT_MS, null, 'closedTrades write');
            if (outcome === null) return false; // still in flight - settled by its own promise
            if (outcome.landed) return true;
            entry.attempts += 1;
            const error = (outcome as any).error;
            if (entry.attempts % CLOSED_ROW_ERROR_LOG_EVERY === 0) {
                Log.log('[order] ERROR closedTrade for', entry.user, `still failing after ${entry.attempts} attempts - kept in memory and retried:`, error);
            } else {
                Log.log('[order] Failed to persist closedTrade for', entry.user, '- will retry:', error);
            }
            return false;
        } catch (e) {
            entry.inFlight = false;
            Log.log('[order] closedTrade write threw for', entry.user, '- will retry:', e);
            return false;
        }
    }

    // A held row must keep being retried even when no further fill (and so no flush) happens.
    // Started on the first held row; stops itself once nothing is held.
    private recentlyLanded = new Map<string, { user: string; realizedPnL: number; exitTime: Date; at: number }>();
    private closedRowFlushTimer: ReturnType<typeof setInterval> | undefined;
    private ensureClosedRowFlushTimer(): void {
        if (this.closedRowFlushTimer) return;
        this.closedRowFlushTimer = setInterval(() => {
            if (this.unpersistedClosed.size === 0) {
                clearInterval(this.closedRowFlushTimer);
                this.closedRowFlushTimer = undefined;
                return;
            }
            this.flushUnpersistedClosed().catch((e) => Log.log('[order] periodic flush of held closedTrades failed:', e));
        }, CLOSED_ROW_FLUSH_INTERVAL_MS);
        this.closedRowFlushTimer.unref?.();
    }

    private async flushUnpersistedClosed(): Promise<void> {
        for (const id of [...this.unpersistedClosed.keys()]) await this.writeClosedRow(id);
    }

    // Waits (bounded) until the fire-and-forget raw fill inserts and held closedTrades rows are in Mongo. The SIGTERM handlers call it before
    // exiting: a stop right after a fill (the trader stopped the processes 40 s after a manual close) must not lose the Sell doc, or the next
    // start's restore brings the position back as open.
    async drainPendingWrites(maxMs = 3500): Promise<void> {
        const deadline = new Promise<void>((r) => setTimeout(r, maxMs));
        const work = (async () => {
            while (this.pendingFillInserts.size > 0) await Promise.all([...this.pendingFillInserts.values()].map((p) => Promise.resolve(p).catch(() => undefined)));
            await this.flushUnpersistedClosed().catch(() => undefined);
        })();
        await Promise.race([work, deadline]);
    }

    // Called after kiteExecutor.setTargetStopLoss (or the Prism-routed
    // equivalent, if ever added) mutates a trade's target/SL fields in place -
    // matches Monitor.setTargetStopLoss's old myEmitter.emit('position', ...).
    notifyTargetStopLossChanged() {
        this.notifyPositionsChanged();
    }
}

const bookkeepingInstance = new OrderBookkeeping();
setOwnerHoldingsLookup((b, t, u) => bookkeepingInstance.ownerHoldings(b, t, u));
export default bookkeepingInstance;
