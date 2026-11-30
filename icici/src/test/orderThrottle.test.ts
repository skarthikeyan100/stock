/**
 * Order write pacing: the chunk throttle is per broker, and the urgent lane (lock profits) sends a broker's writes concurrently up to its
 * per-second limit, retrying a 429, without waiting behind the normal 1 s queue.
 * Run: npx tsc, then: node ./dist/test/orderThrottle.test.js
 */
import assert from 'assert';
import { runOrderWrite, runUrgentOrderWrites, setOrderQueueTimingsForTest, URGENT_WRITES_PER_SECOND } from '../util/brokerOrderQueue';
import { throttleOrderPlacement } from '../processes/order/chunkedOrder';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const took = async (fn: () => Promise<unknown>) => { const t0 = Date.now(); await fn(); return Date.now() - t0; };

async function main() {
    // 1. The chunk throttle is one line per broker, not one for all.
    {
        await throttleOrderPlacement('kite');
        const other = await took(() => throttleOrderPlacement('breeze'));
        assert.ok(other < 100, `breeze waited behind kite: ${other} ms`);
        const same = await took(() => throttleOrderPlacement('kite'));
        assert.ok(same >= 800, `a second kite order is still spaced: ${same} ms`);
    }

    // 2. Urgent writes skip the 1 s gap and run concurrently.
    {
        setOrderQueueTimingsForTest({ gapMs: 1000 });
        const starts: number[] = [];
        const t0 = Date.now();
        await runUrgentOrderWrites(() => Promise.all([1, 2, 3, 4, 5].map((i) => runOrderWrite('kite', `u${i}`, async () => { starts.push(Date.now() - t0); await sleep(150); }))));
        assert.ok(Math.max(...starts) < 100, `all five started at once: ${starts.join(',')}`);
        assert.ok(Date.now() - t0 < 600, 'concurrent, not one after another');
    }

    // 3. The per-second limit holds per broker: the write above the limit starts in the next second; another broker is unaffected.
    {
        setOrderQueueTimingsForTest();
        const limit = URGENT_WRITES_PER_SECOND.ant;
        const t0 = Date.now();
        const ant: number[] = [], prism: number[] = [];
        await runUrgentOrderWrites(() => Promise.all([
            ...Array.from({ length: limit + 1 }, (_, i) => runOrderWrite('ant', `a${i}`, async () => { ant.push(Date.now() - t0); })),
            runOrderWrite('prism', 'p', async () => { prism.push(Date.now() - t0); }),
        ]));
        assert.strictEqual(ant.filter((t) => t < 500).length, limit, `first second holds ${limit}: ${ant.join(',')}`);
        assert.ok(Math.max(...ant) >= 950, `the extra one waited for the window: ${ant.join(',')}`);
        assert.ok(prism[0] < 100, 'prism did not wait for ant');
    }

    // 4. A 429 is retried after a second; another error is not retried.
    {
        setOrderQueueTimingsForTest();
        let calls = 0;
        const t0 = Date.now();
        const res = await runUrgentOrderWrites(() => runOrderWrite('breeze', 'r', async () => { if (++calls === 1) throw new Error('429 Too Many Requests'); return 'ok'; }));
        assert.strictEqual(res, 'ok');
        assert.strictEqual(calls, 2);
        assert.ok(Date.now() - t0 >= 950, 'waited before the retry');
        let others = 0;
        await assert.rejects(runUrgentOrderWrites(() => runOrderWrite('breeze', 'x', async () => { others++; throw new Error('margin'); })), /margin/);
        assert.strictEqual(others, 1);
    }

    // 5. A hung normal write does not hold up an urgent one; the urgent context ends with its call.
    {
        setOrderQueueTimingsForTest({ gapMs: 50, maxSlotHoldMs: 5000 });
        const slow = runOrderWrite('kite', 'slow', async () => { await sleep(400); });
        const urgent = await took(() => runUrgentOrderWrites(() => runOrderWrite('kite', 'now', async () => {})));
        assert.ok(urgent < 100, `urgent waited behind the normal line: ${urgent} ms`);
        const normal = await took(() => runOrderWrite('kite', 'after', async () => {}));
        assert.ok(normal >= 250, `a normal write still queues: ${normal} ms`);
        await slow;
    }

    setOrderQueueTimingsForTest();
    console.log('ALL TESTS PASSED');
    process.exit(0);
}
main().catch((e) => { console.error('FAILED', e); process.exit(1); });
