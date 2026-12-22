import Log from '../util/Log';
import { NiftyQuote } from '../model/model';
import { roundToTick } from '../util/tick';
import { localDayKey } from './dayKey';
import { CandleEntryStrategy } from './CandleEntryStrategy';
import { exitDistance } from './exitRules';

// Connectivity test for a machine that has not traded before (the remote server): on the FIRST NIFTY tick of the day it buys the ATM CE on every
// configured broker (kite, ant, breeze, prism), `quantity` units each, with the usual target / completeStop exit (this block's values, else
// settings). Once per day (persisted key), so a restart never buys again. The point is to prove that orders, fills and exit orders work from
// this host - not to make money - so it never re-enters after the exit.
//
// Config (config.yml):
//   quantity: 65            - per broker, whole lots
//   target: 2               - points above the fill
//   completeStop: 100       - points below the fill; an option priced at or below this gets the lowest stop (0.05) instead of an error
//   index: NIFTY, brokers: [kite, ant, breeze, prism]
export default class RemoteTradeTestStrategy extends CandleEntryStrategy {
    protected readonly logTag = `RemoteTradeTest:${this.userId}`;
    protected readonly strategyType = 'RemoteTradeTestStrategy';
    private attemptedDay: string | null = null;

    constructor(userId?: string) {
        super(userId);
        this.warnLegacyExitKeys();
    }

    // A stop distance of 100 points is larger than a cheap option's whole price: the base class would throw (and leave the fill unprotected), so
    // the stop is floored at the lowest tradable price instead.
    protected exitFor(avg: number): { targetDist: number | null; target: number | null; stop: number | undefined } {
        const rules = this.exitRules();
        const targetDist = rules.target ? exitDistance(rules.target, avg) : null;
        const stopDist = rules.stop ? exitDistance(rules.stop, avg) : null;
        if (stopDist !== null && avg - stopDist <= 0) Log.log(`[${this.logTag}] completeStop ${stopDist} is not below the fill ${avg} - stop set to 0.05`);
        return {
            targetDist,
            target: targetDist === null ? null : roundToTick(avg + targetDist),
            stop: stopDist === null ? undefined : Math.max(roundToTick(avg - stopDist), 0.05),
        };
    }

    reset(): void {
        super.reset();
        this.attemptedDay = null;
    }

    protected async onNiftyTick(quote: NiftyQuote): Promise<void> {
        const today = localDayKey();
        if (this.attemptedDay === today) return;
        const ltp = Number(quote.ltp);
        if (!(ltp > 0)) return;
        if (this.isRunning()) return;
        const key = `${today} first-tick`;
        this.attemptedDay = today; // one attempt per day per process, even if it places nothing
        if (this.cycleStarted(key)) { Log.log(`[${this.logTag}] already bought today (restart) - not buying again`); return; }
        if (this.configuredQuantity() === null) { Log.log(`[${this.logTag}] ALERT: quantity (${(this.cfg() as any).quantity}) is not a positive multiple of the lot size - not trading`); return; }
        try {
            this.exitRules();
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: ${e?.message ?? e} - not trading`);
            return;
        }
        const strike = this.atmStrike(ltp);
        Log.log(`[${this.logTag}] first tick, NIFTY ${ltp} -> BUY CE ${strike}, quantity ${this.configuredQuantity()} per broker (${this.brokers().join(', ')})`);
        await this.startCycle(key, { index: 'NIFTY', strike, right: 'CE' }, () => 1, undefined);
    }
}
