import '../util/tz'; // pin TZ=Asia/Kolkata before any other module reads the clock
import { ownSocketTracker } from '../ipc/ownSocket';
import net from 'net';
import fs from 'fs';
import Log from '../util/Log';
import AntContractMaster from '../ant/AntContractMaster';
import Mongo from '../tools/mongo';
import { readJsonLines, writeJsonLine } from '../ipc/jsonLines';
import { STRATEGIES_SOCKET_PATH, StrategiesRequest, StrategiesResponse } from '../ipc/strategiesProtocol';
import strategies from '../strategy/strategies';
import type { Strategy } from '../strategy/strategy';
import OrderClient from './strategies/OrderClient';
import { DataLink } from '../ipc/DataLink';
import { registerTrade, unregisterTrade, optionTickTargets, deliverOptionTick, holdExternal, releaseExternal } from './strategies/tokenRouter';
import * as niftyQuoteHistory from './strategies/niftyQuoteHistory';
import * as niftyStatsBuilder from './strategies/niftyStatsBuilder';
import { FutQuote, NiftyQuote, OptionQuote, SensexQuote, Trade } from '../model/model';
import { FeedSource, DEFAULT_FEED_SOURCE, BROKER_TO_FEED_SOURCE } from '../ipc/feedSource';
import { OrderCancelledNotification } from '../ipc/orderProtocol';
import { exchangeForTsym } from '../util/underlyings';
import { shouldPokeEod } from '../util/eodClose';
import { startGlobalMaxProfitMonitor } from './strategies/globalMaxProfit';
import { startCombinedMaxProfitMonitor } from './strategies/combinedMaxProfit';
import { startCombinedMaxLossMonitor } from './strategies/combinedMaxLoss';
import { recordTick } from './strategies/markPrice';

// Entry point for the `strategies` process. No Prism/Kite dependency at all -
// ticks arrive over the DataLink socket from `data`, orders go out
// over OrderClient's IPC socket to `order`, fills come back the same way. This is
// the process meant to be killed and respawned on every strategy code change,
// without ever touching `data`'s or `order`'s live broker connections.

// Net open quantity per (userId, feed, token), built from this process's own fill stream. A position can be
// opened in several chunks (and sold the same way); a Sell fill for ONE chunk must not drop the token's
// subscription while the other chunks are still held, or their exit/stop logic goes blind. The strategy
// stays registered until the running net hits zero. The net comes from the order process with every fill (FillNotification.openQuantity,
// computed after the fill is booked), so it is right for a position held from before a restart too; only a fill without it (an older
// order process) falls back to counting this process's own fill stream.
const openQty = new Map<string, number>();
const openQtyExchange = new Map<string, 'NFO' | 'BFO'>();
import { isDuplicateFill } from './strategies/duplicateFill';
// A reset strategy abandons its positions' bookkeeping: drop the net quantities and trade-holder registrations.
function clearOpenQtyFor(strategy: { userId?: string }): void {
    for (const key of Array.from(openQty.keys())) {
        const [uid, feed, token] = key.split('|');
        if (uid !== strategy.userId) continue;
        const owner = strategies.getByUserId(uid);
        if (owner) unregisterTrade(token, owner, feed === 'default' ? undefined : (feed as FeedSource), openQtyExchange.get(key));
        openQty.delete(key);
        openQtyExchange.delete(key);
    }
}

