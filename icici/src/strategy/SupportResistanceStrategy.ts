import { isPastEodClose } from '../util/eodClose';
import Log from '../util/Log';
import { Strategy } from './strategy';
import { NiftyQuote, OptionQuote, Trade } from '../model/model';
import configService from '../prism/ConfigService';
import { CALL, PUT, MOCK_BROKER, INDEX_LOT_SIZE } from '../constants';
import { resolveMaxInvestment } from '../prism/configVocabulary';
import { LegManager, LegManagerConfig } from './LegManager';
import { brokerLegOps } from './LegBrokerOps';
import { holdTickBriefly } from './unconfirmedBuy';
import { breakoutOf, lastNLevels, pivotLevels } from '../lib/swingLevels';
import Candles, { Candle, sessionOpenOf } from './Candles';
import { fetchOpenTradesWithRetry } from './openTrades';

// Trades NIFTY options off a candle breakout: a candle that closes above resistance buys a CALL, one that closes below support buys a PUT.
// Block keys: levelMode 'pivot' (latest pivot high / low, pivotCandles on each side) or 'lastN' (highest high / lowest low of the previous
// lookbackCandles), on candleMinutes candles (src/lib/swingLevels.ts). Nothing is held between candles: levels are recomputed from today's
// candles each time.
//
// CE and PE legs share one LegManager instance (so maxProfit is a single combined latch across both sides): hedge legs / averages on an
// adverse move and a refill on a target hit, as in ContinuousStrategy. No broker-side bracket is placed: the strategy owns the exits.
const CANDLE_WAIT_MS = 8000;       // how long a just-closed candle is waited for from the candle service
const LATE_CANDLE_SECONDS = 30;    // a candle is traded only if its close was seen within this many seconds
const SESSION_SECONDS = 6.25 * 3600; // 09:15-15:30

export default class SupportResistanceStrategy extends Strategy {
    name = 'SupportResistanceStrategy';

    private legManager: LegManager;
    legTokenFeed = 'ant' as const; // LegManager legs carry ANT tokens on every broker (see Strategy.legTokenFeed)
    private lastNiftyLtp = 0;
    candles: Candles = new Candles(); // the one source of index candles (replays swap it)
    private handledCandle: string | null = null; // `<minutes>:<start>` of the last closed candle taken up
    private alerted = new Set<string>();
    // Sides with a root-leg attempt in flight: two breakouts in quick succession must not both pass the
    // hasOpenLegOfRight check before the first leg is registered (they would stack two same-side positions).
    private opening = new Set<string>();
    private lastEodAttempt = 0;
    private restoreFailed = false; // reconcile could not read open trades: fail closed (a duplicate live entry is worse than a missed one)

    constructor(userId?: string) {
        super(userId);
        this.enabled = this.instanceConfig().enabled;
        this.legManager = new LegManager({
            userId: this.userId,
            ownerType: 'SupportResistanceStrategy',
            averageOnlyIfHedged: true,
            strategyRef: this,
            getConfig: (): LegManagerConfig => this.cfg() as unknown as LegManagerConfig,
            getLastUnderlyingLtp: () => this.lastNiftyLtp,
            recordOutcome: (outcome, pnl) => this.recordOutcome(outcome, pnl),
            getBroker: () => this.cfg()?.broker,
            ops: brokerLegOps(() => this.cfg()?.broker), // `broker: ant` used to throw here: the ANT-only contract pick was never wired in
        });
    }

    private cfg() {
        return this.instanceConfig();
    }

    // A whole-number key of this block: absent = `dflt`; invalid = ALERT (once per value) and `dflt`.
    private intKey(key: string, dflt: number): number {
        const raw = (this.cfg() as any)[key];
        if (raw === undefined || raw === null) return dflt;
        if (Number.isInteger(raw) && raw >= 1 && raw <= 375) return raw;
        this.alertOnce(`${key} ${JSON.stringify(raw)} must be a whole number from 1 to 375 - using ${dflt}`);
        return dflt;
    }

