#!/usr/bin/env python3
"""Writes docs/reports/backtest-by-section.md from ~/.cache/icici-sections/results.jsonl and section-market.py."""
import collections, json, os, subprocess

repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
runs = {}
for line in open(os.path.expanduser('~/.cache/icici-sections/results.jsonl')):
    r = json.loads(line)
    runs[(r['tool'], r['section'], r['day'])] = r  # a re-run replaces the earlier record
HOURS = {'S1': 1.75, 'S2': 2.5, 'S3': 2.0, 'FULL': 6.25}
days = sorted({k[2] for k in runs}, key=lambda d: (d.startswith('Dec'), d))
tools = sorted({k[0] for k in runs})

def cells(tool, section):
    return [runs.get((tool, section, d)) for d in days]

def rs(x):
    return f'{x:,.0f}'

out = ['# Backtest by market section', '',
       f'Days: {", ".join(days)}. Sections: S1 09:15-11:00, S2 11:00-13:30, S3 13:30-15:30. Each section run starts flat and is marked out at its end.', '',
       '**Read with care:** four days is far too few to pick a live schedule. P&L is gross: no brokerage, slippage or rejections. Strategies use very different capital, so rupee figures are not directly comparable.', '',
       '## NIFTY by section', '', '```', subprocess.run(['python3', os.path.join(repo, 'scripts/claude/section-market.py')], capture_output=True, text=True, check=True).stdout.rstrip(), '```', '',
       '## Net P&L by strategy and section (sum over days, rupees)', '',
       'In brackets: days with a profit / days that traded.', '',
       '| Strategy | S1 | S2 | S3 | Full day | Best section |', '|---|---|---|---|---|---|']
for t in tools:
    row, nets = [], {}
    for s in ('S1', 'S2', 'S3', 'FULL'):
        c = cells(t, s)
        ok = [r for r in c if r and 'error' not in r]
        if len(ok) != len(days):
            row.append(f'incomplete ({len(ok)}/{len(days)} ran)')
            continue
        traded = [r for r in ok if r['trades']]
        net = sum(r['net'] for r in ok)
        if s != 'FULL' and traded:
            nets[s] = net
        row.append(f"{rs(net)} ({sum(r['net'] > 0 for r in traded)}/{len(traded)})" if traded else 'no trades')
    best = max(nets, key=nets.get) if nets else None
    row.append(f'{best}' if best and nets[best] > 0 else 'none')
    out.append(f'| {t} | ' + ' | '.join(row) + ' |')
out += ['', '## Per hour, trades and risk', '', '| Strategy | Section | Net per hour per day | Trades | Worst day | Net without best day | Peak capital |', '|---|---|---|---|---|---|---|']
for t in tools:
    for s in ('S1', 'S2', 'S3'):
        ok = [r for r in cells(t, s) if r and 'error' not in r]
        if len(ok) != len(days) or not any(r['trades'] for r in ok):
            continue
        nets = [r['net'] for r in ok]
        cap = max((r.get('capital') or 0) for r in ok)
        out.append(f"| {t} | {s} | {rs(sum(nets) / len(nets) / HOURS[s])} | {sum(r['trades'] for r in ok)} | {rs(min(nets))} | {rs(sum(nets) - max(nets))} | {rs(cap) if cap else '-'} |")
out += ['', '## Every day', '', '| Strategy | Section | ' + ' | '.join(days) + ' |', '|---|---|' + '---|' * len(days)]
for t in tools:
    for s in ('S1', 'S2', 'S3', 'FULL'):
        out.append(f'| {t} | {s} | ' + ' | '.join('-' if not r else 'failed' if 'error' in r else f"{rs(r['net'])} ({r['trades']})" for r in cells(t, s)) + ' |')