async function onFill(userId: string, raw: any, openQuantity?: number) {
    const trade = Object.assign(new Trade(), raw) as Trade;
    const strategy = strategies.getByUserId(userId);
    if (!strategy) {
        Log.log('[strategies] Fill for unknown strategy userId:', userId);
        return;
    }
    // A disabled strategy takes no action at all: it is not told about fills, so it cannot refill, re-buy, re-place an exit or
    // update leg state. (Fills are still booked by the order process.) Enabling it again reconciles a strategy with reconcilesOnEnable;
    // for the others POST /reconcile picks positions back up.
    if (!strategy.receivesEvents()) {
        Log.log(`[strategies] ${userId} is disabled (or outside the trading window) - fill for ${raw?.tsym} not delivered`);
        // The strategy's leg state is now stale (its sell is booked, its legs still open). Reconcile against the broker at once - it places no
        // order - so the next tick sees the real open legs (SimpleContinuousStrategy hedges an unhedged leg on a tick, see legTick).
        if (strategy.reconcilesOnEnable) void enqueueFifo(`fill:${userId}`, () => reconcileStrategy(strategy));
        return;
    }
    // The fill's own broker decides the feed its token belongs to; the strategy's config `broker:`
    // key is only a fallback for untagged fills (a BulkPcr ANT pair under `broker: breeze` would
    // otherwise subscribe an ANT token on the Breeze feed).
    const feed = strategy.legTokenFeed ?? (trade.broker ? BROKER_TO_FEED_SOURCE[trade.broker] : undefined);
    // SENSEX (BFO) tsym -> 'BFO', same convention BulkPcrStrategy already uses
    // for its own BulkPcr square-off/reconcile calls - found on review: without
    // this, a held BFO token's subscription here would default to NFO and
    // never receive a tick back from AliceBlue.
    const exchange: 'NFO' | 'BFO' = exchangeForTsym(trade.tsym);
    if (isDuplicateFill(trade)) {
        Log.log(`[strategies] Ignoring duplicate fill delivery for order ${trade.brokerOrderId} (${trade.action} ${trade.quantity} ${trade.tsym})`);
        return;
    }
    const qtyKey = `${userId}|${feed ?? 'default'}|${trade.token}`;
    const fillQty = Number.isFinite(Number(trade.quantity)) && Number(trade.quantity) > 0 ? Number(trade.quantity) : 0;
    // The order process's own net (after this fill was booked) is authoritative: it already covers a position held from before a
    // restart and fills this process never saw. Without it (an older order process) count this process's fill stream.
    let reportedNet = Number.isFinite(openQuantity) && (openQuantity as number) >= 0 ? (openQuantity as number) : undefined;
    // No net from the order process (an older build) and none tracked here (a position held from before this process started): ask
    // the order process for its open trades rather than guess - the same sum it would have sent (token on the same feed).
    if (reportedNet === undefined && trade.token && !openQty.has(qtyKey)) {
        try {
            let timer: NodeJS.Timeout | undefined;
            const open: any[] = await Promise.race([
                OrderClient.getInstance().getOpenTrades(userId),
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), 5_000); }),
            ]).finally(() => clearTimeout(timer));
            // Same feed matching as the order process's own net (orderProcess.ts onFill): an untagged row or fill counts as kite.
            const feedOf = (broker?: string) => BROKER_TO_FEED_SOURCE[broker ?? 'kite'];
            reportedNet = open.filter((t) => t?.token === trade.token && feedOf(t.broker) === feedOf(trade.broker)).reduce((sum, t) => sum + Math.max(0, Number(t.quantity) || 0), 0);
        } catch (e) {
            Log.log(`[strategies] Could not read open trades for ${userId} to size ${trade.tsym}'s net quantity:`, e);
        }
    }
    if (trade.action === 'Buy' && trade.token) {
        openQty.set(qtyKey, reportedNet ?? (openQty.get(qtyKey) ?? 0) + fillQty);
        openQtyExchange.set(qtyKey, exchange);
        registerTrade(trade.token, strategy, feed, exchange);
    } else if (trade.action === 'Sell' && trade.token) {
        // Still unknown (the order process unreachable too): keep the subscription - a lingering one is cleaned up by a strategy
        // reset, a dropped one blinds the remaining chunks' exits.
        const unknownNet = reportedNet === undefined && !openQty.has(qtyKey);
        const remaining = reportedNet ?? (openQty.get(qtyKey) ?? 0) - fillQty;
        if (unknownNet) {
            Log.log(`[strategies] Sell fill for ${trade.tsym} with no known net quantity - keeping the tick subscription`);
        } else if (remaining > 0) {
            openQty.set(qtyKey, remaining);
        } else {
            openQty.delete(qtyKey);
            openQtyExchange.delete(qtyKey);
            unregisterTrade(trade.token, strategy, feed, exchange);
        }
    }
    // A strategy that books a sell at once and runs its follow-up (a hedge buy) detached keeps this user's fill queue moving (SimpleContinuousStrategy.onFillBooked).
    const booked = (strategy as any).onFillBooked as ((t: Trade) => Promise<void>) | undefined;
    if (booked) await booked.call(strategy, trade); else await strategy.updateTrade(trade);
}

