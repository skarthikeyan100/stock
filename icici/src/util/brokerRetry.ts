import Log from './Log';
import { PRICE_BAND_REJECTION } from './notPlaced';

// ONE back-off rule for every loop that sends a broker order again after a failure (resting sells, price-rule exits, stop / end-of-day closes,
// the in-app exit monitor, buy retries). Per loop and key (a leg / contract): 10 s, 20 s, 40 s ... capped at 5 min, forgotten on success.
// A PERMANENT rejection (static IP, login / session, invalid order parameters) is tried once more; the second one in a row on a broker raises ONE
// alert and PAUSES that broker's retries until an order is accepted by that broker again (brokerOrderAccepted). So that this can never deadlock
// when nothing else places an order, one waiting retry per broker is let through every 5 min (every minute for an urgent one, e.g. past the
// end-of-day close), the one that has waited longest first. A pause only delays: nothing is ever given up or dropped here, and a FIRST attempt is
// never held back. Transient errors (timeout, connection, 429) back off but never pause. This is a throttle held in memory, not an operator
// control: a restart clears it.
export const RETRY_BASE_MS = 10_000;
export const RETRY_CAP_MS = 5 * 60_000;
export const PAUSE_PROBE_MS = 5 * 60_000;
export const URGENT_CAP_MS = 60_000;
export const retryBackoffMs = (failures: number): number => Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));

const TRANSIENT = /429|too many requests|rate.?limit|timed? ?out|timeout|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up|network|no response|try again|temporar|service unavailable|\b50[234]\b/i;
const PERMANENT = new RegExp([
    // static IP
    'static ip', 'invalid ip', 'ip address', '\\bIPs?\\b[^\\n]{0,80}(not (allowed|whitelisted|registered|authori[sz]ed)|mismatch|does not match)', 'ALGO_CHK',
    // login / session / permission
    'session (has )?(expired|invalid)', 'invalid session', 'session not (active|available)', 'no active session', 'complete \\/\\w+\\/login', 'not logged ?in', 'please (re-?)?login',
    'TokenException', 'PermissionException', 'insufficient permission', 'incorrect .{0,10}(api_key|access_token)', 'invalid (api.?key|access.?token|session.?key)', 'unauthori[sz]ed', '(status code|HTTP) 40[13]\\b',
    // invalid order parameters
    'InputException', 'invalid [`\'"]?(order|quantity|qty|symbol|trading.?symbol|product|instrument|exchange)', 'should be (a )?multiple of', 'kindly pass',
].join('|'), 'i');

/** A network / transport failure (timeout, connection, DNS, 429, 5xx): the broker never judged the order, so sending it again can succeed.
 *  A hedge buy is retried only for such an error; any other refusal gives the hedge up (user's decision 2026-12-22). */
export function isNetworkError(e: unknown): boolean {
    return TRANSIENT.test(errorText(e));
}

/** The text of a broker error whatever its shape (Error, the Kite SDK's plain object, a Noren reply, a string). */
export function errorText(e: unknown): string {
    if (typeof e === 'string') return e;
    const x = e as any;
    const parts = [x?.message, x?.emsg, x?.error_type, x?.cause?.message, x?.cause?.error_type].filter((p) => typeof p === 'string' && p);
    return parts.length ? parts.join(' ') : String(e);
}

export function isPermanentRejection(e: unknown): boolean {
    const text = errorText(e);
    return PERMANENT.test(text) && !TRANSIENT.test(text) && !PRICE_BAND_REJECTION.test(text) && !/nothing sellable|covered by other users|already in progress/i.test(text);
}

interface Pause { streak: number; paused: boolean; lastProbeAt: number; acceptedAt: number; waiting: Map<string, { triedAt: number; askedAt: number }> }
const brokers = new Map<string, Pause>();
const brokerKey = (broker: string | undefined): string => String(broker || 'kite').toLowerCase();
function pauseOf(broker: string): Pause {
    let p = brokers.get(broker);
    if (!p) { p = { streak: 0, paused: false, lastProbeAt: 0, acceptedAt: 0, waiting: new Map() }; brokers.set(broker, p); }
    return p;
}
export const isBrokerRetryPaused = (broker: string): boolean => !!brokers.get(brokerKey(broker))?.paused;

