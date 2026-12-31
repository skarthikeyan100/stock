import { fitToBudget } from '../../util/buyBudget';
import { ownerFields } from './neverShortClass';
import Log from '../../util/Log';
import { cancelThenRecheck, fillStateUnknownError, buyPollMs, BUY_FILL_WAIT } from '../../util/fillWait';
import Prism from '../../prism';
import { Trade } from '../../model/model';
import bookkeeping from './bookkeeping';
import { pickContractByPremium } from './priceRangeContract';
import PrismContractMaster from '../../prism/PrismContractMaster';
import AntContractMaster from '../../ant/AntContractMaster';
import ANT from '../../ant/ANT';
import { roundDownToTick } from '../../util/orderPriceCore';
import * as exitMonitor from './exitMonitor';
import { throttleOrderPlacement } from './chunkedOrder';
import { splitIntoFreezeQtyChunks } from '../../util/quantityChunks';
import { BuyRequest, BrokerPosition, cancelOrderWithFillRecheck, cancelRestingSellsAheadOfExit, neverShortSellable, emptyExitTrade } from './BrokerExecutor';
import { setPendingPrismLimitOrderPrice, trackPendingPrismLimitOrder, untrackPendingPrismLimitOrder, findPendingOrdersForSymbol, beginCancelOfPendingPrismLimitOrders, endCancelOfPendingPrismLimitOrders, silenceListenersOfPendingPrismLimitOrders, prismRestingSells, awaitPrismBuy } from './pendingPrismLimitOrders';
import { sleep } from '../../util/sleep';
import { roundToTick } from '../../util/tick';
import { orderPriceOf } from './orderPrice';
import { exchangeForTsym } from '../../util/underlyings';
import { markNotPlaced } from '../../util/notPlaced';

// Prism/Shoonya's contract-by-price-range order path - the secondary/legacy
// broker path (Kite is primary, see kiteExecutor.ts). `Prism.getInstance()`
// itself is reused as-is (its internal Monitor coupling was removed in favor of
// bookkeeping.ts - see src/prism.ts); this module just exposes the read-only
// lookups and order placement over IPC and folds fills into the same
// bookkeeping/fill-notification path buyIndexOnKite uses.

export async function getContractByPriceRange(right: string): Promise<string | null> {
    return Prism.getInstance().getContractByPriceRange(right);
}


export async function getToken(contract: string): Promise<string> {
    return Prism.getInstance().getToken(contract);
}







export async function buyContract(userId: string, contract: string, quantity: number, price?: number): Promise<any> {
    Log.log(`[order] Buying (Prism) ${contract} qty=${quantity} for ${userId}`);
    // Always the central order price (the best bid): a caller-supplied price here was only ever the strategy's LTP.
    price = await orderPriceOf({ side: 'BUY', tsym: contract, token: '', exchange: exchangeForTsym(contract), broker: 'prism' });
    const response = await Prism.getInstance().buyContract(contract, quantity, price);
    if (!response) throw new Error(`buyContract failed for ${contract}`);

    const trade = new Trade();
    trade.tsym = response.contract;
    trade.token = response.token;
    trade.quantity = response.qty;
    trade.price = response.price;
    trade.lastTradePrice = response.price;
    trade.action = 'Buy';
    trade.status = 'COMPLETE';
    trade.user = userId;
    trade.broker = 'prism';

    await bookkeeping.recordFill(trade);
    return response;
}




// A cover-order position's stop already rests at the broker: another sell beside it could sell it twice (squareOffOnPrism exits the cover instead).
function assertNoPrismCover(userId: string, tsym: string): void {
    if (bookkeeping.trades.some((t) => t.tsym === tsym && t.user === userId && (t.broker === undefined || t.broker === 'prism') && !!t.prismCoverOrderNo && t.quantity > 0)) {
        throw markNotPlaced(new Error(`${tsym} (${userId}) is a Prism cover-order position: its exit lives at the broker - sell not placed (square it off instead)`));
    }
}

// 1% under Prism's own quote of the contract. When Prism has no usable quote (live 2026-12-01 12:15 and 12:46: both replies to an NFO option were the
// NIFTY index quote, and a stop exit failed) the exit is priced from ANT's quote of the same contract (the best bid), the source every Prism order priced
// by the central order price uses. No usable quote from either: the Prism error is thrown and nothing is placed.
async function exitPriceOnPrism(contract: string, exchange: 'NFO' | 'BFO'): Promise<number> {
    try {
        return roundToTick((await Prism.getInstance().getStockOptionQuote(contract)).ltp * 0.99);
    } catch (e: any) {
        let price = 0;
        try {
            const ant = AntContractMaster.getInstance().findByAnyBrokerTradingSymbol(contract, exchange);
            if (ant) {
                const q = await ANT.getInstance().getLiveQuote(exchange, ant.token);
                price = roundDownToTick(q.bid > 0 ? q.bid : q.ltp * 0.99);
            }
        } catch (antError: any) { Log.log(`[order] ANT quote of ${contract} (Prism exit fallback) failed:`, antError?.message ?? antError); }
        if (!(price > 0)) throw e;
        Log.log(`[order] Prism quote of ${contract} unusable (${e?.message ?? e}) - the exit is priced from ANT's quote: ${price}`);
        return price;
    }
}

