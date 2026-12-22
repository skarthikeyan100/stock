/**
 * The outside world of a replay, apart from the broker (mockBroker.ts): the clock and its timers, the link to the data process
 * (subscriptions and market depth) and the data service's candles. Strategy code is not touched.
 */
import { DataLink } from '../../ipc/DataLink';
import { OptionQuote } from '../../model/model';
import Candles from '../../strategy/Candles';
import ReplayCandles from '../ReplayCandles';

const RealDate = Date;
const realSetImmediate = setImmediate;

interface Timer { due: number; every: number; fn: () => unknown; ref(): Timer; unref(): Timer; refresh(): Timer; hasRef(): boolean }

export class SimClock {
    now: number;
    private timers = new Set<Timer>();

    // Replaces Date and the timer functions for the rest of the process.
    constructor(start: number) {
        this.now = start;
        const clock = this;
        class SimDate extends RealDate {
            constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(clock.now); }
            static now() { return clock.now; }
            static [Symbol.hasInstance](x: unknown) { return x instanceof RealDate; }
        }
        const add = (fn: (...a: any[]) => unknown, ms: number, every: boolean, args: any[]): Timer => {
            const delay = Math.max(1, Number(ms) || 0);
            const t: Timer = {
                due: clock.now + delay, every: every ? delay : 0, fn: () => fn(...args),
                ref: () => t, unref: () => t, hasRef: () => false, refresh: () => { t.due = clock.now + delay; return t; },
            };
            clock.timers.add(t);
            return t;
        };
        const g = global as any;
        g.Date = SimDate;
        g.setTimeout = (fn: any, ms: number, ...args: any[]) => add(fn, ms, false, args);
        g.setInterval = (fn: any, ms: number, ...args: any[]) => add(fn, ms, true, args);
        g.clearTimeout = g.clearInterval = (t: Timer) => { clock.timers.delete(t); };
    }

    // Runs everything that can run without the clock moving: the pending promise chains and the strategies' own file writes.
    async settle(): Promise<void> {
        do {
            await new Promise((r) => realSetImmediate(r));
        } while ((process as any).getActiveResourcesInfo().some((x: string) => x.startsWith('FSReq')));
    }

    // Moves the clock to `to`, firing the timers that fall due on the way, in order.
    async advance(to: number): Promise<void> {
        for (;;) {
            let next: Timer | undefined;
            for (const t of this.timers) if (t.due <= to && (!next || t.due < next.due)) next = t;
            if (!next) break;
            this.now = Math.max(this.now, next.due);
            if (next.every) next.due += next.every; else this.timers.delete(next);
            next.fn();
            await this.settle();
        }
        this.now = Math.max(this.now, to);
    }
}

// The data process: nothing is subscribed for real (every recorded tick is offered to the strategies' own token router), and a depth
// subscription is answered, as the feed does after a moment, with the contract's latest recorded book through `answer`.
export function installDataLink(answer: (token: string) => void): void {
    (DataLink as any).instance = {
        connect() {}, onTick() {}, onStatus() {}, send() {}, isUp: () => true,
        subscribe(_owner: string, cmd: { cmd: string; token: string }) {
            if (cmd.cmd === 'subscribeDepth') queueMicrotask(() => answer(cmd.token));
        },
    };
}

export function depthQuote(token: string, ltp: number, ltt: number, book: { tbq: number; tsq: number }): OptionQuote {
    return Object.assign(new OptionQuote(), { token, ltp, ltt: String(ltt / 1000), ...book });
}

// The data service's index candles, built from the ticks replayed so far.
export function installCandles(): ReplayCandles {
    const bars = new ReplayCandles();
    (Candles.prototype as any).fetchMinutes = () => (bars as any).fetchMinutes();
    return bars;
}
