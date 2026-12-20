#!/usr/bin/env python3
"""Cuts ~/work/data/backups into one backup tree per market section, so the existing backtest tools run a
section with --allDays <out>/<S>. Each run starts flat; whatever is open at the section end is marked at the last price.
Usage: python3 scripts/claude/section-split.py [srcDir] [outDir] [--hourly]
--hourly writes only the three 1-hour windows W12 (12-13), W13 (13-14), W14 (14-15) instead of S1/S2/S3/FULL."""
import csv, os, sys

ARGS = [a for a in sys.argv[1:] if not a.startswith('--')]
SRC = ARGS[0] if len(ARGS) > 0 else os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../../data/backups'))
OUT = ARGS[1] if len(ARGS) > 1 else os.path.expanduser('~/.cache/icici-sections')
SECTIONS = {'S1': ('09:15', '11:00'), 'S2': ('11:00', '13:30'), 'S3': ('13:30', '15:30'), 'FULL': ('09:15', '15:30')}
if '--hourly' in sys.argv:
    SECTIONS = {'W12': ('12:00', '13:00'), 'W13': ('13:00', '14:00'), 'W14': ('14:00', '15:00')}
FILES = {'Quote.csv': 'time', 'OptionQuote.csv': 'time', 'Pcr.csv': 'fetchedAt'}

for day in sorted(os.listdir(SRC)):
    for name, col in FILES.items():
        path = os.path.join(SRC, day, 'csv', name)
        if not os.path.exists(path):
            continue
        outs = {}
        with open(path, newline='') as f:
            header = f.readline()
            at = next(csv.reader([header])).index(col)
            for s in SECTIONS:
                d = os.path.join(OUT, s, day, 'csv')
                os.makedirs(d, exist_ok=True)
                outs[s] = open(os.path.join(d, name), 'w', newline='')
                outs[s].write(header)
            for line in f:
                hm = next(csv.reader([line]))[at][11:16]
                for s, (a, b) in SECTIONS.items():
                    if a <= hm < b:
                        outs[s].write(line)
        for o in outs.values():
            o.close()
    print(day, 'done', flush=True)
