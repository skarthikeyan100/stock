#!/usr/bin/env python3
"""Daily ETF accumulation with a pro-rata profit target, on NSE daily Bhavcopy.

At each day's close: if the holding's combined profit has reached 15% a year, pro-rated over the days
each buy has been held, sell all of it. Then buy Rs 3,000 (whole units) of each of NIFTYBEES /
GOLDBEES / JUNIORBEES. Sale proceeds pay for later buys before new money is added.
No brokerage, taxes, slippage or interest on idle cash.

Usage: etf-daily-target-backtest.py [first-buy-date] [end-date]   (YYYY-MM-DD)
"""
import datetime as dt
import importlib.util
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location('rotation', Path(__file__).with_name('etf-rotation-backtest.py'))
rotation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rotation)

AMOUNT = 3000
TARGET = 0.15   # per annum


def main():
    first = dt.date.fromisoformat(sys.argv[1] if len(sys.argv) > 1 else '2026-10-05')
    end = dt.date.fromisoformat(sys.argv[2] if len(sys.argv) > 2 else '2027-01-01')
    days = rotation.prices(first, end)
    ordered = sorted(days)
    for before, after in zip(ordered, ordered[1:]):
        for s in rotation.ETFS:
            if abs(days[after][s][0] / days[before][s][1] - 1) > 0.2:
                sys.exit(f'{s}: price jump on {after}, adjust for a split first')

    lots = []   # (buy day, symbol, price, units)
    cash = own = realised = money_days = peak = 0.0
    print('Sell date   Cycle start  Days  Invested    Value  Profit  Target')
    for i, day in enumerate(ordered):
        close = {s: days[day][s][1] for s in rotation.ETFS}
        if i:
            money_days += sum(p * q for _, _, p, q in lots) * (day - ordered[i - 1]).days
        if lots:
            cost = sum(p * q for _, _, p, q in lots)
            value = sum(q * close[s] for _, s, _, q in lots)
            target = sum(p * q * (day - d).days for d, _, p, q in lots) * TARGET / 365
            if value - cost >= target:
                print(f'{day}  {lots[0][0]}  {(day - lots[0][0]).days:>4}  {cost:>8.0f} {value:>8.0f} '
                      f'{value - cost:>7.0f} {target:>7.0f}')
                cash += value
                realised += value - cost
                lots = []
        for s in rotation.ETFS:
            quantity = int(AMOUNT // close[s])
            cost = quantity * close[s]
            added = max(0.0, cost - cash)
            own += added
            cash += added - cost
            lots.append((day, s, close[s], quantity))
        peak = max(peak, sum(p * q for _, _, p, q in lots))

    last = ordered[-1]
    cost = sum(p * q for _, _, p, q in lots)
    value = sum(q * days[last][s][1] for _, s, _, q in lots)
    target = sum(p * q * (last - d).days for d, _, p, q in lots) * TARGET / 365
    total = realised + value - cost
    print(f'\n{len(ordered)} trading days to {last}')
    print(f'Own money put in:    {own:.0f}')
    print(f'Largest holding:     {peak:.0f}')
    print(f'Booked profit:       {realised:+.0f}')
    print(f'Open holding:        cost {cost:.0f}, value {value:.0f}, P&L {value - cost:+.0f} (target {target:.0f})')
    print(f'Total P&L:           {total:+.0f} ({total / own:+.2%} on own money, '
          f'{total / money_days * 365:+.2%} a year on money while invested)')


if __name__ == '__main__':
    main()
