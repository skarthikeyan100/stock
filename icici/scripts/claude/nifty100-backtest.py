#!/usr/bin/env python3
"""The momentum and accumulate portfolios on the Nifty 100 stocks, on NSE daily Bhavcopy.

Momentum: on the first trading day of each week buy Rs 25,000 of the stock that rose most the previous week.
Accumulate: buy Rs 25,000 of every stock on the first day, and again each time it trades 10% below its last
buy price. Nothing is sold. Whole units (a stock priced above Rs 25,000 is not bought), no dividends,
brokerage, taxes or slippage.

Uses TODAY'S index constituents, and only the splits/bonuses listed in ACTIONS: add any others before
running another period (an overnight jump that is not listed stops the run).

Usage: nifty100-backtest.py [first-buy-date] [end-date]   (YYYY-MM-DD)
"""
import csv
import datetime as dt
import importlib.util
import io
import sys
import urllib.request
import zipfile
from collections import Counter
from pathlib import Path

spec = importlib.util.spec_from_file_location('rotation', Path(__file__).with_name('etf-rotation-backtest.py'))
rotation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rotation)

LIST_URL = 'https://nsearchives.nseindia.com/content/indices/ind_nifty100list.csv'
AMOUNT = 25000
DROP = 0.10
# (symbol, ex-date): new companies, one share of each per old share
DEMERGERS = {('VEDL', dt.date(2026, 4, 30)): ('VAML', 'VEDPOWER', 'VOGL', 'VISL')}
# (symbol, ex-date): units one old unit became
ACTIONS = {('KOTAKBANK', dt.date(2026, 1, 14)): 5, ('TRENT', dt.date(2026, 6, 4)): 1.5,
           ('TECHM', dt.date(2026, 11, 30)): 2, ('BOSCHLTD', dt.date(2026, 12, 23)): 20}


