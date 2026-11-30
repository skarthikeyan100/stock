import configService from '../../prism/ConfigService';
import { frontendUsers, isLockOwner } from '../../util/frontendUsers';
import { brokerClientFor } from '../../broker/brokerClients';
import { breezeTsym } from '../../breeze/BreezeContractMaster';
import { Trade } from '../../model/model';
import bookkeeping from './bookkeeping';
import { TRACKERS } from './pendingTrackers';
import { getBrokerExecutor } from './brokerExecutors';
import { squareOffAtPrice, noteSellRepriced } from './lockedSquareOff';
import { antContractOf, priceBook } from './priceBook';
import { LockDeps, LockOrder, NotCovered } from './lockProfits';

// What lock profits (lockProfits.ts) reads and writes in the live order process.
const POSITIONS_TIMEOUT_MS = 8000;

// Open longs of the broker's own positions, keyed by the trading symbol the platform's books use for that broker.
async function openLongs(broker: string): Promise<Map<string, number>> {
    const client = brokerClientFor(broker);
    if (!client) throw new Error(`no client for broker '${broker}'`);
    const raw: any = await client.getPositions();
    const out = new Map<string, number>();
    const add = (tsym: unknown, qty: unknown) => {
        const q = Number(qty);
        if (typeof tsym === 'string' && q > 0) out.set(tsym, (out.get(tsym) ?? 0) + q);
    };
    if (broker === 'kite') {
        for (const r of raw?.net ?? []) add(r.tradingsymbol, r.quantity);
    } else {
        if (!Array.isArray(raw)) throw new Error('the positions reply is not a list');
        for (const r of raw) {
            if (broker === 'breeze') { if (String(r.action ?? '') !== 'Sell') add(breezeTsym(String(r.stock_code), String(r.expiry_date), r.strike_price, String(r.right).toLowerCase().startsWith('p') ? 'PE' : 'CE'), r.quantity); }
            else if (broker === 'prism') add(r.tsym, r.netqty);
            else add(r.tradingSymbol ?? r.tradingsymbol ?? r.tsym, r.netQuantity ?? r.netQty ?? r.netqty);
        }
    }
    return out;
}

const bounded = <T>(p: Promise<T>, ms: number): Promise<T> => {
    let timer: NodeJS.Timeout;
    return Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
};

async function notCovered(brokers: string[], covers: (user: string) => boolean): Promise<{ positions: NotCovered[]; errors: string[] }> {
    const positions: NotCovered[] = [];
    const errors: string[] = [];
    await Promise.all(brokers.filter((b) => b !== 'paper').map(async (broker) => {
        try {
            for (const [tsym, held] of await bounded(openLongs(broker), POSITIONS_TIMEOUT_MS)) {
                const covered = bookkeeping.trades.filter((t) => (t.broker || 'kite') === broker && t.tsym === tsym && t.quantity > 0 && covers(t.user)).reduce((s, t) => s + t.quantity, 0);
                if (held > covered) positions.push({ broker, tsym, quantity: held - covered });
            }
        } catch (e: any) {
            errors.push(`${broker}: open positions could not be read (${e?.message ?? e})`);
        }
    }));
    return { positions, errors };
}

export function liveLockDeps(): LockDeps {
    const listed = frontendUsers(configService.getConfig().strategies);
    const covers = (user: string) => isLockOwner(user, listed);
    return {
        rows: () => bookkeeping.trades,
        covers,
        pendingOrders: (broker) => (TRACKERS[broker as keyof typeof TRACKERS]?.all() ?? []) as unknown as LockOrder[],
        executor: (user, broker) => getBrokerExecutor(user, broker),
        sellPrice: (row: Trade) => {
            const contract = antContractOf(row);
            return contract ? priceBook.sellPrice(contract.token) : undefined;
        },
        placeUserSell: async (user, row, price, quantity) => {
            const { results } = await squareOffAtPrice(user, { token: String(row.token), broker: row.broker ?? 'kite', price, quantity });
            return {
                orderIds: results.flatMap((r) => r.orderIds), placedQuantity: results.reduce((s, r) => s + r.quantity, 0),
                error: results.map((r) => r.error).filter(Boolean).join('; ') || undefined,
            };
        },
        noteUserReprice: noteSellRepriced,
        markLocked: (broker, orderId, price) => TRACKERS[broker as keyof typeof TRACKERS]?.setLocked(orderId, price),
        notCovered: (brokers) => notCovered(brokers, covers),
    };
}
