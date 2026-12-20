#!/usr/bin/env node
// Read-only: mark one contract (entry, qty) at given IST times from Mongo tickHistory (last tick at or before the time).
//   node scripts/claude/pe-mark-at-times.js NIFTY26D1525900PE 2026-12-15 53.6 520 12:17:59 12:26:52 ...
require('dotenv').config();
const Mongo = require('../../dist/tools/mongo').default;
const { markAt } = require('../ticks-query');
(async () => {
    const [sym, day, entry, qty, ...times] = process.argv.slice(2);
    await Mongo.init();
    const db = Mongo.getInstance().db;
    for (const t of times) {
        const ms = Date.parse(`${day}T${t}+05:30`);
        const m = await markAt(db, sym, ms);
        const ltp = m && m.ltp;
        console.log(t, ltp, m ? new Date(m.t).toISOString() : 'no tick', ltp != null ? Math.round((ltp - entry) * qty) : '');
    }
    process.exit(0);
})();
