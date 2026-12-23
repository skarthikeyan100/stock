#!/usr/bin/env python3
"""Post-results trend-day backtest on saved Yahoo candles (yahoo-stock-download.py). No network.
Evening = the results date (IST; last session on or before it); trend day = the next session.
Evening direction: 5m data = 15:00 to close; 1h data = 14:15 to close.
Confirm on the trend day, same direction as the evening: 'gap' = open vs evening close, entry at open;
'first' = first candle block (15 min on 5m, first hour on 1h), entry at its close. Exit at the trend day's close.
Result = stock move in % in the trade's direction (no option prices, no costs).
Usage: earnings-trend-backtest.py SYMBOL
       earnings-trend-backtest.py SYMBOL --results-day-gap   (trend day only: follow the opening gap, open to close, no evening check, 1h data)
       earnings-trend-backtest.py ALL --ranks 3 5   (TopStockOptionsOpeningGapStrategy's pick, as stock: each day the stocks ranked 3-5 by gap
                                                 size, traded with the gap at the open; exits: close, +1% target, 2% stop / 3% target)
       earnings-trend-backtest.py ALL --investment [--min-gap 2.0]   (most positions open on one day and the money needed: results days
                                                 follow the gap, other days go against it; all positions close the same day)
       earnings-trend-backtest.py ALL --results-day-gap   (every downloaded symbol; trades saved to ~/tools/data/yahoo/gap_rule_trades.csv)
       earnings-trend-backtest.py ALL --moves   (per results event: previous day's close-open; results day = the session after the announcement: gap, close-open,
                                                 high-open, open-low; saved to results_day_moves.csv)
                                                [--min-gap 1.0]  events with a smaller gap (in %, either way) are left out of the TCS list
       earnings-trend-backtest.py ALL --sl-target [--min-gap 2.0] [--other-days] [--fade] [--side up|down]   (--fade: trade against the gap; --side: only gaps that way; --other-days: every day that does not follow results; results day: enter at the open in the gap direction, exit on a
                                                 stop loss / target in %, else at the close; 1h candles, stop first if one candle has both)"""
import sys
from pathlib import Path
import pandas as pd

root = Path.home() / "tools/data/yahoo"
sym = sys.argv[1].upper()

def gap_all():
    rows, missing = [], []
    for d in sorted(p for p in root.iterdir() if p.is_dir()):
        if not ((d / "1h.csv").exists() and (d / "results_dates.csv").exists()):
            missing.append(d.name)
            continue
        c = pd.read_csv(d / "1h.csv", parse_dates=["Datetime"], index_col="Datetime").tz_convert("Asia/Kolkata")
        g = c.groupby(c.index.date).agg(o=("Open", "first"), c=("Close", "last")).dropna()
        g["pc"] = g.c.shift()
        g = g.dropna()
        g = g[g.o != g.pc]
        g["gap"] = (g.o / g.pc - 1) * 100
        g["pnl"] = (g.c / g.o - 1) * 100 * (g.gap > 0).map({True: 1, False: -1})
        keys = sorted(set(c.index.date))
        trend = {}
        for x in pd.read_csv(d / "results_dates.csv")["Earnings Date"]:
            r = pd.Timestamp(x).tz_convert("Asia/Kolkata").date()
            after = [k for k in keys if k > r]
            if after and keys[0] <= r:
                trend[after[0]] = r
        for k, v in g.iterrows():
            rows.append((d.name, k, trend.get(k), v.gap, v.pnl))
    t = pd.DataFrame(rows, columns=["symbol", "trade_day", "results_day", "gap_pct", "result_pct"])
    ev = t[t.results_day.notna()]
    ev.sort_values(["trade_day", "symbol"]).to_csv(root / "gap_rule_trades.csv", index=False, float_format="%.2f")
    line = lambda n, x: print(f"{n:22} {(x.result_pct > 0).sum():6} of {len(x):6} = {(x.result_pct > 0).mean() * 100:4.1f}%   average {x.result_pct.mean():+.2f}%   median {x.result_pct.median():+.2f}%")
    print(f"symbols: {t.symbol.nunique()}  without data: {missing}")
    line("day after results", ev)
    line("all other days", t[t.results_day.isna()])
    print("\nby results season (quarter of the trade day)")
    for q, x in ev.groupby(pd.PeriodIndex(pd.to_datetime(ev.trade_day), freq="Q")):
        line(str(q), x)
    per = ev.groupby("symbol").result_pct.apply(lambda x: (x > 0).mean())
    print(f"\nstocks profitable more than half the time: {(per > .5).sum()} of {len(per)}")
    print(f"gaps over 15% (check for unadjusted splits): {t[t.gap_pct.abs() > 15][['symbol', 'trade_day', 'gap_pct']].values.tolist()}")

