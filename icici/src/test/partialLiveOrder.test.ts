/**
 * A partly filled order that is still being watched never loses its later fills.
 * Sells: nothing is booked while the order can still fill; the tracker books the whole fill once it ends, and the next square-off sells only the rest.
 * Buys: the filled part is booked at once; the later fills of the same order are booked as they are reported, also after a restart.
 * Mocks only (no broker call). Run: npx tsc, then scripts/claude/isolated-test.sh partialLiveOrder
 */
process.env.MOCK_BROKER = 'true';
import { Trade } from '../model/model';
import bookkeeping from '../processes/order/bookkeeping';
import Mongo from '../tools/mongo';
import Prism from '../prism';
import ANT from '../ant/ANT';
import Kite from '../kite/Kite';
import Breeze from '../breeze/Breeze';
import BreezeContractMaster, { FnoRecord } from '../breeze/BreezeContractMaster';
import BreezeOrderNotifyStream from '../breeze/BreezeOrderNotifyStream';
import { BUY_FILL_WAIT } from '../util/fillWait';
import { squareOffOnPrism, buyOnPrism } from '../processes/order/prismExecutor';
import { marketBuyBareOnKite } from '../processes/order/kiteExecutor';
import { marketBuyBareOnBreeze } from '../processes/order/breezeExecutor';
import { squareOffOnAnt } from '../processes/order/antExecutor';
import * as pendingPrism from '../processes/order/pendingPrismLimitOrders';
import * as pendingKite from '../processes/order/pendingLimitOrders';
import * as pendingBreeze from '../processes/order/breezePendingLimitOrders';
import * as pendingAnt from '../processes/order/pendingAntLimitOrders';
import { isDuplicateFill, resetSeenFills } from '../processes/strategies/duplicateFill';
import { matches } from './fakeMongoMatch';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

const docs: any[] = [];
const fakeDb = {
    collection: (name: string) => ({
        find: (f: any) => { const c: any = { sort: () => c, project: () => c, toArray: async () => (name === 'Trade' ? docs.filter((d) => matches(d, f ?? {})) : []) }; return c; },
        findOne: async (f: any) => (name === 'Trade' ? docs.find((d) => matches(d, f)) ?? null : null),
        insertOne: async () => ({}), createIndex: async () => ({}),
        updateOne: async () => ({ upsertedCount: 1 }), updateMany: async () => ({}), deleteOne: async () => ({}), replaceOne: async () => ({}), countDocuments: async () => 0,
    }),
};
(Mongo as any).instance = { db: fakeDb, insert: async (obj: any) => { docs.push({ ...obj }); } };
const b: any = bookkeeping;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function failureOf(p: Promise<unknown>): Promise<any> { try { await p; return undefined; } catch (e) { return e; } }
const row = (user: string, tsym: string): Trade | undefined => b.trades.find((t: Trade) => t.user === user && t.tsym === tsym && Number(t.quantity) > 0);
const qty = (user: string, tsym: string) => row(user, tsym)?.quantity ?? 0;
function fill(user: string, broker: string, tsym: string, id: string, action: 'Buy' | 'Sell', quantity: number, price: number, extra: Partial<Trade> = {}): Trade {
    return Object.assign(new Trade(), { tsym, token: 'T' + tsym, quantity, price, action, status: 'COMPLETE', user, broker, brokerOrderId: id }, extra);
}

async function prismSell() {
    console.log('Prism exit sell: 200 of 300 filled, cancel refused');
    const tsym = 'NIFTY29DEC26C26000';
    const prism: any = Prism.getInstance();
    const placed: number[] = [];
    let cancelWorks = false;
    let netqty = 300;
    prism.getToken = async () => 'tok';
    prism.getStockOptionQuote = async () => ({ ltp: 96 });
    prism.placeLimitSellBare = async (_c: string, _t: string, quantity: number) => { placed.push(quantity); return { orderId: `PS${placed.length}` }; };
    prism.getOrderStatus = async (id: string) => (id === 'PS1' ? { status: cancelWorks ? 'CANCELED' : 'PENDING', filledQuantity: 200, fillPrice: 95 } : { status: 'COMPLETE', filledQuantity: 100, fillPrice: 94 });
    prism.cancelOrder = async () => { if (!cancelWorks) throw new Error('cancel refused'); netqty = 100; };
    prism.getPositions = async () => [{ tsym, netqty: String(netqty) }];
    prism.currentToken = () => 'session';
    prism.getOrderBook = async () => [];
    await bookkeeping.recordFill(fill('PU', 'prism', tsym, 'PB0', 'Buy', 300, 90));

    const first = await failureOf(squareOffOnPrism('PU', tsym, 300, 'NFO'));
    const pending = pendingPrism.findPendingOrdersForSymbol('PU', tsym);
    assert(!!first?.orderMayBeLive && !(first?.filledQuantity > 0) && !first?.partial, `the failure says the order may be live and reports nothing as booked (${first?.message})`);
    assert(qty('PU', tsym) === 300, `nothing is booked while the order can still fill (open ${qty('PU', tsym)})`);
    assert(pending.length === 1 && pending[0].orderId === 'PS1' && pending[0].quantity === 300, 'the whole order is on the pending list');

    cancelWorks = true;
    netqty = 100;
    await squareOffOnPrism('PU', tsym, 300, 'NFO');
    assert(placed.length === 2 && placed[1] === 100, `the next square-off sells exactly the 100 still held (placed ${placed.join(', ')})`);
    await pendingPrism.pollPendingPrismLimitOrders();
    assert(qty('PU', tsym) === 0, `the first order's 200 are booked by the poller: flat (open ${qty('PU', tsym)})`);
}

