/**
 * The one mock broker of the backtest (the order process and every broker behind it). OrderClient is a process-wide singleton and every strategy of a run shares it, so this file
 * installs a router in its place: each OrderClient call carries the strategy's userId as its first argument, and the router hands the
 * call to that strategy's own StrategyBroker (own open/closed ledger, own resting sells, own investment cap). All strategies see the
 * same market (one price map, one clock) and never each other's fills.
 *
 * Fill model (the same as the per-strategy tools it replaces):
 *  - a market buy fills at the last tick price of the contract (no slippage, no spread), capped to whole lots under `maxInvestment`;
 *  - a buy with a limit price (grid) below the market rests: it fills at its limit on the first option tick at or below it, and is cancelled
 *    after BUY_FILL_WAIT (settings.entryTimeoutMinutes, as live) or when the strategy cancels it;
 *  - a resting limit sell fills at its limit on the first option tick at or above it;
 *  - a market sell (chunkedSquareOff) fills at the last tick price;
 *  - every fill, buys included, is also pushed to the strategy (`onFill`), as the order process notifies each one;
 *  - PCR is the latest Pcr.csv row at or before the simulated time (none yet = null, no entry, as live).
 * A method the strategy calls that is not modelled here throws "mock broker: <method> not implemented" and fails the run (BrokerRouter.unmodelled).
 */
import { Trade } from '../../model/model';
import OrderClient from '../../processes/strategies/OrderClient';
import { BacktestOrderClient, ContractInfo, PcrRow, contractKey } from '../backtestCsvUtils';
import { CALL, PUT } from '../../constants';
import { NOT_PLACED_TAG } from '../../ipc/orderProtocol';
import { BUY_FILL_WAIT, HEDGE_BUY_FILL_WAIT } from '../../util/fillWait';

interface RestingSell { orderId: string; tsym: string; token: string; quantity: number; price: number; broker: string; lot?: Lot }
// One buy fill still held: a contract can hold several (an add of AddOnStop / Averaging is its own order); each is closed by the sell bound to it.
interface Lot { qty: number; px: number; at: number; reason: string; bound: number }

// A limit buy waiting for its price until a tick reaches the limit or the wait ends. A buyContractBare caller's promise stays open meanwhile
// (resolve / reject); a placeLimitBuyBare order only has its fill pushed.
interface RestingBuy { orderId: string; tsym: string; token: string; quantity: number; broker: string; limit: number; expiresAt: number; atMarket?: boolean; reason: string; resolve?: (t: Trade) => void; reject?: (e: Error) => void }

const LOT = 65;

// One closed trade: a buy fill with the sell that closed it (a leg that was added to is split back into one row per buy fill).
export interface TradeRow {
    tsym: string; qty: number; buyAt: number; buyPx: number; buyReason: string;
    sellAt: number; sellPx: number; sellReason: string; pnl: number; unrealAtExit: number;
}

export class StrategyBroker extends BacktestOrderClient {
    // The order process's fill notification: the trade and the open quantity of its contract after it was booked.
    onFill: (trade: Trade, openQuantity: number) => void = () => {};
    sells = new Map<string, RestingSell[]>(); // token -> resting sells (one per leg of the contract)
    legsBought = 0;
    rows: TradeRow[] = [];
    // The strategy's latest log line (set by the engine): the reason recorded with each buy and with each market exit.
    reason: () => string = () => '';
    private exitReason = 'market sell';
    private lots = new Map<string, Lot[]>(); // tsym -> the buy fills still held, oldest first
    private static seq = 0; // order ids are unique across the variants, as at one broker
    private restingBuys: RestingBuy[] = [];

    constructor(private dir: Map<string, ContractInfo>, private pcrRows: PcrRow[], private maxInvestment: number, private userName: string, private broker = 'kite') {
        super(dir, 'call');
    }

