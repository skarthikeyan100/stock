#!/usr/bin/env python3
"""Adds the per-strategy columns G-K and movement rows 8-12 (no strategy outcomes) to the Scenario sheet of docs/strategy-comparison.xlsx and formats the title row.
The existing cells of A-F and the Comparison sheet are not written. Needs openpyxl. Run from the repo root."""
import sys
from openpyxl import load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.worksheet.views import Selection

path = sys.argv[1] if len(sys.argv) > 1 else 'docs/strategy-comparison.xlsx'
wb = load_workbook(path)
ws = wb['Scenario']
if ws['G1'].value:
    sys.exit('Already applied; the sheet has been edited since, so nothing is written.')

HOLD = 'No buy. Hold both legs.'
NEW_ROOT = 'No re-buy of CE. PCR picks a new root.'
SKIP = 'Not reached: CE was sold at the 2× hard stop (scenario 3).'
WAIT = 'No buy: PE is already open. The next-step hedge waits until PE closes.'

headers = ['DoubledSimple', 'SimpleContinuous', 'ScaledHedged', 'ExperimentalScaled', 'Expiry-NIFTY']
# one row per scenario 1-7 (sheet rows 2-8)
rows = [
    [NEW_ROOT, NEW_ROOT, NEW_ROOT, NEW_ROOT,
     'Sell CE. Re-buy the same CE with a limit at 50.'],
    ['Buy PE, qty 130 (2× CE).', 'Buy PE, qty 65 (same as CE).',
     'Buy PE, qty 130. PE target is +15.', 'Buy PE, qty 130. PE target is +15.',
     'If PCR and order book both favour PE: sell CE, buy PE. Otherwise hold CE.'],
    ['No buy: PE is already open. Hold both legs.', 'No buy: PE is already open. Hold both legs.', WAIT, WAIT,
     'Hard stop (2×): sell CE. Buy PE once both signals favour it.'],
    ['PE target met, CE open: buy PE, qty 130 (2× CE).', 'PE target met, CE open: buy PE, qty 65 (CE qty).',
     'Buy PE, qty 195. PE target is +20.\nThe first PE (130) sells at 75, not 70.',
     'Buy PE, qty 130. PE target is +15.\nThe first PE (130) sells at 75, not 70.', SKIP],
    [HOLD, HOLD, HOLD, HOLD, SKIP],
    [HOLD, HOLD, HOLD, HOLD, SKIP],
    ['CE target met: buy CE, qty 260 (2× PE).', 'CE target met: buy CE, qty 65 (PE qty).',
     'CE target met: buy CE, qty 260 (sized from the PE fall of 30).',
     'CE target met: buy CE, qty 195 (sized from the PE fall of 30, without the first 65).', SKIP],
]

for c, h in enumerate(headers, start=7):
    ws.cell(1, c, h)
    for r, values in enumerate(rows, start=2):
        ws.cell(r, c, values[c - 7])

# market movements without a strategy outcome yet: S.No., Scenario, Description, Example
movements = [
    [8, 'Whipsaw: back at stop', 'CE fell to the stop, recovered to the original price and fell to the stop again\nPE still exists',
     'CE is bought at 50 and now at 40\nPE is bought at 60, fell to 50 and now at 60'],
    [9, 'Second target in a rally', 'CE met the target, was bought again as the new root and met the target again',
     'CE is bought at 50 and sold at 60\nCE is bought at 60 and sold at 70'],
    [10, 'Deep fall, hedge below target', 'CE is 3 stops down and PE has not met its target',
     'CE is bought at 50 and now at 20\nPE is bought at 60 and now at 69'],
    [11, 'Both losing', 'The market stayed flat: CE and PE have both lost value',
     'CE is bought at 50 and now at 35\nPE is bought at 60 and now at 45'],
    [12, 'Sharp reversal to CE target', 'CE was 2 stops down, then rallied to its target in one move\nPE hedge is caught at a loss',
     'CE is bought at 50, fell to 30 and is sold at 60\nPE is bought at 60 and sold at 70\nPE is bought at 80 and now at 40'],
]
for r, values in enumerate(movements, start=9):
    for c, v in enumerate(values, start=1):
        ws.cell(r, c, v)
LAST = 8 + len(movements)

# plain cells: only the title row is formatted; column widths are kept so the text is readable
for row in ws.iter_rows():
    for cell in row:
        cell.style = 'Normal'
for c in range(1, 12):
    cell = ws.cell(1, c)
    cell.font = Font(name='Arial', size=10, bold=True, color='FFFFFF')
    cell.fill = PatternFill('solid', fgColor='1F4E78')

# multi-line cells must wrap, or only one of their lines shows
for r in range(2, LAST + 1):
    for c in (3, 4):
        ws.cell(r, c).alignment = Alignment(wrap_text=True, vertical='top')

ws.column_dimensions.clear()
for letter, width in zip('ABCDEFGHIJK', [7, 34, 60, 60, 36, 66, 55, 55, 70, 80, 70]):
    ws.column_dimensions[letter].width = width
ws.row_dimensions.clear()
ws.freeze_panes = None
ws.sheet_view.topLeftCell = 'A1'
ws.sheet_view.selection = [Selection(activeCell='A1', sqref='A1')]

notes = [
    'Strategy columns assume: stop off (slDistance = 1000) for the first four, 10-point target / hedge distance, root quantity 65, maxInvestment not considered.',
    'Expiry-NIFTY uses a 10-point stop with a hard stop at 2×.',
    'ScaledHedged and ExperimentalScaled add 5 points of target for each extra 65 held. A cell that says so differs from the 10-point example.',
]
for i, text in enumerate(notes):
    ws.cell(LAST + 2 + i, 2, text)

wb.save(path)
