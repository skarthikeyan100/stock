import { BrokerExecutor, BuyRequest, Exchange } from './BrokerExecutor';
import { NIFTY_FREEZE_QUANTITY, SENSEX_FREEZE_QUANTITY } from '../../constants';
import { splitIntoFreezeQtyChunks } from '../../util/quantityChunks';
import { isIndexTsym } from '../../util/underlyings';
import Log from '../../util/Log';
import { sleep } from '../../util/sleep';
import { markNotPlaced, isNotPlaced } from '../../util/notPlaced';
import { inUrgentOrderContext } from '../../util/brokerOrderQueue';
import type { BrokerName } from '../../util/brokerName';
import type { ChunkedFillResult } from '../../ipc/orderProtocol';
import { Trade } from '../../model/model';
import { HEDGE_BUY_FILL_WAIT } from '../../util/fillWait';


// Confirmed live 2026-09-23: a burst of back-to-back chunk placements (an
// 8-chunk manual square-off immediately followed by an 8-chunk buyChunked
// retry) got a chunk rejected with HTTP 429 (Kite order-rate limit) -
// there was previously zero delay between chunks. A per-call "skip the
// delay after the last chunk" loop isn't enough on its own, since it does
// nothing to space out the boundary BETWEEN two separate chunked calls -
// exactly the sequence that triggered the 429 above (squareOffChunked's
// last chunk immediately followed by a fresh buyChunked's first chunk).
// Tracked here at module scope instead, shared across all the helpers
// below and across separate calls to any of them, ONE LINE PER BROKER
// (a rate limit belongs to a broker account: a Kite chunk must not hold up
// a Breeze one). Skipped inside the urgent lane (lock profits), which has
// its own per-broker limit (util/brokerOrderQueue.ts).
const INTER_CHUNK_DELAY_MS = 1000;
const lastOrderPlacedAt = new Map<string, number>();

// Loops (rather than a single check-then-sleep-then-write) so two calls
// racing under BulkPcrStrategy's concurrent entry
// can't both compute "no sleep
// needed" against the same stale timestamp and then both write
// almost simultaneously after waking from unrelated sleeps - confirmed live
// 2026-09-23 that a single check-then-write version let exactly that happen,
// reproducing the 429 this throttle exists to prevent. Each iteration
// re-reads the broker's timestamp fresh; since there's no await between the final
// passing check and the write, no other concurrent caller can observe a
// stale value in between (single-threaded JS - that stretch runs atomically).
export async function throttleOrderPlacement(broker: string): Promise<void> {
    if (inUrgentOrderContext()) return;
    while (true) {
        const elapsed = Date.now() - (lastOrderPlacedAt.get(broker) ?? 0);
        if (elapsed >= INTER_CHUNK_DELAY_MS) break;
        await sleep(INTER_CHUNK_DELAY_MS - elapsed);
    }
    lastOrderPlacedAt.set(broker, Date.now());
}

// Broker-agnostic freeze-quantity chunking, built directly on the existing
// BrokerExecutor interface - every broker (Kite/ANT/Prism/Breeze) already
// implements buy()/squareOff() as "resolve, place one order, wait for fill,
// record it" for an already-resolved contract, so the chunking loop itself
// needs zero broker-specific code. Any strategy on any broker gets
// freeze-quantity safety for free by routing a large order through these
// instead of calling a broker's single-order function directly.
export type { ChunkedFillResult };

// A chunk whose fill could not be settled may be live or filled: carry those flags (unchanged) onto the error the chunked run
// throws, so no caller retries it.
function carryFillStateFlags(target: Error, cause: any): void {
    if (cause?.fillStateUnknown || cause?.orderMayBeLive) Object.assign(target, { fillStateUnknown: !!cause.fillStateUnknown, orderMayBeLive: !!cause.orderMayBeLive });
}

