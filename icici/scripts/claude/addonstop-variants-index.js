// index.html of scripts/claude/addonstop-variants.sh: one comparison row per variant that has been run.
//   node scripts/claude/addonstop-variants-index.js <scratch ws> <out dir> <day> <variant ...>
const fs = require('fs');
const path = require('path');
const [ws, out, day, ...names] = process.argv.slice(2);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const money = (x) => `<td class="n ${x > 0 ? 'pos' : x < 0 ? 'neg' : ''}">${x.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>`;
let body = '';
const base = {};
for (const name of names) {
    const sum = path.join(ws, `${name}.summary.json`);
    if (!fs.existsSync(sum) || !fs.existsSync(path.join(out, `${name}.html`))) continue;
    const r = JSON.parse(fs.readFileSync(sum, 'utf8').trim().split('\n')[0]);
    const trades = JSON.parse(fs.readFileSync(path.join(ws, `${name}.trades.json`), 'utf8'))[0].rows;
    const stops = trades.filter((t) => t.sellReason.includes('STOP LOSS')).length;
    const net = r.realized + r.unrealized;
    if (name === 'baseline' || name === 'baseline-nolatch') base[name] = net;
    const ref = base[name.endsWith('-nolatch') ? 'baseline-nolatch' : 'baseline'];
    const keys = fs.readFileSync(path.join(ws, `${name}.keys`), 'utf8').trim();
    body += `<tr><td><a href="${name}.html">${name}</a></td><td>${esc(keys || 'none')}</td><td class="n">${r.bought}</td><td class="n">${r.closed}</td><td class="n">${r.wins}/${r.losses}</td><td class="n">${stops}</td>`
        + money(r.realized) + money(r.unrealized) + money(net) + (ref === undefined ? '<td></td>' : money(net - ref))
        + `<td class="n">${r.maxInvested.toLocaleString('en-IN')}</td><td>${r.tripped ? 'yes' : 'no'}</td><td class="n">${r.errors}</td></tr>`;
    console.log(`${name.padEnd(22)} bought=${r.bought} W/L=${r.wins}/${r.losses} stops=${stops} realized=${r.realized} unreal=${r.unrealized} net=${net.toFixed(2)} maxInv=${r.maxInvested} trip=${r.tripped} err=${r.errors}`);
}
fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>AddOnStop variants ${day}</title><style>
:root{--bg:#fff;--fg:#1c2330;--line:#d9dee7;--head:#eef1f6;--pos:#0a7d3c;--neg:#c0262d}
@media (prefers-color-scheme:dark){:root{--bg:#12161d;--fg:#e4e8ef;--line:#2c3441;--head:#1b212b;--pos:#4cc47f;--neg:#ff6b72}}
body{margin:0;padding:24px 16px;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
div{overflow-x:auto}table{border-collapse:collapse}td,th{border:1px solid var(--line);padding:4px 8px;text-align:left}th{background:var(--head)}
.n{text-align:right;font-variant-numeric:tabular-nums}.pos{color:var(--pos)}.neg{color:var(--neg)}a{color:inherit}</style></head><body>
<h1>AddOnStop variants, ${day}</h1>
<p>Baseline: target 10, stop 10, completeStop 50, 65 qty, maxInvestment 100000, maxProfit 5000, onePositionPerSide, grid off. Each variant changes only the keys shown.</p>
<div><table><tr><th>Variant</th><th>Keys</th><th>Buys</th><th>Closed</th><th>W/L</th><th>Stop-outs</th><th>Realized</th><th>Unrealized</th><th>Net</th><th>Net vs baseline</th><th>Max invested</th><th>Max profit tripped</th><th>Errors</th></tr>${body}</table></div>
<h2>Read these results with care</h2><ul>
<li>One day only: it cannot pick settings on its own.</li>
<li>No slippage or charges. This flatters the trailing exit (market sells) most.</li>
<li>Every run starts flat; the live platform carried open legs into this day.</li>
<li>A max profit trip ends that variant's day early. Rows named -nolatch run with the profit latch off (maxProfit 1000000000) and are compared with baseline-nolatch.</li></ul></body></html>`);
