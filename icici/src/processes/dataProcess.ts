// This host is dual-stack; Node's Happy-Eyeballs connection logic prefers
// IPv6 when both are available, which bypasses AliceBlue/ANT's IPv4-only
// allowlist for a3.aliceblueonline.com. The tick feed no longer calls ANT (ticks come from the local Prism capture socket), but the override
// stays so any ANT call made from this process (e.g. the contract master) keeps working (see kiteDns.ts's comment for the root cause and
// why this is scoped to specific hostnames rather than forced process-wide).
import '../util/tz'; // pin TZ=Asia/Kolkata before any other module reads the clock
import { installIpv4OnlyHostOverride } from './order/kiteDns';
installIpv4OnlyHostOverride();

import Log from '../util/Log';
import Mongo from '../tools/mongo';
import PrismDataStream from './data/PrismDataStream';
import AntDataStream from './data/AntDataStream';
import ANT from '../ant/ANT';
import configService from '../prism/ConfigService';
import { DataStream } from './data/DataStream';
import { DataServer } from './data/DataServer';
import { getTickStore } from './data/TickStore';
import { CandleService } from './data/CandleService';
import { FeedSource, DEFAULT_FEED_SOURCE } from '../ipc/feedSource';

// Entry point for the `data` process. Its only tick source is the Prism capture's local tick socket (PrismDataStream); ANT and Breeze do
// orders and order notifications only. The one stream serves the 'ant' FeedSource (the label now just means "exchange-token feed": Kite,
// ANT, Breeze, Prism and paper all use the same exchange tokens, see src/ipc/feedSource.ts). NIFTY + SENSEX + the NIFTY future are always
// subscribed; options are subscribed/unsubscribed on demand by `trading` and `frontend` over the data Unix socket
// (src/ipc/dataProtocol.ts, DataServer). Ticks go out on that same socket as newline-delimited JSON to every connected client.

async function main() {
    await Mongo.init().catch((e) => Log.log('[data] Mongo.init failed (continuing without persistence):', e));

    // Ticks are broadcast to every connected client (the server is created below, before any stream connects).
    let server: DataServer;
    // settings.tickFeed in config.yml picks the one tick source, read once at start (a change needs a `data` restart): 'prism' (default) = the
    // Prism capture's tick socket, 'ant' = AliceBlue's own websocket. Either way it serves the 'ant' FeedSource (every broker's tokens).
    const tickFeed = String(configService.getConfig().settings?.tickFeed ?? 'prism').toLowerCase();
    if (tickFeed !== 'prism' && tickFeed !== 'ant') Log.log(`[data] settings.tickFeed '${tickFeed}' is not 'prism' or 'ant'; using 'prism'`);
    const useAnt = tickFeed === 'ant';
    Log.log(`[data] Tick feed: ${useAnt ? 'ANT websocket' : 'Prism capture'} (settings.tickFeed)`);
    // With the ANT feed the capture service is not there to supply candles (strategy/Candles.ts): this process builds them from its own ticks
    // and serves them on the capture's port. With 'prism' the capture serves them itself.
    const candles = useAnt ? new CandleService() : null;
    const onTick = (tick: any): void => {
        server.broadcast(tick);
        try { candles?.onTick(tick); } catch (e) { Log.log('[data] candle tick failed:', e); }
    };
    const streams: Partial<Record<FeedSource, DataStream>> = {
        ant: useAnt ? AntDataStream.getInstance(onTick) : PrismDataStream.getInstance(onTick),
    };
    const reloadSessionFns: Partial<Record<FeedSource, () => void>> = {
        // A fresh OAuth login writes the session file from the frontend process, so re-read it before reconnecting the ANT feed.
        ant: () => { if (useAnt) ANT.getInstance().reloadSession(); },
    };

    const withStream = (source: string | undefined, op: (stream: DataStream, source: FeedSource) => void): void => {
        const feed: FeedSource = (source as FeedSource | undefined) ?? DEFAULT_FEED_SOURCE;
        const stream = streams[feed];
        if (!stream) {
            Log.log('[data] Unknown feed source:', feed);
            return;
        }
        op(stream, feed);
    };
    // The exchange ('NFO'/'BFO') comes from DataLink callers (tokenRouter / exitMonitor); each DataStream defaults to 'NFO' when omitted.
    server = new DataServer({
        subscribe: (kind, token, source, exchange) => {
            withStream(source, (stream, feed) => {
                if (kind === 'subscribe') stream.subscribeOption(token, exchange);
                else if (stream.subscribeOptionDepth) stream.subscribeOptionDepth(token, exchange);
                else Log.log(`[data] subscribeDepth: ${feed} stream does not support depth mode`);
            });
        },
        unsubscribe: (kind, token, source, exchange) => withStream(source, (stream, feed) => {
            if (kind === 'subscribe') stream.unsubscribeOption(token, exchange);
            else if (stream.unsubscribeOptionDepth) stream.unsubscribeOptionDepth(token, exchange);
            else Log.log(`[data] unsubscribeDepth: ${feed} stream does not support depth mode`);
        }),
        other: (cmd) => {
            if (cmd.cmd === 'reconnect') {
                withStream(cmd.source, (stream, feed) => {
                    reloadSessionFns[feed]?.();
                    stream.reconnect().catch((e) => Log.log(`[data] Manual reconnect (${feed}) failed:`, e));
                });
            } else {
                Log.log('[data] Unknown command:', cmd);
            }
        },
    });
    server.start();
    candles?.start();
    // Tick history of option contracts (settings.storeTicks): starts its own flush timer; Mongo may still be down (retried, never fatal).
    getTickStore().start();
    process.on('SIGTERM', () => {
        server.stop();
        candles?.stop();
        const done = () => process.exit(0);
        setTimeout(done, 2000).unref?.(); // flush what is buffered, but never hold the shutdown
        getTickStore().stop().then(done, done);
    });

    // Not fatal if it fails (e.g. the capture is not up yet): the command server above is already listening, and the stream retries with a
    // bounded backoff (also after the market close).
    for (const [source, stream] of Object.entries(streams)) {
        stream!
            .connectWithRetry()
            .then(() => Log.log(`[data] ${source} stream ready`))
            .catch((e) => Log.log(`[data] Initial ${source} connect failed (retrying with backoff):`, e?.message ?? e));
    }
    Log.log(`[data] Ready - NIFTY/SENSEX always subscribed (${useAnt ? 'ANT' : 'Prism capture'}), streaming on the data socket.`);
}

main().catch((e) => {
    Log.log('[data] Fatal startup error:', e);
    process.exit(1);
});

process.on('unhandledRejection', (reason) => {
    Log.log('[data] Unhandled promise rejection (process kept alive):', reason);
});
// No uncaughtException handler on purpose: an uncaught error here means the feed may be half-dead, and exiting makes that loud - the
// clients see the socket close and raise a feed-down alert (the orchestrator does not restart `data`, review decision 5; an operator
// restarts it outside market hours). Staying up would leave every position tick-starved with nothing to say so.
