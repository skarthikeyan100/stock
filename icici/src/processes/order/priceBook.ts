import { DataLink } from '../../ipc/DataLink';
import AntContractMaster from '../../ant/AntContractMaster';
import { Trade } from '../../model/model';
import { NFO_TICK_SIZE } from '../../util/tick';
import { exchangeForTsym } from '../../util/underlyings';
import { roundDownToTick } from '../../util/orderPriceCore';
import Log from '../../util/Log';

// The live option prices lock profits sells at (processes/order/lockProfits.ts): the last tick of every open position's contract, kept from
// the ticks this process already receives. No quote or positions call is made for a lock price (user's rule 2026-11-30).
// One price per contract, whatever broker holds it: only the ANT feed prices (the order books hold ANT tokens for every broker's rows, and
// Kite / Prism / paper have no feed of their own), so every open position's contract is kept subscribed there (owner 'positions').
export const LTP_MAX_AGE_MS = 30_000;
export const BID_MAX_AGE_MS = 5_000;

interface Quote { ltp?: number; ltpAt?: number; bid?: number; bidAt?: number }

export class PriceBook {
    private readonly quotes = new Map<string, Quote>(); // keyed by ANT token

    record(source: string, token: unknown, ltp?: unknown, bid?: unknown, now = Date.now()): void {
        if (source !== 'ant') return;
        const l = Number(ltp), b = Number(bid);
        if (!(l > 0) && !(b > 0)) return;
        const key = String(token);
        const q = this.quotes.get(key) ?? {};
        if (l > 0) { q.ltp = l; q.ltpAt = now; }
        if (b > 0) { q.bid = b; q.bidAt = now; }
        this.quotes.set(key, q);
    }

    // The price a lock sell is placed at: the lower of the last price (at most 30 s old) and the best bid (at most 5 s old), rounded down to
    // the tick, so the sell is marketable. undefined without a recent last price: nothing is sold at a guess.
    sellPrice(token: unknown, now = Date.now()): number | undefined {
        const q = this.quotes.get(String(token));
        if (!q || q.ltp === undefined || now - q.ltpAt! > LTP_MAX_AGE_MS) return undefined;
        const bidFresh = q.bid !== undefined && now - q.bidAt! <= BID_MAX_AGE_MS;
        const price = roundDownToTick(bidFresh ? Math.min(q.ltp, q.bid!) : q.ltp);
        return price >= NFO_TICK_SIZE ? price : undefined;
    }
}

export const priceBook = new PriceBook();

export interface ContractToken { token: string; exchange: 'NFO' | 'BFO' }

type Master = {
    findByToken(token: string): { strike: number; optionType: string } | undefined;
    findByAnyBrokerTradingSymbol(tsym: string, exchange: 'NFO' | 'BFO'): { token: string } | undefined;
};

const found = new Map<string, string>(); // trading symbol|row token -> ANT token (a symbol lookup scans the master: done once per contract)

// The ANT contract of a position row: the row's own token when ANT knows it as this contract (the books hold ANT tokens), else the contract
// found by its trading symbol (a row carrying a broker's own token), else the row's token.
export function antContractOf(row: Pick<Trade, 'tsym' | 'token'>, master?: Master): ContractToken | undefined {
    const exchange = exchangeForTsym(row.tsym) as 'NFO' | 'BFO';
    const own = row.token ? String(row.token) : undefined;
    const key = `${row.tsym}|${own ?? ''}`;
    const cached = master ? undefined : found.get(key);
    if (cached) return { token: cached, exchange };
    let token: string | undefined;
    try {
        const m: Master = master ?? (AntContractMaster.getInstance() as unknown as Master);
        const c = own ? m.findByToken(own) : undefined;
        const isThis = !!c && (row.tsym.endsWith(`${c.strike}${c.optionType}`) || row.tsym.endsWith(`${c.optionType[0]}${c.strike}`));
        token = isThis ? own : m.findByAnyBrokerTradingSymbol(row.tsym, exchange)?.token;
        if (token && !master) found.set(key, String(token));
    } catch (e) { Log.log(`[priceBook] contract lookup of ${row.tsym} failed:`, e); }
    token = token ?? own;
    return token ? { token: String(token), exchange } : undefined;
}

type Link = Pick<DataLink, 'subscribe'>;
const held = new WeakMap<Link, Map<string, ContractToken>>();

// Subscribes the contract of every open position on the ANT feed and lets go of those no position holds any more. Called on every position
// change and on a timer, so a restored, a manual or a disabled strategy's position ticks like any other.
export function syncPositionSubscriptions(rows: Trade[], resolve: (row: Trade) => ContractToken | undefined = (row) => antContractOf(row), link: Link = DataLink.getInstance()): void {
    const have = held.get(link) ?? new Map<string, ContractToken>();
    held.set(link, have);
    const want = new Map<string, ContractToken>();
    for (const row of rows) {
        if (!(Number(row.quantity) > 0)) continue;
        const c = resolve(row);
        if (c) want.set(`${c.exchange}|${c.token}`, c);
    }
    for (const [key, c] of want) {
        if (have.has(key)) continue;
        have.set(key, c);
        link.subscribe('positions', { cmd: 'subscribe', token: c.token, source: 'ant', exchange: c.exchange });
    }
    for (const [key, c] of Array.from(have)) {
        if (want.has(key)) continue;
        have.delete(key);
        link.subscribe('positions', { cmd: 'unsubscribe', token: c.token, source: 'ant', exchange: c.exchange });
    }
}
