#!/usr/bin/env python3
"""Per-day trades report (HTML): one row per trade (each buy fill with its sell; a blended double-up/average-add exit is split per buy fill), with buy/sell reasons, the cumulative realized
and unrealized P&L at each exit. One table per strategy (all its brokers and rounds together) with a "Hedge Of / New Entry" column.

Usage:
  node scripts/trades-summary-dump.js 2026-10-28 <dir>
  node scripts/max-investment.js 2026-10-28 > <dir>/max-investment.txt
  python3 scripts/trades-summary.py 2026-10-28 <dir> [--out FILE] [--reset "Strategy=HH:MM:SS"]... [--note "text"]...
      [--max-investment <dir>/max-investment.txt] [--eod <markdown file>]

--reset marks a reset time of a strategy: a new entry (root) bought at or after it is shown as "New entry (after reset HH:MM:SS)" in the
"Hedge Of / New Entry" column (the rounds are no longer separate tables). --note adds a bullet under Notes. Reasons come from the fills, leg lineage and, when orchestrator.log is
from the same day, its MAX LOSS / MAX PROFIT TRIPPED lines.
--max-investment embeds the output of scripts/max-investment.js verbatim as a "Maximum investment" section.
--eod renders the end-of-day markdown (headings, tables, bullets, paragraphs) as an "End of day" section, so the
day's report lives in this one HTML file and no separate eod-<date>.md is needed.

Unrealized (strategy) = mark-to-market of the strategy's OTHER legs still open at that row's exit. No tick history is
stored, so a leg's mark is the latest fill/exit price seen for that contract at or before the exit (entry price if none
yet): an approximation, flagged as such in the report.
"""
import argparse, datetime as dt, html, json, os, re

IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

ap = argparse.ArgumentParser()
ap.add_argument('date')
ap.add_argument('dir')
ap.add_argument('--out')
ap.add_argument('--reset', action='append', default=[])
ap.add_argument('--note', action='append', default=[])
ap.add_argument('--max-investment')
ap.add_argument('--eod')
args = ap.parse_args()
DAY = dt.date.fromisoformat(args.date)
out_path = args.out or os.path.join(REPO, f'trades-{args.date}.html')


def load(n): return json.load(open(os.path.join(args.dir, n)))


closed, fills, lineage = load('closed.json'), load('trade.json'), load('lineage.json')
STATE = load('legs.json') if os.path.exists(os.path.join(args.dir, 'legs.json')) else {}  # strategy user -> its state file's legs of this day (trades-summary-dump.js)
# Only hedge-strategy legs (with an id) are used. LimitEntry strategies (RangeBreakout, AverageSkew, ...) keep one order record per broker instead
# (no id, `price` rather than `entry`, no parent): they are dropped here, so their rows are matched to the fills and labelled "New entry".
LEGS = {s: v for s, v in STATE.items() if not v or any('id' in l for l in v.values())}


def P(s):  # ISO (UTC) -> naive IST datetime
    return dt.datetime.fromisoformat(s.replace('Z', '+00:00')).astimezone(IST).replace(tzinfo=None)


def hms(d): return d.strftime('%H:%M:%S')
def at(hhmmss): return dt.datetime.combine(DAY, dt.time.fromisoformat(hhmmss))


RESETS = {}
for spec in args.reset:
    name, _, t = spec.partition('=')
    RESETS.setdefault(name, []).append(at(t))
for v in RESETS.values(): v.sort()