def moves():
    rows = []
    for d in sorted(p for p in root.iterdir() if p.is_dir()):
        if not ((d / "1h.csv").exists() and (d / "results_dates.csv").exists()):
            continue
        c = pd.read_csv(d / "1h.csv", parse_dates=["Datetime"], index_col="Datetime").tz_convert("Asia/Kolkata")
        g = c.groupby(c.index.date).agg(o=("Open", "first"), h=("High", "max"), l=("Low", "min"), c=("Close", "last")).dropna()
        keys = list(g.index)
        pct = lambda a, b, base: (a - b) / base * 100
        for x in pd.read_csv(d / "results_dates.csv")["Earnings Date"]:
            r = pd.Timestamp(x).tz_convert("Asia/Kolkata").date()
            i = next((n for n, k in enumerate(keys) if k > r), None)
            if i is None or i < 1:
                continue
            p, t = g.iloc[i - 1], g.iloc[i]
            if t.o == p.c:
                continue
            up = t.o > p.c
            ho, ol = pct(t.h, t.o, t.o), pct(t.o, t.l, t.o)
            rows.append(dict(symbol=d.name, previous_day=keys[i - 1], results_day=keys[i], previous_close_open=pct(p.c, p.o, p.o),
                             gap=pct(t.o, p.c, p.c), close_open=pct(t.c, t.o, t.o), high_open=ho, open_low=ol,
                             open_near="high" if ho < ol else "low" if ol < ho else "middle",
                             matches_gap="yes" if (ol < ho if up else ho < ol) else "no", with_gap=ho if up else ol, against_gap=ol if up else ho,
                             ended="with" if (t.c > t.o) == up and t.c != t.o else "against"))
    m = pd.DataFrame(rows)
    m.sort_values(["results_day", "symbol"]).to_csv(root / "results_day_moves.csv", index=False, float_format="%.2f")
    for n, x in [("all events", m), ("ended with the gap", m[m.ended == "with"]), ("ended against the gap", m[m.ended == "against"])]:
        print(f"\n{n}: {len(x)}   median move with gap {x.with_gap.median():.2f}%, against {x.against_gap.median():.2f}%")
        print("  reached from open, with the gap:    " + "   ".join(f">={v}%: {(x.with_gap >= v).mean() * 100:.0f}%" for v in (0.25, 0.5, 1, 2)))
        print("  reached from open, against the gap: " + "   ".join(f">={v}%: {(x.against_gap >= v).mean() * 100:.0f}%" for v in (0.25, 0.5, 1, 2)))
    min_gap = float(sys.argv[sys.argv.index("--min-gap") + 1]) if "--min-gap" in sys.argv else 1.0
    print("\nby minimum gap   events   open matches gap   closed with gap   average open-to-close in gap direction")
    for v in sorted({0.0, 0.5, 1.0, 2.0, 3.0, min_gap}):
        x = m[m.gap.abs() >= v]
        if len(x):
            move = (x.close_open * x.gap.map(lambda g: 1 if g > 0 else -1)).mean()
            print(f">={v:<4}%  {len(x):6}   {(x.matches_gap == 'yes').mean() * 100:5.1f}%   {(x.ended == 'with').mean() * 100:5.1f}%   {move:+.2f}%")
    print(f"\nTCS, gap >= {min_gap}%")
    print(m[(m.symbol == "TCS") & (m.gap.abs() >= min_gap)].drop(columns=["symbol", "with_gap", "against_gap"]).to_string(index=False, float_format=lambda v: f"{v:+.2f}"))

