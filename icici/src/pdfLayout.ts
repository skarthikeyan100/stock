/** Small drawing helpers shared by the offer letter and the payslip. */
export const NAVY = '#1f3a5f';
export const INK = '#222222';
export const GREY = '#555555';
export const RULE = '#c9ccd1';
export const SHADE = '#f4f6f9';

export const inr = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** YYYY-MM-DD as DD/MM/YYYY. */
export const dmy = (date: string) => date.split('-').reverse().join('/');

export interface Cell { text: string; bold?: boolean; align?: 'left' | 'right'; fill?: string; color?: string }

/** One bordered table row at `y`; returns the y below it. */
export function tableRow(doc: PDFKit.PDFDocument, x: number, y: number, widths: number[], cells: Cell[], opts: { size?: number; pad?: number } = {}): number {
    const size = opts.size ?? 9.5, pad = opts.pad ?? 7;
    const height = Math.max(...cells.map((c, i) => doc.font(c.bold ? 'B' : 'R').fontSize(size).heightOfString(c.text || ' ', { width: widths[i] - 2 * pad }))) + 2 * pad;
    let cx = x;
    cells.forEach((c, i) => {
        if (c.fill) doc.rect(cx, y, widths[i], height).fill(c.fill);
        doc.rect(cx, y, widths[i], height).lineWidth(0.6).strokeColor(RULE).stroke();
        doc.font(c.bold ? 'B' : 'R').fontSize(size).fillColor(c.color ?? INK).text(c.text, cx + pad, y + pad, { width: widths[i] - 2 * pad, align: c.align ?? 'left' });
        cx += widths[i];
    });
    return y + height;
}
