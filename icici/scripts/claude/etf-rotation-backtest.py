#!/usr/bin/env python3
"""Weekly ETF momentum backtest on NSE daily Bhavcopy.

On the first trading day of each week, buy Rs 25,000 (whole units, at the open) of whichever of
NIFTYBEES / GOLDBEES / JUNIORBEES rose most in the previous week (last close vs the last close of
the week before). Nothing is sold. No brokerage, taxes or slippage.

Usage: etf-rotation-backtest.py [first-buy-date] [end-date] [reverse]   (YYYY-MM-DD)
With `reverse` it buys the one that rose least (fell most) instead.
"""
import csv
import datetime as dt
import io
import sys
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

URL = 'https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_{:%Y%m%d}_F_0000.csv.zip'
CACHE = Path.home() / '.cache' / 'bhavcopy-etf'
ETFS = ('NIFTYBEES', 'GOLDBEES', 'JUNIORBEES')
AMOUNT = 25000


def bhavcopy(day):
    """That day's zip, cached; None when NSE has no file (holiday or weekend)."""
    path = CACHE / f'{day:%Y%m%d}.zip'
    if not path.exists():
        request = urllib.request.Request(URL.format(day), headers={'User-Agent': 'Mozilla/5.0'})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                path.write_bytes(response.read())
        except urllib.error.HTTPError as error:
            if error.code != 404:
                raise
            return None
    return path.read_bytes()


def prices(start, end):
    """{day: {symbol: (open, close)}} for every trading day from start to end."""
    CACHE.mkdir(parents=True, exist_ok=True)
    result = {}
    for offset in range((end - start).days + 1):
        day = start + dt.timedelta(days=offset)
        data = bhavcopy(day)
        if data is None:
            continue
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            rows = csv.DictReader(io.TextIOWrapper(archive.open(archive.namelist()[0]), 'utf-8'))
            found = {r['TckrSymb']: (float(r['OpnPric']), float(r['ClsPric']))
                     for r in rows if r['TckrSymb'] in ETFS and r['SctySrs'] == 'EQ'}
        if len(found) != len(ETFS):
            sys.exit(f'{day}: only {sorted(found)} in the Bhavcopy')
        result[day] = found
    return result


def main():
    first = dt.date.fromisoformat(sys.argv[1] if len(sys.argv) > 1 else '2026-10-05')
    end = dt.date.fromisoformat(sys.argv[2] if len(sys.argv) > 2 else '2027-01-01')
    first_monday = first - dt.timedelta(days=first.weekday())
    days = prices(first_monday - dt.timedelta(weeks=2), end)

    weeks = {}  # Monday -> trading days of that week
    for day in sorted(days):
        weeks.setdefault(day - dt.timedelta(days=day.weekday()), []).append(day)
    mondays = sorted(weeks)

    # An overnight jump this large means a unit split, which raw Bhavcopy prices do not adjust for.
    ordered = sorted(days)
    for before, after in zip(ordered, ordered[1:]):
        for s in ETFS:
            if abs(days[after][s][0] / days[before][s][1] - 1) > 0.2:
                sys.exit(f'{s}: price jump on {after}, adjust for a split first')

    last = days[ordered[-1]]
    units = dict.fromkeys(ETFS, 0)
    alone = dict.fromkeys(ETFS, 0)   # the same weekly amount put into one ETF only
    alone_cost = dict.fromkeys(ETFS, 0.0)
    invested = 0.0
    print('Buy date    ' + ''.join(f'{s:>12}' for s in ETFS) + '  Bought       Units   Price     Cost  Invested     Value       P&L')
    for i in range(2, len(mondays)):
        if mondays[i] < first_monday:
            continue
        previous, before = weeks[mondays[i - 1]][-1], weeks[mondays[i - 2]][-1]
        change = {s: days[previous][s][1] / days[before][s][1] - 1 for s in ETFS}
        pick = (min if sys.argv[3:] == ['reverse'] else max)(ETFS, key=change.get)
        day = weeks[mondays[i]][0]
        price = days[day][pick][0]
        quantity = int(AMOUNT // price)
        units[pick] += quantity
        invested += quantity * price
        for s in ETFS:
            q = int(AMOUNT // days[day][s][0])
            alone[s] += q
            alone_cost[s] += q * days[day][s][0]
        # Value and P&L are at that week's last close.
        close = days[weeks[mondays[i]][-1]]
        value = sum(units[s] * close[s][1] for s in ETFS)
        print(f'{day}  ' + ''.join(f'{change[s]:>12.2%}' for s in ETFS)
              + f'  {pick:<11}{quantity:>7}{price:>8.2f}{quantity * price:>9.0f}{invested:>10.0f}{value:>10.0f}{value - invested:>10.0f}')

    value = sum(units[s] * last[s][1] for s in ETFS)
    print(f'\nValued at close of {ordered[-1]}')
    for s in ETFS:
        print(f'  {s:<11} {units[s]:>6} units  {units[s] * last[s][1]:>10.0f}')
    print(f'Strategy: invested {invested:.0f}, value {value:.0f}, P&L {value - invested:+.0f} ({value / invested - 1:+.2%})')
    print('Same weekly amount in one ETF only:')
    for s in ETFS:
        v = alone[s] * last[s][1]
        print(f'  {s:<11} invested {alone_cost[s]:.0f}, value {v:.0f}, P&L {v - alone_cost[s]:+.0f} ({v / alone_cost[s] - 1:+.2%})')


if __name__ == '__main__':
    main()
