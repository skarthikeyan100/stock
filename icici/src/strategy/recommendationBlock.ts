// The pure rules behind POST /strategies/recommendation, the HTTP form of the /recommend skill: parse and validate a
// recommendation, identify it, and tell from the strategy's state file whether a trade is still in progress.

// Identifies one recommendation (its contract, prices, budget and offset). Persisted per day, so the same one is never placed twice.
export function recommendationKey(cfg: any): string {
    const offset = cfg.entryOffset == null ? 5 : Number(cfg.entryOffset);
    return `${cfg.contract}|${Number(cfg.entryPrice)}|${Number(cfg.targetPrice)}|${Number(cfg.completeStopPrice)}|${Number(cfg.maxInvestment)}|${offset}`;
}

export interface RecommendationValues { index: 'NIFTY' | 'SENSEX'; contract: string; entryPrice: number; targetPrice: number; completeStopPrice: number }

const price2 = (n: number) => Math.round(n * 100) / 100;

// Same parameter names as POST /order/buy: index, right (call|put), strikePrice, price (the entry), target, completeStop (points from the entry).
export function parseRecommendation(q: Record<string, unknown>, entryOffset: number): { values: RecommendationValues } | { error: string } {
    const index = q.index === undefined || q.index === '' ? 'NIFTY' : String(q.index).toUpperCase();
    if (index !== 'NIFTY' && index !== 'SENSEX') return { error: 'index must be NIFTY or SENSEX' };
    if (q.right !== 'call' && q.right !== 'put') return { error: "right must be 'call' or 'put'" };
    const strike = String(q.strikePrice ?? '');
    if (!/^\d{3,6}$/.test(strike)) return { error: 'strikePrice must be a strike of 3 to 6 digits' };
    const nums: Record<string, number> = {};
    for (const k of ['price', 'target', 'completeStop']) {
        const n = typeof q[k] === 'string' || typeof q[k] === 'number' ? Number(q[k]) : NaN;
        if (!(Number.isFinite(n) && n > 0)) return { error: `${k} must be a positive number` };
        nums[k] = n;
    }
    const entryPrice = price2(nums.price);
    const targetPrice = price2(entryPrice + nums.target);
    const stopLoss = price2(entryPrice - nums.completeStop);
    if (!(stopLoss > 0 && stopLoss < entryPrice && entryPrice < targetPrice)) return { error: `need 0 < stop (${stopLoss}) < entry (${entryPrice}) < target (${targetPrice})` };
    const orderPrice = price2(entryPrice - entryOffset);
    if (!(orderPrice > stopLoss)) return { error: `the order price ${orderPrice} (entry - entryOffset ${entryOffset}) must be above the stop ${stopLoss}` };
    return { values: { index, contract: `${strike} ${q.right === 'call' ? 'CE' : 'PE'}`, entryPrice, targetPrice, completeStopPrice: stopLoss } };
}

// What blocks a new recommendation in today's state file, or null.
export function tradeInProgress(state: any, today: string): string | null {
    if (state?.day !== today) return null;
    for (const leg of Object.values<any>(state.legs ?? {})) {
        const held = leg.status === 'filled' && leg.soldQty < leg.filledQty;
        const entryOpen = !leg.entryCancelled && leg.status !== 'failed' && leg.status !== 'cancelled' && leg.filledQty < leg.qty;
        if (leg.status === 'placing' || leg.status === 'resting' || held || entryOpen) {
            return `${leg.broker ?? ''} ${leg.tsym ?? ''} (${leg.status}, filled ${leg.filledQty}/${leg.qty}, sold ${leg.soldQty})`.trim();
        }
    }
    return null;
}
