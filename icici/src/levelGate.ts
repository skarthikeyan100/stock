/**
 * Server-side gating by proficiency level. A Beginner may use Flash Trade only, with the global target / stop-loss and the investmentAmount mode (src/beginnerBuy.ts);
 * Search & Buy and own target / stop-loss / investment mode are Advanced features. Admins are never restricted. These checks are the real guard:
 * hiding the controls in the UI is not enough, a caller can send any request.
 */
import { normalizeLevel } from './levelRules';

export interface BuyGateResult { allowed: boolean; error?: string; target?: number; completeStop?: number }

const usable = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined);

export function gateBuy(a: { role?: string; level: unknown; contract?: string; strikePrice?: unknown; target?: number; completeStop?: number; globalTarget?: number; globalStopLoss?: number }): BuyGateResult {
    if (a.role === 'admin') return { allowed: true, target: a.target, completeStop: a.completeStop };
    // Advanced: own target/stop, but a stop of 0 would mean no protection AND no per-trade cap (quantity is sized from the stop), so it falls back to the global stop.
    // A target of 0 is treated the same way: the executors arm exits only when BOTH target and stop are positive, so a 0 target silently dropped the stop too.
    if (normalizeLevel(a.level) === 'advanced') return { allowed: true, target: a.target === 0 ? usable(a.globalTarget) : a.target, completeStop: a.completeStop === 0 ? usable(a.globalStopLoss) : a.completeStop };
    if (a.contract) return { allowed: false, error: 'Search & Buy is available at the Advanced level' };
    if (a.strikePrice !== undefined && a.strikePrice !== '') return { allowed: false, error: 'Choosing a strike is available at the Advanced level' };
    return { allowed: true, target: usable(a.globalTarget), completeStop: usable(a.globalStopLoss) };
}

export function gateSettings(a: { role?: string; level: unknown; investmentMode?: string; manualTarget?: number | null; manualCompleteStop?: number | null }): { allowed: boolean; error?: string } {
    if (a.role === 'admin' || normalizeLevel(a.level) === 'advanced') return { allowed: true };
    if (a.investmentMode !== undefined && a.investmentMode !== 'investmentAmount') return { allowed: false, error: 'Beginner accounts always buy by investment amount. Upgrade to Advanced to choose a number of lots.' };
    if ((a.manualTarget !== undefined && a.manualTarget !== null) || (a.manualCompleteStop !== undefined && a.manualCompleteStop !== null)) return { allowed: false, error: 'Target and stop-loss are fixed for Beginner accounts. Upgrade to Advanced to set your own.' };
    return { allowed: true };
}

/** POST /order/settarget: changing the target / stop of an open position. A Beginner's are fixed; an Advanced user may not remove the stop (0), which would also defeat the per-trade cap. */
export function gateSetTarget(a: { role?: string; level: unknown; target: number; completeStop: number }): { allowed: boolean; error?: string } {
    if (a.role === 'admin') return { allowed: true };
    if (normalizeLevel(a.level) !== 'advanced') return { allowed: false, error: 'Target and stop-loss are fixed for Beginner accounts. Upgrade to Advanced to set your own.' };
    if (!(a.completeStop > 0)) return { allowed: false, error: 'A stop-loss above 0 is required' };
    return { allowed: true };
}

/** Advanced is permanent: no downgrade, from any caller. */
export function gateLevelChange(current: unknown, requested: 'beginner' | 'advanced'): { allowed: boolean; error?: string } {
    if (normalizeLevel(current) === 'advanced' && requested === 'beginner') return { allowed: false, error: 'Advanced is permanent; an account cannot be moved back to Beginner' };
    return { allowed: true };
}