async function onOrderCancelled(userId: string, notification: OrderCancelledNotification) {
    const strategy = strategies.getByUserId(userId);
    if (!strategy) {
        Log.log('[strategies] Order cancelled for unknown strategy userId:', userId);
        return;
    }
    if (!strategy.receivesEvents()) {
        Log.log(`[strategies] ${userId} is disabled (or outside the trading window) - order cancellation not delivered`);
        return;
    }
    if (strategy.onOrderCancelled) {
        await strategy.onOrderCancelled(notification);
    }
}

// A fill of one strategy, after every earlier fill of that strategy. Exported with onTick / startEodClock for the backtest, which delivers its
// recorded ticks and simulated fills through this same code.
export function deliverFill(userId: string, trade: any, openQuantity?: number): void {
    void enqueueFifo(`fill:${userId}`, () => onFill(userId, trade, openQuantity));
}

// A strategy's reconcile() restores its own state from the order process's open trades. It runs once at startup (startupReconcile, after the
// order process restored them from Mongo) and on request (POST /reconcile); always inside OrderClient.withNoOrders, so it places no order.
// Concurrent requests share the run that is in flight; once it finishes a later request runs again.
let reconcileInFlight: Promise<void> | null = null;

function runReconcile(onlyUnloaded = false): Promise<void> {
    if (!reconcileInFlight) {
        reconcileInFlight = reconcileStrategies(onlyUnloaded).finally(() => { reconcileInFlight = null; });
    }
    return reconcileInFlight;
}

async function reconcileStrategies(onlyUnloaded = false): Promise<void> {
    // Only a handful of strategies implement reconcile() today (ContinuousStrategy,
    // BulkPcrStrategy, SupportResistanceStrategy, HourlyStrategy) - optional-chained
    // since other strategies don't need it, and each call
    // is independently try/caught so one strategy's reconcile failure can't
    // block the others (reconcile() itself already fails closed internally -
    // see ContinuousStrategy.reconcile).
    for (const strategy of strategies.getList()) {
        if (onlyUnloaded && strategy.stateLoaded) continue; // a retry pass touches only the strategies whose reconcile failed
        // Runs for disabled strategies too: reconcile restores state. A strategy that would place an order while reconciling (BulkPcr's
        // exit re-placement and lockout close) checks `enabled` itself.
        await reconcileStrategy(strategy);
    }
    Log.log(`[strategies] Reconciled - ${strategies.getList().length} strategies.`);
}

// One strategy's reconcile; two of the same strategy (a run over all of them and a re-enable) never overlap. Never rejects: a failure is logged
// and leaves the strategy unloaded.
const strategyReconciles = new WeakMap<object, Promise<void>>();
function reconcileStrategy(strategy: Strategy): Promise<void> {
    const run = (strategyReconciles.get(strategy) ?? Promise.resolve()).then(async () => {
        try {
            // No order of any kind may go out from a reconcile (OrderClient.withNoOrders refuses it and logs RECONCILE-NO-ORDERS).
            await OrderClient.withNoOrders(`reconcile ${strategy.userId}`, async () => { await (strategy as any).reconcile?.(); });
            strategy.stateLoaded = true;
        } catch (e) {
            Log.log(`[strategies] ALERT: reconcile() failed for ${strategy.userId} - it receives no ticks or fills until a reconcile succeeds:`, e);
        }
    });
    strategyReconciles.set(strategy, run);
    return run;
}

