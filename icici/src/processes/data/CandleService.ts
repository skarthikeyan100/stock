import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import Log from '../../util/Log';

// Today's 1-minute NIFTY / SENSEX candles built from the `data` process's own ticks, served as GET /candles?index=NIFTY&interval=1 in the
// format strategy/Candles.ts reads. Used with settings.tickFeed 'ant' (with 'prism' the capture service serves the same route on the same port).
// Every finished minute is appended to <dir>/<IST date>.jsonl and reloaded at start, so a restart of `data` loses only the minutes it was down.
export type CandleIndex = 'NIFTY' | 'SENSEX';
export interface MinuteCandle { index: CandleIndex; time: number; open: number; high: number; low: number; close: number } // time = epoch second the minute starts

const IST_OFFSET_SECONDS = 19800;
const OPEN_SECONDS = 9 * 3600 + 15 * 60;
const CLOSE_SECONDS = 15 * 3600 + 30 * 60;
const GRACE_SECONDS = 2; // a minute with no later tick is finished this long after its end

const istDay = (epoch: number) => new Date((epoch + IST_OFFSET_SECONDS) * 1000).toISOString().slice(0, 10);

export class CandleService {
    private day = '';
    private candles = new Map<CandleIndex, MinuteCandle[]>(); // ordered by time
    private bars = new Map<CandleIndex, MinuteCandle>(); // the forming minute
    private server: http.Server | null = null;
    private timer: NodeJS.Timeout | null = null;

    constructor(
        private readonly dir: string = path.join(process.cwd(), 'data', 'candles'),
        private readonly now: () => number = () => Date.now() / 1000,
    ) {
        this.load();
    }

    // One tick of the feed (other tick types are ignored). Only today's ticks between 09:15 and 15:30 make candles.
    onTick(tick: { type?: string; quote?: { ltp?: unknown; ltt?: unknown } }): void {
        const index: CandleIndex | null = tick?.type === 'nifty' ? 'NIFTY' : tick?.type === 'sensex' ? 'SENSEX' : null;
        if (!index) return;
        const ltp = Number(tick.quote?.ltp);
        const ltt = Number(tick.quote?.ltt);
        if (!(ltp > 0) || !Number.isFinite(ltt)) return;
        this.rollDay();
        const sod = (ltt + IST_OFFSET_SECONDS) % 86400;
        if (istDay(ltt) !== this.day || sod < OPEN_SECONDS || sod >= CLOSE_SECONDS) return;

        const time = ltt - ltt % 60;
        const list = this.candles.get(index);
        if (list?.length && time <= list[list.length - 1].time) return; // that minute is already finished
        let bar = this.bars.get(index);
        if (bar && time < bar.time) return;
        if (bar && time > bar.time) {
            this.finish(bar);
            bar = undefined;
        }
        if (!bar) {
            this.bars.set(index, { index, time, open: ltp, high: ltp, low: ltp, close: ltp });
            return;
        }
        bar.high = Math.max(bar.high, ltp);
        bar.low = Math.min(bar.low, ltp);
        bar.close = ltp;
    }

    // Finishes minutes that have ended although no later tick arrived (e.g. the last one of the day).
    flushDue(): void {
        this.rollDay();
        for (const bar of Array.from(this.bars.values())) if (this.now() >= bar.time + 60 + GRACE_SECONDS) this.finish(bar);
    }

    get(index: CandleIndex): MinuteCandle[] {
        this.rollDay();
        return this.candles.get(index) ?? [];
    }

    // Serves GET /candles. A busy port (the capture service is running) is an ALERT, never a crash: the ticks must go on.
    start(port = 4000, host = 'localhost'): http.Server {
        this.server = http.createServer((req, res) => this.handle(req, res));
        this.server.on('error', (e: NodeJS.ErrnoException) => {
            Log.log(`[candles] ALERT: not serving candles on port ${port} (${e.code === 'EADDRINUSE' ? 'the port is in use - is the capture service running?' : e.message})`);
        });
        this.server.listen(port, host, () => Log.log(`[candles] Serving today's candles on http://${host}:${port}/candles (from this process's ticks)`));
        this.timer = setInterval(() => this.flushDue(), 1000);
        this.timer.unref?.();
        return this.server;
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.server?.close();
        this.server = null;
    }

    private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const reply = (status: number, body: unknown) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
        };
        if (url.pathname !== '/candles') return reply(404, { error: 'not found' });
        const index = url.searchParams.get('index');
        if ((index !== 'NIFTY' && index !== 'SENSEX') || (url.searchParams.get('interval') ?? '1') !== '1') {
            return reply(400, { error: 'index must be NIFTY or SENSEX, interval 1' });
        }
        this.flushDue();
        reply(200, this.get(index));
    }

    private rollDay(): void {
        const today = istDay(this.now());
        if (today === this.day) return;
        this.day = today;
        this.candles.clear();
        this.bars.clear();
    }

    private file(): string {
        return path.join(this.dir, `${this.day}.jsonl`);
    }

    private finish(candle: MinuteCandle): void {
        this.bars.delete(candle.index);
        this.keep(candle);
        try {
            fs.mkdirSync(this.dir, { recursive: true });
            fs.appendFileSync(this.file(), `${JSON.stringify(candle)}\n`);
        } catch (e: any) {
            Log.log(`[candles] ALERT: could not save a candle (lost if data restarts): ${e?.message ?? e}`);
        }
    }

    private keep(candle: MinuteCandle): void {
        const list = this.candles.get(candle.index) ?? [];
        this.candles.set(candle.index, list);
        if (!list.length || candle.time > list[list.length - 1].time) list.push(candle);
    }

    private load(): void {
        this.rollDay();
        let text: string;
        try {
            text = fs.readFileSync(this.file(), 'utf8');
        } catch (e: any) {
            if (e?.code !== 'ENOENT') Log.log(`[candles] ALERT: could not read today's saved candles: ${e?.message ?? e}`);
            return;
        }
        let loaded = 0;
        for (const line of text.split('\n')) {
            let c: any;
            try { c = JSON.parse(line); } catch { continue; } // blank, or a row cut short by a crash
            if ((c?.index !== 'NIFTY' && c?.index !== 'SENSEX') || ![c.time, c.open, c.high, c.low, c.close].every(Number.isFinite)) continue;
            this.keep(c);
            loaded++;
        }
        // End a cut-short row, so the next candle does not join it.
        if (text && !text.endsWith('\n')) {
            try { fs.appendFileSync(this.file(), '\n'); } catch (e) { /* the next save reports it */ }
        }
        Log.log(`[candles] Loaded ${loaded} saved candle(s) of ${this.day}`);
    }
}
