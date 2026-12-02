import { fitToBudget } from '../../util/buyBudget';
import { ownerFields } from './neverShortClass';
import { recordOrderOwner } from './orderOwners';
import Log from '../../util/Log';
import Breeze from '../../breeze/Breeze';
import ANT from '../../ant/ANT';
import BreezeContractMaster, { FnoRecord, BreezeExchange, breezeShortNameFor, indexNameFor, strikeStepFor, breezeTsym, breezeLegacyTsym, parseBreezeTsym } from '../../breeze/BreezeContractMaster';
import AntContractMaster from '../../ant/AntContractMaster';
import BreezeOrderNotifyStream from '../../breeze/BreezeOrderNotifyStream';
import { Trade } from '../../model/model';
import { CALL, PUT } from '../../constants';
import type { MirrorHook } from './mirror';
import configService from '../../prism/ConfigService';
import { parseCanonicalSymbol } from '../../model/CanonicalSymbol';
import { getSpotLtp } from './spotQuote';
import bookkeeping from './bookkeeping';
import * as exitMonitor from './exitMonitor';
import { manualBuyChunked } from './chunkedOrder';
import { exchangeForTsym } from '../../util/underlyings';
import { BuyRequest, OptionExchange, cancelOrderWithFillRecheck, cancelRestingSellsAheadOfExit, neverShortSellable, OrderAlreadyFilledError, emptyExitTrade } from './BrokerExecutor';
import { estimateOptionPricesBatch } from './antExecutor';
import { setPendingBreezeLimitOrderPrice, trackPendingBreezeLimitOrder, untrackPendingBreezeLimitOrder, pendingBreezeOrderExchange, findPendingOrdersForSymbol as findPendingBreezeOrdersForSymbol, beginCancelOfBreezePendingLimitOrders, endCancelOfBreezePendingLimitOrders, silenceListenersOfBreezePendingLimitOrders, breezeRestingSells, awaitBreezeBuy } from './breezePendingLimitOrders';
import { roundToTick } from '../../util/tick';
import { orderPriceOf } from './orderPrice';
import { markNotPlaced } from '../../util/notPlaced';
import { fillWaitPlan, pushOrPause, BUY_FILL_WAIT } from '../../util/fillWait';
import { crossCheckQuote } from '../../util/quoteCrossCheck';
import { calendarDayUtc } from '../../util/expirySkip';

// ICICI Breeze execution, mirroring kiteExecutor.ts/antExecutor.ts's shape.
// Structurally different from both in one way: Breeze identifies a contract
// by a *structured* {stockCode, expiryDate, strikePrice, right} tuple, not a
// single numeric token/tradingsymbol - BreezeContractMaster.FnoRecord.token
// is still carried on Trade.token (same "opaque, already-resolved" contract
// per BrokerExecutor.ts's header comment) so squareOff/cancelOrder/generic
// buy() can recover the full tuple via findByToken.
//
// No bracket/cover-order protection here - CONFIRMED (not just unverified)
// via ICICI's own official API docs: "Placement, modification, or
// cancelation of Margin and Option Plus orders via the Breeze API is
// prohibited" (api.icicidirect.com/breezeapi/documents, Regulatory Changes
// section, checked 2026-09-17) - optionplus is the product type that would
// have carried a native stoploss. So every entry here is a deliberately
// unprotected "bare" buy (BuyRequest's own doc comment explicitly allows
// omitting target/stopLoss) - self-monitored protection (matching
// ContinuousStrategy's own pattern elsewhere in this codebase) is the only
// viable follow-up, not a native broker mechanism.
//
// ICICI rejects MARKET orders for the 'options' product (confirmed live:
// "Kindly pass 'limit' as parameter in order_type field instead of market") -
// every order here is a LIMIT priced at the current best bid/ask, matching
// the user's explicit choice this session (exact best price, no buffer).

// Push-based fill detection (BreezeOrderNotifyStream.waitForFill) with a
// REST-polling fallback (Breeze.getFillPrice) on any failure - identical
// shape to antExecutor.ts's enterPosition (see its comment on why: a
// waitForFill failure must never abort a trade that actually filled at the
// broker, only fall back to a slower-but-confirmed-working path). Push-path
// field-mapping is unverified as of writing (see BreezeOrderNotifyStream.ts's
// header caveat) - safe to ship ahead of that confirmation specifically
// because of this fallback.
// cancelOnTimeout: forwarded to Breeze.getFillPrice's REST fallback - pass
// false when the caller (squareOffOnBreeze) already cancels the order itself
// right after this throws, to avoid a redundant double-cancel each retry.
// Defaults come from fillWaitPlan (push + REST fallback bounded below the IPC timeout; the old 30 s + 12 x 5 s overran 90 s).
// `buy` (an entry buy): the order is waited for fillWait.BUY_FILL_WAIT before it is cancelled - the push alone first, then REST polls with
// the push still listened to. Sells and exits keep the short plan.
const BREEZE_FILL_PLAN = fillWaitPlan();
async function waitForBreezeFill(orderId: string, exchange: BreezeExchange, notifyTimeoutMs = BREEZE_FILL_PLAN.pushMs, restMaxAttempts = BREEZE_FILL_PLAN.restAttempts, restIntervalMs = BREEZE_FILL_PLAN.restIntervalMs, cancelOnTimeout = true, buy = false): Promise<number> {
    const started = Date.now();
    const notify = (ms: number) => BreezeOrderNotifyStream.getInstance().waitForFill(orderId, ms);
    try {
        const price = await notify(buy ? Math.min(notifyTimeoutMs, BUY_FILL_WAIT.ms) : notifyTimeoutMs);
        Log.log(`[order] Breeze order ${orderId} filled at ${price} via order-notify push`);
        return price;
    } catch (waitErr) {
        Log.log(`[order] waitForFill failed for Breeze order ${orderId} - falling back to REST fill check:`, waitErr);
        let pushed = false;
        const price = await (buy
            ? Breeze.getInstance().getFillPrice(exchange, orderId, restMaxAttempts, restIntervalMs, cancelOnTimeout, { until: started + BUY_FILL_WAIT.ms, pause: pushOrPause(notify, () => { pushed = true; }) })
            : Breeze.getInstance().getFillPrice(exchange, orderId, restMaxAttempts, restIntervalMs, cancelOnTimeout));
        Log.log(pushed ? `[order] Breeze order ${orderId} filled at ${price} via order-notify push`
            : `[order] REST fallback confirmed fill for Breeze order ${orderId} at ${price} (not confirmed during the order-notify wait; confirmed by REST order detail)`);
        return price;
    }
}

// waitForBreezeFill, but if the order ends partially filled (REST fallback throws driftCancelled with
// filledQuantity) the real partial is booked via `record` before the error is rethrown - otherwise it'd be an
// untracked position/sale at the broker. `buy`: an entry buy's longer wait.
async function waitForBreezeFillBooking(orderId: string, exchange: BreezeExchange, tpl: Partial<Trade>, record: (t: Trade) => Promise<unknown>, buy = false): Promise<number> {
    try {
        return await waitForBreezeFill(orderId, exchange, undefined, undefined, undefined, undefined, buy);
    } catch (e: any) {
        if (e?.driftCancelled && e.filledQuantity > 0) {
            const t = Object.assign(new Trade(), tpl, {
                quantity: e.filledQuantity,
                price: e.averagePrice,
                lastTradePrice: e.averagePrice,
                status: 'COMPLETE',
                broker: 'breeze',
                brokerOrderId: orderId,
                // An entry buy stays on the pending list (awaitBreezeBuy): a later, larger fill of the order is booked by the poller.
                ...(buy ? { partOfLiveOrder: true } : {}),
            });
            await record(t);
        }
        throw e;
    }
}

// Breeze's getOrderDetail / cancelOrder / getFillPrice are all keyed by exchangeCode. Every placement site knows its contract's
// exchange and passes it on explicitly. The only order-id-only entry point is a cancel by a caller that has just an id
// (cancelOrderBare): that resolves from the Mongo-backed pending limit-order record (it survives an `order` restart), and only an
// order that is neither passed nor tracked is looked up on both exchanges (probeOrderExchange) - never guessed as NFO.
// Distinct so a caller can tell "could not tell which exchange" from a broker failure.
export class BreezeExchangeUnknownError extends Error {
    constructor(orderId: string) {
        super(`Breeze order ${orderId}: exchange unknown (not passed, not a tracked pending order) - refusing to guess`);
        this.name = 'BreezeExchangeUnknownError';
    }
}

// An id-only cancel that is neither passed an exchange nor tracked: find the exchange the broker actually holds the order on, so
// the cancel and the fill re-check still run (throwing here would turn a recoverable cancel into a stuck exit). Only an order found
// on neither exchange is refused.
async function probeOrderExchange(orderId: string): Promise<BreezeExchange> {
    for (const candidate of ['NFO', 'BFO'] as const) {
        const info = await getBreezeOrderFillInfo(orderId, candidate).catch(() => null);
        if (info) {
            Log.log(`[order] Breeze order ${orderId}: exchange not passed or tracked - found it on ${candidate}`);
            return candidate;
        }
    }
    throw new BreezeExchangeUnknownError(orderId);
}

// Exported for chunkedBuyIndex's IPC handler (orderProcess.ts), which needs
// to resolve the contract/tsym once up front for the whole chunked sequence
// and compute a real pre-trade estimatedOrderValue - see BulkPcrStrategy's
// use of this in the plan.
// SENSEX contracts use the 'SENSEX' index name in their tsym (not ICICI's 'BSESEN' stockCode)
// so every tsym-keyed path in the app (bookkeeping lot size, BFO-vs-NFO inference via
// startsWith('SENSEX'), ANT-style tsyms) treats them the same as the ANT/Kite SENSEX legs.
export function tsymFor(record: FnoRecord): string {
    return breezeTsym(record.shortName, record.expiryDate, record.strikePrice, record.optionType as 'CE' | 'PE');
}