out += ['', '## Caveats', '',
        '- Data gaps: Nov-20 starts 09:20; Dec-03 ends 15:15; Nov-25 index ticks end 15:15.',
        '- RuleBased enters only 10:00-15:00 in its engine, so its S1 is 10:00-11:00. Strategies with a live 10:00 gate can enter earlier here than live.',
        '- Cold start: candle and slot strategies have no history at a section start, so S2 and S3 lose their first signals.',
        '- DoubledOnceSimpleContinuous: the replay does not apply the 10:00 root-entry gate (mock mode skips it), so its S1 and full-day figures include entries live would not take.',
        '- HighLow: `HighLowBacktest` lacks `getOrderPrice` in its mock; the runner patches its private copy (buy limit = last traded price). The tool in `src/tools` still has the gap.',
        '- BulkPcrAutoStart has its last slot at 13:35, so S3 is only the first slots of the afternoon.',
        '- Continuous forces CALL, stubs PCR and uses wall-clock cooldowns, so it is not a faithful replay.',
        '- Trade counts are not like for like: closed plus open legs, buys, or sells, depending on the tool.',
        '- Parameters are the current `config.yml` values (ScaledHedged and ExperimentalScaled: maxInvestment 200000 set by their tools). Nothing was tuned.',
        '', 'Reproduce: see "Backtest harness" in `docs/architecture/Architecture.md`.', '']
open(os.path.join(repo, 'docs/reports/backtest-by-section.md'), 'w').write('\n'.join(out))
print('written', len(runs), 'runs')

# The same report as a standalone HTML page (handles only the markdown used above).
import html, re

def inline(t):
    t = re.sub(r'`([^`]+)`', r'<code>\1</code>', html.escape(t, quote=False))
    return re.sub(r'\*\*([^*]+)\*\*', r'<b>\1</b>', t)

def cell(tag, t):
    cls = 'neg' if re.match(r'-\d', t) else 'pos' if re.match(r'[1-9]', t) and '(' in t else ''
    return f'<{tag}' + (f' class="{cls}"' if cls else '') + f'>{inline(t)}</{tag}>'

body, lines, i = [], '\n'.join(out).split('\n'), 0
while i < len(lines):
    l = lines[i]
    if l.startswith('```'):
        j = lines.index('```', i + 1)
        body.append('<div class="scroll"><pre>' + html.escape('\n'.join(lines[i + 1:j])) + '</pre></div>')
        i = j
    elif l.startswith('|'):
        rows = []
        while i < len(lines) and lines[i].startswith('|'):
            rows.append([c.strip() for c in lines[i].strip('|').split('|')])
            i += 1
        i -= 1
        body.append('<div class="scroll"><table><tr>' + ''.join(cell('th', c) for c in rows[0]) + '</tr>'
                    + ''.join('<tr>' + ''.join(cell('td', c) for c in r) + '</tr>' for r in rows[2:]) + '</table></div>')
    elif l.startswith('#'):
        n = len(l) - len(l.lstrip('#'))
        body.append(f'<h{n}>{inline(l[n:].strip())}</h{n}>')
    elif l.startswith('- '):
        items = []
        while i < len(lines) and lines[i].startswith('- '):
            items.append(f'<li>{inline(lines[i][2:])}</li>')
            i += 1
        i -= 1
        body.append('<ul>' + ''.join(items) + '</ul>')
    elif l:
        body.append(f'<p>{inline(l)}</p>')
    i += 1

STYLE = '''body{font:14px/1.5 system-ui,sans-serif;margin:16px auto;max-width:1000px;padding:0 12px;color:#1b1f24;background:#fff}
h1{font-size:22px}h2{font-size:17px;margin-top:28px}.scroll{overflow-x:auto}table{border-collapse:collapse;margin:8px 0}
th,td{border:1px solid #d0d7de;padding:4px 10px;text-align:left;white-space:nowrap;font-variant-numeric:tabular-nums}th{background:#f6f8fa}
.pos{color:#1a7f37}.neg{color:#cf222e}
@media(prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}th{background:#161b22}th,td{border-color:#30363d}.pos{color:#3fb950}.neg{color:#f85149}}'''
page = ('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<title>Backtest by market section</title><style>{STYLE}</style></head><body>' + '\n'.join(body) + '</body></html>')
open(os.path.join(repo, 'docs/reports/backtest-by-section.html'), 'w').write(page)
