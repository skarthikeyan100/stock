#!/usr/bin/env python3
"""Stock-selection filters for the results-day gap rule, on the saved Yahoo 1h candles. No network.
Measures use only the 20 sessions before the trade day: traded value (mean daily close x volume), volatility (mean daily
(high-low)/open), and the gap divided by that volatility. Traded value and volatility are ranked against all stocks that day.
Trade: results day, with the gap, entry at the open; exits: close, or 2% stop / 3% target (stop first within a candle)."""
from pathlib import Path
import pandas as pd

root = Path.home() / "tools/data/yahoo"
rows, zero_first, firsts = [], 0, 0
for d in sorted(p for p in root.iterdir() if p.is_dir()):
    if not (d / "1h.csv").exists():
        continue
    c = pd.read_csv(d / "1h.csv", parse_dates=["Datetime"], index_col="Datetime").tz_convert("Asia/Kolkata").dropna(subset=["Open", "Close"])
    c["value"] = c.Close * c.Volume
    g = c.groupby(c.index.date).agg(o=("Open", "first"), h=("High", "max"), l=("Low", "min"), c=("Close", "last"), value=("value", "sum"), v1=("Volume", "first"))
    zero_first += int((g.v1 == 0).sum()); firsts += len(g)
    g["traded"] = g["value"].rolling(20).mean().shift()
    g["vol"] = ((g.h - g.l) / g.o * 100).rolling(20).mean().shift()
    g["gap"] = (g.o / g.c.shift() - 1) * 100
    f = d / "results_dates.csv"
    dates = [pd.Timestamp(x).tz_convert("Asia/Kolkata").date() for x in pd.read_csv(f)["Earnings Date"]] if f.exists() else []
    after = {next((k for k in g.index if k > r), None) for r in dates if g.index[0] <= r}
    days = {k: v for k, v in c.groupby(c.index.date)}
    for k, x in g.dropna(subset=["traded", "vol", "gap"]).iterrows():
        row = dict(day=k, symbol=d.name, traded=x.traded, vol=x.vol, gap=x.gap, results=k in after)
        if row["results"] and x.gap:
            m = 100 if x.gap > 0 else -100
            pnl = None
            for b in days[k].itertuples():
                best, worst = ((b.High if m > 0 else b.Low) / x.o - 1) * m, ((b.Low if m > 0 else b.High) / x.o - 1) * m
                if worst <= -2:
                    pnl = -2.0
                elif best >= 3:
                    pnl = 3.0
                if pnl is not None:
                    break
            row["at_close"] = (x.c / x.o - 1) * m
            row["sl_tg"] = row["at_close"] if pnl is None else pnl
        rows.append(row)

t = pd.DataFrame(rows)
for col in ("traded", "vol"):
    t[col + "_pct"] = t.groupby("day")[col].rank(pct=True)
e = t[t.results & (t.gap != 0)].copy()
e["rel"] = e.gap.abs() / e.vol
e["year"] = [d.year for d in e.day]
base = e[e.gap.abs() >= 2]

def show(name, x):
    out = f"{name:38}"
    for part in (x[x.year < 2026], x[x.year == 2026]):
        out += (f" | {len(part):4} {(part.sl_tg > 0).mean() * 100:5.1f}% {part.sl_tg.mean():+.2f} {part.at_close.mean():+.2f}" if len(part) else " |    0") 
    print(out)

print(f"days whose first 1h candle has zero volume: {zero_first / firsts * 100:.1f}%")
print(f"\n{'filter':38} | 2024-25: trades, win, avg SL/TG, avg close | 2026: same")
show("baseline: gap >= 2%", base)
third = lambda s: {"low third": s <= 1 / 3, "middle third": (s > 1 / 3) & (s <= 2 / 3), "top third": s > 2 / 3}
for label, col in (("1. traded value", "traded_pct"), ("2. volatility", "vol_pct")):
    for n, mask in third(base[col]).items():
        show(f"{label}, {n} (gap >= 2%)", base[mask])
for lo, hi in ((0, .5), (.5, 1), (1, 1.5), (1.5, 99)):
    show(f"3. gap {lo} to {hi if hi < 99 else 'more'} x usual range", e[(e.rel >= lo) & (e.rel < hi)])
for lo in (.5, 1):
    show(f"3. gap >= {lo} x usual range", e[e.rel >= lo])
