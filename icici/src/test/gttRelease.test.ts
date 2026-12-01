/**
 * The GTTs of one Kite position (src/processes/order/gttRelease.ts): one per freeze-sized part, all or nothing on placement, and together never
 * above what is held. Mocks only. Run: node ./dist/test/gttRelease.test.js
 */
import Kite from '../kite/Kite';
import { Trade } from '../model/model';
import { placeSplitGtts, uncoveredByGtts, modifyPositionGtts, addGttIds, handoverLevels } from '../processes/order/gttRelease';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}
async function failureOf(p: Promise<unknown>): Promise<any> { try { await p; return undefined; } catch (e) { return e; } }

const tsym = 'NIFTY26DEC26000CE';
const split = { tsym, exchange: 'NFO' as const, quantity: 3575, entry: 100, targetPoints: 10, stopPoints: 20, last: 100 };

async function main() {
    const kite: any = Kite.getInstance();
    const book = new Map<number, any>();
    const deleted: number[] = [];
    let next = 1, failAt = 0;
    kite.placeTargetStopLossGTT = async (_t: string, _e: string, quantity: number) => {
        if (next === failAt) throw new Error('GTT refused');
        const id = next++;
        book.set(id, { id, status: 'active', orders: [{ quantity }] });
        return id;
    };
    kite.deleteGTT = async (id: number) => { deleted.push(id); book.delete(id); };
    kite.modifyTargetStopLossGTT = async (id: number, _t: string, _e: string, quantity: number) => { book.get(id).orders[0].quantity = quantity; };
    kite.getGTTs = async () => Array.from(book.values());
    const qty = () => Array.from(book.values()).map((g) => g.orders[0].quantity);

    const ids = await placeSplitGtts(split);
    assert(ids.length === 3 && qty().join(',') === '1755,1755,65', `3575 is placed as one GTT per freeze part (got ${qty().join(',')})`);

    book.clear(); next = 1; failAt = 3;
    const err = await failureOf(placeSplitGtts(split));
    assert(!!err && deleted.join(',') === '1,2' && book.size === 0, 'a refused part removes the parts already placed');

    book.clear(); next = 1; failAt = 3;
    const keep = kite.deleteGTT;
    kite.deleteGTT = async (id: number) => { if (id === 2) throw new Error('timeout'); await keep(id); };
    const stuck = await failureOf(placeSplitGtts(split));
    assert(stuck?.liveGttIds?.join(',') === '2', 'a part that could not be deleted is returned on the error');
    kite.deleteGTT = keep;

    book.clear(); next = 1; failAt = 0; deleted.length = 0;
    const row = Object.assign(new Trade(), { user: 'U', tsym, token: '1', broker: 'kite', price: 100, quantity: 130 });
    addGttIds(row, await placeSplitGtts({ ...split, quantity: 65 }));
    assert((await uncoveredByGtts(row)) === 65, 'a later lot has no GTT yet');
    addGttIds(row, await placeSplitGtts({ ...split, quantity: 65 }));
    assert((await uncoveredByGtts(row)) === 0, 'covered once it has its own');
    row.quantity = 65; // half sold
    await modifyPositionGtts('U', row, 110, 80);
    assert(qty().reduce((s, q) => s + q, 0) <= 65 && book.size === 1 && deleted.length === 1, `the GTTs never add up to more than is held (got ${qty().join(',')})`);

    const levels = handoverLevels({ price: 100, lastTradePrice: 100 }, [{ condition: { trigger_values: [80, 115] } }, { condition: { trigger_values: [90, 110] } }]);
    assert(levels.stop === 90 && levels.target === 110, 'the in-app monitor takes the tightest stop and the nearest target');

    console.log(process.exitCode === 1 ? 'SOME TESTS FAILED' : 'ALL TESTS PASSED');
    process.exit(process.exitCode ?? 0);
}
main();
