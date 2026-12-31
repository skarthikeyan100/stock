/**
 * WeeklyStraddleStrategy against a stubbed OrderClient, leg ops, clock and state store (no broker, no Mongo, no network).
 * Run: npx tsc, then: node ./dist/test/weeklyStraddleStrategy.test.js
 */
import '../util/tz';
import OrderClient from '../processes/strategies/OrderClient';
import WeeklyStraddleStrategy, { exitDayOf } from '../strategy/WeeklyStraddleStrategy';
const tokenRouter = require('../processes/strategies/tokenRouter');

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

let held: any[] = [];
const fake: any = {
    resolveOptionContract: async (_u: string, p: any) => ({ tsym: `NIFTY${p.strike}${p.right}`, token: `${p.right}-T`, exchange: 'NFO' }),
    getOrderPrice: async () => ({ price: 100 }),
    getOpenTrades: async () => held,
};
(OrderClient as any).getInstance = () => fake;
tokenRouter.watchTokenOnSource = () => undefined;
tokenRouter.unwatchTokenOnSource = () => undefined;

let buys: string[] = [], sells: string[] = [], failSell = false;
const store: { doc: any } = { doc: null };
let clock = new Date(2026, 11, 30, 10, 0, 5); // Wednesday 30 Dec 2026
const expiry = Date.UTC(2027, 0, 5); // Tuesday

async function make(): Promise<any> {
    const s: any = new WeeklyStraddleStrategy('WS-test');
    s.enabled = true;
    s.cfg = () => ({ quantity: 65, targetPercent: 10, brokers: ['paper'] });
    s.now = () => clock;
    s.expiryMsOf = () => expiry;
    s.readState = async () => (store.doc ? JSON.parse(JSON.stringify(store.doc)) : null);
    s.writeState = async (d: any) => { store.doc = d; };
    s.ops = () => ({
        buy: async (_u: string, tsym: string, _t: string, quantity: number) => { buys.push(tsym); return { quantity, price: 100 }; },
        sell: async (_u: string, tsym: string) => { if (failSell) throw new Error('no position'); sells.push(tsym); },
    });
    await s.reconcile();
    return s;
}
const nifty = (s: any) => s.processNiftyQuote({ ltp: 23512 });
const option = (s: any, token: string, ltp: number) => s.processOptionQuote({ token, ltp });
// localDayKey reads the real clock; the entry dedupe only needs it to be stable within one run.

