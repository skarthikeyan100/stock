#!/usr/bin/env python3
"""Cuts ~/later/data/backups into one backup tree per market section, so the existing backtest tools run a
section with --allDays <out>/<S>. Each run starts flat; whatever is open at the section end is marked at the last price.
Usage: python3 scripts/claude/section-split.py [srcDir] [outDir]"""
import csv, os, sys

SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser('~/later/data/backups')
OUT = sys.argv[2] if len(sys.argv) > 2 else os.path.expanduser('~/.cache/icici-sections')
SECTIONS = {'S1': ('09:15', '11:00'), 'S2': ('11:00', '13:30'), 'S3': ('13:30', '15:30'), 'FULL': ('09:15', '15:30')}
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