// The tsym a live Breeze position reports (ICICI stock_code 'BSESEN' -> 'SENSEX' prefix).
function tsymFromPosition(p: any, optionType: 'CE' | 'PE'): string {
    return breezeTsym(String(p.stock_code), String(p.expiry_date), p.strike_price, optionType);
}

// A position row answers to its own tsym and, for state written before the tsym carried the expiry, to the old expiry-less one.
function positionMatchesTsym(p: any, optionType: 'CE' | 'PE', tsym: string): boolean {
    return tsymFromPosition(p, optionType) === tsym || breezeLegacyTsym(String(p.stock_code), p.strike_price, optionType) === tsym;
}

// Breeze's expiryDate wire format is an ISO string anchored at 06:00 UTC for
// the given calendar date (confirmed live 2026-09-17 against a working
// getQuotes call: '2026-09-22T06:00:00.000Z' for 22-Sep-2026) - NOT simply
// `new Date(record.expiryDate).toISOString()`, which parses "DD-MMM-YYYY" as
// LOCAL midnight and would shift the date under this box's IST timezone.
// Built explicitly from the FnoRecord's own DD-MMM-YYYY string to avoid that.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function expiryToIso(expiryDate: string): string {
    const [day, mon, year] = expiryDate.split('-');
    const month = MONTHS.indexOf(mon);
    if (month === -1) throw new Error(`Unrecognized Breeze expiryDate format: ${expiryDate}`);
    return new Date(Date.UTC(Number(year), month, Number(day), 6, 0, 0)).toISOString();
}

async function getOptionQuote(record: FnoRecord): Promise<{ bestBid: number; bestAsk: number; ltp: number }> {
    try {
        const result = await Breeze.getInstance().getQuotes({
            stockCode: record.shortName,
            exchangeCode: record.exchange,
            productType: 'options',
            expiryDate: expiryToIso(record.expiryDate),
            right: record.optionType === 'CE' ? 'call' : 'put',
            strikePrice: record.strikePrice,
        });
        const q = Array.isArray(result?.Success) ? result.Success[0] : result?.Success;
        if (!q) throw new Error(`No quote available for ${tsymFor(record)}`);
        const bestBid = Number(q.best_bid_price);
        const bestAsk = Number(q.best_offer_price);
        // A zero/NaN side is unusable as a limit price (ICICI rejects price 0), so treat
        // it the same as a failed call and fall through to the ANT-priced fallback.
        if (bestBid > 0 && bestAsk > 0) return { bestBid, bestAsk, ltp: Number(q.ltp) };
        throw new Error(`Breeze quote for ${tsymFor(record)} has no bid/ask (bid=${q.best_bid_price}, ask=${q.best_offer_price})`);
    } catch (e: any) {
        // Breeze's contract-quote endpoint intermittently returns a generic nginx error page
        // (seen live 2026-09-23 and 2026-10-19) while the rest of its API keeps working. Every
        // caller here (buy at ask, sell at bid, square-off retries) needs a marketable limit, so
        // price off ANT's option-chain LTP with the same 5% buffer as the Kite path instead
        // of failing the entry/exit outright. Placement itself still goes through Breeze.
        Log.log(`[order] Breeze option quote failed for ${tsymFor(record)} (${String(e?.message ?? e).slice(0, 120)}) - falling back to ANT-priced bid/ask`);
        // ANT's option chain covers only each index's nearest expiry - for anything else a strike
        // match would silently price a different contract, so surface the original failure.
        const index = indexNameFor(record.shortName);
        const nearest = await BreezeContractMaster.getInstance().findNearestExpiryOption(Number(record.strikePrice), record.optionType as 'CE' | 'PE', record.shortName).catch(() => undefined);
        if (!nearest || nearest.expiryDate !== record.expiryDate) throw e;
        const strike = Number(record.strikePrice);
        const data = (await estimateOptionPricesBatch(index, [{ strike, optionType: record.optionType }])).get(`${strike}_${record.optionType}`);
        if (!data || !(data.premium > 0)) throw new Error(`No Breeze quote and no ANT price estimate available for ${tsymFor(record)}`);
        return {
            bestBid: Math.max(0.05, roundToTick(data.premium * 0.95)),
            bestAsk: roundToTick(data.premium * 1.05),
            ltp: data.premium,
        };
    }
}

// Breeze's own best bid / best offer / ltp for one contract, exactly as getQuotes returns them (0 for a missing side). The raw read behind the
// central order price (orderPrice.ts): no cross-check, no ANT fallback - a failed call throws to the caller.
export async function breezeBookQuote(tradingSymbol: string, antToken: string): Promise<{ bid: number; ask: number; ltp: number }> {
    const record = await resolveBreezeContract(tradingSymbol, antToken);
    const result = await Breeze.getInstance().getQuotes({
        stockCode: record.shortName,
        exchangeCode: record.exchange,
        productType: 'options',
        expiryDate: expiryToIso(record.expiryDate),
        right: record.optionType === 'CE' ? 'call' : 'put',
        strikePrice: record.strikePrice,
    });
    const q = Array.isArray(result?.Success) ? result.Success[0] : result?.Success;
    if (!q) throw new Error(`No Breeze quote available for ${tsymFor(record)}`);
    const n = (v: any): number => (Number(v) > 0 ? Number(v) : 0);
    return { bid: n(q.best_bid_price), ask: n(q.best_offer_price), ltp: n(q.ltp) };
}

// A Breeze contract quote can be STALE: live 2026-11-13 the Breeze quote for NIFTY17NOV2625100CE returned best_offer_price 155.85 at 13:02:30 and
// the identical 155.85 at 13:18:30, although the contract's resting sell had filled at 165.35 one second earlier and Kite/ANT priced it ~165-173.
// A limit buy "at best ask" 155.85 sat unfilled (30 s push wait, REST poll, cancel), and the next root (NIFTY17NOV2625150CE @131.85) did the
// same. A limit buy above the real ask still fills AT the ask and a limit sell below the real bid fills AT the bid, so the limit is widened to
// the safest of every source: buys take the highest of Breeze's ask / Breeze's ltp / ANT's live ask / ANT's live ltp; sells the lowest of Breeze's
// bid / ANT's live bid. `live` is ANT's ScripDetails for the same contract (null when unavailable: Breeze's own numbers are then used as before).
async function getGuardedOptionQuote(contract: FnoRecord, antToken: string): Promise<{ bestBid: number; bestAsk: number; ltp: number }> {
    const q = await getOptionQuote(contract);
    let live: { ltp: number; bid: number; ask: number } | null = null;
    try {
        live = await ANT.getInstance().getLiveQuote(contract.exchange, String(antToken));
    } catch (e: any) {
        Log.log(`[order] ANT live quote unavailable to cross-check the Breeze quote of ${tsymFor(contract)} (${String(e?.message ?? e).slice(0, 100)}) - using Breeze's own`);
    }
    const g = crossCheckQuote(q, live);
    if (g.widened) Log.log(`[order] Breeze quote of ${tsymFor(contract)} looks stale: bid/ask ${q.bestBid}/${q.bestAsk} ltp ${q.ltp} vs ANT ltp ${live?.ltp} bid/ask ${live?.bid}/${live?.ask} - limit widened to bid ${g.bestBid} / ask ${g.bestAsk}`);
    return { bestBid: g.bestBid, bestAsk: g.bestAsk, ltp: q.ltp };
}

// Breeze's own getQuotes has been observed live 2026-09-23 returning a
// generic nginx "resource unavailable" page for this exact contract-quote
// call - genuine API/infra flakiness (Breeze's session/auth/trades endpoints
// kept working in the same window), not a business error there's a param fix
// for. kiteExecutor.ts's getMarketableKitePrice already works around
// the identical class of problem for Kite (whose own quote/LTP endpoint
// isn't usable at all for this account) by pricing off ANT's feed instead -
// applying the same pattern here for Breeze's BUY entry pricing: ANT's LTP,
// buffered 1% and tick-rounded, exactly like getMarketableKitePrice's own
// BUY case. Breeze's own API is still used for the actual order placement -
// only pricing is rerouted.
//
// Uses estimateOptionPricesBatch (option-chain based), NOT estimateOptionPrice
// (single-quote/OHLC based) - confirmed live 2026-09-23 that estimateOptionPrice
// hit ANT's OHLC endpoint's documented 429 rate limit here (see
// estimateOptionPricesBatch's own comment: "the OHLC endpoint rate-limits
// (429) after just 1-2 rapid calls"). getContractByPriceRangeOnBreeze right
// below already uses the batch helper for the identical reason.
export async function getMarketableBreezeBuyPrice(contract: FnoRecord): Promise<number> {
    const strike = Number(contract.strikePrice);
    const premiumData = await estimateOptionPricesBatch(indexNameFor(contract.shortName), [{ strike, optionType: contract.optionType }]);
    const data = premiumData.get(`${strike}_${contract.optionType}`);
    if (!data) throw new Error(`No ANT price estimate available for ${tsymFor(contract)}`);
    // The option chain's LTP lags a fast expiry-day option (live 2026-10-22 13:00: priced the Breeze buy
    // at 125.05 while the contract traded ~129-132, so the limit never filled, twice). Prefer ANT's live
    // ScripDetails LTP for the same contract, as kiteExecutor/antExecutor do; fall back to the chain.
    let ltp = data.premium;
    try {
        const exch = indexNameFor(contract.shortName) === 'SENSEX' ? 'BFO' : 'NFO';
        ltp = (await ANT.getInstance().getLiveQuote(exch, data.antToken)).ltp;
    } catch (liveErr: any) {
        Log.log(`[order] ANT live quote unavailable for Breeze pricing of ${tsymFor(contract)} (${liveErr?.message ?? liveErr}) - using option-chain LTP`);
    }
    return roundToTick(ltp * 1.01);
}

