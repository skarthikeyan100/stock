import * as http from 'http';
import axios from 'axios';
import { sleep } from '../util/sleep';

// An index candle: start = epoch seconds; complete = every one of its minutes is present.
export interface Candle { start: number; open: number; high: number; low: number; close: number; complete: boolean }
export interface MinuteCandle { time: number; open: number; high: number; low: number; close: number }
export type CandleIndex = 'NIFTY' | 'SENSEX';

const IST_OFFSET_SECONDS = 19800;
const OPEN_SECONDS = 9 * 3600 + 15 * 60;
const ENDED_AFTER_SECONDS = 5; // a candle whose last minute never arrived counts as ended this long after its end
const RETRY_MS = 500;

// Epoch second of 09:15 IST on the day of `epochSeconds`: candles of every length are aligned to it.
export function sessionOpenOf(epochSeconds: number): number {
    return Math.floor((epochSeconds + IST_OFFSET_SECONDS) / 86400) * 86400 - IST_OFFSET_SECONDS + OPEN_SECONDS;
}

// Today's index candles from the data service (GET /candles). The one source of candles for the strategies: there is no fallback.
export default class Candles {
    // Own instance: src/prism/RestAPI.ts unwraps response.data on the global axios.
    private readonly api = axios.create({ baseURL: process.env.CANDLE_API_URL || 'http://localhost:4000', timeout: 3000, httpAgent: new http.Agent({ keepAlive: true }) });

    // The last `count` ended candles of `minutes` minutes, oldest first. A failed or malformed read throws.
    // Built from 1-minute candles: the service's own longer intervals do not say when a minute is missing.
    async getCandles(index: CandleIndex, minutes: number, count: number): Promise<Candle[]> {
        if (!Number.isInteger(minutes) || minutes < 1 || !Number.isInteger(count) || count < 1) throw new Error(`invalid candle request: ${minutes} min x ${count}`);
        const rows = await this.fetchMinutes(index);
        const length = minutes * 60;
        const out: (Candle & { seen: number; last: number })[] = [];
        for (const r of [...rows].sort((a, b) => a.time - b.time)) {
            const open = sessionOpenOf(r.time);
            if (r.time < open) continue;
            const start = r.time - (r.time - open) % length;
            const bar = out[out.length - 1];
            if (bar && bar.start === start) {
                if (r.time === bar.last) continue;
                bar.high = Math.max(bar.high, r.high);
                bar.low = Math.min(bar.low, r.low);
                bar.close = r.close;
                bar.seen++;
                bar.last = r.time;
            } else {
                out.push({ start, open: r.open, high: r.high, low: r.low, close: r.close, complete: false, seen: 1, last: r.time });
            }
        }
        const tail = out[out.length - 1];
        if (tail && tail.last < tail.start + length - 60 && Date.now() / 1000 < tail.start + length + ENDED_AFTER_SECONDS) out.pop(); // still forming
        return out.slice(-count).map(({ seen, last, ...c }) => ({ ...c, complete: seen === minutes }));
    }

    // The candles up to the one starting at `start`, re-read until that one is complete or about `waitMs` has passed (the service writes a
    // minute up to a couple of seconds after it ends). Throws when the last read failed.
    async getClosedCandles(index: CandleIndex, minutes: number, start: number, waitMs: number): Promise<Candle[]> {
        for (let left = Math.ceil(waitMs / RETRY_MS); ; left--) {
            try {
                const candles = (await this.getCandles(index, minutes, 1000)).filter((c) => c.start <= start);
                const last = candles[candles.length - 1];
                if (left <= 0 || (last?.start === start && last.complete)) return candles;
            } catch (e) {
                if (left <= 0) throw e;
            }
            await sleep(RETRY_MS);
        }
    }

    protected async fetchMinutes(index: CandleIndex): Promise<MinuteCandle[]> {
        const { data } = await this.api.get('/candles', { params: { index, interval: 1 } });
        if (!Array.isArray(data) || !data.every((r) => [r?.time, r?.open, r?.high, r?.low, r?.close].every((v) => Number.isFinite(v)))) {
            throw new Error('the candle service returned a malformed reply');
        }
        return data;
    }
}
