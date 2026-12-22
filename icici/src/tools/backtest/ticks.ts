/**
 * The recorded ticks of one backup day, read line by line (a day is never held in memory) and merged into one stream in time order.
 */
import * as fs from 'fs';

export interface Tick { ltp: number; ltt: number; strike?: number; optionType?: 'CE' | 'PE'; tsym?: string; tbq?: number; tsq?: number }

// The files are nearly in time order (a few rows 1 s late): rows are held back this long and released sorted, file order on a tie.
const HOLD_MS = 60000;

function* lines(file: string): Generator<string> {
    const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(1 << 20);
    let rest = '', n: number;
    try {
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
            const parts = (rest + buf.toString('latin1', 0, n)).split('\n');
            rest = parts.pop()!;
            yield* parts;
        }
        if (rest) yield rest;
    } finally { fs.closeSync(fd); }
}

// NIFTY rows of a backup CSV. No field of these files holds a comma, so a plain split is enough.
function* niftyRows(file: string): Generator<Tick> {
    let col: Record<string, number> | null = null;
    for (const line of lines(file)) {
        if (col && !line.includes('"NIFTY"')) continue;
        const f = line.trim().split(',').map((x) => (x[0] === '"' ? x.slice(1, -1) : x));
        if (!col) { col = {}; for (let i = 0; i < f.length; i++) col[f[i]] = i; continue; }
        if (f[col.index] !== 'NIFTY') continue;
        const t: Tick = { ltp: Number(f[col.ltp]), ltt: Number(f[col.ltt]) * 1000 };
        if (col.strike !== undefined) {
            t.strike = Number(f[col.strike]); t.optionType = f[col.optionType] as 'CE' | 'PE'; t.tsym = f[col.tsym];
            const tbq = f[col.tbq] ? Number(f[col.tbq]) : NaN, tsq = f[col.tsq] ? Number(f[col.tsq]) : NaN;
            if (Number.isFinite(tbq) && Number.isFinite(tsq)) { t.tbq = tbq; t.tsq = tsq; }
        }
        yield t;
    }
}

function* inTimeOrder(rows: Iterable<Tick>, file: string): Generator<Tick> {
    let pending: Tick[] = [], head = 0, newest = 0, released = 0;
    for (const t of rows) {
        if (t.ltt < released) throw new Error(`${file}: a row is more than ${HOLD_MS / 1000}s out of order`);
        let i = pending.length;
        while (i > head && pending[i - 1].ltt > t.ltt) i--;
        if (i === pending.length) pending.push(t); else pending.splice(i, 0, t);
        newest = Math.max(newest, t.ltt);
        while (head < pending.length && pending[head].ltt <= newest - HOLD_MS) { released = pending[head].ltt; yield pending[head++]; }
        if (head > 4096) { pending = pending.slice(head); head = 0; }
    }
    while (head < pending.length) yield pending[head++];
}

// Index and option ticks of the day, the index tick first on a tie. An option tick has `strike`.
export function* dayTicks(niftyFile: string, optionFile: string): Generator<Tick> {
    const index = inTimeOrder(niftyRows(niftyFile), niftyFile), options = inTimeOrder(niftyRows(optionFile), optionFile);
    let n = index.next().value as Tick | undefined, o = options.next().value as Tick | undefined;
    if (!n || !o) return;
    while (n || o) {
        if (n && (!o || n.ltt <= o.ltt)) { yield n; n = index.next().value; } else { yield o!; o = options.next().value; }
    }
}
