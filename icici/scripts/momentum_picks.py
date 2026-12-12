#!/usr/bin/env python3
"""
momentum_picks.py - picks the week's stocks for WeeklyMomentumStrategy and writes them into config.yml (run by login.sh after a login).

Copied from ~/tools/momentum_weekly.py (--lookback 2 --weighting reverse): rank the Nifty 100 (data/momentum-weekly/nifty100.csv) by the return of
the previous two completed weeks (first Open of the earlier week -> last Close of the later week), take the top 5, and split `investment` (the
WeeklyMomentumStrategy block's rupees per broker) over them in REVERSE proportion to those returns (the strongest pick gets the smallest share).
Writes `picksWeek` (the Monday the picks are for; Saturday/Sunday count as the coming Monday) and `stocks: SYMBOL: quantity` into that block.
The strategy trades them only on that Monday. Only those two keys of the block are rewritten; the rest of config.yml is untouched.

Usage: python3 scripts/momentum_picks.py [--dry-run] [--config PATH]
"""
import argparse
import csv
import os
import re
import sys
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import yfinance as yf

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TOP = 5
BLOCK = "  - type: WeeklyMomentumStrategy"


def target_monday(today):
    """The Monday the picks are for: this week's Monday on Mon-Fri, the coming Monday on Sat/Sun."""
    return today + timedelta(days=7 - today.weekday()) if today.weekday() >= 5 else today - timedelta(days=today.weekday())


def pick(bars, monday, investment):
    """bars: {symbol: DataFrame(Open, Close) indexed by date}. Returns [(symbol, ret, weight, price, qty)], strongest first."""
    wk_a, wk_b = monday - timedelta(days=14), monday - timedelta(days=7)
    rows = []
    for sym, df in bars.items():
        df = df.dropna()
        df = df[[d.date() < monday for d in df.index]]
        a = df[[wk_a <= d.date() < wk_a + timedelta(days=7) for d in df.index]]
        b = df[[wk_b <= d.date() < wk_b + timedelta(days=7) for d in df.index]]
        if len(a) and len(b):
            rows.append((sym, b["Close"].iloc[-1] / a["Open"].iloc[0] - 1, float(df["Close"].iloc[-1])))
    if len(rows) < TOP:
        sys.exit(f"momentum_picks: only {len(rows)} symbols had data for the two weeks before {monday}")
    top = sorted(rows, key=lambda r: -r[1])[:TOP]
    pos = [max(r[1], 0) for r in top]
    tot = sum(pos)
    w = [p / tot for p in pos] if tot > 0 else [1 / TOP] * TOP
    w = w[::-1]  # reverse: the strongest pick gets the smallest weight
    return [(s, r, w[i], px, int(investment * w[i] // px)) for i, (s, r, px) in enumerate(top)]


def read_block(lines):
    start = next((i for i, l in enumerate(lines) if l.rstrip() == BLOCK), None)
    if start is None:
        sys.exit("momentum_picks: no WeeklyMomentumStrategy block in config.yml")
    end = next((i for i in range(start + 1, len(lines)) if re.match(r"(  - type:|\S)", lines[i])), len(lines))
    return start, end


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=os.path.join(ROOT, "config.yml"))
    ap.add_argument("--dry-run", action="store_true", help="print the picks, do not write config.yml")
    a = ap.parse_args()

    lines = open(a.config).read().split("\n")
    start, end = read_block(lines)
    m = next((re.match(r"\s+investment:\s*([\d.]+)", l) for l in lines[start:end] if re.match(r"\s+investment:", l)), None)
    if not m:
        sys.exit("momentum_picks: the WeeklyMomentumStrategy block has no numeric investment")
    investment = float(m.group(1))

    with open(os.path.join(ROOT, "data/momentum-weekly/nifty100.csv"), newline="") as f:
        symbols = [r["Symbol"].strip() for r in csv.DictReader(f)]
    monday = target_monday(datetime.now(ZoneInfo("Asia/Kolkata")).date())
    raw = yf.download([s + ".NS" for s in symbols], start=str(monday - timedelta(days=28)), end=str(monday),
                      interval="1d", auto_adjust=False, group_by="ticker", progress=False, threads=True)
    bars = {s: raw[s + ".NS"][["Open", "Close"]] for s in symbols if (s + ".NS") in raw.columns.get_level_values(0)}
    picks = pick(bars, monday, investment)

    for s, r, w, px, q in picks:
        print(f"{s:<12} {r*100:6.2f}%  weight {w*100:5.1f}%  price {px:9.2f}  qty {q}")
    if a.dry_run:
        return
    keep = [l for l in lines[start:end] if not re.match(r"\s+(picksWeek|stocks):", l) and not re.match(r"\s{6}[A-Za-z0-9&_-]+:\s*\d+\s*$", l)]
    while keep and not keep[-1].strip():
        keep.pop()
    new = keep + [f"    picksWeek: '{monday}'", "    stocks:"] + [f"      {s}: {q}" for s, _, _, _, q in picks]  # a 0 quantity stays listed: TopStockOptions reads all the picks
    lines[start:end] = new
    tmp = a.config + ".tmp"
    with open(tmp, "w") as f:
        f.write("\n".join(lines))
    os.replace(tmp, a.config)
    print(f"momentum_picks: wrote picksWeek {monday} and {len(picks)} stocks to {a.config}")


if __name__ == "__main__":
    main()