def constituents():
    path = rotation.CACHE / 'nifty100.csv'
    if not path.exists():
        request = urllib.request.Request(LIST_URL, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(request, timeout=60) as response:
            path.write_bytes(response.read())
    return [row['Symbol'] for row in csv.DictReader(io.StringIO(path.read_text()))]


def prices(symbols, start, end):
    """{day: {symbol: (open, low, close)}}; a symbol is absent on a day it did not trade."""
    rotation.CACHE.mkdir(parents=True, exist_ok=True)
    result = {}
    for offset in range((end - start).days + 1):
        day = start + dt.timedelta(days=offset)
        data = rotation.bhavcopy(day)
        if data is None:
            continue
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            rows = csv.DictReader(io.TextIOWrapper(archive.open(archive.namelist()[0]), 'utf-8'))
            result[day] = {r['TckrSymb']: (float(r['OpnPric']), float(r['LwPric']), float(r['ClsPric']))
                           for r in rows if r['TckrSymb'] in symbols and r['SctySrs'] == 'EQ'}
    return result


def factor(symbol, after, upto):
    """Units one unit held at the end of `after` has become by `upto`."""
    result = 1
    for (s, ex), units in ACTIONS.items():
        if s == symbol and after < ex <= upto:
            result *= units
    return result


def worth(symbol, bought, end, days):
    """Value at `end`'s close of one unit bought on `bought`, including demerged companies' shares."""
    value = factor(symbol, bought, end) * days[end][symbol][2]
    for (s, ex), new in DEMERGERS.items():
        if s == symbol and bought < ex <= end:
            value += sum(days[end][n][2] for n in new)
    return value


def momentum(symbols, days, first_monday, choose=max):
    """choose=min is reverse momentum: buy last week's biggest faller."""
    weeks = {}
    for day in sorted(days):
        weeks.setdefault(day - dt.timedelta(days=day.weekday()), []).append(day)
    mondays = sorted(weeks)
    end = max(days)
    buys = []   # (day, symbol, price, units)
    print('MOMENTUM\nBuy date    Stock        Prev week  Units     Price     Cost   Now value     P&L')
    for i in range(2, len(mondays)):
        if mondays[i] < first_monday:
            continue
        previous, before = weeks[mondays[i - 1]][-1], weeks[mondays[i - 2]][-1]
        day = weeks[mondays[i]][0]
        change = {s: days[previous][s][2] * factor(s, before, previous) / days[before][s][2] - 1
                  for s in symbols if all(s in days[d] for d in (previous, before, day))}
        pick = choose((s for s in change if days[day][s][0] <= AMOUNT), key=change.get)
        price = days[day][pick][0]
        quantity = int(AMOUNT // price)
        buys.append((day, pick, price, quantity))
        value = quantity * worth(pick, day, end, days)
        print(f'{day}  {pick:<12}{change[pick]:>9.2%}{quantity:>7}{price:>10.2f}{quantity * price:>9.0f}'
              f'{value:>12.0f}{value - quantity * price:>8.0f}')
    return buys


def accumulate(symbols, days, first):
    ordered = [d for d in sorted(days) if d >= first]
    buys, skipped = [], []
    for s in symbols:
        opening = days[ordered[0]].get(s, (0,))[0]
        if not 0 < opening <= AMOUNT:
            skipped.append(s)
            continue
        last_day, last_price = ordered[0], opening
        buys.append((ordered[0], s, opening, int(AMOUNT // opening)))
        for day in ordered[1:]:
            if s not in days[day]:
                continue
            trigger = last_price / factor(s, last_day, day) * (1 - DROP)
            opening, low, _ = days[day][s]
            if low <= trigger:
                last_day, last_price = day, min(opening, trigger)
                buys.append((day, s, last_price, int(AMOUNT // last_price)))
    return buys, skipped


def summary(name, buys, days):
    end = max(days)
    held = {}   # symbol: [cost, value, number of buys]
    for day, s, price, quantity in buys:
        h = held.setdefault(s, [0.0, 0.0, 0])
        h[0] += quantity * price
        h[1] += quantity * worth(s, day, end, days)
        h[2] += 1
    cost = sum(h[0] for h in held.values())
    value = sum(h[1] for h in held.values())
    winners = sum(h[1] > h[0] for h in held.values())
    ranked = sorted(held, key=lambda s: held[s][1] - held[s][0])
    print(f'\n{name} at close of {end}: {len(buys)} buys in {len(held)} stocks, invested {cost:.0f}, '
          f'value {value:.0f}, P&L {value - cost:+.0f} ({value / cost - 1:+.2%}), {winners} stocks in profit')
    print('  Stocks by number of buys:', dict(sorted(Counter(h[2] for h in held.values()).items())))
    for title, group in (('Best', ranked[::-1][:5]), ('Worst', ranked[:5])):
        print(f'  {title}: ' + ', '.join(
            f'{s} {held[s][1] - held[s][0]:+.0f} ({held[s][1] / held[s][0] - 1:+.1%})' for s in group))


def main():
    first = dt.date.fromisoformat(sys.argv[1] if len(sys.argv) > 1 else '2026-10-05')
    end = dt.date.fromisoformat(sys.argv[2] if len(sys.argv) > 2 else '2027-01-01')
    symbols = constituents()
    first_monday = first - dt.timedelta(days=first.weekday())
    days = prices(set(symbols).union(*DEMERGERS.values()), first_monday - dt.timedelta(weeks=2), end)

    ordered = sorted(days)
    for s in symbols:
        traded = [d for d in ordered if s in days[d]]
        if not traded or traded[-1] != ordered[-1]:
            sys.exit(f'{s}: no price on {ordered[-1]}')
        for before, after in zip(traded, traded[1:]):
            if abs(days[after][s][0] * factor(s, before, after) / days[before][s][2] - 1) > 0.2 and (s, after) not in DEMERGERS:
                sys.exit(f'{s}: price jump on {after}, add it to ACTIONS')

    picks = momentum(symbols, days, first_monday)
    summary('Momentum', picks, days)
    buys, skipped = accumulate(symbols, days, first)
    print('\nACCUMULATE  (not bought, not trading or above Rs 25,000 on the first day: '
          f'{", ".join(skipped) or "none"})')
    summary('Accumulate', buys, days)


if __name__ == '__main__':
    main()
