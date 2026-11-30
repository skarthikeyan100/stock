/**
 * "Successful weeks": a completed payment week (Wednesday to Tuesday) whose net realized P&L is above zero and that had no daily / weekly
 * loss limit breach. A user needs REQUIRED_SUCCESSFUL_WEEKS of them (any, not necessarily consecutive; weeks traded as Beginner count) before an
 * Advanced user may ask for more capital. Shown to the user, so the rule is transparent.
 */
import { startOfWeek, endOfWeek } from './util/weekWindow';
import Mongo from './tools/mongo';
import { drawdownDecision } from './prism/percentConfig';
import { getUser } from './user';
import configService from './prism/ConfigService';
import { levelRules } from './levelRules';

export const REQUIRED_SUCCESSFUL_WEEKS = 2;

type ClosedRow = { exitTime: any; realizedPnL?: number; _id?: any };

const istDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

/** True when one IST day of the week's trades, or the week as a whole, lost the daily / weekly limit (percent of capital). */
export function breachedLossLimit(weekTrades: ClosedRow[], capital: number, maxDailyPercent: number, maxWeeklyPercent: number): boolean {
    if (!(capital > 0)) return false;
    const byDay = new Map<string, number>();
    for (const t of weekTrades) { const day = istDay(new Date(t.exitTime)); byDay.set(day, (byDay.get(day) ?? 0) + (t.realizedPnL || 0)); }
    if ([...byDay.values()].some((pnl) => drawdownDecision(pnl, capital, maxDailyPercent) === 'breached')) return true;
    return drawdownDecision([...byDay.values()].reduce((s, v) => s + v, 0), capital, maxWeeklyPercent) === 'breached';
}

export function countSuccessfulWeeks(trades: ClosedRow[], capital: number, maxDailyPercent: number, maxWeeklyPercent: number, now: Date = new Date()): number {
    const byWeek = new Map<number, ClosedRow[]>();
    for (const t of trades) {
        const exit = new Date(t.exitTime);
        if (Number.isNaN(exit.getTime())) continue;
        const start = startOfWeek(exit);
        if (endOfWeek(exit).getTime() >= now.getTime()) continue; // the week is not over yet
        const key = start.getTime();
        byWeek.set(key, [...(byWeek.get(key) ?? []), t]);
    }
    let count = 0;
    for (const weekTrades of byWeek.values()) {
        const net = weekTrades.reduce((sum, t) => sum + (t.realizedPnL || 0), 0);
        if (!(net > 0)) continue;
        if (breachedLossLimit(weekTrades, capital, maxDailyPercent, maxWeeklyPercent)) continue;
        count++;
    }
    return count;
}

export async function successfulWeeksFor(email: string): Promise<{ count: number; required: number }> {
    const user = await getUser(email);
    if (!user) throw new Error(`User not found: ${email}`);
    const rows = await Mongo.getInstance().db.collection('closedTrades').find({ user: email }).toArray();
    const rules = levelRules(configService.getConfig()?.settings as any, user.proficiencyLevel);
    const capital = user.investmentAmount || user.accountCapital || rules.capital;
    return { count: countSuccessfulWeeks(rows as ClosedRow[], capital, rules.maxDailyDrawdownPercent, rules.maxWeeklyDrawdownPercent), required: REQUIRED_SUCCESSFUL_WEEKS };
}
