/**
 * The data process asks the Prism capture to record what icici subscribes: requests only, its ticks are thrown away.
 * Run: node ./dist/test/prismSubscribe.test.js
 */
import net from 'net';
import fs from 'fs';
import { PrismSubscribe } from '../processes/data/PrismSubscribe';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (cond()) return true; await sleep(10); }
    return cond();
}

const PATH = `/tmp/prismSubscribe-test-${process.pid}.sock`;

// A stand-in for the capture's tick socket.
function capture() {
    const got: string[] = [];
    const clients: net.Socket[] = [];
    const server = net.createServer((socket) => {
        clients.push(socket);
        socket.setEncoding('utf8');
        let pending = '';
        socket.on('data', (chunk: string) => {
            const lines = (pending + chunk).split('\n');
            pending = lines.pop()!;
            got.push(...lines);
        });
        socket.on('error', () => undefined);
    });
    server.listen(PATH);
    const stop = () => new Promise<void>((resolve) => {
        clients.forEach((c) => c.destroy());
        server.close(() => resolve());
    });
    return { got, clients, stop };
}

const line = (exchange: string, token: string) => JSON.stringify({ cmd: 'subscribe', exchange, token });

async function main() {
    if (fs.existsSync(PATH)) fs.unlinkSync(PATH);
    const prism = new PrismSubscribe(PATH, 50);

    // No capture yet.
    prism.start();
    prism.subscribe('111');
    prism.subscribe('222', 'BFO');
    await sleep(150);
    assert(true, 'a missing socket throws nothing');

    let server = capture();
    assert(await until(() => server.got.length === 2), 'requests made before the capture was up are sent on connect');
    assert(server.got.join() === [line('NFO', '111'), line('BFO', '222')].join(), 'as subscribe lines, NFO by default');

    prism.subscribe('333', 'NFO');
    prism.subscribe('111', 'NFO');
    assert(await until(() => server.got.length === 4), 'a later request is sent at once, a repeated one again (the capture answers with a price)');
    await sleep(100);
    assert(server.got.length === 4, 'and nothing else is sent');

    // Ticks are read and thrown away: the capture's backlog drains.
    const tick = JSON.stringify({ t: 'tf', e: 'NFO', tk: '111', lp: '1.00', pad: 'x'.repeat(1000) }) + '\n';
    for (let i = 0; i < 5000; i++) server.clients[0].write(tick);
    assert(await until(() => server.clients[0].writableLength === 0), 'a flood of ticks is drained');

    // The capture restarts and has forgotten everything.
    await server.stop();
    server = capture();
    assert(await until(() => server.got.length === 3), 'every remembered contract is sent again after a reconnect');
    assert(server.got.join() === [line('NFO', '111'), line('BFO', '222'), line('NFO', '333')].join(), 'each once');

    prism.stop();
    await server.stop();
    await sleep(150);
    assert(server.clients.length === 1, 'stop() does not reconnect');
}

// A failed step can leave the test server open: exit rather than hang.
main().catch((e) => { console.log('FAIL:', e); process.exitCode = 1; }).finally(() => process.exit());
