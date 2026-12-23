#!/usr/bin/env python3
"""Download a stock's Yahoo history once and keep it. At most one HTTP request per second.
Usage: yahoo-stock-download.py SYMBOL... [--refresh]   (NSE symbols, e.g. TCS)
Files: ~/tools/data/yahoo/<SYMBOL>/{5m,1h,results_dates}.csv; an existing file is not fetched again."""
import sys, time
from pathlib import Path
import yfinance as yf
from curl_cffi import requests

class Throttled(requests.Session):
    last = 0.0
    def request(self, *a, **kw):
        time.sleep(max(0.0, Throttled.last + 1.1 - time.monotonic()))
        Throttled.last = time.monotonic()
        return super().request(*a, **kw)

session = Throttled(impersonate="chrome")
refresh = "--refresh" in sys.argv
for sym in [a.upper() for a in sys.argv[1:] if not a.startswith("--")]:
    out = Path.home() / "tools/data/yahoo" / sym
    out.mkdir(parents=True, exist_ok=True)
    t = yf.Ticker(f"{sym}.NS", session=session)
    for name, fetch in [
        ("5m", lambda: t.history(period="60d", interval="5m")),
        ("1h", lambda: t.history(period="730d", interval="1h")),
        ("results_dates", lambda: t.get_earnings_dates(limit=24)),
    ]:
        f = out / f"{name}.csv"
        if f.exists() and not refresh:
            print(f"{sym} {name}: kept {f}")
            continue
        try:
            df = fetch()
        except Exception as e:
            if "RateLimit" in type(e).__name__:
                sys.exit(f"{sym} {name}: rate limited by Yahoo, stopping: {e}")
            print(f"{sym} {name}: FAILED {type(e).__name__}: {e}")
            continue
        if df is None or df.empty:
            print(f"{sym} {name}: NO DATA, nothing saved")
            continue
        df.to_csv(f)
        print(f"{sym} {name}: {len(df)} rows, {df.index.min()} to {df.index.max()} -> {f}")
