import Log from '../util/Log';
import { NiftyQuote, OptionQuote, SensexQuote } from '../model/model';
import OrderClient from '../processes/strategies/OrderClient';
import { roundToTick } from '../util/tick';
import { localDayKey } from './dayKey';
import { isPastEodClose } from '../util/eodClose';
import { investmentForBroker } from '../prism/configVocabulary';
import { configuredBrokersOf, normalizeBrokerName } from '../util/brokerName';
import { expiryDayOverrideOf } from '../util/expirySkip';
import { isGlobalMaxProfitLatched } from './globalMaxProfitLatch';
import { unwatchTokenOnSource } from '../processes/strategies/tokenRouter';
import { LimitEntryStrategy, Leg } from './LimitEntryStrategy';
import MomentumSignal from './MomentumSignal';
import ContractSelection from './ContractSelection';
import { MOCK_BROKER } from '../constants';
import { exitDistance, exitRulesFrom, ExitRules } from './exitRules';
import { ExBroker, ExPending, ExState, MAX_ENTRY_RETRIES, PENDING_MAX_AGE_MS, Right, atmStrike, classifyExit, drifted, nextAfterExit, opposite } from './expiryCycle';

// Buys one option side of the block's index (NIFTY or SENSEX) once the block is enabled and inside the TimeWindow (10:00-15:00, Strategy.isTimeInRange) and keeps cycling it. Pure rules: expiryCycle.ts.
//
// Per broker (independent: each broker has its own cycle, leg, pending entry and retry count; `startCycle(..., [broker])`):
//   1. First entry as soon as the strategy is enabled and the TimeWindow is open: the ATM option (nearest expiry, also on its own expiry day) of the side PCR and the order-book surplus BOTH favour (it waits until they agree), ONE limit buy at the
//      central order price (best bid), quantity from maxInvestment (per broker; maxInvestmentByBroker overrides one broker). Target and stop in option points from the fill.
//   2. Target hit: the position is sold at the target, and the SAME contract is bought again with a limit at the ORIGINAL bought price.
//   3. Stop hit (LTP at entry - completeStop): the leg is sold only when PCR and the order-book surplus BOTH point to the OPPOSITE right; otherwise it
//      is held and checked again. The sell is a limit at the stop price (at the LTP when already below it), resting until filled (order/stopSell.ts).
//      The broker-side protection sits at entry - 2 x completeStop and sells regardless of the signal. After either, the OPPOSITE right is bought
//      (fresh ATM, best bid) only once both signals point to it; until then the buy waits (to the end of the TimeWindow).
//   4. Drift: while ANY buy (the first entry or a re-buy) is unfilled and the option's LTP is more than `driftPoints` above its limit price, the order is
//      cancelled and the OPPOSITE right is bought (fresh ATM). A buy that has partly filled is not flipped: what filled is protected normally.
//   5. A close that is neither target nor stop (end of day, a manual sell) ends it on that broker. Nothing is bought after the end-of-day close.
//   6. Every buy (first, re-buy, opposite, drift flip) is placed only inside the TimeWindow; a pending buy waits for it (runPending).
//   7. entryEndTime ('HH:mm', optional, block only): from then on no buy of any kind, a pending one is dropped and a resting one cancelled (what had
//      filled keeps its exits). It can only shorten the TimeWindow. Bypassed in mock mode, like the TimeWindow.
//   8. maxProfitableTrades (optional): per broker per day, no new buy once profitable minus losing closed trades reaches it (as GammaBurst). -1, 0 or
//      absent = no count limit (the max-profit latch still applies; there is no maxLoss rule in this strategy).
// Every new buy first checks the global max-profit latch of (this strategy, that broker); the order process also refuses a latched buy.
//
// Config: right (CE|PE; required by the validator, not used to pick a side), maxInvestment, target, completeStop (points or "N%"; both required, not none; block or settings), driftPoints (option points),
// brokers, index (NIFTY, the default, or SENSEX). A NIFTY block is driven by NIFTY ticks and steps strikes by 50; a SENSEX block is driven by SENSEX
// ticks (processSensexQuote), steps strikes by 100 and trades BFO options. entryTimeoutMinutes (block or settings) cancels an unfilled buy; the cycle then retries the same buy up to twice.
const SIGNAL_CHECK_MS = 15_000; // how often a leg past its stop (or a waiting opposite buy) re-reads PCR and the order book
const HARD_STOP_MULTIPLE = 2;
const ADOPT_CHECK_MS = 60_000; // how often an unknown-outcome entry is looked for at the broker

