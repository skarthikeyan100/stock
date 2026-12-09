import Log from '../util/Log';
import { NiftyQuote, OptionQuote, Trade } from "../model/model";
import { Strategy } from "./strategy";
import { localDayKey } from './dayKey';
import OrderClient from '../processes/strategies/OrderClient';
import ContractSelection from './ContractSelection';
import { CALL, PUT } from '../constants';
import configService from '../prism/ConfigService';
import moment from 'moment';

const round = (num: number) => Math.round(num * 100) / 100;

// Near-the-money window (points either side of spot) for PCR's OI summation -
// matches ContinuousStrategy's PCR_WINDOW_POINTS (not config-driven, agreed
// with the user).

class GapContract {
    contract: string = '';
    token: string = '';
    price: number = 0;
    quantity: number = 0;
    right: string = '';
    entryTime: number = 0;
    sellOrderPlaced: boolean = false;
    ltp: number = 0;

    clear() {
        this.contract = '';
        this.token = '';
        this.price = 0;
        this.quantity = 0;
        this.right = '';
        this.entryTime = 0;
        this.sellOrderPlaced = false;
        this.ltp = 0;
    }

    async processOptionQuote(quote: OptionQuote, strategy: GapStrategy): Promise<boolean> {
        if (this.price === 0 || this.token !== quote.token) {
            return false;
        }

        const config = strategy.getConfig();
        this.ltp = quote.ltp;

        const pointsGain = quote.ltp - this.price;
        const profit = pointsGain * this.quantity;
        const timeElapsed = Date.now() - this.entryTime;

        if (config.logEnabled) {
            Log.log(`[Gap] ${this.contract} points=${round(pointsGain)} P&L=${round(profit)}`);
        }

        // Broker (GTT/exitMonitor) handles target/SL exits; strategy only handles timeout
        const timeout = config.maxHoldTimeMinutes > 0 && timeElapsed >= config.maxHoldTimeMinutes * 60 * 1000;

        if (timeout && !this.sellOrderPlaced) {
            Log.log(`[Gap] Selling ${this.contract}: TIMEOUT P&L=${round(profit)}`);
            this.sellOrderPlaced = true;
            strategy.recordOutcome('timeout', profit);
            await OrderClient.getInstance().squareOff(strategy.userId, { tsym: this.contract, quantity: this.quantity, exchange: 'NFO' });
        }

        return false;
    }

    async updateTrade(trade: Trade, strategy: GapStrategy): Promise<boolean> {
        if (trade.tsym !== this.contract) {
            return false;
        }

        const config = strategy.getConfig();

        if (trade.action === 'Sell') {
            if (this.sellOrderPlaced) {
                // Strategy-triggered sell (timeout): recordOutcome already called in processOptionQuote
                this.sellOrderPlaced = false;
                if (config.logEnabled) {
                    Log.log(`[Gap] Sell confirmed (timeout): ${this.contract}`);
                }
            } else {
                // Monitor-triggered sell (target/SL): record outcome now
                const profit = (trade.price - this.price) * this.quantity;
                strategy.recordOutcome(profit >= 0 ? 'win' : 'loss', profit);
                if (config.logEnabled) {
                    Log.log(`[Gap] Sell confirmed (monitor): ${this.contract} P&L=${round(profit)}`);
                }
            }
            return true;
        }

        return false;
    }
}

export default class GapStrategy extends Strategy {
    private selection = new ContractSelection(this);
    private contract: GapContract | null = null;
    // Public so GapContract reads this instance's own config block (not the first block of the type).
    getConfig() { return this.instanceConfig(); }
    // Tracks "already made today's one decision" separately from this.enabled -
    // strategiesProcess.ts's dispatch loop gates calling processNiftyQuote at
    // all on `if (strategy.enabled)`, so a fix that self-disabled via
    // this.enabled would never get a chance to run resetIfNewDay again and
    // re-arm itself. Mirrors GoodMorningStrategy's tradingDay/traded pattern,
    // which keeps this.enabled reflecting config-level enablement only.
    private tradingDay: string | null = null;
    private decidedToday: boolean = false;

    constructor(userId?: string) {
        super(userId);
        this.enabled = this.instanceConfig().enabled;
    }

    private resetIfNewDay(): void {
        const today = localDayKey();
        if (this.tradingDay !== today) {
            this.tradingDay = today;
            this.decidedToday = false;
        }
    }

    receive(oldStats: any, newStats: any) {}

    // Only active during the opening gap window (9:10-9:25) - the window is a
    // grace period around the 9:15 open in case the first tick is delayed, not
    // an invitation to trade at 9:20/9:24 under different conditions; the
    // contract !== null gate below already limits this to one trade per day.
    isTimeInRange(): boolean {
        const now = moment();
        return now.isAfter(moment().hour(9).minute(10).second(0).millisecond(0)) && now.isBefore(moment().hour(9).minute(25).second(0).millisecond(0));
    }

    canHandleOptionQuote(quote: OptionQuote): boolean {
        return this.contract !== null && this.contract.token === quote.token;
    }

    reset(): void {
        super.reset();
        this.contract = null;
    }

