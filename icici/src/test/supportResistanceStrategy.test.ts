/**
 * Mock-based tests for SupportResistanceStrategy: candle breakout entries (pivot / lastN levels) and the LegManager it owns.
 *
 * Run: npm run build (compile), then: node ./dist/test/supportResistanceStrategy.test.js
 */

import { NiftyQuote, OptionQuote, Trade } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import configService from '../prism/ConfigService';
import SupportResistanceStrategy from '../strategy/SupportResistanceStrategy';
import { CALL, PUT } from '../constants';
import { sessionOpenOf } from '../strategy/Candles';
import ReplayCandles from '../tools/ReplayCandles';

// --- Mock OrderClient (trimmed continuousStrategyTest.ts's MockOrderClient -
// SupportResistanceStrategy never calls calculateRight/getPCR) ---

class MockOrderClient {
    buyContractCalls: any[] = [];
    sellContractCalls: any[] = [];
    limitBuyCalls: any[] = [];
    cancelOrderCalls: any[] = [];
    contractLookupCalls: any[] = [];

    nextPremium = 150;
    nextEntryPrice: number | null = null; // defaults to nextPremium when null
    nextExitPrice = 200;

    private strikeCounter = 24000;
    private tokenCounter = 0;

    async getContractByPriceRangeBare(_userId: string, underlyingLtp: number, optionType: 'CE' | 'PE', minPremium: number, index = 'NIFTY', excludeStrikes: number[] = []) {
        this.contractLookupCalls.push({ underlyingLtp, optionType, minPremium, index, excludeStrikes });
        this.strikeCounter += 50;
        const strike = this.strikeCounter;
        this.tokenCounter += 1;
        return {
            tradingSymbol: `NIFTY-${optionType}-${strike}`,
            instrumentToken: 9000 + this.tokenCounter,
            antToken: String(5000 + this.tokenCounter),
            lotSize: 65,
            exchange: 'NFO' as const,
            strike,
            premium: this.nextPremium,
        };
    }

    async buyContractBare(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, exchange: 'NFO' | 'BFO'): Promise<Trade> {
        this.buyContractCalls.push({ userId, tradingSymbol, instrumentToken, quantity, exchange });
        const trade = new Trade();
        trade.tsym = tradingSymbol;
        trade.token = String(instrumentToken);
        trade.quantity = quantity;
        trade.price = this.nextEntryPrice ?? this.nextPremium;
        trade.lastTradePrice = trade.price;
        trade.action = 'Buy';
        trade.status = 'COMPLETE';
        trade.user = userId;
        return trade;
    }

    // LegManager sells through the chunked square-off now (R5-6); the mock keeps one sell log for both entry points.
    async chunkedSquareOff(userId: string, p: { tradingSymbol: string; quantity: number }): Promise<{ quantity: number; avgPrice: number }> {
        const t = await this.sellContractBare(userId, p.tradingSymbol, '', p.quantity, 'NFO');
        return { quantity: t.quantity, avgPrice: t.price };
    }

    async sellContractBare(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, exchange: 'NFO' | 'BFO'): Promise<Trade> {
        this.sellContractCalls.push({ userId, tradingSymbol, instrumentToken, quantity, exchange });
        const trade = new Trade();
        trade.tsym = tradingSymbol;
        trade.token = String(instrumentToken);
        trade.quantity = quantity;
        trade.price = this.nextExitPrice;
        trade.action = 'Sell';
        trade.status = 'COMPLETE';
        trade.user = userId;
        return trade;
    }

    async placeLimitBuyBare(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, price: number, exchange: 'NFO' | 'BFO'): Promise<{ orderId: string }> {
        this.limitBuyCalls.push({ userId, tradingSymbol, instrumentToken, quantity, price, exchange });
        return { orderId: 'ORDER_' + this.limitBuyCalls.length };
    }

    async cancelOrderBare(userId: string, orderId: string): Promise<void> {
        this.cancelOrderCalls.push({ userId, orderId });
    }

    async getUserAllottedCapital(_userId: string): Promise<number | undefined> {
        return undefined;
    }
}

let mock: MockOrderClient;

function installMock() {
    mock = new MockOrderClient();
    (OrderClient as any).instance = mock;
}

// --- Config helper ---

function setConfig(overrides: Record<string, any> = {}) {
    const base = {
        type: 'SupportResistanceStrategy',
        enabled: true,
        levelMode: 'lastN',
        candleMinutes: 5,
        pivotCandles: 2,
        lookbackCandles: 5,
        quantity: 65,
        minPremium: 50,
        maxInvestment: 10_000_000 as number | undefined,
        stop: 10,
        completeStop: 100,
        maxLevels: 4,
        spawnQuantityMode: '1',
        averageQuantityMode: 'same',
        postAverageTargetDistance: 1,
        refillCancelDistance: 50,
        cooldownSeconds: 0,
        logEnabled: false,
    };
    configService.config.strategies = [{ ...base, ...overrides }];
}

// --- Test helpers ---

