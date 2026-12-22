// The trading page's index chart: the last 10 minutes of NIFTY / SENSEX, one point per second, so a page that opens mid-session draws a full
// chart at once instead of starting empty. Process memory only: empty after a restart (the chart then fills from live ticks).

export type ChartIndex = 'NIFTY' | 'SENSEX';
export interface IndexPoint { t: number; ltp: number } // t = epoch ms of the second (server clock)

export const HISTORY_MS = 10 * 60 * 1000;
const buffers: Record<ChartIndex, IndexPoint[]> = { NIFTY: [], SENSEX: [] };

/** One point per second: a later tick in the same second replaces that second's point. Points older than 10 min are dropped. */
export function recordIndexTick(index: ChartIndex, quote: any, now: number = Date.now()): void {
    const ltp = Number(quote?.ltp);
    if (!Number.isFinite(ltp) || ltp <= 0) return;
    const t = Math.floor(now / 1000) * 1000;
    const buf = buffers[index];
    const last = buf[buf.length - 1];
    if (last && last.t === t) last.ltp = ltp;
    else if (!last || t > last.t) buf.push({ t, ltp });
    else return; // clock stepped back: never write out of order
    const cutoff = t - HISTORY_MS;
    let drop = 0;
    while (drop < buf.length && buf[drop].t < cutoff) drop++;
    if (drop) buf.splice(0, drop);
}

/** A copy of the index's points, oldest first. */
export function indexHistory(index: ChartIndex): IndexPoint[] {
    return buffers[index].map((p) => ({ ...p }));
}

/** Tests only. */
export function clearIndexHistory(): void {
    buffers.NIFTY.length = 0;
    buffers.SENSEX.length = 0;
}
