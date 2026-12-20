import net from 'net';
import Log from '../util/Log';

type TriggerCallback = (event: string, data?: any) => void;

/**
 * The Prism capture's tick socket (../data (the Prism capture), src/tickServer.ts there), shaped like src/tools/antws/AntWebSocket.ts: connect, subscribe,
 * subscribeDepth, close and on('open' | 'quote' | 'close' | 'error'), so PrismDataStream reuses the ANT tick handling.
 * Wire format: newline JSON; the capture sends EVERY raw Prism tick (the same Noren fields ANT sends: t, e, tk, lp, ft, v, ap, bp1 ...) to
 * every client, and {cmd: 'subscribe' | 'subscribeDepth', exchange, token} asks it to add a contract (answered with a replay of the latest
 * tk / dk to this client only). The capture has no unsubscribe, so the unsubscribes here do nothing. A local Unix socket needs no
 * heartbeat; a dead capture shows as a closed socket, and the caller reconnects.
 */
export const CAPTURE_SOCKET_PATH = (): string => process.env.TICK_SOCKET || '/tmp/prism-ticks.sock';
const CONNECT_TIMEOUT_MS = 5000;

class CaptureFeed {
    private socket: net.Socket | null = null;
    private open = false;
    private triggers: Record<string, TriggerCallback[]> = {};

    constructor(private readonly socketPath: string = CAPTURE_SOCKET_PATH()) {}

    connect(): Promise<void> {
        return new Promise((resolve, reject) => {
            let settled = false;
            const socket = net.createConnection(this.socketPath);
            this.socket = socket;
            socket.setEncoding('utf8');
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                reject(new Error(`capture socket connect timed out (${this.socketPath})`));
                socket.destroy();
            }, CONNECT_TIMEOUT_MS);
            let pending = '';
            socket.on('connect', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                this.open = true;
                resolve();
                this.trigger('open');
            });
            socket.on('data', (chunk: string) => {
                const lines = (pending + chunk).split('\n');
                pending = lines.pop() ?? '';
                for (const line of lines) {
                    if (!line) continue;
                    let data: any;
                    try { data = JSON.parse(line); } catch { continue; } // a torn or foreign line is not a tick
                    if (data && (data.t === 'tk' || data.t === 'tf' || data.t === 'dk' || data.t === 'df')) this.trigger('quote', data);
                }
            });
            socket.on('error', (err) => {
                this.trigger('error', err);
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                }
            });
            socket.on('close', () => {
                clearTimeout(timer);
                const wasOpen = this.open;
                this.open = false;
                if (!settled) {
                    settled = true;
                    reject(new Error('capture socket closed before open'));
                }
                if (wasOpen) this.trigger('close');
            });
        });
    }

    // keys are `${exchange}|${token}`, as for AntWebSocket.
    subscribe(keys: string[]): void { this.send('subscribe', keys); }
    subscribeDepth(keys: string[]): void { this.send('subscribeDepth', keys); }
    // The capture never unsubscribes: kept so the stream can call them like AntWebSocket's.
    unsubscribe(_keys: string[]): void { /* no-op */ }
    unsubscribeDepth(_keys: string[]): void { /* no-op */ }

    private send(cmd: 'subscribe' | 'subscribeDepth', keys: string[]): void {
        if (!this.socket || !this.open) {
            Log.log(`[CaptureFeed] Cannot ${cmd}: socket not open`);
            return;
        }
        for (const key of keys) {
            const [exchange, token] = key.split('|');
            if (!exchange || !token) continue;
            this.socket.write(JSON.stringify({ cmd, exchange, token }) + '\n');
        }
    }

    on(event: string, callback: TriggerCallback): void {
        (this.triggers[event] ??= []).push(callback);
    }

    private trigger(event: string, data?: any): void {
        for (const cb of this.triggers[event] ?? []) cb(event, data);
    }

    close(): void {
        this.open = false;
        this.socket?.destroy();
    }
}

export default CaptureFeed;
