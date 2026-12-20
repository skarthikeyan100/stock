import Log from '../util/Log';
import { NiftyQuote } from '../model/model';
import { localDayKey } from './dayKey';
import { CandleEntryStrategy } from './CandleEntryStrategy';
import { Candle as ServiceCandle, sessionOpenOf } from './Candles';
import Candles from './Candles';
import { isPastTime } from '../util/marketHours';
import { entryStartTime, isBeforeEntryStart } from '../util/entryStart';
import {
    Candle, EmaCrossoverConfig, DEFAULT_EMA_CROSSOVER_CONFIG, buildSeries, evaluateNiftyEmaSlope, EmaCrossoverState,
} from '../lib/emaCrossover';

// EMA crossover on NIFTY candles (default 5 minutes), bought as the ATM option of the nearest expiry (see lib/emaCrossover.ts for the signal).
//   Fast EMA crosses above the slow EMA and slope(slow EMA over slopeLookback bars) / ATR >= minNormSlope -> buy the ATM CE.
//   Fast crosses below and the slope <= -minNormSlope -> buy the ATM PE. Inside the slope band (|slope| < minNormSlope) nothing is bought.
//   Exit: target / completeStop (block or settings) as in CandleEntryStrategy, and ALSO a full market close of the leg when the signal says
//   TIGHTEN_OR_EXIT (opposite cross, or the slope decelerated below minNormSlope * decelRatio in the position's direction).
// One position at a time, any number of trades a day until lastEntryTime. A candle is handled once (also across a restart).
// Candles come from the data service only (Candles.ts; today's candles, no earlier days), so the indicators warm up from 09:15: the EMA / ATR series
//   need at least max(slowEmaPeriod, atrPeriod) + slopeLookback candles (16 with the defaults = no signal before 10:35 on 5-minute candles). A
//   missing / incomplete candle among the ones used, or a service that cannot be read, means no signal for that candle.
//
// Config (config.yml):
//   quantity: 65                 - units per broker (whole lots)
//   target / completeStop        - exit rules (block or settings)
//   candleMinutes: 5             - candle length in whole minutes (1..375)
//   fastEmaPeriod: 5, slowEmaPeriod: 13, atrPeriod: 14, slopeLookback: 3, minNormSlope: 0.2, decelRatio: 0.5
//   lastEntryTime: '15:00'       - no entry at or after this time (an exit signal is still acted on)
//   index: NIFTY, brokers: [kite]
const DEFAULT_CANDLE_MINUTES = 5;
const MAX_CANDLE_MINUTES = 375;
const SESSION_OPEN_SECONDS = 9 * 3600 + 15 * 60;
const SESSION_CLOSE_SECONDS = 15 * 3600 + 30 * 60;
const LATE_CANDLE_SECONDS = 30;
const CANDLE_WAIT_MS = 8000;

export default class EmaCrossoverStrategy extends CandleEntryStrategy {
    protected readonly logTag = `EmaCrossover:${this.userId}`;
    protected readonly strategyType = 'EmaCrossoverStrategy';
    private tradingDay: string | null = null;
    private handledCandle: string | null = null; // `<minutes>:<start>` of the last closed candle taken up
    private invalidAlerted: string | null = null;
    private candleSource = new Candles(); // replaced in tests

    constructor(userId?: string) {
        super(userId);
        this.warnLegacyExitKeys();
    }

    reset(): void {
        super.reset();
        this.tradingDay = null;
    }