// The error a chunked run throws when chunk `i` fails: what the earlier chunks already filled is carried on it (so a caller can tell a
// partial entry from a clean failure), a clean refusal of the FIRST chunk stays a clean refusal of the whole request, and an
// unsettled fill state is passed on. With nothing filled yet and the state unknown the order may have filled, so no 0 quantity is
// reported (a consumer reads fillStateUnknown and sizes from the broker instead).
export function wrapChunkError(
    label: string, verb: string, notVerb: string, i: number, chunkCount: number, total: number, filledQty: number, filledValue: number, cause: any
): Error {
    const err = Object.assign(new Error(
        `${label}: chunk ${i + 1}/${chunkCount} failed after ${verb} ${filledQty}/${total} - ` +
            `${total - filledQty} qty NOT ${notVerb}. Manual review required. Underlying error: ${cause?.message ?? cause}`
    ), { partial: filledQty > 0 });
    if (filledQty > 0 || !cause?.fillStateUnknown) Object.assign(err, { filledQuantity: filledQty, averagePrice: filledQty > 0 ? filledValue / filledQty : 0 });
    carryFillStateFlags(err, cause);
    return i === 0 && isNotPlaced(cause) ? markNotPlaced(err) : err;
}

// The freeze quantity an order is split at when the caller gives none. NIFTY/SENSEX options use their exchange limit. A stock option has its
// own lot size and freeze limit (neither known here), so it is NOT split: cutting an ADANIGREEN 1800 sell at NIFTY's 1755 made 1755 + 45, and
// the exchange rejected the first with "quantity should be multiple of 600" (live 2026-11-04, lock-profits). One order either fills or is
// refused by the exchange with a clear message; a wrong split is always refused.
export function defaultFreezeQty(tradingSymbol: string, exchange: string): number {
    if (!isIndexTsym(tradingSymbol)) return Number.MAX_SAFE_INTEGER;
    return exchange === 'BFO' ? SENSEX_FREEZE_QUANTITY : NIFTY_FREEZE_QUANTITY;
}

export async function buyChunked(
    executor: BrokerExecutor,
    request: BuyRequest,
    // Defaults to the request's own exchange's freeze limit - found on review:
    // this used to always default to NIFTY's (much larger) limit regardless
    // of exchange, which for an un-chunked BFO (SENSEX) order above 1000
    // would get rejected by the exchange outright instead of being split.
    freezeQty: number = defaultFreezeQty(request.tradingSymbol, request.exchange)
): Promise<ChunkedFillResult> {
    const chunks = splitIntoFreezeQtyChunks(request.quantity, freezeQty);
    let filledQty = 0;
    let filledValue = 0;
    for (let i = 0; i < chunks.length; i++) {
        await throttleOrderPlacement(executor.brokerName);
        try {
            const trade = await executor.buy({ ...request, quantity: chunks[i] });
            filledQty += trade.quantity;
            filledValue += trade.quantity * trade.price;
            Log.log(`[order] buyChunked: ${request.tradingSymbol} chunk ${i + 1}/${chunks.length} filled qty=${trade.quantity} @ ${trade.price} for ${request.userId} (bought ${filledQty}/${request.quantity})`);
            if (trade.quantity < chunks[i] && i < chunks.length - 1) {
                // A chunk filled short (a partial whose remainder was cancelled): do not stack more orders behind it. The caller gets the booked quantity.
                Log.log(`[order] ALERT: buyChunked: ${request.tradingSymbol} chunk ${i + 1}/${chunks.length} filled only ${trade.quantity}/${chunks[i]} - stopping, bought ${filledQty}/${request.quantity} for ${request.userId}`);
                break;
            }
        } catch (e: any) {
            if (e?.driftCancelled && !e.fillStateUnknown) {
                // Fold in any partial fill THIS chunk contributed before being
                // cancelled (kiteExecutor.ts already recorded it via
                // finalizeEntry/bookkeeping - this is just keeping buyChunked's
                // own running total in sync so the caller sizes its exit sell
                // for what's actually held, not less).
                if (e.filledQuantity > 0) {
                    filledQty += e.filledQuantity;
                    filledValue += e.filledQuantity * e.averagePrice;
                }
                if (filledQty > 0) {
                    // The booked lots are what the caller must size its exit for, so they are returned, not thrown away. A cancel
                    // that FAILED leaves the remainder resting live and able to fill later: the result says so.
                    const live = !!e.orderMayBeLive;
                    Log.log(`[order] ${live ? 'ALERT: ' : ''}buyChunked: ${request.tradingSymbol} chunk ${i + 1}/${chunks.length} drift-cancelled - keeping reduced fill ${filledQty}/${request.quantity} for ${request.userId}${live ? ' - the cancel of the unfilled remainder FAILED, it may still be resting live at the broker, manual review required' : ''}. ${e.message}`);
                    return { quantity: filledQty, avgPrice: filledValue / filledQty, ...(live ? { orderMayBeLive: true as const } : {}) };
                }
            } else if (e?.partial && e.filledQuantity > 0) {
                // Prism's partial-then-cancel error (buyOnPrism has already booked it): keep the thrown filledQuantity in step with bookkeeping.
                filledQty += e.filledQuantity;
                filledValue += e.filledQuantity * e.averagePrice;
            }
            // filledQuantity/averagePrice carried on the error: earlier chunks are real, already-booked positions, so a
            // caller must be able to tell a partial entry from a clean failure.
            throw wrapChunkError('buyChunked', 'filling', 'placed', i, chunks.length, request.quantity, filledQty, filledValue, e);
        }
    }
    return { quantity: filledQty, avgPrice: filledQty > 0 ? filledValue / filledQty : 0 };
}

