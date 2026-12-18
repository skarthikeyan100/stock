import Log from '../../util/Log';
import { DataLink } from '../../ipc/DataLink';
import { exchangeForTsym } from '../../util/underlyings';
import { TRACKERS, TRACKER_BROKERS, TrackerHandle } from './pendingTrackers';
import type { BrokerName } from '../../util/brokerName';

// A resting limit order is looked up at its broker the moment there is reason to: a tick at or through its price (sell: ltp >= price, buy:
// ltp <= price), an order update from the broker, or its placement / re-pricing. A tick is not proof of a fill (queue, partial), so the broker's
// own status books it (PendingOrderTracker.checkNow, the poll's own step); the 15 s poll stays as the backstop. Rate safety: one check run per
// broker at a time and at most one per RUN_GAP_MS; an order found still resting waits twice as long before a tick asks again (up to ORDER_MAX_MS).

const RUN_GAP_MS: Partial<Record<BrokerName, number>> = { kite: 1_000, ant: 1_000, prism: 1_000, breeze: 3_000 }; // Breeze allows 100 calls a minute
// Kite answers one order-book read for any number of orders; the others are asked order by order.
const PER_RUN: Partial<Record<BrokerName, number>> = { kite: 1_000, ant: 3, prism: 3, breeze: 2 };
const ORDER_FIRST_MS = 1_000;
const ORDER_MAX_MS = 15_000;
const PLACED_CHECKS_MS = [800, 2_500];

type Order = ReturnType<TrackerHandle['all']>[number];
interface Gate { at: number; wait: number }

const gates = new Map<string, Gate>(); // per broker:orderId
const queued = new Map<BrokerName, Set<string>>();
const running = new Set<BrokerName>();

const priceOf = (o: Order): number => Number(o.action === 'Sell' ? o.price : o.limitPrice);
const tokenOf = (o: Order): string => String(o.instrumentToken ?? o.antToken ?? o.instrumentId ?? '');

async function run(broker: BrokerName): Promise<void> {
    if (running.has(broker)) return;
    running.add(broker);
    try {
        const waiting = queued.get(broker)!;
        while (waiting.size > 0) {
            const ids = Array.from(waiting).slice(0, PER_RUN[broker] ?? 3);
            for (const id of ids) waiting.delete(id);
            const started = Date.now();
            await TRACKERS[broker].checkNow!(ids).catch((e) => Log.log(`[order] status check of resting ${broker} order(s) ${ids.join(',')} failed:`, e?.message ?? e));
            const gap = (RUN_GAP_MS[broker] ?? 1_000) - (Date.now() - started);
            if (gap > 0) await new Promise((r) => setTimeout(r, gap));
        }
    } finally {
        running.delete(broker);
    }
}

/** Checks one resting order as soon as the broker's turn comes. Unknown orders are ignored. */
export function requestCheck(broker: BrokerName, orderId: string): void {
    if (!TRACKERS[broker].checkNow || !TRACKERS[broker].all().some((o) => o.orderId === orderId)) return;
    let waiting = queued.get(broker);
    if (!waiting) queued.set(broker, (waiting = new Set()));
    waiting.add(orderId);
    void run(broker);
}

export function onRestingTick(quote: { token?: unknown; ltp?: unknown }, now = Date.now()): void {
    const token = String(quote.token);
    const ltp = Number(quote.ltp);
    if (!(ltp > 0)) return;
    for (const broker of TRACKER_BROKERS) {
        for (const o of TRACKERS[broker].all() as Order[]) {
            const price = priceOf(o);
            if (!(price > 0) || tokenOf(o) !== token || !(o.action === 'Sell' ? ltp >= price : ltp <= price)) continue;
            const key = `${broker}:${o.orderId}`;
            const gate = gates.get(key);
            if (gate && now - gate.at < gate.wait) continue;
            gates.set(key, { at: now, wait: gate ? Math.min(ORDER_MAX_MS, gate.wait * 2) : ORDER_FIRST_MS });
            requestCheck(broker, o.orderId);
        }
    }
}

const subscribed = new Map<string, { token: string; exchange: 'NFO' | 'BFO' }>();

/** The contracts of the resting orders tick (owner 'resting'): a resting buy has no position that would subscribe it. */
export function syncRestingSubscriptions(link: Pick<DataLink, 'subscribe'> = DataLink.getInstance()): void {
    const want = new Map<string, { token: string; exchange: 'NFO' | 'BFO' }>();
    const live = new Set<string>();
    for (const broker of TRACKER_BROKERS) {
        for (const o of TRACKERS[broker].all() as Order[]) {
            live.add(`${broker}:${o.orderId}`);
            if (!(priceOf(o) > 0) || !tokenOf(o)) continue;
            const exchange = exchangeForTsym(o.tradingSymbol) as 'NFO' | 'BFO';
            want.set(`${exchange}|${tokenOf(o)}`, { token: tokenOf(o), exchange });
        }
    }
    for (const [key, c] of want) {
        if (subscribed.has(key)) continue;
        subscribed.set(key, c);
        link.subscribe('resting', { cmd: 'subscribe', token: c.token, source: 'ant', exchange: c.exchange });
    }
    for (const [key, c] of Array.from(subscribed)) {
        if (want.has(key)) continue;
        subscribed.delete(key);
        link.subscribe('resting', { cmd: 'unsubscribe', token: c.token, source: 'ant', exchange: c.exchange });
    }
    for (const key of Array.from(gates.keys())) if (!live.has(key)) gates.delete(key);
}

/** Wired once by orderProcess. A resting order is checked shortly after it is placed or re-priced: it can fill at once and not be ticked again. */
export function startRestingWatch(): void {
    for (const broker of TRACKER_BROKERS) {
        TRACKERS[broker].onTracked?.((o) => {
            if (!(Number(o.price) > 0 || Number(o.limitPrice) > 0)) return;
            gates.delete(`${broker}:${o.orderId}`);
            for (const delay of PLACED_CHECKS_MS) setTimeout(() => requestCheck(broker, o.orderId), delay).unref?.();
            syncRestingSubscriptions();
        });
    }
    setInterval(() => {
        try { syncRestingSubscriptions(); } catch (e) { Log.log('[order] resting-order tick subscriptions failed:', e); }
    }, 5_000).unref?.();
}
