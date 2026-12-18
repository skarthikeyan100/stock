import Log from '../../util/Log';
import { PrismBook } from './prismBook';
import ANT from '../../ant/ANT';
import AntContractMaster from '../../ant/AntContractMaster';
import { OrderSide, OrderPriceQuote, pickOrderPrice, priceLine } from '../../util/orderPriceCore';

// THE central order-price function. Every order intended as a market / LTP order (entry limits at the option LTP, marketable buys, index buys,
// hedge and leg buys, the target-hit sell) is priced here and nowhere else: BUY -> the REST best bid rounded down to the tick, SELL -> the REST
// best offer rounded up. The quote is fetched at order time (one call per order): ANT ScripDetails BRate/SRate for ant, kite, prism, breeze and paper
// (kite and prism price from the Prism tick book, ANT REST when it has none; breeze prices from the Prism tick book, ANT REST only as its fallback; Breeze's own getQuotes REST is never called). No refusal, guard or fallback: the order is
// always placed and may simply not fill; a quote call that throws takes the caller's existing error path.
// Not used by: stop / exit-monitor / EOD / POST /order/squareoff exits, lockProfits, max-profit latch sells, fixed-price orders (resting target
// sells from the fill, Expiry's re-buy at the original price, BulkPcr rebuyLimit, manual limit orders).
export interface OrderPriceRequest { side: OrderSide; tsym: string; token: string; exchange: 'NFO' | 'BFO'; broker: string }

export async function getOrderPrice(r: OrderPriceRequest): Promise<OrderPriceQuote> {
    let bid: number, ask: number, ltp: number;
    if (r.broker === 'breeze') {
        const { breezeBookQuote } = await import('./breezeExecutor'); // lazy: breezeExecutor itself prices its orders through this module; the Breeze contract is mapped to its ANT token there
        ({ bid, ask, ltp } = await breezeBookQuote(r.tsym, r.token));
    } else {
        let token = r.token;
        // Prism orders may carry Prism's own instrument token, not ANT's: the contract is found by its trading symbol then.
        if (r.broker === 'prism') token = AntContractMaster.getInstance().findByAnyBrokerTradingSymbol(r.tsym, r.exchange)?.token ?? token;
        // The Prism tick book first (the capture's live bid / ask / ltp, no HTTP call; fresh within PRISM_BOOK_FRESH_MS), ANT REST only when it has no usable book.
        let book: { bid: number; ask: number; ltp: number } | undefined;
        try { book = await PrismBook.getInstance().get(r.exchange, String(token)); } catch { book = undefined; }
        ({ bid, ask, ltp } = book ?? await ANT.getInstance().getLiveQuote(r.exchange, token));
    }
    const price = pickOrderPrice(r.side, bid, ask);
    const q: OrderPriceQuote = { price, bid, ask, ltp, spread: bid > 0 && ask > 0 ? Math.round((ask - bid) * 100) / 100 : null };
    Log.log(priceLine(r.side, r.tsym, r.broker, q));
    return q;
}

// The price of an order that must be filled now (a hedge buy whose resting limit did not trade): the best OFFER, which a buy crosses at once
// (a limit at the offer is the platform's market order: no true MARKET orders are placed, see kiteExecutor). The best bid when no offer is quoted.
export async function marketableBuyPriceOf(r: Omit<OrderPriceRequest, 'side'>): Promise<number> {
    const q = await getOrderPrice({ ...r, side: 'BUY' });
    return q.ask > 0 ? q.ask : q.price;
}

export async function orderPriceOf(r: OrderPriceRequest): Promise<number> {
    return (await getOrderPrice(r)).price;
}