// Chunked counterpart of the executors' bare market buy (LegManager entries, hedge spawns and average-adds). One order above the
// exchange freeze quantity is rejected outright, so a buy is split like buyChunked's. Returns ONE Trade for what was filled (quantity
// summed, price volume-weighted); each chunk's fill is already booked by the executor. If a later chunk fails after earlier ones filled,
// the filled part is returned (never thrown away): the caller must track the position that exists. Nothing filled -> the error propagates.
// One chunk of a hedge buy: the resting limit waits HEDGE_BUY_FILL_WAIT; unfilled, its clean cancel is followed by the same quantity (less any partial fill
// the cancel caught) bought at the market, also waiting HEDGE_BUY_FILL_WAIT. The second order is placed only after the first is terminal at the broker
// (`orderTerminal`: cancel went through and the re-check shows nothing / the partial) - never while the first may still be live.
async function hedgeChunkBuy(
    executor: BrokerExecutor, userId: string, tradingSymbol: string, instrumentToken: string, qty: number, exchange: 'NFO' | 'BFO', maxCost?: number, limitPrice?: number,
): Promise<Trade> {
    const waitMs = HEDGE_BUY_FILL_WAIT.ms;
    let first: Trade | undefined;
    try {
        return await executor.marketBuy(userId, tradingSymbol, instrumentToken, qty, exchange, maxCost, limitPrice, { waitMs });
    } catch (e: any) {
        const timedOut = /did not fill within timeout/.test(String(e?.message)) && e?.orderTerminal === true && e?.orderMayBeLive !== true && !(e?.filledQuantity > 0);
        const partial = e?.timeoutPartial === true && e?.filledQuantity > 0 && e?.orderMayBeLive !== true;
        if (!timedOut && !partial) throw e;
        const got = partial ? Math.min(Number(e.filledQuantity), qty) : 0; // the partial is already booked by the executor
        if (got > 0) first = Object.assign(new Trade(), { quantity: got, price: Number(e.averagePrice) });
        const left = qty - got;
        if (!(left > 0)) return first as Trade;
        Log.log(`[order] hedge buy ${tradingSymbol} not filled within ${waitMs / 1000}s (${got}/${qty} filled, order cancelled): buying the remaining ${left} at the market for ${userId}`);
        try {
            const rest = await executor.marketBuy(userId, tradingSymbol, instrumentToken, left, exchange, maxCost == null ? undefined : maxCost - got * (first?.price ?? 0), undefined, { waitMs, atMarket: true });
            if (!first) return rest;
            const total = got + rest.quantity;
            return Object.assign(new Trade(), rest, { quantity: total, price: (got * first.price + rest.quantity * rest.price) / total, lastTradePrice: (got * first.price + rest.quantity * rest.price) / total });
        } catch (e2: any) {
            if (first) { // the partial exists at the broker: return it so it is tracked (the caller sees a smaller quantity than asked)
                Log.log(`[order] ALERT: hedge market buy of the remaining ${left} ${tradingSymbol} failed after ${got} filled for ${userId}: ${e2?.message ?? e2}`);
                return first;
            }
            throw e2;
        }
    }
}

