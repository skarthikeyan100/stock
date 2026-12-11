import configService from '../prism/ConfigService';

// Strategy types whose stop-loss exit is a LIMIT sell at the CALCULATED stop price (average entry minus the configured completeStop), never priced
// from the bid / LTP and never re-priced lower; it rests until filled (user's rule 2026-12-01, ExpiryStrategy only; order/stopSell.ts). Read from
// config.yml by userId (every entry of the type, enabled or not), so it holds across a restart without anything stored on the position. Every
// other exit (target, end of day, lock profits, max-profit locks, square-off) and every other strategy is unchanged.
const CALCULATED_STOP_TYPES: ReadonlySet<string> = new Set(['ExpiryStrategy', 'ExpiryRocStrategy']);

export function usesCalculatedStop(userId: string): boolean {
    return configService.getInstances().some((c) => CALCULATED_STOP_TYPES.has(c.type) && (c.userId || c.type) === userId);
}
