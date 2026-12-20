#!/usr/bin/env node
// Analysis-only backtest of a RandomStrategy (not wired into the platform, no config block, no tests).
//
// Slot = one Pcr.csv row (PCR is fetched every minute). At each slot, using the latest data at or before the slot time:
//   - PCR direction:      PCR > 1 -> PE, else CE (the platform's rule).
//   - Order-book surplus: ATM CE (ceil spot/50*50) and ATM PE (floor spot/50*50), surplus = tbq - tsq. The larger surplus
//                         must be > 0; its side is the direction (MomentumAtFixedTimeStrategy's rule). Otherwise no direction.
//   - Agreed direction:   PCR direction == surplus direction. Otherwise no signal.
//   - Entry rule:         the agreed direction equals the agreed direction of the previous slot (both slots must agree).
//   - Entry:              buy 1 lot (65) of the ATM option of that side at the latest tick price at the slot time, one position
//                         at a time, only between 09:30 and the EOD time. Slots while a position is open update the
//                         previous-slot state but do not enter.
//   - Exit:               target +10 points or stop -10 points on that contract's next tick, whichever is hit first.
//                         Neither hit: exit at the last tick at or before 15:10 (EOD). A fill is the tick price that
//                         crosses the level (no slippage, no spread).
// Contract: the nearest expiry at or after the slot time for the chosen strike and side.
//
// Usage (repo root): node scripts/claude/random-strategy-backtest.js [baseDir] [--verbose]
//   baseDir defaults to /home/karthikeyan/work/data/backups; each <Mon-DD>/csv/{Quote,OptionQuote,Pcr}.csv is one day.
// Read-only: never writes files, never touches Mongo, config.yml or state files.

const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');

const LOT = 65;
const TARGET = 10;
const STOP = 10;
const STRIKE_STEP = 50;
const FIRST_SLOT = '09:30';
const EOD = '15:10';
const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

const args = process.argv.slice(2);
const VERBOSE = args.includes('--verbose');
const BASE = args.find((a) => !a.startsWith('--')) || require('path').resolve(__dirname, '../../../data/backups');

// IST wall-clock -> epoch ms on a YYYY-MM-DD day.
const istMs = (day, hhmm) => Date.parse(`${day}T${hhmm}:00+05:30`);
const hms = (ms) => new Date(ms + 330 * 60000).toISOString().slice(11, 19);
const dayOf = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);

// Latest element with t <= at in an array sorted by t (binary search), or null.
function latestAtOrBefore(arr, at) {
    let lo = 0, hi = arr.length - 1, found = null;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].t <= at) { found = arr[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
}

// Index of the first element with t > at (binary search).
function firstAfter(arr, at) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].t <= at) lo = mid + 1; else hi = mid;
    }
    return lo;
}

// Expiry of a tsym such as NIFTY01DEC26C25450 -> epoch ms of 15:30 IST on the expiry day.
function expiryOf(tsym) {
    const m = /^NIFTY(\d{2})([A-Z]{3})(\d{2})([CP])(\d+)$/.exec(tsym);
    if (!m || MONTHS[m[2]] === undefined) return null;
    const iso = `20${m[3]}-${String(MONTHS[m[2]]).padStart(2, '0')}-${m[1]}`;
    return istMs(iso, '15:30');
}

class RandomStrategy {
    constructor({ target = TARGET, stop = STOP, lot = LOT } = {}) {
        this.target = target;
        this.stop = stop;
        this.lot = lot;
        this.prevAgreed = null; // agreed direction of the previous slot ('CE' | 'PE' | null)
        this.position = null; // { side, tsym, strike, entryT, entry, exitT, exit, reason }
    }

    // PCR and surplus directions for one slot. ce / pe: { tbq, tsq } of the ATM contracts at the slot time, or null.
    static directions(pcr, ce, pe) {
        const pcrDir = pcr > 1 ? 'PE' : 'CE';
        let surplusDir = null;
        if (ce && pe) {
            const ceS = ce.tbq - ce.tsq;
            const peS = pe.tbq - pe.tsq;
            if (ceS > peS && ceS > 0) surplusDir = 'CE';
            else if (peS > ceS && peS > 0) surplusDir = 'PE';
        }
        const agreed = surplusDir !== null && pcrDir === surplusDir ? pcrDir : null;
        return { pcrDir, surplusDir, agreed };
    }