export async function marketBuyBareChunked(
    executor: BrokerExecutor,
    userId: string,
    tradingSymbol: string,
    instrumentToken: string,
    quantity: number,
    exchange: 'NFO' | 'BFO',
    freezeQty: number = defaultFreezeQty(tradingSymbol, exchange),
    // The whole request's cost cap: each chunk gets what the earlier chunks' fills left of it.
    maxCost?: number,
    // A fixed limit price for every chunk (the strategy's grid price) instead of the central order price.
    limitPrice?: number,
    // A SimpleContinuous-family hedge buy (Kite / Breeze): each chunk waits HEDGE_BUY_FILL_WAIT, not BUY_FILL_WAIT; what is still unbought after that (a
    // clean cancel with 0 filled, or the unfilled remainder of a cancelled partial) is bought at once at the market (a limit at the best offer), so the hedge
    // is established and not given back. A cancel that failed / an unknown fill state is never retried here (double-buy risk): it propagates as before.
    hedgeMarket?: boolean
): Promise<Trade> {
    const hedge = hedgeMarket === true && (executor.brokerName === 'kite' || executor.brokerName === 'breeze');
    const chunks = splitIntoFreezeQtyChunks(quantity, freezeQty);
    let filledQty = 0;
    let filledValue = 0;
    let last: Trade | undefined;
    for (let i = 0; i < chunks.length; i++) {
        if (chunks.length > 1) await throttleOrderPlacement(executor.brokerName);
        try {
            const trade = hedge
                ? await hedgeChunkBuy(executor, userId, tradingSymbol, instrumentToken, chunks[i], exchange, maxCost == null ? undefined : maxCost - filledValue, limitPrice)
                : maxCost == null && limitPrice == null
                    ? await executor.marketBuy(userId, tradingSymbol, instrumentToken, chunks[i], exchange)
                    : await executor.marketBuy(userId, tradingSymbol, instrumentToken, chunks[i], exchange, maxCost == null ? undefined : maxCost - filledValue, limitPrice);
            filledQty += trade.quantity;
            filledValue += trade.quantity * trade.price;
            last = trade;
            if (chunks.length > 1) Log.log(`[order] marketBuyBareChunked: ${tradingSymbol} chunk ${i + 1}/${chunks.length} filled qty=${trade.quantity} @ ${trade.price} for ${userId} (bought ${filledQty}/${quantity})`);
        } catch (e: any) {
            if (filledQty === 0) throw e;
            if (e?.overBudget) { Log.log(`[order] marketBuyBareChunked: ${tradingSymbol} stops at ${filledQty}/${quantity} for ${userId}: ${e.message}`); break; }
            Log.log(`[order] ALERT: marketBuyBareChunked: ${tradingSymbol} chunk ${i + 1}/${chunks.length} failed after filling ${filledQty}/${quantity} for ${userId} - returning the filled part so it is tracked; ${quantity - filledQty} qty NOT bought: ${e?.message ?? e}`);
            break;
        }
    }
    const aggregate = Object.assign(new Trade(), last);
    aggregate.quantity = filledQty;
    aggregate.price = filledValue / filledQty;
    aggregate.lastTradePrice = aggregate.price;
    return aggregate;
}

