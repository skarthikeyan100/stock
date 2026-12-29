/**
 * CandleService (data process): minutes built from ticks, the saved file across a restart, and strategy/Candles reading it over HTTP.
 * Run: npx tsc, then: node ./dist/test/candleService.test.js
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CandleService } from '../processes/data/CandleService';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'candles-'));
    const open = Date.UTC(2026, 0, 5, 3, 45) / 1000; // Mon 2026-01-05 09:15 IST
    let now = open;
    const clock = () => now;
    const service = new CandleService(dir, clock);
    const tick = (seconds: number, ltp: number, type = 'nifty', s: CandleService = service) => {
        now = open + seconds;
        s.onTick({ type, quote: { ltp, ltt: String(open + seconds) } });
    };

    console.log('minutes from ticks');
    tick(-30, 99);            // pre-open
    tick(1, 100);
    tick(20, 108);
    tick(40, 95);
    tick(59, 103);
    assert(service.get('NIFTY').length === 0, 'the forming minute is not served');
    tick(61, 104);
    const first = service.get('NIFTY')[0];
    assert(service.get('NIFTY').length === 1 && first.time === open && first.open === 100 && first.high === 108 && first.low === 95 && first.close === 103, 'first minute O/H/L/C, pre-open tick ignored');
    tick(30, 500);
    assert(service.get('NIFTY')[0].high === 108, 'a late tick of a finished minute is ignored');
    service.onTick({ type: 'option', quote: { ltp: 1, ltt: open + 70 } });
    service.onTick({ type: 'nifty', quote: { ltp: 1, ltt: open - 86400 } });
    tick(70, 80000, 'sensex');
    now = open + 123;
    service.flushDue();
    assert(service.get('NIFTY').length === 2 && service.get('NIFTY')[1].close === 104, 'a minute with no later tick is flushed');
    assert(service.get('SENSEX').length === 1 && service.get('SENSEX')[0].open === 80000, 'SENSEX kept apart');

    console.log('restart');
    fs.appendFileSync(path.join(dir, '2026-01-05.jsonl'), '{"index":"NIF');
    const again = new CandleService(dir, clock);
    assert(again.get('NIFTY').length === 2 && again.get('SENSEX').length === 1, 'saved minutes are reloaded, a cut row is skipped');
    tick(125, 110, 'nifty', again);
    tick(185, 111, 'nifty', again);
    assert(new CandleService(dir, clock).get('NIFTY').length === 3, 'a candle saved after a cut row is read back');

    console.log('served to strategy/Candles');
    const server = again.start(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const port = (server.address() as any).port;
    process.env.CANDLE_API_URL = `http://localhost:${port}`;
    const { default: Candles } = require('../strategy/Candles');
    for (const s of [240, 300]) tick(s, 112, 'nifty', again);
    const out = await new Candles().getCandles('NIFTY', 5, 10);
    assert(out.length === 1 && out[0].start === open && out[0].open === 100 && out[0].high === 112 && out[0].close === 112 && out[0].complete, 'a complete 5-minute candle');

    console.log('busy port');
    const second = new CandleService(dir, clock);
    const busy = second.start(port);
    await new Promise<void>((resolve) => busy.once('error', () => resolve()));
    assert(true, 'no crash when the port is taken');
    second.stop();

    now += 86400;
    assert(again.get('NIFTY').length === 0, "yesterday's candles are not served the next day");
    again.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(process.exitCode ?? 0);
})().catch((e) => {
    console.log('  FAIL:', e);
    process.exit(1);
});