async function placeLimitOptionOrder(
    record: FnoRecord,
    action: 'buy' | 'sell',
    quantity: number,
    price: number
): Promise<{ orderId: string }> {
    const { orderId } = await Breeze.getInstance().placeOrder({
        stockCode: record.shortName,
        exchangeCode: record.exchange,
        product: 'options',
        action,
        orderType: 'limit',
        quantity: String(quantity),
        price: String(price),
        validity: 'day',
        disclosedQuantity: '0',
        expiryDate: expiryToIso(record.expiryDate),
        right: record.optionType === 'CE' ? 'call' : 'put',
        strikePrice: record.strikePrice,
        userRemark: 'BreezeIntegration', // ICICI rejects non-alphanumeric user_remark (confirmed live)
    });
    return { orderId };
}

export interface BuyIndexOnBreezeRequest {
    userId: string;
    right: string; // constants.CALL ('call') or PUT ('put')
    index?: 'NIFTY' | 'SENSEX'; // defaults to NIFTY
    quantity?: number; // defaults to the resolved contract's own lot size
    targetPoints?: number;
    stopLossPoints?: number;
}

// Live spot for the underlying. NIFTY: its NSE cash quote. SENSEX: Breeze has no usable BSE cash
// quote for it (BSESEN on BSE returns no data, checked live 2026-10-21), but every BFO option quote
// carries the underlying's spot_price field - read it off the nearest-expiry contract.
async function getBreezeSpot(index: 'NIFTY' | 'SENSEX'): Promise<number> {
    const breeze = Breeze.getInstance();
    if (index === 'NIFTY') {
        const niftyQuote = await breeze.getQuotes({ stockCode: 'NIFTY', exchangeCode: 'NSE', productType: 'cash' });
        const spotRecord = Array.isArray(niftyQuote?.Success) ? niftyQuote.Success[0] : niftyQuote?.Success;
        const ltp = Number(spotRecord?.ltp);
        if (!ltp) throw new Error('Could not fetch a live NIFTY spot quote');
        return ltp;
    }
    const anyStrike = await BreezeContractMaster.getInstance().findNearestExpiryAnyStrike('SENSEX');
    const quote = await breeze.getQuotes({
        stockCode: anyStrike.shortName,
        exchangeCode: anyStrike.exchange,
        productType: 'options',
        expiryDate: expiryToIso(anyStrike.expiryDate),
        right: 'call',
        strikePrice: anyStrike.strikePrice,
    });
    const q = Array.isArray(quote?.Success) ? quote.Success[0] : quote?.Success;
    const ltp = Number(q?.spot_price);
    if (!ltp) throw new Error('Could not fetch a live SENSEX spot quote (BFO option spot_price)');
    return ltp;
}

// Checked before any order call, so a refusal here means nothing was sent: it is marked as definitely not placed and the caller may try again.
async function requireBreezeSession(): Promise<void> {
    if (!(await Breeze.getInstance().hasValidSession())) throw markNotPlaced(new Error('Breeze session not active - complete /breeze/login first.'));
}

export async function buyIndexOnBreeze(req: BuyIndexOnBreezeRequest): Promise<Trade> {
    const breeze = Breeze.getInstance();
    await requireBreezeSession();

    const optionType: 'CE' | 'PE' = req.right === CALL ? 'CE' : 'PE';
    const index = req.index === 'SENSEX' ? 'SENSEX' : 'NIFTY';
    const spotLtp = await getBreezeSpot(index);

    const contract = await BreezeContractMaster.getInstance().findATMOption(AntContractMaster.getInstance().entryStrike(spotLtp, optionType, index), optionType, index);
    const quantity = req.quantity ?? contract.lotSize;
    const tsym = tsymFor(contract);
    const buyPrice = await orderPriceOf({ side: 'BUY', tsym, token: contract.token, exchange: contract.exchange as 'NFO' | 'BFO', broker: 'breeze' });

    Log.log(`[order] Buying ${tsym} qty=${quantity} @ ${buyPrice} (limit at the best bid) for ${req.userId} via Breeze`);
    const { orderId } = await placeLimitOptionOrder(contract, 'buy', quantity, buyPrice);
    return awaitBreezeBuy({ orderId, userId: req.userId, tradingSymbol: tsym, antToken: contract.token, quantity, exchange: contract.exchange }, async () => {
        const entryPrice = await waitForBreezeFillBooking(orderId, contract.exchange, { tsym, token: contract.token, action: 'Buy', right: req.right, user: req.userId, targetPoints: req.targetPoints }, (t) => bookkeeping.recordFill(t), true);
        Log.log(`[order] Filled ${tsym} at ${entryPrice} for ${req.userId} via Breeze`);

        const trade = new Trade();
        trade.tsym = tsym;
        trade.token = contract.token;
        trade.quantity = quantity;
        trade.price = entryPrice;
        trade.lastTradePrice = entryPrice;
        trade.action = 'Buy';
        trade.status = 'COMPLETE';
        trade.right = req.right;
        trade.user = req.userId;
        trade.broker = 'breeze';
        trade.brokerOrderId = orderId;
        trade.targetPoints = req.targetPoints;

        // Breeze has no broker-side bracket (see file header), so a requested target AND stop are enforced by the in-app exitMonitor off
        // live ticks (breeze feed, Breeze's own contract token). Without them the position is deliberately unprotected, as before.
        const hasExit = (req.targetPoints ?? 0) > 0 && (req.stopLossPoints ?? 0) > 0;
        if (hasExit) {
            trade.targetPrice = roundToTick(entryPrice + (req.targetPoints as number));
            trade.stopLossPrice = roundToTick(entryPrice - (req.stopLossPoints as number));
        }
        await bookkeeping.recordFill(trade);
        if (hasExit && trade.token) exitMonitor.registerTrade(trade, exchangeForTsym(tsym), 'breeze');
        return trade;
    });
}

// Restart-safety fallback: bookkeeping.trades is in-memory only and has no
// Breeze restart-reconciliation yet (unlike Kite/ANT's
// reconcileKitePositions/reconcileAntPositions - a real, deliberately
// deferred gap, not this pass's scope). Rather than leave a position that
// happens to outlive an `order` restart unclosable, fall back to asking
// Breeze's own live positions for the contract details directly - the same
// "broker is the source of truth" principle those other reconcile functions
// already use, just applied on demand instead of at startup.
async function resolveOpenBreezeContract(tsym: string, existingToken: string | undefined): Promise<FnoRecord> {
    if (existingToken) {
        const contract = await BreezeContractMaster.getInstance().findByToken(existingToken);
        if (contract) return contract;
    }
    const positionsResult = await Breeze.getInstance().getPortfolioPositions();
    const rows = Array.isArray(positionsResult?.Success) ? positionsResult.Success : [];
    for (const p of rows) {
        const optionType = p.right === 'Call' ? 'CE' : p.right === 'Put' ? 'PE' : undefined;
        if (!optionType) continue;
        if (positionMatchesTsym(p, optionType, tsym)) {
            const contract = await BreezeContractMaster.getInstance().findOption(p.stock_code, p.expiry_date, Number(p.strike_price), optionType);
            if (contract) return contract;
        }
    }
    throw new Error(`No open Breeze position found for ${tsym} - checked bookkeeping and live broker positions`);
}