    // candleMinutes and the indicator parameters of this block, read from the live config. Absent keys take the defaults; an invalid one is an ALERT
    // (once per value) and no trading (null) rather than a silent default.
    private params(): { minutes: number; cfg: EmaCrossoverConfig } | null {
        const raw = this.cfg() as any;
        const d = DEFAULT_EMA_CROSSOVER_CONFIG;
        const pick = (key: keyof EmaCrossoverConfig) => (raw[key] === undefined || raw[key] === null ? d[key] : raw[key]);
        const minutes = raw.candleMinutes === undefined || raw.candleMinutes === null ? DEFAULT_CANDLE_MINUTES : raw.candleMinutes;
        const cfg: EmaCrossoverConfig = {
            fastEmaPeriod: pick('fastEmaPeriod'), slowEmaPeriod: pick('slowEmaPeriod'), atrPeriod: pick('atrPeriod'),
            slopeLookback: pick('slopeLookback'), minNormSlope: pick('minNormSlope'), decelRatio: pick('decelRatio'),
        };
        const isInt = (v: any, min: number, max = Infinity) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
        const bad: string[] = [];
        if (!isInt(minutes, 1, MAX_CANDLE_MINUTES)) bad.push(`candleMinutes ${JSON.stringify(minutes)} (whole minutes 1..${MAX_CANDLE_MINUTES})`);
        for (const k of ['fastEmaPeriod', 'slowEmaPeriod', 'atrPeriod', 'slopeLookback'] as const) if (!isInt(cfg[k], 1)) bad.push(`${k} ${JSON.stringify(cfg[k])} (whole number >= 1)`);
        if (isInt(cfg.fastEmaPeriod, 1) && isInt(cfg.slowEmaPeriod, 1) && cfg.fastEmaPeriod >= cfg.slowEmaPeriod) bad.push(`fastEmaPeriod ${cfg.fastEmaPeriod} must be below slowEmaPeriod ${cfg.slowEmaPeriod}`);
        if (!(typeof cfg.minNormSlope === 'number' && Number.isFinite(cfg.minNormSlope) && cfg.minNormSlope > 0)) bad.push(`minNormSlope ${JSON.stringify(cfg.minNormSlope)} (number > 0)`);
        if (!(typeof cfg.decelRatio === 'number' && Number.isFinite(cfg.decelRatio) && cfg.decelRatio > 0 && cfg.decelRatio <= 1)) bad.push(`decelRatio ${JSON.stringify(cfg.decelRatio)} (number in (0, 1])`);
        if (bad.length > 0) {
            const shown = bad.join('; ');
            if (this.invalidAlerted !== shown) {
                this.invalidAlerted = shown;
                Log.log(`[${this.logTag}] ALERT: invalid config - not trading: ${shown}`);
            }
            return null;
        }
        return { minutes, cfg };
    }

    private newDay(today: string): void {
        this.tradingDay = today;
        this.handledCandle = null;
    }

