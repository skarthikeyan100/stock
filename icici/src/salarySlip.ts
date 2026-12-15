/**
 * The payslip PDF (the owner's template, 2026-11-30): one A4 page, signed like every PDF this system issues. Made when a salary is released
 * (src/salary.ts); `npm run salary-slips` remakes a month's slips from the stored records (src/tools/makeSalarySlips.ts).
 */
import { newSignableDoc, signDoc } from './pdfSigning';
import { SALARY_SLIP_BUCKET, deleteFile, savePdf } from './employeeFiles';
import { EMPLOYER } from './employer';
import { amountInWords } from './util/amountInWords';
import { Cell, INK, NAVY, GREY, SHADE, dmy, inr, tableRow } from './pdfLayout';
import Mongo from './tools/mongo';
import type { SalaryRecord } from './salary';
import type { User } from './user';

export interface SlipDetails { name: string; username?: string; employeeId?: string; designation?: string; city?: string; dateOfJoining?: string; bankAccount: string; idNumber: string }

const masked = (v: unknown): string => { const s = String(v ?? '').replace(/\s+/g, ''); return s.length > 4 ? 'X'.repeat(s.length - 4) + s.slice(-4) : '-'; };

/** What a slip says about the employee, taken at release: account and PAN (else Aadhaar) show their last 4 characters only. */
export function slipDetails(u: User): SlipDetails {
    return {
        name: u.legalName || u.name, username: u.username, employeeId: u.employeeId, designation: u.designation, city: u.city, dateOfJoining: u.dateOfJoining,
        bankAccount: masked(u.bankAccountNumber), idNumber: masked(u.panNumber || u.aadharNumber),
    };
}

