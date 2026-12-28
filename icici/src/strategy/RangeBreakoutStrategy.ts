import Log from '../util/Log';
import { NiftyQuote } from '../model/model';
import { investmentForBroker, resolveMaxInvestment } from '../prism/configVocabulary';
import { LimitEntryStrategy, Leg } from './LimitEntryStrategy';
import { CandleEntryStrategy } from './CandleEntryStrategy';
import { localDayKey } from './dayKey';
import { exitRulesFrom, ExitRules } from './exitRules';

// Trades a break of the rolling Nifty range: the high / low of the last `rangeMinutes` completed minutes. A tick above the high buys the ATM CE,
// below the low the ATM PE (current expiry); inside the range (high and low included) nothing happens, and
// nothing is bought unless the range is wider than `rangeWidth` Nifty points (absent = no filter).
//
// The range is collected from the first tick from 09:15 (or from when the block is enabled), so the first possible trade is `rangeMinutes` later.
// One position at a time: once it is sold, the next tick outside the range of the minutes before that moment buys again, up to `maxNumberOfTrades`
// a day (absent = no limit; an entry that filled nothing is not counted). An entry cancelled with nothing filled is followed the same way; one the broker refused (or whose outcome is unknown, or
// that could not be started) ends the day, so it is not repeated on every tick. The range is in memory only: a restart, or a hole of 2 or more
// minutes in the ticks, starts the collection again. No entry from 15:00.
//
// `maxStops` (absent or 0 = no limit): once that many of the day's trades have exited by stop loss, no further entry that day. A trade counts once,
// whatever the number of brokers or order parts, and is saved with the cycle keys, so it survives a restart. A stop is a leg sold out below (or, price
// unknown, at) its fill after the tick stop fired, or sold below its fill by the broker-side protection (GTT / exitMonitor).
//
// Exit: the block's `target` / `stop` (points or "N%" of the fill; settings.completeStop is not read); EOD close. No max-profit limit
// (NO_MAX_PROFIT_TYPES): settings.combinedMaxProfit still counts it.
// Config: rangeMinutes, maxInvestment (per broker), target, stop, maxNumberOfTrades, maxStops, rangeWidth, brokers.
const MARKET_OPEN_MINUTE = 9 * 60 + 15;
const LAST_ENTRY_MINUTE = 15 * 60;

export default class RangeBreakoutStrategy extends CandleEntryStrategy {
    protected readonly logTag = `RangeBreakout:${this.userId}`;
    protected readonly strategyType = 'RangeBreakoutStrategy';
    private bars = new Map<number, { high: number; low: number }>(); // per epoch minute
    private since: number | null = null; // ms of the first tick of the unbroken collection
    private lastMinute = 0;
    private blockedLogged = ''; // day the maxStops block was logged (log throttle only)

    constructor(userId?: string) {
        super(userId);
        this.warnLegacyExitKeys();
    }

    // The stop is the block's `stop` key.
    protected exitRules(): ExitRules {
        const cfg = this.cfg() as any;
        return exitRulesFrom(cfg.target, cfg.stop, this.logTag);
    }

    protected now(): number {
        return Date.now();
    }

    // Today's entries so far; each is one cycle key, which also numbers the trade.
    private entriesOn(day: string): number {
        return this.state.keys.filter((k) => k.startsWith(`${day} range `)).length;
    }

    // Remembers (saved) that the tick stop fired on the current trade: the sell fill that follows does not say why it was sold.
    protected async closeLeg(leg: Leg, why: string): Promise<void> {
        if (why === 'stop loss' && leg.status === 'filled' && !this.adopted(leg)) {
            const day = localDayKey(new Date(this.now()));
            this.markCycle(`${day} stophit ${this.entriesOn(day)}`);
        }
        await super.closeLeg(leg, why);
    }

    // A position carried from an earlier day is not one of today's trades.
    private adopted(leg: Leg): boolean {
        return Object.entries(this.state.legs).some(([key, l]) => l === leg && key.startsWith('adopted:'));
    }

    // Counts the current trade as stopped once one of its legs is sold out by a stop. Run before any new entry, which replaces the legs.
    private countStop(day: string): void {
        const entries = this.entriesOn(day);
        const key = `${day} stop ${entries}`;
        if (entries === 0 || this.state.keys.includes(key)) return;
        const tickStop = this.state.keys.includes(`${day} stophit ${entries}`);
        const leg = this.legs().find((l) => {
            if (this.adopted(l) || l.status !== 'closed' || !(l.filledQty > 0) || l.soldQty < l.filledQty) return false;
            const change = l.soldValue / l.soldQty - l.boughtValue / l.filledQty;
            if (tickStop) return change <= 0;
            return (l.exit === 'gtt' || l.exit === 'exitMonitor') && !l.closing && change < 0;
        });
        if (!leg) return;
        this.markCycle(key);
        const stops = this.state.keys.filter((k) => k.startsWith(`${day} stop `)).length;
        Log.log(`[${this.logTag}] stop loss ${stops} of the day counted (trade ${entries}, ${leg.broker} ${leg.tsym})`);
    }

