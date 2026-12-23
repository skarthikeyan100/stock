// Candle-based support / resistance. Candles are oldest first; `start` is in epoch seconds, `length` is one candle in seconds.
export interface LevelCandle { start: number; high: number; low: number; close: number; complete: boolean }
export interface Levels { support: number | null; resistance: number | null }

// Every candle complete and each following the one before.
function unbroken(candles: LevelCandle[], length: number): boolean {
    return candles.every((c, i) => c.complete && (i === 0 || c.start - candles[i - 1].start === length));
}

// The latest pivot high / low: a candle strictly above (below) the `k` candles on each side of it.
export function pivotLevels(candles: LevelCandle[], k: number, length: number): Levels {
    let support: number | null = null;
    let resistance: number | null = null;
    for (let i = candles.length - 1 - k; i >= k && (support === null || resistance === null); i--) {
        const window = candles.slice(i - k, i + k + 1);
        if (!unbroken(window, length)) continue;
        const others = window.filter((_, j) => j !== k);
        if (resistance === null && others.every((c) => c.high < candles[i].high)) resistance = candles[i].high;
        if (support === null && others.every((c) => c.low > candles[i].low)) support = candles[i].low;
    }
    return { support, resistance };
}

// The highest high / lowest low of the last `n` candles; no level until there are `n` unbroken ones.
export function lastNLevels(candles: LevelCandle[], n: number, length: number): Levels {
    const window = candles.slice(-n);
    if (window.length < n || !unbroken(window, length)) return { support: null, resistance: null };
    return { support: Math.min(...window.map((c) => c.low)), resistance: Math.max(...window.map((c) => c.high)) };
}

// The level crossed by the last close: the previous close was not beyond it and this one is.
export function breakoutOf(prevClose: number, close: number, levels: Levels): 'resistance' | 'support' | null {
    if (levels.resistance !== null && prevClose <= levels.resistance && close > levels.resistance) return 'resistance';
    if (levels.support !== null && prevClose >= levels.support && close < levels.support) return 'support';
    return null;
}
