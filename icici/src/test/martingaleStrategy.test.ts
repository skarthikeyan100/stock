/**
 * MartingaleStrategy against a stubbed OrderClient, clock and state store (no broker, no Mongo, no network).
 * Run: npx tsc, then: node ./dist/test/martingaleStrategy.test.js
 */
import '../util/tz';
import OrderClient from '../processes/strategies/OrderClient';
import MartingaleStrategy from '../strategy/MartingaleStrategy';
const tokenRouter = require('../processes/strategies/tokenRouter');

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

// The books, the resting sells and what was ordered.
let held = 0, cost = 0, resting: { quantity: number; price: number }[] = [], orders: string[] = [];
let pcr = 1.2, fill = 0, buyError = '', cancelFails = false, live = 0;
const premiumOf = (strike: number) => Math.max(1, 120 - Math.abs(strike - 23500) / 5); // 23800 = 60
const fake: any = {
    getPCR: async () => pcr,
    resolveOptionContract: async (_u: string, p: any) => ({ tsym: `NIFTY${p.strike}${p.right}`, token: `${p.strike}${p.right}`, exchange: 'NFO' }),
    getOptionLtp: async (_u: string, p: any) => premiumOf(parseInt(p.token, 10)),
    getOpenTrades: async () => (held > 0 ? [{ tsym: current, broker: 'paper', quantity: held, price: cost / held }] : []),
    getPendingSells: async () => resting,
    stats: async () => ({ trades: [], closedTrades: booked }),
    chunkedSquareOff: async (_u: string, p: any) => { orders.push(`MARKET SELL ${p.quantity}`); held = 0; cost = 0; return { quantity: p.quantity }; },
    getLiveQuantity: async () => live,
    brokerPlaceLimitSellBare: async (_u: string, p: any) => { resting.push({ quantity: p.quantity, price: p.price }); orders.push(`SELL ${p.quantity} @ ${p.price}`); return {}; },
    cancelRestingLimitSells: async () => { if (cancelFails) return { cancelFailed: true }; resting = []; orders.push('cancel'); return { cancelFailed: false }; },
    buyContractBare: async (_u: string, tsym: string, _t: string, quantity: number, _e: string, price: number) => {
        if (buyError) throw new Error(buyError);
        current = tsym;
        const at = fill || price;
        held += quantity; cost += quantity * at;
        orders.push(`BUY ${quantity} ${tsym}`);
        return { quantity, price: at };
    },
};
let current = '';
let booked: any[] = [], cap = 0;
(OrderClient as any).getInstance = () => fake;
tokenRouter.watchTokenOnSource = () => undefined;
tokenRouter.unwatchTokenOnSource = () => undefined;

const store: { doc: any } = { doc: null };
let clock = new Date(2026, 11, 31, 9, 15, 5);
const expiry = Date.UTC(2027, 0, 5);
let stopCount = 5;

async function make(): Promise<any> {
    const s: any = new MartingaleStrategy('M-test');
    s.enabled = true;
    s.cfg = () => ({ initialQuantity: 65, maxPremium: 60, stop: 10, lowStop: 2, addInterval: 30, stopCount, target: 10, targetStep: 2, minTarget: 2, brokers: ['paper'] });
    s.now = () => clock;
    s.expiryMsOf = () => expiry;
    s.profitCap = () => cap;
    s.readState = async () => (store.doc ? JSON.parse(JSON.stringify(store.doc)) : null);
    s.writeState = async (d: any) => { store.doc = d; };
    await s.reconcile();
    return s;
}
const later = (ms = 6000) => { clock = new Date(clock.getTime() + ms); };
const nifty = async (s: any) => { later(); await s.processNiftyQuote({ ltp: 23500 }); await s.work; };
const option = async (s: any, ltp: number) => { later(); await s.processOptionQuote({ token: s.state.cycle.token, ltp }); await s.work; };
const wait = () => later(30 * 60_000);
const sellFilled = () => { held = 0; cost = 0; resting = []; };
const clear = () => { sellFilled(); store.doc = null; orders = []; pcr = 1.2; fill = 0; buyError = ''; cancelFails = false; live = 0; };