// minSellPrice: a target exit's floor - each attempt's limit is never below it (a best bid under the floor rests at the floor).
export async function squareOffOnBreeze(userId: string, tsym: string, quantity: number, minSellPrice?: number): Promise<Trade> {
    const pendingKey = `breeze:${userId}:${tsym}`;
    if (bookkeeping.pendingSquareOffs.has(pendingKey)) {
        Log.log(`[order] squareOffOnBreeze: square-off for ${tsym} (${userId}) already in flight - ignoring duplicate call`);
        throw new Error(`Square-off for ${tsym} is already in progress for ${userId}`);
    }
    bookkeeping.pendingSquareOffs.add(pendingKey);

    try {
        const existing = bookkeeping.trades.find((t) => t.tsym === tsym && t.user === userId);
        const contract = await resolveOpenBreezeContract(tsym, existing?.token);

        // A single static-price limit sell can rest unfilled indefinitely if
        // price moves away before it's marketable (confirmed live 2026-09-21:
        // BulkPcrStrategy's target-hit sell placed a limit at bestBid, price
        // fell away, the order never filled, and chunkedSquareOff timed out
        // at the (then-90s) order-IPC boundary with the position still open
        // and the stale order still resting - see CLAUDE.md's code-review
        // note). ICICI rejects true market orders for options (see this
        // file's header comment), so the fix is to re-price against a fresh
        // best bid and retry, cancelling the previous attempt's stale order
        // each time. Each attempt is capped short (8s push wait + 1x7s REST
        // poll, ~15s), so maxAttempts=4 is ~60s worst case for one chunk -
        // this can be called up to 8 times sequentially for BulkPcrStrategy's
        // full 13975 qty (NIFTY's 1755 freeze cap), which is why
        // OrderClient.chunkedSquareOff/chunkedBuyIndex now use a 15-minute
        // IPC timeout instead of the 90s default every other (single-order)
        // request type keeps - see OrderClient.ts's CHUNKED_ORDER_TIMEOUT_MS.
        // Records one confirmed fill (full or partial) and folds it into the
        // running totals below - NOT necessarily the outer `quantity`
        // parameter. A resting sell can genuinely partially fill before its
        // remainder is cancelled (confirmed live field shape - see
        // getBreezeOrderFillInfo's comment); recording the full requested
        // quantity for a partial fill would silently book MORE as sold than
        // actually happened, leaving a real residual position untracked and
        // unclosable - see docs/status/gaps.md's "Partial-fill accounting" entry. Each
        // call here represents one broker fill event, same as a normal
        // multi-chunk fill sequence.
        const buildSellTrade = (orderId: string, exitPrice: number, filledQty: number): Trade => {
            const trade = new Trade();
            trade.tsym = tsym;
            trade.token = contract.token;
            trade.quantity = filledQty;
            trade.price = exitPrice;
            trade.action = 'Sell';
            trade.status = 'COMPLETE';
            trade.user = userId;
            trade.broker = 'breeze';
            trade.brokerOrderId = orderId;
            return trade;
        };
        const recordSellFill = async (orderId: string, exitPrice: number, filledQty: number): Promise<void> => {
            await bookkeeping.recordFill(buildSellTrade(orderId, exitPrice, filledQty));
        };

        // A sell that could neither be cancelled nor confirmed closed may still rest and fill. Nothing of it is booked here (an order id books once): it
        // goes on the pending list, so every later sell counts or cancels it first and the poller books its fill when it ends. Quiet: no strategy
        // placed it as a resting order, so its cancel is not reported to them.
        const keepUnsettled = (orderId: string, qty: number, price: number): void => trackPendingBreezeLimitOrder(
            { orderId, userId, tradingSymbol: tsym, antToken: contract.token, quantity: qty, exchange: contract.exchange, action: 'Sell', price, quiet: true });

        const maxAttempts = 4;
        let lastErr: unknown;
        // remainingQty shrinks only on a BROKER-CONFIRMED partial fill (via
        // OrderAlreadyFilledError.filledQuantity below) - every attempt
        // places a fresh order for whatever's still genuinely unsold, so a
        // multi-attempt partial sequence (e.g. 2 partial fills then a full
        // fill of the remainder) is folded into one correct total instead of
        // over/under-selling across attempts.
        // A resting limit sell for this position (e.g. BulkPcr's target chunks) must come off first, or both could fill and oversell.
        const openOnBreeze = () => bookkeeping.trades.find((t) => t.tsym === tsym && t.user === userId)?.quantity;
        const settled = await cancelRestingSellsAheadOfExit({
            pending: findPendingBreezeOrdersForSymbol(userId, tsym), cancel: cancelOrderOnBreeze, openQuantity: openOnBreeze, requested: quantity, label: `squareOffOnBreeze ${tsym} (${userId})`,
        });
        if (!(settled.quantity > 0)) {
            Log.log(`[order] squareOffOnBreeze: nothing left to sell for ${tsym} (${userId}) after resting sells settled`);
            return emptyExitTrade(userId, tsym, 'breeze');
        }
        // Resting sells were cancelled above, so none count against the live position.
        let remainingQty = await neverShortSellable({ ...ownerFields('breeze', tsym, userId), label: `${tsym} (${userId}, Breeze)`, quantity: settled.quantity, livePosition: () => getLiveNetQuantity(tsym), restingSellQuantity: 0, explainRefusal: () => bookkeeping.explainNeverShort('breeze', tsym) });
        let bookingFailure: unknown; // a confirmed fill that could not be booked - reported, never retried with a fresh sell
        // Why the retry loop stopped early (one variable, so the two reasons cannot drift apart):
        //  'resting-order' - an order we could neither cancel nor confirm closed: it may still be resting at the broker
        //  'unbooked-fill' - a confirmed fill that could not be booked
        let stopReason: 'resting-order' | 'unbooked-fill' | undefined;
        let totalFilledQty = 0;
        let totalFilledValue = 0;
        let lastOrderId = '';
        for (let attempt = 1; attempt <= maxAttempts && remainingQty > 0 && !stopReason; attempt++) {
            const { bestBid } = await getOptionQuote(contract);
            const sellPrice = minSellPrice !== undefined ? Math.max(bestBid, minSellPrice) : bestBid;
            Log.log(`[order] Squaring off ${tsym} qty=${remainingQty}/${quantity} @ ${sellPrice} (limit, attempt ${attempt}/${maxAttempts}) for ${userId} via Breeze`);
            const { orderId } = await placeLimitOptionOrder(contract, 'sell', remainingQty, sellPrice);
            lastOrderId = orderId;
            // The order's owner goes in the ledger the moment it exists (live 2026-12-02 SimpleContinuousStrategy-Breeze 202612023800004008: a sell that
            // part-filled 130 of 455 before its cancel was never tracked, its fill never booked, and the end-of-day sync found no owner for it).
            recordOrderOwner(orderId, userId, 'breeze');
            try {
                const exitPrice = await waitForBreezeFill(orderId, contract.exchange, 8000, 1, 7000, false);
                await recordSellFill(orderId, exitPrice, remainingQty);
                totalFilledQty += remainingQty;
                totalFilledValue += remainingQty * exitPrice;
                remainingQty = 0;
                break;
            } catch (e) {
                lastErr = e;
                Log.log(`[order] Square-off attempt ${attempt}/${maxAttempts} for ${tsym} did not fully fill - cancelling stale order and re-pricing:`, e);
                try {
                    await cancelOrderOnBreeze(orderId, contract.exchange);
                    // Cancel succeeded with no OrderAlreadyFilledError thrown -
                    // cancelOrderWithFillRecheck's own recheck positively
                    // confirmed 0 filled, so remainingQty is unchanged and the
                    // next attempt re-prices the SAME full remaining quantity.
                } catch (cancelErr) {
                    if (cancelErr instanceof OrderAlreadyFilledError) {
                        // cancelOrderOnBreeze's own recheck already positively
                        // confirmed this order filled - cancelErr.filledQuantity
                        // is the real amount (may be LESS than remainingQty, a
                        // genuine partial fill whose rest got cancelled). It
                        // just doesn't carry the price itself. Retry fetching
                        // it rather than giving up after one flaky call: we
                        // already KNOW it's filled, so a getFillPrice hiccup
                        // here must not fall through to placing a fresh sell
                        // for a quantity that includes the already-sold part
                        // (confirmed via code review: the single-attempt,
                        // 0-retry fetch below is appropriate ONLY for the "not
                        // actually confirmed" case right below it, not this one).
                        //
                        // If even the retries fail, don't fall through to the
                        // outer loop's next attempt either (that's still the
                        // same double-sell this whole branch exists to avoid)
                        // - surface the failure instead. bookkeeping.trades
                        // stays (harmlessly) stale until the next full
                        // position reconcile (reconcileBreezePositions, run
                        // at order-process startup and on a Breeze re-login)
                        // picks it up - NOT pollPendingBreezeLimitOrders,
                        // which never learns about this order in the first
                        // place: placeLimitOptionOrder (used here) never
                        // calls trackPendingBreezeLimitOrder, only
                        // placeLimitBuyBareOnBreeze/placeLimitSellBareOnBreeze
                        // do (confirmed via code review - an earlier version
                        // of this comment wrongly claimed that poller as a
                        // safety net for this specific order).
                        const filledQty = cancelErr.filledQuantity;
                        let lateFillPrice: number;
                        try {
                            // The order record's own average price first: it is the price of exactly the quantity the cancel recheck confirmed (filledQty).
                            // getFillPrice reads a part-filled-then-cancelled record as 'filled=0' when Breeze leaves pending_quantity at the full order
                            // quantity (live 2026-12-02: status 'Partially Executed And Cancelled', 130 of 455 filled @ 160.10) and then threw, so the
                            // fill was never booked.
                            let recordPrice = 0;
                            try { recordPrice = (await getBreezeOrderFillInfo(orderId, contract.exchange))?.avgPrice ?? 0; } catch { recordPrice = 0; }
                            lateFillPrice = recordPrice > 0 ? recordPrice : await Breeze.getInstance().getFillPrice(contract.exchange, orderId, 3, 2000);
                        } catch (fillPriceErr) {
                            // Deliberately NOT wrapping the recordSellFill call
                            // below in this same catch (confirmed via code
                            // review) - a bookkeeping/Mongo failure there is a
                            // different problem than a price-fetch failure,
                            // and would otherwise get misreported under this
                            // "fetching its price failed" message.
                            Log.log(`[order] Square-off order ${orderId} confirmed already filled (qty=${filledQty}) but fetching its price failed after retries - not retrying a fresh sell (would double-sell); leaving it on the pending list so the poller books it:`, fillPriceErr);
                            keepUnsettled(orderId, remainingQty, sellPrice);
                            throw fillPriceErr;
                        }
                        Log.log(`[order] Square-off order ${orderId} confirmed already filled qty=${filledQty} at ${lateFillPrice} during cancel - recording it${filledQty < remainingQty ? ' and retrying the genuine remainder' : ''}`);
                        await recordSellFill(orderId, lateFillPrice, filledQty);
                        totalFilledQty += filledQty;
                        totalFilledValue += filledQty * lateFillPrice;
                        remainingQty -= filledQty;
                        continue;
                    }
                    // A cancel can legitimately fail for an unrelated reason
                    // too - Breeze gives no way to tell "already filled" apart
                    // from any other cancel failure in that case (unlike the
                    // branch above, cancelOrderOnBreeze's own recheck did NOT
                    // confirm a fill here). Check for an actual fill (and its
                    // real quantity, not just its price) before looping into a
                    // fresh sell, or a late fill plus a new order would sell
                    // part of the same position twice.
                    try {
                        const fillInfo = await getBreezeOrderFillInfo(orderId, contract.exchange);
                        if (!fillInfo) throw new Error('could not confirm order status');
                        if (!fillInfo.terminal) {
                            // Cancel failed AND this order is STILL genuinely
                            // resting (pending_quantity > 0) - true whether it
                            // has filled 0 or partially so far. We don't know
                            // whether it'll fill further or eventually get
                            // cancelled on its own. Placing a fresh order for
                            // "the remainder" here (even when filledQuantity
                            // is currently 0) would risk TWO live orders for
                            // the same quantity (this one, still resting,
                            // plus a new one) - a double-sell if both fill.
                            // Confirmed via code review: an earlier version
                            // only reached this branch when filledQuantity>0,
                            // so a still-resting, zero-fill-so-far order fell
                            // through to the catch below instead, which
                            // treated it as "safe to place a fresh order" -
                            // exactly the double-order risk this branch
                            // exists to prevent. The order is handed to the
                            // pending poller and no further order is placed.
                            lastErr = new Error(
                                `order ${orderId} would not cancel and is still resting live at the broker (filled so far: ${fillInfo.filledQuantity}/${remainingQty}) - stopping rather than risk a double-sell with a fresh order`
                            );
                            Log.log(`[order] Square-off for ${tsym}: ${(lastErr as Error).message}`);
                            stopReason = 'resting-order';
                            keepUnsettled(orderId, remainingQty, sellPrice);
                            break;
                        }
                        if (fillInfo.filledQuantity <= 0) throw new Error('not filled');
                        Log.log(`[order] Square-off order ${orderId} actually filled qty=${fillInfo.filledQuantity} at ${fillInfo.avgPrice} just as cancel was attempted - recording it${fillInfo.filledQuantity < remainingQty ? ' and retrying the genuine remainder' : ''}`);
                        // The fill is confirmed real: count it first, then book it. A bookkeeping failure here is NOT a cancel failure -
                        // falling through to a fresh sell for the same quantity would double-sell, so stop and surface it.
                        totalFilledQty += fillInfo.filledQuantity;
                        totalFilledValue += fillInfo.filledQuantity * fillInfo.avgPrice;
                        remainingQty -= fillInfo.filledQuantity;
                        try {
                            await recordSellFill(orderId, fillInfo.avgPrice, fillInfo.filledQuantity);
                        } catch (bookErr) {
                            Log.log(`[order] ALERT: Breeze square-off order ${orderId} for ${tsym} (${userId}) filled qty=${fillInfo.filledQuantity} but booking it failed - stopping (no fresh sell), reconcile must pick it up:`, bookErr);
                            bookingFailure = bookErr;
                            stopReason = 'unbooked-fill';
                        }
                        if (stopReason) break;
                    } catch (statusErr) {
                        if ((statusErr as Error)?.message === 'not filled') {
                            Log.log(`[order] Failed to cancel stale square-off order ${orderId}, which is closed with nothing filled:`, cancelErr);
                        } else {
                            // Neither cancelled nor readable: it may still rest, so no further sell goes beside it.
                            lastErr = new Error(`order ${orderId} would not cancel and its status cannot be read - it may still be resting at the broker; stopping rather than risk a double-sell`);
                            Log.log(`[order] ALERT: Square-off for ${tsym} (${userId}): ${(lastErr as Error).message}`, cancelErr);
                            stopReason = 'resting-order';
                            keepUnsettled(orderId, remainingQty, sellPrice);
                        }
                    }
                }
            }
        }
        if (bookingFailure !== undefined) {
            // Fills are real even if bookkeeping missed them (reconcile must pick them up): report them, and fail rather than
            // return a success trade for a position bookkeeping still shows open.
            throw Object.assign(
                new Error(`Square-off for ${tsym}: sold ${totalFilledQty}/${quantity} but booking a fill failed - not retrying (would double-sell): ${bookingFailure instanceof Error ? bookingFailure.message : bookingFailure}`),
                { filledQuantity: totalFilledQty, averagePrice: totalFilledQty > 0 ? totalFilledValue / totalFilledQty : 0, ...(stopReason === 'resting-order' ? { orderMayBeLive: true } : {}) }
            );
        }
        if (remainingQty > 0) {
            throw Object.assign(
                new Error(
                    `Square-off for ${tsym} failed to fill after ${maxAttempts} re-priced attempts - sold ${totalFilledQty}/${quantity}, ${remainingQty} still open: ${lastErr instanceof Error ? lastErr.message : lastErr}`
                ),
                // 'resting-order': a resting sell we could neither cancel nor confirm closed - a retry would sell next to it.
                { filledQuantity: totalFilledQty, averagePrice: totalFilledQty > 0 ? totalFilledValue / totalFilledQty : 0, ...(stopReason === 'resting-order' ? { orderMayBeLive: true } : {}) }
            );
        }
        // Summary only - NOT re-recorded via bookkeeping.recordFill (every
        // partial/full fill above was already recorded as it happened); this
        // is purely the return value callers like squareOffChunked use to
        // fold this call's total into their own running total.
        return buildSellTrade(lastOrderId, totalFilledValue / totalFilledQty, totalFilledQty);
    } finally {
        bookkeeping.pendingSquareOffs.delete(pendingKey);
    }
}