export async function sellContract(userId: string, contract: string, quantity: number, price?: number): Promise<any> {
    assertNoPrismCover(userId, contract);
    Log.log(`[order] Selling (Prism) ${contract} qty=${quantity} for ${userId}`);
    const prism = Prism.getInstance();
    // Marketable limit (1% under the quote) and a verified fill. This used to place at the exact LTP and record the sale as filled
    // after a flat delay with no status check, so an exit that never filled was booked as closed (a phantom close).
    const exchange: 'NFO' | 'BFO' = exchangeForTsym(contract);
    const limitPrice = price ?? await exitPriceOnPrism(contract, exchange);
    const token = await prism.getToken(contract);
    // Resting sells were cancelled by squareOffOnPrism, so none count against the live position.
    quantity = await neverShortSellable({ ...ownerFields('prism', contract, userId), label: `${contract} (${userId}, Prism)`, quantity, livePosition: () => liveNetQuantityOnPrism(contract), restingSellQuantity: 0, explainRefusal: () => bookkeeping.explainNeverShort('prism', contract) });
    const { orderId } = await prism.placeLimitSellBare(contract, token, quantity, limitPrice, userId, exchange);
    exitMonitor.noteExitOrderSent('prism', userId, contract);
    return settlePrismSell(userId, contract, token, orderId, quantity, limitPrice);
}

// Waits for one placed exit sell and books its fill.
async function settlePrismSell(userId: string, contract: string, token: string, orderId: string, quantity: number, limitPrice: number): Promise<Trade> {
    const book = async (qty: number, px: number): Promise<Trade> => {
        const trade = new Trade();
        trade.tsym = contract;
        trade.token = token;
        trade.quantity = qty;
        trade.price = px;
        trade.action = 'Sell';
        trade.status = 'COMPLETE';
        trade.user = userId;
        trade.broker = 'prism';
        trade.brokerOrderId = orderId;
        await bookkeeping.recordFill(trade);
        return trade;
    };
    let fillPrice: number;
    try {
        fillPrice = await waitForPrismBuyFill(orderId, contract, userId);
    } catch (e: any) {
        if (e?.orderTerminal) {
            // Over after a partial fill: that part is real money - book it, then fail the rest so the caller retries what is still open.
            if (e.partial && e.filledQuantity > 0 && e.averagePrice > 0) await book(Number(e.filledQuantity), e.averagePrice);
        } else {
            // Not known to have ended (the cancel failed, or its status cannot be read): it may still rest and fill. Nothing is booked (an order id books
            // once) and the whole order goes on the pending list - the next square-off cancels it before selling, and the poller books its fill when it ends.
            trackPendingPrismLimitOrder({ orderId, userId, tradingSymbol: contract, instrumentId: String(token), quantity, exchange: exchangeForTsym(contract), action: 'Sell', price: limitPrice });
            if (e && typeof e === 'object') Object.assign(e, { partial: false, filledQuantity: undefined, averagePrice: undefined }); // callers count these as sold and booked
        }
        throw e;
    }
    return book(quantity, fillPrice);
}

// --- BrokerExecutor surface - see BrokerExecutor.ts ---
// Cover order is real new capability (see prism.ts's placeCoverOrder/
// exitCoverOrder/getOrderFillPrice for the Shoonya/Noren mechanics);
// everything else here wraps the already-working functions above.

// Prism's buyContract()/sellContract() helpers above place a LIMIT order at
// the exact quoted LTP (no marketable buffer, unlike ANT's ltp*1.01) and then
// unconditionally treat it as filled after a flat 2s delay - no broker-side
// fill check at all (see prism.ts's _placeOrderWithForce, which always
// returns status ORDERED regardless of what actually happened at the
// broker). That's a real risk for BulkPcrStrategy's auto-arm entry
// specifically: it immediately rests a real SELL LIMIT for whatever
// buyOnPrism reports as "held" (placeExitSell), so an unverified "fill" that
// never actually happened would place a genuinely naked sell the moment that
// exit crosses the market, with nothing anywhere noticing. Polls the actual
// order status (same getOrderStatus the sell-leg pending tracker already
// uses) before trusting a fill; cancels and fails closed (throws, so
// enterOnBroker marks that broker's position phase='error' instead of
// proceeding to place an exit sell) if it never confirms.
// Fewer, more widely-spaced polls than a naive 1-2s loop would use - each
// poll is its own get_orderbook call (getOrderStatus has no shared-snapshot
// param here, unlike pollPendingPrismLimitOrders' batched poll), running
// concurrently with that same 15s-interval poller - this project has already
// hit a live broker-API rate limit from exactly this kind of redundant
// back-to-back call pattern (see chunkedOrder.ts/pendingPrismLimitOrders.ts's
// own throttle comments).
const BUY_FILL_POLL_ATTEMPTS = 6;
const BUY_FILL_POLL_DELAY_MS = 2500;