    async processNiftyQuote(quote: NiftyQuote) {
        this.resetIfNewDay();
        const config = this.instanceConfig();

        if (!this.enabled || !this.isTimeInRange()) return;

        if (this.decidedToday) return;

        if (this.contract !== null) return;

        if (!this.isCooldownElapsed(this.setting<number>('cooldownSeconds') ?? 0)) return;

        // Single-point read against the broker's own live prevClose - no
        // rolling window. This is the strategy's one decision for the day:
        // decidedToday is set once made, whatever the outcome, and re-armed
        // by resetIfNewDay() on the next trading day.
        // A tick with no usable prevClose/ltp (NaN gap) must not be treated as "no gap": that would consume the day's
        // single decision on bad data. Wait for a good tick (the window is open until 9:25).
        if (!(quote.ltp > 0) || !(quote.prevClose > 0)) return;
        const gapPoints = quote.ltp - quote.prevClose;

        if (config.logEnabled) {
            Log.log(`[Gap] NIFTY=${quote.ltp} prevClose=${quote.prevClose} Gap=${round(gapPoints)} Threshold=±${config.pointsThreshold}`);
        }

        let direction: string | null = null;

        if (config.gapReversalMode) {
            // Fade small gaps, follow large gaps
            const absGap = Math.abs(gapPoints);
            if (absGap >= config.pointsThreshold) {
                direction = gapPoints > 0
                    ? (absGap > config.gapReversalThreshold ? CALL : PUT)
                    : (absGap > config.gapReversalThreshold ? PUT : CALL);
            }
        } else {
            if (gapPoints >= config.pointsThreshold) direction = CALL;
            else if (gapPoints <= -config.pointsThreshold) direction = PUT;
        }

        this.decidedToday = true; // one decision per day, trade or not - re-armed by resetIfNewDay() on a new trading day

        if (!direction) {
            Log.log(`[Gap] Decision: NO TRADE - gap ${round(gapPoints)} within ±${config.pointsThreshold} threshold`);
            return;
        }

        if (!(await this.isPcrAligned(quote, direction))) {
            Log.log(`[Gap] Decision: NO TRADE - ${direction} signal (Gap=${round(gapPoints)}) but PCR not aligned`);
            return;
        }

        Log.log(`[Gap] Decision: ${direction} chosen - Gap=${round(gapPoints)} vs Threshold=±${config.pointsThreshold}`);
        this.contract = new GapContract();
        await this.executeTrade(quote, direction, gapPoints);
    }

    // Real alignment gate, replacing the dead isSentimentAligned(quote, right)
    // base-class check (keys off quote.buyQty/sellQty, which ANT ticks never
    // populate, so it always auto-passed - see ContinuousStrategy.ts's
    // fetchPcrIfDue comment for the same finding). PCR = sum(PE oi)/sum(CE oi)
    // over strikes within PCR_WINDOW_POINTS of spot, from AliceBlue's Option
    // Chain API (routed through OrderClient -> order process -
    // see ANT.getOptionChainPCR). PCR > 1 (more put OI) favors PUT, PCR < 1
    // favors CALL. Unlike ContinuousStrategy's version, no throttle/recheck
    // state is needed here - decidedToday already limits this to one call
    // per trading day. Any failure to get a fresh PCR fails closed (blocks
    // the trade) rather than defaulting to "aligned".
    private async isPcrAligned(quote: NiftyQuote, direction: string): Promise<boolean> {
        try {
            const { pcr, side } = await this.selection.getDirectionByPcr('NIFTY', quote.ltp);
            if (pcr === null || side === null) { Log.log(`[Gap] PCR unavailable (${pcr}), blocking (fail-closed)`); return false; }
            const pcrFavors = side === 'PE' ? PUT : CALL;
            const aligned = pcrFavors === direction;
            Log.log(`[Gap] PCR=${pcr.toFixed(3)} favors ${pcrFavors}, gap signal ${direction} -> ${aligned ? 'ALIGNED' : 'NOT aligned'}`);
            return aligned;
        } catch (e) {
            Log.log('[Gap] PCR check failed, blocking (fail-closed):', e);
            return false;
        }
    }

    async processOptionQuote(quote: OptionQuote) {
        if (this.contract) {
            const closed = await this.contract.processOptionQuote(quote, this);
            if (closed) {
                this.contract.clear();
                this.contract = null;
            }
        }
    }

    updateTrade = async (trade: Trade): Promise<void> => {
        if (this.contract) {
            const closed = await this.contract.updateTrade(trade, this);
            if (closed) {
                this.contract.clear();
                this.contract = null;
            }
        }
    }

    private async executeTrade(quote: NiftyQuote, right: string, gapPoints: number) {
        const config = this.instanceConfig();

        Log.log(`[Gap] TRIGGERED: ${right} at NIFTY=${quote.ltp} Gap=${round(gapPoints)}`);
        this.recordTriggerTime();

        try {
            const trade = await OrderClient.getInstance().buyIndex(this.userId, {
                niftyLtp: quote.ltp,
                right,
                quantity: config.quantity,
                targetPoints: config.targetPrice,
                stopLossPoints: config.stopLossPrice,
            });
            this.contract!.contract = trade.tsym;
            this.contract!.token = trade.token;
            this.contract!.right = right;
            this.contract!.price = trade.price;
            this.contract!.quantity = trade.quantity;
            this.contract!.entryTime = Date.now();
            if (config.logEnabled) {
                Log.log(`[Gap] Bought ${trade.tsym} qty=${trade.quantity} at ${trade.price}`);
            }
        } catch (e) {
            Log.log('[Gap] executeTrade failed:', e);
            this.contract = null;
        }
    }
}