const OPEN = sessionOpenOf(1_800_000_000); // 09:15 IST of a fixed day, epoch seconds

function niftyTick(ltp: number, ltt: number): NiftyQuote {
    const q = new NiftyQuote();
    q.ltp = ltp;
    q.ltt = ltt;
    q.token = 'NIFTY';
    return q;
}

// [high, low, close] of 5-minute candle `i`: a tick for each at the start of three of its minutes, flat at the close for the rest.
async function feedCandles(s: any, candles: [number, number, number][], from = 0): Promise<number> {
    let i = from;
    for (const [high, low, close] of candles) {
        const prices = [high, low, close, close, close];
        for (let m = 0; m < 5; m++) await s.processNiftyQuote(niftyTick(prices[m], OPEN + i * 300 + m * 60));
        i++;
    }
    return i;
}

// The tick that opens candle `i`, which closes the one before it.
async function closeAt(s: any, i: number, ltp: number, delay = 0): Promise<void> {
    await s.processNiftyQuote(niftyTick(ltp, OPEN + i * 300 + delay));
}

// Five candles with resistance 24100 and support 24000 (lastN); pivots (1 each side): 24080 / 24000.
const BASE: [number, number, number][] = [[24050, 24010, 24040], [24080, 24035, 24060], [24065, 24020, 24030], [24055, 24000, 24045], [24100, 24015, 24095]];

function mockOptionQuote(token: string, ltp: number): OptionQuote {
    const q = new OptionQuote();
    q.ltp = ltp;
    q.token = token;
    return q;
}

function assert(condition: boolean, message: string) {
    if (condition) {
        console.log(`  PASS: ${message}`);
    } else {
        console.log(`  FAIL: ${message}`);
        process.exitCode = 1;
    }
}

function newStrategy(): any {
    const s = new SupportResistanceStrategy('TestSupportResistance') as any;
    s.enabled = true; s.stateLoaded = true; // a disabled strategy takes no action (2026-10-29 rule); these tests exercise the enabled path
    new ReplayCandles().attach(s);
    return s;
}

function legs(strategy: any): Map<string, any> {
    return strategy.legManager.getLegsByToken() as Map<string, any>;
}

// --- Tests ---

async function testNoLegsCannotHandleQuote() {
    console.log('\n--- Test 1: No legs open -> canHandleOptionQuote is false ---');
    setConfig();
    installMock();
    const s = newStrategy();
    assert(s.canHandleOptionQuote(mockOptionQuote('ANY_TOKEN', 100)) === false, 'canHandleOptionQuote false with no legs');
}

async function breakUp(s: any): Promise<void> {
    setPrices();
    const i = await feedCandles(s, [...BASE, [24120, 24085, 24110]]);
    await closeAt(s, i, 24110);
}

function setPrices() {
    mock.nextPremium = 150;
    mock.nextEntryPrice = 150;
}

async function testLastNBreakoutOpensCall() {
    console.log('\n--- Test 2: lastN - a close above the highest high buys a CALL ---');
    setConfig(); installMock();
    const s = newStrategy();
    await breakUp(s);
    assert(legs(s).size === 1, 'one leg opened');
    const leg = Array.from(legs(s).values())[0];
    assert(leg.right === CALL && leg.isRoot === true, 'root CALL leg');
}

async function testLastNBreakdownOpensPut() {
    console.log('\n--- Test 3: lastN - a close below the lowest low buys a PUT ---');
    setConfig(); installMock(); setPrices();
    const s = newStrategy();
    const i = await feedCandles(s, [...BASE, [24096, 23980, 23990]]);
    await closeAt(s, i, 23990);
    assert(legs(s).size === 1 && Array.from(legs(s).values())[0].right === PUT, 'root PUT leg');
}

async function testPivotBreakoutIsEarlier() {
    console.log('\n--- Test 4: pivot - the close at candle 5 is already above the pivot high ---');
    setConfig({ levelMode: 'pivot', pivotCandles: 1 }); installMock(); setPrices();
    const s = newStrategy();
    const i = await feedCandles(s, BASE);
    assert(legs(s).size === 0, 'nothing before candle 5 closes');
    await closeAt(s, i, 24095);
    assert(legs(s).size === 1 && Array.from(legs(s).values())[0].right === CALL, 'CALL bought at the candle 5 close');
}

async function testNoPivotNoTrade() {
    console.log('\n--- Test 5: pivot - a steady trend has no pivot, so no trade ---');
    setConfig({ levelMode: 'pivot' }); installMock(); setPrices();
    const s = newStrategy();
    const rising: [number, number, number][] = [0, 1, 2, 3, 4, 5, 6].map((k) => [24020 + 30 * k, 24000 + 30 * k, 24015 + 30 * k]);
    const i = await feedCandles(s, rising);
    await closeAt(s, i, 24200);
    assert(mock.buyContractCalls.length === 0, 'no buy');
}

async function testLateCandleSkipped() {
    console.log('\n--- Test 6: a candle whose close is seen late is not traded ---');
    setConfig(); installMock(); setPrices();
    const s = newStrategy();
    const i = await feedCandles(s, [...BASE, [24120, 24085, 24110]]);
    await closeAt(s, i, 24110, 45);
    assert(mock.buyContractCalls.length === 0, 'no buy');
}

