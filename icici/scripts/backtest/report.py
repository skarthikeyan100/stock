#!/usr/bin/env python3
"""Backtest trades report (HTML), in the style of trades-summary.py: one row per trade (a buy fill with its sell), reasons, P&L,
cumulative realized and the unrealized P&L of the strategy's other open legs at each exit. Variants are ranked by number of profitable days;
P&L is shown day by day and never added up across days.
Input: the --trades JSON of src/tools/backtest/run.ts.   Usage: python3 scripts/backtest/report.py <trades.json> <out.html>"""
import html, json, sys, datetime as dt

src, out = sys.argv[1], sys.argv[2]
data = json.load(open(src))
days = list(dict.fromkeys(d['day'] for d in data))  # the runner's order: by date
title = f"Backtest, {days[0]} to {days[-1]}: {', '.join(sorted({d['userId'] for d in data}))}"

def hms(ms): return (dt.datetime.utcfromtimestamp(ms / 1000) + dt.timedelta(hours=5, minutes=30)).strftime('%H:%M:%S')
def fmt(x): return f'{x:,.2f}'
def cls(x): return 'pos' if x > 0 else ('neg' if x < 0 else '')
def num(x): return f"<td class='n {cls(x)}'>{fmt(x)}</td>"
e = html.escape

sections, result, ntrades = [], {}, 0
for d in data:
    rows = sorted(d['rows'], key=lambda r: (r['buyAt'], r['sellAt']))
    cum, realized_at = 0.0, {}
    for r in sorted(d['rows'], key=lambda r: (r['sellAt'], r['buyAt'])):
        cum += r['pnl']; realized_at[id(r)] = cum
    body = ''
    for i, r in enumerate(rows, 1):
        body += (f"<tr><td class='n'>{i}</td><td>{e(r['tsym'])}</td><td class='n'>{r['qty']}</td>"
                 f"<td>{hms(r['buyAt'])}</td><td class='n'>{fmt(r['buyPx'])}</td><td>{e(r['buyReason'])}</td>"
                 f"<td>{hms(r['sellAt'])}</td><td class='n'>{fmt(r['sellPx'])}</td><td>{e(r['sellReason'])}</td>"
                 f"{num(r['pnl'])}{num(realized_at[id(r)])}{num(r['unrealAtExit'])}</tr>")
    closed = sum(r['pnl'] for r in d['rows'])
    opens = ''.join(f"<tr class='sub'><td colspan='3'>Open at end of day</td><td></td><td class='n'>{fmt(o['entry'])}</td><td>{e(o['tsym'])} qty {o['qty']}</td>"
                    f"<td></td><td class='n'>{fmt(o['mark']) if o['mark'] is not None else 'n/a'}</td><td>last tick price</td>"
                    f"{num(((o['mark'] or o['entry']) - o['entry']) * o['qty'])}<td></td><td></td></tr>" for o in d['open'])
    cfg = d.get('config') or {}
    keys = ['initialQuantity', 'maxInvestment', 'target', 'stop', 'completeStop', 'maxProfit', 'maxLoss', 'stepDistances', 'addQuantityMode']
    cfgtxt = ', '.join(f'{k}={json.dumps(cfg[k])}' for k in keys if k in cfg)
    sections.append(
        f"<h2>{e(d['userId'])} · {e(d['day'])}</h2><p class='meta'>{e(cfgtxt)}. Max invested {d['maxInvested']:,}. "
        f"Realized {fmt(closed)}, unrealized at end {fmt(d['unrealized'])}.</p>"
        "<div class='scroll'><table><thead><tr><th class='n'>#</th><th>Contract</th><th class='n'>Qty</th><th>Buy time</th><th class='n'>Buy price</th><th>Buy reason</th>"
        "<th>Sell time</th><th class='n'>Sell price</th><th>Sell reason</th><th class='n'>P&amp;L</th><th class='n'>Realized</th><th class='n'>Unrealized</th></tr></thead>"
        f"<tbody>{body}{opens}<tr class='sub'><td colspan='9'>Closed trades: {len(rows)}</td>{num(closed)}<td></td><td></td></tr></tbody></table></div>")
    ntrades += len(rows)
    result.setdefault(d['userId'], {})[d['day']] = (round(closed + d['unrealized'], 2), len(rows) + len(d['open']))