    private tokenOfTsym(tsym: string): string | undefined {
        for (const c of this.dir.values()) if (c.tsym === tsym) return c.token;
        return undefined;
    }

    private nextId(): string { return `BT${++StrategyBroker.seq}`; }

    private notify(action: 'Buy' | 'Sell', tsym: string, token: string, quantity: number, price: number, broker: string, orderId: string): Trade {
        const t = new Trade();
        t.tsym = tsym; t.token = token; t.quantity = quantity; t.price = price; t.lastTradePrice = price;
        t.action = action; t.status = 'COMPLETE'; t.user = this.userName; t.broker = broker as any; t.brokerOrderId = orderId;
        this.onFill(Object.assign(new Trade(), t), this.openTrades.get(token)?.quantity ?? 0);
        return t;
    }

    private book(tsym: string, token: string, quantity: number, price: number, broker: string, orderId: string, reason: string): Trade {
        const right = this.dir.get(token.slice(4))!.optionType === 'CE' ? CALL : PUT;
        this.openLeg(token, tsym, right, quantity, price);
        this.addLot(tsym, quantity, price, reason);
        return this.notify('Buy', tsym, token, quantity, price, broker, orderId);
    }

    // maxInvestment cap for every buy (hedges included): only the whole lots that fit under the cap at `price` are bought, and a buy with no
    // room for one lot is refused. Open cost = entry x quantity of every open ledger entry plus what resting buys may still take.
    private capped(tsym: string, quantity: number, price: number): number {
        if (!(this.maxInvestment > 0 && price > 0)) return quantity;
        let open = 0;
        for (const e of this.openTrades.values()) open += e.entryPrice * e.quantity;
        for (const r of this.restingBuys) open += r.limit * r.quantity;
        const q = Math.min(quantity, Math.max(0, Math.floor((this.maxInvestment - open) / (price * LOT))) * LOT);
        if (q <= 0) throw new Error(`maxInvestment ${this.maxInvestment}: no room for one lot of ${tsym} (open ${Math.round(open)})`);
        return q;
    }

    private priceOf(tsym: string, token: string): number {
        const price = this.latestPrice.get(token.slice(4));
        if (price == null || !this.dir.has(token.slice(4))) throw new Error(`No known price for ${tsym}`);
        return price;
    }

    private rest(r: Omit<RestingBuy, 'expiresAt' | 'reason'>): void {
        this.restingBuys.push({ ...r, expiresAt: this.currentTime + (r.atMarket ? HEDGE_BUY_FILL_WAIT.ms : BUY_FILL_WAIT.ms), reason: this.reason() });
    }

    async buyContractBare(_userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, _exchange: 'NFO' | 'BFO', _price?: number, broker?: string, opts?: { limitPrice?: number; hedgeMarket?: boolean }): Promise<Trade> {
        this.legsBought++; // counts attempts, refused buys included
        const px = this.priceOf(tradingSymbol, instrumentToken);
        const limit = opts?.limitPrice;
        const rests = limit != null && px > limit;
        quantity = this.capped(tradingSymbol, quantity, rests ? limit : px);
        const order = { orderId: this.nextId(), tsym: tradingSymbol, token: instrumentToken, quantity, broker: broker ?? this.broker };
        const atMarket = opts?.hedgeMarket === true && (order.broker === 'kite' || order.broker === 'breeze'); // as chunkedOrder
        if (rests) return new Promise<Trade>((resolve, reject) => this.rest({ ...order, limit, atMarket, resolve, reject }));
        return this.book(order.tsym, order.token, quantity, px, order.broker, order.orderId, this.reason());
    }

    async placeLimitBuyBare(_userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, price: number, _exchange: 'NFO' | 'BFO', broker?: string): Promise<{ orderId: string }> {
        this.legsBought++;
        quantity = this.capped(tradingSymbol, quantity, price);
        const orderId = this.nextId();
        this.rest({ orderId, tsym: tradingSymbol, token: instrumentToken, quantity, broker: broker ?? this.broker, limit: price });
        return { orderId };
    }

