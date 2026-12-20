import net from 'net';
import Log from '../../util/Log';

/**
 * Latest best bid / best ask / ltp of the contracts the order process prices for Breeze, fed by the Prism capture's tick socket
 * (../data (the Prism capture) src/tickServer.ts: newline JSON, {cmd: 'subscribe' | 'subscribeDepth', exchange, token} in, raw Noren ticks out).
 * The order process opens its OWN connection (the data process only forwards requests and throws the ticks away): the book is a plain
 * in-process cache, no IPC to the data process, no polling. Only contracts asked for here are subscribed; the capture replays its latest
 * touchline and depth to the asker at once for a contract it already ticks. Partial 'tf' / 'df' updates are merged into the held state.
 * A missing socket, a dropped connection or a contract with no tick yet simply yields undefined (the caller falls back to ANT REST); the
 * connection is retried every retryMs and all requests are sent again on every connect (the capture forgets them when it restarts).
 */
export const PRISM_BOOK_FRESH_MS = 5000; // a side not refreshed within this is not used as a limit price
const FIRST_TICK_WAIT_MS = 400; // how long a first request for a not yet subscribed contract waits for the capture's replay

interface Held { bid: number; ask: number; ltp: number; at: number; ft: number }

const num = (v: any): number => { const n = parseFloat(v); return Number.isFinite(n) ? n : NaN; };

export class PrismBook {
    private static instance: PrismBook | null = null;
    static getInstance(): PrismBook { return (PrismBook.instance ??= new PrismBook()); }

    private readonly wanted = new Set<string>(); // `${exchange}|${token}`
    private readonly held = new Map<string, Held>();
    private readonly waiters = new Map<string, Array<() => void>>();
    private socket: net.Socket | null = null;
    private connected = false;
    private retryTimer: NodeJS.Timeout | null = null;
    private loggedDown = false;

    constructor(
        private readonly socketPath: string = process.env.TICK_SOCKET || '/tmp/prism-ticks.sock',
        private readonly retryMs: number = 5000,
    ) {}

    /**
     * The usable book of the contract, or undefined (never subscribed / no tick yet / socket down / stale / a side missing or zero).
     * The first request for a contract subscribes it and waits briefly for the capture's replay.
     */
    async get(exchange: string, token: string): Promise<{ bid: number; ask: number; ltp: number } | undefined> {
        const key = `${exchange}|${token}`;
        const first = !this.wanted.has(key);
        if (first) {
            this.wanted.add(key);
            if (this.connected) this.send(key);
        }
        this.ensureConnection();
        if (first && this.connected && !this.usable(key)) await this.waitForTick(key);
        return this.usable(key);
    }

    isConnected(): boolean { return this.connected; }

    stop(): void {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.socket?.destroy();
        this.socket = null;
        this.connected = false;
    }

    private usable(key: string): { bid: number; ask: number; ltp: number } | undefined {
        const h = this.held.get(key);
        if (!this.connected || !h) return undefined;
        const now = Date.now();
        if (now - h.at > PRISM_BOOK_FRESH_MS) return undefined;
        // ft is the exchange's feed time (epoch seconds); a replayed old snapshot of a contract that has not ticked must not price an order.
        if (h.ft > 1e9 && now - h.ft * 1000 > 60_000) return undefined;
        if (!(h.bid > 0 && h.ask > 0 && h.ltp > 0)) return undefined;
        return { bid: h.bid, ask: h.ask, ltp: h.ltp };
    }

    private waitForTick(key: string): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(done, FIRST_TICK_WAIT_MS);
            function done() { clearTimeout(timer); resolve(); }
            const list = this.waiters.get(key) ?? [];
            list.push(done);
            this.waiters.set(key, list);
        });
    }

    private ensureConnection(): void {
        if (this.socket || this.retryTimer) return;
        this.connect();
    }

    private connect(): void {
        this.retryTimer = null;
        const socket = net.createConnection(this.socketPath);
        this.socket = socket;
        let pending = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => {
            this.connected = true;
            if (this.loggedDown) Log.log('[order] Prism tick socket connected - Breeze quotes read from it again');
            this.loggedDown = false;
            for (const key of this.wanted) this.send(key);
        });
        socket.on('data', (chunk: string) => {
            const lines = (pending + chunk).split('\n');
            pending = lines.pop() ?? '';
            for (const line of lines) if (line) this.onLine(line);
        });
        // Without this listener a refused or broken socket would end the order process.
        socket.on('error', () => undefined);
        socket.on('close', () => {
            this.connected = false;
            this.socket = null;
            this.held.clear(); // a reconnect starts from the capture's replay, never from an old book
            if (!this.loggedDown) Log.log(`[order] Prism tick socket ${this.socketPath} not available - Breeze quotes use the ANT REST read until it is back`);
            this.loggedDown = true;
            this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
            this.retryTimer.unref();
        });
    }

    private send(key: string): void {
        const [exchange, token] = key.split('|');
        for (const cmd of ['subscribe', 'subscribeDepth']) this.socket?.write(JSON.stringify({ cmd, exchange, token }) + '\n');
    }

    private onLine(line: string): void {
        let t: any;
        try { t = JSON.parse(line); } catch { return; }
        if (!t || t.e === undefined || t.tk === undefined) return;
        const key = `${t.e}|${t.tk}`;
        if (!this.wanted.has(key)) return;
        const h = this.held.get(key) ?? { bid: 0, ask: 0, ltp: 0, at: 0, ft: 0 };
        // Partial updates omit unchanged fields: only a field that is present replaces the held one. A present 0 means an empty side.
        const bid = num(t.bp1), ask = num(t.sp1), lp = num(t.lp), ft = num(t.ft);
        if (!Number.isNaN(bid)) h.bid = bid;
        if (!Number.isNaN(ask)) h.ask = ask;
        if (!Number.isNaN(lp)) h.ltp = lp;
        if (!Number.isNaN(ft)) h.ft = ft;
        h.at = Date.now();
        this.held.set(key, h);
        const list = this.waiters.get(key);
        if (list && this.usable(key)) { this.waiters.delete(key); for (const w of list) w(); }
    }
}
