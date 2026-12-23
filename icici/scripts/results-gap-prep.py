#!/usr/bin/env python3
"""Morning input of ResultsGapStrategy: data/results-gap/today.json with each Nifty 100 stock's 20-day average daily range
((high-low)/open, %) and whether this is the first session after its results (an NSE board meeting on or after the last session and
before today). Yahoo daily candles (at most one request per second) and the NSE board-meetings API. Writes nothing on failure.
Usage: results-gap-prep.py"""
import json, sys, time
from datetime import date, datetime, timedelta
from pathlib import Path
import yfinance as yf
from curl_cffi import requests

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data/results-gap/today.json"
NSE = "https://www.nseindia.com"

class Throttled(requests.Session):
    last = 0.0
    def request(self, *a, **kw):
        time.sleep(max(0.0, Throttled.last + 1.1 - time.monotonic()))
        Throttled.last = time.monotonic()
        return super().request(*a, **kw)

def meetings(since, until):
    s = Throttled(impersonate="chrome")
    page = f"{NSE}/companies-listing/corporate-filings-board-meetings"
    s.get(NSE, timeout=20)
    s.get(page, timeout=20)
    r = s.get(f"{NSE}/api/corporate-board-meetings?index=equities&from_date={since:%d-%m-%Y}&to_date={until:%d-%m-%Y}",
              headers={"Referer": page, "Accept": "application/json"}, timeout=30)
    r.raise_for_status()
    data = r.json()
    return data.get("data", []) if isinstance(data, dict) else data

today = date.today()
session = Throttled(impersonate="chrome")
stocks, last_session = {}, None
for sym in (ROOT / "data/nifty100_symbols.txt").read_text().split():
    try:
        h = yf.Ticker(f"{sym}.NS", session=session).history(period="3mo", interval="1d")
    except Exception as e:
        if "RateLimit" in type(e).__name__:
            sys.exit(f"results-gap-prep: rate limited by Yahoo at {sym}")
        print(f"{sym}: {type(e).__name__}: {e}")
        continue
    h = h[[d.date() < today for d in h.index]].dropna(subset=["Open", "High", "Low"]).tail(20)
    if len(h) < 20:
        print(f"{sym}: only {len(h)} sessions, left out")
        continue
    stocks[sym] = {"range": round(float(((h.High - h.Low) / h.Open * 100).mean()), 3), "results": False}
    last_session = max(last_session or h.index[-1].date(), h.index[-1].date())
if len(stocks) < 80:
    sys.exit(f"results-gap-prep: ranges for only {len(stocks)} stocks, nothing written")

try:
    rows = meetings(last_session, today)
except Exception as e:
    sys.exit(f"results-gap-prep: NSE board meetings could not be read, nothing written: {e}")
if not rows and (today - last_session).days > 1:
    print("warning: NSE returned no meetings for the period")
words = ("financial result", "results", "quarterly", "audited", "unaudited")
for m in rows:
    sym = str(m.get("bm_symbol", "")).strip().upper()
    text = f"{m.get('bm_purpose', '')} {m.get('bm_desc', '')}".lower()
    try:
        day = datetime.strptime(str(m.get("bm_date", "")).strip(), "%d-%b-%Y").date()
    except ValueError:
        continue
    if sym in stocks and last_session <= day < today and any(w in text for w in words):
        stocks[sym]["results"] = True

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps({"date": today.isoformat(), "lastSession": last_session.isoformat(), "stocks": stocks}))
print(f"results-gap-prep: {len(stocks)} stocks, last session {last_session}, "
      f"results: {[s for s, v in stocks.items() if v['results']]} ({len(rows)} board meetings read) -> {OUT}")
