/**
 * /strategyPnl values open positions with the trading process's marks (last tick first, markPrice.ts): no ANT call of its own.
 * Run: npx tsc, then: node ./dist/test/strategyPnlMarks.test.js
 */
import assert from 'assert';
import express from 'express';
import http from 'http';
import ANT from '../ant/ANT';
import OrderClient from '../processes/strategies/OrderClient';
import tradingRoutes from '../routes/trading';

const get = (port: number, url: string) => new Promise<any>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve(JSON.parse(b))); }).on('error', reject);
});

(async () => {
    const trade = (token: string, o: any = {}) => ({ user: 'S1', strategy: 'S1', broker: 'kite', tsym: `NIFTY${token}CE`, token, price: 100, quantity: 10, lastTradePrice: 105, realizedPnL: 0, ...o });
    const client = OrderClient.getInstance() as any;
    client.stats = async () => ({ trades: [trade('1'), trade('2'), trade('3', { broker: 'paper' })], closedTrades: [] });
    const asked: any[][] = [];
    let fail = false;
    client.markPrices = async (rows: any[]) => {
        asked.push(rows);
        if (fail) throw new Error('order process not reachable');
        return rows.map((r) => (r.token === '1' ? { price: 120, live: true } : { price: 90, live: false }));
    };
    let antCalls = 0;
    (ANT.getInstance() as any).getLiveQuote = async () => { antCalls++; return { ltp: 999, bid: 0, ask: 0 }; };

    const app = express();
    app.use(tradingRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = (server.address() as any).port;

    const detail = await get(port, '/strategyPnl?detail=1');
    assert.deepStrictEqual(detail.map((r: any) => [r.tsym, r.ltp, r.liveQuote, r.unrealized]), [['NIFTY1CE', 120, true, 200], ['NIFTY2CE', 90, false, -100]]);
    assert.deepStrictEqual(asked[0].map((r) => r.token), ['1', '2'], 'one request for the real open rows only');
    const grouped = await get(port, '/strategyPnl');
    assert.deepStrictEqual(grouped, [{ strategy: 'S1', realized: 0, unrealized: 100, open: 2, closed: 0 }]);

    // Marks unavailable: the stored last price, not an error.
    fail = true;
    const stored = await get(port, '/strategyPnl?detail=1');
    assert.deepStrictEqual(stored.map((r: any) => [r.ltp, r.liveQuote, r.unrealized]), [[105, false, 50], [105, false, 50]]);
    assert.strictEqual(antCalls, 0, 'the route makes no ANT call');
    server.close();
    console.log('ALL TESTS PASSED');
    process.exit(0);
})().catch((e) => { console.error('FAILED', e.message); process.exit(1); });