# --- exit triggers from the report day's orchestrator log: logs/orchestrator-<date>.log (the root orchestrator.log only when it is from that day) ---
# trips: MAX LOSS / MAX PROFIT TRIPPED lines. EVENTS: the line that caused a sell - tick stop (STOP hit), stop at market (STOP LOSS), sell drift,
# max-profit lock sell (MAX PROFIT: resting sell ... locks). Each event carries its contract and strategy, matched to a row by both.
trips = []
combined_trips = []
EVENTS = []  # (time, tsym, log line, label)
day_log = os.path.join(REPO, 'logs', f'orchestrator-{args.date}.log')
logp = day_log if os.path.exists(day_log) else os.path.join(REPO, 'orchestrator.log')
if os.path.exists(logp) and (logp == day_log or dt.datetime.fromtimestamp(os.path.getmtime(logp)).date() == DAY):
    for line in open(logp, errors='replace'):
        ts = re.match(r'\[(\d\d:\d\d:\d\d)\]', line)
        if not ts: continue
        t = at(ts.group(1))
        m = re.match(r'\[(\d\d:\d\d:\d\d)\].*?\[(\w+Strategy)\].*?MAX (LOSS|PROFIT) TRIPPED - (.*)', line)
        if m:
            d = re.search(r'(\S+P&L=\S+|cumulative=\S+|day P&L=\S+) threshold=(\S+)', m.group(4))
            trips.append((t, m.group(2), m.group(3).lower(), f'{d.group(1)} vs {d.group(2)}' if d else m.group(4)[:80]))
        if re.search(r'\[CombinedMaxProfit\] TRIPPED', line): combined_trips.append(t)
        m = re.search(r'STOP hit on \w+ (\S+): ltp ([\d.]+) <= ([\d.]+)', line)
        if m: EVENTS.append((t, m.group(1), line, f'Stop-loss at market (tick stop: LTP {m.group(2)} reached {m.group(3)})'))
        m = re.search(r'STOP LOSS: (\S+) ([\d.]+) <= entry ([\d.]+) - (?:slDistance|stop|completeStop) ([\d.]+)', line)
        if m: EVENTS.append((t, m.group(1), line, f'Stop-loss at market (LTP {m.group(2)} <= entry {m.group(3)} - {m.group(4)} points)'))
        m = re.search(r'SELL DRIFT: (\S+) ([\d.]+) is ([\d.]+) below its resting sell ([\d.]+)', line)
        if m: EVENTS.append((t, m.group(1), line, f'Sell-drift exit at market (resting sell {m.group(4)} is {m.group(3)} above LTP {m.group(2)})'))
        m = re.search(r'lockProfits: LOCK SELL (\S+) \[\w+\] \w+ qty=\d+ @([\d.]+)', line)
        if m:
            ct = [x for x in combined_trips if x <= t]
            why = 'combined max-profit' if ct and (t - max(ct)).total_seconds() <= 600 else 'lock-profits'
            EVENTS.append((t, m.group(1), line, f'Max-profit lock sell at {m.group(2)} ({why}: resting sell moved to the locked price)'))
        m = re.search(r'MAX PROFIT: resting sell (\S+) qty=\d+ @([\d.]+) \(locks (\d+)\)', line)
        if m: EVENTS.append((t, m.group(1), line, f'Max-profit lock sell at {m.group(2)} (locks {m.group(3)})'))


def exit_event(row):  # the log line that caused this row's exit: same contract, same strategy, within 60 s before the exit to 2 s after
    c = [e for e in EVENTS if e[1] == row['tsym'] and re.search(r'[\[:]' + re.escape(row['strategy']) + r'\]', e[2])
         and row['exit'] - dt.timedelta(seconds=60) <= e[0] <= row['exit'] + dt.timedelta(seconds=2)]
    return max(c, key=lambda e: e[0])[3] if c else None

rows = [dict(strategy=r['user'], broker=r['broker'], tsym=r['tsym'], qty=r['quantity'], entry=P(r['entryTime']),
             exit=P(r['exitTime']), ein=r['entryPrice'], eout=r['exitPrice'], pnl=round(r['realizedPnL'], 2)) for r in closed]
rows.sort(key=lambda x: x['exit'])

tsym_by_ref = {l['legRef']: l['tsym'] for l in lineage}
buys = [dict(user=f['user'], broker=f['broker'], tsym=f['tsym'], qty=f['quantity'], px=f['price'], t=P(f['entryTime']))
        for f in fills if f['action'] == 'Buy']


