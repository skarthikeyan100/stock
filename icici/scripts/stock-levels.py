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
LOW_BAND = (50, 150)   # closing price range of the first table, both ends included
MAX_CLOSE = 1000      # highest closing price of the second table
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
    columns = [('Stock', ''), ('Close', ''), ('Value (₹ cr)', '')] + [
        (k.upper() if k != 'pivot' else 'Pivot', 'p' if k == 'pivot' else k[0]) for k in LEVELS]
    head = ''.join(f'<th scope="col" class="{c}">{h}</th>' for h, c in columns)
    body = ''.join(
        f'<tr><th scope="row">{html.escape(s["symbol"])}</th>'
        + ''.join(f'<td class="{c}">{s[k]:,.2f}</td>' for k, (_, c) in zip(('close', 'value_cr', *LEVELS), columns[1:]))
        + '</tr>'
        for s in stocks)
    return (f'<section class="card"><h2>{title}</h2><div class="scroll"><table>'
            f'<thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div></section>')


def page(day, stocks):
    low = [s for s in stocks if LOW_BAND[0] <= s['close'] <= LOW_BAND[1]]
    capped = [s for s in stocks if s['close'] <= MAX_CLOSE]
    return f'''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Support, resistance and pivot levels of NSE stocks from end-of-day data.">
<meta name="data-date" content="{day.isoformat()}">
<title>Stock levels - Nivedha Tech</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
:root {{ color-scheme: light dark;
  --bg: #f3f5fb; --card: #fff; --text: #1c2333; --muted: #5c667c; --line: #e3e7f0; --head: #2f3b8f;
  --s: #e3f6e9; --s-head: #17794a; --p: #fff2cc; --p-head: #9a6700; --r: #fde7e7; --r-head: #b3353b; }}
@media (prefers-color-scheme: dark) {{ :root {{
  --bg: #0f1320; --card: #181e2f; --text: #e6e9f2; --muted: #9aa3b8; --line: #2a3147; --head: #3a46a0;
  --s: #14301f; --s-head: #1d6b45; --p: #35290c; --p-head: #7d5708; --r: #381a1d; --r-head: #8f2f35; }} }}
* {{ box-sizing: border-box; }}
body {{ margin: 0; font: 15px/1.55 system-ui, sans-serif; background: var(--bg); color: var(--text); }}
.wrap {{ max-width: 1100px; margin: 0 auto; padding: 0 16px; }}
header {{ background: linear-gradient(120deg, #2f3b8f, #6a3fb5 55%, #b5458f); color: #fff; padding: 20px 0 28px; }}
header a {{ color: #fff; text-decoration: none; font-weight: 600; }}
h1 {{ font-size: 1.7rem; margin: 18px 0 8px; }}
.date {{ display: inline-block; background: #ffffff2e; border-radius: 99px; padding: 3px 14px; }}
.card {{ background: var(--card); border-radius: 12px; box-shadow: 0 2px 10px #0000001a; padding: 16px; margin: 20px 0; }}
h2 {{ font-size: 1.15rem; margin: 0 0 12px; }}
.scroll {{ overflow-x: auto; }}
table {{ border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; white-space: nowrap; }}
th, td {{ padding: 9px 7px; text-align: right; border-bottom: 1px solid var(--line); }}
tr > :first-child {{ text-align: left; position: sticky; left: 0; background: var(--card); }}
thead th, thead th:first-child {{ background: var(--head); color: #fff; }}
thead th.s {{ background: var(--s-head); }}
thead th.p {{ background: var(--p-head); }}
thead th.r {{ background: var(--r-head); }}
td.s {{ background: var(--s); }}
td.p {{ background: var(--p); font-weight: 700; }}
td.r {{ background: var(--r); }}
.legend {{ display: flex; flex-wrap: wrap; gap: 16px; margin-top: 20px; color: var(--muted); }}
.legend span::before {{ content: ''; display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 6px; }}
.ls::before {{ background: var(--s-head); }}
.lp::before {{ background: var(--p-head); }}
.lr::before {{ background: var(--r-head); }}
footer {{ color: var(--muted); font-size: .85rem; border-top: 1px solid var(--line); padding: 16px 0 24px; }}
</style>
</head>
<body>
<header><div class="wrap">
<a href="/">Nivedha Tech</a>
<h1>Support and resistance levels</h1>
<span class="date">NSE end-of-day data of {day:%d %b %Y}</span>
</div></header>
<main class="wrap">
<div class="legend"><span class="ls">Support (S1 to S3)</span><span class="lp">Pivot</span><span class="lr">Resistance (R1 to R3)</span></div>
{table(f'Closing ₹{LOW_BAND[0]} to ₹{LOW_BAND[1]}', low[:3])}
{table(f'Closing up to ₹{MAX_CLOSE:,}', capped[:3])}
<section class="card">
<h2>Method</h2>
<p>Each table lists the three equity shares (NSE EQ series), within its closing price range, with the highest traded value (Value column) that day. This is a mechanical rule, not a selection of stocks.</p>
<p>With H, L and C as the day's high, low and close: Pivot = (H + L + C) / 3; R1 = 2 × Pivot − L; S1 = 2 × Pivot − H; R2 = Pivot + (H − L); S2 = Pivot − (H − L); R3 = H + 2 × (Pivot − L); S3 = L − 2 × (H − Pivot).</p>
</section>
</main>
<footer><div class="wrap">These are calculated figures for information only. They are not investment advice or a recommendation on any security.</div></footer>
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
