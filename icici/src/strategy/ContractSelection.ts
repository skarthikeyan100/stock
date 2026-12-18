import OrderClient from '../processes/strategies/OrderClient';
import Log from '../util/Log';
import { CALL, PCR_WINDOW_POINTS } from '../constants';
import MomentumSignal from './MomentumSignal';
import Candles from './Candles';
import { Strategy } from './strategy';
import type { Right } from './expiryCycle';
import type { LegBrokerOps, LegContract } from './LegBrokerOps';

const DEPTH_TIMEOUT_MS = 3000;
const ENTRY_STRIKE_STEP = 50; // NIFTY strike gap of the surplus read at entry
const ENTRY_SIGNAL_MS = 5_000; // the order-book read at entry is repeated at most this often
export const PCR_RECHECK_MS = 5 * 60 * 1000;
const PCR_RETRY_MS = 30_000;

export const DEFAULT_BODY_DOMINANCE = 60;
export const DEFAULT_CLOSE_LOCATION = 70;

export interface Ohlc { open: number; high: number; low: number; close: number }
export type HighLowSide = Right;

export const MIN_BREAKOUT_POINTS = 10; // c2's close must be outside c1's range by at least this many index points

// Entry selection: which option side (CE / PE) to buy. Each method reads ONE signal; combining signals is the strategy's job. null = no view.
export default class ContractSelection {
    private lastPcr: { value: number; at: number } | null = null;
    private pcrRetryAt = 0;
    private entrySignalAt = 0;
    private lastEntryLine = '';

    // `momentum` is the owning strategy's own instance: the depth read is answered by option ticks that strategy passes to it.
    constructor(
        private readonly strategy: Strategy,
        private readonly momentum: MomentumSignal = new MomentumSignal(),
        public candles: Candles = new Candles(), // the one source of index candles (replays swap it)
    ) {}

    // PCR above 1 favours PE, else CE. A missing or non-numeric PCR gives no side (it must not silently pick CE).
    static sideOfPcr(pcr: number | null | undefined): Right | null {
        return pcr === null || pcr === undefined || !Number.isFinite(pcr) ? null : pcr > 1 ? 'PE' : 'CE';
    }

    // The larger positive surplus wins; equal or neither positive gives no side.
    static sideOfSurplus(ce: number, pe: number): Right | null {
        return ce > pe && ce > 0 ? 'CE' : pe > ce && pe > 0 ? 'PE' : null;
    }

    // One PCR read. A failed read throws.
    async getDirectionByPcr(index: 'NIFTY' | 'SENSEX', spot: number, windowPoints: number = PCR_WINDOW_POINTS): Promise<{ pcr: number | null; side: Right | null }> {
        const pcr = await OrderClient.getInstance().getPCR(this.strategy.userId, index, spot, windowPoints);
        return { pcr, side: ContractSelection.sideOfPcr(pcr) };
    }

    // NIFTY PCR side, read again every PCR_RECHECK_MS of `now` (tick time). A failed or unusable read gives null and is retried at most every
    // 30 s, not on every tick (two REST calls each).
    async getCachedDirectionByPcr(spot: number, now: number, logTag: string): Promise<Right | null> {
        if (!this.lastPcr || now - this.lastPcr.at >= PCR_RECHECK_MS) {
            if (now < this.pcrRetryAt) return null;
            try {
                const { pcr, side } = await this.getDirectionByPcr('NIFTY', spot);
                if (side === null) { this.pcrRetryAt = now + PCR_RETRY_MS; return null; }
                this.lastPcr = { value: pcr!, at: now };
            } catch (e) {
                this.pcrRetryAt = now + PCR_RETRY_MS;
                Log.log(`${logTag} PCR check failed, blocking entry (fail-closed):`, e);
                this.lastPcr = null;
                return null;
            }
        }
        return ContractSelection.sideOfPcr(this.lastPcr.value);
    }

