// The message of a thrown non-Error. The Kite SDK rejects with a plain object {message, error_type}: String() turned it into "[object Object]" and
// the broker's reason was lost (live 2026-12-01 12:33).
function plainMessage(e: unknown): string {
    if (!e || typeof e !== 'object') return String(e);
    const x = e as any;
    const text = String(x.message ?? x.emsg ?? JSON.stringify(x));
    return x.error_type ? `${text} (${x.error_type})` : text;
}

// Marks an error as a DEFINITE refusal: the order never reached the broker (or the broker answered with a rejection and nothing
// filled), so it is safe to retry or re-arm. The order process turns this into the [NOT_PLACED] tag strategies look for. Both flag
// names are set because older code paths read `orderNotPlaced` and newer ones `notPlaced`.
export function markNotPlaced(e: unknown): Error & { notPlaced: true; orderNotPlaced: true } {
    // A copy keeping the original's class and own fields (an AxiosError stays one), never the caller's instance: a shared
    // error rethrown later must not carry this flag to an unrelated failure.
    const err = (e instanceof Error
        ? Object.defineProperties(Object.assign(Object.create(Object.getPrototypeOf(e)), e), {
            message: { value: e.message, writable: true, configurable: true },
            stack: { value: e.stack, writable: true, configurable: true },
        })
        : new Error(plainMessage(e))) as Error & { notPlaced: true; orderNotPlaced: true };
    err.notPlaced = true;
    err.orderNotPlaced = true;
    Object.defineProperty(err, 'cause', { value: e, writable: true, configurable: true });
    return err;
}

// True when the error carries the definite-refusal flag.
export function isNotPlaced(e: any): boolean {
    return !!(e?.notPlaced || e?.orderNotPlaced);
}

// Kite's synchronous price-band refusals (limit price protection, circuit/price range): the order was never placed.
export const PRICE_BAND_REJECTION = /limit price protection|price (is )?(higher|lower) than|outside (of )?(the )?(price|circuit) (range|limit)/i;