def sl_target():
    min_gap = float(sys.argv[sys.argv.index("--min-gap") + 1]) if "--min-gap" in sys.argv else 2.0
    events = []
    other = "--other-days" in sys.argv
    fade = "--fade" in sys.argv
    only = sys.argv[sys.argv.index("--side") + 1] if "--side" in sys.argv else None
    for d in sorted(p for p in root.iterdir() if p.is_dir()):
        if not ((d / "1h.csv").exists() and (d / "results_dates.csv").exists()):
            continue
        c = pd.read_csv(d / "1h.csv", parse_dates=["Datetime"], index_col="Datetime").tz_convert("Asia/Kolkata").dropna(subset=["Open", "Close"])
        days = {k: v for k, v in c.groupby(c.index.date)}
        keys = sorted(days)
        dates = [pd.Timestamp(x).tz_convert("Asia/Kolkata").date() for x in pd.read_csv(d / "results_dates.csv")["Earnings Date"]]
        after = {next((n for n, k in enumerate(keys) if k > r), None) for r in dates if keys[0] <= r}
        for i in (set(range(1, len(keys))) - after if other else after - {None, 0}):
            day = days[keys[i]]
            o, gap = day.Open.iloc[0], (day.Open.iloc[0] / days[keys[i - 1]].Close.iloc[-1] - 1) * 100
            if abs(gap) < min_gap:
                continue
            if only and (gap > 0) != (only == "up"):
                continue
            up = (gap > 0) != fade   # direction of the trade: buy (True) or sell
            # per candle: (best move, worst move, close move) in % from the entry, in the trade's direction
            bars = [(((b.High if up else b.Low) / o - 1) * (100 if up else -100), ((b.Low if up else b.High) / o - 1) * (100 if up else -100),
                     (b.Close / o - 1) * (100 if up else -100)) for b in day.itertuples()]
            events.append((keys[i], bars))
    rows = []
    for sl in (0.5, 1, 1.5, 2, None):
        for tg in (1, 2, 3, 4, None):
            res, hits = [], {"target": 0, "stop": 0, "close": 0, "both": 0}
            for k, bars in events:
                pnl, why = bars[-1][2], "close"
                for best, worst, _ in bars:
                    s_hit, t_hit = sl is not None and worst <= -sl, tg is not None and best >= tg
                    if s_hit or t_hit:
                        pnl, why = (-sl, "stop") if s_hit else (tg, "target")
                        hits["both"] += bool(s_hit and t_hit)
                        break
                hits[why] += 1
                res.append((k.year, pnl))
            t = pd.DataFrame(res, columns=["year", "pnl"])
            by = t.groupby("year").pnl.mean()
            rows.append(dict(stop=sl or "none", target=tg or "none", win=(t.pnl > 0).mean() * 100, average=t.pnl.mean(),
                             **{f"{h}_hit": n for h, n in hits.items()}, **{str(y): v for y, v in by.items()}))
    print(f"{'other days' if other else 'results days'}, gap >= {min_gap}%{' ' + only if only else ''}, {'against' if fade else 'with'} the gap: {len(events)} trades; 'both' = stop and target in the same 1h candle (counted as stop); year columns = average % per trade")
    out = pd.DataFrame(rows).sort_values("average", ascending=False)
    print(out.to_string(index=False, float_format=lambda v: f"{v:.2f}"))