(async () => {
    console.log('WeeklyStraddleStrategy');
    assert(exitDayOf(expiry) === '2027-01-04', 'Tuesday expiry is sold on Monday');
    assert(exitDayOf(Date.UTC(2027, 0, 4)) === '2027-01-01', 'Monday (holiday-shifted) expiry is sold on Friday');

    clock = new Date(2026, 11, 29, 10, 0, 5);
    let s = await make();
    await nifty(s);
    assert(buys.length === 0, 'no buy on a Tuesday');
    clock = new Date(2026, 11, 30, 9, 59, 0);
    await nifty(s);
    assert(buys.length === 0, 'no buy before 10:00');

    clock = new Date(2026, 11, 30, 14, 40, 0); // enabled late on Wednesday
    await Promise.all([nifty(s), nifty(s)]);
    assert(buys.join() === 'NIFTY23500CE,NIFTY23500PE', 'one ATM CE and one ATM PE, once');
    await nifty(s);
    assert(buys.length === 2, 'no second entry the same day');

    await option(s, 'CE-T', 130);
    assert(sells.length === 0, 'one leg priced only: not judged');
    await option(s, 'PE-T', 89);
    assert(sells.length === 0, 'CE +30%, PE -11%: combined +9.5%, both held');

    console.log('  restart keeps both legs');
    s = await make();
    assert(s.isRunning() && s.canHandleOptionQuote({ token: 'PE-T' }) && s.canHandleOptionQuote({ token: 'CE-T' }), 'both restored as open');
    await option(s, 'CE-T', 130);
    await Promise.all([option(s, 'PE-T', 90), option(s, 'PE-T', 91)]);
    assert([...sells].sort().join() === 'NIFTY23500CE,NIFTY23500PE' && !s.isRunning(), 'combined +10%: both sold, once each');

    console.log('  time exit');
    store.doc = null; buys = []; sells = [];
    clock = new Date(2026, 11, 30, 10, 0, 5);
    s = await make();
    await nifty(s);
    clock = new Date(2027, 0, 4, 15, 14, 0);
    await nifty(s);
    assert(sells.length === 0, 'Monday 15:14: still held');
    clock = new Date(2027, 0, 4, 15, 15, 0);
    await nifty(s);
    assert(sells.length === 2 && !s.isRunning(), 'both sold at Monday 15:15');

    console.log('  a leg already sold elsewhere is dropped, not retried for ever');
    store.doc = null; buys = []; sells = []; held = [];
    clock = new Date(2026, 11, 30, 10, 0, 5);
    s = await make();
    await nifty(s);
    failSell = true;
    await option(s, 'CE-T', 120);
    await option(s, 'PE-T', 100);
    assert(store.doc.legs.every((l: any) => l.status === 'closed'), 'closed when the books hold nothing');

    console.log('  disabled: no order');
    store.doc = null; sells = []; failSell = false;
    s = await make();
    await nifty(s);
    s.enabled = false;
    await option(s, 'CE-T', 200);
    await option(s, 'PE-T', 200);
    assert(sells.length === 0, 'no sell while disabled');

    console.log('  a buy with an unknown outcome is taken over when the books show it');
    store.doc = null; buys = []; sells = [];
    s = await make();
    s.ops = () => ({ buy: async () => { throw new Error('timeout'); }, sell: async (_u: string, tsym: string) => { sells.push(tsym); } });
    await nifty(s);
    assert(store.doc.legs.every((l: any) => l.status === 'buying'), 'both legs unknown');
    held = [{ tsym: 'NIFTY23500CE', broker: 'paper', quantity: 65, price: 90 }];
    await nifty(s);
    await option(s, 'CE-T', 200);
    assert(sells.length === 0, 'PE still unknown: the pair is incomplete, no target');
    held.push({ tsym: 'NIFTY23500PE', broker: 'paper', quantity: 65, price: 110 });
    s = await make(); // a restart adopts it
    s.ops = () => ({ sell: async (_u: string, tsym: string) => { sells.push(tsym); } });
    await option(s, 'CE-T', 120);
    await option(s, 'PE-T', 100);
    assert(sells.length === 2, 'adopted pair sold at combined +10% on 200');

    console.log('  half-hourly scalp');
    let rows: any[] = [], resting: any[] = [], orders: string[] = [];
    fake.getOpenTrades = async (u: string) => (u.endsWith('-Scalp') ? rows : []);
    fake.getPendingSells = async () => resting;
    fake.getPendingBuys = async () => [];
    fake.brokerPlaceLimitSellBare = async (u: string, p: any) => { orders.push(`${u} SELL ${p.quantity} ${p.tradingSymbol} @ ${p.price}`); resting.push({ quantity: p.quantity }); return {}; };
    fake.cancelRestingLimitSells = async () => { orders.push('cancel'); resting = []; return { cancelFailed: false }; };
    store.doc = null; failSell = false;
    clock = new Date(2026, 11, 30, 10, 0, 5);
    s = await make();
    s.cfg = () => ({ quantity: 65, targetPercent: 10, scalpAmount: 250000, brokers: ['paper'] });
    s.ops = () => ({
        buy: async (u: string, tsym: string, _t: string, quantity: number) => { orders.push(`${u} BUY ${quantity} ${tsym}`); if (u.endsWith('-Scalp')) rows = [{ tsym, broker: 'paper', quantity, price: 104 }]; return { quantity, price: u.endsWith('-Scalp') ? 104 : 100 }; },
        sell: async (u: string, tsym: string, _t: string, quantity: number) => { orders.push(`${u} MARKET SELL ${quantity} ${tsym}`); if (u.endsWith('-Scalp')) rows = []; },
    });
    const flush = async () => { await nifty(s); await s.scalpWork; };
    const half = async (h: number, m: number, ce: number, pe: number, day = 30, month = 11, year = 2026) => {
        clock = new Date(year, month, day, h, m, 5);
        await option(s, 'CE-T', ce); await option(s, 'PE-T', pe); await flush();
    };
    await flush();
    orders = [];
    await half(9, 30, 100, 100);
    assert(!store.doc.snapshot || !store.doc.snapshot.slot.endsWith(' 585'), 'nothing is noted for 09:45 before 09:45');
    store.doc.snapshot = undefined; s.state.snapshot = undefined; // drop the entry-time note
    await half(10, 15, 100, 100);
    assert(orders.length === 0, 'the first note buys nothing');
    await half(10, 45, 96, 98);
    assert(orders.length === 0, 'both fell: nothing');
    await half(11, 15, 104, 101);
    assert(orders.join(';') === 'WS-test-Scalp BUY 2340 NIFTY23500CE;WS-test-Scalp SELL 1755 NIFTY23500CE @ 106;WS-test-Scalp SELL 585 NIFTY23500CE @ 106', 'CE rose 8 vs PE 3: 250000 buys 2340 at 104, sell at +2 in two parts');
    orders = [];
    await half(11, 45, 96, 110);
    assert(orders.length === 0, 'previous scalp still open: skipped');
    rows = []; resting = [];
    await half(12, 15, 95, 112);
    assert(orders[0] === 'WS-test-Scalp BUY 2210 NIFTY23500PE', 'after the sell filled, the next buys the PE');
    orders = []; rows = []; resting = [];
    await half(9, 40, 105, 100, 31);
    assert(orders.length === 0, 'next morning, before 09:45: nothing');
    await half(9, 45, 105, 100, 31);
    assert(orders[0]?.startsWith('WS-test-Scalp BUY') && orders[0].endsWith('NIFTY23500CE'), 'the gap buys at 09:45');
    orders = [];
    await half(15, 24, 89, 112, 4, 0, 2027);
    await s.scalpWork;
    assert(orders.includes('cancel') && orders.some((o) => o.startsWith('WS-test-Scalp MARKET SELL') && o.endsWith('NIFTY23500CE')), 'Monday 15:24: resting sell cancelled, rest sold');

    console.log('  scalp stop');
    rows = [{ tsym: 'NIFTY23500CE', broker: 'paper', quantity: 650, price: 120 }]; resting = [{ quantity: 650 }]; orders = [];
    store.doc = { userId: 'WS-test', entryDay: null, exitDay: '2027-01-04', legs: [], scalps: [{ broker: 'paper', right: 'CE', tsym: 'NIFTY23500CE', token: 'CE-T', exchange: 'NFO', qty: 650, buyPrice: 120, status: 'open', exitDay: '2027-01-04' }] };
    clock = new Date(2026, 11, 31, 11, 0, 0);
    s = await make();
    s.ops = () => ({ sell: async (u: string, tsym: string, _t: string, quantity: number) => { orders.push(`${u} MARKET SELL ${quantity} ${tsym}`); rows = []; } });
    assert(s.canHandleOptionQuote({ token: 'CE-T' }), 'a scalp is watched with no straddle left');
    await option(s, 'CE-T', 110.05);
    assert(orders.length === 0, '9.95 below: held');
    await Promise.all([option(s, 'CE-T', 110), option(s, 'CE-T', 109)]);
    assert(orders.join(';') === 'cancel;WS-test-Scalp MARKET SELL 650 NIFTY23500CE', '10 below: resting sell cancelled, sold once');

    console.log(process.exitCode ? 'TESTS FAILED' : 'ALL TESTS PASSED');
    process.exit(process.exitCode ?? 0);
})();
