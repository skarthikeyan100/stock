/**
 * The one mock broker of the backtest. OrderClient is a process-wide singleton and every strategy of a run shares it, so this file
 * installs a router in its place: each OrderClient call carries the strategy's userId as its first argument, and the router hands the
 * call to that strategy's own StrategyBroker (own open/closed ledger, own resting sells, own investment cap). All strategies see the
 * same market (one price map, one clock) and never each other's fills.
 *
 * Fill model (the same as the per-strategy tools it replaces):
 *  - a market buy fills at the last tick price of the contract (no slippage, no spread), capped to whole lots under `maxInvestment`;
 *  - a resting limit sell fills at its limit on the first option tick at or above it;
 *  - a market sell (chunkedSquareOff) fills at the last tick price and is delivered to the strategy by the replay loop;
 *  - PCR is the latest Pcr.csv row at or before the simulated time (none yet = null, no entry, as live).
 * A method the strategy calls that is not modelled here throws "mock broker: <method> not implemented" - visible, never silently skipped.
 */
import { Trade } from '../../model/model';
import OrderClient from '../../processes/strategies/OrderClient';
import { BacktestOrderClient, ContractInfo, PcrRow } from '../backtestCsvUtils';

interface RestingSell { orderId: string; tsym: string; token: string; quantity: number; price: number }

const LOT = 65;

// One closed trade: a buy fill with the sell that closed it (a leg that was added to is split back into one row per buy fill).
export interface TradeRow {
    tsym: string; qty: number; buyAt: number; buyPx: number; buyReason: string;
    sellAt: number; sellPx: number; sellReason: string; pnl: number; unrealAtExit: number;
}
interface BuyFill { qty: number; px: number; at: number; reason: string }

export class StrategyBroker extends BacktestOrderClient {
    // Fills of market sells (chunkedSquareOff), delivered to the strategy by the replay loop: without this the strategy never books them and keeps selling.
    pendingMarketFills: Trade[] = [];
    sells = new Map<string, RestingSell>(); // token -> resting sell
    legsBought = 0;
    rows: TradeRow[] = [];
    // The strategy's latest log line (set by the engine): the reason recorded with each buy and with each market exit.
    reason: () => string = () => '';
    private exitReason = 'market sell';
    private sinceClose = new Map<string, BuyFill[]>(); // tsym -> buy fills since that contract's last close
    private seq = 0;

    constructor(private dir: Map<string, ContractInfo>, private pcrRows: PcrRow[], private maxInvestment: number, private userName: string) {
        super(dir, 'call');
    }

    private tokenOfTsym(tsym: string): string | undefined {
        for (const c of this.dir.values()) if (c.tsym === tsym) return c.token;
        return undefined;
    }

    // maxInvestment cap for every buy (hedges included): only the whole lots that fit under the cap at the latest tick price are filled, and a
    // buy with no room for one lot is refused. Open cost = entry x quantity of every open ledger entry.
    async buyContractBare(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, exchange: 'NFO' | 'BFO', price?: number): Promise<Trade> {
        this.legsBought++; // counts attempts, refused buys included (as the old tools did)
        const px = this.latestPrice.get(instrumentToken.slice(4));
        if (this.maxInvestment > 0 && px != null && px > 0) {
            let open = 0;
            for (const e of this.openTrades.values()) open += e.entryPrice * e.quantity;
            const lots = Math.floor((this.maxInvestment - open) / (px * LOT));
            const q = Math.min(quantity, Math.max(0, lots) * LOT);
            if (q <= 0) throw new Error(`maxInvestment ${this.maxInvestment}: no room for one lot of ${tradingSymbol} (open ${Math.round(open)})`);
            quantity = q;
        }
        const t = await super.buyContractBare(userId, tradingSymbol, instrumentToken, quantity, exchange, price);
        const fills = this.sinceClose.get(tradingSymbol) ?? [];
        fills.push({ qty: quantity, px: Number(t.price), at: this.currentTime, reason: this.reason() });
        this.sinceClose.set(tradingSymbol, fills);
        return t;
    }

