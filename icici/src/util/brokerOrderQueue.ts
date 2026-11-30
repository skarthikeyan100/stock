import { AsyncLocalStorage } from 'async_hooks';
import Log from './Log';
import { markNotPlaced } from './notPlaced';
import { sleep } from './sleep';

// ONE ORDER WRITE AT A TIME PER BROKER, ONE SECOND APART. Every call that changes anything at a broker (place, cancel, modify, GTT
// create/modify/delete, cover/bracket exit) goes through runOrderWrite at the lowest level (Kite.ts, ANT.ts, Breeze.ts, prism/RestAPI.ts),
// so strategies, max-profit trips, exit monitors, chunked square-offs and frontend buys that fire in the same instant reach the broker
// in a line instead of in parallel. 2026-11-18 10:00: ScaledHedged-Breeze's root buy got an HTTP 429 while SimpleContinuous-Breeze was
// ordering on the same account at the same moment. Different brokers run in parallel. Reads (quotes, positions, order books) are NOT queued.
//
// The rule is deliberately simple: FIFO; the next write for a broker starts only after the previous one has finished (success or
// failure) AND at least ORDER_GAP_MS later. No tokens, no back-off, no retry.
export const ORDER_GAP_MS = 1000;
let gapMs = ORDER_GAP_MS;
// A write whose turn does not come within this long is NOT sent: it fails with the NOT_PLACED flag (a definite "never reached the
// broker", safe for the caller to retry). The strategy side gives up on a request after ORDER_IPC_TIMEOUT_MS (90 s) and would treat a
// still-queued order as outcome unknown, then the order process would send it anyway; this keeps the answer definite and well inside that.
export const MAX_QUEUE_WAIT_MS = 30000;
let maxQueueWaitMs = MAX_QUEUE_WAIT_MS;
// A broker call that has not returned after this long no longer holds the line (Breeze's SDK has no HTTP timeout of its own; ANT and Kite
// time out at 15 s / 7 s). The call itself carries on and its caller still gets its result; only the next order may go.
export const MAX_SLOT_HOLD_MS = 30000;
let maxSlotHoldMs = MAX_SLOT_HOLD_MS;

// Test hook only (never an operator control): shortens the three timings so a unit test need not wait 30 s. Called with no
// argument it restores the production values.
export function setOrderQueueTimingsForTest(t: { gapMs?: number; maxQueueWaitMs?: number; maxSlotHoldMs?: number } = {}): void {
    gapMs = t.gapMs ?? ORDER_GAP_MS;
    maxQueueWaitMs = t.maxQueueWaitMs ?? MAX_QUEUE_WAIT_MS;
    maxSlotHoldMs = t.maxSlotHoldMs ?? MAX_SLOT_HOLD_MS;
    lines.clear();
    urgentSent.clear();
}

// URGENT LANE (lock profits only): writes made inside runUrgentOrderWrites skip the one-second line and are sent concurrently, each broker
// limited to its own number of writes in any one second. Kite 10 (Kite Connect forum), Breeze 10 (Breeze SDK repository, placement,
// cancel, modify and square-off together) and ANT 10 (ANT's rate-limit documentation, Order API); Prism's limit is not verified, so it gets 5. A 429 is retried after a second: a
// rate-limited request never reached the order system. The context travels with the async call (AsyncLocalStorage), so the broker clients
// need no extra parameter; a normal write made at the same moment by anything else still queues as before.
export const URGENT_WRITES_PER_SECOND: Record<string, number> = { kite: 10, breeze: 10, ant: 10, prism: 5 };
const URGENT_DEFAULT_PER_SECOND = 5;
const URGENT_WINDOW_MS = 1000;
const URGENT_429_RETRIES = 3;
const urgentContext = new AsyncLocalStorage<true>();
const urgentSent = new Map<string, number[]>(); // per broker: the send times of the urgent writes inside the current window

export const runUrgentOrderWrites = <T>(fn: () => Promise<T>): Promise<T> => urgentContext.run(true, fn);
export const inUrgentOrderContext = (): boolean => urgentContext.getStore() === true;

const isRateLimited = (e: any): boolean => Number(e?.response?.status) === 429 || /\b429\b|too many requests|rate.?limit/i.test(String(e?.message ?? e));

async function urgentSlot(broker: string): Promise<void> {
    const limit = URGENT_WRITES_PER_SECOND[broker] ?? URGENT_DEFAULT_PER_SECOND;
    for (;;) {
        const now = Date.now();
        const sent = (urgentSent.get(broker) ?? []).filter((t) => now - t < URGENT_WINDOW_MS);
        if (sent.length < limit) { sent.push(now); urgentSent.set(broker, sent); return; } // no await between the check and the claim
        urgentSent.set(broker, sent);
        await sleep(sent[0] + URGENT_WINDOW_MS - now);
    }
}

async function runUrgent<T>(broker: string, label: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        await urgentSlot(broker);
        try {
            return await fn();
        } catch (e) {
            if (attempt > URGENT_429_RETRIES || !isRateLimited(e)) throw e;
            Log.log(`[orderQueue] ${broker} ${label} was rate limited (429) - retry ${attempt}/${URGENT_429_RETRIES} in ${URGENT_WINDOW_MS} ms`);
            await sleep(URGENT_WINDOW_MS);
        } finally {
            const line = lines.get(broker);
            if (line) line.lastDoneAt = Date.now(); // the normal line keeps its gap after an urgent write
        }
    }
}

const lines = new Map<string, { tail: Promise<void>; lastDoneAt: number }>();

export async function runOrderWrite<T>(broker: string, label: string, fn: () => Promise<T>): Promise<T> {
    if (inUrgentOrderContext()) return runUrgent(broker, label, fn);
    let line = lines.get(broker);
    if (!line) { line = { tail: Promise.resolve(), lastDoneAt: 0 }; lines.set(broker, line); }
    const myLine = line;
    const enqueuedAt = Date.now();
    const prev = myLine.tail; // only ever resolves (release() below), never rejects
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    myLine.tail = prev.then(() => mine);
    await prev;
    let released = false;
    let holdTimer: NodeJS.Timeout | undefined;
    const done = (sent: boolean): void => {
        if (released) return;
        released = true;
        if (holdTimer) clearTimeout(holdTimer);
        if (sent) myLine.lastDoneAt = Date.now();
        release();
    };
    try {
        const gap = myLine.lastDoneAt + gapMs - Date.now();
        if (gap > 0) await sleep(gap);
        const waited = Date.now() - enqueuedAt;
        if (waited > maxQueueWaitMs) {
            Log.log(`[orderQueue] ALERT: ${broker} ${label} waited ${waited} ms for its turn - not sent`);
            throw markNotPlaced(new Error(`${broker} order queue: ${label} waited ${waited} ms for its turn (limit ${maxQueueWaitMs} ms) and was not sent`));
        }
        holdTimer = setTimeout(() => {
            Log.log(`[orderQueue] ALERT: ${broker} ${label} has not returned after ${maxSlotHoldMs} ms - the next ${broker} order is released`);
            done(true);
        }, maxSlotHoldMs);
        return await fn();
    } finally {
        done(holdTimer !== undefined);
    }
}