(async () => {
    console.log('MartingaleStrategy');
    clear();
    let s = await make();
    await nifty(s);
    assert(orders.join(';') === 'BUY 65 NIFTY23200PE;SELL 65 @ 70', 'PCR 1.2 buys the PE 300 out at 60, at 09:15, target +10');

    for (const price of [50, 40, 30, 20, 10]) { wait(); await option(s, price); }
    assert(orders.filter((o) => o.startsWith('BUY')).map((o) => o.split(' ')[1]).join() === '65,65,130,260,520,1040', 'holdings double at every stop');
    assert(held === 2080 && s.state.cycle.adds === 5, 'stopCount 5: 2080 held');
    assert(orders.includes('SELL 65 @ 70') && orders.includes('SELL 130 @ 63') && orders.includes('SELL 260 @ 53.5'), 'target +10, +8, +6 on the average');
    assert(resting.length === 2 && resting[0].quantity === 1755 && resting[1].quantity === 325 && resting[0].price === 21.7, '2080 split at the freeze quantity, +2 on 19.69');
    const before = orders.length;
    wait();
    await option(s, 1);
    assert(orders.length === before, 'no sixth add');

    console.log('  restart of the cycle after the sell, on the other side');
    sellFilled(); orders = []; pcr = 0.8;
    await nifty(s);
    assert(orders.length === 0, 'one empty read of the books is not enough');
    await nifty(s);
    await nifty(s);
    assert(orders[0] === 'BUY 65 NIFTY23800CE', 'new cycle on the CE');

    console.log('  stopCount 9 goes on below 10, at 8, 6, 4 and 2');
    stopCount = 9; clear();
    s = await make();
    await nifty(s);
    for (const price of [50, 40, 30, 20, 10, 8, 6, 4, 2]) { wait(); await option(s, price); }
    assert(held === 33280 && s.state.cycle.adds === 9, '9 stops: 33280 held');
    stopCount = 5;

    console.log('  overnight: process restart, the lapsed sell is placed again; expiry');
    clear();
    s = await make();
    await nifty(s);
    resting = []; orders = [];
    clock = new Date(2027, 0, 1, 9, 15, 5);
    s = await make();
    assert(orders.length === 0 && s.isRunning(), 'reconcile orders nothing');
    await nifty(s);
    assert(orders.join(';') === 'SELL 65 @ 70', 'resting sell placed again');
    clock = new Date(2027, 0, 6, 9, 15, 5);
    orders = []; sellFilled();
    await nifty(s);
    assert(!s.isRunning(), 'expired contract ends the cycle');
    clock = new Date(2026, 11, 31, 10, 0, 0);

    console.log('  failed cancel: nothing added');
    clear();
    s = await make();
    await nifty(s);
    cancelFails = true; orders = [];
    wait();
    await option(s, 50);
    assert(orders.length === 0 && held === 65, 'no buy over a sell that may still rest');
    cancelFails = false; later(31_000);
    await option(s, 50);
    assert(held === 130, 'added on the retry');

    console.log('  refused add: the sell is placed again, then retried');
    clear();
    s = await make();
    await nifty(s);
    buyError = '[NOT_PLACED] no funds'; orders = [];
    wait();
    await option(s, 50);
    assert(orders.join(';') === 'cancel;SELL 65 @ 70' && !s.state.cycle.pending, 'holdings stay covered');

    console.log('  partly sold before the stop: the add doubles what is left');
    clear();
    s = await make();
    s.cfg = () => ({ initialQuantity: 130, maxPremium: 60, stop: 10, lowStop: 2, addInterval: 30, stopCount, target: 10, targetStep: 2, minTarget: 2, brokers: ['paper'] });
    await nifty(s);
    held = 65; cost = 65 * 60; orders = [];
    wait();
    await option(s, 50);
    assert(orders.includes('BUY 65 NIFTY23200PE') && held === 130, '65 left, 65 bought');

    console.log('  unknown buy: nothing more is bought until the books show it');
    clear();
    s = await make();
    await nifty(s);
    buyError = 'timeout'; orders = [];
    wait();
    await option(s, 50);
    buyError = ''; wait();
    await option(s, 40);
    assert(!orders.some((o) => o.startsWith('BUY')), 'no second buy');
    held = 130; cost = 65 * 60 + 65 * 50;
    s = await make();
    await nifty(s);
    assert(s.state.cycle.avg === 55 && s.state.cycle.adds === 1 && resting.length === 1 && resting[0].quantity === 130 && resting[0].price === 63, 'adopted: average 55, sell at +8');

    console.log('  maxProfit: booked + open reaching the cap sells everything and stops the day');
    clear(); cap = 5000;
    booked = [{ user: 'M-test', broker: 'paper', entryTime: Date.now(), realizedPnL: 4500 }];
    s = await make();
    await nifty(s);
    await option(s, 67);
    assert(held === 65, '4500 + 455 open: held');
    orders = [];
    await option(s, 68);
    assert(orders.join(';') === 'cancel;MARKET SELL 65' && !s.isRunning(), '4500 + 520 open: sold');
    await nifty(s);
    assert(orders.length === 2, 'no new cycle that day');
    s.reset();
    await nifty(s);
    assert(s.isRunning(), 'an admin reset counts again from the booked P&L');
    cap = 0; booked = [];

    console.log('  an add needs both the 30 minutes and a stop; the holdings double once per stop');
    clear();
    s = await make();
    await nifty(s);
    orders = [];
    await option(s, 35);
    assert(orders.length === 0, 'two stops down but under 30 minutes: nothing');
    wait();
    await option(s, 51);
    assert(orders.length === 0, '30 minutes but no stop: nothing');
    await option(s, 35);
    assert(orders.includes('BUY 195 NIFTY23200PE') && held === 260 && s.state.cycle.adds === 2, 'two stops: 195 bought, 260 held');
    assert(s.stopsCrossed(14.65, 4.15) === 2 && s.stopsCrossed(40.6, 14.65) === 2 && s.stopsCrossed(40.6, 4.15) === 5 && s.stopsCrossed(4.15, 4.1) === 0, 'below 10 the levels are 8, 6, 4, 2');
    wait();
    await option(s, 1);
    assert(held === 2080 && s.state.cycle.adds === 5, 'capped at 5 stops: 2080 held');

    console.log('  disabled: no order');
    clear();
    s = await make();
    s.enabled = false;
    await nifty(s);
    assert(orders.length === 0, 'no buy');

    console.log(process.exitCode ? 'TESTS FAILED' : 'ALL TESTS PASSED');
    process.exit(process.exitCode ?? 0);
})();
