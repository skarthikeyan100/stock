/**
 * Lock profits (processes/order/lockProfits.ts) against fake brokers, and the live price book it prices from (priceBook.ts). A lock sell is a
 * limit order at the locked price: it is never moved lower, and it is fine for it not to fill.
 * Run: npx tsc, then: node ./dist/test/lockProfits.test.js
 */
import assert from 'assert';
import { runLockProfits, LockDeps, LockOrder } from '../processes/order/lockProfits';
import { PriceBook, syncPositionSubscriptions, antContractOf } from '../processes/order/priceBook';
import { OrderAlreadyFilledError } from '../processes/order/BrokerExecutor';
import { setOrderQueueTimingsForTest, inUrgentOrderContext } from '../util/brokerOrderQueue';
import { Trade } from '../model/model';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const T = { roundMs: 30, durationMs: 150, graceMs: 100 };

const row = (user: string, broker: string, tsym: string, quantity: number, price = 100, extra: Partial<Trade> = {}): Trade =>
    Object.assign(new Trade(), { user, broker, tsym, quantity, price, token: tsym, ...extra });

interface World {
    deps: LockDeps;
    rows: Trade[];
    orders: (LockOrder & { broker: string })[];
    prices: Map<string, number | undefined>;
    calls: { at: number; op: string; broker: string; user: string; tsym: string; price?: number; qty?: number; urgent: boolean }[];
    hang: Set<string>;               // brokers whose writes never return
    refuseModify: Set<string>;       // order ids whose modify is refused
    filledOnCancel: Set<string>;     // order ids whose cancel reports "already filled"
    userSells: { user: string; tsym: string; price: number; qty: number }[];
    userReprices: string[];
    notCoveredAsked: string[][];
}

function world(rows: Trade[], orders: (LockOrder & { broker: string })[], prices: Record<string, number | undefined>): World {
    const w: World = { rows, orders, prices: new Map(Object.entries(prices)), calls: [], hang: new Set(), refuseModify: new Set(), filledOnCancel: new Set(), userSells: [], userReprices: [], notCoveredAsked: [], deps: undefined as any };
    const t0 = Date.now();
    let seq = 0;
    const log = (op: string, broker: string, user: string, tsym: string, price?: number, qty?: number) => w.calls.push({ at: Date.now() - t0, op, broker, user, tsym, price, qty, urgent: inUrgentOrderContext() });
    w.deps = {
        timings: T,
        rows: () => w.rows,
        covers: (u) => !u.includes('@') || u === 'me@x.com',
        pendingOrders: (b) => w.orders.filter((o) => o.broker === b),
        sellPrice: (r) => w.prices.get(r.tsym),
        executor: (user, broker) => ({
            brokerName: broker as any,
            findPendingOrders: (u: string, tsym: string) => w.orders.filter((o) => o.broker === broker && o.userId === u && o.tradingSymbol === tsym),
            modifyLimitSell: async (u: string, tsym: string, orderId: string, quantity: number, price: number) => {
                log('modify', broker, u, tsym, price, quantity);
                if (w.hang.has(broker)) await new Promise(() => {});
                if (w.refuseModify.has(orderId)) throw new Error('modify refused');
                const o = w.orders.find((x) => x.orderId === orderId); if (o) o.price = price;
            },
            cancelOrder: async (orderId: string) => {
                const o = w.orders.find((x) => x.orderId === orderId)!;
                log('cancel', broker, o?.userId, o?.tradingSymbol);
                if (w.hang.has(broker)) await new Promise(() => {});
                if (w.filledOnCancel.has(orderId)) throw new OrderAlreadyFilledError(orderId, o.quantity); // stays tracked until the fill is booked
                w.orders.splice(w.orders.indexOf(o), 1);
            },
            squareOffLimit: async (u: string, tsym: string, _tok: string, quantity: number, exchange: any, price: number) => {
                log('place', broker, u, tsym, price, quantity);
                if (w.hang.has(broker)) await new Promise(() => {});
                const orderId = `N${++seq}`;
                w.orders.push({ orderId, broker, userId: u, tradingSymbol: tsym, quantity, action: 'Sell', exchange, price });
                return { orderId, quantity };
            },
        }),
        placeUserSell: async (u, r, price, qty) => {
            w.userSells.push({ user: u, tsym: r.tsym, price, qty });
            const orderId = `U${++seq}`;
            w.orders.push({ orderId, broker: r.broker!, userId: u, tradingSymbol: r.tsym, quantity: qty, action: 'Sell', exchange: 'NFO', price });
            return { orderIds: [orderId], placedQuantity: qty };
        },
        noteUserReprice: async (_u, _b, _t, orderId) => { w.userReprices.push(orderId); },
        markLocked: (broker, orderId, price) => { const o = w.orders.find((x) => x.broker === broker && x.orderId === orderId); if (o) o.lockPrice = price; },
        notCovered: async (brokers) => { w.notCoveredAsked.push(brokers); return { positions: [{ broker: 'kite', tsym: 'MANUAL', quantity: 3510 }], errors: [] }; },
    };
    return w;
}
const sell = (orderId: string, broker: string, userId: string, tsym: string, quantity: number, price: number) =>
    ({ orderId, broker, userId, tradingSymbol: tsym, quantity, action: 'Sell' as const, exchange: 'NFO' as const, price });

