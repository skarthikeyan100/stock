/**
 * When an employee (any non-admin frontend user) may START a trade, and how often.
 *   settings.tradingWindow:    { start: 'HH:MM', end: 'HH:MM' }  IST; a buy is accepted from start up to (not including) end. Default 10:00 - 15:00.
 *   settings.maxTradesPerHour: trades that may start in one IST clock hour (10:00-10:59, 11:00-11:59, ...). Default 1.
 * Only new buys are gated: exits (stop, target, square-off) are never blocked by the window. A buy still waiting for its fill counts as started now.
 */
export interface TradingHours { start: string; end: string; maxTradesPerHour: number }

export const DEFAULT_TRADING_HOURS: TradingHours = { start: '10:00', end: '15:00', maxTradesPerHour: 1 };

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const validHHMM = (v: unknown): v is string => typeof v === 'string' && HHMM.test(v);
const minutesOf = (hhmm: string): number => { const m = HHMM.exec(hhmm)!; return Number(m[1]) * 60 + Number(m[2]); };

export function tradingHoursFrom(settings: Record<string, any> | undefined): TradingHours {
    const w = settings?.tradingWindow ?? {};
    const start = validHHMM(w.start) ? w.start : DEFAULT_TRADING_HOURS.start;
    const end = validHHMM(w.end) ? w.end : DEFAULT_TRADING_HOURS.end;
    const per = settings?.maxTradesPerHour;
    // A reversed or empty window in the file falls back to the default rather than blocking every buy silently.
    if (minutesOf(start) >= minutesOf(end)) return { ...DEFAULT_TRADING_HOURS, maxTradesPerHour: Number.isInteger(per) && per > 0 ? per : DEFAULT_TRADING_HOURS.maxTradesPerHour };
    return { start, end, maxTradesPerHour: Number.isInteger(per) && per > 0 ? per : DEFAULT_TRADING_HOURS.maxTradesPerHour };
}

const IST_OFFSET_MS = 5.5 * 3600_000;
const istMinuteOfDay = (ms: number): number => Math.floor((((ms + IST_OFFSET_MS) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
const istHourKey = (ms: number): number => Math.floor((ms + IST_OFFSET_MS) / 3_600_000);

/**
 * The reason a buy at `now` (epoch ms) is refused, or undefined when it may go ahead.
 * `startedMs`: start times of the trades the user has opened today; `waiting`: buys placed but not yet filled.
 */
export function tradingHoursError(a: { now: number; hours: TradingHours; startedMs: number[]; waiting: number }): string | undefined {
    const { now, hours } = a;
    return windowError(now, hours) ?? hourlyLimit(a).error;
}

/** The trading-window part of tradingHoursError alone: the refusal text when `now` is outside start-end, else undefined. */
export function windowError(now: number, hours: TradingHours): string | undefined {
    const minute = istMinuteOfDay(now);
    if (minute < minutesOf(hours.start) || minute >= minutesOf(hours.end)) return `Trading is open from ${hours.start} to ${hours.end} IST only`;
    return undefined;
}

/**
 * The per-hour part of tradingHoursError alone (the trading window is not checked): the trades started this IST clock hour, whether that reaches
 * settings.maxTradesPerHour, and when the next hour starts. The Flash Trade panel reads it (GET /order/trade-limit-status) to block its buttons.
 */
export function hourlyLimit(a: { now: number; hours: TradingHours; startedMs: number[]; waiting: number }): { reached: boolean; inHour: number; nextHourAt: number; nextHour: string; closedForDay: boolean; error?: string } {
    const { now, hours } = a;
    const thisHour = istHourKey(now);
    const inHour = a.startedMs.filter((ms) => istHourKey(ms) === thisHour).length + a.waiting;
    const nextHourAt = (thisHour + 1) * 3_600_000 - IST_OFFSET_MS;
    const nextHour = `${String((Math.floor(istMinuteOfDay(now) / 60) + 1) % 24).padStart(2, '0')}:00`;
    // The next clock hour starts at or after the window's end: no further trade can start today.
    const closedForDay = (Math.floor(istMinuteOfDay(now) / 60) + 1) * 60 >= minutesOf(hours.end);
    if (inHour < hours.maxTradesPerHour) return { reached: false, inHour, nextHourAt, nextHour, closedForDay };
    const error = `Trade limit reached: at most ${hours.maxTradesPerHour} trade${hours.maxTradesPerHour === 1 ? '' : 's'} per hour (${inHour} already this hour). ${closedForDay ? 'Trading is closed for the day' : `Next hour starts at ${nextHour} IST`}`;
    return { reached: true, inHour, nextHourAt, nextHour, closedForDay, error };
}