def buy_fills(row):  # the buy fills that make up this closed quantity, walking back from the exit
    cand = sorted([b for b in buys if b['user'] == row['strategy'] and b['broker'] == row['broker'] and b['tsym'] == row['tsym']
                   and row['entry'] - dt.timedelta(hours=2) <= b['t'] <= row['exit']], key=lambda b: b['t'], reverse=True)
    got, tot = [], 0
    for b in cand:
        if tot >= row['qty']: break
        got.append(b); tot += b['qty']
    return sorted(got, key=lambda b: b['t'])


def is_put(tsym): return bool(re.search(r'PE$|\dP\d+$', tsym))


def overlaps(row):  # another row of the same strategy+contract held at the same time
    return any(o is not row and o['strategy'] == row['strategy'] and o['tsym'] == row['tsym'] and o['broker'] == row['broker']
               and o['entry'] < row['exit'] and row['entry'] < o['exit'] for o in rows)


def trip_for(row):
    tag = 'ContinuousStrategy' if row['strategy'].startswith('Continuous') else 'BulkPcrStrategy' if row['strategy'].startswith('BulkPcr') else None
    c = [t for t in trips if t[1] == tag and row['exit'] - dt.timedelta(seconds=120) <= t[0] <= row['exit'] + dt.timedelta(seconds=2)]
    return min(c, key=lambda t: abs((t[0] - row['exit']).total_seconds())) if c else None


def forced_cluster(row):  # >=2 losing exits of this strategy within 90s: a close-all, not a per-leg stop
    return sum(1 for o in rows if o['strategy'] == row['strategy'] and o['pnl'] < 0 and abs((o['exit'] - row['exit']).total_seconds()) <= 90) >= 2


def buy_reason(row, prev_same, fl):
    ent = fl[0]['t'] if fl else row['entry']
    first_px = fl[0]['px'] if fl else row['ein']
    if row['strategy'].startswith('BulkPcr'):
        r = f"{row['entry'].strftime('%H:%M')} slot entry ({'put' if is_put(row['tsym']) else 'call'} leg, opposite-side pair)"
        return r + (f"; {len(fl)} buy fills blended" if len(fl) > 1 else '')
    if not row['strategy'].startswith('Continuous'):
        return 'Entry'
    if overlaps(row):
        return 'Possible duplicate refill: another leg held this contract at the same time'
    if prev_same and prev_same[-1]['exit'] <= ent and abs(prev_same[-1]['first_px'] - first_px) < 0.011:
        r = f'Refill: resting limit buy at the previous entry price {first_px:.2f} after the earlier leg hit target'
    else:
        r = None
        for l in sorted([l for l in lineage if l['tsym'] == row['tsym'] and ent - dt.timedelta(seconds=20) <= P(l['createdAt']) <= row['exit']], key=lambda l: l['isRoot']):
            if not l['isRoot']:
                r = f"Hedge spawn Level {l['parentLevel']} under {tsym_by_ref.get(l.get('parentLegRef'), 'a parent leg')} (parent moved adverse by the level step)"
                break
        r = r or 'Root entry: ContinuousStrategy entry gate'
    if len(fl) > 1:
        r += '; plus average adds: ' + ', '.join(f"{b['qty']} @ {b['px']:.2f} ({hms(b['t'])})" for b in fl[1:])
    return r


def sell_reason(row):
    pts = row['eout'] - row['ein']
    ev = exit_event(row)  # the logged trigger wins: a lock or stop line names the cause even when the sell was at a profit
    if ev: return ev
    if row['pnl'] >= 0:
        if row['strategy'].startswith('BulkPcr'): return f'Resting limit sell filled at target ({pts:+.0f} points)'
        return 'Target hit: self-monitored price target (limit/market sell)'
    t = trip_for(row)
    if t: return f"Max-{t[2]} stop ({t[3]}): all legs closed at market"
    ct = [x for x in combined_trips if x - dt.timedelta(seconds=2) <= row['exit'] <= x + dt.timedelta(minutes=10)]
    if ct: return f"Max-profit lock sell (combined max-profit tripped {hms(max(ct))}: resting sell re-priced to the locked price)"
    if forced_cluster(row): return 'Close-all with other legs (guess: clustered losing exits; no stop or trip line in the orchestrator log)'
    return 'Loss exit: no stop or trip line in the orchestrator log'


