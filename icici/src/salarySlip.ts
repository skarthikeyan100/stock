/**
 * Salary slip PDFs. The layout is to be finalised later: for now a slip is the company letterhead with the title, the employee's name and the
 * month, and no amounts. Signed like every PDF this system issues (src/pdfSigning.ts). Made by `npm run salary-slips` (src/tools/makeSalarySlips.ts).
 */
import * as path from 'path';
import { TEMPLATE_DIR, newSignableDoc, signDoc } from './pdfSigning';
import { SALARY_SLIP_BUCKET, deleteFile, savePdf } from './employeeFiles';
import { salaries, validMonth, SalaryRecord } from './salary';
import { getUser } from './user';

const NAVY = '#1f3a5f';
const monthLabel = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export async function buildSalarySlipPdf(employee: { name: string; username?: string }, month: string, date: string): Promise<Buffer> {
    const title = `Salary Slip - ${monthLabel(month)}`;
    const sd = newSignableDoc(`${title} - Nivedha Tech`, date);
    const doc = sd.doc;
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    doc.rect(0, 0, doc.page.width, 70).fill(NAVY);
    doc.image(path.join(TEMPLATE_DIR, 'logo.png'), left, 20, { width: 28, height: 28 });
    doc.fillColor('#ffffff').font('B').fontSize(17).text('Nivedha Tech', left + 38, 26, { lineBreak: false });
    doc.fillColor(NAVY).font('B').fontSize(16).text(title, left, 100, { width });
    doc.fillColor('#222222').font('R').fontSize(10).text(`${employee.name}${employee.username ? ` (${employee.username})` : ''}`, left, doc.y + 8, { width });
    return (await signDoc(sd, `${title}: any later change invalidates this signature`)).pdf;
}

export interface SlipRun { generated: Array<{ user: string; filename: string }>; skipped: Array<{ user: string; reason: string }> }

/** Makes (or remakes) the slip of every PAID salary of a month, or of one employee's. */
export async function generateSalarySlips(month: string, onlyUser?: string): Promise<SlipRun> {
    if (!validMonth(month)) throw new Error('month must be YYYY-MM');
    const rows = (await salaries().find({ month, ...(onlyUser ? { user: onlyUser } : {}) }).toArray()) as SalaryRecord[];
    const out: SlipRun = { generated: [], skipped: [] };
    for (const r of rows) {
        if (r.status !== 'paid') { out.skipped.push({ user: r.user, reason: 'not marked paid' }); continue; }
        const user = await getUser(r.user);
        if (!user) { out.skipped.push({ user: r.user, reason: 'no such employee' }); continue; }
        const filename = `salary-slip-${user.username ?? 'employee'}-${month}.pdf`;
        const fileId = await savePdf(SALARY_SLIP_BUCKET, filename, await buildSalarySlipPdf(user, month, r.paidOn as string));
        await salaries().updateOne({ _id: r._id }, { $set: { slipFileId: fileId, slipGeneratedAt: new Date() } });
        await deleteFile(SALARY_SLIP_BUCKET, r.slipFileId);
        out.generated.push({ user: r.user, filename });
    }
    return out;
}
