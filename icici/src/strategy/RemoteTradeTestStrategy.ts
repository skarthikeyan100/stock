import Log from '../util/Log';
import configService from '../prism/ConfigService';
import OrderClient from '../processes/strategies/OrderClient';
import { Strategy } from './strategy';
import { NiftyQuote, OptionQuote, Trade } from '../model/model';
import { roundToTick } from '../util/tick';
import { configuredBrokersOf } from '../util/brokerName';

// TEMPORARY test strategy (to be removed once trading from the remote server is proven). Standalone: no legs, cycles, state file or exit
// management. While the block is enabled, the next NIFTY tick buys the ATM CE on every configured broker (limit at the central order price).
// When a buy fills, it places the sells at once: target (fill + `target`) and stop (fill - `completeStop`) through attachProtection, or a resting
// limit sell at the target where the broker has no such primitive (Breeze). When every broker has its sell orders placed (or its buy failed) the
// block is set to enabled: false in config.yml. Enable it again to run again.
//
// Config: quantity (per broker, units), target (points), completeStop (points), index: NIFTY, brokers: [kite, ant, breeze]
interface TestLeg { broker: string; tsym: string; token: string; exchange: 'NFO' | 'BFO'; qty: number; orderId?: string; filled: number; bought: number; done: boolean }

export default class RemoteTradeTestStrategy extends Strategy {
    name = 'RemoteTradeTestStrategy';
    private legs = new Map<string, TestLeg>();
    private started = false;
    private tag = `RemoteTradeTest:${this.userId}`;

    receive() { }
    processOptionQuote(_quote: OptionQuote) { }

    private cfg(): any {
        return configService.getInstanceConfig(this.name, this.userId);
    }

    async processNiftyQuote(quote: NiftyQuote): Promise<void> {
        const ltp = Number(quote.ltp);
        if (!this.enabled || this.started || !(ltp > 0)) return;
        this.started = true;
        const cfg = this.cfg();
        const qty = Number(cfg.quantity);
        const strike = Math.round(ltp / 50) * 50;
        const brokers = configuredBrokersOf(cfg);
        Log.log(`[${this.tag}] NIFTY ${ltp} -> BUY CE ${strike}, ${qty} per broker (${brokers.join(', ')})`);
        const oc = OrderClient.getInstance();
        for (const broker of brokers) {
            try {
                const c = await oc.resolveOptionContract(this.userId, { broker: broker as any, index: 'NIFTY', strike, right: 'CE' });
                const price = roundToTick((await oc.getOrderPrice(this.userId, { tradingSymbol: c.tsym, token: c.token, exchange: c.exchange, side: 'BUY', broker })).price);
                const leg: TestLeg = { broker, tsym: c.tsym, token: c.token, exchange: c.exchange, qty, filled: 0, bought: 0, done: false };
                this.legs.set(broker, leg);
                const { orderId } = await oc.placeLimitBuyBare(this.userId, c.tsym, c.token, qty, price, c.exchange, broker as any);
                leg.orderId = String(orderId);
                Log.log(`[${this.tag}] ${broker}: limit BUY ${c.tsym} qty=${qty} @ ${price} placed (order ${orderId})`);
            } catch (e: any) {
                Log.log(`[${this.tag}] ${broker}: buy failed: ${e?.message ?? e}`);
                const leg = this.legs.get(broker);
                if (leg) leg.done = true; else this.legs.set(broker, { broker, tsym: '', token: '', exchange: 'NFO', qty, filled: 0, bought: 0, done: true });
            }
        }
        await this.finishIfDone();
    }

    updateTrade = async (trade: Trade): Promise<void> => {
        if (!this.enabled || trade.action !== 'Buy') return;
        const leg = this.legs.get(String(trade.broker ?? 'kite'));
        if (!leg || leg.done || leg.tsym !== trade.tsym) return;
        leg.filled += Number(trade.quantity) || 0;
        leg.bought += (Number(trade.quantity) || 0) * (Number(trade.price) || 0);
        if (leg.filled < leg.qty) return; // wait for the whole quantity
        leg.done = true; // one set of sells per leg
        const avg = leg.bought / leg.filled;
        const cfg = this.cfg();
        const target = roundToTick(avg + Number(cfg.target));
        const stop = Math.max(roundToTick(avg - Number(cfg.completeStop)), 0.05);
        const oc = OrderClient.getInstance();
        try {
            const res = await oc.attachProtection(this.userId, { broker: leg.broker as any, tradingSymbol: leg.tsym, targetPrice: target, stopLossPrice: stop });
            Log.log(`[${this.tag}] ${leg.broker} ${leg.tsym}: filled ${leg.filled} @ avg ${avg.toFixed(2)} - target ${target} / stop ${stop} placed via ${res.mode}`);
        } catch (e: any) {
            try {
                await oc.brokerPlaceLimitSellBare(this.userId, { broker: leg.broker as any, tradingSymbol: leg.tsym, instrumentToken: leg.token, quantity: leg.filled, price: target, exchange: leg.exchange });
                Log.log(`[${this.tag}] ${leg.broker} ${leg.tsym}: filled ${leg.filled} @ avg ${avg.toFixed(2)} - no stop primitive (${e?.message ?? e}); resting sell ${leg.filled} @ ${target} placed`);
            } catch (e2: any) {
                Log.log(`[${this.tag}] ALERT: ${leg.broker} ${leg.tsym}: filled ${leg.filled} but the sell failed: ${e2?.message ?? e2}`);
            }
        }
        await this.finishIfDone();
    };

    onOrderCancelled = async (n: any): Promise<void> => {
        if (!this.enabled || n.action !== 'Buy') return;
        const leg = this.legs.get(String(n.broker));
        if (!leg || leg.done || leg.tsym !== n.tradingSymbol) return;
        leg.done = true;
        Log.log(`[${this.tag}] ${leg.broker}: buy ${n.orderId} ${n.reason} - nothing to sell`);
        await this.finishIfDone();
    };

    private async finishIfDone(): Promise<void> {
        if (this.legs.size === 0 || [...this.legs.values()].some((l) => !l.done)) return;
        try {
            const cfg = configService.getConfig();
            const block = (cfg.strategies || []).find((b) => b.type === this.name && (b.userId || b.type) === this.userId);
            if (block?.enabled) {
                block.enabled = false;
                configService.writeConfig(cfg);
                configService.reloadNow();
            }
            this.enabled = false;
            this.legs.clear();
            this.started = false;
            Log.log(`[${this.tag}] sells placed - set enabled: false in config.yml; set it to true to run again`);
        } catch (e: any) {
            Log.log(`[${this.tag}] ALERT: could not set enabled: false in config.yml - set it by hand: ${e?.message ?? e}`);
        }
    }
}