def exact_fills(row, used):  # unused buy fills (newest first, any age) summing EXACTLY to the row's quantity, else None
    cand = sorted([b for b in buys if id(b) not in used and b['user'] == row['strategy'] and b['broker'] == row['broker']
                   and b['tsym'] == row['tsym'] and b['t'] <= row['exit']], key=lambda b: b['t'], reverse=True)
    got, tot = [], 0
    for b in cand:
        if tot >= row['qty']: break
        got.append(b); tot += b['qty']
    return sorted(got, key=lambda b: b['t']) if tot == row['qty'] else None


# A closed-trades row carries the broker's AVERAGE buy price of the position (Kite keeps the blended average after a partial sell), so a contract bought
# several times and sold leg by leg shows blended prices (e.g. 113.525 = the average of 111.5 and 115.55) and the wrong P&L per row. The report lists each
# LEG's own trade instead: when the strategy's leg state (legs.json) has a leg of that contract that was sold at this row's exit price, the row becomes that
# leg's own buy (the fill at the leg's entry price: its time, price, quantity) with the shared sell. Legs are taken in creation order until their quantity
# is the row's. Otherwise (no legs.json, a strategy without legs, no leg found) the buy fills that add up exactly to the row's quantity are split out
# (a double-up / average add), else the row stays whole, as before.
used, split_rows, used_legs = set(), [], set()


def leg_lots(r):  # [(leg, buy fill dict)] of the legs behind this closed row, or None
    legs = [l for l in sorted((LEGS.get(r['strategy']) or {}).values(), key=lambda l: int(re.sub(r'\D', '', l['id']) or 0))
            if (r['strategy'], l['id']) not in used_legs and l.get('broker', r['broker']) == r['broker'] and l['tsym'] == r['tsym'] and l.get('qty', 0) > 0
            and ((l.get('soldQty', 0) > 0 and abs(l['soldValue'] / l['soldQty'] - r['eout']) < 0.011)
                 or (l.get('soldQty', 0) == 0 and l.get('status') == 'closed'))]  # sold by the platform's own lock order: soldQty can be 0
    got, tot = [], 0
    for l in legs:
        if tot >= r['qty']: break
        got.append(l); tot += l['qty']
    if not got or tot != r['qty']: return None
    out = []
    for l in got:
        cand = sorted([b for b in buys if id(b) not in used and b['user'] == r['strategy'] and b['broker'] == r['broker'] and b['tsym'] == r['tsym']
                       and abs(b['px'] - l['entry']) < 0.011 and b['t'] <= r['exit']], key=lambda b: b['t'])
        fl, q = [], 0
        for b in cand:
            if q >= l['qty']: break
            fl.append(b); q += b['qty']
        if q == l['qty']: out.append((l, dict(qty=l['qty'], px=l['entry'], t=fl[0]['t']), fl))
        else: out.append((l, dict(qty=l['qty'], px=l['entry'], t=r['entry']), []))  # the fill was not found: the leg's own entry price, the row's time
    return out


for r in rows:
    ll = leg_lots(r)
    if ll:
        for i, (l, b, fl) in enumerate(ll):
            used_legs.add((r['strategy'], l['id']))
            for f in fl: used.add(id(f))
            split_rows.append(dict(r, qty=b['qty'], ein=b['px'], entry=b['t'], pnl=round((r['eout'] - b['px']) * b['qty'], 2),
                                   split=i, split_of=len(ll), split_fills=[x[1] for x in ll], split_fill=b, leg_id=l['id']))
        continue
    ef = exact_fills(r, used)
    if ef and len(ef) > 1:
        for i, b in enumerate(ef):
            used.add(id(b))
            split_rows.append(dict(r, qty=b['qty'], ein=b['px'], entry=b['t'], pnl=round((r['eout'] - b['px']) * b['qty'], 2),
                                   split=i, split_of=len(ef), split_fills=ef, split_fill=b))
    else:
        for b in (ef or []): used.add(id(b))
        split_rows.append(dict(r, split=None))
rows = split_rows
rows.sort(key=lambda x: (x['exit'], x['entry']))