    // Called once per slot. Returns the trade opened on this slot, or null.
    onSlot(slotT, signal, open) {
        const { agreed } = signal;
        const matchesPrevious = agreed !== null && agreed === this.prevAgreed;
        this.prevAgreed = agreed;
        if (!matchesPrevious || this.position) return null;
        if (slotT < istMs(dayOf(slotT), FIRST_SLOT) || slotT >= istMs(dayOf(slotT), EOD)) return null;
        const entry = open(agreed); // { tsym, strike, t, price, exitT, exit, reason } or null when no price
        if (!entry) return null;
        this.position = { side: agreed, ...entry };
        return this.position;
    }
}

// Exit for a long option bought at entryT/entry: first tick after entryT that reaches target or stop; else EOD.
function simulateExit(ticks, entryT, entry, target, stop, eodT) {
    let i = firstAfter(ticks, entryT);
    let last = null;
    for (; i < ticks.length && ticks[i].t <= eodT; i++) {
        const tk = ticks[i];
        last = tk;
        if (tk.ltp >= entry + target) return { exitT: tk.t, exit: tk.ltp, reason: 'target' };
        if (tk.ltp <= entry - stop) return { exitT: tk.t, exit: tk.ltp, reason: 'stop' };
    }
    if (last) return { exitT: last.t, exit: last.ltp, reason: 'EOD' };
    return { exitT: entryT, exit: entry, reason: 'no later tick (flat)' };
}

function loadDay(dir) {
    const read = (f) => parse(fs.readFileSync(path.join(dir, f), 'utf-8'), { columns: true, skip_empty_lines: true, trim: true });
    const pcrRows = read('Pcr.csv').filter((r) => r.index === 'NIFTY' && r.pcr !== '');
    const quoteRows = read('Quote.csv').filter((r) => r.index === 'NIFTY');
    const optRows = read('OptionQuote.csv').filter((r) => r.index === 'NIFTY');

    const slots = pcrRows
        .map((r) => ({ t: Date.parse(String(r.fetchedAt).replace(' ', 'T') + '+05:30'), pcr: Number(r.pcr) }))
        .filter((s) => Number.isFinite(s.t) && Number.isFinite(s.pcr))
        .sort((a, b) => a.t - b.t);

    const spot = quoteRows
        .map((r) => ({ t: Number(r.ltt) * 1000, ltp: Number(r.ltp) }))
        .filter((q) => Number.isFinite(q.t) && Number.isFinite(q.ltp))
        .sort((a, b) => a.t - b.t);

    // Per tsym: ticks sorted by time. Option tbq/tsq are kept as numbers when present.
    const byTsym = new Map();
    const contracts = new Map(); // `${strike}|${right}` -> [{ expT, tsym }]
    for (const r of optRows) {
        const t = Number(r.ltt) * 1000;
        if (!Number.isFinite(t)) continue;
        let list = byTsym.get(r.tsym);
        if (!list) {
            list = [];
            byTsym.set(r.tsym, list);
            const expT = expiryOf(r.tsym);
            const right = r.optionType === 'PE' ? 'PE' : 'CE';
            if (expT !== null) {
                const key = `${Number(r.strike)}|${right}`;
                if (!contracts.has(key)) contracts.set(key, new Map());
                contracts.get(key).set(r.tsym, expT);
            }
        }
        list.push({
            t,
            ltp: r.ltp === '' ? NaN : Number(r.ltp),
            tbq: r.tbq === '' ? NaN : Number(r.tbq),
            tsq: r.tsq === '' ? NaN : Number(r.tsq),
        });
    }
    for (const list of byTsym.values()) list.sort((a, b) => a.t - b.t);
    // Nearest expiry list per strike|right, sorted by expiry.
    const expiries = new Map();
    for (const [key, m] of contracts) {
        expiries.set(key, [...m.entries()].map(([tsym, expT]) => ({ tsym, expT })).sort((a, b) => a.expT - b.expT));
    }
    return { slots, spot, byTsym, expiries };
}

// The tsym of the nearest expiry at or after slotT for strike and side.
function nearestTsym(day, strike, side, slotT) {
    const list = day.expiries.get(`${strike}|${side}`) || [];
    const hit = list.find((c) => c.expT >= slotT);
    return hit ? hit.tsym : null;
}

