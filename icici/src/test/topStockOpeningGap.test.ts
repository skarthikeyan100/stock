/**
 * TopStockOptionsOpeningGapStrategy: Monday weekly-momentum picks and the rupee target, against stubbed quotes, contract masters and OrderClient.
 * Run: npx tsc, then: node ./dist/test/topStockOpeningGap.test.js
 */
import assert from 'assert';
import fs from 'fs';
import configService from '../prism/ConfigService';
import ANT from '../ant/ANT';
import AntContractMaster from '../ant/AntContractMaster';
import KiteContractMaster from '../kite/KiteContractMaster';
import OrderClient from '../processes/strategies/OrderClient';
import TopStockOptionsOpeningGapStrategy from '../strategy/TopStockOptionsOpeningGapStrategy';

const universe = fs.readFileSync(__dirname + '/../../data/nifty100_symbols.txt', 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
const [a, b, c, d, e, up, down] = universe;
// Gap ranks: a 9%, b 8%, c 7%, d -6%, e 5%; `up` gaps +1%, `down` -1%, the rest are flat.
const gap: Record<string, number> = { [a]: 9, [b]: 8, [c]: 7, [d]: -6, [e]: 5, [up]: 1, [down]: -1 };

let weekly: any = {};
const buys: string[] = [];
const sells: Record<string, number> = {};
(configService as any).getInstanceConfig = () => ({ enabled: true, brokers: ['kite'], rankStart: 3, rankCount: 3, lots: 1, targetAmount: 1000 });
(configService as any).getStrategyConfig = () => weekly;
(AntContractMaster as any).getInstance = () => ({
    findEquityToken: (s: string) => ({ token: s }),
    findNearestStrikeOption: (symbol: string, type: string) => ({ token: `${symbol}${type}`, exch: 'NFO', tradingSymbol: `${symbol}${type}`, lotSize: '300', strike: 100, expiry: '2026-12-29T00:00:00.000Z' }),
});
(ANT as any).getInstance = () => ({ getOpenAndPrevClose: async (list: { token: string }[]) => new Map(list.map((x) => [x.token, { open: 100 + (gap[x.token] ?? 0), prevClose: 100 }])) });
(KiteContractMaster as any).getInstance = () => ({ findExactOptionBySymbol: async (symbol: string, _k: number, _e: string, type: string) => ({ tradingSymbol: `${symbol}${type}`, exchange: 'NFO', lotSize: 300 }) });
(OrderClient as any).getInstance = () => ({
    butterflyBuyLeg: async (_u: string, p: any) => { buys.push(p.tradingSymbol); return { tsym: p.tradingSymbol, token: p.instrumentToken, quantity: p.quantity, price: 20 }; },
    brokerPlaceLimitSellBare: async (_u: string, p: any) => { sells[p.tradingSymbol] = p.price; return { orderId: '1' }; },
});

async function run(today: Date): Promise<string[]> {
    buys.length = 0;
    const s: any = new TopStockOptionsOpeningGapStrategy('TopStock-test');
    s.today = () => today;
    s.recordFiredToday = () => true;
    s.durablyDisable = () => {}; // never touch the real config.yml
    await s.executeTrade();
    await new Promise((r) => setTimeout(r, 50)); // legs are fire-and-forget
    return [...buys].sort();
}

(async () => {
    const monday = new Date(2026, 11, 14, 9, 15), tuesday = new Date(2026, 11, 15, 9, 15);
    const gapOnly = [`${c}CE`, `${d}PE`, `${e}CE`].sort();
    weekly = { picksWeek: '2026-12-14', stocks: { [up]: 10, [down]: 5, [c]: 1, [a]: 0 } };

    // Monday: ranks 3-5, plus the gap-up picks (a pick with quantity 0 counts, one already ranked is bought once, a gap-down one is not).
    assert.deepStrictEqual(await run(monday), [...gapOnly, `${up}CE`, `${a}CE`].sort());
    // 1000 rupees on 300 quantity is 3.33 a share: 23.35, the next tick up.
    assert.strictEqual(sells[`${up}CE`], 23.35);
    // Another day: the gap stocks only.
    assert.deepStrictEqual(await run(tuesday), gapOnly);
    // Picks left from an earlier week are ignored.
    weekly = { picksWeek: '2026-12-07', stocks: { [up]: 10 } };
    assert.deepStrictEqual(await run(monday), gapOnly);

    console.log('TopStockOptionsOpeningGap: all passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