prev = {}
for r in rows:
    key = (r['strategy'], r['tsym'], r['broker'])
    prev.setdefault(key, [])
    if r['split'] is not None:
        b = r['split_fill']
        fl = [b]
        r['buy_t'], r['first_px'] = b['t'], b['px']
        r['buy_reason'] = buy_reason(r, prev[key], fl) if (r['split'] == 0 or r.get('leg_id')) else \
            f"Add to the still-open position ({r['qty']} @ {b['px']:.2f}; double-up / average add): fill {r['split'] + 1} of {r['split_of']} of the blended exit"
    else:
        fl = buy_fills(r)
        r['buy_t'] = fl[0]['t'] if fl else r['entry']
        r['first_px'] = fl[0]['px'] if fl else r['ein']
        r['buy_reason'] = buy_reason(r, prev[key], fl)
    r['sell_reason'] = sell_reason(r)
    prev[key].append(r)

# Only the report day's own trades: a row whose buy was on an earlier day (a position carried over) is left out entirely.
carried = [r for r in rows if r['buy_t'].date() != DAY]
rows = [r for r in rows if r['buy_t'].date() == DAY]
if carried: print(f"ignored {len(carried)} carried-over trade(s): " + ', '.join(f"{r['strategy']} {r['tsym']}" for r in carried))

# --- price evidence per contract for the unrealized mark ---
evidence = {}
for f in fills:
    if f.get('status') == 'COMPLETE' and f.get('price'):
        evidence.setdefault(f['tsym'], []).append((P(f['entryTime']), f['price']))
for r in rows:
    evidence.setdefault(r['tsym'], []).extend([(r['buy_t'], r['ein']), (r['exit'], r['eout'])])
for v in evidence.values(): v.sort()


# Option tick history (ticks.json, written by trades-summary-dump.js when tickHistory has the day): the last tick at or before t is the mark.
import bisect
TICKS = {}
if os.path.exists(os.path.join(args.dir, 'ticks.json')):
    for _ts, _v in load('ticks.json').items():
        TICKS[_ts] = ([dt.datetime.fromtimestamp(m / 1000, IST).replace(tzinfo=None) for m, _ in _v], [p for _, p in _v])


def mark(tsym, since, t, fallback):
    if tsym in TICKS:
        ts, ps = TICKS[tsym]
        i = bisect.bisect_right(ts, t) - 1
        if i >= 0 and ts[i] >= since: return ps[i]
    px = fallback
    for et, p in evidence.get(tsym, []):
        if et > t: break
        if et >= since: px = p
    return px


def unrealized_at(row):
    t = row['exit']
    return round(sum((mark(o['tsym'], o['buy_t'], t, o['ein']) - o['ein']) * o['qty'] for o in rows
                     if o is not row and o['strategy'] == row['strategy'] and o['broker'] == row['broker'] and o['buy_t'] <= t < o['exit']), 2)


run_s = {}
for r in rows:
    k = (r['strategy'], r['broker'])
    run_s[k] = run_s.get(k, 0.0) + r['pnl']
    r['run_s'] = round(run_s[k], 2)
    r['unreal'] = unrealized_at(r)


# --- "Hedge Of / New Entry": which state-file leg each row is, then its parent (hedge), the contract it adds to (add-on) or none (new entry). ---
def legs_of(strat, broker):  # the day's legs of this strategy+broker that were bought and sold, in creation order (L1, L2, ...)
    legs = [l for l in (LEGS.get(strat) or {}).values() if l.get('broker', broker) == broker and l.get('qty', 0) > 0 and (l.get('soldQty', 0) > 0 or l.get('status') == 'closed')]  # a leg sold by the platform's own lock order can show soldQty 0
    return sorted(legs, key=lambda l: int(re.sub(r'\D', '', l['id']) or 0))


STRAT_ROWS = {}  # strategy -> its rows in table order (buy time), numbered from 1 across all its brokers and rounds
for strat in sorted({r['strategy'] for r in rows}):
    STRAT_ROWS[strat] = sorted([r for r in rows if r['strategy'] == strat], key=lambda x: (x['buy_t'], x['entry'], x['exit']))
    for i, r in enumerate(STRAT_ROWS[strat], 1): r['no'] = i

