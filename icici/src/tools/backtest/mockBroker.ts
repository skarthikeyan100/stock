/**
 * The one mock broker of the backtest. OrderClient is a process-wide singleton and every strategy of a run shares it, so this file
 * installs a router in its place: each OrderClient call carries the strategy's userId as its first argument, and the router hands the
 * call to that strategy's own StrategyBroker (own open/closed ledger, own resting sells, own investment cap). All strategies see the
 * same market (one price map, one clock) and never each other's fills.
 *
 * Fill model (the same as the per-strategy tools it replaces):
 *  - a market buy fills at the last tick price of the contract (no slippage, no spread), capped to whole lots under `maxInvestment`;
 *  - a buy with a limit price (grid) below the market rests: it fills at its limit on the first option tick at or below it, and is cancelled
 *    after BUY_FILL_WAIT (settings.entryTimeoutMinutes, as live) or when the strategy cancels it;
 *  - a resting limit sell fills at its limit on the first option tick at or above it;
 *  - a market sell (chunkedSquareOff) fills at the last tick price and is delivered to the strategy by the replay loop;
 *  - PCR is the latest Pcr.csv row at or before the simulated time (none yet = null, no entry, as live).
 * A method the strategy calls that is not modelled here throws "mock broker: <method> not implemented" - visible, never silently skipped.
 */
import { Trade } from '../../model/model';
import OrderClient from '../../processes/strategies/OrderClient';
import { BacktestOrderClient, ContractInfo, PcrRow } from '../backtestCsvUtils';
import { NOT_PLACED_TAG } from '../../ipc/orderProtocol';
import { BUY_FILL_WAIT } from '../../util/fillWait';

interface RestingSell { orderId: string; tsym: string; token: string; quantity: number; price: number; lot?: Lot }
// One buy fill still held: a contract can hold several (an add of AddOnStop / Averaging is its own order); each is closed by the sell bound to it.
interface Lot { qty: number; px: number; at: number; reason: string; bound: number }

// A limit buy waiting for its price: the caller's promise stays open until a tick reaches the limit or the wait ends.
interface RestingBuy { userId: string; tsym: string; token: string; quantity: number; exchange: 'NFO' | 'BFO'; limit: number; expiresAt: number; reason: string; resolve: (t: Trade) => void; reject: (e: Error) => void }

const LOT = 65;

// One closed trade: a buy fill with the sell that closed it (a leg that was added to is split back into one row per buy fill).
export interface TradeRow {
    tsym: string; qty: number; buyAt: number; buyPx: number; buyReason: string;
    sellAt: number; sellPx: number; sellReason: string; pnl: number; unrealAtExit: number;
}

export class StrategyBroker extends BacktestOrderClient {
    // Fills of market sells (chunkedSquareOff), delivered to the strategy by the replay loop: without this the strategy never books them and keeps selling.
    pendingMarketFills: Trade[] = [];
    sells = new Map<string, RestingSell[]>(); // token -> resting sells (one per leg of the contract)
    legsBought = 0;
    rows: TradeRow[] = [];
    // The strategy's latest log line (set by the engine): the reason recorded with each buy and with each market exit.
    reason: () => string = () => '';
    private exitReason = 'market sell';
    private lots = new Map<string, Lot[]>(); // tsym -> the buy fills still held, oldest first
    private seq = 0;
    private restingBuys: RestingBuy[] = [];
    // Set by the replay loop: called when a buy starts to rest, so the loop does not wait on a call that only later ticks can finish.
    onBuyRest: () => void = () => {};

    constructor(private dir: Map<string, ContractInfo>, private pcrRows: PcrRow[], private maxInvestment: number, private userName: string) {
        super(dir, 'call');
    }

    private tokenOfTsym(tsym: string): string | undefined {
        for (const c of this.dir.values()) if (c.tsym === tsym) return c.token;
        return undefined;
    }

    // maxInvestment cap for every buy (hedges included): only the whole lots that fit under the cap at the latest tick price are filled, and a
    // buy with no room for one lot is refused. Open cost = entry x quantity of every open ledger entry.
    async buyContractBare(userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, exchange: 'NFO' | 'BFO', price?: number, _broker?: unknown, opts?: { limitPrice?: number }): Promise<Trade> {
        this.legsBought++; // counts attempts, refused buys included (as the old tools did)
        const px = this.latestPrice.get(instrumentToken.slice(4));
        const limit = opts?.limitPrice;
        const rests = limit != null && px != null && px > limit;
        const price1 = rests ? limit : px;
        if (this.maxInvestment > 0 && price1 != null && price1 > 0) {
            let open = 0;
            for (const e of this.openTrades.values()) open += e.entryPrice * e.quantity;
            for (const r of this.restingBuys) open += r.limit * r.quantity; // money a resting buy may still take
            const lots = Math.floor((this.maxInvestment - open) / (price1 * LOT));
            const q = Math.min(quantity, Math.max(0, lots) * LOT);
            if (q <= 0) throw new Error(`maxInvestment ${this.maxInvestment}: no room for one lot of ${tradingSymbol} (open ${Math.round(open)})`);
            quantity = q;
        }
        if (rests) {
            return new Promise<Trade>((resolve, reject) => {
                this.restingBuys.push({ userId, tsym: tradingSymbol, token: instrumentToken, quantity, exchange, limit, expiresAt: this.currentTime + BUY_FILL_WAIT.ms, reason: this.reason(), resolve, reject });
                this.onBuyRest();
            });
        }
        const t = await super.buyContractBare(userId, tradingSymbol, instrumentToken, quantity, exchange, price);
        this.addLot(tradingSymbol, quantity, Number(t.price), this.reason());
        return t;
    }