// A strategy enabled again was told of no fill while disabled: its reconcile books the platform's own sells it missed (placing nothing) before it
// receives ticks or fills. Retried like the startup restore while it fails.
async function reconcileReenabled(strategy: Strategy): Promise<void> {
    Log.log(`[strategies] ${strategy.userId} enabled again - reconciling (no order) before it receives ticks or fills`);
    for (let attempt = 1; attempt <= 10; attempt++) {
        await reconcileStrategy(strategy);
        if (strategy.stateLoaded) return;
        await new Promise((r) => setTimeout(r, STARTUP_RECONCILE_IPC_RETRY_MS * attempt));
    }
    Log.log(`[strategies] ALERT: ${strategy.userId} was enabled again but its reconcile keeps failing - it receives nothing until POST /reconcile succeeds`);
}

// Brings every strategy to a loaded state once, at startup. User's design (2026-11-11): a restart does not read any broker and needs no login.
// The order process restores its open trades from Mongo alone ('restoreFromMongo'; Mongo is kept equal to the brokers by the end-of-day sync and
// `npm run sync`), then every strategy's reconcile() rebuilds its own state from them - inside OrderClient.withNoOrders, so it places nothing.
// Fails closed: while Mongo (or the order process) is not reachable no strategy is marked loaded and none receives a tick; the retry only covers the
// order process's socket or Mongo not being up yet (the processes start together).
const STARTUP_RECONCILE_IPC_RETRY_MS = 2_000;
const STARTUP_RECONCILE_IPC_ATTEMPTS = 30;

async function startupReconcile(): Promise<void> {
    for (let attempt = 1; attempt <= STARTUP_RECONCILE_IPC_ATTEMPTS; attempt++) {
        if (strategies.getList().every((s) => s.stateLoaded)) return; // a manual POST /reconcile got there first
        try {
            const restored = await OrderClient.getInstance().restoreFromMongo();
            if (!restored.ok) throw new Error(restored.error ?? 'the restore from Mongo did not complete');
            await runReconcile();
            // A strategy whose reconcile() threw stays unloaded (no ticks, fills or cancellations): retry just those, bounded.
            for (let retry = 1; retry <= 10 && strategies.getList().some((s) => !s.stateLoaded); retry++) {
                await new Promise((r) => setTimeout(r, STARTUP_RECONCILE_IPC_RETRY_MS * retry));
                await runReconcile(true);
            }
            const pending = strategies.getList().filter((s) => !s.stateLoaded);
            if (pending.length > 0) Log.log(`[strategies] ALERT: startup restore left ${pending.map((s) => s.userId).join(', ')} unloaded - they receive nothing until POST /reconcile succeeds`);
            else Log.log('[strategies] Startup restore complete (from Mongo, no broker read) - ticks and fills are now delivered');
            return;
        } catch (e) {
            if (attempt === STARTUP_RECONCILE_IPC_ATTEMPTS) {
                Log.log('[strategies] ALERT: startup restore could not complete (order process / Mongo not reachable) - no strategy receives ticks; fix it and restart or POST /reconcile:', e);
                return;
            }
            await new Promise((r) => setTimeout(r, STARTUP_RECONCILE_IPC_RETRY_MS));
        }
    }
}

// One strategy throwing on a tick must not starve the strategies after it (including ones managing live exits).
async function isolate(strategy: { userId?: string; getClassName(): string }, what: string, fn: () => Promise<unknown>): Promise<void> {
    try {
        await fn();
    } catch (e) {
        Log.log(`[strategies] ${strategy.getClassName()}${strategy.userId ? ':' + strategy.userId : ''} ${what} threw (other strategies unaffected):`, e);
    }
}