async function prismBuy() {
    console.log('Prism buy: 200 of 300 filled, cancel refused, the rest fills later');
    const tsym = 'NIFTY29DEC26C26100';
    const prism: any = Prism.getInstance();
    let complete = false;
    BUY_FILL_WAIT.ms = 10;
    (ANT.getInstance() as any).getLiveQuote = async () => ({ ltp: 100, bid: 100, ask: 100.05 });
    prism.placeLimitBuyBare = async () => ({ orderId: 'PB1' });
    prism.getOrderStatus = async () => (complete ? { status: 'COMPLETE', filledQuantity: 300, fillPrice: 102 } : { status: 'PENDING', filledQuantity: 200, fillPrice: 100 });
    prism.cancelOrder = async () => { throw new Error('cancel refused'); };
    await failureOf(buyOnPrism({ userId: 'PBU', tradingSymbol: tsym, brokerToken: 'tokB', quantity: 300, exchange: 'NFO' } as any));
    assert(qty('PBU', tsym) === 200, `the filled 200 are booked at once (open ${qty('PBU', tsym)})`);
    complete = true;
    await pendingPrism.pollPendingPrismLimitOrders();
    assert(qty('PBU', tsym) === 300, `the later 100 are booked too (open ${qty('PBU', tsym)})`);
    assert(Math.abs((row('PBU', tsym)?.price ?? 0) - 102) < 0.001, `the average price is the order's own (${row('PBU', tsym)?.price})`);
}

async function repeatsAndRestart() {
    console.log('Repeated and restarted reports of a partly booked buy');
    resetSeenFills();
    const events: Trade[] = [];
    bookkeeping.onFill((_u, t) => { if (t.user === 'RU') events.push(t); });
    const part = () => fill('RU', 'kite', 'RSYM', 'R1', 'Buy', 130, 100, { partOfLiveOrder: true } as any);
    const all = () => fill('RU', 'kite', 'RSYM', 'R1', 'Buy', 260, 101);
    await bookkeeping.recordFill(part());
    await Promise.all([bookkeeping.recordFill(all()), bookkeeping.recordFill(all())]);
    await bookkeeping.recordFill(part());
    assert(qty('RU', 'RSYM') === 260, `two deliveries of the whole fill add the rest once (open ${qty('RU', 'RSYM')})`);
    assert(events.length === 2 && events.every((e) => !isDuplicateFill(e)), 'the strategies see both parts although they are the same size');

    await bookkeeping.recordFill(fill('RU2', 'kite', 'RSYM2', 'R2', 'Buy', 130, 100, { partOfLiveOrder: true } as any));
    await sleep(20);
    b.processedFillIds.clear(); b.livePartialBuys?.clear(); // a restart: only the stored fill and the restored row remain
    await bookkeeping.recordFill(fill('RU2', 'kite', 'RSYM2', 'R2', 'Buy', 195, 100));
    await sleep(20);
    b.processedFillIds.clear(); b.livePartialBuys?.clear();
    await bookkeeping.recordFill(fill('RU2', 'kite', 'RSYM2', 'R2', 'Buy', 195, 100));
    assert(qty('RU2', 'RSYM2') === 195, `after a restart the rest is booked once (open ${qty('RU2', 'RSYM2')})`);

    await bookkeeping.recordFill(fill('RU3', 'kite', 'RSYM3', 'R3', 'Buy', 65, 100));
    await bookkeeping.recordFill(fill('RU3', 'kite', 'RSYM3', 'R3', 'Buy', 130, 100));
    assert(qty('RU3', 'RSYM3') === 65, 'an order not marked as partly booked still books once');
}

