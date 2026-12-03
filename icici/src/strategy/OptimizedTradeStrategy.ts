import moment from 'moment';
import { expiryDayOverrideOf } from '../util/expirySkip';
import Log from '../util/Log';
import { NiftyQuote, OptionQuote } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { roundToTick } from '../util/tick';
import { localDayKey } from './dayKey';
import { investmentForBroker, resolveMaxInvestment } from '../prism/configVocabulary';
import { LimitEntryStrategy, Leg } from './LimitEntryStrategy';
import MomentumSignal from './MomentumSignal';
import { exitDistance, exitRulesFrom, ExitRules } from './exitRules';
import { PCR_WINDOW_POINTS } from '../constants';
import { createStatsBuilder } from '../processes/strategies/niftyStatsBuilder';
import { c2QualityFailure, DEFAULT_BODY_DOMINANCE, DEFAULT_CLOSE_LOCATION, Ohlc } from './HighLowStrategy';

// The rules of scripts/claude/random-strategy-backtest.js, as a live strategy. At every slot (firstSlot, then every slotMinutes, up to lastSlot):
//   1. PCR: OrderClient.getPCR at the Nifty LTP. PCR > 1 gives PE, otherwise CE.
//   2. Order-book surplus: tbq - tsq on the ATM CE (ceil of spot to 50) and ATM PE (floor to 50). The larger positive surplus gives its side.
//      No positive winner gives no side.
//   3. Agreed side: the PCR side must equal the surplus side. Otherwise the slot agrees on nothing.
//   4. Previous slot: the side the previous slot agreed on must be the same side (an unagreed or missed slot resets it).
//   5. Momentum: the Nifty move since the previous slot must be in the agreed direction (CE up, PE down) by at least momentumThreshold points.
//   6. Candle (only when candleDuration is set): the latest completed Nifty candle of candleDuration minutes must be a HighLow-style candle
//      for the agreed side: CE = green (close above open) with body dominance above bodyDominance and close location at or above closeLocation;
//      PE = red with the same body / close-location rules mirrored (the HighLowStrategy c2 quality filter). Candles are built from index ticks.
//   7. Entry: one limit buy per broker, sized from maxInvestment (per broker). One position at a time; a slot while a position is open still
//      updates the previous-slot state but does not enter.
//   8. Exit: target and stopLoss from this block or settings (the backtest used 10 / 10). The exit code is the same as
//      MomentumAtFixedTimeStrategy's: a resting target sell and/or a stop, else the EOD close.
//
// Slot rules: each slot is evaluated once a day (persisted); a slot earlier than this process's start is never fired; a slot more than
// LATE_WINDOW_MINUTES old is missed (and resets the previous-slot state).
//
// Config (config.yml):
//   firstSlot: '09:30'      - first slot of the day (HH:mm)
//   lastSlot: '15:10'       - last slot that may enter (HH:mm)
//   slotMinutes: 1          - minutes between slots (positive whole number)
//   maxInvestment: 50000    - per broker; the lot count is computed at runtime
//   momentumThreshold: 5    - minimum Nifty move (points) since the previous slot, in the agreed direction (0 = any move in that direction)
//   target: 10              - take-profit (points, "N%", or 'none'); overrides settings.target
//   stopLoss: 10            - stop (points, "N%", or 'none'); overrides settings.stopLoss
//   entryTimeoutMinutes: 5  - cancel an unfilled entry after this long
//   index: NIFTY
//   brokers: [kite]
// Not used here: noGainTimeoutMinutes (rejected by config validation), minMovePoints, times, quantity.

export type Side = 'CE' | 'PE';

export interface SlotInput {
    ltp: number;                // Nifty LTP at the slot
    pcr: number | null;         // PCR at the slot, null = unavailable
    ceSurplus: number | null;   // tbq - tsq of the ATM CE, null = no depth
    peSurplus: number | null;   // tbq - tsq of the ATM PE, null = no depth
    prevSide: Side | null;      // side the previous slot agreed on today
    prevPrice: number | null;   // Nifty LTP at the previous slot today
    momentumThreshold: number;  // points
    candleSide?: Side | null;   // candle condition: the side the latest completed candle qualifies for; null = no qualifying candle; undefined = candle condition off
}