// Ticks and fills arrive as fire-and-forget callbacks; without ordering, tick N+1 could start (and a later
// fill could be applied) while tick N / the earlier fill is still awaiting inside a strategy. These helpers
// keep per-key FIFO order: every nifty/sensex tick, and every fill/cancel of one strategy, runs strictly
// after the previous one. Option ticks use latest-wins per token instead (a full quote supersedes the
// previous one), so a slow strategy can never build an unbounded backlog of stale prices in front of an exit.
const fifoChains = new Map<string, Promise<void>>();
function enqueueFifo(key: string, job: () => Promise<void>): Promise<void> {
    const prev = fifoChains.get(key) ?? Promise.resolve();
    const next = prev.then(job, job).catch((e) => Log.log(`[strategies] ${key} handler failed:`, e));
    fifoChains.set(key, next);
    next.then(() => { if (fifoChains.get(key) === next) fifoChains.delete(key); });
    return next;
}

// Index (nifty/sensex) ticks, latest-wins per strategy like option ticks: a strategy blocked on a 90s broker call used to replay ~90
// stale ticks afterwards (stale entries, late EOD/stop). The queued quote is replaced by the newest; stats updates are discrete
// events (old -> new) so those are all kept, in order.
const indexSlots = new Map<string, { running: boolean; quote: any; stats: any[] }>();
function enqueueLatestIndex(key: string, quote: any, statsUpdate: any, job: (quote: any, stats: any[]) => Promise<void>): void {
    let slot = indexSlots.get(key);
    if (slot?.running) {
        slot.quote = quote;
        if (statsUpdate) slot.stats.push(statsUpdate);
        return;
    }
    const s = { running: true, quote, stats: statsUpdate ? [statsUpdate] : [] };
    indexSlots.set(key, s);
    (async () => {
        while (s.quote) {
            const q = s.quote;
            const stats = s.stats;
            s.quote = null;
            s.stats = [];
            try { await job(q, stats); } catch (e) { Log.log(`[strategies] index tick ${key} failed:`, e); }
        }
        indexSlots.delete(key);
    })();
}

const optionSlots = new Map<string, { running: boolean; pending: OptionQuote | null }>();
// Depth-feed ticks are sparse partial updates (e.g. tbq/tsq without lp): when a queued quote is superseded, its defined
// fields are carried into the newer one (newer wins) so data later ticks do not repeat is not lost.
function mergeQuotes(dropped: OptionQuote, newer: OptionQuote): OptionQuote {
    const merged = Object.assign(new OptionQuote(), newer);
    for (const [k, v] of Object.entries(dropped)) {
        if (v !== undefined && v !== null && (merged as any)[k] === undefined) (merged as any)[k] = v;
    }
    return merged;
}
function enqueueLatest(key: string, quote: OptionQuote, job: (q: OptionQuote) => Promise<void>): void {
    let slot = optionSlots.get(key);
    if (!slot) { slot = { running: false, pending: null }; optionSlots.set(key, slot); }
    if (slot.running) { slot.pending = slot.pending ? mergeQuotes(slot.pending, quote) : quote; return; }
    slot.running = true;
    const s = slot;
    (async () => {
        let next: OptionQuote | null = quote;
        while (next) {
            try { await job(next); } catch (e) { Log.log(`[strategies] option tick ${key} failed:`, e); }
            next = s.pending;
            s.pending = null;
        }
        s.running = false;
        optionSlots.delete(key);
    })();
}

let lastNiftyQuote: NiftyQuote | undefined;
let lastNiftyTickMs = 0;

function dispatchNifty(quote: NiftyQuote, statsUpdate?: any): void {
    // One latest-wins slot per strategy: a strategy stuck awaiting a broker call only coalesces its own ticks, not everyone's.
    for (const strategy of strategies.getList()) {
        enqueueLatestIndex(`tick:nifty:${strategy.getClassName()}:${strategy.userId}`, quote, statsUpdate, async (q, statsList) => {
            if (!strategy.receivesEvents()) return;
            for (const u of statsList) {
                await isolate(strategy, 'receive', () => strategy.receive(u.oldStats, u.newStats));
            }
            await isolate(strategy, 'processNiftyQuote', () => strategy.processNiftyQuote(q));
        });
    }
}