for (strat, broker) in sorted({(r['strategy'], r['broker']) for r in rows}):
    grp = [r for r in STRAT_ROWS[strat] if r['broker'] == broker]
    legs = legs_of(strat, broker)
    pair = {id(r): LEGS[strat][r['leg_id']] for r in grp if r.get('leg_id')}  # rows built from a leg (above) know it
    left = [r for r in grp if id(r) not in pair]
    free = [l for l in legs if l['id'] not in {x['id'] for x in pair.values()}]
    if free and len(free) == len(left): pair.update({id(r): l for r, l in zip(left, free)})  # same count: the n-th buy is the n-th leg
    else:  # legs still open at the close, or rows left out: match on contract and entry price
        for r in left:
            m = next((l for l in free if l['tsym'] == r['tsym'] and abs(l['entry'] - r['first_px']) < 0.011), None)
            if m: pair[id(r)] = m; free.remove(m)
    row_of_leg = {l['id']: r for r in STRAT_ROWS[strat] if r['broker'] == broker for l in [pair.get(id(r))] if l}
    for r in STRAT_ROWS[strat]:
        if r['broker'] != broker: continue
        l = pair.get(id(r))
        if not STATE: r['hedge_of'] = 'n/a (no legs.json: run trades-summary-dump.js on the day)'; continue
        if strat not in LEGS: r['hedge_of'] = 'New entry'; continue  # a strategy with no hedge legs (no leg state file)
        if not l: r['hedge_of'] = 'n/a (leg not found in the state file)'; continue
        par = l.get('parentId')
        if par:
            pr = row_of_leg.get(par)
            pl = LEGS[strat].get(par)
            r['hedge_of'] = f"Hedge of #{pr['no']}" if pr else f"Hedge of {pl['tsym'] if pl else par} (not in this table)"
        elif l.get('added'):
            base = [x for x in legs if x['tsym'] == l['tsym'] and not x.get('added') and x['id'] != l['id']]
            br = row_of_leg.get(base[0]['id']) if base else None
            r['hedge_of'] = f"Add-on to #{br['no']} (extra lot, not a hedge)" if br else 'Add-on (extra lot, not a hedge)'
        else:
            cuts = [c for c in RESETS.get(strat, []) if c <= r['buy_t']]
            r['hedge_of'] = f"New entry (after reset {hms(max(cuts))})" if cuts else 'New entry'


def fmt(x): return f'{x:,.2f}'
def cls(x): return 'pos' if x > 0 else ('neg' if x < 0 else '')
def num(x): return f"<td class='n {cls(x)}'>{fmt(x)}</td>"


def table(rs):
    out = ['<div class="scroll"><table><thead><tr><th>#</th><th>Strategy</th><th>Broker</th><th>Hedge Of / New Entry</th><th>Contract</th><th class="n">Qty</th>'
           '<th>Buy time</th><th class="n">Buy price</th><th>Reason for buy</th><th>Sell time</th><th class="n">Sell price</th>'
           '<th>Reason for sell</th><th class="n">P&amp;L</th><th class="n">Realized (cumulative)</th>'
           '<th class="n">Unrealized</th></tr></thead><tbody>']
    for r in rs:
        out.append(
            f"<tr><td>{r['no']}</td><td>{html.escape(r['strategy'])}</td><td>{r['broker']}</td><td>{html.escape(r['hedge_of'])}</td><td>{html.escape(r['tsym'])}</td><td class='n'>{r['qty']}</td>"
            f"<td>{hms(r['buy_t'])}</td><td class='n'>{r['ein']:.2f}</td><td>{html.escape(r['buy_reason'])}</td>"
            f"<td>{hms(r['exit'])}</td><td class='n'>{r['eout']:.2f}</td><td>{html.escape(r['sell_reason'])}</td>"
            f"{num(r['pnl'])}{num(r['run_s'])}{num(r['unreal'])}</tr>")
    sub = round(sum(x['pnl'] for x in rs), 2)
    out.append(f"<tr class='sub'><td colspan='12'>Subtotal ({len(rs)} trades)</td>{num(sub)}<td colspan='2'></td></tr>")
    out.append('</tbody></table></div>')
    return '\n'.join(out), sub


