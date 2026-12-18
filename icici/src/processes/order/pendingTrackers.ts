import * as kite from './pendingLimitOrders';
import * as breeze from './breezePendingLimitOrders';
import * as ant from './pendingAntLimitOrders';
import * as prism from './pendingPrismLimitOrders';
import { PAPER_TRACKER } from './paperExecutor';
import { OptionExchange } from './BrokerExecutor';
import { CancelledListener, TrackerBroker } from './pendingOrderTracker';

// The one lookup from a broker name to its pending-order tracker, so orderProcess.ts wires them in loops instead of four
// copies of every site. Each module's exports are bound methods of its PendingOrderTracker.
export interface TrackerHandle {
    find(userId: string, tradingSymbol: string): { orderId: string; action: 'Buy' | 'Sell'; quantity: number; exchange: OptionExchange; price?: number }[];
    all(): { orderId: string; userId: string; tradingSymbol: string; action: 'Buy' | 'Sell'; quantity: number; exchange: OptionExchange; cancelAfter?: number; price?: number; limitPrice?: number; instrumentToken?: string; antToken?: string; instrumentId?: string }[];
    /** Status of these orders now (restingWatch.ts). Absent on the paper book, which fills on the tick itself. */
    checkNow?(orderIds: string[]): Promise<void>;
    onTracked?(listener: (order: { orderId: string; price?: number; limitPrice?: number }) => void): void;
    /** Marks a resting sell as lock profits' own, at its locked price. */
    setLocked(orderId: string, price: number): void;
    /** Marks a resting sell as a calculated-stop sell (order/stopSell.ts). Absent on the paper book (its sells count by price there). */
    setStop?(orderId: string, price: number): void;
    /** The price of a stop sell, also after it left the book; undefined for any other order. */
    stopPriceOf?(orderId: string): number | undefined;
    load(): Promise<void>;
    poll(): Promise<void>;
    onCancelled(listener: CancelledListener): void;
    /** True while an executor waits for this order's fill (see PendingOrderTracker.awaitBuy). */
    isHeld?(orderId: string): boolean;
}

export const TRACKERS: Record<TrackerBroker, TrackerHandle> = {
    kite: { setLocked: kite.setPendingLimitOrderLock, setStop: kite.setPendingLimitOrderStop, stopPriceOf: kite.stopPriceOfOrder, find: kite.findPendingOrdersForSymbol, all: kite.allPendingOrders, load: kite.loadPendingLimitOrdersFromMongo, poll: kite.pollPendingLimitOrders, onCancelled: kite.onCancelled, checkNow: kite.checkNow, onTracked: kite.onTracked, isHeld: kite.isHeldKiteOrder },
    breeze: { setLocked: breeze.setPendingBreezeLimitOrderLock, setStop: breeze.setPendingBreezeLimitOrderStop, stopPriceOf: breeze.stopPriceOfOrder, find: breeze.findPendingOrdersForSymbol, all: breeze.allPendingOrders, load: breeze.loadPendingBreezeLimitOrdersFromMongo, poll: breeze.pollPendingBreezeLimitOrders, onCancelled: breeze.onCancelled, checkNow: breeze.checkNow, onTracked: breeze.onTracked, isHeld: breeze.isHeldBreezeOrder },
    ant: { setLocked: ant.setPendingAntLimitOrderLock, setStop: ant.setPendingAntLimitOrderStop, stopPriceOf: ant.stopPriceOfOrder, find: ant.findPendingOrdersForSymbol, all: ant.allPendingOrders, load: ant.loadPendingAntLimitOrdersFromMongo, poll: ant.pollPendingAntLimitOrders, onCancelled: ant.onCancelled, checkNow: ant.checkNow, onTracked: ant.onTracked, isHeld: ant.isHeldAntOrder },
    prism: { setLocked: prism.setPendingPrismLimitOrderLock, setStop: prism.setPendingPrismLimitOrderStop, stopPriceOf: prism.stopPriceOfOrder, find: prism.findPendingOrdersForSymbol, all: prism.allPendingOrders, load: prism.loadPendingPrismLimitOrdersFromMongo, poll: prism.pollPendingPrismLimitOrders, onCancelled: prism.onCancelled, checkNow: prism.checkNow, onTracked: prism.onTracked, isHeld: prism.isHeldPrismOrder },
    paper: PAPER_TRACKER, // in-memory book (paperExecutor.ts): nothing to load or poll
};

export const TRACKER_BROKERS = Object.keys(TRACKERS) as TrackerBroker[];