async function main() {
    setOrderQueueTimingsForTest();

    // 1. Every first-pass write goes out together, in the urgent lane: resting sells are re-priced (one write each), the unrested one is placed.
    {
        const rows = [row('S1', 'kite', 'A', 65), row('S2', 'kite', 'A', 65), row('S1', 'ant', 'B', 65), row('S1', 'breeze', 'B', 65), row('S1', 'prism', 'C', 65)];
        const orders = [sell('1', 'kite', 'S1', 'A', 65, 110), sell('2', 'kite', 'S2', 'A', 65, 112), sell('3', 'ant', 'S1', 'B', 65, 110), sell('4', 'breeze', 'S1', 'B', 65, 110)];
        const w = world(rows, orders, { A: 90, B: 80, C: 70 });
        const t0 = Date.now();
        const res = await runLockProfits(w.deps);
        assert.ok(Date.now() - t0 < T.durationMs, 'returns once every sell is placed, without waiting for fills');
        const first = w.calls.slice(0, 5);
        assert.ok(first.every((c) => c.at < 100 && c.urgent), `first pass at once, urgent: ${JSON.stringify(w.calls)}`);
        assert.strictEqual(first.filter((c) => c.op === 'modify').length, 4);
        assert.deepStrictEqual(first.filter((c) => c.op === 'place').map((c) => [c.tsym, c.price, c.qty]), [['C', 70, 65]]);
        assert.strictEqual(w.calls.length, 5, 'a price that has not moved is not re-sent');
        assert.strictEqual(res.positions.length, 5);
        assert.ok(res.positions.every((p) => p.status === 'resting'), JSON.stringify(res.positions));
        assert.deepStrictEqual(res.notCovered, [{ broker: 'kite', tsym: 'MANUAL', quantity: 3510 }]);
        assert.deepStrictEqual(w.notCoveredAsked, [['kite', 'ant', 'breeze', 'prism']], 'every broker is checked, also one with nothing of ours open');
        assert.strictEqual(res.totalLockedPnl, (90 - 100) * 130 + (80 - 100) * 130 + (70 - 100) * 65);
    }

    // 2. A broker that never answers delays no other broker, and the call still returns.
    {
        const w = world([row('S1', 'kite', 'A', 65), row('S1', 'prism', 'B', 65)], [sell('1', 'kite', 'S1', 'A', 65, 110), sell('2', 'prism', 'S1', 'B', 65, 110)], { A: 90, B: 80 });
        w.hang.add('prism');
        const t0 = Date.now();
        const res = await runLockProfits(w.deps);
        assert.ok(Date.now() - t0 < 1000, 'returned after the deadline');
        assert.ok(w.calls.find((c) => c.broker === 'kite')!.at < 100);
        assert.strictEqual(res.positions.find((p) => p.broker === 'kite')!.status, 'resting');
        const hung = res.positions.find((p) => p.broker === 'prism')!;
        assert.ok(/did not answer/.test(hung.note ?? ''), hung.note);
    }

    // 3. The price falls after the lock: the sell stays at the locked price, filled or not.
    {
        const w = world([row('S1', 'kite', 'A', 65)], [sell('1', 'kite', 'S1', 'A', 65, 110)], { A: 90 });
        setTimeout(() => w.prices.set('A', 85), 20);
        const res = await runLockProfits(w.deps);
        await sleep(100);
        assert.deepStrictEqual(w.calls.map((c) => c.price), [90]);
        assert.deepStrictEqual([res.positions[0].status, res.positions[0].limitPrice], ['resting', 90]);
    }

    // 4. Every resting sell is brought to the locked price, a lower one too (it could fill below it); a retry uses the locked price although
    // the market has moved; one contract has one locked price on every broker.
    {
        const w = world([row('S1', 'kite', 'A', 130), row('S1', 'ant', 'A', 65)], [sell('1', 'kite', 'S1', 'A', 65, 80), sell('2', 'ant', 'S1', 'A', 65, 90)], { A: 90 });
        let failures = 1;
        const original = w.deps.executor;
        w.deps.executor = (u, b) => { const e = original(u, b); return { ...e, squareOffLimit: async (...args) => { if (failures-- > 0) { w.prices.set('A', 70); throw new Error('network'); } return e.squareOffLimit(...args); } }; };
        const res = await runLockProfits(w.deps);
        assert.deepStrictEqual(w.calls.map((c) => [c.broker, c.op, c.price]), [['kite', 'modify', 90], ['kite', 'place', 90]]);
        assert.ok(res.positions.every((p) => p.status === 'resting' && p.limitPrice === 90), JSON.stringify(res.positions));
        assert.ok(w.orders.every((o) => o.price === 90 && o.lockPrice === 90), JSON.stringify(w.orders));
    }

    // 5. A refused modify: cancel, then place the unrested quantity.
    {
        const w = world([row('S1', 'ant', 'A', 65)], [sell('1', 'ant', 'S1', 'A', 65, 110)], { A: 90 });
        w.refuseModify.add('1');
        const res = await runLockProfits(w.deps);
        assert.deepStrictEqual(w.calls.slice(0, 3).map((c) => c.op), ['modify', 'cancel', 'place']);
        assert.strictEqual(res.positions[0].status, 'resting');
    }

    // 6. The modify is refused because the sell already filled: nothing further is sold.
    {
        const w = world([row('S1', 'ant', 'A', 65)], [sell('1', 'ant', 'S1', 'A', 65, 110)], { A: 90 });
        w.refuseModify.add('1'); w.filledOnCancel.add('1');
        await runLockProfits(w.deps);
        assert.strictEqual(w.calls.filter((c) => c.op === 'place').length, 0, 'never sold twice');
    }

    // 7. Part of the position rests: that order is re-priced and only the rest is placed.
    {
        const w = world([row('S1', 'kite', 'A', 130)], [sell('1', 'kite', 'S1', 'A', 65, 110)], { A: 90 });
        const res = await runLockProfits(w.deps);
        assert.deepStrictEqual(w.calls.map((c) => [c.op, c.qty]), [['modify', 65], ['place', 65]]);
        assert.strictEqual(res.positions[0].restingQuantity, 130);
    }

    // 8. Covered owners only: strategies and the listed user are sold and their resting buys cancelled; another user is untouched.
    {
        const rows = [row('S1', 'kite', 'A', 65), row('me@x.com', 'kite', 'A', 65), row('other@x.com', 'kite', 'A', 65)];
        const buy = (id: string, userId: string) => ({ orderId: id, broker: 'kite', userId, tradingSymbol: 'A', quantity: 65, action: 'Buy' as const, exchange: 'NFO' as const, price: 50 });
        const w = world(rows, [buy('B1', 'S1'), buy('B2', 'me@x.com'), buy('B3', 'other@x.com'), sell('9', 'kite', 'other@x.com', 'A', 65, 130)], { A: 90 });
        const res = await runLockProfits(w.deps);
        assert.deepStrictEqual(res.positions.map((p) => p.user).sort(), ['S1', 'me@x.com']);
        assert.deepStrictEqual(res.cancelledBuys.map((b) => b.orderId).sort(), ['B1', 'B2']);
        assert.deepStrictEqual(w.userSells, [{ user: 'me@x.com', tsym: 'A', price: 90, qty: 65 }], 'the user without a resting sell goes through the user sell path');
        assert.ok(w.orders.some((o) => o.orderId === 'B3') && w.orders.find((o) => o.orderId === '9')!.price === 130);
    }

    // 9. The listed user's resting sell is re-priced and the user record told.
    {
        const w = world([row('me@x.com', 'kite', 'A', 65)], [sell('7', 'kite', 'me@x.com', 'A', 65, 120)], { A: 90 });
        await runLockProfits(w.deps);
        assert.deepStrictEqual(w.userReprices, ['7']);
        assert.strictEqual(w.userSells.length, 0);
    }

    // 9b. A user's position only partly resting: that sell is brought to the locked price and the whole open quantity goes through their sell
    // path (which cancels what rests first and keeps their product / GTT handling).
    {
        const part = world([row('me@x.com', 'kite', 'A', 130)], [sell('7', 'kite', 'me@x.com', 'A', 65, 80)], { A: 90 });
        await runLockProfits(part.deps);
        assert.deepStrictEqual(part.calls.map((c) => [c.op, c.price]), [['modify', 90]]);
        assert.deepStrictEqual(part.userSells.map((u) => [u.qty, u.price]), [[130, 90]]);
    }

    // 10. No live price: it waits and sells when the first tick arrives; with none at all it reports failed and sends nothing.
    {
        const late = world([row('S1', 'kite', 'A', 65)], [], { A: undefined });
        setTimeout(() => late.prices.set('A', 75), 50);
        const ok = await runLockProfits(late.deps);
        assert.deepStrictEqual(late.calls.map((c) => [c.op, c.price]), [['place', 75]]);
        assert.strictEqual(ok.positions[0].status, 'resting');
        const none = world([row('S1', 'kite', 'A', 65)], [sell('1', 'kite', 'S1', 'A', 65, 110)], { A: undefined });
        const res = await runLockProfits(none.deps);
        assert.strictEqual(none.calls.length, 0, 'the resting target stays as it was');
        assert.ok(/no live price/.test(res.positions[0].note ?? ''), res.positions[0].note);
        assert.notStrictEqual(res.positions[0].status, 'filled');
    }

    // 11. A repeat call never lowers a lock: the resting lock sell stays, and quantity bought since is sold at the same locked price.
    {
        const w = world([row('S1', 'kite', 'A', 65)], [], { A: 90 });
        await runLockProfits(w.deps);
        w.prices.set('A', 80);
        const again = await runLockProfits(w.deps);
        assert.deepStrictEqual(w.calls.map((c) => [c.op, c.price]), [['place', 90]]);
        assert.strictEqual(again.positions[0].limitPrice, 90);
        w.rows[0].quantity = 130;
        await runLockProfits(w.deps);
        assert.deepStrictEqual(w.calls.map((c) => [c.op, c.price, c.qty]), [['place', 90, 65], ['place', 90, 65]]);
        // The lock sell is gone (cancelled by hand): the next call locks at the price of that moment.
        w.orders.length = 0;
        await runLockProfits(w.deps);
        assert.deepStrictEqual(w.calls.slice(2).map((c) => [c.op, c.price, c.qty]), [['place', 80, 130]]);
    }

    // 11b. One retry and no more: a placement that keeps failing is sent twice, then reported.
    {
        const w = world([row('S1', 'kite', 'A', 65)], [], { A: 90 });
        let sent = 0;
        const original = w.deps.executor;
        w.deps.executor = (u, b) => ({ ...original(u, b), squareOffLimit: async () => { sent++; throw new Error('429 Too Many Requests'); } });
        const t0 = Date.now();
        const res = await runLockProfits(w.deps);
        assert.strictEqual(sent, 2, 'the first send and one retry');
        assert.ok(Date.now() - t0 < T.durationMs, 'it does not keep going until the time is up');
        assert.strictEqual(res.positions[0].status, 'failed');
        assert.ok(/429/.test(res.positions[0].note ?? ''), res.positions[0].note);
    }

    // 11c. A rate-limited modify is not followed by a cancel (more calls into the limit): it is retried once, and the sell stays as it was.
    {
        const w = world([row('S1', 'kite', 'A', 65)], [sell('1', 'kite', 'S1', 'A', 65, 110)], { A: 90 });
        let modifies = 0;
        const original = w.deps.executor;
        w.deps.executor = (u, b) => ({ ...original(u, b), modifyLimitSell: async () => { modifies++; throw new Error('Too many requests'); } });
        const res = await runLockProfits(w.deps);
        assert.strictEqual(modifies, 2);
        assert.strictEqual(w.calls.length, 0, 'no cancel, no placement');
        assert.strictEqual(res.positions[0].status, 'failed');
        assert.ok(/rate limit/i.test(res.positions[0].note ?? ''), res.positions[0].note);
    }

    // 11d. A refused modify whose cancel also fails: tried twice, then reported.
    {
        const w = world([row('S1', 'ant', 'A', 65)], [sell('1', 'ant', 'S1', 'A', 65, 110)], { A: 90 });
        w.refuseModify.add('1');
        let cancels = 0;
        const original = w.deps.executor;
        w.deps.executor = (u, b) => ({ ...original(u, b), cancelOrder: async () => { cancels++; throw new Error('cancel failed'); } });
        await runLockProfits(w.deps);
        assert.deepStrictEqual([w.calls.filter((c) => c.op === 'modify').length, cancels], [2, 2]);
    }

    // 12. One broker only, an unknown broker, an ANT bracket position.
    {
        const w = world([row('S1', 'kite', 'A', 65), row('S1', 'ant', 'B', 65, 100, { antOrderNo: 'BR1' })], [], { A: 90, B: 80 });
        const res = await runLockProfits(w.deps, 'ant');
        assert.deepStrictEqual(res.brokers, ['ant']);
        assert.strictEqual(res.positions.length, 1);
        assert.strictEqual(res.positions[0].status, 'failed');
        assert.ok(/bracket/.test(res.positions[0].note ?? ''));
        assert.strictEqual(w.calls.length, 0);
        await assert.rejects(runLockProfits(w.deps, 'nope'), /unsupported broker/);
    }

    // 13. The price book: the last price, rounded UP to the tick (never below what was seen); a stale one is not used.
    {
        const book = new PriceBook();
        const now = 1_000_000;
        book.record('ant', '1', 83.52, now);
        assert.strictEqual(book.sellPrice('1', now), 83.55);
        book.record('ant', '1', 82.0, now + 1_000);
        assert.strictEqual(book.sellPrice('1', now + 2_000), 82);
        assert.strictEqual(book.sellPrice('1', now + 40_000), undefined, 'older than 30 s: no price');
        assert.strictEqual(book.sellPrice('2', now), undefined);
        book.record('breeze', '3', 50, now);
        assert.strictEqual(book.sellPrice('3', now), undefined, 'only the ANT feed prices (books hold ANT tokens)');
    }

    // 14. Every open position's contract is subscribed on the ANT feed once, and let go when no position holds it.
    {
        const sent: string[] = [];
        const link = { subscribe: (owner: string, cmd: any) => sent.push(`${owner}:${cmd.cmd}:${cmd.token}:${cmd.source}:${cmd.exchange}`) };
        const resolve = (t: Trade) => ({ token: `ANT-${t.tsym}`, exchange: 'NFO' as const });
        syncPositionSubscriptions([row('S1', 'breeze', 'A', 65), row('S2', 'kite', 'A', 65), row('S1', 'kite', 'B', 0)], resolve, link);
        assert.deepStrictEqual(sent, ['positions:subscribe:ANT-A:ant:NFO']);
        syncPositionSubscriptions([row('S1', 'breeze', 'A', 65)], resolve, link);
        assert.strictEqual(sent.length, 1);
        syncPositionSubscriptions([], resolve, link);
        assert.deepStrictEqual(sent.slice(1), ['positions:unsubscribe:ANT-A:ant:NFO']);
    }

    // 15. The contract of a row: its own token when that token is this contract at ANT (every book holds ANT tokens), else found by symbol.
    {
        const master = {
            findByToken: (tk: string) => (tk === '47892' ? { strike: 25900, optionType: 'PE' } : tk === '9' ? { strike: 26000, optionType: 'CE' } : undefined),
            findByAnyBrokerTradingSymbol: () => ({ token: 'BYNAME' }),
        };
        assert.strictEqual(antContractOf({ tsym: 'NIFTY26D0125900PE', token: '47892' }, master)!.token, '47892');
        assert.strictEqual(antContractOf({ tsym: 'NIFTY01DEC26P25900', token: '47892' }, master)!.token, '47892');
        assert.strictEqual(antContractOf({ tsym: 'NIFTY01DEC2625900PE', token: '9' }, master)!.token, 'BYNAME', 'the token names another contract');
        assert.strictEqual(antContractOf({ tsym: 'NIFTY01DEC2625900PE', token: 'broker-own' }, master)!.token, 'BYNAME');
    }

    await sleep(10);
    console.log('ALL TESTS PASSED');
    process.exit(0);
}
main().catch((e) => { console.error('FAILED', e); process.exit(1); });