def rounds(strat, srows):
    cuts = RESETS.get(strat, [])
    groups = [[r for r in srows if (i == 0 or r['entry'] >= cuts[i - 1]) and (i == len(cuts) or r['entry'] < cuts[i])] for i in range(len(cuts) + 1)]
    titles = ['Round 1'] + [f"Retest{'' if len(cuts) == 1 else ' ' + str(i)}: after the reset at {hms(cuts[i - 1])}" for i in range(1, len(cuts) + 1)]
    return [(t, g) for t, g in zip(titles, groups) if g]


sections, summary = [], []
for strat in sorted({r['strategy'] for r in rows}):
    t, _ = table(STRAT_ROWS[strat])  # one table per strategy: every broker and round, in buy-time order
    sections.append(f'<h2>{html.escape(strat)}</h2>\n{t}')
    for broker in sorted({r['broker'] for r in rows if r['strategy'] == strat}):  # the totals table still splits by broker and round
        for title, rs in rounds(strat, [r for r in rows if r['strategy'] == strat and r['broker'] == broker]):
            summary.append((strat, f'{broker} · {title}', len(rs), round(sum(x['pnl'] for x in rs), 2)))

grand = round(sum(s[3] for s in summary), 2)
assert abs(grand - round(sum(r['pnl'] for r in rows), 2)) < 0.01
sumrows = ''.join(f"<tr><td>{html.escape(a)}</td><td>{html.escape(b)}</td><td class='n'>{c}</td>{num(d)}</tr>" for a, b, c, d in summary)
by = {}
for a, b, c, d in summary: by[a] = round(by.get(a, 0) + d, 2)
byrows = ''.join(f"<tr class='sub'><td colspan='2'>{html.escape(k)} total</td><td class='n'>{sum(1 for r in rows if r['strategy'] == k)}</td>{num(v)}</tr>" for k, v in by.items())
notes = ['Reasons for buy and sell are derived from the fills, the leg lineage and, where the day\'s orchestrator log has them, its stop (STOP hit / STOP LOSS), sell-drift, max-profit lock and MAX LOSS / MAX PROFIT TRIPPED lines.',
         'Unrealized is the mark-to-market of the same strategy and broker\'s other legs still open at that row\'s exit. No tick history is stored, so each open leg is marked at the latest fill or exit price seen for its contract (its entry price if none yet): an approximation, not an exact tick-time figure.'] + args.note
notes_html = ''.join(f'<li>{html.escape(n)}</li>' for n in notes)


def md_inline(s):  # **bold** and `code` in one line of markdown, escaped
    s = re.sub(r'`([^`]+)`', lambda m: '<code>' + m.group(1) + '</code>', html.escape(s))
    return re.sub(r'\*\*([^*]+)\*\*', r'<b>\1</b>', s)


def md_html(text):  # the subset of markdown the end-of-day report uses: headings, pipe tables, bullets, fenced blocks, paragraphs
    out, i, lines = [], 0, text.splitlines()
    while i < len(lines):
        ln = lines[i]
        if ln.startswith('```'):
            j = i + 1
            while j < len(lines) and not lines[j].startswith('```'): j += 1
            out.append('<pre>' + html.escape('\n'.join(lines[i + 1:j])) + '</pre>')
            i = j + 1
        elif ln.startswith('|'):
            rows = []
            while i < len(lines) and lines[i].startswith('|'):
                cells = [c.strip() for c in lines[i].strip().strip('|').split('|')]
                if not all(re.fullmatch(r':?-{3,}:?', c) for c in cells): rows.append(cells)
                i += 1
            head, body = rows[0], rows[1:]
            out.append('<div class="scroll"><table class="sum"><thead><tr>' + ''.join(f'<th>{md_inline(c)}</th>' for c in head)
                       + '</tr></thead><tbody>' + ''.join('<tr>' + ''.join(f'<td>{md_inline(c)}</td>' for c in r) + '</tr>' for r in body)
                       + '</tbody></table></div>')
        elif ln.startswith('- '):
            items = []
            while i < len(lines) and lines[i].startswith('- '):
                items.append(f'<li>{md_inline(lines[i][2:])}</li>')
                i += 1
            out.append('<ul class="notes">' + ''.join(items) + '</ul>')
        elif re.match(r'#{1,3} ', ln):
            level = ln.index(' ')
            out.append(f'<h{level + 1}>{md_inline(ln[level + 1:])}</h{level + 1}>')
            i += 1
        else:
            if ln.strip(): out.append(f'<p>{md_inline(ln)}</p>')
            i += 1
    return '\n'.join(out)


