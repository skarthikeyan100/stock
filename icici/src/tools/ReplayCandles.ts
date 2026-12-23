import Candles, { Candle, CandleIndex, MinuteCandle, sessionOpenOf } from '../strategy/Candles';

// Candles for tests and replays: 1-minute bars built from the ticks fed to record(), in place of the data service. A minute with no tick is
// flat at the previous close. A minute is served once a tick of a later minute has arrived.
export default class ReplayCandles extends Candles {
    private bars: MinuteCandle[] = [];

    record(ltp: number, ltt: number): void {
        const time = ltt - ltt % 60;
        if (time < sessionOpenOf(ltt) || !(ltp > 0)) return;
        let last = this.bars[this.bars.length - 1];
        if (last && sessionOpenOf(last.time) !== sessionOpenOf(time)) { this.bars = []; last = undefined as any; }
        if (last && time < last.time) return;
        if (last && time === last.time) {
            last.high = Math.max(last.high, ltp);
            last.low = Math.min(last.low, ltp);
            last.close = ltp;
            return;
        }
        for (let t = last ? last.time + 60 : time; t < time; t += 60) this.bars.push({ time: t, open: last!.close, high: last!.close, low: last!.close, close: last!.close });
        this.bars.push({ time, open: ltp, high: ltp, low: ltp, close: ltp });
    }

    protected async fetchMinutes(): Promise<MinuteCandle[]> {
        return this.bars.slice(0, -1).map((b) => ({ ...b }));
    }

    // Nothing arrives later in a replay (and a replay may freeze the clock): one read, no waiting.
    async getClosedCandles(index: CandleIndex, minutes: number, start: number): Promise<Candle[]> {
        return (await this.getCandles(index, minutes, 1000)).filter((c) => c.start <= start);
    }

    // Feeds a strategy's NIFTY ticks into this instance and makes the strategy read its candles from it.
    attach(strategy: any): void {
        if (strategy.selection) strategy.selection.candles = this;
        else strategy.candles = this;
        const handle = strategy.processNiftyQuote.bind(strategy);
        strategy.processNiftyQuote = (quote: any) => { this.record(Number(quote.ltp), Number(quote.ltt)); return handle(quote); };
    }
}
