import Log from '../util/Log';
import { NiftyQuote } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { roundToTick } from '../util/tick';
import { localDayKey } from './dayKey';
import { CandleEntryStrategy } from './CandleEntryStrategy';
import { Candle, sessionOpenOf } from './Candles';
import ContractSelection, { DEFAULT_BODY_DOMINANCE, DEFAULT_CLOSE_LOCATION, MIN_BREAKOUT_POINTS, HighLowSide } from './ContractSelection';
import { isPastTime } from '../util/marketHours';
import { entryStartTime, isBeforeEntryStart } from '../util/entryStart';
import { investmentForBroker } from '../prism/configVocabulary';
import { INDEX_LOT_SIZE } from '../constants';

// HighLow: two consecutive NIFTY candles of `candleMinutes` (default 10; c1 then c2, 09:15 grid: 09:15-09:25, 09:25-09:35, ... for 10; read from the candle service, Candles.ts).
//   c2.close >= c1.high + 10  -> buy CE (c2 closes outside c1's range, above its high, by at least 10 index points)
//   c2.close <= c1.low - 10   -> buy PE (c2 closes outside c1's range, below its low, by at least 10 index points)
//   anything else (c2 closes inside c1's range, or outside it by less than 10 points) -> no trade.
// Either signal also needs c2's body |c2.close - c2.open| to be longer than c1's body |c1.close - c1.open|.
// Entry: when a candle closes and it agrees: one limit buy per broker of the ATM option at the central order price (best bid) (this/next expiry as the global
//   skipNearestExpiry settings decide). One trade at a time; a candle is handled once (also across a restart).
// Exit (checkpointTrail.ts; needs 2+ whole lots): completeStop on ticks for the whole leg. `target` is the CHECKPOINT: when a 5-minute candle of the option
//   closes at or above buy + target, half the lots sell at market and the stop of the rest moves to that close - 2; the rest exits at buy + 1.5 x target
//   (second target) or at the new stop. Below 2 lots: a plain target + stop.
// Candles come only from the data service (no fallback): a candle with a missing minute, or a service that cannot be read, means no trade. A
//   changed `candleMinutes` applies from the next candle close; after a restart the service still has the day's earlier candles.
//
// Config (config.yml):
//   quantity: 130            - units per broker (whole lots)   -- exactly ONE of quantity / maxInvestment
//   maxInvestment: 100000    - the investment amount: rupee budget per broker (maxInvestmentByBroker overrides one broker); whole lots that fit at the option's price
//   target / completeStop        - exit rules (target = the checkpoint distance, see Exit)
//   candleMinutes: 10        - candle length in whole minutes (1..375; absent = 10; invalid = ALERT + 10), per strategy block
//   bodyDominance: 60        - c2's body must exceed this % of its range R2 = H2 - L2: CE (c2-o2)/R2*100 > it, PE (o2-c2)/R2*100 > it (absent = 60; invalid = ALERT + 60)
//   closeLocation: 70        - c2's close location value CLV = (c2-l2)/R2*100: CE needs >= it, PE needs <= 100 - it (absent = 70; invalid = ALERT + 70)
//   higherHighLow: false    - true = the signal is the candle structure instead of the 10-point close rule: CE c2.high > c1.high and c2.low > c1.low and c2.close > c1.close;
//                              PE c2.high < c1.high and c2.low < c1.low and c2.close < c1.close. bodyDominance / closeLocation still apply (absent = false; not a boolean = ALERT + false)
//   confirmCandle: false     - true = false-breakout check: a signal on c2 is held and the NEXT candle c3 must still close beyond c1's extreme
//                              (CE c3.close > c1.high, PE c3.close < c1.low); then the entry goes out at c3's close. A c3 that closes back inside
//                              c1's range cancels the signal. Held in memory only (a restart / new day drops it).
//   lastEntryTime: '15:00'   - no entry at or after this time
//   index: NIFTY, brokers: [paper]
const DEFAULT_CANDLE_MINUTES = 10;
const MAX_CANDLE_MINUTES = 375; // the whole 09:15-15:30 session
const SESSION_OPEN_SECONDS = 9 * 3600 + 15 * 60;
const SESSION_CLOSE_SECONDS = 15 * 3600 + 30 * 60;
const LATE_CANDLE_SECONDS = 30;
const CANDLE_WAIT_MS = 8000; // how long a just-closed candle is waited for from the candle service

export default class HighLowStrategy extends CandleEntryStrategy {
    protected readonly logTag = `HighLow:${this.userId}`;
    protected readonly strategyType = 'HighLowStrategy';
    private invalidMinutesAlerted: string | null = null;
    private invalidPctAlerted: string | null = null;
    private tradingDay: string | null = null;
    private handledCandle: string | null = null; // `<minutes>:<start>` of the last closed candle taken up
    private selection = new ContractSelection(this);
    private invalidBoolAlerted: string | null = null;
    // confirmCandle: the signal held until the next candle closes (start = c2's start epoch seconds; c1 range is c1's at the time of the signal)
    private pendingConfirm: { side: HighLowSide; start: number; c1High: number; c1Low: number } | null = null;