const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export async function buildSalarySlipPdf(r: SalaryRecord): Promise<Buffer> {
    const d = r.details as SlipDetails;
    const title = `PAYSLIP FOR THE MONTH OF ${monthName(r.month).toUpperCase()}`;
    const sd = newSignableDoc(`${title} - ${EMPLOYER.name}`, r.paidOn);
    const doc = sd.doc;
    const boxLeft = 58, boxWidth = doc.page.width - 2 * boxLeft;
    const left = boxLeft + 16, width = boxWidth - 32;

    doc.font('B').fontSize(16).fillColor(NAVY).text(EMPLOYER.name, left, 78, { width, align: 'center' });
    doc.font('R').fontSize(9).fillColor(GREY).text(`Email: ${EMPLOYER.email} | Phone: ${EMPLOYER.phone}`, left, doc.y + 4, { width, align: 'center' });
    let y = doc.y + 12;
    doc.moveTo(left, y).lineTo(left + width, y).lineWidth(1.6).strokeColor(NAVY).stroke();
    y += 13;
    doc.rect(left, y, width, 24).fill(NAVY);
    doc.font('B').fontSize(10.5).fillColor('#ffffff').text(title, left, y + 7, { width, align: 'center' });
    y += 36;

    const info = [width * 0.22, width * 0.28, width * 0.22, width * 0.28];
    const label = (text: string): Cell => ({ text, bold: true, fill: SHADE });
    const row = (a: string, b: string, c: string, e: string) => { y = tableRow(doc, left, y, info, [label(a), { text: b }, label(c), { text: e }], { size: 9 }); };
    row('Employee Name', d.name, 'Employee ID', d.employeeId ?? '-');
    row('Designation', `${d.designation ?? '-'} (Remote)`, 'Work Location', d.city ?? 'Remote');
    row('Date of Joining', d.dateOfJoining ? dmy(d.dateOfJoining) : '-', 'Pay Date', dmy(r.paidOn));
    row('Paid Days / Total Days', `${r.paidDays} / ${r.totalDays}`, 'Payment Mode & Ref', r.paymentRef ? `${r.paymentMode} / ${r.paymentRef}` : r.paymentMode);
    row('Bank Account No.', d.bankAccount, 'PAN / Aadhaar (Last 4)', d.idNumber);
    y += 14;

    const pay = [width * 0.35, width * 0.15, width * 0.35, width * 0.15];
    const money = (a: string, b: string, c: string, e: string, kind: 'head' | 'line' | 'total') => {
        const cell = (text: string, align: 'left' | 'right'): Cell => ({ text, align, bold: kind !== 'line', fill: kind === 'line' ? undefined : SHADE, color: kind === 'head' ? NAVY : INK });
        y = tableRow(doc, left, y, pay, [cell(a, 'left'), cell(b, 'right'), cell(c, 'left'), cell(e, 'right')], { size: 9 });
    };
    money('Earnings', 'Amount (₹)', 'Deductions', 'Amount (₹)', 'head');
    money('Basic Pay (TN Zone A Minimum)', inr(r.earnings.basic), 'Employee Provident Fund (EPF)*', inr(r.deductions.epf), 'line');
    money('Variable Dearness Allowance (VDA)', inr(r.earnings.vda), 'ESIC Contribution*', inr(r.deductions.esic), 'line');
    money('Internet / WFH Allowance', inr(r.earnings.internetAllowance), 'Professional Tax (PT)**', inr(r.deductions.professionalTax), 'line');
    money('Performance Variable / Bonus', inr(r.earnings.bonus), 'Other Deductions / Loss of Pay', inr(r.deductions.otherDeductions), 'line');
    money('Gross Earnings (A)', inr(r.gross), 'Total Deductions (B)', inr(r.totalDeductions), 'total');
    y += 14;

    doc.rect(left, y, width, 52).fill(SHADE);
    doc.rect(left, y, width, 52).lineWidth(1).strokeColor(NAVY).stroke();
    doc.font('B').fontSize(12.5).fillColor(NAVY).text(`Net Take-Home Pay (A - B): ₹${inr(r.net)}`, left + 12, y + 11, { width: width - 24 });
    doc.font('B').fontSize(9).fillColor(INK).text('Amount in Words: ', left + 12, y + 32, { width: width - 24, continued: true }).font('R').text(amountInWords(r.net));
    y += 66;

    doc.font('B').fontSize(8).fillColor(GREY).text('Compliance Notes:', left, y, { width });
    doc.font('R').text('* EPF and ESIC are not applicable as the establishment employs fewer than 5 persons.', left, doc.y + 2, { width });
    doc.text('** If registered for Tamil Nadu Professional Tax, ₹1,025 is deductible half-yearly (September & March) for salaries in the ₹75,001–₹1,00,000 half-yearly slab.', left, doc.y + 2, { width });
    y = doc.y + 56;

    const line = 175;
    doc.lineWidth(0.7).strokeColor(INK);
    doc.moveTo(left, y).lineTo(left + line, y).stroke();
    doc.moveTo(left + width - line, y).lineTo(left + width, y).stroke();
    doc.font('B').fontSize(9).fillColor(INK).text('Employee Signature', left, y + 5, { width: line });
    doc.text('Authorized Signatory (Proprietor)', left + width - line, y + 5, { width: line, align: 'right' });
    doc.font('R').text(`For ${EMPLOYER.name}`, left + width - line, doc.y + 2, { width: line, align: 'right' });
    doc.rect(boxLeft, 58, boxWidth, doc.y + 18 - 58).lineWidth(0.9).strokeColor(NAVY).stroke();

    return (await signDoc(sd, `${title}: any later change invalidates this signature`)).pdf;
}

/** Builds a record's slip, stores it and removes the one it replaces. */
export async function makeSlip(r: SalaryRecord): Promise<string> {
    const filename = `payslip-${r.details?.username ?? 'employee'}-${r.month}.pdf`;
    const fileId = await savePdf(SALARY_SLIP_BUCKET, filename, await buildSalarySlipPdf(r));
    await Mongo.getInstance().db.collection('salaries').updateOne({ _id: r._id }, { $set: { slipFileId: fileId, slipGeneratedAt: new Date() } });
    await deleteFile(SALARY_SLIP_BUCKET, r.slipFileId);
    return filename;
}

export interface SlipRun { generated: Array<{ user: string; filename: string }>; skipped: Array<{ user: string; reason: string }> }

/** Remakes the slip of every released salary of a month, or of one employee's. */
export async function generateSalarySlips(month: string, onlyUser?: string): Promise<SlipRun> {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('month must be YYYY-MM');
    const rows = (await Mongo.getInstance().db.collection('salaries').find({ month, ...(onlyUser ? { user: onlyUser } : {}) }).toArray()) as any as SalaryRecord[];
    const out: SlipRun = { generated: [], skipped: [] };
    for (const r of rows) {
        if (!r.details) { out.skipped.push({ user: r.user, reason: 'the account was erased' }); continue; }
        out.generated.push({ user: r.user, filename: await makeSlip(r) });
    }
    return out;
}
