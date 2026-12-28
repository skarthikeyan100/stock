/**
 * A Beginner's buy (src/beginnerBuy.ts): settings.beginnerBuy's amount in whole lots, never below the minimum quantity.
 * Run: npx tsc && node ./dist/test/beginnerBuy.test.js
 */
import bookkeeping from '../processes/order/bookkeeping';
import { beginnerQuantity, otmStrike, pickBeginnerStrike } from '../beginnerBuy';

function assert(cond: boolean, msg: string) { console.log(`  ${cond ? 'PASS' : 'FAIL'}: ${msg}`); if (!cond) process.exitCode = 1; }
const TSYM = 'NIFTY26N1725150CE';
const base = { lossLimit: 1e9, lotLimit: 1, maxInvestment: 1e9, investmentMode: 'investmentAmount', accountCapital: 100000 };
const size = (user: string, price: number) => bookkeeping.resolveManualBuyQuantity(user, TSYM, price, undefined, 65);
const refused = (fn: () => unknown) => { try { fn(); return false; } catch (e: any) { return /minimum quantity of 260/.test(e.message); } };

assert(beginnerQuantity(96, 65, 25000, 260) === 260, 'price 96: 4 lots');
assert(beginnerQuantity(97, 65, 25000, 260) === 260, 'price 97: the minimum is bought although it costs a little more than the amount');
assert(beginnerQuantity(97, 65, 25000, 260, 25000) === 0, 'a hard limit that cannot cover the minimum: nothing');
assert(beginnerQuantity(50, 65, 25000, 260) === 455, 'price 50: as many as 25000 buys');
assert(beginnerQuantity(0, 65, 25000, 260) === 0, 'no price: nothing');
assert(otmStrike(25000, 'CE', 50, 2) === 25100 && otmStrike(25000, 'PE', 50, 2) === 24900, 'farther out of the money: a call up, a put down');

bookkeeping.updateUserSettings('beg@employee.invalid', { ...base, proficiencyLevel: 'beginner' });
assert(size('beg@employee.invalid', 50) === 455, 'a Beginner is sized from 25000, not from the 100000 capital');
assert(size('beg@employee.invalid', 131) === 260, 'dearer than the amount: the minimum quantity, never a smaller buy');
assert(refused(() => size('beg@employee.invalid', 500)), 'the minimum is more than the account capital: refused');
assert(refused(() => size('beg@employee.invalid', 0)), 'no price: refused');
bookkeeping.updateUserSettings('adv@employee.invalid', { ...base, proficiencyLevel: 'advanced' });
assert(size('adv@employee.invalid', 50) === 27 * 65, 'Advanced: unchanged, sized from the whole capital (freeze clamp)');
(async () => {
    const buy = { investmentAmount: 25000, minQuantity: 260 };
    const prices: Record<number, number> = { 25000: 150, 25050: 120, 25100: 90 };
    const asked: number[] = [];
    const pick = (entry: number) => pickBeginnerStrike(entry, 'CE', 50, buy, () => 65, async (s) => { asked.push(s); return prices[s] ?? 0; });
    assert(await pick(25000) === 25100 && asked.join() === '25000,25050,25100', 'walks out one strike at a time to the first affordable one');
    assert(await pick(26000) === null, 'no price: nothing is picked');
    assert(await pickBeginnerStrike(25000, 'CE', 50, buy, () => 65, async () => 500) === null, 'nothing affordable within the walk');
    process.exit(process.exitCode ?? 0);
})();
