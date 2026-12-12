// Equity delivery (CNC / cash) orders on the four brokers, for scripts/momentum-amo.js. One entry point, placeEquityDelivery(), that
// maps a plain NSE symbol to each broker's own order shape. All four go through the broker's own order queue / session handling.
//
// UNVERIFIED LIVE (the platform only ever traded options before): each broker's equity field names below follow its documented
// order API, and the first live order on each broker must be checked in that broker's order book. Breeze has no AMO flag: it is sent
// as a normal delivery order, which ICICI Direct queues when the market is closed.
import Kite from '../kite/Kite';
import ANT from '../ant/ANT';
import Breeze from '../breeze/Breeze';
import Prism from '../prism';
import AntContractMaster from '../ant/AntContractMaster';
import BreezeContractMaster from '../breeze/BreezeContractMaster';
import { runOrderWrite } from '../util/brokerOrderQueue';
import { brokerOrderAccepted } from '../util/brokerRetry';

export type EquityBroker = 'kite' | 'breeze' | 'ant' | 'prism';
export interface EquityOrder {
    symbol: string;          // NSE trading symbol, e.g. 'RELIANCE', 'M&M'
    qty: number;             // whole shares
    side: 'BUY' | 'SELL';
    amo: boolean;            // after-market order (BUY placed before the open)
    price?: number;          // omitted => MARKET
}

export async function placeEquityDelivery(broker: EquityBroker, o: EquityOrder): Promise<string> {
    if (!(Number.isInteger(o.qty) && o.qty > 0)) throw new Error(`${broker}: invalid quantity ${o.qty} for ${o.symbol}`);
    switch (broker) {
        case 'kite': {
            const kc = Kite.getInstance().getKiteConnect();
            const r: any = await runOrderWrite('kite', `equity ${o.side} ${o.symbol}`, () => kc.placeOrder(o.amo ? 'amo' : 'regular', {
                exchange: 'NSE', tradingsymbol: o.symbol, transaction_type: o.side, quantity: o.qty, product: 'CNC',
                order_type: o.price === undefined ? 'MARKET' : 'LIMIT', ...(o.price === undefined ? {} : { price: o.price }),
            } as any));
            brokerOrderAccepted('kite');
            return String(r?.order_id ?? r);
        }
        case 'ant': {
            const found = AntContractMaster.getInstance().findEquityToken(o.symbol);
            if (!found) throw new Error(`ant: no NSE equity contract for ${o.symbol}`);
            const r = await ANT.getInstance().placeEquityOrder({
                instrumentId: found.token, tradingSymbol: `${o.symbol}-EQ`, quantity: o.qty, transactionType: o.side, price: o.price, amo: o.amo,
            });
            return r.orderNo;
        }
        case 'breeze': {
            const stockCode = await BreezeContractMaster.getInstance().findCashShortName(o.symbol);
            if (!stockCode) throw new Error(`breeze: no NSE cash stock code for ${o.symbol}`);
            const r = await Breeze.getInstance().placeOrder({
                stockCode, exchangeCode: 'NSE', product: 'cash', action: o.side === 'BUY' ? 'buy' : 'sell',
                orderType: o.price === undefined ? 'market' : 'limit', quantity: String(o.qty),
                ...(o.price === undefined ? {} : { price: String(o.price) }), validity: 'day',
            });
            return r.orderId;
        }
        case 'prism': {
            const r = await Prism.getInstance().placeEquityDelivery({ symbol: o.symbol, qty: o.qty, side: o.side === 'BUY' ? 'B' : 'S', amo: o.amo, price: o.price });
            return r.orderNo;
        }
    }
}