// Clock-driven EOD fallback: once settings.eodCloseTime is due, the strategies' EOD close runs from Nifty ticks, and the feed may have
// stopped at the closing second (2026-11-18: 15:30 close, no tick after 15:29:59). While the EOD event window is open and no real tick
// arrived for 2s, the last Nifty quote is re-delivered (stats are not replayed). The strategies' EOD close is idempotent and retried
// from ticks anyway; a disabled strategy is skipped by receivesEvents().
export function startEodClock(): void {
    setInterval(() => {
        try {
            if (lastNiftyQuote && shouldPokeEod(lastNiftyTickMs)) dispatchNifty(lastNiftyQuote);
        } catch (e) { Log.log('[strategies] EOD clock poke failed:', e); }
    }, 1000).unref?.();
}

let feedDown = false;

export async function onTick(tick: any) {
    if (feedDown && tick.type) {
        feedDown = false;
        Log.log('[strategies] the data feed is delivering ticks again');
    }
    if (tick.type === 'nifty') {
        const quote = Object.assign(new NiftyQuote(), tick.quote) as NiftyQuote;
        // A zero/NaN price must not reach the history, candle builder, stats or any strategy.
        if (!(Number.isFinite(quote.ltp) && quote.ltp > 0)) return;
        niftyQuoteHistory.record(quote);
        const statsUpdate = niftyStatsBuilder.record(quote.ltp, parseInt(quote.ltt as any));
        lastNiftyQuote = quote;
        lastNiftyTickMs = Date.now();
        dispatchNifty(quote, statsUpdate);
    } else if (tick.type === 'sensex') {
        const quote = Object.assign(new SensexQuote(), tick.quote) as SensexQuote;
        for (const strategy of strategies.getList()) {
            enqueueLatestIndex(`tick:sensex:${strategy.getClassName()}:${strategy.userId}`, quote, undefined, async (q) => {
                if (strategy.receivesEvents()) await isolate(strategy, 'processSensexQuote', () => strategy.processSensexQuote(q));
            });
        }
    } else if (tick.type === 'fut') {
        const quote = Object.assign(new FutQuote(), tick.quote) as FutQuote;
        for (const strategy of strategies.getList()) {
            if (!strategy.wantsFutQuotes()) continue;
            enqueueLatestIndex(`tick:fut:${strategy.getClassName()}:${strategy.userId}`, quote, undefined, async (q) => {
                if (strategy.receivesEvents()) await isolate(strategy, 'processFutQuote', () => strategy.processFutQuote(q));
            });
        }
    } else if (tick.type === 'option') {
        const quote = Object.assign(new OptionQuote(), tick.quote) as OptionQuote;
        const source = (tick.source ?? DEFAULT_FEED_SOURCE) as FeedSource;
        recordTick(source, quote.token, quote.ltp); // the profit monitors value open positions from this (markPrice.ts)
        // One latest-wins slot per (feed, token, strategy): a strategy awaiting a broker call only coalesces its own ticks.
        for (const strategy of optionTickTargets(source, quote.token)) {
            enqueueLatest(`${source}:${quote.token}:${strategy.getClassName()}:${strategy.userId}`, quote, (q) => deliverOptionTick(strategy, q));
        }
    }
}

