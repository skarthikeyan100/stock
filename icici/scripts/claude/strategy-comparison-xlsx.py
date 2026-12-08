"""Writes docs/strategy-comparison.xlsx (behaviour table as of 2026-12-08; text only, edit ROWS and re-run)."""
from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

HEAD = ["", "DoubledSimple at 20/20", "SimpleContinuous\n(target 20 / stop 20)", "ScaledHedged\n(target 15 / stop 50)",
        "ExperimentalScaled\n(target 10 / stop 50)", "Expiry-NIFTY", "HighLow"]
SAME = "PCR picks the side, once; the chain follows from there"
ROWS = [
    ["Entry", SAME, SAME,
     "PCR picks the side; one CE and one PE contract are then fixed for the cycle",
     "Same as ScaledHedged",
     "PCR and order-book surplus must agree", "Two-candle breakout"],
    ["While the leg is losing (before the stop)", "Stop is reached first, so no hedge while the leg is open", "Stop is reached first, so no hedge while the leg is open",
     "Buys the opposite side at each further 15 points down, if that side is free", "Buys the opposite side once, at 10 points down, if that side is free", "", ""],
    ["At the stop", "Sells at once", "Sells at once",
     "Sells at once. Stop is 50 for 65 qty, 15 less for each extra 65, never below 15",
     "Sells at once. Stop is 50 for 65 qty, 10 less for each extra 65, never below 10",
     "Sells only if both signals favour the other side; otherwise holds, with a hard stop at 2×", "Sells"],
    ["After a stop", "Buys the opposite side at once", "Buys the opposite side at once",
     "Buys nothing if the leg was already hedged; otherwise buys the opposite side", "Same as ScaledHedged",
     "Buys the opposite side once both signals agree", "Waits for a new candle signal"],
    ["Size after a loss", "Doubles", "Same quantity",
     "65 + (points down ÷ 15) × 65, whole lots, capped by max investment",
     "65 + (points down ÷ 10) × 65; if that side last closed in profit, without the first 65",
     "Same investment budget", "Same fixed quantity"],
    ["After a target", "Buys the same side again", 
     "Buys the same side again. If another leg is open, instead buys the side opposite that leg at once, in its quantity",
     "If another leg is open, buys nothing until that leg's next step. Otherwise re-buys the same side at 65",
     "Re-buys the same side at once, sized from the opposite open leg's fall (at least 65)",
     "Re-buys the same contract at the original price", "Waits for a new candle signal"],
    ["Target distance", "20", "20", "15, plus 5 for each extra 65 held", "10, plus 5 for each extra 65 held", "", ""],
]
NOTES = [
    "Target / stop values are the config.yml settings on 2026-12-08; behaviour changes if they change.",
    "In SimpleContinuous, ScaledHedged and ExperimentalScaled, a first order that hits target before any hedge is not re-bought; PCR selection starts again.",
    "Blank cells were not part of the original Expiry-NIFTY / HighLow comparison.",
]

wb = Workbook(); ws = wb.active; ws.title = "Comparison"
side = Side(style="thin", color="999999")
for r, row in enumerate([HEAD] + ROWS, 1):
    for c, v in enumerate(row, 1):
        cell = ws.cell(r, c, v)
        cell.font = Font(name="Arial", size=10, bold=r == 1 or c == 1, color="FFFFFF" if r == 1 else "000000")
        cell.alignment = Alignment(wrap_text=True, vertical="top")
        cell.border = Border(left=side, right=side, top=side, bottom=side)
        if r == 1: cell.fill = PatternFill("solid", fgColor="1F4E78")
for i, n in enumerate(NOTES, len(ROWS) + 3):
    ws.cell(i, 1, n).font = Font(name="Arial", size=9, italic=True)
for col, w in zip("ABCDEFG", [20, 26, 28, 30, 30, 28, 20]):
    ws.column_dimensions[col].width = w
ws.freeze_panes = "B2"
ws.page_setup.orientation = "landscape"; ws.page_setup.fitToHeight = 0; ws.sheet_properties.pageSetUpPr.fitToPage = True
wb.save("docs/strategy-comparison.xlsx")