// Candle-shape check on the latest completed candle: CE when it passes the HighLow c2 filter for CE (green, body and close location), else PE
// when it passes for PE (red), else no side. Pure; used by the candle condition of decideSlot.
export function candleSideOf(c: Ohlc, bodyDominance: number, closeLocation: number): { side: Side | null; reason: string } {
    const ce = c2QualityFailure(c, 'CE', bodyDominance, closeLocation);
    if (ce === undefined) return { side: 'CE', reason: 'green candle' };
    const pe = c2QualityFailure(c, 'PE', bodyDominance, closeLocation);
    if (pe === undefined) return { side: 'PE', reason: 'red candle' };
    return { side: null, reason: `no qualifying candle (CE: ${ce}; PE: ${pe})` };
}

export interface SlotVerdict {
    agreed: Side | null;        // PCR and surplus agree on this side (before the previous-slot and momentum checks)
    side: Side | null;          // the side to enter, null = no trade
    reason: string;
}

// Pure decision for one slot. Used by OptimizedTradeStrategy and by its unit test.
export function decideSlot(s: SlotInput): SlotVerdict {
    if (s.pcr == null || !Number.isFinite(s.pcr)) return { agreed: null, side: null, reason: 'PCR unavailable' };
    if (s.ceSurplus == null || s.peSurplus == null) return { agreed: null, side: null, reason: 'order-book depth unavailable' };
    const pcrSide: Side = s.pcr > 1 ? 'PE' : 'CE';
    let surplusSide: Side | null = null;
    if (s.ceSurplus > s.peSurplus && s.ceSurplus > 0) surplusSide = 'CE';
    else if (s.peSurplus > s.ceSurplus && s.peSurplus > 0) surplusSide = 'PE';
    if (surplusSide === null) return { agreed: null, side: null, reason: `no positive surplus winner (CE ${s.ceSurplus} / PE ${s.peSurplus})` };
    if (surplusSide !== pcrSide) return { agreed: null, side: null, reason: `PCR ${s.pcr.toFixed(3)} favours ${pcrSide}, surplus favours ${surplusSide}` };
    const agreed = pcrSide;
    if (s.prevSide !== agreed) return { agreed, side: null, reason: `previous slot agreed ${s.prevSide ?? 'nothing'}, not ${agreed}` };
    if (s.prevPrice == null || !(s.prevPrice > 0)) return { agreed, side: null, reason: 'no Nifty price at the previous slot' };
    const move = s.ltp - s.prevPrice;
    const inDirection = agreed === 'CE' ? move : -move;
    if (!(inDirection > 0 && inDirection >= s.momentumThreshold)) {
        return { agreed, side: null, reason: `Nifty move ${move.toFixed(2)} since previous slot is not ${agreed === 'CE' ? 'up' : 'down'} by at least ${s.momentumThreshold}` };
    }
    if (s.candleSide !== undefined && s.candleSide !== agreed) {
        return { agreed, side: null, reason: `latest candle is ${s.candleSide ?? 'not qualifying'}, not ${agreed}` };
    }
    return { agreed, side: agreed, reason: `${agreed} agreed by PCR and surplus, previous slot agreed ${agreed}, Nifty move ${move.toFixed(2)}` };
}

const LATE_WINDOW_MINUTES = 5;
const STRIKE_STEP = 50;
const DEPTH_TIMEOUT_MS = 3000;
const MAX_CANDLE_MINUTES = 375; // the whole 09:15-15:30 session
const SESSION_OPEN_SECONDS = 9 * 3600 + 15 * 60;
const SESSION_CLOSE_SECONDS = 15 * 3600 + 30 * 60;
const PARTIAL_CANDLE_SECONDS = 30; // a first candle whose first tick is later than this into the candle is incomplete: it is not used
const STALE_CANDLE_BUCKETS = 2; // a candle that closed more than this many candle lengths before the slot is not used