    // The side by (cached) PCR and the contract `ops` picks for it. null = no PCR view.
    async getContractByPcr(spot: number, now: number, logTag: string, ops: LegBrokerOps, minPremium: number, skipNearestExpiryDay: boolean | undefined): Promise<{ right: Right; contract: LegContract } | null> {
        const right = await this.getCachedDirectionByPcr(spot, now, logTag);
        if (right === null) return null;
        return { right, contract: await ops.pickContract(this.strategy.userId, spot, right, minPremium, [], skipNearestExpiryDay) };
    }

    // The side PCR (cached) and the order-book surplus BOTH favour, and the contract `ops` picks for it. null = no entry yet: either signal is missing or they
    // disagree (retried; the surplus read is repeated at most every ENTRY_SIGNAL_MS). The strategy must forward option ticks to its MomentumSignal.
    // `usePcr` false: the surplus alone picks the side. PCR is not fetched; no surplus side (a missing reading, equal, neither positive) = no entry yet.
    async getContractByPcrAndSurplus(spot: number, now: number, logTag: string, ops: LegBrokerOps, minPremium: number, skipNearestExpiryDay: boolean | undefined, usePcr = true): Promise<{ right: Right; contract: LegContract } | null> {
        const pcrSide = usePcr ? await this.getCachedDirectionByPcr(spot, now, logTag) : null;
        if (usePcr && pcrSide === null) return null;
        if (Date.now() - this.entrySignalAt < ENTRY_SIGNAL_MS) return null;
        this.entrySignalAt = Date.now();
        let book: Awaited<ReturnType<ContractSelection['getDirectionBySurplus']>>;
        try {
            book = await this.getDirectionBySurplus('NIFTY', spot, ENTRY_STRIKE_STEP, skipNearestExpiryDay);
        } catch (e: any) {
            Log.log(`${logTag} entry signal: surplus unavailable (${e?.message ?? e}), no entry yet`);
            return null;
        }
        const surplusLine = `surplus CE ${book.ce ?? 'n/a'} PE ${book.pe ?? 'n/a'} favours ${book.side ?? 'none'}`;
        const line = usePcr ? `PCR favours ${pcrSide}, ${surplusLine}` : `${surplusLine} (PCR not used)`;
        const right = usePcr && book.side !== pcrSide ? null : book.side;
        if (right === null) {
            if (line !== this.lastEntryLine) Log.log(`${logTag} entry signal: ${line}${usePcr ? ' - they must agree' : ''}, no entry yet`);
            this.lastEntryLine = line;
            return null;
        }
        Log.log(`${logTag} entry signal: ${line}`);
        return { right, contract: await ops.pickContract(this.strategy.userId, spot, right, minPremium, [], skipNearestExpiryDay) };
    }

    // Surplus = tbq - tsq of the CE at the strike at or above spot and of the PE at the strike at or below it; the larger positive one wins.
    // `ce` / `pe` are null when the depth read gave nothing. A failed contract lookup throws.
    async getDirectionBySurplus(index: 'NIFTY' | 'SENSEX', spot: number, strikeStep: number, skipNearestExpiryDay: boolean | undefined): Promise<{ side: Right | null; ce: number | null; pe: number | null; ceStrike: number; peStrike: number; ceToken: string; peToken: string }> {
        const lookup = (strike: number, right: Right) => OrderClient.getInstance().resolveOptionContract(this.strategy.userId, { broker: 'ant', index, strike, right, skipNearestExpiryDay });
        const ceStrike = Math.ceil(spot / strikeStep) * strikeStep, peStrike = Math.floor(spot / strikeStep) * strikeStep;
        const [c, p] = await Promise.all([lookup(ceStrike, 'CE'), lookup(peStrike, 'PE')]);
        const depth = await this.momentum.readDepth(this.strategy, [c.token, p.token], c.exchange, DEPTH_TIMEOUT_MS);
        const surplus = (token: string) => { const d = depth?.get(token); return d ? d.tbq - d.tsq : null; };
        const ce = surplus(c.token), pe = surplus(p.token);
        const side = ce === null || pe === null ? null : ContractSelection.sideOfSurplus(ce, pe);
        return { side, ce, pe, ceStrike, peStrike, ceToken: c.token, peToken: p.token };
    }

