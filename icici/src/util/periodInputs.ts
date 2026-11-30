// Date-only inputs (YYYY-MM-DD) are IST calendar days: [start 00:00 IST, end+1 day 00:00 IST). A full timestamp is used
// as given (end exclusive). Back-to-back periods that share a boundary therefore never double-count a trade.
export function periodFromInputs(periodStart: unknown, periodEnd: unknown): { start: Date; end: Date } {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
    const startStr = String(periodStart ?? '');
    const endStr = String(periodEnd ?? '');
    const start = dateOnly.test(startStr) ? new Date(`${startStr}T00:00:00+05:30`) : new Date(startStr);
    let end = dateOnly.test(endStr) ? new Date(`${endStr}T00:00:00+05:30`) : new Date(endStr);
    if (dateOnly.test(endStr)) end = new Date(end.getTime() + 24 * 60 * 60 * 1000);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new Error('periodStart/periodEnd must be valid dates');
    if (!(start.getTime() < end.getTime())) throw new Error('periodStart must be before periodEnd');
    return { start, end };
}
