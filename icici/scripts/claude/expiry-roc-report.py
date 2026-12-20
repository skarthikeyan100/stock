#!/usr/bin/env python3
"""Writes an HTML report of the ExpiryRocStrategy sweep (sweep JSONL) plus the trades of chosen combos (ExpiryRocBacktest --trades JSON files).
Usage: python3 scripts/claude/expiry-roc-report.py <sweep.jsonl> <out.html> <trades.json>..."""
import json, re, sys, html
sweep, out, trade_files = sys.argv[1], sys.argv[2], sys.argv[3:]
e = html.escape
fm = lambda x: f'{x:,.2f}'
cl = lambda x: 'pos' if x > 0 else 'neg' if x < 0 else ''
runs = []
for l in open(sweep):
    r = json.loads(l); m = re.search(r'_d(\d+)_t(\d+)_tp(\d+)_sl(\d+)', r['name'])
    runs.append((r['net'], *map(int, m.groups())))
runs.sort(key=lambda x: -(x[0] if x[0] is not None else -1e18))
p = ['<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ExpiryRoc expiry backtest</title><style>',
     'body{font:14px system-ui,sans-serif;margin:16px;color:#1b1f24;background:#fff}h1{font-size:20px}h2{font-size:16px;margin-top:28px}.scroll{overflow-x:auto}',
     'table{border-collapse:collapse;margin:8px 0}th,td{border:1px solid #d0d7de;padding:4px 8px;text-align:left;white-space:nowrap}td.w{white-space:normal;min-width:260px}th{background:#f6f8fa}',
     '.n{text-align:right;font-variant-numeric:tabular-nums}.pos{color:#1a7f37}.neg{color:#cf222e}',
     '@media(prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}th{background:#161b22}th,td{border-color:#30363d}.pos{color:#3fb950}.neg{color:#f85149}}</style></head><body>']
t0 = json.load(open(trade_files[0])) if trade_files else {'cfg': {'index': 'SENSEX'}, 'day': ''}
IDX, DAY = t0['cfg'].get('index', 'SENSEX'), t0['day']
p.append(f'<h1>ExpiryRoc (rate-of-change entry) on {IDX} expiry day {DAY}</h1>')
p.append('<p>Clone of ExpiryStrategy for backtest only. Entry: when the index moves by more than <i>threshold</i> points over the last <i>window</i> seconds, buy the ATM option in the direction of the move (up CE, down PE). Exit: target or stop in option points; after an exit the next entry needs a fresh trigger. Investment 200,000; no profit or loss latch; no slippage or spread. <b>One expiry day only: every figure is in-sample.</b></p>')
p.append(f'<h2>All {len(runs)} combinations (best first), {sum(1 for x in runs if x[0] and x[0] > 0)} profitable</h2><div class="scroll"><table><thead><tr><th>#</th><th class="n">Window (s)</th><th class="n">Threshold (index pts)</th><th class="n">Target (option pts)</th><th class="n">Stop (option pts)</th><th class="n">Net &#8377;</th></tr></thead><tbody>')
for i, (net, d, t, tp, sl) in enumerate(runs, 1):
    p.append(f'<tr><td>{i}</td><td class="n">{d}</td><td class="n">{t}</td><td class="n">{tp}</td><td class="n">{sl}</td><td class="n {cl(net or 0)}">{fm(net) if net is not None else "n/a"}</td></tr>')
p.append('</tbody></table></div>')
for f in trade_files:
    t = json.load(open(f)); c = t['cfg']
    p.append(f'<h2>Trades: window {c["rocSeconds"]} s, threshold {c["rocThreshold"]} pts, target {c["target"]}, stop {c["completeStop"]} &mdash; realized {fm(t["realized"])}, open {fm(t["unrealized"])}</h2>')
    p.append('<div class="scroll"><table><thead><tr><th>#</th><th>Contract</th><th class="n">Qty</th><th>Buy time</th><th class="n">Buy</th><th>Reason for the trade (entry)</th><th>Sell time</th><th class="n">Sell</th><th>Reason for the exit</th><th class="n">P&amp;L</th><th class="n">Cumulative</th></tr></thead><tbody>')
    for i, r in enumerate(t['rows'], 1):
        p.append(f'<tr><td>{i}</td><td>{e(r["tsym"])}</td><td class="n">{r["qty"]}</td><td>{r["buyAtText"]}</td><td class="n">{r["buyPx"]:.2f}</td><td class="w">{e(r["entry"])}</td><td>{r["sellAtText"] or "open"}</td><td class="n">{r["sellPx"]:.2f}</td><td class="w">{e(r["exit"])}</td><td class="n {cl(r["pnl"])}">{fm(r["pnl"])}</td><td class="n {cl(r["total"])}">{fm(r["total"])}</td></tr>')
    p.append('</tbody></table></div>')
p.append('</body></html>')
open(out, 'w').write('\n'.join(p))
print(out)