async function handleStrategiesRequest(req: StrategiesRequest): Promise<StrategiesResponse> {
    try {
        switch (req.type) {
            case 'stats':
                return { kind: 'response', id: req.id, ok: true, result: strategies.getList().map((s) => s.getStats()) };

            case 'list':
                return {
                    kind: 'response',
                    id: req.id,
                    ok: true,
                    result: strategies.getList().map((s) => ({ type: s.getClassName(), userId: s.userId, enabled: s.enabled })),
                };

            case 'reset': {
                // userId (optional) narrows the reset to one instance: several strategies share a type (BulkPcr-NIFTY / BulkPcr-SENSEX).
                const matched = strategies.getList().filter((s) => s.getClassName() === req.payload.type && (!req.payload.userId || s.userId === req.payload.userId));
                matched.forEach((s) => { s.reset({ clearPnl: req.payload.clearPnl === true }); clearOpenQtyFor(s); });
                return { kind: 'response', id: req.id, ok: true, result: { type: req.payload.type, reset: matched.length, userIds: matched.map((s) => s.userId) } };
            }


            // Demo-mode support: fires a real subscribe/unsubscribe command for
            // an arbitrary token on request, with no ref-counting against
            // watchToken/registerTrade - a demo request isn't a Strategy, and
            // a stray duplicate/early (un)subscribe here is harmless.
            // Ref-counted through the token router (an external hold), so an unsubscribe here can never cut off a token that a live
            // strategy or open position is still using.
            case 'subscribeToken':
                holdExternal(req.payload.token);
                return { kind: 'response', id: req.id, ok: true, result: null };

            case 'unsubscribeToken':
                releaseExternal(req.payload.token);
                return { kind: 'response', id: req.id, ok: true, result: null };

            // Live config-reload, called from server.ts's POST /config after every
            // save - see Strategies.syncFromConfig's own comment for why this is
            // safe to call unconditionally (doesn't touch live position state).
            case 'syncFromConfig':
                strategies.syncFromConfig();
                return { kind: 'response', id: req.id, ok: true, result: null };

            // Explicit reconcile - POST /reconcile in server.ts sends this only
            // after `order`'s broker-position reconcile has succeeded, since
            // every strategy's reconcile() reads the restored open trades.
            // `ran` is false when this request joined a reconcile already in flight.
            case 'reconcile': {
                const joinedInFlight = reconcileInFlight !== null;
                await runReconcile();
                return { kind: 'response', id: req.id, ok: true, result: { ran: !joinedInFlight } };
            }

            default:
                return { kind: 'response', id: req.id, ok: false, error: `Unknown request type: ${(req as any).type}` };
        }
    } catch (e: any) {
        Log.log('[strategies] Request failed:', req.type, e);
        return { kind: 'response', id: req.id, ok: false, error: e?.message ?? String(e) };
    }
}

function startStrategiesServer() {
    if (fs.existsSync(STRATEGIES_SOCKET_PATH)) fs.unlinkSync(STRATEGIES_SOCKET_PATH);
    const server = net.createServer((socket) => {
        Log.log('[strategies] Frontend client connected');
        readJsonLines(
            socket,
            async (msg) => {
                if (msg.kind === 'request') {
                    const response = await handleStrategiesRequest(msg as StrategiesRequest);
                    writeJsonLine(socket, response);
                }
            },
            (line, err) => Log.log('[strategies] Failed to parse client message:', line, err)
        );
        socket.on('error', (e) => Log.log('[strategies] Client socket error:', e));
    });
    server.listen(STRATEGIES_SOCKET_PATH, () => {
        ownSocket.record(STRATEGIES_SOCKET_PATH);
        Log.log('[strategies] Listening on', STRATEGIES_SOCKET_PATH);
    });
}

const ownSocket = ownSocketTracker(); // see ipc/ownSocket.ts