// Local seconds since midnight of an epoch-seconds tick (as CandleEntryStrategy.secondsOfDay).
function secondsOfDay(epochSeconds: number): number {
    const d = new Date(epochSeconds * 1000);
    return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

function hhmmToMinutes(raw: unknown): number | null {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(raw));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export default class OptimizedTradeStrategy extends LimitEntryStrategy {
    // When this process came up (a static so a test can move it): slots before it are never fired.
    static processStartedAt = moment();
    protected readonly logTag = `OptimizedTrade:${this.userId}`;
    protected readonly strategyType = 'OptimizedTradeStrategy';
    private tradingDay: string | null = null;
    private seenToday = new Set<string>();
    private momentum = new MomentumSignal();
    // Candle condition (candleDuration): candles on the 09:15 grid, built from index ticks in memory (a restart starts them again).
    private candleBuilder: ReturnType<typeof createStatsBuilder> | null = null;
    private candleMinutes: number | null = null;
    private candleBucketSeconds = 0;
    private candleOrigin = 0;
    private candleFirstChecked = false;
    private candleFirstPartial = false;
    private candleFirstSeen = false;
    private invalidCandleAlerted: string | null = null;
    // The latest completed candle's verdict: start = its epoch seconds (-1 when candleDuration is invalid); side null = not qualifying.
    private candleVerdict: { start: number; side: Side | null; reason: string } | null = null;

    protected index(): 'NIFTY' {
        return 'NIFTY';
    }

    // True while any leg is placing, resting an entry, or still holding unsold quantity: the next slot must not start.
    isRunning(): boolean {
        return this.hasActiveLeg();
    }

    reset(): void {
        super.reset();
        this.seenToday.clear();
        this.setSlotPrice(null);
        this.setSlotSide(null);
        this.candleBuilder = null;
        this.candleVerdict = null;
    }

    // Builds the candles of candleDuration minutes from the index ticks. Absent candleDuration = the candle condition is off.
    // An invalid candleDuration = ALERT (once per value) and no trade (the candle verdict is set to fail). A new length restarts the candles.
    private updateCandle(ltp: number, ltt: number): void {
        const raw = (this.cfg() as any).candleDuration;
        if (raw === undefined || raw === null) {
            this.candleBuilder = null;
            this.candleMinutes = null;
            this.candleVerdict = null;
            return;
        }
        if (!(typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= MAX_CANDLE_MINUTES)) {
            const shown = JSON.stringify(raw);
            if (this.invalidCandleAlerted !== shown) {
                this.invalidCandleAlerted = shown;
                Log.log(`[${this.logTag}] ALERT: candleDuration ${shown} must be a whole number of minutes from 1 to ${MAX_CANDLE_MINUTES} - no trade`);
            }
            this.candleBuilder = null;
            this.candleMinutes = null;
            this.candleVerdict = { start: -1, side: null, reason: `candleDuration ${shown} is invalid` };
            return;
        }
        if (!this.candleBuilder || this.candleMinutes !== raw) {
            const sod = secondsOfDay(ltt);
            this.candleMinutes = raw;
            this.candleBucketSeconds = raw * 60;
            this.candleOrigin = (ltt - sod + SESSION_OPEN_SECONDS) % this.candleBucketSeconds;
            this.candleBuilder = createStatsBuilder(this.candleBucketSeconds, { aligned: true, originSeconds: this.candleOrigin });
            this.candleVerdict = null;
            this.candleFirstChecked = false;
            this.candleFirstPartial = false;
            this.candleFirstSeen = false;
        }
        if (!this.candleFirstChecked) {
            this.candleFirstChecked = true;
            const into = (ltt - this.candleOrigin) % this.candleBucketSeconds;
            this.candleFirstPartial = into > PARTIAL_CANDLE_SECONDS;
        }
        const update = this.candleBuilder!.record(ltp, ltt);
        if (!update) return;
        const partial = this.candleFirstPartial && !this.candleFirstSeen;
        this.candleFirstSeen = true;
        if (partial) {
            Log.log(`[${this.logTag}] first candle started mid-candle after a start - not used for the candle condition`);
            return;
        }
        const c: any = update.newStats; // the candle that just closed
        const { bodyDominance, closeLocation } = this.candleLimits();
        const verdict = candleSideOf(c, bodyDominance, closeLocation);
        this.candleVerdict = { start: Number(c.candleTime), side: verdict.side, reason: verdict.reason };
        const start = new Date(Number(c.candleTime) * 1000).toTimeString().slice(0, 5);
        Log.log(`[${this.logTag}] candle ${start} (${this.candleMinutes}m) closed O ${c.open} H ${c.high} L ${c.low} C ${c.close}: ${verdict.side ?? 'no side'} (${verdict.reason})`);
    }

    // bodyDominance / closeLocation of this block (absent = HighLow's 60 / 70). Out-of-range values are refused by config validation.
    private candleLimits(): { bodyDominance: number; closeLocation: number } {
        const cfg = this.cfg() as any;
        const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : d);
        return { bodyDominance: num(cfg.bodyDominance, DEFAULT_BODY_DOMINANCE), closeLocation: num(cfg.closeLocation, DEFAULT_CLOSE_LOCATION) };
    }

    // Slot times of the day from firstSlot / lastSlot / slotMinutes. An invalid value gives no slots (the block is refused by config validation).
    private slotTimes(): string[] {
        const cfg = this.cfg() as any;
        const first = hhmmToMinutes(cfg.firstSlot);
        const last = hhmmToMinutes(cfg.lastSlot);
        const step = Number(cfg.slotMinutes);
        if (first === null || last === null || !Number.isInteger(step) || step <= 0) return [];
        const out: string[] = [];
        for (let t = first; t <= last; t += step) out.push(`${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`);
        return out;
    }

    private slotMoment(timeStr: string): moment.Moment {
        const [h, m] = timeStr.split(':').map(Number);
        return moment().hour(h).minute(m).second(0);
    }

    protected async onNiftyTick(quote: NiftyQuote): Promise<void> {
        const today = localDayKey();
        if (this.tradingDay !== today) {
            // The first tick after a (re)start keeps the persisted slot state (the state file is per-day). Only a real rollover clears it.
            const rolledOver = this.tradingDay !== null;
            this.tradingDay = today;
            this.seenToday.clear();
            if (rolledOver) { this.setSlotPrice(null); this.setSlotSide(null); this.candleVerdict = null; this.candleBuilder = null; }
        }
        const ltp = Number(quote.ltp);
        const ltt = Number(quote.ltt);
        if (Number.isFinite(ltt) && ltp > 0) {
            const sod = secondsOfDay(ltt);
            if (sod >= SESSION_OPEN_SECONDS && sod < SESSION_CLOSE_SECONDS) this.updateCandle(ltp, ltt);
        }
        const now = moment();
        for (const timeStr of this.slotTimes()) {
            if (this.seenToday.has(timeStr)) continue;
            const slotTime = this.slotMoment(timeStr);
            if (now.isBefore(slotTime)) continue;
            this.seenToday.add(timeStr); // each slot is evaluated once, whether it trades, skips or is too late
            const key = `${today} ${timeStr}`;
            if (this.cycleStarted(key)) { Log.log(`[${this.logTag}] ${timeStr} slot already handled earlier today - skipping (a restart does not redo it)`); continue; }
            this.markCycle(key);
            if (slotTime.isBefore(OptimizedTradeStrategy.processStartedAt)) {
                Log.log(`[${this.logTag}] ${timeStr} slot skipped - process started at ${OptimizedTradeStrategy.processStartedAt.format('HH:mm:ss')}, after it`);
                this.setSlotPrice(null);
                this.setSlotSide(null);
                continue;
            }
            if (now.diff(slotTime, 'minutes') > LATE_WINDOW_MINUTES) {
                Log.log(`[${this.logTag}] Missed ${timeStr} slot (now ${now.format('HH:mm:ss')}) - skipping`);
                this.setSlotPrice(null);
                this.setSlotSide(null);
                continue;
            }
            await this.evaluateSlot(timeStr, key, ltp);
        }
    }

    private async evaluateSlot(timeStr: string, key: string, ltp: number): Promise<void> {
        const cfg = this.cfg() as any;
        const prevPrice = this.getSlotPrice();   // null at the first slot of the day
        const prevSide = this.getSlotSide() as Side | null;
        // This slot's price and side are the reference for the next slot, whether or not this slot trades.
        this.setSlotPrice(ltp > 0 ? ltp : null);

        if (!(ltp > 0)) {
            this.setSlotSide(null);
            Log.log(`[${this.logTag}] ${timeStr}: Nifty LTP unusable (${ltp}) - no trade`);
            return;
        }
        const ceStrike = Math.ceil(ltp / STRIKE_STEP) * STRIKE_STEP;
        const peStrike = Math.floor(ltp / STRIKE_STEP) * STRIKE_STEP;

        let pcr: number | null = null;
        try {
            pcr = await OrderClient.getInstance().getPCR(this.userId, 'NIFTY', ltp, PCR_WINDOW_POINTS);
        } catch (e: any) {
            Log.log(`[${this.logTag}] ${timeStr}: PCR failed (${e?.message ?? e})`);
        }

        let ceSurplus: number | null = null;
        let peSurplus: number | null = null;
        let ceToken: string | null = null;
        let peToken: string | null = null;
        const lookup = (strike: number, right: Side) => OrderClient.getInstance().resolveOptionContract(this.userId, { broker: 'ant', index: 'NIFTY', strike, right, skipNearestExpiryDay: expiryDayOverrideOf(this.cfg()) });
        try {
            const [ce, pe] = await Promise.all([lookup(ceStrike, 'CE'), lookup(peStrike, 'PE')]);
            ceToken = ce.token;
            peToken = pe.token;
            const depth = await this.momentum.readDepth(this, [ce.token, pe.token], 'NFO', DEPTH_TIMEOUT_MS);
            if (depth) {
                const ceD = depth.get(ce.token)!;
                const peD = depth.get(pe.token)!;
                ceSurplus = ceD.tbq - ceD.tsq;
                peSurplus = peD.tbq - peD.tsq;
            }
        } catch (e: any) {
            Log.log(`[${this.logTag}] ${timeStr}: contract / depth read failed (${e?.message ?? e})`);
        }

        // Candle condition: off when candleDuration is absent (undefined); otherwise the latest completed candle must qualify, and be recent.
        let candleSide: Side | null | undefined = undefined;
        let candleText = '';
        if (cfg.candleDuration !== undefined && cfg.candleDuration !== null) {
            const v = this.candleVerdict;
            if (!v) { candleSide = null; candleText = 'no completed candle yet'; }
            else if (v.start < 0) { candleSide = null; candleText = v.reason; }
            else if (moment().unix() - (v.start + this.candleBucketSeconds) > STALE_CANDLE_BUCKETS * this.candleBucketSeconds) {
                candleSide = null; candleText = 'latest completed candle is stale';
            } else { candleSide = v.side; candleText = v.reason; }
        }

        const verdict = decideSlot({
            ltp, pcr, ceSurplus, peSurplus, prevSide, prevPrice, momentumThreshold: Number(cfg.momentumThreshold), candleSide,
        });
        this.setSlotSide(verdict.agreed);
        const pcrText = pcr == null ? 'n/a' : pcr.toFixed(3);
        const candleLog = candleSide === undefined ? '' : `, candle ${candleSide ?? 'none'} (${candleText})`;
        Log.log(`[${this.logTag}] ${timeStr}: Nifty ${ltp}, PCR ${pcrText}, CE ${ceStrike} surplus ${ceSurplus ?? 'n/a'}, PE ${peStrike} surplus ${peSurplus ?? 'n/a'}, previous slot ${prevSide ?? 'none'} @ ${prevPrice ?? 'none'}${candleLog} -> ${verdict.side ?? 'no trade'}: ${verdict.reason}`);
        if (verdict.side === null) return;
        if (this.isRunning()) { Log.log(`[${this.logTag}] ${timeStr} slot: previous slot's position already running - skipping`); return; }

        if (!(resolveMaxInvestment(cfg) > 0)) {
            Log.log(`[${this.logTag}] ALERT: ${timeStr}: maxInvestment (${cfg.maxInvestment}) invalid - not trading`);
            return;
        }
        try {
            this.exitRules(); // a missing or invalid target/stopLoss stops the slot here, before any order
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: ${timeStr}: ${e?.message ?? e} - not trading`);
            return;
        }
        if (!ceToken || !peToken) return;
        const strike = verdict.side === 'CE' ? ceStrike : peStrike;
        await this.startCycle(key, { index: 'NIFTY', strike, right: verdict.side }, (b) => investmentForBroker(cfg, b), undefined);
    }

    // Option ticks: depth ticks for the order-book read go to MomentumSignal; leg ticks go to the target logic in LimitEntryStrategy.
    canHandleOptionQuote(quote: OptionQuote): boolean {
        return this.momentum.isTracking(String(quote.token)) || super.canHandleOptionQuote(quote);
    }

    async processOptionQuote(quote: OptionQuote): Promise<void> {
        if (this.momentum.isTracking(String(quote.token))) {
            this.momentum.onTick(quote);
            return;
        }
        await super.processOptionQuote(quote);
    }

    // target / stopLoss from this block, else the global settings. Throws when either is absent or invalid.
    private exitRules(): ExitRules {
        return exitRulesFrom(this.setting('target'), this.setting('stopLoss'), this.logTag);
    }

    // Absolute target and stop prices for a leg whose average fill is `avg`. Throws when the stop would not be above zero.
    private exitFor(avg: number): { targetDist: number | null; target: number | null; stop: number | undefined } {
        const rules = this.exitRules();
        const targetDist = rules.target ? exitDistance(rules.target, avg) : null;
        const stopDist = rules.stop ? exitDistance(rules.stop, avg) : null;
        if (stopDist !== null && avg - stopDist <= 0) throw new Error(`stopLoss of ${stopDist} points is not below zero for a fill of ${avg}`);
        return {
            targetDist,
            target: targetDist === null ? null : roundToTick(avg + targetDist),
            stop: stopDist === null ? undefined : Math.max(roundToTick(avg - stopDist), 0.05),
        };
    }

    // The exit a freshly filled leg gets: target and stop together (protectLeg), a resting target sell alone, a tick-watched stop alone,
    // or nothing (the EOD close is the only exit).
    protected async placeExit(leg: Leg): Promise<void> {
        const avg = this.avgPrice(leg);
        const ex = this.exitFor(avg);
        if (ex.target !== null && ex.stop !== undefined) {
            await this.protectLeg(leg, ex.target, ex.stop);
            return;
        }
        if (ex.target !== null) {
            await OrderClient.getInstance().brokerPlaceLimitSellBare(this.userId, {
                broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: leg.filledQty, price: ex.target, exchange: leg.exchange,
            });
            leg.exit = 'resting';
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: bought ${leg.filledQty} @ avg ${avg.toFixed(2)} - resting sell @ ${ex.target} (no stop)`);
            return;
        }
        if (ex.stop !== undefined) {
            leg.stop = ex.stop;
            this.save();
            this.armSelfStop(leg);
            leg.exit = 'self';
            Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: bought ${leg.filledQty} @ avg ${avg.toFixed(2)} - no target, stop ${ex.stop} watched on ticks`);
            return;
        }
        leg.exit = 'none';
        this.save();
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: bought ${leg.filledQty} @ avg ${avg.toFixed(2)} - no target and no stop: left to the EOD close`);
    }

    // A later partial fill is covered the way the exit was placed (see MomentumAtFixedTimeStrategy.topUpExit).
    protected async topUpExit(leg: Leg, delta: number): Promise<void> {
        if (leg.exit === 'exitMonitor' || leg.exit === 'none') return;
        const ex = this.exitFor(this.avgPrice(leg));
        if (leg.exit === 'target') { if (ex.targetDist !== null) await this.topUpTargetSell(leg, ex.targetDist); return; }
        if (leg.exit === 'gtt') {
            await OrderClient.getInstance().cancelProtection(this.userId, { broker: leg.broker as any, tradingSymbol: leg.tsym });
            leg.exit = undefined;
            leg.exitQty = 0;
            await this.placeExit(leg);
            return;
        }
        if (ex.target === null) return; // stop-only: the tick stop applies to the whole leg (leg.stop), nothing rests at the broker
        await OrderClient.getInstance().brokerPlaceLimitSellBare(this.userId, {
            broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: delta, price: ex.target, exchange: leg.exchange,
        });
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: extra resting sell ${delta} @ ${ex.target} for the later fill`);
    }
}