    private addLot(tsym: string, qty: number, px: number, reason: string): void {
        const held = this.lots.get(tsym) ?? [];
        held.push({ qty, px, at: this.currentTime, reason, bound: 0 });
        this.lots.set(tsym, held);
    }

    // The resting buys of this contract the tick reaches (limit at or above it) are filled at their limit; true if any was.
    fillRestingBuys(token: string, tickPrice: number): boolean {
        const hit = this.restingBuys.filter((r) => r.token === token && tickPrice <= r.limit);
        if (hit.length === 0) return false;
        this.restingBuys = this.restingBuys.filter((r) => !hit.includes(r));
        for (const r of hit) {
            // The base class fills at the latest price, which is at or below the limit here: a limit order pays its limit.
            const key = r.token.slice(4), latest = this.latestPrice.get(key)!;
            this.latestPrice.set(key, r.limit);
            const filled = super.buyContractBare(r.userId, r.tsym, r.token, r.quantity, r.exchange); // books before its first await
            this.latestPrice.set(key, latest);
            this.addLot(r.tsym, r.quantity, r.limit, r.reason);
            filled.then(r.resolve, r.reject);
        }
        return true;
    }

    private dropRestingBuys(drop: (r: RestingBuy) => boolean, why: string): boolean {
        const gone = this.restingBuys.filter(drop);
        if (gone.length === 0) return false;
        this.restingBuys = this.restingBuys.filter((r) => !gone.includes(r));
        for (const r of gone) r.reject(new Error(`${NOT_PLACED_TAG} limit buy of ${r.tsym} @${r.limit} ${why}`));
        return true;
    }

    // Cancels the buys whose fill wait is over at the simulated time; true if any was.
    expireRestingBuys(): boolean {
        return this.dropRestingBuys((r) => this.currentTime >= r.expiresAt, 'did not fill in the wait - cancelled');
    }

    // The strategy cancels the buys it is waiting on (EOD, max profit).
    async cancelRestingLimitBuys(_u: string, p: { tradingSymbol: string }): Promise<{ filledQty: number; cancelFailed: boolean }> {
        this.dropRestingBuys((r) => r.tsym === p.tradingSymbol, 'was cancelled');
        return { filledQty: 0, cancelFailed: false };
    }

    // Closes `qty` of the contract at `price`, taking the lots in `order` (a lot may be taken in part): the ledger entry shrinks to what the other lots hold, the
    // realized P&L and one trade row per lot piece are booked per lot (a contract held as several orders is not netted).
    private closeLots(token: string, qty: number, price: number, order: Lot[]): void {
        const open = this.openTrades.get(token);
        if (!open) return;
        const held = this.lots.get(open.tsym) ?? [];
        let left = Math.min(qty, open.quantity);
        const pieces: { lot: Lot; qty: number }[] = [];
        for (const lot of order) {
            if (left <= 0) break;
            const q = Math.min(lot.qty, left);
            if (q > 0) { pieces.push({ lot, qty: q }); left -= q; }
        }
        for (const { lot, qty: q } of pieces) { lot.qty -= q; lot.bound = Math.min(lot.bound, lot.qty); }
        const rest = held.filter((l) => l.qty > 0);
        if (rest.length > 0) this.lots.set(open.tsym, rest); else this.lots.delete(open.tsym);
        const remaining = rest.reduce((a, l) => a + l.qty, 0);
        if (remaining > 0) this.openTrades.set(token, { ...open, quantity: remaining, entryPrice: rest.reduce((a, l) => a + l.px * l.qty, 0) / remaining });
        else this.openTrades.delete(token);
        let unreal = 0;
        for (const [tk, e] of this.openTrades) {
            const mk = this.latestPrice.get(tk.slice(4));
            if (mk != null) unreal += (mk - e.entryPrice) * e.quantity;
        }
        for (const { lot, qty: q } of pieces) {
            this.closedTrades.push({ tsym: open.tsym, right: open.right, entryTime: lot.at, entryPrice: lot.px, exitTime: this.currentTime, exitPrice: price, quantity: q, pnl: (price - lot.px) * q });
            this.rows.push({ tsym: open.tsym, qty: q, buyAt: lot.at, buyPx: lot.px, buyReason: lot.reason, sellAt: this.currentTime, sellPx: price, sellReason: this.exitReason, pnl: (price - lot.px) * q, unrealAtExit: unreal });
        }
    }