export async function startStrategiesProcess() {
    // TopStock (and antLegOps) resolve ANT contracts in this process - warm the NFO/NSE caches
    // before strategies.initialize() so the first in-window lookup is an in-memory read.
    AntContractMaster.getInstance().preload();

    await Mongo.init().catch((e) => Log.log('[strategies] Mongo.init failed (continuing without persistence):', e));

    OrderClient.getInstance().onFill(deliverFill);
    OrderClient.getInstance().onCancelled((userId, notification) => {
        // Own queue: a cancel handler can wait seconds (BulkPcr sleeps, then re-places an exit over a long IPC call) and must not
        // hold up every fill for that user (updateTrade/stop/trail bookkeeping).
        enqueueFifo(`cancel:${userId}`, () => onOrderCancelled(userId, notification));
    });
    OrderClient.getInstance().connect();
    // Nothing below handles a tick, slot or fill until the order process answers: any request sent before then fails closed.
    if (!(await OrderClient.getInstance().waitUntilConnected(60_000))) {
        Log.log('[strategies] ALERT: order process not reachable after 60s - continuing; every order request fails closed ([NOT_PLACED]) until it connects');
    }
    startStrategiesServer();

    // Ticks come over the data socket. The link tells us when `data` goes away (it is never restarted automatically - decision 5):
    // entries are tick-driven, so none can happen until it is back, and open positions are not being tick-monitored meanwhile.
    const dataLink = DataLink.getInstance();
    dataLink.onStatus((up) => {
        if (!up) {
            feedDown = true;
            Log.log('[strategies] ALERT: the data feed is DOWN - no ticks will arrive, so no new entries; open positions are not being tick-monitored');
        }
    });
    dataLink.onTick((tick) => {
        onTick(tick).catch((e) => Log.log('[strategies] onTick handler failed:', e));
    });
    dataLink.connect();

    await strategies.initialize();
    // In this user's fill queue, so a fill that arrives during the reconcile is delivered after it (an order it already booked is ignored).
    strategies.onReenabled((strategy) => { void enqueueFifo(`fill:${strategy.userId}`, () => reconcileReenabled(strategy)); });

    // Restore today's max-profit / max-loss latches right away (not only inside reconcile(), which runs on demand).
    for (const strategy of strategies.getList()) {
        try {
            await (strategy as any).restoreLatches?.();
        } catch (e) {
            Log.log(`[strategies] restoreLatches() failed for ${strategy.userId}:`, e);
        }
    }

    // Ticks, fills and cancellations reach a strategy only once it is reconciled (Strategy.stateLoaded): broker positions first (the
    // `order` process), then every strategy's reconcile(). Runs in the background and retries until it succeeds, so a broker that is
    // not logged in yet holds trading back rather than letting a restarted strategy open a duplicate. POST /reconcile also satisfies it.
    void startupReconcile();
    // The global settings.maxProfit for strategies without a profit stop of their own (a no-op while the setting is absent).
    startGlobalMaxProfitMonitor(() => strategies.getList());
    // settings.combinedMaxProfit: combined P&L of every strategy reaching it runs lock-profits once a day (a no-op while the setting is absent).
    startCombinedMaxProfitMonitor();
    // settings.combinedMaxLoss: the loss-side mirror of the above (a no-op while the setting is absent).
    startCombinedMaxLossMonitor();
    startEodClock();

    // The trading window is enforced at dispatch (Strategy.receivesEvents), not by clearing `enabled` in memory.

    Log.log(`[strategies] Initialized - ${strategies.getList().length} strategies loaded. The startup restore runs from Mongo (no broker read, no login).`);
}

// A throw in any strategy callback (or a stray rejected promise) must not kill the process mid-position:
// a respawn drops every strategy's in-memory exit state. Log and keep running, same policy as `order`.
process.on('unhandledRejection', (reason) => {
    Log.log('[strategies] Unhandled promise rejection (process kept alive):', reason);
});
process.on('uncaughtException', (e) => {
    Log.log('[strategies] Uncaught exception (process kept alive):', e);
});

export function stopStrategiesProcess(): void {
    ownSocket.unlink(STRATEGIES_SOCKET_PATH);
}

// Standalone entry (the old two-process topology: connects to a separate `order` process over its socket). The merged process
// starts it from tradingProcess.ts instead.
if (require.main === module) {
    startStrategiesProcess().catch((e) => {
        Log.log('[strategies] Fatal startup error:', e);
        process.exit(1);
    });

    process.on('SIGTERM', () => {
        stopStrategiesProcess();
        process.exit(0);
    });
}