/** Called by the broker clients when an order placement was accepted: ends a pause, and the retries it held are due at once. */
export function brokerOrderAccepted(broker: string, now = Date.now()): void {
    const p = brokers.get(brokerKey(broker));
    if (!p) return;
    p.streak = 0;
    if (!p.paused) return;
    p.paused = false;
    p.acceptedAt = now;
    p.waiting.clear();
    Log.log(`[brokerRetry] ${brokerKey(broker)} accepted an order again - the paused retries resume`);
}

export interface RetryFailure {
    n: number;          // failures of this key in a row
    delayMs: number;    // back-off before its next attempt (a paused broker may hold it longer)
    permanent: boolean;
    log: boolean;       // the caller writes its line (1st, then every 10th)
    alert: boolean;     // ... as an ALERT (never for a permanent rejection: the one broker alert comes from here)
}

interface KeyState { n: number; at: number; permanent: boolean; broker: string }
let instances = 0;

export class BrokerRetry {
    private readonly keys = new Map<string, KeyState>();
    private readonly id = ++instances;

    failures(key: string): number { return this.keys.get(key)?.n ?? 0; }
    /** Was the last failure of `key` a permanent rejection? */
    permanent(key: string): boolean { return !!this.keys.get(key)?.permanent; }
    forget(key: string): void {
        const s = this.keys.get(key);
        if (s) brokers.get(s.broker)?.waiting.delete(`${this.id}:${key}`);
        this.keys.delete(key);
    }
    /** Every key of this loop owner starts fresh (an operator's reset): the next attempt of each is a first attempt again. */
    clear(): void { for (const key of [...this.keys.keys()]) this.forget(key); }

    /** May `key` be tried now? Ask immediately before the attempt: on a paused broker a true answer uses up the probe. */
    due(key: string, urgent = false, now = Date.now()): boolean {
        const s = this.keys.get(key);
        if (!s) return true; // never failed: a first attempt is never held back
        const p = brokers.get(s.broker);
        if (s.permanent && p && p.acceptedAt > s.at) return true; // the broker takes orders again
        const delay = retryBackoffMs(s.n);
        if (now - s.at < (urgent ? Math.min(delay, URGENT_CAP_MS) : delay)) return false;
        if (!p?.paused) return true;
        const me = `${this.id}:${key}`;
        p.waiting.set(me, { triedAt: s.at, askedAt: now });
        if (now - p.lastProbeAt < (urgent ? URGENT_CAP_MS : PAUSE_PROBE_MS)) return false;
        for (const [other, w] of p.waiting) if (other !== me && now - w.askedAt < URGENT_CAP_MS && w.triedAt < s.at) return false; // one that waited longer goes first
        p.lastProbeAt = now;
        p.waiting.delete(me);
        return true;
    }

    fail(broker: string | undefined, key: string, error: unknown, now = Date.now()): RetryFailure {
        const name = brokerKey(broker);
        const n = (this.keys.get(key)?.n ?? 0) + 1;
        const permanent = isPermanentRejection(error);
        this.keys.set(key, { n, at: now, permanent, broker: name });
        if (permanent) {
            const p = pauseOf(name);
            p.streak++;
            if (p.paused) p.lastProbeAt = now;
            else if (p.streak >= 2) {
                p.paused = true;
                p.lastProbeAt = now;
                Log.log(`[brokerRetry] ALERT: ${name} is refusing orders (${errorText(error).slice(0, 250)}) - retries on ${name} are PAUSED until it accepts an order again; one waiting retry is tried every ${PAUSE_PROBE_MS / 60000} min. Exits on ${name} may be unplaced: check the broker`);
            }
        }
        const log = n === 1 || n % 10 === 0;
        return { n, delayMs: retryBackoffMs(n), permanent, log, alert: log && !permanent };
    }
}
