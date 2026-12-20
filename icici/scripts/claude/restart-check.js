#!/usr/bin/env node
// Restart safety check (read-only): open legs in the strategy state files vs Mongo fills, resting sells, and today's latches.
// Used by .claude/agents/trader.md (Restart checklist, hot-restart safety check). Places nothing, writes nothing, needs no process.
//
// Usage: node scripts/claude/restart-check.js [YYYY-MM-DD] [--dir <state dir>]
//   default day: today (IST); default state dir: the repo root (.<Strategy>.<instance>.json files).
// Exit: 0 = no PROBLEM line; 1 = at least one PROBLEM line; 2 = could not read Mongo.
// Lines: OPEN (open leg), PROBLEM (must be fixed before a restart), NOTE (check at the broker; not counted as a problem), LATCH.
'use strict';
process.env.NODE_NO_WARNINGS = '1';
const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');

const ROOT = path.join(__dirname, '..', '..');
const args = process.argv.slice(2);
const dirAt = args.indexOf('--dir');
const stateDir = dirAt >= 0 ? path.resolve(args[dirAt + 1]) : ROOT;
const dayArg = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
const today = dayArg || new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const DONE = new Set(['closed', 'none', 'rejected', 'failed']); // any other leg status counts as open
const PENDING = ['pendingLimitOrders', 'pendingAntLimitOrders', 'pendingBreezeLimitOrders', 'pendingPrismLimitOrders'];

const problems = [];
const out = (line) => console.log(line);
const problem = (m) => { problems.push(m); out(`PROBLEM ${m}`); };

function loadStates() {
    return fs.readdirSync(stateDir)
        .filter((f) => /^\.[^.].*\.json$/.test(f) && !/_session\.json$/.test(f))
        .map((file) => {
            try { return { file, s: JSON.parse(fs.readFileSync(path.join(stateDir, file), 'utf8')) }; }
            catch (e) { problem(`${file}: state file unreadable (${e.message})`); return null; }
        })
        .filter((x) => x && x.s && x.s.legs);
}

(async () => {
    const states = loadStates();
    const legs = [];
    for (const { file, s } of states) {
        for (const [name, l] of Object.entries(s.legs)) {
            const held = Number(l.filledQty || 0) - Number(l.soldQty || 0);
            const open = !DONE.has(l.status);
            legs.push({ file, name, l, open, held, day: s.day });
        }
    }
    const openLegs = legs.filter((x) => x.open);
    const orderIds = [...new Set(openLegs.map((x) => x.l.orderId).filter(Boolean))];

    let client;
    try {
        client = await MongoClient.connect(process.env.MONGO_URL || 'mongodb://localhost:27017', { useUnifiedTopology: true });
    } catch (e) {
        out(`ERROR could not connect to Mongo (${e.message})`);
        process.exit(2);
    }
    try {
        const db = client.db('stocks');
        const trades = orderIds.length
            ? await db.collection('Trade').find({ brokerOrderId: { $in: orderIds }, status: 'COMPLETE' }).toArray()
            : [];
        const pending = [];
        for (const c of PENDING) pending.push(...(await db.collection(c).find({}).toArray()).map((d) => ({ col: c, ...d })));
        const latches = await db.collection('strategyLatches').find({ day: today }).toArray();

        out(`RESTART CHECK ${today} (state files: ${stateDir})`);
        if (!states.length) out('NOTE no strategy state files found');

        for (const x of openLegs) {
            const { file, name, l, held } = x;
            const label = `${file} [${name}] ${l.broker} ${l.tsym}`;
            out(`OPEN ${label} status ${l.status} qty ${l.qty} filled ${l.filledQty ?? '-'} sold ${l.soldQty ?? 0} held ${held}${x.day !== today ? ` (state day ${x.day}: carried)` : ''}`);

            // 1. Buy fills in state vs Mongo (matched by broker order id and broker).
            if (l.orderId && l.filledQty != null) {
                const bought = trades.filter((t) => t.action === 'Buy' && t.brokerOrderId === l.orderId && t.broker === l.broker)
                    .reduce((n, t) => n + Number(t.quantity || 0), 0);
                if (bought !== Number(l.filledQty)) problem(`${label}: state filledQty ${l.filledQty} vs Mongo buy fills ${bought} (order ${l.orderId})`);
            }

            // 2. State consistency: exitQty is the quantity the exit COVERS (a GTT / resting sell), so it may exceed soldQty but never filledQty; a fully sold leg must not stay open.
            if (Number(l.exitQty || 0) > Number(l.filledQty || l.qty || 0)) problem(`${label}: exitQty ${l.exitQty} above filledQty ${l.filledQty ?? l.qty ?? 0}`);
            if (l.filledQty && held <= 0) problem(`${label}: fully sold (held ${held}) but status ${l.status}`);

            // 3. Protection for held quantity: a resting Sell of the same contract and quantity.
            if (held > 0) {
                const sell = pending.find((d) => (d.tradingSymbol ?? d.tsym) === l.tsym
                    && /sell/i.test(String(d.action ?? d.transactionType ?? ''))
                    && (d.broker == null || d.broker === l.broker)
                    && Number(d.quantity ?? d.qty) === held);
                if (!sell) {
                    if (l.exit === 'gtt' || l.gtt || l.gttId) out(`NOTE ${label}: held ${held}, protected by GTT - verify at the broker (not in Mongo)`);
                    else out(`NOTE ${label}: held ${held}, no resting sell in Mongo - tick-watched exit or unprotected; trader decides`);
                }
            }
        }

        for (const d of latches) {
            out(`LATCH ${d.ownerType} ${d.scope} ${d.userId} locked ${d.locked} tripped ${d.tripped} cap ${d.cap} pnl ${d.pnl}`);
        }
        if (!latches.length) out('LATCH none recorded for today');
    } finally {
        await client.close();
    }

    if (problems.length) {
        out(`${problems.length} problem(s) - fix before restarting`);
        process.exit(1);
    }
    out('RESTART CHECK OK');
})().catch((e) => { out(`ERROR ${e.message}`); process.exit(2); });
