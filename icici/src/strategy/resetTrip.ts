// Wording for a max-profit lockout in log lines. A max-profit latch is never released automatically: it holds for the rest of the day
// until the strategy is reset on demand (admin reset / Strategy.reset()). The only timed release left is the per-block profitCooldownSeconds
// (LegManager, BulkPcrStrategy), which is off (0) unless a block sets it.
export function profitLockoutText(): string {
    return 'for the rest of the day (reset on demand)';
}
