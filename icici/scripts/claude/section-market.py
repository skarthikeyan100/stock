#!/usr/bin/env python3
"""NIFTY character per day and section from 1-minute closes: range, 1-minute move std dev, and reversals
(swings of at least SWING points that turn the other way). Usage: python3 scripts/claude/section-market.py"""
import csv, os, statistics

ROOT = os.path.expanduser('~/.cache/icici-sections')
SWING = 20

def reversals(prices):
    n, direction, hi, lo = 0, 0, prices[0], prices[0]
    for p in prices:
        hi, lo = max(hi, p), min(lo, p)
        if direction >= 0 and hi - p >= SWING:
            n += direction == 1
            direction, hi, lo = -1, p, p
        elif direction <= 0 and p - lo >= SWING:
            n += direction == -1
            direction, hi, lo = 1, p, p
    return n

print('section day    first last   range  sd1m  reversals reversals/h')
for s in ('S1', 'S2', 'S3'):
    rows = []
    for day in sorted(os.listdir(os.path.join(ROOT, s))):
        t = sorted((int(r['ltt']), float(r['ltp']), r['time'][11:16]) for r in csv.DictReader(open(f'{ROOT}/{s}/{day}/csv/Quote.csv')) if r['index'] == 'NIFTY')
        closes = list({hm: p for _, p, hm in t}.values())
        prices = [p for _, p, _ in t]
        rng, sd, rev = max(prices) - min(prices), statistics.pstdev([b - a for a, b in zip(closes, closes[1:])]), reversals(prices)
        hours = (t[-1][0] - t[0][0]) / 3600
        rows.append((rng, sd, rev / hours))
        print(f'{s:7} {day} {t[0][2]} {t[-1][2]} {rng:6.1f} {sd:5.1f} {rev:9d} {rev/hours:11.1f}')
    print(f'{s:7} MEAN                {statistics.mean(r[0] for r in rows):6.1f} {statistics.mean(r[1] for r in rows):5.1f} {"":9} {statistics.mean(r[2] for r in rows):11.1f}')