// Breeze's own getOrderDetail record carries quantity/pending_quantity/
// cancelled_quantity as separate fields from status (confirmed live
// 2026-09-17 - see the raw sample in Breeze.getFillPrice's own comment), so
// the actual filled amount is always quantity - pending - cancelled,
// correct for a full fill (pending=cancelled=0), a genuine partial fill
// still resting (pending>0), and a partial-fill-then-cancelled order
// (cancelled>0) alike - unlike the old `average_price > 0` check (still
// true for ANY nonzero fill, partial or full), this tells the two apart.
// Shared by cancelOrderOnBreeze's isFilled below and squareOffOnBreeze's
// own cancel-failed-but-filled fallback branch, which need the same
// quantity+price pair together rather than isFilled's quantity-only view.
// terminal = the order's status is final (see classifyBreezeOrderRecord), i.e. nothing is still resting at the
// broker for this order - either the whole thing filled, or whatever didn't
// fill was genuinely cancelled/rejected. false means the order (or some
// part of it) is STILL LIVE and can fill further - callers must not treat
// filledQuantity as "the rest is safely gone" in that case (see
// cancelOrderWithFillRecheck's own terminal comment for why).
async function getBreezeOrderFillInfo(orderId: string, exchange: BreezeExchange): Promise<{ filledQuantity: number; avgPrice: number; terminal: boolean } | undefined> {
    const result = await Breeze.getInstance().getOrderDetail(exchange, orderId);
    const record = Array.isArray(result?.Success) ? result.Success[0] : result?.Success;
    if (!record) return undefined;
    return classifyBreezeOrderRecord(record);
}

// Pure classification of one Breeze getOrderDetail record (exported for the unit test). Terminal state comes from the order `status`
// (the vocabulary BreezeOrderNotifyStream uses: Executed / Partially Executed / Ordered / Requested / Queued / Rejected / Cancelled /
// Expired), NOT from pending_quantity alone: live 2026-11-25 11:53 (order 202611253800004502) a Cancelled order still reported
// pending_quantity = its full quantity (195) with cancelled_quantity 195, so `pending === 0` read a dead order as still open and the
// failed second cancel latched a false "buy may be live" manual review. Rules:
//  - Rejected / Cancelled / Expired (any casing/spelling variant containing reject|cancel|expire): terminal; filled = quantity minus
//    cancelled (or minus pending when no cancelled figure), only when average_price > 0 (a rejection/cancel with no fill is 0).
//  - Executed: terminal; filled = quantity - cancelled (pending ignored).
//  - Any other non-empty status (Ordered, Requested, Queued, Partially Executed, or one we do not know): NOT terminal (fail closed).
//  - No status at all: the legacy pending_quantity === 0 test.
export function classifyBreezeOrderRecord(record: any): { filledQuantity: number; avgPrice: number; terminal: boolean } {
    const status = String(record?.status ?? '').trim().toLowerCase();
    const quantity = Number(record?.quantity ?? 0);
    const pending = Number(record?.pending_quantity ?? 0);
    const cancelled = Number(record?.cancelled_quantity ?? 0);
    const avgPrice = Number(record?.average_price ?? 0);
    const priced = avgPrice > 0;
    if (/reject|cancel|expire/.test(status)) {
        const remainder = cancelled > 0 ? cancelled : pending;
        return { filledQuantity: priced ? Math.max(0, quantity - remainder) : 0, avgPrice: priced ? avgPrice : 0, terminal: true };
    }
    if (status === 'executed') {
        return { filledQuantity: priced ? Math.max(0, quantity - Math.max(0, cancelled)) : 0, avgPrice, terminal: true };
    }
    // average_price gates the quantity math (a never-filled order must not read as a full fill when pending and cancelled are both 0).
    const filledQuantity = priced ? Math.max(0, quantity - pending - cancelled) : 0;
    return { filledQuantity, avgPrice, terminal: status === '' ? pending === 0 : false };
}

// Cancels and untracks - mirrors kiteExecutor.cancelOrderOnKite.
// Without the untrack, the next pollPendingBreezeLimitOrders tick would
// independently discover the same order cancelled/rejected and fire the
// cancelled-listener chain, re-placing a brand new resting sell for the
// quantity the caller just cancelled specifically to avoid double-selling
// (e.g. cancelAnyRestingLimitSell ahead of a force-close). See
// cancelOrderWithFillRecheck's own comment (BrokerExecutor.ts) for why
// untracking isn't unconditional, and why a confirmed fill always throws
// regardless of whether the cancel call itself succeeded or failed -
// squareOffOnBreeze's own retry loop below calls this directly (not through
// the generic executor.cancelOrder dispatch) and depends on that throw to
// run its own independent fill-check + recordSellFill instead of looping
// into a fresh sell for a quantity that already closed.
export async function modifyLimitOrderOnBreeze(orderId: string, quantity: number, price: number, exchange?: OptionExchange): Promise<void> {
    const orderExchange = exchange ?? pendingBreezeOrderExchange(orderId) ?? (await probeOrderExchange(orderId));
    await Breeze.getInstance().modifyOrder(orderExchange, orderId, quantity, price);
    setPendingBreezeLimitOrderPrice(orderId, price);
}

export async function cancelOrderOnBreeze(orderId: string, exchange?: OptionExchange): Promise<void> {
    const orderExchange = exchange ?? pendingBreezeOrderExchange(orderId) ?? (await probeOrderExchange(orderId));
    const breeze = Breeze.getInstance();
    await cancelOrderWithFillRecheck({
        orderId,
        label: 'cancelOrderOnBreeze',
        cancel: () => breeze.cancelOrder(orderExchange, orderId),
        isFilled: async () => {
            const info = await getBreezeOrderFillInfo(orderId, orderExchange);
            return { filledQuantity: info?.filledQuantity ?? 0, terminal: info?.terminal ?? false };
        },
        untrack: () => untrackPendingBreezeLimitOrder(orderId),
        beginCancel: () => beginCancelOfBreezePendingLimitOrders(orderId),
        endCancel: () => endCancelOfBreezePendingLimitOrders(orderId),
        silenceListeners: () => silenceListenersOfBreezePendingLimitOrders(orderId),
    });
}

