#!/usr/bin/env python3
"""Dip-buying ETF backtest on NSE daily Bhavcopy.

Buy Rs 25,000 (whole units) of each of NIFTYBEES / GOLDBEES / JUNIORBEES at the open of the first day,
then another Rs 25,000 of an ETF each time it trades 10% below its last buy price (filled like a
resting limit order: at that level, or at the open if it opens lower). Nothing is sold. No brokerage,
taxes or slippage.

Usage: etf-dip-buy-backtest.py [first-buy-date] [end-date]   (YYYY-MM-DD)
"""
import csv
import datetime as dt
import importlib.util
import io
import sys
import zipfile
from pathlib import Path

spec = importlib.util.spec_from_file_location('rotation', Path(__file__).with_name('etf-rotation-backtest.py'))
rotation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rotation)

DROP = 0.10


def main():
    first = dt.date.fromisoformat(sys.argv[1] if len(sys.argv) > 1 else '2026-10-05')
    end = dt.date.fromisoformat(sys.argv[2] if len(sys.argv) > 2 else '2027-01-01')
    days = rotation.prices(first, end)
    lows = {}
    for day in days:
        with zipfile.ZipFile(io.BytesIO(rotation.bhavcopy(day))) as archive:
            rows = csv.DictReader(io.TextIOWrapper(archive.open(archive.namelist()[0]), 'utf-8'))
            lows[day] = {r['TckrSymb']: float(r['LwPric'])
                         for r in rows if r['TckrSymb'] in rotation.ETFS and r['SctySrs'] == 'EQ'}
    ordered = sorted(days)
    total_cost = total_value = 0.0
    for s in rotation.ETFS:
        for before, after in zip(ordered, ordered[1:]):
            if abs(days[after][s][0] / days[before][s][1] - 1) > 0.2:
                sys.exit(f'{s}: price jump on {after}, adjust for a split first')
        buys = []   # (day, price, units)
        for day in ordered:
            opening = days[day][s][0]
            if not buys:
                buys.append((day, opening, int(rotation.AMOUNT // opening)))
                continue
            trigger = buys[-1][1] * (1 - DROP)
            if lows[day][s] <= trigger:
                price = min(opening, trigger)
                buys.append((day, price, int(rotation.AMOUNT // price)))
        cost = sum(p * q for _, p, q in buys)
        value = sum(q for _, _, q in buys) * days[ordered[-1]][s][1]
        total_cost += cost
        total_value += value
        lowest = min(ordered, key=lambda d: lows[d][s])
        print(f'{s}: {len(buys)} buy(s); lowest {lows[lowest][s]:.2f} on {lowest} '
              f'({lows[lowest][s] / buys[0][1] - 1:+.2%} from first buy)')
        for day, price, quantity in buys:
            print(f'  {day}  {quantity} units at {price:.2f} = {price * quantity:.0f}')
        print(f'  invested {cost:.0f}, value {value:.0f}, P&L {value - cost:+.0f} ({value / cost - 1:+.2%})')
    print(f'\nTotal at close of {ordered[-1]}: invested {total_cost:.0f}, value {total_value:.0f}, '
          f'P&L {total_value - total_cost:+.0f} ({total_value / total_cost - 1:+.2%})')


if __name__ == '__main__':
    main()
