import Log from '../util/Log';
import { NiftyQuote, OptionQuote } from '../model/model';
import ContractSelection from './ContractSelection';
import MomentumSignal from './MomentumSignal';
import { expiryDayOverrideOf } from '../util/expirySkip';
import { CandleEntryStrategy } from './CandleEntryStrategy';
import { localDayKey } from './dayKey';
import { exitRulesFrom, ExitRules } from './exitRules';

// Derived from RangeBreakoutStrategy. Over the last `periodMinutes` completed minutes of Nifty ticks: open = first tick, close = last tick,
// avg = mean of every tick, high / low = their extremes. close < open with the avg in the bottom 40% of low..high buys the ATM PE;
// close > open with the avg in the top 40% buys the ATM CE (current expiry); the 40% lines are included. Either buy also needs the order-book
// surplus (tbq - tsq: CE at the strike at or above spot, PE at or below it; the larger positive one wins) to favour the same side.
//
// Judged once a minute, on its first tick. The ticks are collected from the first one from 09:15 (or from when the block is enabled), so the
// first possible trade is `periodMinutes` later. One position at a time: once it is sold, a later minute that still (or again) gives a signal
// buys again, up to `maxNumberOfTrades` a day (absent = no limit; an entry that filled nothing is not counted). An entry cancelled with nothing
// filled is followed the same way; one the broker refused (or whose outcome is unknown, or that could not be started) ends the day. The ticks
// are in memory only: a restart, or a hole of 2 or more minutes in them, starts the collection again. No entry from 15:00.
//
// Exit: the block's `target` / `stop` (points or "N%" of the fill; settings.completeStop is not read); EOD close.
// Config: periodMinutes, quantity (per broker, whole lots), target, stop, maxNumberOfTrades, brokers.
const MARKET_OPEN_MINUTE = 9 * 60 + 15;
const LAST_ENTRY_MINUTE = 15 * 60;
const BAND = 0.4; // how near the low / high (share of low..high) the avg must be
const STRIKE_STEP = 50;

const hms = (ms: number) => new Date(ms).toTimeString().slice(0, 8);
const FIRST_START = 'first tick since the process started or the block was enabled';

interface Bar { open: number; close: number; high: number; low: number; sum: number; count: number }

export default class AverageSkewStrategy extends CandleEntryStrategy {
    protected readonly logTag = `AverageSkew:${this.userId}`;
    protected readonly strategyType = 'AverageSkewStrategy';
    private bars = new Map<number, Bar>(); // per epoch minute
    private since: number | null = null; // ms of the first tick of the unbroken collection
    private lastMinute = 0;
    private judgedMinute = 0;
    private restartReason = FIRST_START; // logging only: why the next collection starts
    private closedLogged = ''; // logging only: the day the 15:00 line was written
    private momentum = new MomentumSignal();
    private selection = new ContractSelection(this, this.momentum);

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

    private restartCollection(): void {
        this.bars.clear();
        this.since = null;
    }

    canHandleOptionQuote(quote: OptionQuote): boolean {
        return this.momentum.isTracking(String(quote.token)) || super.canHandleOptionQuote(quote);
    }

    async processOptionQuote(quote: OptionQuote): Promise<void> {
        if (this.momentum.isTracking(String(quote.token))) this.momentum.onTick(quote);
        await super.processOptionQuote(quote);
    }

    reset(): void {
        super.reset();
        this.restartCollection();
        this.restartReason = 'the strategy was reset';
    }

