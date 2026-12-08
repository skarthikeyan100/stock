// What-if entry filter for the HighLow replay (not live behaviour): a signal buys only when PCR (> 1 = PE, else CE) and the larger
// positive order-book surplus (tbq - tsq on the CE at ceil(spot/50), PE at floor) both give the signal's side.
// section-backtest.js wires it into its private copy of HighLowBacktest.js.
const fs = require('fs'), path = require('path');
const { parse } = require('csv-parse/sync');

module.exports = (csv) => {
    const read = (f) => parse(fs.readFileSync(path.join(csv, f), 'utf8'), { columns: true, skip_empty_lines: true });
    const nifty = read('Quote.csv').filter((r) => r.index === 'NIFTY').map((r) => [Number(r.ltt) * 1000, Number(r.ltp)]).sort((a, b) => a[0] - b[0]);
    const pcr = read('Pcr.csv').filter((r) => r.index === 'NIFTY' && r.pcr !== '')
        .map((r) => [Date.parse(r.fetchedAt.replace(' ', 'T') + '+05:30'), Number(r.pcr)]).sort((a, b) => a[0] - b[0]);
    const depth = new Map();
    for (const r of read('OptionQuote.csv')) {
        if (r.index !== 'NIFTY' || !r.tbq || !r.tsq) continue;
        const key = `${r.strike}_${r.optionType}`;
        if (!depth.has(key)) depth.set(key, []);
        depth.get(key).push([Number(r.ltt) * 1000, r.tbq - r.tsq]);
    }
    for (const rows of depth.values()) rows.sort((a, b) => a[0] - b[0]);
    const at = (rows, now) => { let v = null; for (const [t, x] of rows || []) { if (t > now) break; v = x; } return v; };

    return (side, now) => {
        const spot = at(nifty, now), p = at(pcr, now);
        const ce = at(depth.get(`${Math.ceil(spot / 50) * 50}_CE`), now), pe = at(depth.get(`${Math.floor(spot / 50) * 50}_PE`), now);
        const book = ce === null || pe === null ? null : ce > pe && ce > 0 ? 'CE' : pe > ce && pe > 0 ? 'PE' : null;
        const ok = p !== null && book === side && (p > 1 ? 'PE' : 'CE') === side;
        process.stderr.write(`FILTER ${ok ? 'passed' : 'refused'} ${side}: PCR ${p}, surplus CE ${ce} PE ${pe}\n`);
        return ok;
    };
};
