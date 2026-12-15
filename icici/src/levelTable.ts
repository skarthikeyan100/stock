/**
 * THE one source of the Beginner / Advanced comparison table: GET /level-rules (the in-app level card) renders these rows. Every number comes from config.yml (settings.levelRules, settings.manualTarget / manualCompleteStop) through levelRules().
 */
import { levelRules } from './levelRules';

export interface LevelTableRow { label: string; beginner: string; advanced: string }

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const pctOf = (percent: number, capital: number) => `${percent}% (${inr(capital * percent / 100)})`;

export function levelTableRows(settings: Record<string, any> | undefined): LevelTableRow[] {
    const b = levelRules(settings, 'beginner');
    const a = levelRules(settings, 'advanced');
    const target = Number(settings?.manualTarget);
    const stop = Number(settings?.manualCompleteStop);
    const fixedExits = Number.isFinite(target) && target > 0 && Number.isFinite(stop) && stop > 0 ? `Fixed (target ${target}, stop-loss ${stop} points)` : 'Fixed';
    return [
        { label: 'Flash Trade', beginner: 'Yes', advanced: 'Yes' },
        { label: 'Search & Buy', beginner: 'No', advanced: 'Yes (index options incl. SENSEX, and stock options, any strike and expiry)' },
        { label: 'Target & stop-loss', beginner: fixedExits, advanced: 'Your own (defaults pre-filled, up to the per-trade loss cap)' },
        { label: 'Max loss on one trade', beginner: pctOf(b.maxLossPerTradePercent, b.capital), advanced: `Up to ${pctOf(a.maxLossPerTradePercent, a.capital)}` },
        { label: 'Position sizing', beginner: 'Fixed lots (1 lot every time)', advanced: 'Your choice: investment amount or fixed lots' },
        { label: 'Trades per day', beginner: 'No trade cap; the lot limit applies', advanced: '3 (investment-amount mode only; fixed-lot mode has no trade cap)' },
        { label: 'Capital', beginner: inr(b.capital), advanced: `${inr(a.capital)}; more on request after 2 successful weeks` },
        { label: 'Daily loss limit', beginner: pctOf(b.maxDailyDrawdownPercent, b.capital), advanced: pctOf(a.maxDailyDrawdownPercent, a.capital) },
        { label: 'Weekly loss limit', beginner: pctOf(b.maxWeeklyDrawdownPercent, b.capital), advanced: pctOf(a.maxWeeklyDrawdownPercent, a.capital) },
        { label: 'Becoming Advanced', beginner: 'Request it and an admin approves', advanced: '-' },
        { label: 'Can switch back?', beginner: '-', advanced: 'No' },
    ];
}

/** The public payload of GET /level-rules (no secrets: only the published rules). */
export function buildLevelRulesPayload(settings: Record<string, any> | undefined): { rows: LevelTableRow[]; limits: Record<'beginner' | 'advanced', { daily: number; weekly: number; perTrade: number; capital: number }> } {
    const lim = (level: 'beginner' | 'advanced') => { const r = levelRules(settings, level); return { daily: r.maxDailyDrawdownPercent, weekly: r.maxWeeklyDrawdownPercent, perTrade: r.maxLossPerTradePercent, capital: r.capital }; };
    return { rows: levelTableRows(settings), limits: { beginner: lim('beginner'), advanced: lim('advanced') } };
}