    private levelMode(): 'pivot' | 'lastN' {
        const raw = (this.cfg() as any).levelMode;
        if (raw === 'lastN' || raw === 'pivot') return raw;
        if (raw !== undefined && raw !== null) this.alertOnce(`levelMode ${JSON.stringify(raw)} must be 'pivot' or 'lastN' - using pivot`);
        return 'pivot';
    }

    private alertOnce(message: string): void {
        if (this.alerted.has(message)) return;
        this.alerted.add(message);
        Log.log(`[SupportResistance] ALERT: ${message}`);
    }

    receive(oldStats: any, newStats: any) {}

    canHandleOptionQuote = (quote: OptionQuote): boolean => {
        return this.legManager.canHandle(String(quote.token));
    };

    processOptionQuote = async (quote: OptionQuote): Promise<void> => {
        await this.legManager.onOptionTick(String(quote.token), quote.ltp);
        if (this.legManager.isIdle()) this.ordered = false;
    };

    updateTrade = async (trade: Trade): Promise<void> => {
        await this.legManager.handleFillOrExternalSell(trade);
        if (this.legManager.isIdle()) this.ordered = false;
    };

    // Restores open legs after a strategies-process restart, mirroring
    // ContinuousStrategy.reconcile() - this strategy gained real leg state
    // (and therefore this same restart-safety gap) only once it became
    // self-monitored. Same retry policy against a not-yet-connected order
    // IPC socket at startup.
    // Called by strategiesProcess at startup, independent of reconcile() (which runs right after, once the broker positions are loaded; or on an explicit POST
    // /reconcile): a restart after a max-profit/max-loss trip must not re-open the strategy.
    async restoreLatches(): Promise<void> {
        await this.legManager.loadPersistedLatches();
    }

    async reconcile(maxAttempts = 15, retryDelayMs = 2000): Promise<void> {
        // Restore today's max-profit / max-loss stop first, so a restart does not re-open a strategy that tripped.
        await this.legManager.loadPersistedLatches();
        const openTrades = await fetchOpenTradesWithRetry(this.userId, 'SupportResistance', maxAttempts, retryDelayMs);
        if (!openTrades) {
            Log.log('[SupportResistance] reconcile: order query exhausted retries, blocking new entries until next restart');
            this.ordered = true;
            this.restoreFailed = true;
            return;
        }
        if (openTrades.length === 0) {
            await this.legManager.restorePendingReEntries(); // a root refill may be resting while no leg is held
            return;
        }
        await this.legManager.restoreFromOpenTrades(openTrades);
        await this.legManager.restorePendingReEntries();
        this.ordered = true;
    }

    // Same end-of-day close as ContinuousStrategy: settings.eodCloseTime ('HH:mm', default 15:10).
    private isPastEodCloseTime(): boolean {
        if (MOCK_BROKER) return false;
        return isPastEodClose();
    }

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        if (!quote?.ltp) return;
        this.lastNiftyLtp = quote.ltp;
        // Ahead of the enabled gate and every latch: legs must still close at EOD (retried every 5s on failure).
        if (this.isPastEodCloseTime() && Date.now() - this.lastEodAttempt > 5000) {
            this.lastEodAttempt = Date.now();
            await this.legManager.closeAllForEod();
        }
        if (!this.enabled) return;
        if (this.restoreFailed) return; // restore failed (fail closed) - no new entries until the next restart/reset
        if (this.legManager.isCapitalGateTripped() || this.legManager.isMaxProfitTripped() || this.legManager.isMaxLossTripped()) return;
        if (this.isPastEodCloseTime()) return;