// `waitMs`: a buy's wait (BUY_FILL_WAIT): polled until that long has passed (2.5 s apart for the first 15 s, then 5 s), a failed status read
// being retried. Omitted (sells and square-off exits): BUY_FILL_POLL_ATTEMPTS polls, a failed read ending the wait.
async function waitForPrismBuyFill(orderId: string, tradingSymbol: string, userId: string, waitMs?: number): Promise<number> {
    const prism = Prism.getInstance();
    const started = Date.now();
    for (let attempt = 1; waitMs ? attempt === 1 || Date.now() - started < waitMs : attempt <= BUY_FILL_POLL_ATTEMPTS; attempt++) {
        let read: Awaited<ReturnType<typeof prism.getOrderStatus>>;
        try {
            read = await prism.getOrderStatus(orderId);
        } catch (e: any) {
            if (!waitMs) throw e;
            Log.log(`[order] Prism buy ${orderId} (${tradingSymbol}, ${userId}): status read failed during the fill wait, retrying: ${e?.message ?? e}`);
            await sleep(buyPollMs(Date.now() - started));
            continue;
        }
        const { status, fillPrice, filledQuantity, reason } = read;
        if (status === 'COMPLETE') {
            if (!fillPrice) throw Object.assign(new Error(`Prism buy ${orderId} (${tradingSymbol}, ${userId}) reported COMPLETE but no fill price - manual review required`), { fillStateUnknown: true, orderMayBeLive: false });
            return fillPrice;
        }
        if (status === 'REJECTED' || status === 'CANCELED' || status === 'CANCELLED') {
            // Cancelled after a partial fill: report the filled part (same convention as the post-timeout path below).
            if (Number(filledQuantity ?? 0) > 0 && fillPrice) {
                Log.log(`[order] ALERT: Prism order ${orderId} (${tradingSymbol}, ${userId}) ${status} after a PARTIAL fill of ${filledQuantity} - reported on the error, caller must book it`);
                throw Object.assign(new Error(`Prism order ${orderId} (${tradingSymbol}, ${userId}) ${status} after partially filling ${filledQuantity}`), {
                    filledQuantity: Number(filledQuantity), averagePrice: fillPrice, partial: true, orderTerminal: true,
                });
            }
            const refusal = new Error(`Prism buy ${orderId} (${tradingSymbol}, ${userId}) ${status} - not filled${reason ? `: ${reason}` : ''}`); // the reason: callers act on it (insufficient funds)
            // Definite only when nothing filled (a partial fill with an unreadable price must not read as "not placed").
            // A REJECTED order never traded, so a missing fillshares is fine there; a CANCELLED one must show zero.
            const nothingFilled = status === 'REJECTED' ? !(Number(filledQuantity ?? 0) > 0) : filledQuantity !== undefined && Number(filledQuantity) === 0;
            Object.assign(refusal, { orderTerminal: true });
            throw nothingFilled ? markNotPlaced(refusal) : refusal;
        }
        if (waitMs) await sleep(Date.now() - started < BUY_FILL_POLL_ATTEMPTS * BUY_FILL_POLL_DELAY_MS ? BUY_FILL_POLL_DELAY_MS : 5000);
        else if (attempt < BUY_FILL_POLL_ATTEMPTS) await sleep(BUY_FILL_POLL_DELAY_MS);
    }
    // Re-check status AFTER the cancel attempt (see cancelThenRecheck), rather than assuming "not filled" the moment polling ran
    // out: the order can genuinely fill in the race window (or the cancel can fail precisely BECAUSE the order just completed).
    // Throwing unconditionally would silently orphan a real fill: recordFill would never run, so the position would be live and
    // unprotected at the broker with no exit ever placed, invisible to reconcile() too since it only inspects local bookkeeping
    // state - the exact "stuck position, no exit" failure class this whole fill-verification path exists to prevent. Unlike the
    // other brokers a failed re-check here is fatal: it throws rather than reading as "did not fill".
    let confirmedUnfilled = false;
    const settled = await cancelThenRecheck({
        label: `Prism buy ${orderId} (${tradingSymbol}, ${userId})`,
        cancel: () => Prism.getInstance().cancelOrder(orderId),
        recheck: async () => {
            const finalCheck = await Prism.getInstance().getOrderStatus(orderId);
            if (finalCheck.status === 'COMPLETE') {
                if (!finalCheck.fillPrice) throw Object.assign(new Error(`Prism buy ${orderId} (${tradingSymbol}, ${userId}) filled in the cancel race window but reported no fill price - manual review required`), { filledNoPrice: true, fillStateUnknown: true, orderMayBeLive: false });
                return { outcome: 'full', avgPrice: finalCheck.fillPrice };
            }
            const partialQty = Number(finalCheck.filledQuantity ?? 0);
            if (partialQty > 0) return { outcome: 'partial', filledQuantity: partialQty, avgPrice: Number(finalCheck.fillPrice ?? 0) };
            confirmedUnfilled = ['CANCELLED', 'CANCELED', 'REJECTED'].includes(finalCheck.status) && finalCheck.filledQuantity !== undefined;
            return { outcome: 'none' };
        },
    });
    if ((settled.recheckError as any)?.filledNoPrice) throw settled.recheckError; // it DID fill - keep the specific error
    if (settled.recheckError) throw fillStateUnknownError(`Prism buy ${orderId} (${tradingSymbol}, ${userId}) fill-wait timeout: the status re-check failed: ${(settled.recheckError as any)?.message ?? settled.recheckError}`, settled.cancelFailed);
    if (settled.result?.outcome === 'full') {
        Log.log(`[order] Prism buy ${orderId} (${tradingSymbol}, ${userId}) filled in the cancel race window - treating as filled at ${settled.result.avgPrice}`);
        return settled.result.avgPrice;
    }
    // Cancelled with a partial fill: surface the filled part on the error (same convention the other brokers' fill waits use:
    // filledQuantity/averagePrice) instead of discarding it as "not filled".
    if (settled.result?.outcome === 'partial') {
        const { filledQuantity: partialQty, avgPrice } = settled.result;
        Log.log(`[order] ALERT: Prism order ${orderId} (${tradingSymbol}, ${userId}) cancelled after a PARTIAL fill of ${partialQty} - reported on the error, caller must book it`);
        throw Object.assign(new Error(`Prism order ${orderId} (${tradingSymbol}, ${userId}) partially filled ${partialQty} before cancel`), {
            filledQuantity: partialQty, averagePrice: avgPrice, partial: true, orderMayBeLive: settled.cancelFailed, orderTerminal: !settled.cancelFailed,
        });
    }
    if (settled.cancelFailed) Log.log(`[order] ALERT: Prism buy ${orderId} (${tradingSymbol}, ${userId}) did not fill and the cancel failed - it may still be resting live at the broker`);
    throw Object.assign(new Error(`Prism buy ${orderId} (${tradingSymbol}, ${userId}) did not fill within ${waitMs ?? BUY_FILL_POLL_ATTEMPTS * BUY_FILL_POLL_DELAY_MS}ms - treating as not filled`), { orderMayBeLive: settled.cancelFailed, orderTerminal: !settled.cancelFailed, nothingFilled: !settled.cancelFailed && confirmedUnfilled });
}

