/**
 * EmaCrossover signal (lib/emaCrossover.ts) and EmaCrossoverStrategy against a stubbed OrderClient and candle service (no broker, no Mongo).
 * Run: npx tsc, then: node ./dist/test/emaCrossoverStrategy.test.js
 */
import '../util/tz';
import OrderClient from '../processes/strategies/OrderClient';
import EmaCrossoverStrategy from '../strategy/EmaCrossoverStrategy';
import { sessionOpenOf } from '../strategy/Candles';
import configService from '../prism/ConfigService';
import { settingFor } from '../prism/configVocabulary';
import { buildSeries, evaluateNiftyEmaSlope, wilderAtr, DEFAULT_EMA_CROSSOVER_CONFIG as CFG, Candle } from '../lib/emaCrossover';
(configService.getConfig().settings as any).eodCloseTime = '23:59';
delete (configService.getConfig().settings as any).entryStartTime;

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}

let calls: { fn: string; args: any[] }[] = [];
const fake: any = new Proxy({}, {
    get: (_t, fn: string) => async (...args: any[]) => {
        calls.push({ fn, args });
        switch (fn) {
            case 'resolveOptionContract': return { tsym: `NIFTY${args[1].strike}${args[1].right}`, token: `${args[1].right}-T`, exchange: 'NFO' };
            case 'placeLimitBuyBare': return { orderId: 'B1' };
            case 'getOptionLtp': return 100;
            case 'getOrderPrice': return { price: 100, bid: 100, ask: 100.05, ltp: 100, spread: 0.05 };
            case 'cancelRestingLimitSells': return { cancelFailed: false, filledQty: 0 };
            default: return {};
        }
    },
});
(OrderClient as any).getInstance = () => fake;
const count = (fn: string) => calls.filter((c) => c.fn === fn).length;
const last = (fn: string) => calls.filter((c) => c.fn === fn).pop();

const midnight = Math.floor(new Date().setHours(0, 0, 0, 0) / 1000);
const at = (h: number, m: number, s = 0) => midnight + h * 3600 + m * 60 + s;
const OPEN = sessionOpenOf(at(10, 0));

// closes -> candles with a +-1 range around each close.
const toCandles = (closes: number[]): Candle[] => closes.map((c, i) => ({ timestamp: String(i), open: c, high: c + 1, low: c - 1, close: c }));
const falling = (n: number) => Array.from({ length: n }, (_, i) => 24100 - i);
const up = [...falling(20), 24150]; // steady fall, then a sharp jump: the fast EMA crosses above the slow one
const down = [...Array.from({ length: 20 }, (_, i) => 24000 + i), 23950]; // steady rise, then a sharp drop

function signal(closes: number[], inPosition: 'LONG' | 'SHORT' | null, cfg = CFG) {
    const candles = toCandles(closes);
    return evaluateNiftyEmaSlope(candles, buildSeries(candles, cfg), { inPosition }, cfg);
}

function make(userId: string, closes: number[], extra: any = {}): any {
    const cfg: any = { type: 'EmaCrossoverStrategy', userId, quantity: 65, target: 10, completeStop: 20, lastEntryTime: '23:59', entryTimeoutMinutes: 5, brokers: ['kite'], index: 'NIFTY', ...extra };
    const s: any = new EmaCrossoverStrategy(userId);
    s.enabled = true;
    s.cfg = () => cfg;
    s.setting = (key: string) => settingFor(cfg, configService.getConfig().settings as any, key);
    s.stateFile = () => `/tmp/emacross-test-${userId}-${process.pid}.json`;
    s.candleSource = {
        getClosedCandles: async (_i: string, _m: number, start: number) => {
            const all = toCandles(closes).map((c, i) => ({ start: OPEN + i * 300, open: c.open, high: c.high, low: c.low, close: c.close, complete: true }));
            return all.filter((c) => c.start <= start);
        },
    };
    return s;
}
// A tick 3 s into the candle after candle number `n` (0-based) closes that candle.
const tickAfter = (s: any, n: number, ltp = 24037) => s.processNiftyQuote({ ltp, ltt: String(OPEN + (n + 1) * 300 + 3), prevClose: 24000 });

