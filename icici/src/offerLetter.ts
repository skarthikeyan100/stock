/**
 * The offer of employment, generated when Admin creates an employee (the owner's template, 2026-11-30): two A4 pages, signed like every PDF this
 * system issues. Working hours, leave, probation and notice are the template's.
 */
import { newSignableDoc, signDoc } from './pdfSigning';
import { EMPLOYER } from './employer';
import { SalaryStructure, sumOf } from './salaryAmounts';
import { amountInWords } from './util/amountInWords';
import { Cell, INK, NAVY, GREY, SHADE, dmy, inr, tableRow } from './pdfLayout';

export interface OfferLetterInput {
    ref: string; date: string; // YYYY-MM-DD (IST)
    name: string; address?: string; city?: string; pincode?: string; mobile: string; contactEmail?: string;
    designation: string; dateOfJoining: string; managerName?: string; salary: SalaryStructure;
}

/** The first word of the name that is not just an initial. */
const firstName = (name: string) => name.split(/\s+/).find((w) => w.replace(/\./g, '').length > 1) ?? name;

type Part = string | [bold: string];

export async function buildOfferLetterPdf(o: OfferLetterInput): Promise<Buffer> {
    const sd = newSignableDoc(`Offer of Employment ${o.ref} - ${EMPLOYER.name}`, o.date);
    const doc = sd.doc;
    const left = 62, width = doc.page.width - 2 * left;
    const gap = (n: number) => { doc.y += n; };
    // A line of mixed regular and bold text.
    const rich = (parts: Part[], x = left, w = width) => {
        const y = doc.y;
        parts.forEach((p, i) => {
            const bold = Array.isArray(p);
            const text = bold ? (p as [string])[0] : (p as string);
            doc.font(bold ? 'B' : 'R').fontSize(10).fillColor(INK);
            const options = { width: w, lineGap: 3, continued: i < parts.length - 1 };
            if (i === 0) doc.text(text, x, y, options); else doc.text(text, options);
        });
    };
    const bullet = (parts: Part[]) => { const y = doc.y; doc.font('R').fontSize(10).fillColor(INK).text('•', left + 9, y, { lineBreak: false }); doc.y = y; rich(parts, left + 19, width - 19); gap(3); };
    const heading = (text: string) => { gap(8); doc.font('B').fontSize(11).fillColor(NAVY).text(text, left, doc.y, { width }); gap(5); };

    doc.font('B').fontSize(16).fillColor(NAVY).text(EMPLOYER.name, left, 62, { width });
    doc.font('R').fontSize(9).fillColor(GREY).text(`Email: ${EMPLOYER.email} | Phone: ${EMPLOYER.phone}`, left, doc.y + 3, { width });
    gap(8);
    doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(1.6).strokeColor(NAVY).stroke();
    gap(14);
    rich([['Date: '], dmy(o.date)]);
    rich([['Ref No.: '], o.ref]);
    gap(9);
    rich([['To,']]);
    rich([[o.name]]);
    if (o.address) rich([o.address]);
    if (o.city) rich([`${o.city}, Tamil Nadu${o.pincode ? ` - ${o.pincode}` : ''}`]);
    rich([`${o.contactEmail ? `Email: ${o.contactEmail} | ` : ''}Mobile: ${o.mobile}`]);
    gap(14);
    doc.font('B').fontSize(12).fillColor(NAVY).text('OFFER OF EMPLOYMENT', left, doc.y, { width, align: 'center', underline: true });
    gap(12);
    rich(['Dear ', [firstName(o.name)], ',']);
    gap(4);
    rich(['We are pleased to offer you full-time employment with ', [EMPLOYER.name], ' as a ', [o.designation], ' on the terms and conditions set forth below:']);

    heading('1. Position, Reporting & Remote Work Location');
    bullet([['Designation: '], o.designation]);
    bullet([['Work Mode & Location: '], 'Remote / Work From Home', ...(o.city ? [' based out of your residence in ', [`${o.city}, Tamil Nadu`]] as Part[] : []), '.']);
    bullet([['Reporting To: '], o.managerName ? `Proprietor / ${o.managerName}` : 'Proprietor']);
    bullet([['Date of Joining: '], 'On or before ', [dmy(o.dateOfJoining)], '.']);

    heading('2. Compensation Structure');
    const monthly = sumOf(o.salary);
    rich(['Your total monthly gross salary will be ', [`₹${monthly.toLocaleString('en-IN')}/- (${amountInWords(monthly)})`], ', structured in compliance with the Tamil Nadu Minimum Wages Notification (Zone A floor):']);
    gap(8);
    const widths = [width * 0.55, width * 0.22, width * 0.23];
    const head = (text: string, align: 'left' | 'right' = 'left'): Cell => ({ text, bold: true, align, fill: NAVY, color: '#ffffff' });
    let y = tableRow(doc, left, doc.y, widths, [head('Salary Component'), head('Monthly (₹)', 'right'), head('Annual (₹)', 'right')], { size: 9 });
    const line = (label: string, m: number, total = false) => {
        const cell = (text: string, align: 'left' | 'right' = 'right'): Cell => ({ text, align, bold: total, fill: total ? SHADE : undefined });
        y = tableRow(doc, left, y, widths, [cell(label, 'left'), cell(inr(m)), cell(inr(Math.round(m * 1200) / 100))], { size: 9 });
    };
    line('Basic Pay', o.salary.basic);
    line('Variable Dearness Allowance (VDA)', o.salary.vda);
    line('Internet / Work-From-Home Allowance', o.salary.internetAllowance);
    line('Gross Salary / Total CTC', monthly, true);
    doc.y = y + 10;
    doc.font('R').fontSize(10).fillColor(INK).text('Note on Statutory Deductions: ', left, doc.y, { width, lineGap: 3, continued: true, oblique: true })
        .text('As our establishment employs fewer than 5 employees, EPF and ESIC deductions are not applicable. Tamil Nadu Professional Tax (if applicable upon local municipal registration) will be deducted as per statutory slabs. Salary will be credited to your bank account on or before the ', { continued: true, oblique: false })
        .font('B').text('7th day', { continued: true }).font('R').text(' of the following month.');

    doc.addPage();
    doc.y = 62;
    heading('3. Working Hours & Leave');
    bullet([['Working Hours: '], '8 hours per day, 6 days a week (Monday to Saturday), from 9:30 AM to 6:30 PM including a 1-hour break.']);
    bullet([['Holidays & Leave: '], 'You will be entitled to weekly offs, Tamil Nadu notified public holidays, and 12 days of paid leave per calendar year (pro-rated).']);
    heading('4. Probation & Notice Period');
    bullet([['Probation: '], 'You will be on probation for a period of ', ['3 months'], ' from your date of joining.']);
    bullet([['Termination / Resignation: '], 'During probation, either party may terminate employment with ', ['15 days'], "' written notice. Post confirmation, ", ['30 days'], "' written notice (or salary in lieu thereof) is required from either side."]);
    heading('5. Confidentiality & Data Security');
    rich(['Since your role is internet-based, you agree to maintain strict confidentiality regarding all client records, login credentials, business data, and internal documents, and to use company access solely for official duties.']);
    heading('6. Documents Required on Joining');
    rich(['Please share scanned copies of your 12th Standard Mark Sheet/Certificate, Aadhaar Card, PAN Card, and Bank Account details (Cancelled Cheque / Passbook front page) prior to your joining date.']);
    gap(16);
    rich(['Please sign and return a scanned copy of this letter as a token of your acceptance.']);
    gap(20);
    const top = doc.y, half = width / 2, right = left + half;
    doc.font('B').fontSize(9.5).fillColor(INK).text(`For ${EMPLOYER.name}`, left, top, { width: half - 10 }).text('Accepted & Agreed:', right, top, { width: half });
    const sign = top + 55;
    for (const x of [left, right]) doc.moveTo(x, sign).lineTo(x + 175, sign).lineWidth(0.7).strokeColor(INK).stroke();
    doc.font('B').text(EMPLOYER.proprietor, left, sign + 5, { width: half - 10 }).text(o.name, right, sign + 5, { width: half });
    doc.font('R').text('Proprietor', left, sign + 20, { width: half - 10 }).text('Date: ___________________', right, sign + 20, { width: half });

    return (await signDoc(sd, `Offer of Employment ${o.ref}: any later change invalidates this signature`)).pdf;
}