    // The first tick of a new candle takes up the one that just closed; the day's candles come from the candle service.
    protected async onNiftyTick(quote: NiftyQuote): Promise<void> {
        const today = localDayKey();
        if (this.tradingDay !== today) this.newDay(today);
        const ltt = Number(quote.ltt);
        const ltp = Number(quote.ltp);
        if (!Number.isFinite(ltt) || !(ltp > 0)) return;
        const sod = this.secondsOfDay(ltt);
        if (sod < SESSION_OPEN_SECONDS || sod >= SESSION_CLOSE_SECONDS) return;
        const params = this.params();
        if (!params) return;
        const length = params.minutes * 60;
        const open = sessionOpenOf(ltt);
        const forming = ltt - (ltt - open) % length;
        const start = forming - length;
        const id = `${params.minutes}:${start}`;
        if (start < open || this.handledCandle === id) return;
        this.handledCandle = id; // synchronous: later ticks must not take the same candle up again
        const late = ltt - forming;
        const label = `${new Date(start * 1000).toTimeString().slice(0, 5)}-${new Date(forming * 1000).toTimeString().slice(0, 5)}`;
        if (late > LATE_CANDLE_SECONDS) {
            Log.log(`[${this.logTag}] candle ${label} -> no signal: closed ${late}s ago (more than ${LATE_CANDLE_SECONDS}s) - not acted on late`);
            return;
        }
        let candles: ServiceCandle[];
        try {
            candles = await this.candleSource.getClosedCandles('NIFTY', params.minutes, start, CANDLE_WAIT_MS);
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: candle ${label} -> no signal: the candle service could not be read (${e?.message ?? e})`);
            return;
        }
        if (!this.enabled || this.handledCandle !== id) return; // disabled or a newer candle while waiting
        await this.onCandleClosed(candles, start, label, params.cfg, ltp);
    }

    // CE held = LONG, PE held = SHORT, none = flat. Looks at every active leg (a resting entry counts: no second entry while one is pending).
    private position(): EmaCrossoverState['inPosition'] {
        const active = this.legs().filter((l) => this.isActive(l));
        if (active.some((l) => l.tsym.endsWith('CE'))) return 'LONG';
        if (active.some((l) => l.tsym.endsWith('PE'))) return 'SHORT';
        return null;
    }

    private async onCandleClosed(all: ServiceCandle[], start: number, label: string, cfg: EmaCrossoverConfig, niftyLtp: number): Promise<void> {
        const today = localDayKey();
        const last = all[all.length - 1];
        const head = `candle ${label} closed: C ${last?.start === start ? last.close : 'n/a'}`;
        const skip = (why: string) => Log.log(`[${this.logTag}] ${head} -> no signal: ${why}`);
        if (!last || last.start !== start || !last.complete) return skip('the candle service has no complete candle for it');
        // Contiguous, complete candles of today up to this one: a hole would distort the EMA / ATR.
        const length = (all.length > 1 ? last.start - all[all.length - 2].start : 0);
        const gaps = all.some((c, i) => !c.complete || (i > 0 && c.start - all[i - 1].start !== length));
        if (gaps) return skip('today\'s candles have a missing or incomplete one - indicators not trusted');
        const needed = Math.max(cfg.slowEmaPeriod, cfg.atrPeriod) + cfg.slopeLookback;
        if (all.length < needed) return skip(`warming up ${all.length}/${needed} candles`);

        const candles: Candle[] = all.map((c) => ({ timestamp: new Date(c.start * 1000).toISOString(), open: c.open, high: c.high, low: c.low, close: c.close }));
        const series = buildSeries(candles, cfg);
        const state: EmaCrossoverState = { inPosition: this.position() };
        const sig = evaluateNiftyEmaSlope(candles, series, state, cfg);
        const i = candles.length - 1;
        const full = `${head} | EMA${cfg.fastEmaPeriod} ${series.emaFast[i].toFixed(2)} EMA${cfg.slowEmaPeriod} ${series.emaSlow[i].toFixed(2)} ATR ${series.atr[i].toFixed(2)} | slope ${sig.normSlope.toFixed(3)} | position ${state.inPosition ?? 'flat'} -> ${sig.action} (${sig.reason})`;

        if (isBeforeEntryStart() && sig.action !== 'TIGHTEN_OR_EXIT') return Log.log(`[${this.logTag}] ${full} - before settings.entryStartTime ${entryStartTime()}, not acted on`);

        if (sig.action === 'TIGHTEN_OR_EXIT') {
            Log.log(`[${this.logTag}] ${full} - closing the position`);
            for (const leg of this.legs()) if (leg.status === 'filled' && leg.soldQty < leg.filledQty) await this.closeLeg(leg, `${sig.reason} (${label})`);
            return;
        }
        if (sig.action !== 'ENTER_LONG' && sig.action !== 'ENTER_SHORT') return Log.log(`[${this.logTag}] ${full}`);

        const right = sig.action === 'ENTER_LONG' ? 'CE' : 'PE';
        const lastEntry = String((this.cfg() as any).lastEntryTime ?? '15:00');
        if (isPastTime(lastEntry, '15:00')) return skip(`${right} signal but past lastEntryTime ${lastEntry}`);
        if (this.isRunning()) return skip(`${right} signal but a trade is still open`);
        const key = `${today} ${start}`;
        if (this.cycleStarted(key)) return skip(`${right} signal but this candle was already handled (restart)`);
        if (this.configuredQuantity() === null) { Log.log(`[${this.logTag}] ALERT: ${full} but quantity (${(this.cfg() as any).quantity}) is not a positive multiple of the lot size - not trading`); return; }
        try {
            this.exitRules();
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: ${full} but ${e?.message ?? e} - not trading`);
            return;
        }
        const strike = this.atmStrike(niftyLtp);
        Log.log(`[${this.logTag}] ${full} -> BUY ${right} ${strike}, quantity ${this.configuredQuantity()} per broker`);
        await this.startCycle(key, { index: 'NIFTY', strike, right }, () => 1, undefined);
    }
}
