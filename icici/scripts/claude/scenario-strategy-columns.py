#!/usr/bin/env python3
"""Adds the per-strategy columns G-K and movement rows 8-12 (no strategy outcomes) to the Scenario sheet of docs/strategy-comparison.xlsx and formats the title row.
The existing cells of A-F and the Comparison sheet are not written. Needs openpyxl. Run from the repo root."""
import sys
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.worksheet.views import Selection

path = sys.argv[1] if len(sys.argv) > 1 else 'docs/strategy-comparison.xlsx'
wb = load_workbook(path)
ws = wb['Scenario']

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
     'Buy PE, qty 195. PE target is +20.\nThe first PE (130) sells at 65, not 60.',
     'Buy PE, qty 130. PE target is +15.\nThe first PE (130) sells at 65, not 60.', SKIP],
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
    [8, 'Whipsaw', 'CE swings repeatedly between the entry and the first stop',
     'CE is bought at 50, falls to 40, back to 50, again to 40, back to 50'],
    [9, 'Straight rally', 'CE rises through several targets without a pullback',
     'CE is bought at 50 and moves to 60, 70, 80'],
    [10, 'Slow fall, hedge never meets target', 'CE falls steadily and PE does not gain enough to meet its target',
     'CE is bought at 50, now at 20\n PE is bought at 50, stays between 45 and 55'],
    [11, 'Sideways decay', 'The market stays flat and both CE and PE lose value',
     'CE is bought at 50, now at 30\n PE is bought at 50, now at 35'],
    [12, 'Fall and sharp reversal', 'CE falls two stops and then rallies past its target in one move',
     'CE is bought at 50, falls to 30, then rises to 60'],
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
