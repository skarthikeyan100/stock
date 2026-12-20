#!/usr/bin/env python3
"""Gaps in one day's ticks: Prism backup CSVs vs the ANT ticks in Mongo (niftyTicks, tickHistory). Read-only.
Usage: python3 -I scripts/claude/feed-gaps.py YYYY-MM-DD ~/later/data/backups/<Mon-DD>/csv [min gap seconds, default 5]
ANT data in Mongo is short-lived (tickHistory 36 h TTL), so run on the day or the next morning."""
import csv, json, re, subprocess, sys, collections, datetime as dt

day, base = sys.argv[1], sys.argv[2]
MIN = int(sys.argv[3]) if len(sys.argv) > 3 else 5
OPEN, CLOSE = 9*3600 + 15*60, 15*3600 + 30*60
IST = 19800
csv.field_size_limit(10**9)

def sec(s): return int(s[11:13])*3600 + int(s[14:16])*60 + int(s[17:19])
def hm(s): return '%02d:%02d:%02d' % (s//3600, s % 3600//60, s % 60)

def read(name, tcol, key):
    out = collections.defaultdict(set)
    with open(f'{base}/{name}.csv', newline='') as f:
        for r in csv.DictReader(f):
            if r[tcol].startswith(day): out[key(r)].add(sec(r[tcol]))
    return out

def gaps(secs, lo=OPEN, hi=CLOSE, mn=MIN):
    s = sorted(x for x in secs if lo <= x < hi)
    pts = [lo - 1] + s + [hi]
    return [(a + 1, b - 1, b - a - 1) for a, b in zip(pts, pts[1:]) if b - a - 1 >= mn]

def report(label, secs, lo=OPEN, hi=CLOSE, mn=MIN):
    s = [x for x in secs if lo <= x < hi]
    if not s: print(f'{label}: NO DATA'); return []
    g = gaps(secs, lo, hi, mn)
    print(f'{label}: seconds with data {len(s)}/{hi-lo}, first {hm(min(s))}, last {hm(max(s))}, gaps >= {mn}s: {len(g)}, missing in them {sum(x[2] for x in g)}s')
    for a, b, n in g[:60]: print(f'    {hm(a)} - {hm(b)}  {n}s')
    if len(g) > 60: print(f'    ... {len(g)-60} more')
    return g

MONTHS = ('JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC')

def contract(tsym):
    """(underlying, expiry, strike, CE|PE) of a Prism option name, or None. A monthly SENSEX name has no day: its expiry is 'YYYY-MM'."""
    m = re.fullmatch(r'NIFTY(\d\d)([A-Z]{3})(\d\d)([CP])(\d+)', tsym)  # NIFTY15DEC26P25850
    if m: return ('NIFTY', dt.date(2000 + int(m[3]), MONTHS.index(m[2]) + 1, int(m[1])).isoformat(), m[5], m[4] + 'E')
    m = re.fullmatch(r'SENSEX(\d\d)([1-9OND])(\d\d)(\d{5})(CE|PE)', tsym)  # SENSEX26D1784300PE (weekly)
    if m: return ('SENSEX', dt.date(2000 + int(m[1]), '123456789OND'.index(m[2]) + 1, int(m[3])).isoformat(), m[4], m[5])
    m = re.fullmatch(r'SENSEX(\d\d)([A-Z]{3})(\d{5})(CE|PE)', tsym)  # SENSEX26DEC84300PE (monthly)
    if m: return ('SENSEX', '20%s-%02d' % (m[1], MONTHS.index(m[2]) + 1), m[3], m[4])
    return None

def mongo(js):
    return json.loads(subprocess.check_output(['mongosh', '--quiet', 'stocks', '--eval', js]))

start = int(dt.datetime.fromisoformat(day + 'T00:00:00+05:30').timestamp()*1000)
def ist(ms): return (ms - start)//1000

print('=== Prism backup')
quote = read('Quote', 'time', lambda r: r['index'])
opt = read('OptionQuote', 'time', lambda r: r['index'])
for k, v in sorted(quote.items()): report(f'Prism index {k}', v)
for name in ('FutureQuote', 'VixQuote'):
    report(f'Prism {name}', read(name, 'time', lambda r: 1)[1])
for k, v in sorted(opt.items()): report(f'Prism options {k} (any contract)', v)
for name, col, step in (('Candle', 'time', 60), ('Pcr', 'fetchedAt', 60)):
    for k, v in sorted(read(name, col, lambda r: r['index']).items()):
        have = {x//60 for x in v}
        miss = [m for m in range(OPEN//60, CLOSE//60) if m not in have]
        print(f'Prism {name} {k}: {len(miss)} minutes without a row', ' '.join(hm(m*60)[:5] for m in miss[:40]))

print('\n=== ANT (this project)')
nifty = {ist(x) for x in mongo(f'JSON.stringify(db.niftyTicks.find({{ts:{{$gte:new Date({start}),$lt:new Date({start+86400000})}}}}).toArray().map(d=>d.ts.getTime()))')}
rows = mongo(f'JSON.stringify(db.tickHistory.aggregate([{{$match:{{day:"{day}"}}}},{{$group:{{_id:{{k:"$key",s:{{$floor:{{$divide:["$t",1000]}}}}}}}}}}],{{allowDiskUse:true}}).toArray().map(d=>[d._id.k,d._id.s]))')
ant = collections.defaultdict(set)
for k, s in rows: ant[k].add(s - start//1000)
ant_any = set().union(*ant.values()) if ant else set()
for label, v in (('ANT NIFTY index (niftyTicks, 1 sample/s)', nifty), ('ANT NIFTY options (any contract)', ant_any)):
    in_day = [x for x in v if OPEN <= x < CLOSE]
    if not in_day: print(f'{label}: NO DATA'); continue
    first = min(in_day)
    if first > OPEN: print(f'{label}: nothing stored {hm(OPEN)} - {hm(first-1)}')
    report(f'{label}, from {hm(first)}', v, lo=first)

print('\n=== Side by side, gaps in one feed and what the other had (ANT window only)')
def compare(label, p, a):
    both = [x for x in a if OPEN <= x < CLOSE]
    if not both: return
    lo = min(both)
    for src, g_of, other, oname in (('Prism', p, a, 'ANT'), ('ANT', a, p, 'Prism')):
        g = gaps(g_of, lo=lo)
        print(f'{label}: {src} gaps >= {MIN}s since {hm(lo)}: {len(g)}')
        for x, y, n in g[:60]:
            print(f'    {hm(x)} - {hm(y)} {n}s; {oname} had {sum(1 for s in range(x, y+1) if s in other)}/{n} seconds')
compare('NIFTY index', quote.get('NIFTY', set()), nifty)
compare('NIFTY options', opt.get('NIFTY', set()), ant_any)

print('\n=== Per contract (contracts ANT stored), same window, seconds with a tick')
pc = collections.defaultdict(set)
names = {}
with open(f'{base}/OptionQuote.csv', newline='') as f:
    for r in csv.DictReader(f):
        if not r['time'].startswith(day): continue
        c = contract(r['tsym'])
        if c is None: names.setdefault(None, set()).add(r['tsym']); continue
        pc[c].add(sec(r['time'])); names[c] = r['tsym']
if None in names: print('Prism names not understood:', ' '.join(sorted(names[None])))
for key in sorted(ant):
    u, exp, k, ot = key.split('|')
    c = (u, exp, k, ot)
    # The monthly expiry is the month's last one, so never before the 21st.
    if c not in pc and exp[8:] >= '21': c = (u, exp[:7], k, ot)
    label = f"{u} {exp} {k} {ot} (Prism {names.get(c, 'none')})"
    a = {x for x in ant[key] if OPEN <= x < CLOSE}
    if not a: continue
    lo = min(a); p = {x for x in pc.get(c, ()) if lo <= x < CLOSE}
    ga, gp = gaps(a, lo=lo), gaps(p, lo=lo)
    print(f'{label}: from {hm(lo)} ANT {len(a)}s (max gap {max([g[2] for g in ga], default=0)}s), Prism {len(p)}s (max gap {max([g[2] for g in gp], default=0)}s)')