async function testFailedCandleReadSkipped() {
    console.log('\n--- Test 7: a failed candle read takes no trade ---');
    setConfig(); installMock(); setPrices();
    const s = newStrategy();
    s.candles.getClosedCandles = async () => { throw new Error('down'); };
    await breakUp(s);
    assert(mock.buyContractCalls.length === 0, 'no buy');
}

async function testFirstLegSizedFromHalfTheBudget() {
    console.log('\n--- Test 9: the first leg takes half of maxInvestment, in whole lots ---');
    setConfig({ maxInvestment: 200_000, quantity: 1755 }); installMock();
    const s = newStrategy();
    await breakUp(s); // premium 150: 100000 / (150 * 65) = 10 lots
    assert(Array.from(legs(s).values())[0]?.quantity === 650, 'quantity 650');

    setConfig({ maxInvestment: 10_000 }); installMock();
    const small = newStrategy();
    await breakUp(small);
    assert(mock.buyContractCalls.length === 0 && legs(small).size === 0, 'no buy when half the budget is under one lot');
}

async function testNoAverageWithoutHedge() {
    console.log('\n--- Test 10: no average unless the level was hedged ---');
    for (const hedgeFails of [true, false]) {
        setConfig({ firstLegPercent: 25 }); installMock();
        const s = newStrategy();
        await breakUp(s);
        const [root] = Array.from(legs(s).values());
        const qty = root.totalQuantity;
        if (hedgeFails) mock.getContractByPriceRangeBare = async () => { throw new Error('no contract'); };
        await s.processOptionQuote(mockOptionQuote(root.token, 139));
        await s.processOptionQuote(mockOptionQuote(root.token, 139));
        assert(root.totalQuantity === (hedgeFails ? qty : 2 * qty), hedgeFails ? 'no hedge: not averaged' : 'hedged: averaged once');
    }
}

async function testHasOpenLegOfRightBlocksSecondEntry() {
    console.log('\n--- Test 8: a second breakout on the same side does not open a second leg ---');
    setConfig(); installMock();
    const s = newStrategy();
    await breakUp(s);
    const buys = mock.buyContractCalls.length;
    const i = await feedCandles(s, [[24200, 24100, 24180]], 7);
    await closeAt(s, i, 24180);
    assert(legs(s).size === 1 && mock.buyContractCalls.length === buys, 'still one leg, no extra buy');
}

async function testCombinedMaxProfitAcrossBothSides() {
    console.log('\n--- Test 6: maxProfit is a single combined latch across CE and PE legs ---');
    setConfig({ maxProfit: 2, maxInvestment: 20_000 });
    installMock();
    mock.nextPremium = 150;
    mock.nextEntryPrice = 150;
    const s = newStrategy();

    await breakUp(s); // opens a CALL leg
    assert(legs(s).size === 1, 'CALL leg opened');

    // A large unrealized gain on the open CALL leg (via a big option-tick
    // move) should trip the combined maxProfit latch and close every leg,
    // regardless of side - single LegManager instance covers both.
    const leg = Array.from(legs(s).values())[0];
    await s.processOptionQuote(mockOptionQuote(leg.token, 5000));

    assert(s.legManager.isMaxProfitTripped() === true, 'maxProfit latch tripped from the single combined LegManager instance');
    assert(legs(s).size === 0, 'leg closed by the maxProfit trip');
}

// --- Run All Tests ---

async function runAllTests() {
    console.log('=== SupportResistanceStrategy Tests ===\n');

    const tests: Array<[string, () => Promise<void>]> = [
        ['No legs / canHandleOptionQuote', testNoLegsCannotHandleQuote],
        ['lastN breakout buys a CALL', testLastNBreakoutOpensCall],
        ['lastN breakdown buys a PUT', testLastNBreakdownOpensPut],
        ['pivot breakout', testPivotBreakoutIsEarlier],
        ['no pivot, no trade', testNoPivotNoTrade],
        ['late candle skipped', testLateCandleSkipped],
        ['failed candle read', testFailedCandleReadSkipped],
        ['hasOpenLegOfRight blocks a second same-side entry', testHasOpenLegOfRightBlocksSecondEntry],
        ['first leg sized from half the budget', testFirstLegSizedFromHalfTheBudget],
        ['no average without a hedge', testNoAverageWithoutHedge],
        ['maxProfit is a combined latch across both sides', testCombinedMaxProfitAcrossBothSides],
    ];

    for (const [name, fn] of tests) {
        try {
            await fn();
        } catch (e: any) {
            console.log(`  ERROR in ${name}:`, e?.message ?? e);
            process.exitCode = 1;
        }
    }

    console.log('\n=== Tests Complete ===');
    if (process.exitCode === 1) {
        console.log('SOME TESTS FAILED');
    } else {
        console.log('ALL TESTS PASSED');
    }
}

runAllTests();
