import Log from '../util/Log';
import configService from '../prism/ConfigService';
import { NiftyQuote } from '../model/model';
import { roundToTick } from '../util/tick';
import { localDayKey } from './dayKey';
import { CandleEntryStrategy } from './CandleEntryStrategy';
import { exitDistance } from './exitRules';

// Connectivity test for a machine that has not traded before (the remote server), run ON DEMAND: while the block is enabled in config.yml and
// nothing is open, the next NIFTY tick buys the ATM CE on every configured broker, `quantity` units each, with the usual target / completeStop
// exit (this block's values, else settings). When the cycle is over (every leg sold out, or its entry refused / cancelled) the strategy sets its own
// block to enabled: false in config.yml and does nothing more; enabling it again runs it again. The point is to prove that orders, fills and exit
// orders work from this host, so it never re-enters on its own.
//
// Config (config.yml):
//   quantity: 65            - per broker, whole lots
//   target: 2               - points above the fill
//   completeStop: 100       - points below the fill; an option priced at or below this gets the lowest stop (0.05) instead of an error
//   index: NIFTY, brokers: [kite, ant, breeze]
export default class RemoteTradeTestStrategy extends CandleEntryStrategy {
    protected readonly logTag = `RemoteTradeTest:${this.userId}`;
    protected readonly strategyType = 'RemoteTradeTestStrategy';
    private starting = false;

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

    protected async onNiftyTick(quote: NiftyQuote): Promise<void> {
        const ltp = Number(quote.ltp);
        if (!(ltp > 0) || this.starting || this.isRunning()) return;
        if (this.configuredQuantity() === null) { Log.log(`[${this.logTag}] ALERT: quantity (${(this.cfg() as any).quantity}) is not a positive multiple of the lot size - not trading`); return; }
        try {
            this.exitRules();
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: ${e?.message ?? e} - not trading`);
            return;
        }
        this.starting = true;
        try {
            const key = `${localDayKey()} run ${Date.now()}`; // one key per run: enabling the block again is a new run
            const strike = this.atmStrike(ltp);
            Log.log(`[${this.logTag}] enabled and idle, NIFTY ${ltp} -> BUY CE ${strike}, quantity ${this.configuredQuantity()} per broker (${this.brokers().join(', ')})`);
            await this.startCycle(key, { index: 'NIFTY', strike, right: 'CE' }, () => 1, undefined);
        } finally {
            this.starting = false;
        }
    }

    // The run is over: the block is set to enabled: false in config.yml (the switch lives there, hot-reloaded), and this instance stops at once.
    protected async onCycleEnded(): Promise<void> {
        if (!this.enabled) return;
        try {
            const cfg = configService.getConfig();
            const block = (cfg.strategies || []).find((b) => b.type === this.strategyType && (b.userId || b.type) === this.userId);
            if (block && block.enabled) {
                block.enabled = false;
                configService.writeConfig(cfg);
                configService.reloadNow();
            }
            this.enabled = false;
            Log.log(`[${this.logTag}] test run finished - set enabled: false in config.yml; set it to true to run again`);
        } catch (e: any) {
            Log.log(`[${this.logTag}] ALERT: test run finished but enabled: false could not be written to config.yml - set it by hand (it will buy again on the next tick): ${e?.message ?? e}`);
        }
    }
}