export default class ExpiryStrategy extends LimitEntryStrategy {
    protected readonly logTag = `Expiry:${this.userId}`;
    protected readonly strategyType = 'ExpiryStrategy';
    private underlyingLtp = 0; // spot of this block's index (NIFTY or SENSEX)
    private placingNext = false;
    private unknownAlerted = ''; // cycle key whose unknown-outcome entry was already alerted (log throttle only)
    private drifting = new Set<string>(); // brokers whose drift cancel is in flight (decideCycleEnd must not see the half-way state)
    private driftWarned = false;
    private momentum = new MomentumSignal();
    private selection = new ContractSelection(this, this.momentum);
    private signalAt = new Map<string, number>(); // `stop:<broker>` / `buy:<broker>` -> last signal read
    private signalBusy = new Set<string>();
    private lastHeld = new Map<string, string>(); // broker -> last 'held' log line (log only on change)
    private lastWaiting = new Map<string, string>(); // broker -> last 'waiting for signal' log line (log only on change; in memory only)

    reset(): void {
        super.reset();
        this.driftWarned = false;
    }

    protected index(): 'NIFTY' | 'SENSEX' {
        return (this.cfg() as any).index === 'SENSEX' ? 'SENSEX' : 'NIFTY';
    }

    // Strike step of the block's index: NIFTY 50, SENSEX 100.
    private strikeStep(): number {
        return this.index() === 'SENSEX' ? 100 : 50;
    }