    // Sized from the rupee budget, not from the candle strategies' fixed quantity.
    protected sizeOrder(budget: number, price: number, index: 'NIFTY' | 'SENSEX'): number {
        return LimitEntryStrategy.prototype['sizeOrder'].call(this, budget, price, index);
    }

    private restartCollection(): void {
        this.bars.clear();
        this.since = null;
    }

    reset(): void {
        super.reset();
        this.restartCollection();
    }

    protected async onNiftyTick(quote: NiftyQuote): Promise<void> {
        const cfg = this.cfg() as any;
        const ltp = Number(quote.ltp);
        this.countStop(localDayKey(new Date(this.now())));
        const window = Number(cfg.rangeMinutes);
        if (!(ltp > 0) || !(window > 0)) return;
        const now = this.now();
        const date = new Date(now);
        const dayMinute = date.getHours() * 60 + date.getMinutes();
        if (dayMinute < MARKET_OPEN_MINUTE || dayMinute >= LAST_ENTRY_MINUTE) return;

        const minute = Math.floor(now / 60_000);
        if (this.since !== null && (minute - this.lastMinute > 2 || minute < this.lastMinute)) this.restartCollection();
        if (this.since === null) this.since = now;
        this.lastMinute = minute;
        const bar = this.bars.get(minute);
        this.bars.set(minute, { high: Math.max(ltp, bar?.high ?? ltp), low: Math.min(ltp, bar?.low ?? ltp) });
        for (const old of this.bars.keys()) if (old < minute - window) this.bars.delete(old);

        if (now - this.since < window * 60_000) return;

        // Recorded above while a position is open too, so the range is ready the moment it is sold.
        if (this.legs().some((l) => this.isActive(l) || this.entryOpen(l))) return;
        const today = localDayKey(date);
        const entries = this.entriesOn(today);
        if (entries > 0 && (this.legs().length === 0 || this.legs().some((l) => l.status === 'failed'))) return;
        // The last entry filled nothing: not a trade. Saved with the keys (once per entry), so a restart keeps the count.
        if (entries > 0 && this.legs().every((l) => l.filledQty === 0)) this.markCycle(`${today} unfilled ${entries}`);
        const trades = entries - this.state.keys.filter((k) => k.startsWith(`${today} unfilled `)).length;
        if (cfg.maxNumberOfTrades !== undefined && !(trades < Number(cfg.maxNumberOfTrades))) return;
        const maxStops = Number(cfg.maxStops);
        if (maxStops > 0 && this.state.keys.filter((k) => k.startsWith(`${today} stop `)).length >= maxStops) {
            if (this.blockedLogged !== today) Log.log(`[${this.logTag}] maxStops ${maxStops} reached - no further entry today`);
            this.blockedLogged = today;
            return;
        }
        const done = [...this.bars].filter(([at]) => at < minute).map(([, b]) => b);
        if (done.length === 0) return;
        const high = Math.max(...done.map((b) => b.high));
        const low = Math.min(...done.map((b) => b.low));
        if (cfg.rangeWidth !== undefined && !(high - low > Number(cfg.rangeWidth))) return; // too narrow: keep watching as the range rolls
        const right = ltp > high ? 'CE' : ltp < low ? 'PE' : null;
        if (!right) return;

        if (!(resolveMaxInvestment(cfg) > 0)) { Log.log(`[${this.logTag}] ALERT: maxInvestment (${cfg.maxInvestment}) invalid - not trading`); return; }
        try {
            this.exitRules(); // a missing or invalid target / stop stops here, before any order
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: ${e?.message ?? e} - not trading`);
            return;
        }
        Log.log(`[${this.logTag}] Nifty ${ltp} ${right === 'CE' ? `above ${high}` : `below ${low}`} (last ${window} minutes ${low} - ${high}) - buying the ${right}`);
        const key = `${today} range ${entries + 1}`;
        this.markCycle(key);
        await this.startCycle(key, { index: 'NIFTY', strike: this.atmStrike(ltp), right }, (b) => investmentForBroker(cfg, b), undefined);
    }

    // No buy (or later freeze part) from 15:00.
    protected entryWindowEnded(): boolean {
        const date = new Date(this.now());
        return date.getHours() * 60 + date.getMinutes() >= LAST_ENTRY_MINUTE;
    }
}
