// Shared by dataProcess.ts, tokenRouter.ts and DataClient.ts - which tick feed a token's ticks come from. Since Part B (2026-12-16) there is
// ONE feed: the Prism capture's tick socket (PrismDataStream in the `data` process). The label 'ant' now just means "the exchange-token
// feed": Kite, ANT, Breeze, Prism and paper all use the same NSE/BSE/NFO/BFO exchange tokens (NIFTY17NOV26P25400 is 45407 in every contract
// master), so every broker's positions are ticked from it. ANT and Breeze do orders and order notifications only. 'breeze' and 'prism' stay
// in the type only so a stray source value still type-checks; nothing routes to them (11:55 2026-11-11: RuleBased's Prism buy registered its
// token on a 'prism' feed the data process does not have - "Unknown feed source: prism" - so its tick-driven exit never ran).
export type FeedSource = 'ant' | 'breeze' | 'prism';

export const DEFAULT_FEED_SOURCE: FeedSource = 'ant';

export const BROKER_TO_FEED_SOURCE: Record<string, FeedSource> = {
    kite: 'ant',
    ant: 'ant',
    breeze: 'ant', // Breeze legs are keyed by the same exchange tokens; their ticks come from the one feed
    prism: 'ant',
    paper: 'ant', // paper positions are priced from ANT's ticks
};