def investment():
    min_gap = float(sys.argv[sys.argv.index("--min-gap") + 1]) if "--min-gap" in sys.argv else 2.0
    rows = []
    for d in sorted(p for p in root.iterdir() if p.is_dir()):
        if not ((d / "1h.csv").exists() and (d / "results_dates.csv").exists()):
            continue
        c = pd.read_csv(d / "1h.csv", parse_dates=["Datetime"], index_col="Datetime").tz_convert("Asia/Kolkata")
        g = c.groupby(c.index.date).agg(o=("Open", "first"), c=("Close", "last")).dropna()
        keys = list(g.index)
        gap = (g.o / g.c.shift() - 1) * 100
        dates = [pd.Timestamp(x).tz_convert("Asia/Kolkata").date() for x in pd.read_csv(d / "results_dates.csv")["Earnings Date"]]
        after = {next((k for k in keys if k > r), None) for r in dates if keys[0] <= r}
        for k in g.index[gap.abs() >= min_gap]:
            rows.append((d.name, k, "results" if k in after else "other", g.o[k]))
    t = pd.DataFrame(rows, columns=["symbol", "day", "kind", "price"])
    print(f"gap >= {min_gap}%, {len(t)} trades; Rs 1,00,000 per position, no margin")
    for n, x in [("results days (follow)", t[t.kind == "results"]), ("other days (against)", t[t.kind == "other"]), ("both together", t)]:
        per = x.groupby("day").agg(n=("symbol", "size"), one=("price", "sum"))
        print(f"\n{n}: {len(per)} days with a trade; positions per day: median {per.n.median():.0f}, 95th percentile {per.n.quantile(.95):.0f}, max {per.n.max()} on {per.n.idxmax()}")
        print(f"  money needed: median day Rs {per.n.median():.0f} lakh, 95% of days within Rs {per.n.quantile(.95):.0f} lakh, max Rs {per.n.max()} lakh; with 1 share per stock max Rs {per.one.max():,.0f} on {per.one.idxmax()}")
        print("  busiest days: " + ", ".join(f"{k} ({v})" for k, v in per.n.nlargest(5).items()))

def ranks():
    a, b = (int(v) for v in sys.argv[sys.argv.index("--ranks") + 1:][:2])
    rows = []
    for d in sorted(p for p in root.iterdir() if p.is_dir()):
        if not (d / "1h.csv").exists():
            continue
        c = pd.read_csv(d / "1h.csv", parse_dates=["Datetime"], index_col="Datetime").tz_convert("Asia/Kolkata").dropna(subset=["Open", "Close"])
        days = {k: v for k, v in c.groupby(c.index.date)}
        keys = sorted(days)
        f = d / "results_dates.csv"
        dates = [pd.Timestamp(x).tz_convert("Asia/Kolkata").date() for x in pd.read_csv(f)["Earnings Date"]] if f.exists() else []
        after = {next((k for k in keys if k > r), None) for r in dates if keys[0] <= r}
        for prev, k in zip(keys, keys[1:]):
            day = days[k]
            o, gap = day.Open.iloc[0], (day.Open.iloc[0] / days[prev].Close.iloc[-1] - 1) * 100
            m = 100 if gap > 0 else -100
            bars = [(((x.High if m > 0 else x.Low) / o - 1) * m, ((x.Low if m > 0 else x.High) / o - 1) * m, (x.Close / o - 1) * m)
                    for x in day.itertuples()]
            rows.append((k, d.name, gap, k in after, bars))
    t = pd.DataFrame(rows, columns=["day", "symbol", "gap", "results", "bars"])
    t["rank"] = t.gap.abs().groupby(t.day).rank(ascending=False, method="first")
    t = t[t["rank"].between(a, b) & (t.gap != 0)]
    print(f"ranks {a}-{b}: {len(t)} trades on {t.day.nunique()} days; median gap of the picks {t.gap.abs().median():.2f}%, "
          f"{(t.gap.abs() >= 2).mean() * 100:.0f}% are 2% or more, {t.results.mean() * 100:.1f}% follow results")
    def pnl(bars, sl, tg):
        for best, worst, _ in bars:
            if sl is not None and worst <= -sl:
                return -sl
            if tg is not None and best >= tg:
                return tg
        return bars[-1][2]
    for n, x in [("all picks", t), ("gap up (buy)", t[t.gap > 0]), ("gap down (sell)", t[t.gap < 0]), ("follows results", t[t.results]), ("other days", t[~t.results])]:
        print(f"\n{n}: {len(x)} trades")
        for label, sl, tg in [("no stop or target", None, None), ("1% target, no stop", None, 1), ("2% stop / 3% target", 2, 3)]:
            r = pd.Series([pnl(bars, sl, tg) for bars in x.bars], index=[k.year for k in x.day])
            print(f"  {label:20} win {(r > 0).mean() * 100:4.1f}%  average {r.mean():+.2f}%  " + "  ".join(f"{y}: {v:+.2f}" for y, v in r.groupby(level=0).mean().items()))

