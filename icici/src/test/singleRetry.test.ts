/**
 * One retry only for the broker reads around an order (user's rule 2026-11-30: repeated retries draw 429s): the never-short guard's position
 * re-read, and ANT's order status.
 * Run: npx tsc, then: node ./dist/test/singleRetry.test.js
 */
import assert from 'assert';
import { neverShortSellable } from '../processes/order/BrokerExecutor';
import ANT from '../ant/ANT';

async function main() {
    // 1. A position that has not caught up with the buy is read once more, then the guard decides.
    {
        let reads = 0;
        const quantity = await neverShortSellable({ label: 'T', quantity: 195, restingSellQuantity: 0, recheckIfFlat: true, livePosition: async () => { reads++; return 65; } });
        assert.strictEqual(reads, 2, 'the read and one re-read');
        assert.strictEqual(quantity, 65);
    }
    // 2. The re-read finds it: the whole quantity.
    {
        let reads = 0;
        const quantity = await neverShortSellable({ label: 'T', quantity: 195, restingSellQuantity: 0, recheckIfFlat: true, livePosition: async () => (++reads === 1 ? 0 : 195) });
        assert.deepStrictEqual([reads, quantity], [2, 195]);
    }
    // 3. Without recheckIfFlat (a stop or EOD exit) there is no re-read.
    {
        let reads = 0;
        await neverShortSellable({ label: 'T', quantity: 195, restingSellQuantity: 0, livePosition: async () => { reads++; return 65; } });
        assert.strictEqual(reads, 1);
    }
    // 4. ANT order status: a transient error (a 429 too) is retried once, then thrown.
    {
        let calls = 0;
        const limited = Object.assign(new Error('429 Too Many Requests'), { response: { status: 429 } });
        const fake = { orderHistoryHeaders: () => ({}), postOrderHistory: async () => { calls++; throw limited; } };
        await assert.rejects(ANT.prototype.getOrderStatus.call(fake as any, 'O1'), /429/);
        assert.strictEqual(calls, 2, 'the call and one retry');
        calls = 0;
        const once = { orderHistoryHeaders: () => ({}), postOrderHistory: async () => { if (++calls === 1) throw limited; return [{ orderStatus: 'COMPLETE', filledQuantity: 65 }]; } };
        assert.strictEqual((await ANT.prototype.getOrderStatus.call(once as any, 'O1')).status, 'COMPLETE');
        assert.strictEqual(calls, 2);
    }
    console.log('ALL TESTS PASSED');
    process.exit(0);
}
main().catch((e) => { console.error('FAILED', e.message); process.exit(1); });