// Generic BrokerExecutor.buy() path: brokerToken is a Breeze FnoRecord.token
// (see BuyRequest's own "already resolved by the caller" contract) - resolve
// it back to the full contract, then place the same bare limit buy
// buyIndexOnBreeze does for a pre-resolved contract. No caller in this
// codebase currently reaches this path (buyIndexOnBreeze is what the IPC
// layer calls directly) - implemented for interface completeness, matching
// every other executor's buy().
export async function buyResolvedOnBreeze(request: BuyRequest): Promise<Trade> {
    const breeze = Breeze.getInstance();
    await requireBreezeSession();
    const contract = await BreezeContractMaster.getInstance().findByToken(request.brokerToken);
    if (!contract) {
        throw new Error(`Breeze contract master has no record for token ${request.brokerToken}`);
    }
    const tsym = tsymFor(contract);
    const buyPrice = await orderPriceOf({ side: 'BUY', tsym, token: request.brokerToken, exchange: contract.exchange as 'NFO' | 'BFO', broker: 'breeze' });

    Log.log(`[order] Buying ${tsym} qty=${request.quantity} @ ${buyPrice} (limit at the best bid) for ${request.userId} via Breeze`);
    const { orderId } = await placeLimitOptionOrder(contract, 'buy', request.quantity, buyPrice);
    return awaitBreezeBuy({ orderId, userId: request.userId, tradingSymbol: tsym, antToken: contract.token, quantity: request.quantity, exchange: contract.exchange }, async () => {
        const entryPrice = await waitForBreezeFillBooking(orderId, contract.exchange, { tsym, token: contract.token, action: 'Buy', right: contract.optionType === 'CE' ? CALL : 'put', user: request.userId }, (t) => bookkeeping.recordFill(t), true);

        const trade = new Trade();
        trade.tsym = tsym;
        trade.token = contract.token;
        trade.quantity = request.quantity;
        trade.price = entryPrice;
        trade.lastTradePrice = entryPrice;
        trade.action = 'Buy';
        trade.status = 'COMPLETE';
        trade.right = contract.optionType === 'CE' ? CALL : 'put';
        trade.user = request.userId;
        trade.broker = 'breeze';
        trade.brokerOrderId = orderId;

        await bookkeeping.recordFill(trade);
        return trade;
    });
}

// --- Bare execution primitives (LegManager: ContinuousStrategy/SupportResistanceStrategy) ---
// Mirrors kiteExecutor.ts's marketBuyBareOnKite/marketSellBareOnKite/
// placeLimitBuyBareOnKite/getContractByPriceRangeOnKite exactly in signature
// shape, so orderProcess.ts's bare-execution IPC handlers only branch on which of
// these (vs. the Kite equivalents) to call, based on bookkeeping.getUserBroker -
// see orderProcess.ts's case 'buyContractBare' etc. Every "market" primitive below
// is actually a LIMIT at the current best bid/ask (see file header) - ICICI rejects
// true MARKET orders on options.

// The contract a Breeze tsym + ANT token name. The tsym carries no expiry, the ANT token does: when it is a contract of the same strike and
// right, its expiry picks the Breeze contract (so a leg bought on a per-strategy expiry is sold on the same one); otherwise the nearest-expiry
// rule (with the global skip setting) applies, as before.
async function resolveBreezeContract(tradingSymbol: string, antToken?: string): Promise<FnoRecord> {
    const { shortName, strike, optionType, expiryDate } = parseTsym(tradingSymbol);
    // A tsym that carries its expiry names the contract outright.
    if (expiryDate) {
        const exact = await BreezeContractMaster.getInstance().findOption(shortName, expiryDate, strike, optionType);
        if (exact) return exact;
        throw new Error(`No Breeze contract for ${tradingSymbol} (${shortName} ${expiryDate} ${strike}${optionType})`);
    }
    let exactDay: number | undefined;
    if (antToken) {
        try {
            const a = AntContractMaster.getInstance().findByToken(String(antToken));
            if (a && a.strike === strike && a.optionType === optionType && Number.isFinite(a.expiryMs)) exactDay = calendarDayUtc(a.expiryMs);
        } catch { /* ANT master unreadable: fall back to the nearest-expiry rule */ }
    }
    return BreezeContractMaster.getInstance().findNearestExpiryOption(strike, optionType, shortName, undefined, exactDay);
}

function parseTsym(tradingSymbol: string): { shortName: string; expiryDate?: string; strike: number; optionType: 'CE' | 'PE' } {
    const parsed = parseBreezeTsym(tradingSymbol);
    if (!parsed) throw new Error(`Cannot parse Breeze tsym: ${tradingSymbol}`);
    return parsed;
}

// tradingSymbol/antToken here match the shape LegManager already threads through the
// Kite bare path (see LegManager.ts's "ANT token, not Kite's instrumentToken"
// comment) - trade.token is deliberately set to antToken, not contract.token, since
// live option ticks and LegManager's legsByToken map are keyed by ANT's token.
export async function marketBuyBareOnBreeze(userId: string, tradingSymbol: string, antToken: string, quantity: number, _exchange: 'NFO' | 'BFO' = 'NFO', maxCost?: number): Promise<Trade> {
    const breeze = Breeze.getInstance();
    await requireBreezeSession();
    const contract = await resolveBreezeContract(tradingSymbol, antToken);
    const buyPrice = await orderPriceOf({ side: 'BUY', tsym: tradingSymbol, token: antToken, exchange: contract.exchange as 'NFO' | 'BFO', broker: 'breeze' });
    quantity = fitToBudget(tradingSymbol, quantity, buyPrice, maxCost);
    Log.log(`[order] Bare Breeze limit buy (at the best bid) ${tradingSymbol} qty=${quantity} @ ${buyPrice} for ${userId}`);
    const { orderId } = await placeLimitOptionOrder(contract, 'buy', quantity, buyPrice);
    // Tracked from placement until the fill is booked - same restart-window reasoning as marketBuyBareOnKite.
    return awaitBreezeBuy({ orderId, userId, tradingSymbol, antToken, quantity, exchange: contract.exchange }, async () => {
        const entryPrice = await waitForBreezeFillBooking(orderId, contract.exchange, { tsym: tradingSymbol, token: antToken, action: 'Buy', user: userId }, (t) => bookkeeping.recordFill(t), true);

        const trade = new Trade();
        trade.tsym = tradingSymbol;
        trade.token = antToken;
        trade.quantity = quantity;
        trade.price = entryPrice;
        trade.lastTradePrice = entryPrice;
        trade.action = 'Buy';
        trade.status = 'COMPLETE';
        trade.user = userId;
        trade.broker = 'breeze';
        trade.brokerOrderId = orderId;
        await bookkeeping.recordFill(trade);
        return trade;
    });
}

export async function marketSellBareOnBreeze(userId: string, tradingSymbol: string, antToken: string, quantity: number, _exchange: 'NFO' | 'BFO' = 'NFO'): Promise<Trade> {
    const contract = await resolveBreezeContract(tradingSymbol, antToken);
    const { bestBid } = await getGuardedOptionQuote(contract, antToken);
    Log.log(`[order] Bare Breeze limit sell (at best bid) ${tradingSymbol} qty=${quantity} @ ${bestBid} for ${userId}`);
    const { orderId } = await placeLimitOptionOrder(contract, 'sell', quantity, bestBid);
    const exitPrice = await waitForBreezeFillBooking(orderId, contract.exchange, { tsym: tradingSymbol, token: antToken, action: 'Sell', user: userId }, (t) => bookkeeping.recordFill(t));

    const trade = new Trade();
    trade.tsym = tradingSymbol;
    trade.token = antToken;
    trade.quantity = quantity;
    trade.price = exitPrice;
    trade.action = 'Sell';
    trade.status = 'COMPLETE';
    trade.user = userId;
    trade.broker = 'breeze';
    trade.brokerOrderId = orderId;
    await bookkeeping.recordFill(trade);
    return trade;
}

// ButterflyStrategy's narrow sell-to-open exception ONLY. Breeze has no position-based
// never-short guard of its own (placeLimitOptionOrder already takes a generic
// 'buy'|'sell' action, mechanically identical to marketSellBareOnBreeze above) - the
// exception here is purely at the bookkeeping layer: recordShortFill (not recordFill),
// so this fill is tracked as a short, not swallowed by the long-only Sell branch's
// "no existing entry" no-op. Never call placeLimitOptionOrder with 'sell' for a fresh
// entry from anywhere outside this function and the equivalent kite/ant/prism functions.
export async function enterShortOnBreeze(userId: string, tradingSymbol: string, antToken: string, quantity: number, _exchange: 'NFO' | 'BFO' = 'NFO'): Promise<Trade> {
    const breeze = Breeze.getInstance();
    await requireBreezeSession();
    const contract = await resolveBreezeContract(tradingSymbol, antToken);
    const sellPrice = await orderPriceOf({ side: 'SELL', tsym: tradingSymbol, token: antToken, exchange: contract.exchange as 'NFO' | 'BFO', broker: 'breeze' });
    Log.log(`[order] [BUTTERFLY] Short-entry (sell-to-open) ${tradingSymbol} qty=${quantity} @ ${sellPrice} (limit at the best offer) for ${userId}`);
    const { orderId } = await placeLimitOptionOrder(contract, 'sell', quantity, sellPrice);
    const entryPrice = await waitForBreezeFillBooking(orderId, contract.exchange, { tsym: tradingSymbol, token: antToken, action: 'SellToOpen', user: userId }, (t) => bookkeeping.recordShortFill(t));

    const trade = new Trade();
    trade.tsym = tradingSymbol;
    trade.token = antToken;
    trade.quantity = quantity;
    trade.price = entryPrice;
    trade.lastTradePrice = entryPrice;
    trade.action = 'SellToOpen';
    trade.status = 'COMPLETE';
    trade.user = userId;
    trade.broker = 'breeze';
    trade.brokerOrderId = orderId;
    await bookkeeping.recordShortFill(trade);
    return trade;
}