export async function buyOnPrism(request: BuyRequest): Promise<Trade> {
    const { userId, tradingSymbol, brokerToken: instrumentId, completeStop: stopLossPoints, exchange } = request;
    let quantity = request.quantity;
    if (stopLossPoints && stopLossPoints > 0) {
        Log.log(`[order] Buying (Prism) ${tradingSymbol} qty=${quantity} for ${userId} via cover order (sl=${stopLossPoints})`);
        const coverPrice = await orderPriceOf({ side: 'BUY', tsym: tradingSymbol, token: instrumentId, exchange: (exchange as 'NFO' | 'BFO') ?? 'NFO', broker: 'prism' });
        const response = await Prism.getInstance().placeCoverOrder(tradingSymbol, quantity, stopLossPoints, undefined, coverPrice);
        if (!response) throw new Error(`placeCoverOrder failed for ${tradingSymbol}`);

        const trade = new Trade();
        trade.tsym = response.contract;
        trade.token = response.token;
        trade.quantity = response.qty;
        trade.price = response.price;
        trade.lastTradePrice = response.price;
        trade.action = 'Buy';
        trade.status = 'COMPLETE';
        trade.user = userId;
        trade.broker = 'prism';
        trade.stopLossPrice = response.price - stopLossPoints;

        if (response.norenordno) {
            trade.prismCoverOrderNo = response.norenordno;
            // Broker owns the actual exit - watch-only so the frontend's live
            // P&L still moves with the market, same pattern kiteExecutor/
            // antExecutor use for their own GTT/bracket entries.
            // 'NSE' in Exchange is Breeze-only - Prism never trades NSE cash
            // through this path, cast is safe.
            if (trade.token) exitMonitor.registerTrade(trade, request.exchange as 'NFO' | 'BFO', 'prism', true);
        }

        await bookkeeping.recordFill(trade);
        return trade;
    }
    // No protection requested - verified single order (NOT the shared
    // buyContract() helper above, which has no fill check - see
    // waitForPrismBuyFill's comment).
    Log.log(`[order] Buying (Prism) ${tradingSymbol} qty=${quantity} for ${userId} via verified limit order`);
    const prism = Prism.getInstance();
    const limitPrice = (request.limitPrice != null ? roundDownToTick(request.limitPrice) : undefined) ?? await orderPriceOf({ side: 'BUY', tsym: tradingSymbol, token: instrumentId, exchange: (exchange as 'NFO' | 'BFO') ?? 'NFO', broker: 'prism' });
    quantity = fitToBudget(tradingSymbol, quantity, limitPrice, request.maxCost);
    const { orderId } = await prism.placeLimitBuyBare(tradingSymbol, instrumentId, quantity, limitPrice, userId, (exchange as 'NFO' | 'BFO') ?? 'NFO');
    // On the pending list from placement (awaitPrismBuy): lock-profits and the stop cancels find it, a restart does not orphan it.
    return awaitPrismBuy({ orderId, userId, tradingSymbol, instrumentId, quantity, exchange: (exchange as 'NFO' | 'BFO') ?? 'NFO' }, async () => {
        let fillPrice: number;
        try {
            fillPrice = await waitForPrismBuyFill(orderId, tradingSymbol, userId, BUY_FILL_WAIT.ms);
        } catch (e: any) {
            // Not proven dead (cancel failed, status unreadable, filled with no price): the order stays on the pending poller, so a strategy's
            // cancelRestingLimitBuys finds it (a failed cancel must not read as "nothing rests" and be bought again) and a late fill is booked.
            if (!e?.orderTerminal) {
                if (e && typeof e === 'object' && !e.fillStateUnknown) e.orderMayBeLive = true;
                Log.log(`[order] ALERT: Prism buy ${orderId} (${tradingSymbol}, ${userId}) may still be live - left on the pending poller, check the broker`);
            }
            // Cancelled after a PARTIAL fill: those lots are a real position at the broker. Book them here (buyChunked and every caller
            // assume a thrown partial is already booked) before rethrowing, or they would be live and unknown to bookkeeping.
            if (e?.partial && e.filledQuantity > 0 && e.averagePrice > 0) {
                const partial = new Trade();
                partial.tsym = tradingSymbol;
                partial.token = instrumentId;
                partial.quantity = e.filledQuantity;
                partial.price = e.averagePrice;
                partial.lastTradePrice = e.averagePrice;
                partial.action = 'Buy';
                partial.status = 'COMPLETE';
                partial.user = userId;
                partial.broker = 'prism';
                partial.brokerOrderId = orderId;
                partial.partOfLiveOrder = !e.orderTerminal; // the poller books what fills after this
                await bookkeeping.recordFill(partial);
                // Booked and over at the broker: nothing is left for the poller.
                if (e.orderTerminal) untrackPendingPrismLimitOrder(orderId);
            }
            throw e;
        }

        const trade = new Trade();
        trade.tsym = tradingSymbol;
        trade.token = instrumentId;
        trade.quantity = quantity;
        trade.price = fillPrice;
        trade.lastTradePrice = fillPrice;
        trade.action = 'Buy';
        trade.status = 'COMPLETE';
        trade.user = userId;
        trade.broker = 'prism';
        trade.brokerOrderId = orderId;

        await bookkeeping.recordFill(trade);
        return trade;
    });
}