(async () => {
    console.log('signal');
    assert(signal(up, null).action === 'ENTER_LONG', `rising cross + slope gate -> ENTER_LONG (${JSON.stringify(signal(up, null))})`);
    assert(signal(down, null).action === 'ENTER_SHORT', `falling cross + slope gate -> ENTER_SHORT (${JSON.stringify(signal(down, null))})`);
    assert(signal(up.slice(0, 3), null).reason === 'Insufficient bar history', 'short history -> NO_TRADE');
    assert(signal(up, 'LONG').action === 'HOLD', 'LONG held while the slope stays above the deceleration level');
    assert(signal(down, 'LONG').action === 'TIGHTEN_OR_EXIT', 'LONG + cross down -> exit');
    assert(signal(up, 'SHORT').action === 'TIGHTEN_OR_EXIT', 'SHORT + cross up -> exit');
    const flat = Array.from({ length: 21 }, () => 24000);
    assert(signal(flat, null).action === 'NO_TRADE', 'flat series (zero ATR range handled, no cross) -> NO_TRADE');
    assert(signal(flat, 'LONG').action === 'TIGHTEN_OR_EXIT', 'LONG with a flat slope -> decelerated exit');
    assert(signal(flat, 'SHORT').action === 'TIGHTEN_OR_EXIT', 'SHORT with a flat slope -> decelerated exit');
    const gated = signal(up, null, { ...CFG, minNormSlope: 50 });
    assert(gated.action === 'NO_TRADE' && gated.reason === 'Inside no-trade slope zone', 'cross inside the slope gate -> NO_TRADE');
    assert(Number.isNaN(wilderAtr(toCandles([1, 2, 3]), 14)[2]), 'ATR is NaN before atrPeriod candles');
    const bad = [...toCandles(up)]; const zero = bad.map((c) => ({ ...c, high: c.close, low: c.close }));
    assert(evaluateNiftyEmaSlope(zero, { emaFast: [], emaSlow: [], atr: zero.map(() => 0) }, { inPosition: null }, CFG).reason === 'Invalid ATR', 'ATR 0 -> Invalid ATR');

    console.log('EmaCrossoverStrategy');
    calls = [];
    let s = make('EC-call', up);
    await tickAfter(s, up.length - 1);
    const r = last('resolveOptionContract');
    assert(count('placeLimitBuyBare') === 1 && r?.args[1].right === 'CE' && r?.args[1].strike === 24050, `bullish cross buys the ATM CE (24037 -> 24050), got ${JSON.stringify(r?.args[1])}`);
    assert(last('placeLimitBuyBare')?.args[3] === 65, 'quantity 65');
    await tickAfter(s, up.length - 1);
    assert(count('placeLimitBuyBare') === 1, 'the same candle is handled once');

    calls = [];
    s = make('EC-put', down);
    await tickAfter(s, down.length - 1, 23988);
    assert(count('placeLimitBuyBare') === 1 && last('resolveOptionContract')?.args[1].right === 'PE' && last('resolveOptionContract')?.args[1].strike === 24000, 'bearish cross buys the ATM PE (23988 -> 24000)');

    calls = [];
    s = make('EC-warm', up.slice(-8));
    await tickAfter(s, 7);
    assert(count('placeLimitBuyBare') === 0, 'fewer candles than max(slow, ATR) + lookback -> no trade');

    calls = [];
    s = make('EC-qty', up, { quantity: 100 });
    await tickAfter(s, up.length - 1);
    assert(count('placeLimitBuyBare') === 0, 'quantity 100 is not a multiple of the lot -> no order');

    calls = [];
    s = make('EC-cfg', up, { fastEmaPeriod: 20 });
    await tickAfter(s, up.length - 1);
    assert(count('placeLimitBuyBare') === 0, 'fastEmaPeriod >= slowEmaPeriod -> not trading');

    calls = [];
    s = make('EC-late', up);
    await s.processNiftyQuote({ ltp: 24037, ltt: String(OPEN + up.length * 300 + 120), prevClose: 24000 });
    assert(count('placeLimitBuyBare') === 0, 'a candle seen 2 minutes after it closed is not acted on');

    calls = [];
    s = make('EC-hole', up);
    s.candleSource.getClosedCandles = async (_i: string, _m: number, start: number) => toCandles(up).map((c, i) => ({ start: OPEN + i * 300, ...c, complete: i !== 5 })).filter((c) => c.start <= start);
    await tickAfter(s, up.length - 1);
    assert(count('placeLimitBuyBare') === 0, 'an incomplete candle in the series -> no trade');

    console.log('  exit signal closes the held leg');
    calls = [];
    s = make('EC-exit', down);
    s.ensureLoaded();
    s.state.legs['kite|NIFTY24050CE'] = { broker: 'kite', tsym: 'NIFTY24050CE', token: 'CE-T', exchange: 'NFO', qty: 65, price: 100, status: 'filled', placedAt: Date.now(), filledQty: 65, boughtValue: 6500, soldQty: 0, soldValue: 0, exit: 'none' };
    await tickAfter(s, down.length - 1);
    assert(count('chunkedSquareOff') === 1 && last('chunkedSquareOff')?.args[1].tradingSymbol === 'NIFTY24050CE' && last('chunkedSquareOff')?.args[1].quantity === 65, 'CE held + bearish cross -> the CE is sold at market');
    assert(count('placeLimitBuyBare') === 0, 'no new entry while the position is being closed');

    calls = [];
    s = make('EC-hold', up);
    s.ensureLoaded();
    s.state.legs['kite|NIFTY24050CE'] = { broker: 'kite', tsym: 'NIFTY24050CE', token: 'CE-T', exchange: 'NFO', qty: 65, price: 100, status: 'filled', placedAt: Date.now(), filledQty: 65, boughtValue: 6500, soldQty: 0, soldValue: 0, exit: 'none' };
    await tickAfter(s, up.length - 1);
    assert(count('chunkedSquareOff') === 0 && count('placeLimitBuyBare') === 0, 'CE held and the trend intact -> nothing happens');
    process.exit(process.exitCode ?? 0);
})();
