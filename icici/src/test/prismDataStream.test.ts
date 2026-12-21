/**
 * CaptureFeed + PrismDataStream over a fake capture socket: the stream subscribes the always-on instruments and the future, replays its
 * option/depth requests after a reconnect, passes one tick per update (no tf+df duplicates), ignores contracts nobody asked for and a
 * token of another exchange, waits for a login before retrying a failed connect, then connects on its own, and alerts when NIFTY is silent in market hours.
 * Run: npx tsc, then TICK_SOCKET=/tmp/prism-ds-test.sock node ./dist/test/prismDataStream.test.js
 */
import net from 'net';
import fs from 'fs';
import path from 'path';
import { isLoggedInToday, markLoggedIn } from '../util/loginState';
import PrismDataStream from '../processes/data/PrismDataStream';

const PATH = '/tmp/prism-ds-test.sock';
process.env.TICK_SOCKET = PATH;
process.env.LOGIN_STATE_DIR = fs.mkdtempSync(path.join(require('os').tmpdir(), 'login-state-'));
function assert(c: boolean, m: string) { console.log(`  ${c ? 'PASS' : 'FAIL'}: ${m}`); if (!c) process.exitCode = 1; }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
    try { fs.unlinkSync(PATH); } catch (e) { /* none */ }
    const ticks: any[] = [];
    const stream = PrismDataStream.getInstance((t) => ticks.push(t));
    (stream as any).reconnectDelayMs = 20;
    (stream as any).loginWaitMs = 20;
    let rejected = false;
    await stream.connectWithRetry().catch(() => { rejected = true; });
    assert(rejected, 'capture down: the first attempt fails and is reported');

    const received: any[] = [];
    let client: net.Socket | null = null;
    const server = net.createServer((c) => {
        client = c;
        let buf = '';
        c.on('data', (d) => { buf += d; const l = buf.split('\n'); buf = l.pop()!; for (const x of l) if (x) received.push(JSON.parse(x)); });
        c.on('error', () => undefined);
    });
    await new Promise<void>((r) => server.listen(PATH, r));
    await sleep(300);
    assert(!(stream as any).connected, 'nothing logged in today: no connect is attempted, even though the capture is up');
    markLoggedIn('kite');
    await sleep(300);
    assert((stream as any).connected, 'once a broker is logged in the feed connects on its own, no reconnect command');
    assert(isLoggedInToday('prism'), 'a connect that worked marks the capture logged in for today');
    await sleep(100);
    assert(received.some((m) => m.cmd === 'subscribe' && m.exchange === 'NSE' && m.token === '26000'), 'NIFTY index subscribed');
    assert(received.some((m) => m.cmd === 'subscribe' && m.exchange === 'BSE' && m.token === '1'), 'SENSEX index subscribed');

    await stream.subscribeOption('45407', 'NFO');
    await stream.subscribeOptionDepth('45407', 'NFO');
    await sleep(50);
    assert(received.some((m) => m.cmd === 'subscribe' && m.token === '45407') && received.some((m) => m.cmd === 'subscribeDepth' && m.token === '45407'), 'option and depth requests are sent');

    const send = (o: any) => client!.write(JSON.stringify(o) + '\n');
    send({ t: 'tf', e: 'NFO', tk: '45407', lp: '100.5', ft: '1' });
    send({ t: 'df', e: 'NFO', tk: '45407', lp: '100.5', ft: '1', tbq: '10', tsq: '20' });
    send({ t: 'tf', e: 'NFO', tk: '99999', lp: '5' }); // nobody asked
    send({ t: 'tf', e: 'NSE', tk: '45407', lp: '7' }); // same number, other exchange
    send({ t: 'tf', e: 'NSE', tk: '26000', lp: '25000', ft: '1' });
    await sleep(100);
    const opts = ticks.filter((t) => t.type === 'option');
    assert(opts.length === 2, `touchline and depth updates of an asked contract both arrive once each (${opts.length})`);
    assert(ticks.some((t) => t.type === 'nifty'), 'NIFTY tick passed');
    assert(!ticks.some((t) => t.quote?.token === '99999'), 'a contract nobody asked for is dropped');

    // reconnect: requests are replayed
    received.length = 0;
    client!.destroy();
    await sleep(300);
    assert(received.some((m) => m.cmd === 'subscribe' && m.token === '45407') && received.some((m) => m.cmd === 'subscribeDepth' && m.token === '45407'), 'requests replayed after a reconnect');

    // silence alert (11:00 IST on a weekday, last NIFTY tick long ago)
    const lines: string[] = [];
    const Log = require('../util/Log').default;
    const orig = Log.log; Log.log = (...a: any[]) => { lines.push(a.join(' ')); };
    const noon = new Date(); noon.setHours(11, 0, 0, 0); while (noon.getDay() === 0 || noon.getDay() === 6) noon.setDate(noon.getDate() + 1);
    (stream as any).startedAt = noon.getTime() - 3600_000; (stream as any).lastNiftyTickAt = noon.getTime() - 60_000;
    stream.checkNiftySilence(noon.getTime());
    stream.checkNiftySilence(noon.getTime() + 20_000); // inside the 60 s repeat gap
    const alerts = lines.filter((l) => l.includes('ALERT: no NIFTY tick')).length;
    const after = new Date(noon); after.setHours(15, 40, 0, 0);
    stream.checkNiftySilence(after.getTime());
    Log.log = orig;
    assert(alerts === 1 && lines.filter((l) => l.includes('ALERT: no NIFTY tick')).length === 1, 'one alert per minute, none after 15:30');

    stream.disconnect();
    server.close();
    try { fs.unlinkSync(PATH); } catch (e) { /* gone */ }
}
main().then(() => process.exit(process.exitCode ?? 0));
