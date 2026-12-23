#!/usr/bin/env python3
"""Post-results trend-day backtest on saved Yahoo candles (yahoo-stock-download.py). No network.
Evening = the results date (IST; last session on or before it); trend day = the next session.
Evening direction: 5m data = 15:00 to close; 1h data = 14:15 to close.
Confirm on the trend day, same direction as the evening: 'gap' = open vs evening close, entry at open;
'first' = first candle block (15 min on 5m, first hour on 1h), entry at its close. Exit at the trend day's close.
Result = stock move in % in the trade's direction (no option prices, no costs).
Usage: earnings-trend-backtest.py SYMBOL
       earnings-trend-backtest.py SYMBOL --results-day-gap   (trend day only: follow the opening gap, open to close, no evening check, 1h data)"""
import sys
from pathlib import Path
import pandas as pd

sym = sys.argv[1].upper()
d = Path.home() / "tools/data/yahoo" / sym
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