// Closes a short opened by enterShortOnBreeze - mechanically identical to
// marketBuyBareOnBreeze above, but recorded via recordShortFill with action='BuyToClose'
// so bookkeeping's long-only Buy branch never mistakes this for a new long position.
export async function buyToCloseOnBreeze(userId: string, tradingSymbol: string, antToken: string, quantity: number, _exchange: 'NFO' | 'BFO' = 'NFO'): Promise<Trade> {
    const breeze = Breeze.getInstance();
    await requireBreezeSession();
    const contract = await resolveBreezeContract(tradingSymbol, antToken);
    const buyPrice = await orderPriceOf({ side: 'BUY', tsym: tradingSymbol, token: antToken, exchange: contract.exchange as 'NFO' | 'BFO', broker: 'breeze' });
    Log.log(`[order] [BUTTERFLY] Buy-to-close ${tradingSymbol} qty=${quantity} @ ${buyPrice} (limit at the best bid) for ${userId}`);
    const { orderId } = await placeLimitOptionOrder(contract, 'buy', quantity, buyPrice);
    const exitPrice = await waitForBreezeFillBooking(orderId, contract.exchange, { tsym: tradingSymbol, token: antToken, action: 'BuyToClose', user: userId }, (t) => bookkeeping.recordShortFill(t));

    const trade = new Trade();
    trade.tsym = tradingSymbol;
    trade.token = antToken;
    trade.quantity = quantity;
    trade.price = exitPrice;
    trade.lastTradePrice = exitPrice;
    trade.action = 'BuyToClose';
    trade.status = 'COMPLETE';
    trade.user = userId;
    trade.broker = 'breeze';
    trade.brokerOrderId = orderId;
    await bookkeeping.recordShortFill(trade);
    return trade;
}

// Read-only live net quantity for `tradingSymbol`, for ButterflyStrategy's reconcile() to
// cross-check a persisted leg against the real broker position - mirrors
// bookkeeping.reconcileBreezePositions' own direct getPortfolioPositions() read.
export async function getLiveNetQuantity(tradingSymbol: string): Promise<number> {
    const result = await Breeze.getInstance().getPortfolioPositions();
    const rows = Array.isArray(result?.Success) ? result.Success : [];
    for (const p of rows) {
        const optionType = p.right === 'Call' ? 'CE' : p.right === 'Put' ? 'PE' : undefined;
        if (!optionType) continue;
        if (positionMatchesTsym(p, optionType, tradingSymbol)) return Number(p.quantity ?? 0);
    }
    return 0;
}

// Returns immediately with {orderId} - fill arrives later via
// breezePendingLimitOrders' poller, mirroring placeLimitBuyBareOnKite's contract
// exactly. Deliberately NOT wait-for-fill despite every other bare primitive here
// doing so: a root-refill limit sits below current LTP hoping for a retrace, which
// can take arbitrarily long or never happen (see LegManager's checkRefillDrift) -
// blocking here would hang LegManager's opLock indefinitely.
export async function placeLimitBuyBareOnBreeze(userId: string, tradingSymbol: string, antToken: string, quantity: number, price: number, _exchange: 'NFO' | 'BFO' = 'NFO'): Promise<{ orderId: string }> {
    const breeze = Breeze.getInstance();
    await requireBreezeSession();
    const contract = await resolveBreezeContract(tradingSymbol, antToken);
    Log.log(`[order] Bare Breeze limit buy ${tradingSymbol} qty=${quantity} price=${price} for ${userId}`);
    const { orderId } = await placeLimitOptionOrder(contract, 'buy', quantity, price);
    trackPendingBreezeLimitOrder({ orderId, userId, tradingSymbol, antToken, quantity, exchange: contract.exchange, action: 'Buy' });
    return { orderId };
}

// SELL counterpart of placeLimitBuyBareOnBreeze above - target-hit exit that
// must lock in a specific price rather than accept whatever squareOffOnBreeze's
// current-bestBid limit gets filled at (still a live-market price, not the
// strategy's own target). Returns immediately; fill arrives later via
// pollPendingBreezeLimitOrders.
export async function placeLimitSellBareOnBreeze(userId: string, tradingSymbol: string, antToken: string, quantity: number, price: number, _exchange: 'NFO' | 'BFO' = 'NFO'): Promise<{ orderId: string; quantity: number }> {
    const breeze = Breeze.getInstance();
    await requireBreezeSession();
    const contract = await resolveBreezeContract(tradingSymbol, antToken);
    quantity = await neverShortSellable({ ...ownerFields('breeze', tradingSymbol, userId),
        label: `${tradingSymbol} (${userId}, Breeze)`, quantity, livePosition: () => getLiveNetQuantity(tradingSymbol),
        restingSellQuantity: breezeRestingSells(userId, tradingSymbol).own, otherUsersRestingSellQuantity: breezeRestingSells(userId, tradingSymbol).others, recheckIfFlat: true,
        explainRefusal: () => bookkeeping.explainNeverShort('breeze', tradingSymbol),
    });
    Log.log(`[order] Bare Breeze limit sell ${tradingSymbol} qty=${quantity} price=${price} for ${userId}`);
    const { orderId } = await placeLimitOptionOrder(contract, 'sell', quantity, price);
    trackPendingBreezeLimitOrder({ orderId, userId, tradingSymbol, antToken, quantity, exchange: contract.exchange, action: 'Sell', price });
    return { orderId, quantity }; // the quantity actually placed (the never-short guard may have clamped it)
}

// Breeze premium-floor strike walk - mirrors getContractByPriceRangeOnKite's shape
// exactly (kiteExecutor.ts:424-458), including reusing the SAME ANT cross-reference
// (estimateOptionPricesBatch) for premiums/antToken, for consistency and to avoid a
// second, redundant rate-limited data source. Only the final contract-resolution step
// differs (BreezeContractMaster.findNearestExpiryOption instead of KiteContractMaster's).
export async function getContractByPriceRangeOnBreeze(
    underlyingLtp: number,
    optionType: 'CE' | 'PE',
    index: 'NIFTY' | 'SENSEX' = 'NIFTY',
    minPremium = 100,
    excludeStrikes: Set<number> = new Set(),
    skipNearestExpiryDay?: boolean
): Promise<{ tradingSymbol: string; instrumentToken: string; lotSize: number; exchange: 'NFO' | 'BFO'; strike: number; premium: number; antToken: string }> {
    const strikeStep = strikeStepFor(breezeShortNameFor(index));
    const atmStrike = Math.round(underlyingLtp / strikeStep) * strikeStep;

    const candidateStrikes: number[] = [];
    for (let depth = 0; depth < 5; depth++) {
        const strike = optionType === 'CE' ? atmStrike + depth * strikeStep : atmStrike - depth * strikeStep;
        if (!excludeStrikes.has(strike)) candidateStrikes.push(strike);
    }
    for (let depth = 1; depth < 5; depth++) {
        const strike = optionType === 'CE' ? atmStrike - depth * strikeStep : atmStrike + depth * strikeStep;
        if (!excludeStrikes.has(strike)) candidateStrikes.push(strike);
    }

    const premiumData = await estimateOptionPricesBatch(index, candidateStrikes.map((strike) => ({ strike, optionType })), skipNearestExpiryDay);

    for (const strike of candidateStrikes) {
        const data = premiumData.get(`${strike}_${optionType}`);
        if (data == null || data.premium < minPremium) continue;
        try {
            // The expiry of the ANT chain the premium came from (same skip argument), so the priced contract and the bought one are one.
            const a = AntContractMaster.getInstance().findByToken(String(data.antToken));
            const contract = await BreezeContractMaster.getInstance().findNearestExpiryOption(strike, optionType, index, skipNearestExpiryDay, a && a.strike === strike ? calendarDayUtc(a.expiryMs) : undefined);
            return { tradingSymbol: tsymFor(contract), instrumentToken: contract.token, lotSize: contract.lotSize, exchange: contract.exchange, strike, premium: data.premium, antToken: data.antToken };
        } catch (e) {
            Log.log('[order] Breeze contract resolution failed for a priced-in strike:', strike, optionType, e);
        }
    }

    throw new Error(`No ${index} ${optionType} contract found with premium >= ${minPremium} (underlyingLtp=${underlyingLtp})`);
}

// --- Manual (frontend) buy: POST /order/buy -> IPC 'manualBuy' for a Breeze-account user -----------------------------------------
// Same request contract as manualBuyOnKite/manualBuyOnAnt (three contract-resolution branches: canonical `contract`, `strikePrice`
// (ATM-by-strike), else the index-ATM fallback), so the route and the frontend are unchanged.
//  - Priced with the guarded quote (Breeze quote cross-checked against ANT's live quote, see getGuardedOptionQuote): the limit is the
//    highest of every ask/ltp source, so a stale Breeze quote cannot park an unfillable order.
//  - One order, like the Kite/ANT manual buys (no freeze-quantity chunking there either): a quantity over the exchange freeze limit is
//    refused by the broker. The quantity must be a positive whole number of lots.
//  - Fill wait is the IPC-budgeted plan (fillWaitPlan). The order is tracked as a pending Breeze limit order from placement, so a fill
//    that lands after the wait gave up (cancel failed / state unknown) is still booked by the poller; a partial fill is booked and returned
//    as the trade (quantity = what filled).
//  - Breeze has no GTT/bracket (see file header), so `useGTT` is ignored: a target and/or stop-loss is always enforced by the in-app
//    exitMonitor off live ticks (active, not watch-only). Neither set = deliberately unprotected, as buyIndexOnBreeze.
//  - Admin mirror (settings.mirrorPercentage): same hook as the other brokers; the admin leg is a Breeze buy through this same path. The
//    primary admin never mirrors itself (mirror.ts eligibleUser).
export interface BreezeManualBuyRequest {
    userId: string;
    index?: 'NIFTY' | 'SENSEX';
    right?: string;
    contract?: string; // canonical symbol string, e.g. "NIFTY_24100_CE"
    strikePrice?: number;
    price?: number; // accepted for contract parity with Kite; the entry is always priced from the guarded quote
    quantity?: number;
    targetPoints?: number;
    stopLossPoints?: number;
    mirror?: MirrorHook;
    contractorBudget?: { amount: number; strict?: boolean }; // contractors only (see bookkeeping.resolveManualBuyQuantity)
}

