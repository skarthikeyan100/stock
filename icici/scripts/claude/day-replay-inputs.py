#!/usr/bin/env python3
"""Builds the csvDir of doubled-day-replay.js for one day: Quote.csv, the NIFTY rows of OptionQuote.csv and
Pcr.csv from the day's `getOptionChainPCR NIFTY ... window=300` log lines. The backup must hold one NIFTY expiry.

usage: python3 -I scripts/claude/day-replay-inputs.py YYYY-MM-DD <backup csv dir> <out dir>
"""
import os
import re
import shutil
import sys

day, src, out = sys.argv[1:]
os.makedirs(out, exist_ok=True)
shutil.copy(os.path.join(src, 'Quote.csv'), out)
with open(os.path.join(src, 'OptionQuote.csv')) as f, open(os.path.join(out, 'OptionQuote.csv'), 'w') as o:
    o.write(next(f))
    for line in f:
        if ',"NIFTY",' in line:
            o.write(line)
seen = set()
with open(f'logs/orchestrator-{day}.log', errors='ignore') as f, open(os.path.join(out, 'Pcr.csv'), 'w') as o:
    o.write('index,pcr,fetchedAt\n')
    for line in f:
        if 'getOptionChainPCR NIFTY' not in line or 'window=300' not in line or line in seen:
            continue
        seen.add(line)
        value = re.search(r'pcr=([0-9.]+)', line)
        if value:
            o.write(f'NIFTY,{value[1]},{day} {line[1:9]}\n')
print(f'{out}: {len(seen)} PCR readings')