    // NIFTY ticks drive a NIFTY block only; SENSEX ticks drive a SENSEX block only (the other feed is ignored).
    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        if (this.index() !== 'NIFTY') return;
        return super.processNiftyQuote(quote);
    }

    async processSensexQuote(quote: SensexQuote): Promise<void> {
        if (this.index() !== 'SENSEX') return;
        // The shared tick handler (LimitEntryStrategy.processNiftyQuote) reads only quote.ltp, the same for both indexes.
        return super.processNiftyQuote(quote as unknown as NiftyQuote);
    }

    // The expiring contract is traded on its own expiry day (the global skipNearestExpiryOnExpiryDay would move it to next week).
    protected skipNearestExpiryDay(): boolean | undefined {
        return expiryDayOverrideOf(this.cfg()) ?? false;
    }

    private exState(): ExState {
        if (!this.state.ex || !this.state.ex.brokers) this.state.ex = { brokers: {} };
        return this.state.ex;
    }

    private bs(broker: string): ExBroker {
        const ex = this.exState();
        if (!ex.brokers[broker]) ex.brokers[broker] = {};
        return ex.brokers[broker];
    }

    private driftPoints(): number | null {
        const n = Number((this.cfg() as any).driftPoints);
        return Number.isFinite(n) && n > 0 ? n : null;
    }

    protected entryWindowEnded(): boolean {
        if (MOCK_BROKER) return false;
        const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String((this.cfg() as any).entryEndTime ?? ''));
        if (!m) return false;
        const now = new Date();
        return now.getHours() * 60 + now.getMinutes() >= Number(m[1]) * 60 + Number(m[2]);
    }

    private legBusy(broker: string): boolean {
        const leg = this.state.legs[broker];
        return !!leg && (this.isActive(leg) || this.entryOpen(leg));
    }

    private cycleKey(broker: string, seq: number): string {
        return `${localDayKey()} EX-${broker}-${seq}`;
    }

    // ---- exits (target AND stop, from this block or settings; same rules as the other limit-entry strategies) ----

    protected exitRules(): ExitRules {
        return exitRulesFrom(this.setting('target'), this.setting('completeStop'), this.logTag);
    }

    private exitFor(avg: number): { target: number; stop: number } {
        const rules = this.exitRules();
        if (!rules.target || !rules.stop) throw new Error('target and completeStop must both be set (not none) for this strategy');
        const target = roundToTick(avg + exitDistance(rules.target, avg));
        const stopDist = exitDistance(rules.stop, avg);
        if (avg - stopDist <= 0) throw new Error(`completeStop of ${stopDist} points is not below zero for a fill of ${avg}`);
        return { target, stop: Math.max(roundToTick(avg - stopDist), 0.05) };
    }

    // The price of the broker-side protection: HARD_STOP_MULTIPLE x the stop distance below the average. `stop` is exitFor's (the signal stop).
    private hardStop(avg: number): number {
        return Math.max(roundToTick(avg - HARD_STOP_MULTIPLE * (avg - this.exitFor(avg).stop)), 0.05);
    }

    private dueForSignal(key: string): boolean {
        if (this.signalBusy.has(key) || Date.now() - (this.signalAt.get(key) ?? 0) < SIGNAL_CHECK_MS) return false;
        this.signalAt.set(key, Date.now());
        return true;
    }

    // The right that PCR and the order-book surplus (tbq - tsq) both favour now; null = they disagree or either is unavailable.
    private async readSignal(): Promise<{ side: Right | null; text: string; pcrSide?: Right | null; bookSide?: Right | null; pcr?: unknown; ce?: unknown; pe?: unknown }> {
        const spot = this.underlyingLtp, step = this.strikeStep(), index = this.index();
        if (!(spot > 0)) return { side: null, text: 'no spot yet' };
        try {
            const pcr = await this.selection.getDirectionByPcr(index, spot);
            const book = await this.selection.getDirectionBySurplus(index, spot, step, this.skipNearestExpiryDay());
            return { side: pcr.side === book.side ? book.side : null, pcrSide: pcr.side, bookSide: book.side, pcr: pcr.pcr, ce: book.ce, pe: book.pe, text: `PCR ${pcr.pcr ?? 'n/a'}, surplus CE ${book.ce ?? 'n/a'} PE ${book.pe ?? 'n/a'}` };
        } catch (e: any) {
            return { side: null, text: `signal unavailable (${e?.message ?? e})` };
        }
    }

    // One line per change while a buy waits for the signals to agree: each signal's own side, so a disagreement is visible.
    private logWaiting(broker: string, sig: { side: Right | null; text: string; pcrSide?: Right | null; bookSide?: Right | null; pcr?: unknown; ce?: unknown; pe?: unknown }, wanted?: Right): void {
        const line = sig.pcrSide !== undefined
            ? `waiting for signal: PCR ${sig.pcr ?? 'n/a'} -> ${sig.pcrSide ?? 'none'}, surplus CE ${sig.ce ?? 'n/a'} PE ${sig.pe ?? 'n/a'} -> ${sig.bookSide ?? 'none'}, agree: ${sig.side ?? 'none'}${wanted && sig.side && sig.side !== wanted ? ` (needs ${wanted})` : ''}`
            : `waiting for signal: ${sig.text}`; // no spot yet / signal unavailable (error text)
        if (this.lastWaiting.get(broker) === line) return;
        this.lastWaiting.set(broker, line);
        Log.log(`[${this.logTag}] ${broker} ${line}`);
    }

    // A held leg at or below its stop: sold only when both signals point to the opposite right. Not awaited by the tick handler - the order-book
    // read is answered by option ticks delivered to this same handler.
    private async checkStop(leg: Leg, ltp: number): Promise<void> {
        const broker = leg.broker, key = `stop:${broker}`;
        const right = this.bs(broker).cycleRight;
        if (!right || !this.dueForSignal(key)) return;
        this.signalBusy.add(key);
        try {
            const sig = await this.readSignal();
            if (this.state.legs[broker] !== leg || leg.status !== 'filled' || leg.closing || leg.stopSell || leg.soldQty >= leg.filledQty) return;
            const stop = this.exitFor(this.avgPrice(leg)).stop;
            if (sig.side !== opposite(right)) {
                const line = `${leg.tsym}: past the stop ${stop} but HELD - signal ${sig.side ?? 'none'}`;
                if (this.lastHeld.get(broker) !== line) Log.log(`[${this.logTag}] ${broker} ${line} (${sig.text}, ltp ${ltp}); hard stop ${this.hardStop(this.avgPrice(leg))}`);
                this.lastHeld.set(broker, line);
                return;
            }
            Log.log(`[${this.logTag}] ${broker} ${leg.tsym}: past the stop ${stop} and the signal is ${sig.side} (${sig.text}) - selling`);
            leg.stop = roundToTick(Math.min(stop, ltp));
            await this.restStop(leg, ltp);
        } finally {
            this.signalBusy.delete(key);
        }
    }

    // The stop is a limit sell at the calculated stop price (average entry - completeStop), never priced from the market (util/calculatedStop.ts).
    protected stopRestsAtPrice(): boolean { return true; }

    // A stop sell already resting for this leg (placed by the order side, or before a reset / re-enable) is taken over as the leg's exit: no
    // target sell or new protection goes over it, and later fills join it (restStop).
    private async takeOverRestingStop(leg: Leg): Promise<boolean> {
        const stops = (await OrderClient.getInstance().getPendingSells(this.userId, leg.broker, leg.tsym)).filter((o) => o.stop);
        if (stops.length === 0) return false;
        const covered = stops.reduce((s, o) => s + Number(o.quantity || 0), 0);
        leg.stop = this.hardStop(this.avgPrice(leg));
        const price = stops[0].price ?? leg.stop;
        leg.stopSell = { price, covered };
        leg.exit = 'self';
        this.save();
        this.armSelfStop(leg);
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: a stop sell of ${covered} @ ${price} is already resting - kept as the exit`);
        return true;
    }

    protected async placeExit(leg: Leg): Promise<void> {
        if (leg.stopSell) { leg.exit = 'self'; return; }
        if (await this.takeOverRestingStop(leg)) return;
        if (await this.takeOverRestingSells(leg)) return;
        const ex = this.exitFor(this.avgPrice(leg));
        await this.protectLeg(leg, ex.target, this.hardStop(this.avgPrice(leg)));
    }

    // Any resting sell of this contract (a target sell placed before a restart, or for a lot adopted from the broker) is the leg's exit: no second
    // protection goes over it. Quantity it does not cover gets its own target sell; the stop is the tick stop at the calculated price.
    private async takeOverRestingSells(leg: Leg): Promise<boolean> {
        const sells = await OrderClient.getInstance().getPendingSells(this.userId, leg.broker, leg.tsym);
        const covered = sells.reduce((s, o) => s + Number(o.quantity || 0), 0);
        if (covered <= 0) return false;
        const ex = this.exitFor(this.avgPrice(leg));
        const unsold = leg.filledQty - leg.soldQty;
        leg.stop = this.hardStop(this.avgPrice(leg));
        this.armSelfStop(leg);
        if (covered < unsold) {
            await OrderClient.getInstance().brokerPlaceLimitSellBare(this.userId, {
                broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: unsold - covered, price: ex.target, exchange: leg.exchange,
            });
        }
        leg.exit = 'self';
        this.save();
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: a resting sell of ${covered} is already there - kept as the exit${covered < unsold ? `, the other ${unsold - covered} sells @ ${ex.target}` : ''}; hard stop ${leg.stop} watched on ticks`);
        return true;
    }

    // An entry whose outcome was unknown (the order call failed without an answer) may have filled at the broker with no fill ever reported, so
    // no leg booked it and nothing protects it (live 2026-12-02 kite: EX-kite-2 PE buy ECONNABORTED at 10:12:40, 195 lots held from 10:17:47, no
    // sell). The broker's position is read: what this user's books hold, or what no user's books hold at all (never another strategy's lots),
    // capped at the entry's size, is booked as this leg's fill at its limit price. The normal exit placement then protects it (placeExit checks the
    // resting sells first). Throttled; keeps looking until the end of the day, since the unseen order may still fill later.
    private adoptChecking = new Set<string>();
    private adoptCheckedAt = new Map<string, number>();
    private async adoptUnknownEntry(leg: Leg): Promise<void> {
        const broker = leg.broker;
        if (this.adoptChecking.has(broker) || Date.now() - (this.adoptCheckedAt.get(broker) ?? 0) < ADOPT_CHECK_MS) return;
        this.adoptChecking.add(broker);
        this.adoptCheckedAt.set(broker, Date.now());
        try {
            const client = OrderClient.getInstance();
            const cancel = await client.cancelRestingLimitBuys(this.userId, { tradingSymbol: leg.tsym, broker: broker as any });
            if (cancel.cancelFailed) return;
            const h = await client.getContractHolders(this.userId, broker, leg.tsym);
            const live = Math.max(0, Number(h?.live) || 0);
            const byUser = h?.byUser ?? {};
            const all = Object.values(byUser).reduce((s, q) => s + (Number(q) > 0 ? Number(q) : 0), 0);
            const mine = Math.max(0, Number(byUser[this.userId]) || 0);
            const qty = Math.min(leg.qty, live, Math.max(mine, live - all));
            if (!(qty > 0) || leg.status !== 'failed' || !leg.entryUnknown || leg.filledQty > 0) return;
            let price = leg.price;
            if (mine > 0) {
                const row = (await client.getOpenTrades(this.userId)).find((t: any) => t.tsym === leg.tsym && (t.broker ?? 'kite') === broker && Number(t.quantity) > 0);
                const p = Number(row?.originalEntryPrice ?? row?.price);
                if (p > 0) price = p;
            }
            // The Buy never reached Mongo (no order id was ever reported): write it as a normal fill first (the later sell, a restart and the
            // end-of-day sync need it). Books only what this user's books lack, so a repeat or a restart books nothing twice. A failure throws to the
            // retry below with the leg untouched.
            const booked = await client.bookAdoptedBuy(this.userId, { broker, tradingSymbol: leg.tsym, token: leg.token, quantity: qty, price });
            if (mine <= 0 && booked.booked > 0 && booked.price > 0) price = booked.price;
            leg.qty = qty;
            leg.price = price;
            leg.filledQty = qty;
            leg.boughtValue = qty * price;
            leg.entryCancelled = true;
            leg.entryUnknown = false;
            leg.status = 'filled';
            // The cycle's end was not decided while its entry was unknown (decideCycleEnd); a decidedKey left by an older state would skip the end of this now-held leg.
            const bs = this.bs(broker);
            if (bs.seq && bs.decidedKey === this.cycleKey(broker, bs.seq)) bs.decidedKey = undefined;
            this.save();
            Log.log(`[${this.logTag}] ALERT: ${broker} ${leg.tsym}: the broker holds ${live} (this user's books ${mine}, all users' ${all}) - the entry whose outcome was unknown did fill; booked ${qty} @ ${price.toFixed(2)} (${booked.booked} written to Mongo), its exit is placed next`);
        } catch (e: any) {
            Log.log(`[${this.logTag}] ${broker} ${leg.tsym}: could not read the broker for the unknown-outcome entry (will retry): ${e?.message ?? e}`);
        } finally {
            this.adoptChecking.delete(broker);
        }
    }

    protected async topUpExit(leg: Leg, delta: number): Promise<void> {
        if (leg.exit === 'none' || await this.takeOverRestingStop(leg)) return;
        if (leg.exit === 'exitMonitor') {
            // Attached again: the watch (off once a stop was hit) is back on and holds the levels of the new average.
            const lv = this.exitFor(this.avgPrice(leg));
            const res = await OrderClient.getInstance().attachProtection(this.userId, { broker: leg.broker as any, tradingSymbol: leg.tsym, targetPrice: lv.target, stopLossPrice: this.hardStop(this.avgPrice(leg)) });
            leg.exit = res.mode;
            return;
        }
        if (leg.exit === 'gtt') {
            await OrderClient.getInstance().cancelProtection(this.userId, { broker: leg.broker as any, tradingSymbol: leg.tsym });
            leg.exit = undefined;
            leg.exitQty = 0;
            await this.placeExit(leg);
            return;
        }
        const ex = this.exitFor(this.avgPrice(leg));
        await OrderClient.getInstance().brokerPlaceLimitSellBare(this.userId, {
            broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: delta, price: ex.target, exchange: leg.exchange,
        });
        leg.stop = this.hardStop(this.avgPrice(leg));
        Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: extra resting sell ${delta} @ ${ex.target} for the later fill, hard stop ${leg.stop}`);
    }

    // ---- option ticks: the drift of an unfilled buy, then the usual tick stop of a held leg ----

    canHandleOptionQuote(quote: OptionQuote): boolean {
        const token = String(quote.token);
        return this.momentum.isTracking(token) || this.legs().some((l) => l.token === token && (this.unfilledBuy(l) || this.held(l))) || super.canHandleOptionQuote(quote);
    }

    private unfilledBuy(leg: Leg): boolean {
        return leg.status === 'resting' && leg.filledQty === 0 && !leg.entryCancelled;
    }

    private held(leg: Leg): boolean {
        return leg.status === 'filled' && leg.soldQty < leg.filledQty;
    }

    async processOptionQuote(quote: OptionQuote): Promise<void> {
        if (this.momentum.isTracking(String(quote.token))) this.momentum.onTick(quote); // may also be a leg's own contract: carry on
        if (!this.enabled) return;
        const ltp = Number(quote.ltp);
        const limit = this.driftPoints();
        if (limit !== null && !this.entryWindowEnded()) { // past the entry end the buy is cancelled by housekeeping, never flipped
            for (const leg of this.legs()) {
                if (leg.token !== String(quote.token) || !this.unfilledBuy(leg) || this.drifting.has(leg.broker)) continue;
                if (drifted(ltp, leg.price, limit)) await this.onDrift(leg, ltp, limit);
            }
        }
        await super.processOptionQuote(quote);
        if (!(ltp > 0) || isPastEodClose()) return;
        for (const leg of this.legs()) {
            if (leg.token !== String(quote.token) || !this.held(leg) || leg.closing || leg.stopSell || !(this.avgPrice(leg) > 0)) continue;
            let stop: number;
            try { stop = this.exitFor(this.avgPrice(leg)).stop; } catch { continue; } // reported by the exit placement
            if (ltp <= stop) void this.checkStop(leg, ltp).catch((e: any) => Log.log(`[${this.logTag}] ${leg.broker} ${leg.tsym}: stop check failed: ${e?.message ?? e}`));
        }
    }

    // The buy is cancelled and the opposite right becomes the broker's pending entry. Only when the cancel really left nothing filled: a partial fill
    // (or a failed cancel, retried on a later tick) never flips.
    private async onDrift(leg: Leg, ltp: number, limit: number): Promise<void> {
        const broker = leg.broker;
        const b = this.bs(broker);
        const right = b.cycleRight;
        if (!right || !b.seq) return;
        this.drifting.add(broker);
        try {
            Log.log(`[${this.logTag}] DRIFT on ${broker} ${leg.tsym}: ltp ${ltp} is more than ${limit} above the unfilled buy @ ${leg.price} - cancelling it`);
            await this.cancelEntry(leg, 'price drifted away');
            if (leg.status !== 'cancelled' || leg.filledQty > 0) return;
            unwatchTokenOnSource('ant', leg.token, this, leg.exchange);
            if (this.entryWindowEnded()) return; // the cancel ran past the entry end: decideCycleEnd closes the cycle
            b.decidedKey = this.cycleKey(broker, b.seq); // this cycle's end is decided here (not the nothing-filled retry)
            b.retries = 0;
            b.pending = { right: opposite(right), reason: 'drift: buy the opposite right', at: Date.now() };
            this.save();
            Log.log(`[${this.logTag}] ${broker}: ${right} buy cancelled after the drift -> BUY ${b.pending.right} next`);
        } finally {
            this.drifting.delete(broker);
        }
    }

    // ---- cycle end: what happened to THIS broker's position decides ITS next step ----

    private pastEntryWindow(): boolean {
        return isPastEodClose() || this.entryWindowEnded();
    }

    private decideCycleEnd(broker: string): void {
        const b = this.bs(broker);
        if (!b.seq || this.drifting.has(broker)) return;
        const key = this.cycleKey(broker, b.seq);
        if (b.decidedKey === key || this.legBusy(broker)) return;
        const right = b.cycleRight;
        const leg = this.state.legs[broker];
        const tag = `${broker} cycle ${key}`;
        // An entry whose outcome is unknown has no end yet: adoptUnknownEntry may still book its fill, and then its exit ends the cycle. Not decided
        // (decidedKey stays unset) so that evaluation happens; nothing is bought meanwhile (runPending waits on the unknown leg). Alerted once per key.
        if ((!leg || leg.filledQty <= 0) && leg?.entryUnknown) {
            if (this.unknownAlerted !== key) {
                this.unknownAlerted = key;
                Log.log(`[${this.logTag}] ALERT: ${tag}: the entry order's outcome is unknown (it may be live at the broker) - not bought again, no further entry until it is resolved on ${broker}; check by hand`);
            }
            return;
        }
        b.decidedKey = key;
        if (!leg || leg.filledQty <= 0) {
            const tries = b.retries ?? 0;
            // A permanent rejection (IP, login, order parameters) placed nothing and uses up no retry: the entry waits out the broker's pause.
            const refused = this.retry.permanent(`entry:${broker}`);
            if (right && (refused || tries < MAX_ENTRY_RETRIES) && !this.pastEntryWindow()) {
                b.retries = refused ? tries : tries + 1;
                b.pending = { needsSignal: b.cycleNeedsSignal, right: b.cycleBySignal ? undefined : right, price: b.cyclePrice, strike: b.cyclePrice !== undefined ? b.cycleStrike : undefined, reason: 'entry not filled', at: Date.now() };
                Log.log(`[${this.logTag}] ${tag} ended with nothing filled (entry refused, cancelled or unaffordable) - trying ${b.cycleBySignal ? 'the signal side' : right} again (${b.retries}/${MAX_ENTRY_RETRIES})`);
            } else if (this.entryWindowEnded()) {
                Log.log(`[${this.logTag}] ${tag} ended with nothing filled after the entry end time - no further entry on ${broker}`);
            } else {
                Log.log(`[${this.logTag}] ALERT: ${tag} ended with nothing filled${tries >= MAX_ENTRY_RETRIES ? ` ${tries} times in a row` : ''} - no further entry today on ${broker}`);
            }
            this.save();
            return;
        }
        b.retries = 0;
        this.recordClosedTrades();
        if (leg.soldQty <= 0 || !right) { this.save(); return; }
        if (this.pastEntryWindow()) {
            Log.log(`[${this.logTag}] ${tag} ended at or after the entry end time or the end-of-day close - no further entry on ${broker}`);
            this.save();
            return;
        }
        const entry = this.avgPrice(leg);
        let ex: { target: number; stop: number };
        try { ex = this.exitFor(entry); } catch (e: any) { Log.log(`[${this.logTag}] ALERT: ${tag}: ${e?.message ?? e} - no further entry on ${broker}`); this.save(); return; }
        const exitPx = leg.soldValue / leg.soldQty;
        const byPrice = classifyExit(entry, exitPx, ex.target, ex.stop);
        // Rule: a close the platform's own lock sell made (booked by reconcile as platformClosed) that is neither at the target nor at the stop is a 'lock' exit.
        const lockedByPlatform = byPrice === 'other' && leg.platformClosed === true;
        const kind = lockedByPlatform ? 'lock' : byPrice === 'other' && leg.stopSell ? 'stop' : byPrice; // a triggered stop sell may fill above its price: still the stop
        const next = nextAfterExit(kind, right, b.cycleStrike, entry);
        if (next) {
            b.pending = next;
            Log.log(`[${this.logTag}] ${kind === 'target' ? 'TARGET' : kind === 'lock' ? 'LOCK' : 'STOP'} on ${broker}: ${right} ${leg.tsym} bought @ ${entry.toFixed(2)}, sold @ ${exitPx.toFixed(2)} (target ${ex.target}, stop ${ex.stop}) -> ${next.reason}${next.price !== undefined ? ` @ ${next.price.toFixed(2)}` : ''}: BUY ${next.right}`);
        } else {
            Log.log(`[${this.logTag}] ${tag}: ${right} ${leg.tsym} bought @ ${entry.toFixed(2)}, sold @ ${exitPx.toFixed(2)} - neither the target (${ex.target}) nor the stop (${ex.stop}) (end-of-day or manual close) - no further entry on ${broker}`);
        }
        this.save();
    }

    // ---- per tick of the block's index (NIFTY or SENSEX spot) ----

    protected async onNiftyTick(quote: NiftyQuote): Promise<void> {
        const ltp = Number(quote.ltp);
        if (!(ltp > 0)) return;
        this.underlyingLtp = ltp;
        this.exState();
        const brokers = configuredBrokersOf(this.cfg() as any);
        for (const broker of brokers) {
            if (!this.placingNext) this.decideCycleEnd(broker); // not while an entry is being placed: its leg is not recorded yet
            const leg = this.state.legs[broker];
            if (leg && leg.status === 'failed' && leg.entryUnknown && leg.filledQty <= 0 && !isPastEodClose()) await this.adoptUnknownEntry(leg);
            if (leg && ((this.unfilledBuy(leg) && this.driftPoints() !== null) || this.held(leg))) this.armSelfStop(leg); // drift and stop checks need the option's ticks (idempotent; also after a restart)
        }
        if (this.driftPoints() === null && !this.driftWarned) { this.driftWarned = true; Log.log(`[${this.logTag}] ALERT: driftPoints (${(this.cfg() as any).driftPoints}) must be a positive number - the drift flip is OFF`); }
        for (const broker of brokers) this.maybeFirstEntry(broker);
        for (const broker of brokers) await this.runPending(broker);
    }

    // The first entry on one broker becomes a pending entry the moment the strategy is enabled; runPending places it inside the TimeWindow (same gates as every later entry).
    private maybeFirstEntry(broker: string): void {
        const b = this.bs(broker);
        if (b.seq || b.pending || this.entryWindowEnded()) return; // past the entry end nothing is queued (it would be dropped and queued again every tick)
        b.pending = { needsSignal: true, reason: 'first entry', at: Date.now() }; // no right: the signals pick it (runPending)
        this.save();
    }

    // Places one broker's pending entry once that broker is flat. Every drop is logged; nothing here is retried blind (the key and leg are persisted
    // by startCycle). Only this broker's gates apply: its own profit-cap latch, its own open leg.
    private async runPending(broker: string): Promise<void> {
        const b = this.bs(broker);
        const p = b.pending;
        if (!p || this.placingNext) return;
        const drop = (why: string, alert = false) => { b.pending = undefined; this.save(); Log.log(`[${this.logTag}] ${alert ? 'ALERT: ' : ''}${broker} ${p.reason}: BUY ${p.right ?? '(signal side)'} not placed - ${why}`); };
        if (this.entryWindowEnded()) return drop(`the entry end time ${(this.cfg() as any).entryEndTime} has passed`);
        // Every buy waits for the TimeWindow (Strategy.isTimeInRange: 10:00-15:00). Before it the pending entry is kept fresh, so the 2-minute age limit
        // only counts inside the window; after it the entry is dropped. Exits and the stop / target logic never wait for it.
        if (!this.isTimeInRange()) {
            if (new Date().getHours() >= 15) return drop('the 15:00 end of the time window has passed');
            p.at = Date.now();
            return;
        }
        if (Date.now() - p.at > PENDING_MAX_AGE_MS) return drop('it is more than 2 minutes old', true);
        const unknown = this.state.legs[broker];
        if (unknown && unknown.status === 'failed' && unknown.entryUnknown && unknown.filledQty <= 0) return; // its unknown-outcome entry is still being looked for at the broker: a new cycle would drop that leg
        if (this.legBusy(broker) || this.drifting.has(broker)) return; // this broker's leg is still placing / resting / held: wait until it is flat
        if (!(this.underlyingLtp > 0)) return;
        // Recorded before startCycle replaces this broker's leg, whatever the limit is now (it may be turned on later in the day).
        this.recordClosedTrades();
        const limit = Number((this.cfg() as any).maxProfitableTrades) || 0;
        if (limit > 0 && this.netProfitableTrades(broker) >= limit) return drop(`maxProfitableTrades ${limit} reached (net ${this.netProfitableTrades(broker)})`);
        if (this.pastEntryWindow()) return drop('the end-of-day close has passed');
        try {
            const rules = this.exitRules();
            if (!rules.target || !rules.stop) return drop('target and completeStop must both be set (not none)', true);
        } catch (e: any) { return drop(String(e?.message ?? e), true); }
        if (await isGlobalMaxProfitLatched(this.userId, normalizeBrokerName(broker))) return drop(`the global max profit is hit today on ${broker}`);
        if (b.pending !== p || this.legBusy(broker) || this.placingNext) return; // changed while awaiting
        let right = p.right;
        if (p.needsSignal) {
            p.at = Date.now(); // waiting for the signal is not staleness
            const key = `buy:${broker}`;
            if (!this.dueForSignal(key)) return;
            this.signalBusy.add(key);
            let sig: Awaited<ReturnType<typeof this.readSignal>>;
            try { sig = await this.readSignal(); } finally { this.signalBusy.delete(key); }
            if (b.pending !== p) return;
            if (!sig.side || (p.right && sig.side !== p.right)) { this.logWaiting(broker, sig, p.right); return; }
            if (this.legBusy(broker) || this.placingNext) return;
            right = sig.side;
            this.lastWaiting.delete(broker); // the next wait after this trade is logged again
            Log.log(`[${this.logTag}] ${broker}: the signal is ${sig.side} (${sig.text}) - buying`);
        }
        if (!right) return; // a pending without a right is always signal-gated
        const retryKey = `entry:${broker}`;
        if (!this.retry.due(retryKey)) { // a failed entry waits out its back-off or its broker's pause: not stale while it waits
            p.at = Date.now();
            if (this.retry.permanent(retryKey) && p.price !== undefined) { p.price = undefined; p.strike = undefined; this.save(); } // the old price is not used later
            return;
        }
        this.placingNext = true;
        try {
            b.seq = (b.seq ?? 0) + 1;
            const key = this.cycleKey(broker, b.seq);
            const index = this.index();
            const strike = p.price !== undefined && p.strike ? p.strike : atmStrike(this.underlyingLtp, this.strikeStep());
            b.pending = undefined;
            b.cycleRight = right;
            b.cycleBySignal = !p.right;
            b.cycleStrike = strike;
            b.cyclePrice = p.price;
            b.cycleNeedsSignal = p.needsSignal;
            this.save();
            Log.log(`[${this.logTag}] ${broker} ${p.reason}: BUY ${right} ${strike} (nearest expiry)${p.price !== undefined ? ` limit ${p.price.toFixed(2)}` : ' limit at the best bid'} [${key}]`);
            await this.startCycle(key, { index, strike, right },(br) => investmentForBroker(this.cfg() as any, br),
                // A fixed price (buy again at the original price) stays as given; otherwise undefined = the central order price (the best bid).
                p.price !== undefined ? async () => roundToTick(p.price as number) : undefined, [broker]);
            const leg = this.state.legs[broker];
            if (leg && this.unfilledBuy(leg) && this.driftPoints() !== null) this.armSelfStop(leg);
        } finally {
            this.placingNext = false;
        }
    }
}