    protected async onNiftyTick(quote: NiftyQuote): Promise<void> {
        const cfg = this.cfg() as any;
        const ltp = Number(quote.ltp);
        const window = Number(cfg.periodMinutes);
        if (!(ltp > 0) || !(window > 0)) return;
        const now = this.now();
        const date = new Date(now);
        const dayMinute = date.getHours() * 60 + date.getMinutes();
        if (dayMinute >= LAST_ENTRY_MINUTE && this.closedLogged !== localDayKey(date)) {
            this.closedLogged = localDayKey(date);
            Log.log(`[${this.logTag}] 15:00 reached - no more entries today`);
        }
        if (dayMinute < MARKET_OPEN_MINUTE || dayMinute >= LAST_ENTRY_MINUTE) return;

        const minute = Math.floor(now / 60_000);
        if (this.since !== null && (minute - this.lastMinute > 2 || minute < this.lastMinute)) {
            this.restartReason = minute < this.lastMinute
                ? 'the clock went back'
                : `no tick for ${minute - this.lastMinute - 1} minutes after ${hms(this.lastMinute * 60_000).slice(0, 5)} (feed gap, or the block was disabled)`;
            this.restartCollection();
        }
        if (this.since === null) {
            this.since = now;
            const first = now + window * 60_000;
            const late = new Date(first).getHours() * 60 + new Date(first).getMinutes() >= LAST_ENTRY_MINUTE;
            Log.log(`[${this.logTag}] collecting ${window} minutes of Nifty ticks from ${hms(now)} (${this.restartReason}); first judged at ${hms(first)}${late ? ' - that is after 15:00, so no entry today' : ''}`);
            this.restartReason = FIRST_START;
        }
        this.lastMinute = minute;
        const bar = this.bars.get(minute);
        this.bars.set(minute, {
            open: bar?.open ?? ltp, close: ltp, high: Math.max(ltp, bar?.high ?? ltp), low: Math.min(ltp, bar?.low ?? ltp),
            sum: (bar?.sum ?? 0) + ltp, count: (bar?.count ?? 0) + 1,
        });
        for (const old of this.bars.keys()) if (old < minute - window) this.bars.delete(old);

        if (now - this.since < window * 60_000 || minute === this.judgedMinute) return;
        this.judgedMinute = minute;

        const done = [...this.bars].filter(([at]) => at < minute).map(([, b]) => b); // insertion order: oldest first
        if (done.length === 0) return;
        const high = Math.max(...done.map((b) => b.high));
        const low = Math.min(...done.map((b) => b.low));
        const diff = done[done.length - 1].close - done[0].open;
        const avg = done.reduce((t, b) => t + b.sum, 0) / done.reduce((t, b) => t + b.count, 0);
        const margin = (high - low) * BAND;
        const right = diff < 0 && avg <= low + margin ? 'PE' : diff > 0 && avg >= high - margin ? 'CE' : null;
        const signal = right ? `signal ${right}`
            : `no signal (${diff < 0 ? 'fell, but avg is above the PE line' : diff > 0 ? 'rose, but avg is below the CE line' : 'close equals open'})`;
        // One line per judged minute, ending in what was done with it.
        const report = (outcome: string) => Log.log(`[${this.logTag}] last ${done.length} min: open ${done[0].open.toFixed(2)}, close ${done[done.length - 1].close.toFixed(2)}, close-open ${diff.toFixed(2)}, avg ${avg.toFixed(2)}, low ${low.toFixed(2)}, high ${high.toFixed(2)}, PE if avg <= ${(low + margin).toFixed(2)}, CE if avg >= ${(high - margin).toFixed(2)} -> ${outcome}`);

        // Recorded above while a position is open too, so the period is ready once it is sold.
        if (this.legs().some((l) => this.isActive(l) || this.entryOpen(l))) { report(`${signal}; position already open - no entry`); return; }
        const today = localDayKey(date);
        const entries = this.state.keys.filter((k) => k.startsWith(`${today} skew `)).length;
        if (entries > 0 && (this.legs().length === 0 || this.legs().some((l) => l.status === 'failed'))) { report(`${signal}; day ended by a failed entry - no entry`); return; }
        // The last entry filled nothing: not a trade. Saved with the keys (once per entry), so a restart keeps the count.
        if (entries > 0 && this.legs().every((l) => l.filledQty === 0)) this.markCycle(`${today} unfilled ${entries}`);
        const trades = entries - this.state.keys.filter((k) => k.startsWith(`${today} unfilled `)).length;
        if (cfg.maxNumberOfTrades !== undefined && !(trades < Number(cfg.maxNumberOfTrades))) { report(`${signal}; max trades reached (${trades} of ${cfg.maxNumberOfTrades}) - no entry`); return; }
        if (!right) { report(signal); return; }

        // Disagreeing or unreadable surplus: no trade; the next minute is judged afresh.
        let book;
        try {
            book = await this.selection.getDirectionBySurplus('NIFTY', ltp, STRIKE_STEP, expiryDayOverrideOf(cfg));
        } catch (e: any) {
            report(`${signal}; surplus unavailable (${e?.message ?? e}) - no entry`);
            return;
        }
        if (book.side !== right) {
            report(`${signal}; surplus CE ${book.ce ?? 'n/a'} PE ${book.pe ?? 'n/a'} favours ${book.side ?? 'none'}: disagrees - no entry`);
            return;
        }
        report(`${signal}; surplus CE ${book.ce ?? 'n/a'} PE ${book.pe ?? 'n/a'} favours ${book.side}: agrees`);
        if (this.configuredQuantity() === null) { Log.log(`[${this.logTag}] ALERT: quantity (${cfg.quantity}) must be a positive multiple of the lot size - not trading`); return; }
        try {
            this.exitRules(); // a missing or invalid target / stop stops here, before any order
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: ${e?.message ?? e} - not trading`);
            return;
        }
        Log.log(`[${this.logTag}] buying the ${right} (trade ${trades + 1}${cfg.maxNumberOfTrades === undefined ? '' : ` of ${cfg.maxNumberOfTrades}`})`);
        const key = `${today} skew ${entries + 1}`;
        this.markCycle(key);
        await this.startCycle(key, { index: 'NIFTY', strike: this.atmStrike(ltp), right }, () => 0, undefined); // no rupee budget: CandleEntryStrategy sizes by `quantity`
    }

    // No buy (or later freeze part) from 15:00.
    protected entryWindowEnded(): boolean {
        const date = new Date(this.now());
        return date.getHours() * 60 + date.getMinutes() >= LAST_ENTRY_MINUTE;
    }
}