    constructor(userId?: string) {
        super(userId);
        this.warnLegacyExitKeys();
    }

    reset(): void {
        super.reset();
        this.tradingDay = null;
    }

    // candleMinutes of this block, read from the live config each tick: absent = 10; not a whole number of minutes in 1..375 = ALERT (once per value) and 10.
    private configuredCandleMinutes(): number {
        const raw = (this.cfg() as any).candleMinutes;
        if (raw === undefined || raw === null) return DEFAULT_CANDLE_MINUTES;
        if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= MAX_CANDLE_MINUTES) return raw;
        const shown = JSON.stringify(raw);
        if (this.invalidMinutesAlerted !== shown) {
            this.invalidMinutesAlerted = shown;
            Log.log(`[${this.logTag}] ALERT: candleMinutes ${shown} must be a whole number of minutes from 1 to ${MAX_CANDLE_MINUTES} - using ${DEFAULT_CANDLE_MINUTES}`);
        }
        return DEFAULT_CANDLE_MINUTES;
    }

    // A 0..100 percentage key of this block, read from the live config: absent = `dflt`; anything else invalid = ALERT (once per value) and `dflt`.
    private pctKey(key: 'bodyDominance' | 'closeLocation', dflt: number): number {
        const raw = (this.cfg() as any)[key];
        if (raw === undefined || raw === null) return dflt;
        if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 100) return raw;
        const shown = `${key}=${JSON.stringify(raw)}`;
        if (this.invalidPctAlerted !== shown) {
            this.invalidPctAlerted = shown;
            Log.log(`[${this.logTag}] ALERT: ${key} ${JSON.stringify(raw)} must be a number from 0 to 100 - using ${dflt}`);
        }
        return dflt;
    }

    // A boolean key of this block, read from the live config: absent = false; a non-boolean = ALERT (once per value) and false.
    private boolKey(key: 'higherHighLow' | 'confirmCandle'): boolean {
        const raw = (this.cfg() as any)[key];
        if (raw === undefined || raw === null) return false;
        if (typeof raw === 'boolean') return raw;
        const shown = `${key}=${JSON.stringify(raw)}`;
        if (this.invalidBoolAlerted !== shown) {
            this.invalidBoolAlerted = shown;
            Log.log(`[${this.logTag}] ALERT: ${key} ${JSON.stringify(raw)} must be true or false - using false`);
        }
        return false;
    }

    private newDay(today: string): void {
        this.tradingDay = today;
        this.handledCandle = null;
        this.pendingConfirm = null;
    }

    // The first tick of a new candle takes up the one that just closed; it and the one before it come from the candle service.
    protected async onNiftyTick(quote: NiftyQuote): Promise<void> {
        const today = localDayKey();
        if (this.tradingDay !== today) this.newDay(today);
        const ltt = Number(quote.ltt);
        const ltp = Number(quote.ltp);
        if (!Number.isFinite(ltt) || !(ltp > 0)) return;
        const sod = this.secondsOfDay(ltt);
        if (sod < SESSION_OPEN_SECONDS || sod >= SESSION_CLOSE_SECONDS) return;
        const minutes = this.configuredCandleMinutes();
        const length = minutes * 60;
        const open = sessionOpenOf(ltt);
        const forming = ltt - (ltt - open) % length;
        const start = forming - length;
        const id = `${minutes}:${start}`;
        if (start < open || this.handledCandle === id) return;
        this.handledCandle = id; // synchronous: later ticks must not take the same candle up again
        const late = ltt - forming;
        const label = `${new Date(start * 1000).toTimeString().slice(0, 5)}-${new Date(forming * 1000).toTimeString().slice(0, 5)}`;
        if (late > LATE_CANDLE_SECONDS) {
            this.pendingConfirm = null;
            Log.log(`[${this.logTag}] candle ${label} -> no trade: closed ${late}s ago (more than ${LATE_CANDLE_SECONDS}s) - not traded late`);
            return;
        }
        let candles: Candle[];
        try {
            candles = await this.selection.candles.getClosedCandles('NIFTY', minutes, start, CANDLE_WAIT_MS);
        } catch (e: any) {
            this.pendingConfirm = null;
            Log.log(`[${this.logTag}] ALERT: candle ${label} -> no trade: the candle service could not be read (${e?.message ?? e})`);
            return;
        }
        if (!this.enabled || this.handledCandle !== id) return; // disabled or a newer candle while waiting
        await this.onCandleClosed(candles.find((c) => c.start === start - length), candles.find((c) => c.start === start), start, length, label, ltp);
    }

    private async onCandleClosed(c1: Candle | undefined, c2: Candle | undefined, start: number, length: number, label: string, niftyLtp: number): Promise<void> {
        const today = localDayKey();
        const head = `candle ${label} closed: C ${c2?.close ?? 'n/a'} | ${c1 ? `c1 H ${c1.high} L ${c1.low}` : 'c1 none'}`;
        const skip = (why: string) => Log.log(`[${this.logTag}] ${head} -> no trade: ${why}`);

        if (!c2 || !c2.complete) { this.pendingConfirm = null; return skip('the candle service has no complete candle for it'); }
        if (!c1 || !c1.complete) { this.pendingConfirm = null; return skip('c1 (the immediately preceding candle of the same day) is missing or incomplete'); }
        if (isBeforeEntryStart()) return skip(`before settings.entryStartTime ${entryStartTime()} - no signal is taken or held`);
        // A held signal (confirmCandle): this candle is c3. It confirms when it follows the signal candle at once and still closes beyond c1's extreme.
        const pending = this.pendingConfirm;
        this.pendingConfirm = null;
        let right: HighLowSide | undefined;
        let confirmed = false;
        if (pending && this.boolKey('confirmCandle')) {
            if (pending.start + length !== start) return skip(`${pending.side} signal was held but this candle does not follow the signal candle`);
            if (!ContractSelection.isBreakoutConfirmed({ high: pending.c1High, low: pending.c1Low }, c2, pending.side)) {
                return skip(`${pending.side} signal NOT confirmed: C ${c2.close} closed back inside c1's range (c1 H ${pending.c1High} L ${pending.c1Low}) - false breakout`);
            }
            right = pending.side;
            confirmed = true;
        } else {
            if (this.boolKey('higherHighLow')) {
                right = ContractSelection.getDirectionByHigherHighLow(c1, c2);
                if (!right) return skip(`c2 is not a higher-high/higher-low/higher-close (CE) or lower-high/lower-low/lower-close (PE) candle vs c1`);
            } else {
                right = ContractSelection.getDirectionByBreakout(c1, c2);
                if (!right) return skip(`c2 did not close outside c1's range by ${MIN_BREAKOUT_POINTS}+ points (above c1 high or below c1 low)`);
            }
            const bad = ContractSelection.c2QualityFailure(c2, right, this.pctKey('bodyDominance', DEFAULT_BODY_DOMINANCE), this.pctKey('closeLocation', DEFAULT_CLOSE_LOCATION));
            if (bad) return skip(`${right} signal but ${bad}`);
            const body1 = Math.abs(c1.close - c1.open), body2 = Math.abs(c2.close - c2.open);
            if (!(body2 > body1)) return skip(`${right} signal but c2 body ${body2.toFixed(2)} is not longer than c1 body ${body1.toFixed(2)}`);
        }
        const lastEntry = String((this.cfg() as any).lastEntryTime ?? '15:00');
        if (isPastTime(lastEntry, '15:00')) return skip(`${right} signal but past lastEntryTime ${lastEntry}`);
        if (this.isRunning()) return skip(`${right} signal but a trade is still open`);
        const key = `${today} ${start}`;
        if (this.cycleStarted(key)) return skip(`${right} signal but this candle was already handled (restart)`);
        if (!confirmed && this.boolKey('confirmCandle')) {
            this.pendingConfirm = { side: right, start, c1High: Number(c1.high), c1Low: Number(c1.low) };
            return skip(`${right} signal held: the next candle must close ${right === 'CE' ? 'above c1 high ' + c1.high : 'below c1 low ' + c1.low} to confirm`);
        }
        try {
            const rules = this.exitRules();
            if (rules.target === null || rules.stop === null) throw new Error('target and completeStop must both be set (HighLow exits at the target or the stop)');
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: ${head} -> ${right} but ${e?.message ?? e} - not trading`);
            return;
        }
        const strike = this.atmStrike(niftyLtp);
        Log.log(`[${this.logTag}] ${head} -> BUY ${right} ${strike}`);
        await this.startCycle(key, { index: 'NIFTY', strike, right }, (b) => investmentForBroker(this.cfg() as any, b), undefined);
    }

    // `quantity` when set (fixed lots), else whole lots that fit the broker's rupee budget at the option's price.
    protected sizeOrder(budget: number, price: number, index: 'NIFTY' | 'SENSEX'): number {
        const hasQty = (this.cfg() as any).quantity !== undefined && (this.cfg() as any).quantity !== null;
        if (hasQty) return super.sizeOrder(budget, price, index);
        const lot = INDEX_LOT_SIZE.NIFTY;
        if (!(price > 0) || !(budget > 0)) return 0;
        return Math.floor(budget / (price * lot)) * lot;
    }

    protected checkpointExit(): boolean {
        return true;
    }
}
