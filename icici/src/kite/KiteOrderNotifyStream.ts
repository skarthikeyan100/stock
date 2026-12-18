import { KiteTicker } from 'kiteconnect';
import Log from '../util/Log';
import Kite from './Kite';

// Kite's order updates over its websocket (https://kite.trade/docs/connect/v3/websocket/: text messages of type "order" carry the postback
// payload). Only order updates are used; no instrument is subscribed (ticks come from the Prism capture). A push only says "look at this order
// now" (processes/order/restingWatch.ts): the fill is read and booked by the usual paths, and the 15 s poll stays as the backstop. The ticker
// reconnects on its own; a new day's token replaces the socket (connect() again after a session reload).
class KiteOrderNotifyStream {
    static onOrderUpdate?: (order: any) => void;
    private static ticker: any;
    private static token: string | undefined;

    static connect(): void {
        const credentials = Kite.getInstance().tickerCredentials();
        if (!credentials || credentials.access_token === this.token) return;
        this.disconnect();
        this.token = credentials.access_token;
        const ticker = new KiteTicker(credentials);
        ticker.on('order_update', (order: any) => {
            try { this.onOrderUpdate?.(order); } catch (e: any) { Log.log('[KiteOrderNotify] handler failed:', e?.message ?? e); }
        });
        ticker.on('connect', () => Log.log('[KiteOrderNotify] connected'));
        ticker.on('error', (e: any) => {
            const message = String(e?.message ?? e);
            // 403 on the upgrade = the token is expired or invalid; retrying the same token can never succeed. Stop once and wait for the
            // next session reload (connect() after login) instead of retrying up to 50 times.
            if (/\b403\b/.test(message)) {
                Log.log('[KiteOrderNotify] token rejected (403): not reconnecting until the next Kite login - order status comes from the poll');
                if (this.ticker === ticker) this.disconnect();
                return;
            }
            Log.log('[KiteOrderNotify] socket error:', message);
        });
        ticker.on('noreconnect', () => { Log.log('[KiteOrderNotify] gave up reconnecting - order status comes from the poll until the next session reload'); this.token = undefined; });
        this.ticker = ticker;
        ticker.connect();
    }

    static disconnect(): void {
        try { this.ticker?.autoReconnect(false); this.ticker?.disconnect(); } catch { /* not connected */ }
        this.ticker = undefined;
        this.token = undefined;
    }
}

export default KiteOrderNotifyStream;