// ButterflyStrategy's narrow sell-to-open exception ONLY. Must poll real order status via
// waitForPrismBuyFill (the same helper buyOnPrism's verified path above uses - it is
// direction-agnostic, just polls getOrderStatus(orderId), so it's reusable here as-is)
// rather than trusting an immediate "ORDERED" response the way the bare buyContract/
// sellContract helpers at the top of this file do (see their own comment on that gap) -
// an unconfirmed fill here would leave the strategy believing it holds a short leg it
// doesn't actually hold. Throws (doesn't guess) if the fill never confirms, so
// placeSellLegs sees this as a failed leg and runs its buy-back-the-other-leg unwind,
// not a silent phantom short.
export async function enterShortOnPrism(userId: string, tradingSymbol: string, instrumentId: string, quantity: number, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<Trade> {
    const prism = Prism.getInstance();
    const limitPrice = await orderPriceOf({ side: 'SELL', tsym: tradingSymbol, token: instrumentId, exchange, broker: 'prism' });
    Log.log(`[order] [BUTTERFLY] Short-entry (sell-to-open) (Prism) ${tradingSymbol} qty=${quantity} @ ${limitPrice} for ${userId}`);
    const { orderId } = await prism.placeLimitSellBare(tradingSymbol, instrumentId, quantity, limitPrice, userId, exchange);
    const fillPrice = await waitForPrismBuyFill(orderId, tradingSymbol, userId);

    const trade = new Trade();
    trade.tsym = tradingSymbol;
    trade.token = instrumentId;
    trade.quantity = quantity;
    trade.price = fillPrice;
    trade.lastTradePrice = fillPrice;
    trade.action = 'SellToOpen';
    trade.status = 'COMPLETE';
    trade.user = userId;
    trade.broker = 'prism';
    trade.brokerOrderId = orderId;

    await bookkeeping.recordShortFill(trade);
    return trade;
}

// Closes a short opened by enterShortOnPrism. Mirrors buyOnPrism's verified (non-cover)
// path exactly - same waitForPrismBuyFill poll discipline - but records via
// recordShortFill with action='BuyToClose' so bookkeeping's long-only Buy branch never
// mistakes this for a new long position.
export async function buyToClosePrism(userId: string, tradingSymbol: string, instrumentId: string, quantity: number, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<Trade> {
    const prism = Prism.getInstance();
    const limitPrice = await orderPriceOf({ side: 'BUY', tsym: tradingSymbol, token: instrumentId, exchange, broker: 'prism' });
    Log.log(`[order] [BUTTERFLY] Buy-to-close (Prism) ${tradingSymbol} qty=${quantity} @ ${limitPrice} for ${userId}`);
    const { orderId } = await prism.placeLimitBuyBare(tradingSymbol, instrumentId, quantity, limitPrice, userId, exchange);
    const fillPrice = await waitForPrismBuyFill(orderId, tradingSymbol, userId);

    const trade = new Trade();
    trade.tsym = tradingSymbol;
    trade.token = instrumentId;
    trade.quantity = quantity;
    trade.price = fillPrice;
    trade.lastTradePrice = fillPrice;
    trade.action = 'BuyToClose';
    trade.status = 'COMPLETE';
    trade.user = userId;
    trade.broker = 'prism';
    trade.brokerOrderId = orderId;

    await bookkeeping.recordShortFill(trade);
    return trade;
}

// Prism's contract master (NFO_symbols.txt) and order path are NFO-only: a BFO (SENSEX) request would resolve nothing or hit the wrong
// instrument, so it fails loudly instead of being treated as NFO.
function assertPrismExchange(op: string, exchange?: string): void {
    if (exchange !== undefined && exchange !== 'NFO') throw new Error(`${op}: Prism supports NFO only (got ${exchange})`);
}

export async function squareOffOnPrism(userId: string, tsym: string, quantity: number, exchange?: string, freezeQty?: number): Promise<Trade> {
    assertPrismExchange('squareOffOnPrism', exchange);
    // Same in-flight guard as the other brokers (broker-prefixed key), so a manual square-off and an exitMonitor stop cannot both sell.
    const pendingKey = `prism:${userId}:${tsym}`;
    if (bookkeeping.pendingSquareOffs.has(pendingKey)) {
        Log.log(`[order] squareOffOnPrism: square-off for ${tsym} (${userId}) already in flight - ignoring duplicate call`);
        throw new Error(`Square-off for ${tsym} is already in progress for ${userId}`);
    }
    bookkeeping.pendingSquareOffs.add(pendingKey);
    try {
        return await squareOffOnPrismUnguarded(userId, tsym, quantity, freezeQty);
    } finally {
        bookkeeping.pendingSquareOffs.delete(pendingKey);
    }
}

async function squareOffOnPrismUnguarded(userId: string, tsym: string, quantity: number, freezeQty?: number): Promise<Trade> {
    // This broker's rows only (an ant+prism pseudo-user can hold the same tsym on both).
    const isPrismRow = (t: Trade) => t.broker === undefined || t.broker === 'prism';
    const existing = bookkeeping.trades.find((t) => t.tsym === tsym && t.user === userId && isPrismRow(t));
    if (existing?.prismCoverOrderNo) {
        Log.log(`[order] Square-off ${tsym} qty=${quantity} for ${userId} via Prism exitCoverOrder (${existing.prismCoverOrderNo})`);
        await Prism.getInstance().exitCoverOrder(existing.prismCoverOrderNo);

        const trade = new Trade();
        trade.tsym = tsym;
        trade.token = existing.token;
        trade.quantity = quantity;
        trade.action = 'Sell';
        trade.status = 'COMPLETE';
        trade.user = userId;
        trade.broker = 'prism';
        // No separate fill-price signal from exit_order itself - same
        // last-seen-price fallback antExecutor.squareOffOnAnt uses for its
        // own exitBracketOrder path.
        trade.price = existing.lastTradePrice ?? existing.price ?? 0;

        await bookkeeping.recordFill(trade);
        return trade;
    }
    // A resting limit sell for this position (e.g. BulkPcr's target chunks) must come off first, or both could fill and oversell.
    const settled = await cancelRestingSellsAheadOfExit({
        pending: findPendingOrdersForSymbol(userId, tsym), cancel: cancelOrderOnPrism,
        openQuantity: () => bookkeeping.trades.find((t) => t.tsym === tsym && t.user === userId && isPrismRow(t))?.quantity,
        requested: quantity, label: `squareOffOnPrism ${tsym} (${userId})`,
    });
    if (!(settled.quantity > 0)) {
        Log.log(`[order] squareOffOnPrism: nothing left to sell for ${tsym} (${userId}) after resting sells settled`);
        return emptyExitTrade(userId, tsym, 'prism');
    }
    if (!freezeQty || settled.quantity <= freezeQty) return sellContract(userId, tsym, settled.quantity);
    return sellSplitOnPrism(userId, tsym, settled.quantity, freezeQty);
}

// A sell above one freeze order: every order is placed (paced by the order throttle) before any fill is waited for.
async function sellSplitOnPrism(userId: string, tsym: string, wanted: number, freezeQty: number): Promise<Trade> {
    assertNoPrismCover(userId, tsym);
    const prism = Prism.getInstance();
    const exchange: 'NFO' | 'BFO' = exchangeForTsym(tsym);
    const token = await prism.getToken(tsym);
    // One never-short check for the whole quantity (resting sells were cancelled above); the orders add up to no more than it allows.
    const quantity = await neverShortSellable({ ...ownerFields('prism', tsym, userId), label: `${tsym} (${userId}, Prism)`, quantity: wanted, livePosition: () => liveNetQuantityOnPrism(tsym), restingSellQuantity: 0, explainRefusal: () => bookkeeping.explainNeverShort('prism', tsym) });
    const waits: Promise<{ trade?: Trade; error?: any }>[] = [];
    let placementFailure: { error: any } | undefined;
    for (const chunk of splitIntoFreezeQtyChunks(quantity, freezeQty)) {
        try {
            await throttleOrderPlacement('prism');
            const limitPrice = await exitPriceOnPrism(tsym, exchange);
            const { orderId } = await prism.placeLimitSellBare(tsym, token, chunk, limitPrice, userId, exchange);
            if (waits.length === 0) exitMonitor.noteExitOrderSent('prism', userId, tsym);
            waits.push(settlePrismSell(userId, tsym, token, orderId, chunk, limitPrice).then((trade) => ({ trade }), (error) => ({ error })));
        } catch (error) {
            if (waits.length === 0) throw error;
            placementFailure = { error };
            break;
        }
    }
    const outcomes = await Promise.all(waits);
    let filled = 0;
    let value = 0;
    for (const { trade, error } of outcomes) {
        const q = trade ? trade.quantity : Number(error?.filledQuantity) > 0 ? Number(error.filledQuantity) : 0;
        filled += q;
        value += q * (trade ? trade.price : Number(error?.averagePrice ?? 0));
    }
    const failure = outcomes.find((o) => o.error) ?? placementFailure;
    if (failure) {
        throw Object.assign(new Error(`squareOffOnPrism: ${tsym} - sold ${filled}/${quantity}, the rest is not confirmed sold. Underlying error: ${failure.error?.message ?? failure.error}`),
            { partial: filled > 0, filledQuantity: filled, averagePrice: filled > 0 ? value / filled : 0 });
    }
    const total = Object.assign(new Trade(), outcomes[outcomes.length - 1].trade);
    total.quantity = filled;
    total.price = value / filled;
    return total;
}

// Returns immediately with {orderId} - fill arrives later via
// pollPendingPrismLimitOrders. Mirrors placeLimitSellBareOnAnt exactly -
// BulkPcrStrategy's target-hit exit on Prism.
export async function placeLimitSellBareOnPrism(userId: string, tradingSymbol: string, instrumentId: string, quantity: number, price: number, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<{ orderId: string; quantity: number }> {
    assertNoPrismCover(userId, tradingSymbol);
    quantity = await neverShortSellable({ ...ownerFields('prism', tradingSymbol, userId),
        label: `${tradingSymbol} (${userId}, Prism)`, quantity, livePosition: () => liveNetQuantityOnPrism(tradingSymbol),
        restingSellQuantity: prismRestingSells(userId, tradingSymbol).own, otherUsersRestingSellQuantity: prismRestingSells(userId, tradingSymbol).others, recheckIfFlat: true,
        explainRefusal: () => bookkeeping.explainNeverShort('prism', tradingSymbol),
    });
    Log.log(`[order] Bare Prism limit sell ${tradingSymbol} qty=${quantity} price=${price} for ${userId}`);
    const { orderId } = await Prism.getInstance().placeLimitSellBare(tradingSymbol, instrumentId, quantity, price, userId, exchange);
    trackPendingPrismLimitOrder({ orderId, userId, tradingSymbol, instrumentId, quantity, exchange, action: 'Sell', price });
    return { orderId, quantity }; // the quantity actually placed (the never-short guard may have clamped it)
}

// Returns immediately with {orderId} - the fill arrives later via pollPendingPrismLimitOrders. Mirrors placeLimitBuyBareOnKite
// (LegManager root refills, Recommendation / NiftyChange entries).
export async function placeLimitBuyBareOnPrism(userId: string, tradingSymbol: string, instrumentId: string, quantity: number, price: number, exchange: 'NFO' | 'BFO' = 'NFO'): Promise<{ orderId: string }> {
    assertPrismExchange('placeLimitBuyBareOnPrism', exchange);
    price = roundDownToTick(price); // a fixed (grid / fill-average) buy price is put on the 0.05 tick
    Log.log(`[order] Bare Prism limit buy ${tradingSymbol} qty=${quantity} price=${price} for ${userId}`);
    const { orderId } = await Prism.getInstance().placeLimitBuyBare(tradingSymbol, instrumentId, quantity, price, userId, exchange);
    trackPendingPrismLimitOrder({ orderId, userId, tradingSymbol, instrumentId, quantity, exchange, action: 'Buy', limitPrice: price });
    return { orderId };
}

// Same shape as getContractByPriceRangeOnKite (premium from ANT's option chain, the broker's own tradingSymbol). Prism's master has no
// lot size, so it comes from ANT's record for the same strike.
export async function getContractByPriceRangeOnPrism(
    underlyingLtp: number,
    optionType: 'CE' | 'PE',
    index: 'NIFTY' | 'SENSEX' = 'NIFTY',
    minPremium = 100,
    excludeStrikes: Set<number> = new Set(),
    skipNearestExpiryDay?: boolean,
    maxPremium?: number
): Promise<{ tradingSymbol: string; instrumentToken: number; lotSize: number; exchange: 'NFO' | 'BFO'; strike: number; premium: number; antToken: string }> {
    assertPrismExchange('getContractByPriceRangeOnPrism', index === 'SENSEX' ? 'BFO' : 'NFO');
    return pickContractByPremium(underlyingLtp, optionType, index, minPremium, excludeStrikes, (strike) => {
        const prismRow = PrismContractMaster.getInstance().findNearestExpiryOption(index, strike, optionType, 0, skipNearestExpiryDay);
        const antRow = AntContractMaster.getInstance().findNearestExpiryOption({ symbol: index, exch: 'NFO', strike, optionType, expiryOffset: 0, skipNearestExpiryDay });
        return { tradingSymbol: prismRow.tradingSymbol, instrumentToken: Number(prismRow.token), lotSize: Number(antRow.lotSize), exchange: 'NFO' as const };
    }, skipNearestExpiryDay, maxPremium);
}

// Cancels and untracks - mirrors kiteExecutor.cancelOrderOnKite.
// Without the untrack, the next pollPendingPrismLimitOrders tick would
// independently discover the same order CANCELLED and fire the
// cancelled-listener chain, re-placing a brand new resting sell for the
// quantity the caller just cancelled specifically to avoid double-selling
// (e.g. cancelAnyRestingLimitSell ahead of a force-close). See
// cancelOrderWithFillRecheck's own comment (BrokerExecutor.ts) for why
// untracking isn't unconditional.
export async function modifyLimitOrderOnPrism(orderId: string, tradingSymbol: string, quantity: number, price: number, exchange?: string): Promise<void> {
    assertPrismExchange('modifyLimitOrderOnPrism', exchange);
    await Prism.getInstance().modifyOrder(orderId, tradingSymbol, quantity, price, (exchange as 'NFO' | 'BFO') ?? 'NFO');
    setPendingPrismLimitOrderPrice(orderId, price);
}

export async function cancelOrderOnPrism(orderId: string, exchange?: string): Promise<void> {
    assertPrismExchange('cancelOrderOnPrism', exchange);
    const prism = Prism.getInstance();
    await cancelOrderWithFillRecheck({
        orderId,
        label: 'cancelOrderOnPrism',
        cancel: () => prism.cancelOrder(orderId),
        isFilled: async () => {
            const result = await prism.getOrderStatus(orderId);
            return { filledQuantity: result.filledQuantity ?? 0, terminal: result.status !== 'PENDING' };
        },
        untrack: () => untrackPendingPrismLimitOrder(orderId),
        beginCancel: () => beginCancelOfPendingPrismLimitOrders(orderId),
        endCancel: () => endCancelOfPendingPrismLimitOrders(orderId),
        silenceListeners: () => silenceListenersOfPendingPrismLimitOrders(orderId),
    });
}

async function liveNetQuantityOnPrism(tsym: string): Promise<number> {
    const positions = await Prism.getInstance().getPositions({ strict: true });
    const hit = (positions || []).find((p: any) => p.tsym === tsym);
    return Number(hit?.netqty ?? 0);
}

export async function getPositionsOnPrism(): Promise<BrokerPosition[]> {
    const positions = await Prism.getInstance().getPositions();
    return positions.map((p: any) => ({
        tradingSymbol: p.tsym,
        instrumentId: p.token,
        quantity: Number(p.netqty ?? 0),
        avgPrice: Number(p.netavgprc ?? 0),
        exchange: p.exch ?? 'NFO',
    }));
}
