/**
 * What a Beginner's buy gets (user decision 2026-12-27): as many whole lots as settings.beginnerBuy.investmentAmount rupees cover, never fewer
 * than settings.beginnerBuy.minQuantity. When the entry strike is too dear for that, the next strike farther out of the money is taken, and so on.
 * The amount picks the strike and size; it is not a limit on the order (user decision 2026-12-28). It does not change the account capital or
 * the loss limits that come from it.
 */
export interface BeginnerBuy { investmentAmount: number; minQuantity: number }

export const DEFAULT_BEGINNER_BUY: BeginnerBuy = { investmentAmount: 25000, minQuantity: 260 };
export const MAX_OTM_STEPS = 20;

export function beginnerBuy(settings: Record<string, any> | undefined): BeginnerBuy {
    const own = settings?.beginnerBuy ?? {};
    const positive = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);
    return {
        investmentAmount: positive(own.investmentAmount, DEFAULT_BEGINNER_BUY.investmentAmount),
        minQuantity: positive(own.minQuantity, DEFAULT_BEGINNER_BUY.minQuantity),
    };
}

/** The quantity `amount` rupees buy at `price` in whole lots, raised to the minimum quantity when that is fewer; never more than `limit`
 * rupees covers. 0 when the price is unusable or `limit` cannot cover the minimum. */
export function beginnerQuantity(price: number, lotSize: number, amount: number, minQuantity: number, limit = Infinity): number {
    if (!(price > 0) || !(lotSize > 0)) return 0;
    const min = Math.ceil(minQuantity / lotSize) * lotSize;
    const wanted = Math.max(min, Math.floor(amount / (price * lotSize)) * lotSize);
    const quantity = Math.min(wanted, Math.floor(Math.max(0, limit) / (price * lotSize)) * lotSize);
    return quantity >= min ? quantity : 0;
}

/** Whether `amount` rupees cover the minimum quantity at `price`: what picks the strike. */
export const affordsMinimum = (price: number, lotSize: number, amount: number, minQuantity: number): boolean =>
    beginnerQuantity(price, lotSize, amount, minQuantity, amount) > 0;

/** `steps` strikes farther out of the money than `strike` (a call up, a put down). */
export const otmStrike = (strike: number, optionType: 'CE' | 'PE', strikeStep: number, steps: number): number =>
    strike + (optionType === 'CE' ? 1 : -1) * strikeStep * steps;

/** The first strike from `entry` outwards at which `buy.investmentAmount` covers the minimum quantity, asking for one price at a time;
 * null when a strike has no price or none within MAX_OTM_STEPS fits. */
export async function pickBeginnerStrike(entry: number, optionType: 'CE' | 'PE', strikeStep: number, buy: BeginnerBuy,
    lotSizeOf: (strike: number) => number, priceOf: (strike: number) => Promise<number>): Promise<number | null> {
    for (let steps = 0; steps <= MAX_OTM_STEPS; steps++) {
        const strike = otmStrike(entry, optionType, strikeStep, steps);
        const lotSize = lotSizeOf(strike);
        const price = await priceOf(strike);
        if (!(price > 0)) return null;
        if (affordsMinimum(price, lotSize, buy.investmentAmount, buy.minQuantity)) return strike;
    }
    return null;
}
