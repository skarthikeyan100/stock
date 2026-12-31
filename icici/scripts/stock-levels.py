#!/usr/bin/env python3
"""Support and resistance levels from the NSE cash-market Bhavcopy, as a static page.

Writes data/stocks-site/stocks/levels/index.html (published by scripts/stock-levels.sh) and
data/stocks-site/support-resistance.csv (all stocks, kept locally).
"""
import csv
import datetime as dt
import html
import io
import re
import sys
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from zoneinfo import ZoneInfo

URL = 'https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_{:%Y%m%d}_F_0000.csv.zip'
SITE = Path(__file__).resolve().parent.parent / 'data' / 'stocks-site'
PAGE = SITE / 'stocks' / 'levels' / 'index.html'
PRICE_LIMIT = 150
LEVELS = ('s3', 's2', 's1', 'pivot', 'r1', 'r2', 'r3')


def download(today):
    """The newest Bhavcopy of the last 10 days. Only a 404 (holiday, or not out yet) moves to an older day."""
    for back in range(11):
        day = today - dt.timedelta(days=back)
        request = urllib.request.Request(URL.format(day), headers={'User-Agent': 'Mozilla/5.0'})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return day, response.read()
        except urllib.error.HTTPError as error:
            if error.code != 404:
                raise
    sys.exit('No Bhavcopy found in the last 10 days')


def levels(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        rows = list(csv.DictReader(io.TextIOWrapper(archive.open(archive.namelist()[0]), 'utf-8')))
    stocks = []
    for row in rows:
        # Equity shares only: EQ series with an INE ISIN (drops ETFs and mutual fund units).
        if row['SctySrs'] != 'EQ' or not row['ISIN'].startswith('INE'):
            continue
        high, low, close = float(row['HghPric']), float(row['LwPric']), float(row['ClsPric'])
        pivot = (high + low + close) / 3
        stocks.append({
            'symbol': row['TckrSymb'], 'close': close,
            'volume': int(row['TtlTradgVol']), 'value_cr': float(row['TtlTrfVal']) / 1e7,
            's3': low - 2 * (high - pivot), 's2': pivot - (high - low), 's1': 2 * pivot - high, 'pivot': pivot,
            'r1': 2 * pivot - low, 'r2': pivot + (high - low), 'r3': high + 2 * (pivot - low),
        })
    stocks.sort(key=lambda s: -s['value_cr'])
    return stocks


def table(title, stocks):
    head = ''.join(f'<th>{h}</th>' for h in ('Stock', 'Close', 'Value (₹ cr)', 'S3', 'S2', 'S1', 'Pivot', 'R1', 'R2', 'R3'))
    body = ''.join(
        f'<tr><th>{html.escape(s["symbol"])}</th>'
        + ''.join(f'<td>{s[k]:,.2f}</td>' for k in ('close', 'value_cr', *LEVELS))
        + '</tr>'
        for s in stocks)
    return f'<h2>{title}</h2><div class="scroll"><table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>'


def page(day, stocks):
    under = [s for s in stocks if s['close'] < PRICE_LIMIT]
    return f'''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="data-date" content="{day.isoformat()}">
<title>Stock levels - Nivedha Tech</title>
<style>
:root {{ color-scheme: light dark; --line: #8884; --bg: Canvas; }}
body {{ font: 15px/1.5 system-ui, sans-serif; max-width: 1100px; margin: 0 auto; padding: 16px; }}
h1 {{ font-size: 1.4rem; margin: 0; }}
h2 {{ font-size: 1.1rem; margin: 28px 0 8px; }}
.scroll {{ overflow-x: auto; }}
table {{ border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; white-space: nowrap; }}
th, td {{ padding: 6px 7px; border-bottom: 1px solid var(--line); text-align: right; }}
tr > :first-child {{ text-align: left; position: sticky; left: 0; background: var(--bg); }}
.note {{ opacity: .75; font-size: .9rem; }}
</style>
</head>
<body>
<h1>Support and resistance levels</h1>
<p>NSE end-of-day data of {day:%d %b %Y}.</p>
{table(f'Closing under ₹{PRICE_LIMIT}', under[:3])}
{table('All prices', stocks[:3])}
<h2>Method</h2>
<p class="note">Each table lists the three equity shares (NSE EQ series) with the highest traded value (Value column) that day. This is a mechanical rule, not a selection of stocks.</p>
<p class="note">With H, L and C as the day's high, low and close: Pivot = (H + L + C) / 3; R1 = 2 × Pivot − L; S1 = 2 × Pivot − H; R2 = Pivot + (H − L); S2 = Pivot − (H − L); R3 = H + 2 × (Pivot − L); S3 = L − 2 × (H − Pivot).</p>
<p class="note">These are calculated figures for information only. They are not investment advice or a recommendation on any security.</p>
</body>
</html>
'''


def main():
    today = dt.datetime.now(ZoneInfo('Asia/Kolkata')).date()
    day, data = download(today)
    if PAGE.exists():
        previous = re.search(r'name="data-date" content="([\d-]+)"', PAGE.read_text())
        if previous and dt.date.fromisoformat(previous[1]) > day:
            sys.exit(f'Newest file found is {day}, older than the page ({previous[1]}); page left as it is')
    stocks = levels(data)
    if len(stocks) < 1000:
        sys.exit(f'Only {len(stocks)} stocks in the {day} file; page left as it is')
    PAGE.parent.mkdir(parents=True, exist_ok=True)
    PAGE.write_text(page(day, stocks))
    with open(SITE / 'support-resistance.csv', 'w', newline='') as out:
        writer = csv.DictWriter(out, fieldnames=stocks[0].keys())
        writer.writeheader()
        writer.writerows({k: round(v, 2) if isinstance(v, float) else v for k, v in s.items()} for s in stocks)
    print(f'Levels of {day} for {len(stocks)} stocks')
    if day != today:
        print(f"No file for today ({today}) yet or a holiday: the page shows {day}. If NSE has not published, run again later.")


if __name__ == '__main__':
    main()
