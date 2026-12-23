/**
 * The backtest broker rests a limit (grid) buy as live does: filled at its limit by a later tick, cancelled after BUY_FILL_WAIT or on request.
 * Run: npx tsc, then: node ./dist/test/backtestRestingBuy.test.js
 */
import { StrategyBroker } from '../tools/backtest/mockBroker';
import { BUY_FILL_WAIT, HEDGE_BUY_FILL_WAIT } from '../util/fillWait';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

async function main() {
    BUY_FILL_WAIT.ms = 1000;
    const dir = new Map([['25000_CE', { tsym: 'X', token: 'OPT_25000_CE', exchange: 'NFO', strike: 25000, optionType: 'CE' }]]) as any;
    const b = new StrategyBroker(dir, [], 100000, 'U');
    b.latestPrice.set('25000_CE', 120);
    b.currentTime = 1;
    const fills: number[] = [];
    b.onFill = (t) => { fills.push(Number(t.price)); };
    const buy = () => b.buyContractBare('U', 'X', 'OPT_25000_CE', 65, 'NFO', 120, undefined, { limitPrice: 110 });

    let filled: any;
    const first = buy().then((t) => { filled = t; });
    await new Promise((r) => setImmediate(r));
    assert(!filled && fills.length === 0, 'a limit below the market rests');
    b.latestPrice.set('25000_CE', 115);
    assert(!b.fillRestingBuys('OPT_25000_CE', 115), 'a tick above the limit does not fill it');
    b.latestPrice.set('25000_CE', 108);
    assert(b.fillRestingBuys('OPT_25000_CE', 108), 'a tick at or below the limit fills it');
    await first;
    assert(Number(filled.price) === 110 && b.openTrades.get('OPT_25000_CE')?.entryPrice === 110, 'filled at the limit');
    assert(fills.length === 1 && fills[0] === 110, 'the fill is pushed to the strategy, as the order process does');
    assert(b.latestPrice.get('25000_CE') === 108, 'the market price is left as the tick set it');

    b.latestPrice.set('25000_CE', 120);
    const second = buy().then(() => '', (e) => String(e.message));
    b.currentTime = 1000;
    assert(!b.expireRestingBuys(), 'still resting inside the wait');
    b.currentTime = 1001;
    assert(b.expireRestingBuys(), 'cancelled when the wait is over');
    assert((await second).includes('did not fill'), 'the caller is told it did not fill');

    const third = buy().then(() => '', (e) => String(e.message));
    await b.cancelRestingLimitBuys('U', { tradingSymbol: 'X' });
    assert((await third).includes('was cancelled'), 'a cancel request ends the wait');

    // A hedge buy (hedgeMarket) waits 30 s only, then is bought at the market.
    HEDGE_BUY_FILL_WAIT.ms = 500;
    b.currentTime = 2000;
    let hedge: any;
    const fourth = b.buyContractBare('U', 'X', 'OPT_25000_CE', 65, 'NFO', 120, 'kite', { limitPrice: 110, hedgeMarket: true } as any).then((t) => { hedge = t; });
    b.currentTime = 2499;
    assert(!b.expireRestingBuys(), 'hedge still resting inside its wait');
    b.currentTime = 2500;
    assert(b.expireRestingBuys(), 'its wait is over');
    await fourth;
    assert(Number(hedge.price) === 120, 'bought at the market price');
}
main().then(() => process.exit(process.exitCode ?? 0));
