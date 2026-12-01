/**
 * squareOffOnBreeze never sells beside its own earlier sell that it could neither cancel nor confirm closed (it goes on the pending list, which books its fill).
 * Mocks only (no broker call). Run: node ./dist/test/breezeUnsettledSell.test.js
 */
import Breeze from '../breeze/Breeze';
import ANT from '../ant/ANT';
import BreezeContractMaster, { FnoRecord } from '../breeze/BreezeContractMaster';
import BreezeOrderNotifyStream from '../breeze/BreezeOrderNotifyStream';
import bookkeeping from '../processes/order/bookkeeping';
import { Trade } from '../model/model';
import { squareOffOnBreeze } from '../processes/order/breezeExecutor';
import { findPendingOrdersForSymbol, pollPendingBreezeLimitOrders } from '../processes/order/breezePendingLimitOrders';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

const expiry = (() => { const d = new Date(Date.now() + 7 * 86400000); return `${String(d.getUTCDate()).padStart(2, '0')}-${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()]}-${d.getUTCFullYear()}`; })();
const contract: FnoRecord = { token: 'BZ1', instrumentName: 'OPTIDX', shortName: 'NIFTY', series: 'OPTION', expiryDate: expiry, strikePrice: '25150', optionType: 'CE', lotSize: 65, tickSize: 0.05, companyName: 'NIFTY', exchange: 'NFO' };

async function failureOf(p: Promise<unknown>): Promise<any> { try { await p; return undefined; } catch (e) { return e; } }

async function main() {
    const placed: any[] = [];
    let status: any = null; // what getOrderDetail answers; null = unreadable
    const breeze: any = Breeze.getInstance();
    breeze.hasValidSession = async () => true;
    breeze.placeOrder = async (o: any) => { placed.push(o); return { orderId: `S${placed.length}` }; };
    breeze.getQuotes = async () => ({ Success: [{ best_bid_price: '99', best_offer_price: '100', ltp: '100' }] });
    breeze.getFillPrice = async () => { throw new Error('not filled'); };
    breeze.cancelOrder = async () => { throw new Error('cancel refused'); };
    breeze.getOrderDetail = async () => { if (!status) throw new Error('order detail unreadable'); return { Success: [status] }; };
    breeze.getPortfolioPositions = async () => ({ Success: [{ stock_code: 'NIFTY', expiry_date: expiry, strike_price: '25150', right: 'Call', action: 'Buy', quantity: '65', exchange_code: 'NFO' }] });
    (BreezeOrderNotifyStream.getInstance() as any).waitForFill = async () => { throw new Error('not filled'); };
    (ANT.getInstance() as any).getLiveQuote = async () => ({ ltp: 100, bid: 99, ask: 100 });
    for (const fn of ['findByToken', 'findOption', 'findATMOption', 'findNearestExpiryOption']) (BreezeContractMaster.getInstance() as any)[fn] = async () => contract;
    const held = Object.assign(new Trade(), { tsym: 'NIFTY25150CE', token: 'BZ1', quantity: 65, price: 90, action: 'Buy', user: 'U', broker: 'breeze' });
    bookkeeping.trades.push(held);

    const first = await failureOf(squareOffOnBreeze('U', held.tsym, 65));
    assert(placed.length === 1 && !!first?.orderMayBeLive, `status unreadable after a refused cancel: no second sell, reported as may be live (placed ${placed.length}: ${first?.message})`);

    const onPoller = () => findPendingOrdersForSymbol('U', held.tsym);
    assert(onPoller().length === 1 && onPoller()[0].orderId === 'S1' && onPoller()[0].quantity === 65 && onPoller()[0].quiet === true, 'the unsettled sell is on the pending list');

    const second = await failureOf(squareOffOnBreeze('U', held.tsym, 65));
    assert(placed.length === 1 && !!second, `the retry places nothing while the earlier sell may rest (placed ${placed.length}: ${second?.message})`);

    status = { status: 'Ordered', quantity: '65', pending_quantity: '65' };
    const third = await failureOf(squareOffOnBreeze('U', held.tsym, 65));
    assert(placed.length === 1 && !!third, 'still resting by its status: nothing placed');

    status = { status: 'Cancelled', quantity: '65', pending_quantity: '0', cancelled_quantity: '65' };
    await failureOf(squareOffOnBreeze('U', held.tsym, 65));
    assert(placed.length > 1, `once it reads closed a new sell is placed (placed ${placed.length})`);

    // The earlier sell filled in part while it could not be cancelled: its fill is booked once it ends, and only the rest is sold again.
    placed.length = 0;
    const V = Object.assign(new Trade(), { tsym: 'NIFTY25150CE', token: 'BZ1', quantity: 130, price: 90, action: 'Buy', user: 'V', broker: 'breeze' });
    bookkeeping.trades.push(V);
    const openV = () => bookkeeping.trades.find((t) => t.user === 'V')?.quantity ?? 0;
    breeze.getPortfolioPositions = async () => ({ Success: [{ stock_code: 'NIFTY', expiry_date: expiry, strike_price: '25150', right: 'Call', action: 'Buy', quantity: '130', exchange_code: 'NFO' }] });
    status = { status: 'Ordered', quantity: '130', pending_quantity: '65', average_price: '99' };
    await failureOf(squareOffOnBreeze('V', held.tsym, 130));
    const mine = () => findPendingOrdersForSymbol('V', held.tsym);
    assert(openV() === 130 && mine().length === 1 && mine()[0].quantity === 130, `partly filled and still resting: nothing booked yet, the whole order tracked (open ${openV()})`);

    status = { status: 'Cancelled', quantity: '130', pending_quantity: '0', cancelled_quantity: '65', average_price: '99' };
    breeze.getPortfolioPositions = async () => ({ Success: [{ stock_code: 'NIFTY', expiry_date: expiry, strike_price: '25150', right: 'Call', action: 'Buy', quantity: '65', exchange_code: 'NFO' }] });
    const earlier = mine()[0].orderId;
    const before = placed.length;
    breeze.getFillPrice = async () => 99; // the new sell fills at once
    await failureOf(squareOffOnBreeze('V', held.tsym, 130));
    assert(placed.length === before + 1 && String(placed[before]?.quantity) === '65' && openV() === 65, `the next square-off sells only the 65 still held (sold ${placed[before]?.quantity}, open ${openV()})`);
    await pollPendingBreezeLimitOrders();
    assert(!mine().some((o) => o.orderId === earlier) && openV() === 0, `the earlier order's 65 are booked by the poller (open ${openV()})`);

    console.log(process.exitCode === 1 ? 'SOME TESTS FAILED' : 'ALL TESTS PASSED');
    process.exit(process.exitCode ?? 0);
}
main();