export async function squareOffChunked(
    executor: Pick<BrokerExecutor, 'squareOff' | 'brokerName' | 'squareOffSplit'>,
    userId: string,
    tradingSymbol: string,
    quantity: number,
    exchange: Exchange,
    // Same exchange-aware default as buyChunked above.
    freezeQty: number = defaultFreezeQty(tradingSymbol, exchange),
    // A target exit's floor, passed to every chunk (see BrokerExecutor.squareOff): no chunk sells below it.
    minSellPrice?: number
): Promise<ChunkedFillResult> {
    const chunks = splitIntoFreezeQtyChunks(quantity, freezeQty);
    // A broker that can place every chunk without waiting for the earlier fills does the whole split itself (and throws the same chunk errors).
    if (chunks.length > 1 && executor.squareOffSplit) {
        const sold = await executor.squareOffSplit(userId, tradingSymbol, quantity, exchange, freezeQty, minSellPrice);
        return { quantity: sold.quantity, avgPrice: sold.quantity > 0 ? sold.price : 0 };
    }
    let filledQty = 0;
    let filledValue = 0;
    for (let i = 0; i < chunks.length; i++) {
        await throttleOrderPlacement(executor.brokerName);
        try {
            const trade = await executor.squareOff(userId, tradingSymbol, chunks[i], exchange, minSellPrice);
            if (trade.status === 'PENDING') {
                // The exit was placed but its fill is not confirmed (ANT's re-price chain owns it). It is NOT sold, and no further chunk
                // may be placed: the next chunk would cancel that resting sell and size itself from what is left, never re-covering
                // this one. Stop and report only the confirmed fills (not thrown: a retry would cancel the live re-priced sell).
                Log.log(`[order] squareOffChunked: chunk ${i + 1}/${chunks.length} exit for ${tradingSymbol} (${userId}) placed but fill unconfirmed (being re-priced) - stopping, ${quantity - filledQty} qty not confirmed sold`);
                break;
            }
            filledQty += trade.quantity;
            filledValue += trade.quantity * trade.price;
            Log.log(`[order] squareOffChunked: chunk ${i + 1}/${chunks.length} filled qty=${trade.quantity} @ ${trade.price} for ${userId}`);
        } catch (e: any) {
            // Fold in any partial fill THIS chunk contributed before giving
            // up (e.g. squareOffOnBreeze's own cancel-retry loop throws with
            // filledQuantity/averagePrice when it sold part of the chunk but
            // couldn't close the rest - see its own comment) - mirrors
            // buyChunked's identical handling above, so the error message
            // reports what's actually still open at the broker rather than
            // understating it by this chunk's already-sold portion.
            if (e?.filledQuantity > 0) {
                filledQty += e.filledQuantity;
                filledValue += e.filledQuantity * e.averagePrice;
            }
            throw wrapChunkError('squareOffChunked', 'selling', 'sold', i, chunks.length, quantity, filledQty, filledValue, e);
        }
    }
    return { quantity: filledQty, avgPrice: filledQty > 0 ? filledValue / filledQty : 0 };
}