    // Every close goes through here: books the ledger entry, then the trade rows (one per buy fill when the fills add up to the closed quantity).
    closeLeg(token: string, price: number): void {
        const open = this.openTrades.get(token);
        if (!open) return;
        let unreal = 0;
        for (const [tk, e] of this.openTrades) {
            if (tk === token) continue;
            const mk = this.latestPrice.get(tk.slice(4));
            if (mk != null) unreal += (mk - e.entryPrice) * e.quantity;
        }
        const fills = this.sinceClose.get(open.tsym) ?? [];
        this.sinceClose.delete(open.tsym);
        const sum = fills.reduce((a, f) => a + f.qty, 0);
        const parts: BuyFill[] = sum === open.quantity && fills.length > 0 ? fills : [{ qty: open.quantity, px: open.entryPrice, at: open.entryTime, reason: 'blended (the buy fills did not add up)' }];
        parts.forEach((f) => this.rows.push({
            tsym: open.tsym, qty: f.qty, buyAt: f.at, buyPx: f.px, buyReason: f.reason, sellAt: this.currentTime, sellPx: price,
            sellReason: this.exitReason, pnl: (price - f.px) * f.qty, unrealAtExit: unreal,
        }));
        super.closeLeg(token, price);
    }

    async getPCR(): Promise<number | null> {
        let v: number | null = null;
        for (const r of this.pcrRows) { if (r.at <= this.currentTime) v = r.pcr; else break; }
        return v;
    }

    async chunkedSquareOffLimit(_u: string, p: { tradingSymbol: string; instrumentId: string; quantity: number; price: number }): Promise<any> {
        const token = String(p.instrumentId);
        this.sells.set(token, { orderId: `SELL_${++this.seq}`, tsym: p.tradingSymbol, token, quantity: p.quantity, price: p.price });
        return { quantity: p.quantity };
    }

    async cancelRestingLimitSells(_u: string, p: { tradingSymbol: string }): Promise<{ filledQty: number; cancelFailed: boolean }> {
        const token = this.tokenOfTsym(p.tradingSymbol);
        if (token) this.sells.delete(token);
        return { filledQty: 0, cancelFailed: false };
    }

    async getPendingSells(_u: string, _b: string, tsym: string): Promise<{ quantity: number }[]> {
        const token = this.tokenOfTsym(tsym);
        const s = token ? this.sells.get(token) : undefined;
        return s ? [{ quantity: s.quantity }] : [];
    }

    async chunkedSquareOff(_u: string, p: { tradingSymbol: string; quantity: number }): Promise<any> {
        const token = this.tokenOfTsym(p.tradingSymbol);
        if (!token) throw new Error(`unknown contract ${p.tradingSymbol}`);
        const price = this.latestPrice.get(token.slice(4));
        if (price == null) throw new Error(`No known price for ${p.tradingSymbol} at sell time`);
        this.exitReason = `market exit: ${this.reason()}`;
        this.closeLeg(token, price);
        this.exitReason = 'market sell';
        const mf = new Trade();
        mf.tsym = p.tradingSymbol; mf.token = token; mf.quantity = p.quantity; mf.price = price; mf.lastTradePrice = price;
        mf.action = 'Sell'; mf.status = 'COMPLETE'; mf.user = this.userName;
        this.pendingMarketFills.push(mf);
        return { quantity: p.quantity };
    }

    // The resting sell of this contract if the tick reaches its limit: removes it, books the close and returns the fill for the strategy.
    fillRestingSell(token: string, tickPrice: number): Trade | null {
        const rest = this.sells.get(token);
        if (!rest || !(tickPrice >= rest.price)) return null;
        this.sells.delete(token);
        this.exitReason = 'target: resting limit sell filled';
        this.closeLeg(token, rest.price);
        this.exitReason = 'market sell';
        const t = new Trade();
        t.tsym = rest.tsym; t.token = token; t.quantity = rest.quantity; t.price = rest.price; t.lastTradePrice = rest.price;
        t.action = 'Sell'; t.status = 'COMPLETE'; t.user = this.userName;
        return t;
    }
}

export class BrokerRouter {
    readonly brokers = new Map<string, StrategyBroker>();

    add(userId: string, broker: StrategyBroker): void { this.brokers.set(userId, broker); }

    // Replaces OrderClient's singleton for the rest of the process.
    install(): void {
        const brokers = this.brokers;
        const sample = brokers.values().next().value as StrategyBroker | undefined;
        const proxy = new Proxy({}, {
            get(_t, prop) {
                if (typeof prop === 'symbol' || prop === 'then') return undefined; // not a method call: keeps the proxy safe to await / log
                const name = String(prop);
                const modelled = !!sample && typeof (sample as any)[name] === 'function';
                return async (userId: unknown, ...rest: unknown[]) => {
                    if (!modelled) throw new Error(`mock broker: ${name} not implemented`);
                    const b = brokers.get(String(userId));
                    if (!b) throw new Error(`mock broker: ${name} called with unknown user ${String(userId)}`);
                    return (b as any)[name](userId, ...rest);
                };
            },
        });
        (OrderClient as any).instance = proxy;
    }
}
