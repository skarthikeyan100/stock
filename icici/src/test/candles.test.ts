/**
 * Candles against a stub candle service on localhost: grouping on the 09:15 grid, gaps, the forming candle, waiting and bad replies.
 * Run: npx tsc, then: node ./dist/test/candles.test.js
 */
import * as http from 'http';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

let reply: any = [];
let status = 200;
let reads = 0;
const server = http.createServer((_req, res) => { reads++; res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply)); });

server.listen(0, async () => {
    process.env.CANDLE_API_URL = `http://localhost:${(server.address() as any).port}`;
    const { default: Candles, sessionOpenOf } = require('../strategy/Candles');
    const candles = new Candles();
    const open = sessionOpenOf(Date.UTC(2026, 0, 5, 6) / 1000); // a past day, so nothing is "still forming" by the clock
    const bar = (i: number) => ({ time: open + i * 60, open: 100 + i, high: 110 + i, low: 90 + i, close: 105 + i });
    try {
        console.log('grouping');
        reply = [0, 1, 2, 3, 4, 5, 6, 8, 9].map(bar);
        let out = await candles.getCandles('NIFTY', 5, 10);
        assert(out.length === 2 && out[0].start === open && out[0].open === 100 && out[0].high === 114 && out[0].low === 90 && out[0].close === 109, 'first 5-minute candle');
        assert(out[0].complete === true && out[1].complete === false, 'a missing minute marks the candle incomplete');
        assert((await candles.getCandles('NIFTY', 5, 1))[0].start === open + 300, 'count keeps the last candles');

        console.log('waiting for the closed candle');
        reply = [0, 1, 2, 3].map(bar);
        reads = 0;
        setTimeout(() => { reply = [0, 1, 2, 3, 4].map(bar); }, 600);
        out = await candles.getClosedCandles('NIFTY', 5, open, 3000);
        assert(out.length === 1 && out[0].complete && reads >= 2, `re-read until complete (${reads} reads)`);

        console.log('empty and bad replies');
        reply = [];
        assert((await candles.getCandles('NIFTY', 5, 2)).length === 0, 'no candles today: empty');
        const throws = (p: Promise<unknown>) => p.then(() => false, () => true);
        reply = [{ ...bar(0), close: null }];
        assert(await throws(candles.getCandles('NIFTY', 5, 2)), 'a non-numeric value throws');
        status = 500;
        assert(await throws(candles.getClosedCandles('NIFTY', 5, open, 600)), 'a failing service throws after the wait');
    } catch (e) {
        console.log('  FAIL: threw', e);
        process.exitCode = 1;
    } finally {
        server.close();
        process.exit(process.exitCode ?? 0);
    }
});
