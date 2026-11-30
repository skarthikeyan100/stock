import configService from '../prism/ConfigService';
import OrderClient from '../processes/strategies/OrderClient';

// Automatic release of a max-profit latch (config.yml settings.resetTripEnabled: true; absent / false = the latch stays for the day, or follows
// profitCooldownSeconds where a strategy has it). A tripped scope that has been flat - no open position, no resting buy or sell, nothing in
// flight or unconfirmed - for RESET_TRIP_MS is released: the profit counting restarts at zero and it may buy again; the next trip does the same.
// Only the profit latch is released: loss stops, manual-review blocks and settings.combinedMaxProfit are untouched. The caller persists
// `flatSince` (so a restart keeps the wait), and never releases for a disabled strategy, after the EOD close, or on an unreadable state.
export const RESET_TRIP_MS = 10 * 60 * 1000;
export const RESET_TRIP_POLL_MS = 5000;
export const RELEASE_MESSAGE = 'MAX PROFIT latch released (flat 10 min) - counting restarts at zero';

// Read at each check, so a config.yml edit applies live.
export function resetTripEnabled(): boolean {
    return (configService.getConfig()?.settings as any)?.resetTripEnabled === true;
}

// How a trip log line describes the lockout.
export function profitLockoutText(): string {
    return resetTripEnabled() ? 'until released 10 min after it is flat (settings.resetTripEnabled)' : 'for the rest of the day';
}

// One check of a tripped scope. The wait starts when it is first seen flat and starts over when flatness is lost.
export function stepResetTrip(flat: boolean, flatSince: number | null | undefined, now = Date.now()): { flatSince: number | undefined; due: boolean } {
    if (!flat) return { flatSince: undefined, due: false };
    const since = typeof flatSince === 'number' && Number.isFinite(flatSince) && flatSince <= now ? flatSince : now;
    return { flatSince: since, due: now - since >= RESET_TRIP_MS };
}

// Does a resting buy or sell of `userId` on `broker` rest on any of these contracts (the order side's pending trackers)? Throws when unreadable.
export async function hasRestingOrders(userId: string, broker: string, tradingSymbols: Iterable<string>): Promise<boolean> {
    const client = OrderClient.getInstance();
    for (const tsym of new Set(tradingSymbols)) {
        if ((await client.getPendingSells(userId, broker, tsym)).length > 0) return true;
        if ((await client.getPendingBuys(userId, broker, tsym)).length > 0) return true;
    }
    return false;
}