function runDay(dir, day) {
    const dayStr = dayOf(day.slots[0].t);
    const eodT = istMs(dayStr, EOD);
    const strat = new RandomStrategy();
    const trades = [];

    for (const slot of day.slots) {
        const spotRow = latestAtOrBefore(day.spot, slot.t);
        if (!spotRow) continue;
        const spot = spotRow.ltp;
        const ceStrike = Math.ceil(spot / STRIKE_STEP) * STRIKE_STEP;
        const peStrike = Math.floor(spot / STRIKE_STEP) * STRIKE_STEP;
        const ceTsym = nearestTsym(day, ceStrike, 'CE', slot.t);
        const peTsym = nearestTsym(day, peStrike, 'PE', slot.t);
        const latestOf = (tsym) => {
            if (!tsym) return null;
            const row = latestAtOrBefore(day.byTsym.get(tsym) || [], slot.t);
            return row && Number.isFinite(row.tbq) && Number.isFinite(row.tsq) ? row : null;
        };
        const ce = latestOf(ceTsym);
        const pe = latestOf(peTsym);
        const signal = RandomStrategy.directions(slot.pcr, ce, pe);

        if (strat.position && slot.t >= strat.position.exitT) strat.position = null; // closed by an earlier tick

        const trade = strat.onSlot(slot.t, signal, (side) => {
            const tsym = side === 'CE' ? ceTsym : peTsym;
            const strike = side === 'CE' ? ceStrike : peStrike;
            if (!tsym) return null;
            const row = latestAtOrBefore(day.byTsym.get(tsym), slot.t);
            if (!row || !Number.isFinite(row.ltp)) return null;
            const ex = simulateExit(day.byTsym.get(tsym), row.t, row.ltp, TARGET, STOP, eodT);
            return { tsym, strike, t: row.t, price: row.ltp, exitT: ex.exitT, exit: ex.exit, reason: ex.reason };
        });

        if (VERBOSE) {
            const fmt = (r) => (r ? `${r.tbq}/${r.tsq}` : 'n/a');
            console.log(`  slot ${hms(slot.t)} spot ${spot} PCR ${slot.pcr.toFixed(3)} (${signal.pcrDir}) CE tbq/tsq ${fmt(ce)} PE ${fmt(pe)} surplus ${signal.surplusDir} agreed ${signal.agreed}${trade ? ' -> ENTER ' + trade.side : ''}`);
        }
        if (trade) {
            trades.push({
                date: dayStr, side: trade.side, tsym: trade.tsym, strike: trade.strike,
                entryT: trade.t, entry: trade.price, exitT: trade.exitT, exit: trade.exit, reason: trade.reason,
                points: trade.exit - trade.price,
            });
            // Keep the position open in the strategy until its exit time (slots before exitT do not enter).
            strat.position = { exitT: trade.exitT };
        }
    }
    return trades;
}

function summarize(label, trades) {
    const n = trades.length;
    const wins = trades.filter((t) => t.points > 0).length;
    const losses = trades.filter((t) => t.points < 0).length;
    const pts = trades.reduce((a, t) => a + t.points, 0);
    const byReason = (r) => trades.filter((t) => t.reason === r).length;
    const rupees = pts * LOT;
    console.log(`${label.padEnd(12)} trades ${String(n).padStart(3)}  wins ${String(wins).padStart(3)}  losses ${String(losses).padStart(3)}  ` +
        `target ${byReason('target')}  stop ${byReason('stop')}  EOD ${byReason('EOD')}  points ${pts.toFixed(2).padStart(8)}  rupees ${rupees.toFixed(0).padStart(9)}`);
}

function main() {
    const days = fs.readdirSync(BASE).filter((d) => fs.existsSync(path.join(BASE, d, 'csv', 'Pcr.csv'))).sort();
    const all = [];
    console.log(`RandomStrategy backtest: lot ${LOT}, target ${TARGET} pts, stop ${STOP} pts, slots from ${FIRST_SLOT} (1 per minute, PCR row), EOD ${EOD}`);
    console.log(`Days: ${days.join(', ')}\n`);
    for (const d of days) {
        const dir = path.join(BASE, d, 'csv');
        const day = loadDay(dir);
        if (day.slots.length === 0 || day.spot.length === 0) { console.log(`${d}: skipped (no PCR or no NIFTY quote rows)`); continue; }
        if (VERBOSE) console.log(`== ${d}`);
        const trades = runDay(dir, day);
        all.push(...trades);
        if (!VERBOSE) console.log(`${d}: ${trades.length} trade(s)`);
        for (const t of trades) {
            console.log(`   ${t.date} ${hms(t.entryT)} BUY ${t.side} ${t.tsym} @ ${t.entry} -> ${hms(t.exitT)} ${t.exit} (${t.reason}) ${t.points >= 0 ? '+' : ''}${t.points.toFixed(2)} pts`);
        }
    }
    console.log('');
    summarize('TOTAL', all);
    const sides = ['CE', 'PE'];
    for (const s of sides) summarize(`side ${s}`, all.filter((t) => t.side === s));
}

main();