// ANT's token for the same contract (the guarded quote's cross-check source), or undefined when ANT's master has no exact match.
function antTokenForBreezeContract(contract: FnoRecord): string | undefined {
    try {
        const [day, mon, year] = contract.expiryDate.split('-');
        const month = MONTHS.indexOf(mon);
        if (month === -1) return undefined;
        const expiry = new Date(Date.UTC(Number(year), month, Number(day))).toISOString(); // ANT stores midnight UTC of the expiry date
        return AntContractMaster.getInstance().findExactOption({ symbol: indexNameFor(contract.shortName), strike: Number(contract.strikePrice), expiry, optionType: contract.optionType }).token;
    } catch {
        return undefined;
    }
}

async function breezeQuoteWithCrossCheck(contract: FnoRecord): Promise<{ bestBid: number; bestAsk: number; ltp: number }> {
    const antToken = antTokenForBreezeContract(contract);
    if (antToken) return getGuardedOptionQuote(contract, antToken);
    // No ANT token to cross-check against: at least Breeze's own ltp floors the limit.
    const q = await getOptionQuote(contract);
    return { ...q, bestAsk: crossCheckQuote(q, null).bestAsk };
}

function manualBuyExits(userId: string, targetPoints?: number, stopLossPoints?: number): { target: number; stop: number } {
    const settings = configService.getConfig().settings;
    return {
        target: targetPoints ?? bookkeeping.getUserTargetPoints(userId) ?? settings.targetPoints ?? 0,
        stop: stopLossPoints ?? bookkeeping.getUserStopLossPoints(userId) ?? settings.stopLossPoints ?? 0,
    };
}

async function enterManualBreezeBuy(userId: string, contract: FnoRecord, requestedQuantity: number | undefined, targetPoints: number | undefined, stopLossPoints: number | undefined, mirror?: MirrorHook, contractorBudget?: { amount: number; strict?: boolean }): Promise<Trade> {
    const breeze = Breeze.getInstance();
    await requireBreezeSession();
    const tsym = tsymFor(contract);
    const { bestAsk } = await breezeQuoteWithCrossCheck(contract);
    if (!(bestAsk > 0)) throw new Error(`Breeze quote unavailable for ${tsym} - manual buy not placed`);
    const quantity = bookkeeping.resolveManualBuyQuantity(userId, tsym, bestAsk, requestedQuantity, contract.lotSize, stopLossPoints, contractorBudget, false, 'breeze');
    const lot = contract.lotSize;
    if (!Number.isInteger(quantity) || !(quantity > 0) || (lot > 0 && quantity % lot !== 0)) {
        throw new Error(`Manual buy ${tsym}: quantity ${quantity} must be a positive multiple of the lot size ${lot} - not placed`);
    }
    const exits = manualBuyExits(userId, targetPoints, stopLossPoints);
    const target = exits.target;
    // The per-trade loss budget is an exit, not a size cap: the in-app stop is held to budget / quantity per share.
    const stop = bookkeeping.lossBudgetStopPoints(userId, 'breeze', tsym, quantity, bestAsk, exits.stop > 0 ? exits.stop : undefined, requestedQuantity) ?? exits.stop;

    // The admin mirror starts now, in parallel with this order (it does not wait for the user's fill). The admin leg resolves its own exit
    // points the same way (the user's request, else the user's own, else settings).
    mirror?.({ userId, broker: 'breeze', tsym, token: contract.token, exchange: contract.exchange, quantity,
        place: (adminId, qty) => enterManualBreezeBuy(adminId, contract, qty, target, stop) });

    // Several orders when above one freeze order (chunkedOrder.manualBuyChunked); Breeze exits are always in-app, so `inAppExit` changes nothing here.
    // Every chunk is priced by the central order price (the REST best bid, fetched per chunk: an earlier chunk's quote is seconds old by the time
    // the next order goes out). `bestAsk` above only sizes the order.
    const placeOne = async (qty: number, _inAppExit: boolean): Promise<Trade> => {
        const ask = await orderPriceOf({ side: 'BUY', tsym, token: contract.token, exchange: contract.exchange as 'NFO' | 'BFO', broker: 'breeze' });
        Log.log(`[order] Buying (manual) ${tsym} qty=${qty} @ ${ask} (limit at the best bid) for ${userId} via Breeze`);
        const { orderId } = await placeLimitOptionOrder(contract, 'buy', qty, ask);
        const right = contract.optionType === 'CE' ? CALL : PUT;
        const build = (qty: number, price: number): Trade => {
            const t = new Trade();
            t.tsym = tsym;
            t.token = contract.token;
            t.quantity = qty;
            t.price = price;
            t.lastTradePrice = price;
            t.action = 'Buy';
            t.status = 'COMPLETE';
            t.right = right;
            t.user = userId;
            t.broker = 'breeze';
            t.brokerOrderId = orderId;
            // No broker-side exit on Breeze: a requested target and/or stop is enforced by the in-app exitMonitor.
            if (target > 0) { t.targetPoints = target; t.targetPrice = roundToTick(price + target); }
            if (stop > 0) t.stopLossPrice = Math.max(0.05, roundToTick(price - stop));
            return t;
        };
        const book = async (t: Trade): Promise<void> => {
            await bookkeeping.recordFill(t);
            if ((t.targetPrice != null || t.stopLossPrice != null) && t.token) exitMonitor.registerTrade(t, contract.exchange, 'breeze');
        };

        // Tracked from placement until the fill is settled (awaitBreezeBuy): a fill that lands after the wait gave up is booked by the poller.
        let partial: Trade | undefined;
        let livePartial: Trade | undefined; // a booked partial whose remainder may still rest: returned, and the order stays on the pending list
        try {
            return await awaitBreezeBuy({ orderId, userId, tradingSymbol: tsym, antToken: contract.token, quantity: qty, exchange: contract.exchange }, async () => {
                let entryPrice: number;
                try {
                    entryPrice = await waitForBreezeFillBooking(orderId, contract.exchange, {}, async (t) => {
                        // The partial's own price/qty come from the broker; rebuild with the exit levels so it is protected like a full fill.
                        partial = build(t.quantity, t.price);
                        partial.partOfLiveOrder = t.partOfLiveOrder;
                        await book(partial);
                    }, true);
                } catch (e: any) {
                    const live = !!(e?.orderMayBeLive || e?.fillStateUnknown);
                    if (live) Log.log(`[order] ALERT: manual Breeze buy ${orderId} (${tsym}, ${userId}) not confirmed ${e?.fillStateUnknown ? 'fill state unknown' : 'cancel failed'} - order may still be live, left on the pending poller, check the broker`);
                    if (partial) {
                        Log.log(`[order] manual Breeze buy ${orderId} (${tsym}) partially filled: ${partial.quantity}/${qty} @ ${partial.price} - booked and protected`);
                        if (!live) return partial;
                        livePartial = partial;
                    }
                    throw e;
                }
                Log.log(`[order] Filled (manual) ${tsym} at ${entryPrice} for ${userId} via Breeze`);
                const trade = build(qty, entryPrice);
                await book(trade);
                return trade;
            });
        } catch (e) {
            if (livePartial) return livePartial;
            throw e;
        }
    };
    return manualBuyChunked({
        broker: 'breeze', label: 'manualBuyChunked', userId, tradingSymbol: tsym, exchange: contract.exchange, quantity, placeOne,
        onBooked: () => exitMonitor.watchAggregate(userId, tsym, contract.token, contract.exchange, 'breeze'),
        afterBook: () => { bookkeeping.tightenStopToLossBudget(userId, 'breeze', tsym); },
    });
}

export async function manualBuyOnBreeze(req: BreezeManualBuyRequest): Promise<Trade> {
    const master = BreezeContractMaster.getInstance();
    if (req.contract) {
        const canonical = parseCanonicalSymbol(req.contract);
        const contract = await master.findNearestExpiryOption(canonical.strike, canonical.optionType, canonical.symbol);
        return enterManualBreezeBuy(req.userId, contract, req.quantity, req.targetPoints, req.stopLossPoints, req.mirror, req.contractorBudget);
    }
    if (!req.right) throw new Error('manualBuy requires either contract or right');
    const index = req.index === 'SENSEX' ? 'SENSEX' : 'NIFTY';
    const optionType: 'CE' | 'PE' = req.right === CALL ? 'CE' : 'PE';
    if (req.strikePrice) {
        // findATMOption rounds its arg to the strike step: a listed strike lands exactly on itself.
        const contract = await master.findATMOption(req.strikePrice, optionType, index);
        return enterManualBreezeBuy(req.userId, contract, req.quantity, req.targetPoints, req.stopLossPoints, req.mirror, req.contractorBudget);
    }
    // Index-ATM fallback: the entry strike every broker shares (ANT-sourced spot), then sized and entered like the strikePrice branch
    // (investmentAmount sizing applies; the default is one lot only when the user is not on investmentAmount).
    const spot = await getSpotLtp(index);
    return manualBuyOnBreeze({ ...req, strikePrice: AntContractMaster.getInstance().entryStrike(spot, optionType, index), index });
}