    // The whole contract (every lot, oldest first).
    closeLeg(token: string, price: number): void {
        const open = this.openTrades.get(token);
        if (open) this.closeLots(token, open.quantity, price, this.lots.get(open.tsym) ?? []);
    }

    async getPCR(): Promise<number | null> {
        let v: number | null = null;
        for (const r of this.pcrRows) { if (r.at <= this.currentTime) v = r.pcr; else break; }
        return v;
    }

    // A resting sell is bound to the held lot it belongs to: the unbound lot of exactly that quantity, else the oldest lots (a strategy places one sell per leg).
    async chunkedSquareOffLimit(_u: string, p: { tradingSymbol: string; instrumentId: string; quantity: number; price: number }): Promise<any> {
        const token = String(p.instrumentId);
        const held = this.lots.get(p.tradingSymbol) ?? [];
        const lot = held.find((l) => l.qty - l.bound === p.quantity) ?? held.find((l) => l.qty - l.bound > 0);
        if (lot) lot.bound += Math.min(p.quantity, lot.qty - lot.bound);
        const list = this.sells.get(token) ?? [];
        list.push({ orderId: `SELL_${++this.seq}`, tsym: p.tradingSymbol, token, quantity: p.quantity, price: p.price, lot });
        this.sells.set(token, list);
        return { quantity: p.quantity };
    }

    // Every resting sell of the contract goes (as at the broker: the cancel takes them all).
    async cancelRestingLimitSells(_u: string, p: { tradingSymbol: string }): Promise<{ filledQty: number; cancelFailed: boolean }> {
        const token = this.tokenOfTsym(p.tradingSymbol);
        if (token) { this.sells.delete(token); for (const l of this.lots.get(p.tradingSymbol) ?? []) l.bound = 0; }
        return { filledQty: 0, cancelFailed: false };
    }

    async getPendingSells(_u: string, _b: string, tsym: string): Promise<{ quantity: number; price: number }[]> {
        const token = this.tokenOfTsym(tsym);
        return (token ? this.sells.get(token) ?? [] : []).map((s) => ({ quantity: s.quantity, price: s.price }));
    }

    // The entry price of the leg the strategy is about to sell at market (AddOnStopVariant): the market sell takes the lot bought at it.
    private sellHint?: number;
    async setSellHint(_u: string, entry: number): Promise<void> { this.sellHint = entry; }

    // A market sell of `quantity`: the lot of exactly that quantity (the one with the highest buy price, the first to fall to a stop), else the oldest lots. The
    // strategy's exit has cancelled the contract's resting sells first.
    async chunkedSquareOff(_u: string, p: { tradingSymbol: string; quantity: number }): Promise<any> {
        const token = this.tokenOfTsym(p.tradingSymbol);
        if (!token) throw new Error(`unknown contract ${p.tradingSymbol}`);
        const price = this.latestPrice.get(token.slice(4));
        if (price == null) throw new Error(`No known price for ${p.tradingSymbol} at sell time`);
        this.exitReason = `market exit: ${this.reason()}`;
        const held = this.lots.get(p.tradingSymbol) ?? [];
        const hint = this.sellHint; this.sellHint = undefined;
        const exacts = held.filter((l) => l.qty === p.quantity);
        const exact = (hint != null ? exacts.sort((a, b) => Math.abs(a.px - hint) - Math.abs(b.px - hint))[0] : undefined) ?? exacts.sort((a, b) => b.px - a.px)[0];
        this.closeLots(token, p.quantity, price, exact ? [exact] : held);
        this.exitReason = 'market sell';
        const mf = new Trade();
        mf.tsym = p.tradingSymbol; mf.token = token; mf.quantity = p.quantity; mf.price = price; mf.lastTradePrice = price;
        mf.action = 'Sell'; mf.status = 'COMPLETE'; mf.user = this.userName;
        this.pendingMarketFills.push(mf);
        return { quantity: p.quantity };
    }

    // The resting sells of this contract the tick reaches (limit at or below it): each is removed, books its lot's close and is returned as a fill for the strategy.
    fillRestingSell(token: string, tickPrice: number): Trade[] {
        const list = this.sells.get(token);
        if (!list) return [];
        const hit = list.filter((r) => tickPrice >= r.price);
        if (hit.length === 0) return [];
        const keep = list.filter((r) => !(tickPrice >= r.price));
        if (keep.length > 0) this.sells.set(token, keep); else this.sells.delete(token);
        return hit.map((rest) => {
            this.exitReason = 'target: resting limit sell filled';
            const held = this.lots.get(rest.tsym) ?? [];
            this.closeLots(token, rest.quantity, rest.price, rest.lot && held.includes(rest.lot) ? [rest.lot, ...held.filter((l) => l !== rest.lot)] : held);
            this.exitReason = 'market sell';
            const t = new Trade();
            t.tsym = rest.tsym; t.token = token; t.quantity = rest.quantity; t.price = rest.price; t.lastTradePrice = rest.price;
            t.action = 'Sell'; t.status = 'COMPLETE'; t.user = this.userName;
            return t;
        });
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