mi_html = ''
if args.max_investment:
    mi_text = open(args.max_investment, errors='replace').read()
    mi_text = mi_text[mi_text.find('MAXIMUM INVESTMENT'):].rstrip()  # drop the Mongo init log lines the script prints first
    mi_html = ('<h2>Maximum investment</h2><p class="meta">Most buy premium (quantity x buy price) held open at one moment, per strategy and broker '
               '(platform fills only; output of scripts/max-investment.js, verbatim).</p><pre>' + html.escape(mi_text) + '</pre>')
eod_html = ''
if args.eod:
    eod_html = md_html(open(args.eod, errors='replace').read())  # its own "# End of day" heading

page = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trades {args.date}</title>
<style>
:root{{--bg:#ffffff;--fg:#1c2330;--muted:#5d6878;--line:#d9dee7;--head:#eef1f6;--pos:#0a7d3c;--neg:#c0262d;--sub:#f6f8fb}}
@media (prefers-color-scheme: dark){{:root{{--bg:#12161d;--fg:#e4e8ef;--muted:#9aa5b5;--line:#2c3441;--head:#1b212b;--pos:#4cc47f;--neg:#ff6b72;--sub:#171c25}}}}
body{{margin:0;padding:24px 16px;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}}
h1{{margin:0 0 4px;font-size:22px}} h2{{margin:32px 0 4px;font-size:18px}} h3{{margin:20px 0 8px;font-size:15px;color:var(--muted);font-weight:600}}
p.meta{{margin:0 0 8px;color:var(--muted)}}
.scroll{{overflow-x:auto;border:1px solid var(--line);border-radius:8px}}
table{{border-collapse:collapse;width:100%;min-width:1600px}}
th,td{{padding:6px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}}
th{{background:var(--head);position:sticky;top:0;font-weight:600;white-space:nowrap}}
td.n,th.n{{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}}
.pos{{color:var(--pos)}} .neg{{color:var(--neg)}}
tr.sub td{{background:var(--sub);font-weight:600}}
table.sum{{min-width:0;max-width:760px}} .grand td{{font-size:16px;font-weight:700;background:var(--head)}}
ul.notes{{color:var(--muted);max-width:900px}}
pre{{background:var(--sub);border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto;font:13px/1.4 ui-monospace,Menlo,Consolas,monospace}}
code{{font:13px ui-monospace,Menlo,Consolas,monospace}}
</style></head><body>
<h1>Trades, {args.date}</h1>
<p class="meta">One row per closed buy+sell pair ({len(rows)} trades). P&amp;L is gross of brokerage and taxes. Rows are in buy-time order. Realized is the cumulative realized P&amp;L of that row's strategy and broker after that exit (computed in exit-time order).</p>
{''.join(sections)}
<h2>Totals (sum of P&amp;L)</h2>
<table class="sum"><thead><tr><th>Strategy</th><th>Broker · round</th><th class="n">Trades</th><th class="n">P&amp;L</th></tr></thead><tbody>
{sumrows}{byrows}
<tr class="grand"><td colspan="2">Grand total</td><td class="n">{len(rows)}</td>{num(grand)}</tr></tbody></table>
{mi_html}
{eod_html}
<h3>Notes</h3>
<ul class="notes">{notes_html}</ul>
</body></html>
"""
open(out_path, 'w').write(page)
print(out_path, len(rows), 'rows, grand', fmt(grand))