if sym == "ALL" and "--ranks" in sys.argv:
    ranks()
    sys.exit()

if sym == "ALL" and "--investment" in sys.argv:
    investment()
    sys.exit()

if sym == "ALL" and "--sl-target" in sys.argv:
    sl_target()
    sys.exit()

if sym == "ALL" and "--moves" in sys.argv:
    moves()
    sys.exit()

if sym == "ALL":
    gap_all()
    sys.exit()

d = root / sym
results = sorted({pd.Timestamp(x).tz_convert("Asia/Kolkata").date()
                  for x in pd.read_csv(d / "results_dates.csv")["Earnings Date"]})
side = lambda x: 1 if x > 0 else -1 if x < 0 else 0
name = {1: "up", -1: "down", 0: "flat"}

def trade(eve, day, evening_from, first_n, rule):
    w = eve.between_time(evening_from, "15:30")
    if w.empty or len(day) <= first_n:
        return None
    ev = side(w.Close.iloc[-1] - w.Open.iloc[0])
    if rule == "gap":
        entry, conf = day.Open.iloc[0], side(day.Open.iloc[0] - eve.Close.iloc[-1])
    else:
        entry = day.Close.iloc[first_n - 1]
        conf = side(entry - day.Open.iloc[0])
    pnl = (day.Close.iloc[-1] / entry - 1) * 100 * ev if ev and ev == conf else None
    return name[ev], name[conf], pnl

if "--results-day-gap" in sys.argv:
    c = pd.read_csv(d / "1h.csv", parse_dates=["Datetime"], index_col="Datetime").tz_convert("Asia/Kolkata")
    days = {k: v for k, v in c.groupby(c.index.date)}
    keys = sorted(days)
    trend = {next((k for k in keys if k > r), None): r for r in results}
    got, other = [], []
    print("trend day    results      gap%    result%")
    for prev, k in zip(keys, keys[1:]):
        o, pc = days[k].Open.iloc[0], days[prev].Close.iloc[-1]
        if o == pc:
            continue
        pnl = (days[k].Close.iloc[-1] / o - 1) * 100 * side(o - pc)
        if k in trend:
            print(f"{k}   {trend[k]}   {(o / pc - 1) * 100:+.2f}   {pnl:+.2f}")
            got.append(pnl)
        else:
            other.append(pnl)
    print(f"days after results: {sum(p > 0 for p in got)} profitable of {len(got)}")
    print(f"all other days, same rule: {sum(p > 0 for p in other)} profitable of {len(other)}")
    sys.exit()

for tf, evening_from, first_n in [("5m", "15:00", 3), ("1h", "14:15", 1)]:
    c = pd.read_csv(d / f"{tf}.csv", parse_dates=["Datetime"], index_col="Datetime").tz_convert("Asia/Kolkata")
    days = {k: v for k, v in c.groupby(c.index.date)}
    keys = sorted(days)
    event = {}
    for r in results:
        after = [k for k in keys if k > r]
        if after and keys[0] <= r:
            event[after[0]] = r
    for rule in ("gap", "first"):
        print(f"\n== {tf} data, confirm={rule}\ntrend day    results      evening  confirm  result%")
        got = []
        for k in sorted(event):
            t = trade(days[keys[keys.index(k) - 1]], days[k], evening_from, first_n, rule)
            if t is None:
                print(f"{k}   {event[k]}   incomplete data")
                continue
            ev, conf, pnl = t
            print(f"{k}   {event[k]}   {ev:7}  {conf:7}  {'no trade' if pnl is None else f'{pnl:+.2f}'}")
            if pnl is not None:
                got.append(pnl)
        other = [t[2] for i, k in enumerate(keys) if i and k not in event
                 for t in [trade(days[keys[i - 1]], days[k], evening_from, first_n, rule)] if t and t[2] is not None]
        print(f"days after results: {sum(p > 0 for p in got)} profitable of {len(got)} trades ({len(event)} events)")
        print(f"all other days, same rule: {sum(p > 0 for p in other)} profitable of {len(other)} trades")
