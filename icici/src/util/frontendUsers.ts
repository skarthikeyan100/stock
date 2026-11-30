// The FrontendStrategy block of config.yml lists the frontend users who count as a strategy: lock profits sells their positions,
// settings.combinedMaxProfit counts them and `status` shows them. Only `users` is read; the block has no enabled / brokers / maxProfit.
// Pure: no imports of strategies or the config service.
import { isRealUser } from './realUser';

export const FRONTEND_STRATEGY_TYPE = 'FrontendStrategy';

/** The listed users, lower-cased. Empty without a block: then no frontend user counts. */
export function frontendUsers(strategies: Array<{ type?: string; users?: unknown }> | undefined | null): Set<string> {
    return new Set((strategies ?? []).filter((s) => s?.type === FRONTEND_STRATEGY_TYPE && Array.isArray(s.users))
        .flatMap((s) => (s.users as unknown[]).map((u) => String(u).trim().toLowerCase()))
        .filter(Boolean));
}

/** Whether lock profits and the combined profit limit take this owner: every strategy, and the listed frontend users. */
export const isLockOwner = (user: unknown, listed: Set<string>): boolean => !isRealUser(user) || listed.has(String(user).trim().toLowerCase());