// A frontend manual buy (POST /order/buy) above one exchange freeze order is placed as several orders, each at most the freeze quantity
// (user decision 2026-11-17: frontend trades chunk like strategies; before this the sizing clamped the quantity to one freeze order).
// `placeOne(qty, inAppExit)` is the broker's own single-order buy (it books its fill, so each chunk's fill merges into the user's ONE
// bookkeeping row keyed by tsym+user+broker). `inAppExit` is true whenever the buy is split: a position of several fills is protected by
// the in-app exit monitor (target/stop on the aggregate row, sold in freeze-sized chunks), not by the per-order broker exit of each chunk.
// Kite covers the aggregate row with one GTT per freeze-sized part as chunks book (`onChunk`, gttRelease.coverWithGtts). Returns ONE Trade (quantity summed,
// price volume-weighted). A chunk that fails or fills short stops the run: the filled part is already booked and protected, so it throws
// an error carrying {partial, filledQuantity, averagePrice} (a clean failure of the first chunk stays a clean failure). A single-chunk
// request is passed straight to `placeOne` unchanged. Non-index (stock option) symbols are never split (see defaultFreezeQty).
export async function manualBuyChunked(opts: {
    broker: BrokerName; // whose chunk throttle the orders pace on
    label: string;
    userId: string;
    tradingSymbol: string;
    exchange: 'NFO' | 'BFO';
    quantity: number;
    placeOne: (quantity: number, inAppExit: boolean) => Promise<Trade>;
    // Called after each chunk of a split buy has booked (Kite: the broker GTT of what is held so far).
    onChunk?: () => void;
    // Called once after the last chunk that booked anything (also on a partial run): re-points the exit watch at the aggregate row.
    onBooked?: () => void;
    // Called once after the run, single order or chunked, whatever the outcome (the loss-budget stop of the merged position, bookkeeping.tightenStopToLossBudget).
    afterBook?: () => void;
    freezeQty?: number;
}): Promise<Trade> {
    const { label, userId, tradingSymbol, exchange, quantity, placeOne } = opts;
    const chunks = splitIntoFreezeQtyChunks(quantity, opts.freezeQty ?? defaultFreezeQty(tradingSymbol, exchange));
    if (chunks.length === 1) {
        try { return await placeOne(quantity, false); } finally { opts.afterBook?.(); }
    }
    Log.log(`[order] ${label}: ${tradingSymbol} qty=${quantity} for ${userId} placed as ${chunks.length} orders (${chunks.join(' + ')}), exits on the whole position`);
    let filledQty = 0;
    let filledValue = 0;
    let last: Trade | undefined;
    try {
        for (let i = 0; i < chunks.length; i++) {
            await throttleOrderPlacement(opts.broker);
            let trade: Trade;
            try {
                trade = await placeOne(chunks[i], true);
            } catch (e: any) {
                // A chunk cancelled/refused after part of it filled: that part is booked, count it.
                if (e?.filledQuantity > 0 && !e.fillStateUnknown) {
                    filledQty += e.filledQuantity;
                    filledValue += e.filledQuantity * (e.averagePrice ?? 0);
                }
                throw wrapChunkError(label, 'filling', 'placed', i, chunks.length, quantity, filledQty, filledValue, e);
            }
            filledQty += trade.quantity;
            filledValue += trade.quantity * trade.price;
            last = trade;
            opts.onChunk?.();
            Log.log(`[order] ${label}: ${tradingSymbol} chunk ${i + 1}/${chunks.length} filled qty=${trade.quantity} @ ${trade.price} for ${userId} (bought ${filledQty}/${quantity})`);
            if (trade.quantity < chunks[i] && i < chunks.length - 1) {
                // Filled short (a partial that was cancelled): do not stack more orders behind it.
                throw Object.assign(new Error(
                    `${label}: chunk ${i + 1}/${chunks.length} filled only ${trade.quantity}/${chunks[i]} - bought ${filledQty}/${quantity}, ${quantity - filledQty} qty NOT placed. Manual review required.`
                ), { partial: true, filledQuantity: filledQty, averagePrice: filledValue / filledQty });
            }
        }
    } finally {
        if (filledQty > 0) opts.onBooked?.();
        opts.afterBook?.();
    }
    const aggregate = Object.assign(new Trade(), last);
    aggregate.quantity = filledQty;
    aggregate.price = filledValue / filledQty;
    aggregate.lastTradePrice = aggregate.price;
    if (filledQty < quantity) {
        // The last chunk itself filled short.
        throw Object.assign(new Error(
            `${label}: bought ${filledQty}/${quantity} (last chunk filled short), ${quantity - filledQty} qty NOT placed. Manual review required.`
        ), { partial: true, filledQuantity: filledQty, averagePrice: aggregate.price });
    }
    return aggregate;
}

