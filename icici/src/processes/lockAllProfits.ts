import Log from '../util/Log';
import configService from '../prism/ConfigService';
import { FRONTEND_STRATEGY_TYPE } from '../util/frontendUsers';
import type OrderClient from './strategies/OrderClient';

// The lock-profits action behind POST /order/lock-profits and the combinedMaxProfit monitor (one code path for both): (1) writes enabled: false on every
// enabled strategy to config.yml (one atomic write, hot-reloaded by every process), so nothing can buy behind the lock; a write that fails stops
// here with nothing sold. (2) The order process cancels resting buys and sells every open long of a strategy, and of the frontend users listed on the
// FrontendStrategy block, with limit sells at the locked price (order/lockProfits.ts). The FrontendStrategy block itself is never disabled: only its `users` are read.
export async function disableAllAndLockProfits(orderClient: OrderClient, opts: { broker?: string; skipScalps?: boolean } = {}): Promise<{ disabledStrategies: string[]; lock: any }> {
    const cfg = configService.getConfig();
    const toDisable = (cfg.strategies || []).filter((s: any) => s.enabled && s.type !== FRONTEND_STRATEGY_TYPE);
    const disabledStrategies = toDisable.map((s: any) => s.userId || s.type);
    toDisable.forEach((s: any) => { s.enabled = false; });
    if (toDisable.length) { // nothing to disable (a repeat call): config.yml is left as it is
        try {
            configService.writeConfig(cfg);
        } catch (writeErr) {
            toDisable.forEach((s: any) => { s.enabled = true; }); // the file was not changed: this process's copy must not claim it was
            throw writeErr;
        }
        configService.reloadNow();
    }
    if (disabledStrategies.length) Log.log(`[lockProfits] disabled in config.yml: ${disabledStrategies.join(', ')}`);
    const lock = await orderClient.lockProfits({ broker: opts.broker, skipScalps: opts.skipScalps });
    return { disabledStrategies, lock };
}
