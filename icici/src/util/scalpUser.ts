// WeeklyStraddleStrategy books its half-hourly scalp buys under `<strategy userId>-Scalp`: their P&L is apart from the strategy's own, and
// settings.combinedMaxProfit / combinedMaxLoss do not count them, and their trip does not sell the scalps.
export const SCALP_SUFFIX = '-Scalp';
export const isScalpUser = (user: unknown): boolean => String(user ?? '').endsWith(SCALP_SUFFIX);