// A sell of a whole position: one order when it fits the exchange freeze quantity (unchanged path, no throttle delay on a stop-loss),
// freeze-sized chunks otherwise (squareOffChunked). Frontend positions can now exceed one freeze order, and every exit route (exit
// monitor, manual squareoff, force-close, mirror) goes through here. Returns ONE Trade for what was confirmed sold; a failing chunk throws
// (earlier chunks are booked, so a retry sizes itself from what is left).
export async function squareOffAutoChunked(
    executor: Pick<BrokerExecutor, 'squareOff' | 'brokerName' | 'squareOffSplit'>,
    userId: string,
    tradingSymbol: string,
    quantity: number,
    exchange: Exchange,
    minSellPrice?: number
): Promise<Trade> {
    if (quantity <= defaultFreezeQty(tradingSymbol, exchange)) return executor.squareOff(userId, tradingSymbol, quantity, exchange, minSellPrice);
    const result = await squareOffChunked(executor, userId, tradingSymbol, quantity, exchange, undefined, minSellPrice);
    const trade = new Trade();
    trade.tsym = tradingSymbol;
    trade.action = 'Sell';
    trade.status = 'COMPLETE';
    trade.user = userId;
    trade.quantity = result.quantity;
    trade.price = result.avgPrice;
    return trade;
}

// LIMIT-priced counterpart of squareOffChunked above - places resting sell
// orders at `limitPrice` and returns as soon as they're all placed, WITHOUT
// waiting for fills (a resting limit order may take arbitrarily long to
// fill, or never fill if price never reaches it - see BrokerExecutor.squareOffLimit's
// comment). Each chunk's eventual fill round-trips back to the caller later
// via the normal bookkeeping.recordFill -> onFill -> strategy.updateTrade
// path, not via this function's return value.
export async function squareOffLimitChunked(
    executor: Pick<BrokerExecutor, 'brokerName' | 'squareOffLimit'>,
    userId: string,
    tradingSymbol: string,
    instrumentId: string,
    quantity: number,
    exchange: Exchange,
    limitPrice: number,
    // Same exchange-aware default as buyChunked above.
    freezeQty: number = defaultFreezeQty(tradingSymbol, exchange)
): Promise<{ orderIds: string[]; placedQuantity: number }> {
    const chunks = splitIntoFreezeQtyChunks(quantity, freezeQty);
    const orderIds: string[] = [];
    let placedQty = 0;
    for (let i = 0; i < chunks.length; i++) {
        await throttleOrderPlacement(executor.brokerName);
        try {
            const placed = await executor.squareOffLimit(userId, tradingSymbol, instrumentId, chunks[i], exchange, limitPrice);
            // The quantity actually placed (Kite's never-short guard may clamp it), not the requested chunk size.
            const placedChunkQty = placed.quantity ?? chunks[i];
            orderIds.push(placed.orderId);
            placedQty += placedChunkQty;
            Log.log(`[order] squareOffLimitChunked: chunk ${i + 1}/${chunks.length} placed qty=${placedChunkQty}${placedChunkQty < chunks[i] ? ` (clamped from ${chunks[i]})` : ''} @ ${limitPrice} for ${userId}`);
        } catch (e: any) {
            const limitErr = Object.assign(new Error(
                `squareOffLimitChunked: chunk ${i + 1}/${chunks.length} failed to place after placing ${placedQty}/${quantity} - ` +
                    `${quantity - placedQty} qty NOT resting. Manual review required. Underlying error: ${e?.message ?? e}`
            ), { placedQuantity: placedQty, orderIds: orderIds.slice(), partial: placedQty > 0 });
            throw i === 0 && isNotPlaced(e) ? markNotPlaced(limitErr) : limitErr;
        }
    }
    // A short placement is often benign (a resting chunk filled meanwhile and the guard clamped the new sell), and throwing would
    // lock the slot into manual review while its resting orders are fine - so it is reported in the result and logged.
    if (placedQty < quantity) {
        Log.log(`[order] squareOffLimitChunked: ALERT - only ${placedQty}/${quantity} placed for ${tradingSymbol} (${userId}); a never-short guard clamped a sell. Orders placed: ${orderIds.join(',')}`);
    }
    return { orderIds, placedQuantity: placedQty };
}
