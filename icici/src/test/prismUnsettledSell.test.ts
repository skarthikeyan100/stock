/**
 * A Prism exit sell that did not end (the fill wait ran out and the cancel failed) stays on the pending list, so the next square-off cancels it
 * before selling and the poller books its fill. Mocks only. Run: node ./dist/test/prismUnsettledSell.test.js
 */
import Prism from '../prism';
import { sellContract } from '../processes/order/prismExecutor';
import { findPendingOrdersForSymbol } from '../processes/order/pendingPrismLimitOrders';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

async function main() {
    const prism: any = Prism.getInstance();
    const tsym = 'NIFTY29DEC26C26000';
    let orders = 0;
    let cancelWorks = false;
    prism.getToken = async () => 'tok';
    prism.placeLimitSellBare = async () => ({ orderId: `P${++orders}` });
    prism.getOrderStatus = async () => ({ status: cancelWorks ? 'CANCELED' : 'OPEN', filledQuantity: 0 });
    prism.cancelOrder = async () => { if (!cancelWorks) throw new Error('cancel refused'); };
    prism.getPositions = async () => [{ tsym, netqty: '65' }];

    let error: any;
    try { await sellContract('U', tsym, 65, 100); } catch (e) { error = e; }
    const pending = findPendingOrdersForSymbol('U', tsym);
    assert(!!error?.orderMayBeLive, `the failure says the order may be live (${error?.message})`);
    assert(pending.length === 1 && pending[0].orderId === 'P1' && pending[0].action === 'Sell' && pending[0].quantity === 65, 'the unsettled sell is on the pending list');

    cancelWorks = true;
    try { await sellContract('U2', tsym, 65, 100); } catch (e) { error = e; }
    assert(findPendingOrdersForSymbol('U2', tsym).length === 0, 'a sell that ended cancelled is not put on the list');

    console.log(process.exitCode === 1 ? 'SOME TESTS FAILED' : 'ALL TESTS PASSED');
    process.exit(process.exitCode ?? 0);
}
main();