        await this.onCandleTick(quote);
    }

    private entryBlocked(): boolean {
        return !this.enabled || this.restoreFailed || this.legManager.isCapitalGateTripped()
            || this.legManager.isMaxProfitTripped() || this.legManager.isMaxLossTripped() || this.isPastEodCloseTime();
    }

    // The first tick of a new candle takes up the one that just closed.
    private async onCandleTick(quote: NiftyQuote): Promise<void> {
        const ms = this.toMillis(quote.ltt);
        if (!ms) return;
        const ltt = Math.floor(ms / 1000);
        const open = sessionOpenOf(ltt);
        if (ltt < open || ltt >= open + SESSION_SECONDS) return;
        const minutes = this.intKey('candleMinutes', 5);
        const length = minutes * 60;
        const forming = ltt - (ltt - open) % length;
        const start = forming - length;
        const id = `${minutes}:${start}`;
        if (start < open || this.handledCandle === id) return;
        this.handledCandle = id; // synchronous: later ticks must not take the same candle up again
        if (ltt - forming > LATE_CANDLE_SECONDS) {
            Log.log(`[SupportResistance] candle closed ${ltt - forming}s ago (more than ${LATE_CANDLE_SECONDS}s) - not traded late`);
            return;
        }
        // The candle read and the buy may wait: the tick handler returns meanwhile, so the EOD close is not held up.
        await holdTickBriefly(this.onCandleClosed(id, start, length, quote.ltp), '[SupportResistance]');
    }

    private async onCandleClosed(id: string, start: number, length: number, niftyLtp: number): Promise<void> {
        let candles: Candle[];
        try {
            candles = await this.candles.getClosedCandles('NIFTY', length / 60, start, CANDLE_WAIT_MS);
        } catch (e: any) {
            Log.log(`[SupportResistance] ALERT: no trade, the candle service could not be read (${e?.message ?? e})`);
            return;
        }
        if (this.handledCandle !== id || this.entryBlocked()) return; // a newer candle, or blocked while waiting
        const last = candles[candles.length - 1];
        const prev = candles[candles.length - 2];
        if (last?.start !== start || !last.complete || !prev?.complete || prev.start !== start - length) return;
        const history = candles.slice(0, -1);
        const mode = this.levelMode();
        const levels = mode === 'pivot'
            ? pivotLevels(history, this.intKey('pivotCandles', 2), length)
            : lastNLevels(history, this.intKey('lookbackCandles', 5), length);
        const side = breakoutOf(prev.close, last.close, levels);
        Log.log(`[SupportResistance] ${mode} candle ${new Date(start * 1000).toTimeString().slice(0, 5)} closed ${last.close} (previous ${prev.close}) resistance=${levels.resistance ?? 'none'} support=${levels.support ?? 'none'} -> ${side ? `${side} breakout` : 'no trade'}`);
        if (side) await this.tryOpen(side === 'resistance' ? CALL : PUT, niftyLtp);
    }

    // The first leg takes firstLegPercent (default 50) of maxInvestment, in whole lots; the rest is left for its hedges and averages.
    private firstLegQuantity(premium: number): number {
        const budget = resolveMaxInvestment(this.cfg() as any) * this.intKey('firstLegPercent', 50) / 100;
        const lot = INDEX_LOT_SIZE.NIFTY;
        return premium > 0 && budget > 0 ? Math.floor(budget / (premium * lot)) * lot : 0;
    }

    private async tryOpen(right: string, niftyLtp: number): Promise<void> {
        const config = this.cfg();
        if (!this.isCooldownElapsed(config.cooldownSeconds ?? 60)) return;
        if (this.legManager.hasOpenLegOfRight(right) || this.opening.has(right)) return; // one position per side at a time, in-memory (see class doc comment)

        this.opening.add(right);
        try {
            const leg = await this.legManager.openRootLeg({
                right, underlyingLtp: niftyLtp, minPremium: config.minPremium ?? 50, quantity: (premium) => this.firstLegQuantity(premium), entryLabel: 'Entry',
            });
            if (leg) this.recordTriggerTime();
        } catch (e) {
            Log.log('[SupportResistance] Entry failed:', e);
        } finally {
            this.opening.delete(right);
        }
    }

    reset(): void {
        super.reset();
        this.legManager.reset();
        this.handledCandle = null;
        // `opening` is not cleared: a buy still waiting for its fill keeps its side (tryOpen frees it).
        this.restoreFailed = false;
        this.ordered = false;
    }
}