async function kiteBuy() {
    console.log('Kite buy: partial, cancel refused, the rest fills later');
    const kite: any = Kite.getInstance();
    kite.hasValidSession = async () => true;
    kite.placeLimitBuyOption = async () => ({ orderId: 'K1' });
    kite.getFillPrice = async () => { throw Object.assign(new Error('partial'), { driftCancelled: true, filledQuantity: 65, averagePrice: 100, orderMayBeLive: true }); };
    kite.getKiteConnect = () => ({ getOrders: async () => [{ order_id: 'K1', status: 'COMPLETE', average_price: 102, filled_quantity: 130 }] });
    await failureOf(marketBuyBareOnKite('KU', 'NIFTY26D2926000CE', 'tokK', 130));
    assert(qty('KU', 'NIFTY26D2926000CE') === 65, 'the filled 65 are booked at once');
    await pendingKite.pollPendingLimitOrders();
    assert(qty('KU', 'NIFTY26D2926000CE') === 130, `the later 65 are booked too (open ${qty('KU', 'NIFTY26D2926000CE')})`);
}

async function breezeBuy() {
    console.log('Breeze buy: partial reported while the order may still fill');
    const expiry = (() => { const d = new Date(Date.now() + 7 * 86400000); return `${String(d.getUTCDate()).padStart(2, '0')}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]}-${d.getUTCFullYear()}`; })();
    const contract: FnoRecord = { token: 'BZ1', instrumentName: 'OPTIDX', shortName: 'NIFTY', series: 'OPTION', expiryDate: expiry, strikePrice: '25150', optionType: 'CE', lotSize: 65, tickSize: 0.05, companyName: 'NIFTY', exchange: 'NFO' };
    for (const fn of ['findByToken', 'findOption', 'findATMOption', 'findNearestExpiryOption']) (BreezeContractMaster.getInstance() as any)[fn] = async () => contract;
    const breeze: any = Breeze.getInstance();
    breeze.hasValidSession = async () => true;
    breeze.placeOrder = async () => ({ orderId: 'Z1' });
    breeze.getQuotes = async () => ({ Success: [{ best_bid_price: '100', best_offer_price: '100.05', ltp: '100' }] });
    breeze.getFillPrice = async () => { throw Object.assign(new Error('partial'), { driftCancelled: true, filledQuantity: 65, averagePrice: 100, orderMayBeLive: true }); };
    breeze.getOrderDetail = async () => ({ Success: [{ status: 'Executed', average_price: '102', pending_quantity: '0', quantity: '130' }] });
    (BreezeOrderNotifyStream.getInstance() as any).waitForFill = async () => { throw new Error('not filled'); };
    await failureOf(marketBuyBareOnBreeze('ZU', 'NIFTY25150CE', 'BZ1', 130));
    assert(qty('ZU', 'NIFTY25150CE') === 65, `the filled 65 are booked at once (open ${qty('ZU', 'NIFTY25150CE')})`);
    await pendingBreeze.pollPendingBreezeLimitOrders();
    assert(qty('ZU', 'NIFTY25150CE') === 130, `the later 65 are booked too (open ${qty('ZU', 'NIFTY25150CE')})`);
}

async function antSell() {
    console.log('ANT resting sell: cancelled, the trade book behind the order status');
    const tsym = 'NIFTY29DEC26C26200';
    const ant: any = ANT.getInstance();
    ant.cancelOrder = async () => undefined;
    ant.getOrderStatus = async () => ({ status: 'CANCELLED', filledQuantity: 65 });
    ant.getFilledFromTradeBook = async () => ({ quantity: 30, avgPrice: 95 });
    await bookkeeping.recordFill(fill('AU', 'ant', tsym, 'AB0', 'Buy', 130, 90));
    pendingAnt.trackPendingAntLimitOrder({ orderId: 'A1', userId: 'AU', tradingSymbol: tsym, instrumentId: 'T' + tsym, quantity: 130, exchange: 'NFO', action: 'Sell' } as any);
    const error = await failureOf(squareOffOnAnt('AU', tsym, 130, 'NFO'));
    assert(!!error && qty('AU', tsym) === 130, `nothing is booked from a trade book that is behind (open ${qty('AU', tsym)})`);
    assert(pendingAnt.isPendingAntOrder('A1'), 'the sell stays on the pending list for the poller');
}

async function main() {
    await prismSell();
    await prismBuy();
    await repeatsAndRestart();
    await kiteBuy();
    await breezeBuy();
    await antSell();
    console.log(process.exitCode === 1 ? 'SOME TESTS FAILED' : 'ALL TESTS PASSED');
    process.exit(process.exitCode ?? 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