    // ATM order-book imbalance (MomentumSignal.getDirection): both ATM legs must point the same way.
    async getDirectionByMomentum(spot: number, timeoutMs: number, index: 'NIFTY' | 'SENSEX' = 'NIFTY'): Promise<Right | null> {
        const side = await this.momentum.getDirection(this.strategy, spot, timeoutMs, index);
        return side === null ? null : side === CALL ? 'CE' : 'PE';
    }

    // The whole signal: c2's close at least MIN_BREAKOUT_POINTS above c1's high = CE; at least that far below c1's low = PE.
    static getDirectionByBreakout(c1: Pick<Ohlc, 'high' | 'low'>, c2: Pick<Ohlc, 'close'>): HighLowSide | undefined {
        const vals = [c1.high, c1.low, c2.close];
        if (!vals.every((v) => Number.isFinite(v))) return undefined;
        const eps = 1e-9; // float noise on prices like 25360.85 + 10
        if (c2.close - c1.high >= MIN_BREAKOUT_POINTS - eps) return 'CE';
        if (c1.low - c2.close >= MIN_BREAKOUT_POINTS - eps) return 'PE';
        return undefined;
    }

    // c2 quality filters on top of the signal. R2 = H2 - L2 (R2 <= 0 or a non-numeric candle: not ok). Returns a reason when c2 fails, else undefined.
    static c2QualityFailure(c2: Ohlc, side: HighLowSide, bodyDominance: number, closeLocation: number): string | undefined {
        const vals = [c2.open, c2.high, c2.low, c2.close];
        if (!vals.every((v) => Number.isFinite(v))) return 'c2 has no complete open/high/low/close';
        const r2 = c2.high - c2.low;
        if (!(r2 > 0)) return 'c2 has no range (H2 = L2)';
        const eps = 1e-9;
        const body = (side === 'CE' ? c2.close - c2.open : c2.open - c2.close) / r2 * 100;
        if (!(body > bodyDominance + eps)) return `c2 body dominance ${body.toFixed(1)}% is not above ${bodyDominance}%`;
        const clv = (c2.close - c2.low) / r2 * 100;
        if (side === 'CE' && clv < closeLocation - eps) return `c2 close location ${clv.toFixed(1)}% is below ${closeLocation}% (CE)`;
        if (side === 'PE' && clv > 100 - closeLocation + eps) return `c2 close location ${clv.toFixed(1)}% is above ${100 - closeLocation}% (PE)`;
        return undefined;
    }

    // Candle-structure signal: CE = higher high, higher low and higher close than c1; PE = lower high, lower low and lower close.
    static getDirectionByHigherHighLow(c1: Pick<Ohlc, 'high' | 'low' | 'close'>, c2: Pick<Ohlc, 'high' | 'low' | 'close'>): HighLowSide | undefined {
        if (![c1.high, c1.low, c1.close, c2.high, c2.low, c2.close].every((v) => Number.isFinite(v))) return undefined;
        if (c2.high > c1.high && c2.low > c1.low && c2.close > c1.close) return 'CE';
        if (c2.high < c1.high && c2.low < c1.low && c2.close < c1.close) return 'PE';
        return undefined;
    }

    // The confirmation candle c3 still closes beyond c1's extreme (it did not fall back inside c1's range).
    static isBreakoutConfirmed(c1: Pick<Ohlc, 'high' | 'low'>, c3: Pick<Ohlc, 'close'>, side: HighLowSide): boolean {
        if (![c1.high, c1.low, c3.close].every((v) => Number.isFinite(v))) return false;
        return side === 'CE' ? c3.close > c1.high : c3.close < c1.low;
    }
}
