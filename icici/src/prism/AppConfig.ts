export interface StrategyInstanceConfig {
    type: string;
    userId?: string;
    enabled: boolean;
    lossLimit?: number;
    lotLimit?: number;
    maxInvestment?: number; // per broker
    useGTT?: boolean;
    [key: string]: any;
}

export default class AppConfig {
    settings: Settings
    strategies?: StrategyInstanceConfig[];
}

// NOTE: these class defaults are NOT applied when config.yml is loaded (ConfigService casts the parsed YAML, it does not instantiate this class): the
// values in config.yml are the only ones in effect, and a key absent there is simply undefined.
export class Settings {
    minPrice = 20
    maxPrice = 150
    /** points: manual-order defaults (a user's own manualTarget / manualCompleteStop win) */
    manualTarget = 5
    manualCompleteStop = 10
    /** global strategy exits (points, "N%" or 'none'), overridden by a block's own key (strategy/exitRules.ts) */
    target?: number | string
    completeStop?: number | string
    trailingDistance = 3
    cooldownSeconds = 60
    logQuotes = false
    /** false stops the option tick history (Mongo `tickHistory`, 36 h TTL, written by the data process); absent or true = on */
    storeTicks?: boolean
    /** Which source feeds ticks to the `data` process, read at its start: 'prism' (default; the Prism capture socket) or 'ant' (AliceBlue websocket). */
    tickFeed?: 'prism' | 'ant'
    /** 'HH:mm': the one end-of-day close time for every strategy (never a per-strategy key) */
    eodCloseTime?: string
    /** 'HH:mm': earliest time ScaledHedgedStrategy (default 10:00) and HighLowStrategy (default no limit) may open a new position */
    entryStartTime?: string
    /** 'HH:mm' (default 15:45, at or after the close): when the end-of-day broker -> Mongo sync runs; `npm run sync` runs it on demand */
    eodReconcileTime?: string
    /** 0-100: share of every frontend user's lots the admin user mirrors with a real order (floor to whole lots); 0 or absent = no mirror */
    mirrorPercentage?: number
    /** while set, the EOD email API sends every user's email to this one address (subject prefixed [TEST for <user>]); remove it to email real users */
    eodEmailTestRecipient?: string
}
