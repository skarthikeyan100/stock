/**
 * settings.combinedMaxLoss: the setting reader and config validation, and the combined P&L it is judged on (the same sum as combinedMaxProfit).
 * Run: npx tsc, then: node ./dist/test/combinedMaxLoss.test.js
 */
import { combinedMaxLoss } from '../processes/strategies/combinedMaxLoss';
import { combinedPnl } from '../processes/strategies/combinedMaxProfit';
import { validateNumericRanges } from '../prism/configValidation';
import { recordTick, __setLiveFetch } from '../processes/strategies/markPrice';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

(async () => {
    __setLiveFetch(async () => { throw new Error('a live call must not be needed here'); });
    recordTick('ant', '2', 80);
    // A: -150 realized; B: 10 lots bought at 100, last tick 80 = -200 unrealized; paper and an unlisted user are left out.
    const open = [
        { user: 'S2', broker: 'ant', tsym: 'B', token: '2', price: 100, quantity: 10, realizedPnL: 0 },
        { user: 'S3', broker: 'paper', tsym: 'B', token: '2', price: 100, quantity: 10, realizedPnL: 0 },
    ];
    const closed = [{ user: 'S1', broker: 'kite', tsym: 'A', realizedPnL: -150 }, { user: 'S3', broker: 'paper', tsym: 'A', realizedPnL: -999 }];
    assert(Math.round(await combinedPnl({ trades: open, closedTrades: closed }, undefined, new Set())) === -350, 'combined = -150 - 200 (paper left out)');
    assert(combinedMaxLoss({ combinedMaxLoss: 50000 }) === 50000, 'reads a positive number');
    assert(combinedMaxLoss({}) === 0 && combinedMaxLoss({ combinedMaxLoss: 0 }) === 0 && combinedMaxLoss({ combinedMaxLoss: '5%' }) === 0, 'absent / 0 / non-number = off');
    assert(validateNumericRanges('settings', { combinedMaxLoss: 50000 }).length === 0, 'valid value accepted');
    assert(validateNumericRanges('settings', { combinedMaxLoss: -5 }).length === 1 && validateNumericRanges('settings', { combinedMaxLoss: '10%' }).length === 1, 'negative / percent rejected');
    process.exit(process.exitCode ?? 0);
})();
