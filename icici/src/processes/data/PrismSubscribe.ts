import net from 'net';

/**
 * Asks the Prism capture (~/later/data, src/tickServer.ts there) to record the contracts icici subscribes. Nothing here affects
 * trading: the capture's ticks are thrown away unread, nothing is logged, and a missing or broken socket is only retried.
 * The capture has no unsubscribe and forgets its requests when it restarts, so all of them are sent again on every connect.
 */
export class PrismSubscribe {
    private readonly wanted = new Set<string>(); // `${exchange}|${token}`
    private socket: net.Socket | null = null;
    private connected = false;
    private retryTimer: NodeJS.Timeout | null = null;
    private stopped = false;

    constructor(
        private readonly socketPath: string = process.env.TICK_SOCKET || '/tmp/prism-ticks.sock',
        private readonly retryMs: number = 5000,
    ) {}

    start(): void {
        this.stopped = false;
        const socket = net.createConnection(this.socketPath);
        this.socket = socket;
        socket.on('connect', () => {
            this.connected = true;
            for (const key of this.wanted) this.send(key);
        });
        socket.resume(); // no 'data' listener: what arrives is discarded
        // Without this listener a refused or broken socket would end the data process, and the live feed with it.
        socket.on('error', () => undefined);
        socket.on('close', () => {
            this.connected = false;
            if (this.stopped) return;
            this.retryTimer = setTimeout(() => this.start(), this.retryMs);
            this.retryTimer.unref();
        });
    }

    stop(): void {
        this.stopped = true;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.socket?.destroy();
    }

    // Sent again even if already asked: the capture answers with a snapshot.
    subscribe(token: string, exchange: string = 'NFO'): void {
        const key = `${exchange}|${token}`;
        this.wanted.add(key);
        if (this.connected) this.send(key);
    }

    private send(key: string): void {
        const [exchange, token] = key.split('|');
        this.socket!.write(JSON.stringify({ cmd: 'subscribe', exchange, token }) + '\n');
    }
}
