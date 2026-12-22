// A buy capped by an investment limit (config maxInvestment). A strategy sizes from the contract's premium, which can be older or lower than the price the
// order is then placed at (the best bid at order time), so the same cap is applied again where the order price is known: whole lots that fit at that price.
// A limit buy cannot fill above its price, so the cost of the order never passes `maxCost`.
import Log from './Log';
import { lotSizeOfTsym } from './realizedReconcile';

const OVER_BUDGET = 'left under maxInvestment';

// Was a buy refused by fitToBudget? Read from the message: the order IPC carries no error fields.
export const isOverBudget = (e: unknown): boolean => String((e as any)?.message ?? e).includes(OVER_BUDGET);

export function fitToBudget(tsym: string, quantity: number, price: number, maxCost?: number): number {
    if (maxCost == null || !Number.isFinite(maxCost)) return quantity;
    const lot = lotSizeOfTsym(tsym);
    const lots = price > 0 ? Math.max(0, Math.floor((maxCost + 1e-6) / (price * lot))) : 0;
    const fitted = Math.min(quantity, lots * lot);
    if (fitted <= 0) {
        throw Object.assign(new Error(`buy of ${tsym} not placed: one lot (${lot}) at ${price} does not fit in the ${Math.floor(maxCost)} ${OVER_BUDGET}`), { orderNotPlaced: true, overBudget: true });
    }
    if (fitted < quantity) Log.log(`[order] buy of ${tsym} cut ${quantity} -> ${fitted}: ${quantity} at the order price ${price} would cost more than the ${Math.floor(maxCost)} left under maxInvestment`);
    return fitted;
}

// The whole lots that `maxCost` buys at `price`, as order quantities of at most one exchange freeze quantity each. Empty = not one lot.
export function ordersForBudget(maxCost: number, price: number, lot: number, freezeQty: number): number[] {
    const perOrder = Math.floor(freezeQty / lot) * lot;
    let left = price > 0 && lot > 0 && maxCost > 0 ? Math.floor((maxCost + 1e-6) / (price * lot)) * lot : 0;
    const orders: number[] = [];
    for (; left > 0 && perOrder > 0; left -= perOrder) orders.push(Math.min(left, perOrder));
    return orders;
}
