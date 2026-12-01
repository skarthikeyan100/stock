/**
 * A pending Breeze order for which the broker keeps returning no record is reported (src/processes/order/breezePendingLimitOrders.ts).
 * Run: node ./dist/test/breezeNoRecordAlert.test.js
 */
import Log from '../util/Log';
import { noteBreezeRecord, NO_RECORD_POLLS } from '../processes/order/breezePendingLimitOrders';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}
const alerts: string[] = [];
(Log as any).log = (m: unknown) => { if (String(m).includes('ALERT')) alerts.push(String(m)); };
const order = { orderId: 'B1', userId: 'U', tradingSymbol: 'NIFTY26000CE', action: 'Sell' };

for (let i = 1; i < NO_RECORD_POLLS; i++) noteBreezeRecord(order, undefined, 1000 * i);
assert(alerts.length === 0, 'a short gap is not reported');
noteBreezeRecord(order, undefined, 1_000_000);
assert(alerts.length === 1 && alerts[0].includes('B1'), 'a lasting one is reported');
noteBreezeRecord(order, undefined, 1_001_000);
assert(alerts.length === 1, 'not on every poll');
noteBreezeRecord(order, undefined, 1_000_000 + 11 * 60_000);
assert(alerts.length === 2, 'again after 10 minutes');
noteBreezeRecord(order, { status: 'Ordered' }, 3_000_000);
for (let i = 1; i < NO_RECORD_POLLS; i++) noteBreezeRecord(order, undefined, 4_000_000);
assert(alerts.length === 2, 'a record in between starts the count again');
console.log(process.exitCode === 1 ? 'SOME TESTS FAILED' : 'ALL TESTS PASSED');
process.exit(process.exitCode ?? 0);
