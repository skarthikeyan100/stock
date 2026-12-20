#!/usr/bin/env node
// Maximum investment that one IST trading day needed: the most buy premium (quantity x buy price) held in open positions at any one
// moment, per strategy and broker, per broker (all owners together) and in total. A broker or total figure is the peak of what was held at
// the same time, so it is at most the sum of the rows above it.
//
// Usage: node scripts/max-investment.js [YYYY-MM-DD]      (default: today, IST). Run `npm run sync` first so Mongo has every fill.
// Reads Mongo `Trade` through the compiled output (dist/), places nothing and writes nothing.
//
// The fills of earlier days are replayed too, so a position carried into the day counts from its start. A sell frees the oldest open lot of
// the same owner, broker and contract first. Fill times are the platform's booking times. Not included: orders still resting, brokerage and
// taxes, realized losses, paper trades and trades the platform did not place (none of them is a `Trade` fill).
'use strict';

const path = require('path');

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const round = (n) => Math.round(n * 100) / 100;
const istDay = (d) => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const istTime = (d) => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(11, 19);

function computeInvestment(fills, date) {
    const from = new Date(`${date}T00:00:00+05:30`);
    const to = new Date(from.getTime() + 24 * 3600 * 1000);
    // Buys before sells at the same instant, so a leg booked in one go is never read as a sell without a buy.
    const ordered = fills.map((f) => ({ ...f, t: new Date(f.entryTime) })).filter((f) => f.t < to)
        .sort((a, b) => a.t - b.t || (a.action === 'Buy' ? 0 : 1) - (b.action === 'Buy' ? 0 : 1));

    const lots = new Map();     // owner|broker|contract -> open lots, oldest first
    const owners = new Map();   // owner|broker -> { user, broker, held, peak, at }
    const brokers = new Map();  // broker -> { broker, held, peak, at }
    const total = { held: 0, peak: 0, at: null };
    const unmatched = [];
    const excluded = [];

    const bucket = (map, key, init) => { if (!map.has(key)) map.set(key, { ...init, held: 0, peak: 0, at: null }); return map.get(key); };
    const bucketsOf = (f) => [bucket(owners, `${f.user}|${f.broker}`, { user: f.user, broker: f.broker }), bucket(brokers, f.broker, { broker: f.broker }), total];
    const mark = (b, at) => { if (round(b.held) > b.peak) { b.peak = round(b.held); b.at = at; } };

    let carried;
    const openDay = () => {
        carried = [...lots.values()].filter((l) => l.length).map((l) => ({
            user: l[0].user, broker: l[0].broker, tsym: l[0].tsym,
            quantity: l.reduce((s, x) => s + x.quantity, 0), cost: round(l.reduce((s, x) => s + x.quantity * x.price, 0)),
        }));
        for (const b of [...owners.values(), ...brokers.values(), total]) mark(b, from);
    };

    for (const f of ordered) {
        const today = f.t >= from;
        if (today && !carried) openDay();
        const quantity = Number(f.quantity) || 0;
        const price = Number(f.price) || 0;
        if (f.action !== 'Buy' && f.action !== 'Sell') {
            if (today) excluded.push({ user: f.user, broker: f.broker, tsym: f.tsym, action: f.action, quantity });
            continue;
        }
        const key = `${f.user}|${f.broker}|${f.tsym}`;
        if (!lots.has(key)) lots.set(key, []);
        const open = lots.get(key);
        const buckets = bucketsOf(f);
        if (f.action === 'Buy') {
            open.push({ user: f.user, broker: f.broker, tsym: f.tsym, quantity, price });
            for (const b of buckets) { b.held += quantity * price; if (today) mark(b, f.t); }
            continue;
        }
        let left = quantity;
        while (left > 0 && open.length) {
            const take = Math.min(left, open[0].quantity);
            for (const b of buckets) b.held -= take * open[0].price;
            open[0].quantity -= take;
            left -= take;
            if (!open[0].quantity) open.shift();
        }
        if (left > 0 && today) unmatched.push({ user: f.user, broker: f.broker, tsym: f.tsym, quantity: left, at: f.t });
    }
    if (!carried) openDay();

    const peaks = (map) => [...map.values()].filter((b) => b.peak > 0).map(({ held, ...b }) => b);
    return {
        byStrategyBroker: peaks(owners).sort((a, b) => a.user.localeCompare(b.user) || a.broker.localeCompare(b.broker)),
        byBroker: peaks(brokers).sort((a, b) => a.broker.localeCompare(b.broker)),
        total: { peak: total.peak, at: total.at },
        carried, unmatched, excluded,
    };
}

function formatReport(date, r) {
    const out = [`MAXIMUM INVESTMENT NEEDED ${date} (most buy premium held open at one moment; platform fills only)`];
    if (!r.total.peak) out.push('  No investment: no position was held or bought.');
    else {
        const money = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const width = Math.max(32, ...r.byStrategyBroker.map((b) => b.user.length));
        const line = (name, broker, b) => `  ${name.padEnd(width)}  ${broker.padEnd(8)} ${money(b.peak).padStart(14)}  ${istTime(b.at)}`;
        out.push('BY STRATEGY AND BROKER', ...r.byStrategyBroker.map((b) => line(b.user, b.broker, b)));
        out.push('BY BROKER (all owners held at the same time)', ...r.byBroker.map((b) => line(b.broker, '', b)));
        out.push(line('TOTAL (held at the same time)', '', r.total));
    }
    for (const c of r.carried) out.push(`CARRIED IN (counted): ${c.user} ${c.broker} ${c.tsym} qty ${c.quantity} cost ${c.cost.toFixed(2)}`);
    for (const u of r.unmatched) out.push(`WARNING: sell without a buy, figures may be too low: ${u.user} ${u.broker} ${u.tsym} qty ${u.quantity} at ${istTime(u.at)}`);
    for (const x of r.excluded) out.push(`WARNING: ${x.action} fill not included (short position, needs margin): ${x.user} ${x.broker} ${x.tsym} qty ${x.quantity}`);
    return out.join('\n');
}

async function main() {
    const date = process.argv[2] || istDay(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) {
        console.error('usage: node scripts/max-investment.js [YYYY-MM-DD]');
        process.exit(2);
    }
    process.chdir(path.join(__dirname, '..'));
    require('dotenv/config');
    const Mongo = require('../dist/tools/mongo').default;
    await Mongo.init();
    const to = new Date(new Date(`${date}T00:00:00+05:30`).getTime() + 24 * 3600 * 1000);
    const fills = await Mongo.getInstance().db.collection('Trade')
        .find({ entryTime: { $lt: to } }, { projection: { user: 1, broker: 1, tsym: 1, action: 1, quantity: 1, price: 1, entryTime: 1 } }).toArray();
    console.log(formatReport(date, computeInvestment(fills, date)));
    process.exit(0);
}

module.exports = { computeInvestment, formatReport };

if (require.main === module) main().catch((e) => { console.error('ERR', e.message); process.exit(1); });