# Day-wise only: variants ranked by profitable days, then fewest losing days.
def counts(u):
    r = result[u].values()
    return sum(n > 0 for n, _ in r), sum(n < 0 for n, _ in r), sum(t == 0 for _, t in r)
ranked = sorted(result, key=lambda u: (-counts(u)[0], counts(u)[1]))
ranking = ''.join(f"<tr><td>{e(u)}</td>" + ''.join(f"<td class='n'>{c}</td>" for c in counts(u)) + "</tr>" for u in ranked)
byday = ''.join(f"<tr><td>{e(day)}</td>" + ''.join(num(result[u][day][0]) if result[u].get(day, (0, 0))[1] else "<td class='n'>-</td>" for u in ranked) + "</tr>" for day in days)
byhead = ''.join(f"<th class='n'>{e(u)}</th>" for u in ranked)

page = f"""<!doctype html><html><head><meta charset="utf-8"><title>{e(title)}</title>
<style>
:root{{--bg:#ffffff;--fg:#1c2330;--muted:#5d6878;--line:#d9dee7;--head:#eef1f6;--pos:#0a7d3c;--neg:#c0262d;--sub:#f6f8fb}}
@media (prefers-color-scheme: dark){{:root{{--bg:#12161d;--fg:#e4e8ef;--muted:#9aa5b5;--line:#2c3441;--head:#1b212b;--pos:#4cc47f;--neg:#ff6b72;--sub:#171c25}}}}
body{{margin:0;padding:24px 16px;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}}
h1{{margin:0 0 4px;font-size:22px}} h2{{margin:32px 0 4px;font-size:18px}}
p.meta{{margin:0 0 8px;color:var(--muted)}}
.scroll{{overflow-x:auto;border:1px solid var(--line);border-radius:8px}}
table{{border-collapse:collapse;width:100%;min-width:1500px}}
th,td{{padding:6px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}}
th{{background:var(--head);position:sticky;top:0;font-weight:600;white-space:nowrap}}
td.n,th.n{{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}}
.pos{{color:var(--pos)}} .neg{{color:var(--neg)}}
tr.sub td{{background:var(--sub);font-weight:600}}
table.sum{{min-width:0}}
ul.notes{{color:var(--muted);max-width:900px}}
</style></head><body>
<h1>{e(title)}</h1>
<p class="meta">Replay of recorded ticks through the live strategy code against a mock broker, trading-time limits on: buys fill at the last tick price, a resting sell fills at its limit on the first tick at or above it, no slippage, no fees. One row per buy fill with its sell. Rows are in buy-time order; Realized is the cumulative realized P&amp;L after that exit (exit-time order); Unrealized is the strategy's other open legs marked at their last tick at that exit. Buy and market-exit reasons are the strategy's own latest log line at that moment.</p>
<h2>Ranking by profitable days</h2>
<div class="scroll"><table class="sum"><thead><tr><th>Variant</th><th class="n">Profitable days</th><th class="n">Losing days</th><th class="n">No-trade days</th></tr></thead><tbody>{ranking}</tbody></table></div>
<h2>P&amp;L by day (realized + unrealized at the end; - = no trade)</h2>
<div class="scroll"><table class="sum"><thead><tr><th>Day</th>{byhead}</tr></thead><tbody>{byday}</tbody></table></div>
{''.join(sections)}
<h3 style="color:var(--muted)">Notes</h3>
<ul class="notes"><li>Nothing is closed when the recorded ticks end: open legs are marked at their last tick, and an expired contract shows near zero.</li><li>The order process's own gates (user limits, settings.maxProfit and combined latches) are not modelled.</li><li>An add that the investment cap cuts is bought for the smaller quantity (the buy rows show the filled quantity).</li></ul>
</body></html>"""
open(out, 'w').write(page)
print(out, ntrades, 'trades')