    async sellContractBare(_userId: string, tradingSymbol: string, instrumentToken: string, quantity: number, _exchange: 'NFO' | 'BFO'): Promise<Trade> {
        const price = this.priceOf(tradingSymbol, instrumentToken);
        this.exitReason = `market exit: ${this.reason()}`;
        this.closeLots(instrumentToken, quantity, price, this.lots.get(tradingSymbol) ?? []);
        this.exitReason = 'market sell';
        return this.notify('Sell', tradingSymbol, instrumentToken, quantity, price, this.broker, this.nextId());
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
            const t = this.book(r.tsym, r.token, r.quantity, r.limit, r.broker, r.orderId, r.reason);
            r.resolve?.(t);
        }
        return true;
    }

    private dropRestingBuys(drop: (r: RestingBuy) => boolean, why: string): boolean {
        const gone = this.restingBuys.filter(drop);
        if (gone.length === 0) return false;
        this.restingBuys = this.restingBuys.filter((r) => !gone.includes(r));
        for (const r of gone) r.reject?.(new Error(`${NOT_PLACED_TAG} limit buy of ${r.tsym} @${r.limit} ${why}`));
        return true;
    }

    // Cancels the buys whose fill wait is over at the simulated time; true if any was.
    // A hedge buy (atMarket) is bought at the market then instead, as live does after HEDGE_BUY_FILL_WAIT.
    expireRestingBuys(): boolean {
        const late = this.restingBuys.filter((r) => r.atMarket && this.currentTime >= r.expiresAt);
        this.restingBuys = this.restingBuys.filter((r) => !late.includes(r));
        for (const r of late) r.resolve?.(this.book(r.tsym, r.token, r.quantity, this.priceOf(r.tsym, r.token), r.broker, r.orderId, r.reason));
        const dropped = this.dropRestingBuys((r) => this.currentTime >= r.expiresAt, 'did not fill in the wait - cancelled');
        return late.length > 0 || dropped;
    }

    // The strategy cancels the buys it is waiting on (EOD, max profit).
    async cancelRestingLimitBuys(_u: string, p: { tradingSymbol: string }): Promise<{ filledQty: number; cancelFailed: boolean }> {
        this.dropRestingBuys((r) => r.tsym === p.tradingSymbol, 'was cancelled');
        return { filledQty: 0, cancelFailed: false };
    }

    async cancelOrderBare(_userId: string, orderId: string): Promise<void> {
        this.dropRestingBuys((r) => r.orderId === orderId, 'was cancelled');
        for (const [token, list] of this.sells) {
            const hit = list.find((s) => s.orderId === orderId);
            if (!hit) continue;
            if (hit.lot) hit.lot.bound = Math.max(0, hit.lot.bound - hit.quantity);
            this.sells.set(token, list.filter((s) => s !== hit));
        }
    }

    async resolveOptionContract(_u: string, p: { strike: number; right: 'CE' | 'PE' }): Promise<ContractInfo> {
        const c = this.dir.get(contractKey(p.strike, p.right));
        if (!c) throw new Error(`no recorded ticks for NIFTY ${p.strike}${p.right}`);
        return c;
    }

    async getOpenTrades(_userId: string): Promise<any[]> {
        return [...this.openTrades].map(([token, e]) => ({ tsym: e.tsym, token, quantity: e.quantity, price: e.entryPrice, entryTime: new Date(e.entryTime), broker: this.broker, user: this.userName }));
    }

    async getOptionLtp(_u: string, p: { tradingSymbol: string; token: string }): Promise<number> {
        return this.priceOf(p.tradingSymbol, p.token);
    }

    async getOrderPrice(_u: string, p: { tradingSymbol: string; token: string }): Promise<{ price: number; bid: number; ask: number; ltp: number; spread: number | null }> {
        const price = this.priceOf(p.tradingSymbol, p.token);
        return { price, bid: price, ask: price, ltp: price, spread: null };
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
    async chunkedSquareOffLimit(_u: string, p: { tradingSymbol: string; instrumentId: string; quantity: number; price: number; broker?: string }): Promise<any> {
        this.restSell(String(p.instrumentId), p);
        return { quantity: p.quantity };
    }

    async brokerPlaceLimitSellBare(_u: string, p: { tradingSymbol: string; instrumentToken: string; quantity: number; price: number; broker?: string }): Promise<{ orderId: string }> {
        return { orderId: this.restSell(String(p.instrumentToken), p) };
    }

    private restSell(token: string, p: { tradingSymbol: string; quantity: number; price: number; broker?: string }): string {
        const held = this.lots.get(p.tradingSymbol) ?? [];
        const lot = held.find((l) => l.qty - l.bound === p.quantity) ?? held.find((l) => l.qty - l.bound > 0);
        if (lot) lot.bound += Math.min(p.quantity, lot.qty - lot.bound);
        const list = this.sells.get(token) ?? [];
        const orderId = this.nextId();
        list.push({ orderId, tsym: p.tradingSymbol, token, quantity: p.quantity, price: p.price, broker: p.broker ?? this.broker, lot });
        this.sells.set(token, list);
        return orderId;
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
    async chunkedSquareOff(_u: string, p: { tradingSymbol: string; quantity: number; broker?: string }): Promise<any> {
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
        this.notify('Sell', p.tradingSymbol, token, p.quantity, price, p.broker ?? this.broker, this.nextId());
        return { quantity: p.quantity };
    }

    // The resting sells of this contract the tick reaches (limit at or below it) are removed, book their lot's close and are pushed as fills; true if any was.
    fillRestingSell(token: string, tickPrice: number): boolean {
        const list = this.sells.get(token);
        if (!list) return false;
        const hit = list.filter((r) => tickPrice >= r.price);
        if (hit.length === 0) return false;
        const keep = list.filter((r) => !(tickPrice >= r.price));
        if (keep.length > 0) this.sells.set(token, keep); else this.sells.delete(token);
        for (const rest of hit) {
            this.exitReason = 'target: resting limit sell filled';
            const held = this.lots.get(rest.tsym) ?? [];
            this.closeLots(token, rest.quantity, rest.price, rest.lot && held.includes(rest.lot) ? [rest.lot, ...held.filter((l) => l !== rest.lot)] : held);
            this.exitReason = 'market sell';
            this.notify('Sell', rest.tsym, token, rest.quantity, rest.price, rest.broker, rest.orderId);
        }
        return true;
    }
}

export class BrokerRouter {
    readonly brokers = new Map<string, StrategyBroker>();
    // Calls no method here answers: a strategy may catch the error, so the run is failed from this list.
    readonly unmodelled = new Set<string>();

    add(userId: string, broker: StrategyBroker): void { this.brokers.set(userId, broker); }

    // Replaces OrderClient's singleton for the rest of the process.
    install(): void {
        const brokers = this.brokers;
        const unmodelled = this.unmodelled;
        const proxy = new Proxy({}, {
            get(_t, prop) {
                if (typeof prop === 'symbol' || prop === 'then') return undefined; // not a method call: keeps the proxy safe to await / log
                const name = String(prop);
                const modelled = typeof (StrategyBroker.prototype as any)[name] === 'function';
                return async (userId: unknown, ...rest: unknown[]) => {
                    if (!modelled) { unmodelled.add(name); throw new Error(`mock broker: ${name} not implemented`); }
                    const b = brokers.get(String(userId));
                    if (!b) throw new Error(`mock broker: ${name} called with unknown user ${String(userId)}`);
                    return (b as any)[name](userId, ...rest);
                };
            },
        });
        (OrderClient as any).instance = proxy;
    }
}
