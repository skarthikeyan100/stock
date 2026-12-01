/**
 * attachProtection keeps the target / stop on the Buy document, so a restart restores the in-app watch; cancelProtection removes them again, so a
 * restart cannot re-arm an exit that was cancelled (src/processes/order/attachProtection.ts).
 * Run: npx tsc, then node ./dist/test/exitLevelsPersist.test.js
 */
import { installFakeDb } from './fakeDb';
import { Trade } from '../model/model';
import bookkeeping from '../processes/order/bookkeeping';
import { attachProtection, cancelProtection } from '../processes/order/attachProtection';

let failed = 0;
const assert = (c: boolean, m: string) => { console.log(`  ${c ? 'PASS' : 'FAIL'}: ${m}`); if (!c) { failed++; process.exitCode = 1; } };
const settle = () => new Promise((r) => setTimeout(r, 50));

async function main() {
    const db = installFakeDb();
    const tsym = 'NIFTY01DEC26C25900';
    const row = Object.assign(new Trade(), { action: 'Buy', user: 'Recommendation-1', tsym, token: '999', broker: 'ant', price: 100, quantity: 65, entryTime: new Date() });
    await db.collection('Trade').insertOne({ ...row });
    bookkeeping.trades.push(row);
    const doc = async () => (await db.collection('Trade').findOne({ tsym, user: 'Recommendation-1', action: 'Buy' })) as any;

    const res = await attachProtection('Recommendation-1', 'ant', tsym, 120, 90);
    await settle();
    assert(res.mode === 'exitMonitor', 'ant is watched in-app');
    assert((await doc()).targetPrice === 120 && (await doc()).stopLossPrice === 90, 'the levels are stored on the Buy document');

    await cancelProtection('Recommendation-1', 'ant', tsym);
    assert((await doc()).targetPrice === undefined && (await doc()).stopLossPrice === undefined, 'cancel removes the stored levels');
    assert(row.targetPrice === undefined && row.stopLossPrice === undefined, 'cancel removes the levels from the open row');

    console.log(failed ? `\n${failed} FAILED` : '\nALL TESTS PASSED');
    process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
