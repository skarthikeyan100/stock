/**
 * Employee offer letters and salaries: the letter is generated from the details entered when Admin creates the employee; Admin reviews a month
 * and releases the salaries, which makes each payslip; an employee sees only their own; Admin's delete removes it all. Real routes on a
 * throwaway local Mongo database; PDF text is read with pdftotext. Run: npx tsc, then node ./dist/test/salary.test.js
 */
process.env.ORDER_IPC_SOCKET = `/tmp/no-such-order-${process.pid}.sock`; // never reach the live trading process
require('dotenv').config(); // the PDF signing certificate
for (const k of ['GMAIL_USER', 'GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN']) delete process.env[k];
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
process.env.STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stor-'));

import express from 'express';
import bodyParser from 'body-parser';
import cookieParser from 'cookie-parser';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const request = require('supertest');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const signature = require('cookie-signature');
import { openTempMongo, remoteCaller } from './tempMongo';
import { sampleEmployee } from './sampleEmployee';
import Mongo from '../tools/mongo';
import { createEmployee } from '../employee';
import { lossOfPay, salaryTotals } from '../salary';
import { generateSalarySlips } from '../salarySlip';
import { amountInWords } from '../util/amountInWords';
import { eraseUser } from '../accountDeletion';
import { sessionCookieValue } from '../routes/session';
import salaryRoutes from '../routes/salaries';
import usersRoutes from '../routes/users';

const SECRET = 'test-secret';
const ADMIN = 'boss@example.com';
let failed = 0;
function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) { failed++; process.exitCode = 1; }
}
const cookieFor = (email: string) => `session=${encodeURIComponent('s:' + signature.sign(sessionCookieValue(email), SECRET))}`;
const binary = (req: any) => req.buffer(true).parse((res: any, cb: any) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
function pdfText(pdf: Buffer): { text: string; pages: number } {
    const file = path.join(process.env.STORAGE_DIR as string, 'check.pdf');
    fs.writeFileSync(file, pdf);
    const raw = execFileSync('pdftotext', ['-layout', file, '-']).toString('utf8');
    return { text: raw.replace(/\s+/g, ' '), pages: raw.split('\f').length - 1 };
}
const has = (text: string, ...parts: string[]) => {
    const missing = parts.filter((p) => !text.includes(p));
    if (missing.length) console.log(`    missing: ${missing.join(' | ')}`);
    return missing.length === 0;
};

async function main() {
    const mongo = await openTempMongo('salary');
    const app = express();
    app.use(bodyParser.json());
    app.use(cookieParser(SECRET));
    app.use(remoteCaller);
    app.use(salaryRoutes);
    app.use(usersRoutes);
    const db = () => Mongo.getInstance().db;
    try {
        await db().collection('users').insertOne({ email: ADMIN, name: 'Boss', role: 'admin', enabled: true });
        const admin = cookieFor(ADMIN);
        const at = (email: string, tail: string) => `/users/${encodeURIComponent(email)}${tail}`;

        console.log('words and totals:');
        assert(amountInWords(15000) === 'Rupees Fifteen Thousand Only', 'fifteen thousand');
        assert(amountInWords(180000) === 'Rupees One Lakh Eighty Thousand Only' && amountInWords(12345678) === 'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Only', 'lakh and crore');
        assert(amountInWords(1000.5) === 'Rupees One Thousand and Fifty Paise Only' && amountInWords(0) === 'Rupees Zero Only', 'paise and zero');
        const t = salaryTotals({ basic: 100.1, vda: 0.2, internetAllowance: 0, bonus: 0 }, { epf: 0, esic: 0, professionalTax: 0.1, otherDeductions: 0 });
        assert(t.gross === 100.3 && t.totalDeductions === 0.1 && t.net === 100.2, 'rounded to paise');
        const threw = (f: () => unknown) => { try { f(); return false; } catch { return true; } };
        assert(threw(() => salaryTotals({ basic: -1, vda: 0, internetAllowance: 0, bonus: 0 }, { epf: 0, esic: 0, professionalTax: 0, otherDeductions: 0 })), 'no negative amount');
        assert(threw(() => salaryTotals({ basic: 100, vda: 0, internetAllowance: 0, bonus: 0 }, { epf: 0, esic: 0, professionalTax: 0, otherDeductions: 101 })), 'deductions cannot exceed earnings');
        assert(lossOfPay(15000, 30, 30) === 0 && lossOfPay(15000, 15, 30) === 7500 && lossOfPay(15000, 30, 31) === 483.87, 'loss of pay is pro rata on the structure');

        console.log('creating an employee generates the offer letter:');
        for (const [field, bad] of [['address', ''], ['city', ''], ['pincode', '123'], ['mobile', '12'], ['contactEmail', 'nope'], ['dateOfJoining', '01-10-2026'], ['salary', { basic: 6829 }]] as const) {
            const r = await request(app).post('/users').set('Cookie', admin).send(sampleEmployee({ [field]: bad }));
            assert(r.status === 400, `refused without a valid ${field}`);
        }
        assert((await db().collection('users').countDocuments({})) === 1 && (await db().collection('offer_letters.files').countDocuments({})) === 0, 'a refusal creates nothing');
        let r = await request(app).post('/users').set('Cookie', admin).send(sampleEmployee());
        assert(r.status === 200 && r.body.employeeId === 'EMP-001' && r.body.designation === 'Computer Operator' && !!r.body.offerLetterId && r.body.offerRef === `OFFER/${new Date().getFullYear()}/001` && r.body.salaryStructure.vda === 7353, 'created with an employee id, a reference and a letter');
        const anitaEmail = r.body.email;
        const b = await createEmployee(sampleEmployee({ username: 'balu', name: 'Balu', city: 'Chennai', contactEmail: '', managerName: 'Ravi', dateOfJoining: '2026-11-16' }) as any);
        assert(b.employeeId === 'EMP-002' && (b as any).offerRef.endsWith('/002'), 'numbers run on');
        const late = await createEmployee(sampleEmployee({ username: 'chitra', name: 'Chitra', dateOfJoining: '2026-12-05' }) as any);
        const off = await createEmployee(sampleEmployee({ username: 'devi', name: 'Devi' }) as any);
        await db().collection('users').updateOne({ email: off.email }, { $set: { enabled: false } });
        const anita = cookieFor(anitaEmail), balu = cookieFor(b.email);

        r = await binary(request(app).get(at(anitaEmail, '/offer-letter')).set('Cookie', anita));
        assert(r.status === 200 && r.headers['content-disposition'].startsWith('inline'), 'the employee views it in the browser');
        let pdf = pdfText(r.body);
        assert(has(pdf.text, 'Nivedha Tech', 'admin@nivedhatech.com', '+91 9840479447', 'OFFER OF EMPLOYMENT', 'S Anita Devi', '12 Car Street', 'Erode, Tamil Nadu - 638001', 'anita@example.com', '+91 9000000001', 'Dear Anita'), 'firm, candidate and greeting');
        assert(has(pdf.text, 'Computer Operator', '01/10/2026', '6,829.00', '81,948.00', '7,353.00', '88,236.00', '818.00', '9,816.00', '15,000.00', '1,80,000.00', 'Rupees Fifteen Thousand Only', 'Reporting To: Proprietor', 'Karthikeyan S'), 'position, salary table and signatory');
        assert(has(pdf.text, '8 hours per day', '9:30 AM to 6:30 PM', '12 days of paid leave', '3 months', '15 days', '30 days', 'Confidentiality', 'Documents Required on Joining', 'Accepted & Agreed'), 'the terms of the template');
        assert(!/\[|Udyam|Registered Office/.test(pdf.text) && pdf.pages === 2, 'no blanks left, no address or Udyam line, two pages');
        r = await binary(request(app).get(at(b.email, '/offer-letter')).set('Cookie', balu));
        pdf = pdfText(r.body);
        assert(has(pdf.text, 'Reporting To: Proprietor / Ravi') && !pdf.text.includes('Email: |') && !pdf.text.includes('anita'), "another employee's letter carries their own details");
        assert((await request(app).get(at(anitaEmail, '/offer-letter')).set('Cookie', balu)).status === 403, 'nobody else may read it');
        assert((await request(app).get(at(anitaEmail, '/offer-letter')).set('Cookie', admin)).status === 200, 'Admin can');
        assert((await request(app).post(at(anitaEmail, '/offer-letter')).set('Cookie', admin).attach('file', Buffer.from('%PDF-1.4'), 'x.pdf')).status === 404, 'there is no upload');

        console.log('review a month:');
        await db().collection('users').updateOne({ email: anitaEmail }, { $set: { panNumber: 'ABCDE1234F', bankAccountNumber: '123456781234' } });
        assert((await request(app).get('/admin/salaries/release?month=2026-11').set('Cookie', anita)).status === 403, 'admin only');
        assert((await request(app).get('/admin/salaries/release?month=2026-13').set('Cookie', admin)).status === 400, 'a bad month is refused');
        r = await request(app).get('/admin/salaries/release?month=2026-11').set('Cookie', admin);
        const names = r.body.rows.map((x: any) => x.username).join();
        assert(r.status === 200 && r.body.totalDays === 30 && names === 'anita,balu', `enabled employees who have joined by then (got ${names})`);
        assert(r.body.rows[0].paidDays === 30 && r.body.rows[1].paidDays === 15 && r.body.rows[0].structure.basic === 6829 && !r.body.rows[0].released, 'paid days default to the days employed');

        console.log('release:');
        const rows = [{ user: anitaEmail, paidDays: 30, bonus: 2000, professionalTax: 0, paymentMode: 'UPI', paymentRef: 'UPI123' }, { user: b.email, paidDays: 15, bonus: 0 }];
        const release = (body: unknown, cookie = admin) => request(app).post('/admin/salaries/release').set('Cookie', cookie).send(body as any);
        assert((await release({ month: '2026-11', paidOn: '2026-11-30', rows }, anita)).status === 403, 'admin only');
        assert((await release({ month: '2026-11', paidOn: '30/11/2026', rows })).status === 400, 'a pay date is YYYY-MM-DD');
        assert((await release({ month: '2027-01', paidOn: '2026-11-30', rows })).status === 400, 'not a month that has not begun');
        assert((await release({ month: '2026-11', paidOn: '2026-11-30', rows: [] })).status === 400, 'nobody chosen');
        for (const bad of [{ user: ADMIN }, { user: late.email }, { user: off.email }, { user: b.email, paidDays: 31 }, { user: b.email, bonus: -1 }, { user: b.email, otherDeductions: 99999 }, { user: b.email, paymentMode: 'Cash?' }]) {
            r = await release({ month: '2026-11', paidOn: '2026-11-30', rows: [rows[0], bad] });
            assert(r.status === 400 && (await db().collection('salaries').countDocuments({})) === 0, `one bad row releases nothing (${JSON.stringify(bad)})`);
        }
        r = await release({ month: '2026-11', paidOn: '2026-11-30', rows });
        assert(r.status === 200 && r.body.released.length === 2 && r.body.skipped.length === 0, 'both released');
        const mine: any = await db().collection('salaries').findOne({ user: anitaEmail });
        assert(mine.status === 'paid' && mine.earnings.bonus === 2000 && mine.gross === 17000 && mine.net === 17000 && !!mine.slipFileId, 'bonus added, slip made');
        const his: any = await db().collection('salaries').findOne({ user: b.email });
        assert(his.deductions.otherDeductions === 7500 && his.net === 7500 && his.paymentMode === 'Bank Transfer', 'loss of pay from the paid days');
        r = await release({ month: '2026-11', paidOn: '2026-11-30', rows: [{ ...rows[0], bonus: 9999 }] });
        assert(r.status === 200 && r.body.released.length === 0 && r.body.skipped.length === 1 && (await db().collection('salaries').countDocuments({})) === 2, 'a month is released once per employee');
        r = await request(app).get('/admin/salaries/release?month=2026-11').set('Cookie', admin);
        assert(r.body.rows.every((x: any) => x.released?.hasSlip), 'the review shows who is already released');

        console.log('the employee sees their slips:');
        r = await request(app).get(at(anitaEmail, '/salaries')).set('Cookie', anita);
        const id = r.body[0]?._id;
        assert(r.status === 200 && r.body.length === 1 && r.body[0].net === 17000 && r.body[0].hasSlip === true && !r.body[0].details && !r.body[0].slipFileId, 'the record');
        assert((await request(app).get(at(anitaEmail, '/salaries')).set('Cookie', balu)).status === 403, 'not another employee');
        r = await binary(request(app).get(at(anitaEmail, `/salaries/${id}/slip`)).set('Cookie', anita));
        assert(r.status === 200 && r.headers['content-type'].startsWith('application/pdf'), 'a PDF');
        pdf = pdfText(r.body);
        assert(has(pdf.text, 'Nivedha Tech', '+91 9840479447', 'PAYSLIP FOR THE MONTH OF NOVEMBER 2026', 'S Anita Devi', 'EMP-001', 'Computer Operator', '(Remote)', 'Erode', '01/10/2026', '30/11/2026', '30 / 30', 'UPI', 'UPI123', 'XXXXXXXX1234', 'XXXXXX234F'), 'the details of the template');
        assert(has(pdf.text, '6,829.00', '7,353.00', '818.00', '2,000.00', '17,000.00', 'Gross Earnings (A)', 'Total Deductions (B)', 'Net Take-Home Pay (A - B): ₹17,000.00', 'Rupees Seventeen Thousand Only', 'Compliance Notes', 'Employee Signature', 'Authorized Signatory (Proprietor)', 'For Nivedha Tech'), 'amounts, words, notes and signatures');
        assert(!/\[|Udyam|Registered Office|123456781234|ABCDE1234F/.test(pdf.text) && pdf.pages === 1, 'one page, no blanks, bank and PAN masked');
        assert((await request(app).get(at(anitaEmail, `/salaries/${id}/slip`)).set('Cookie', balu)).status === 403, 'not another employee');
        assert((await request(app).get(at(b.email, `/salaries/${id}/slip`)).set('Cookie', balu)).status === 404, 'nor through their own address with another id');
        const gen = await generateSalarySlips('2026-11');
        assert(gen.generated.length === 2 && (await db().collection('salary_slips.files').countDocuments({})) === 2, 'the script remakes the slips, replacing the files');

        console.log('salary revision:');
        const revised = { basic: 8000, vda: 8000, internetAllowance: 1000 };
        assert((await request(app).post(at(anitaEmail, '/salary-structure')).set('Cookie', anita).send(revised)).status === 403, 'admin only');
        assert((await request(app).post(at(anitaEmail, '/salary-structure')).set('Cookie', admin).send({ basic: 1 })).status === 400, 'all three amounts');
        r = await request(app).post(at(anitaEmail, '/salary-structure')).set('Cookie', admin).send(revised);
        assert(r.status === 200 && r.body.salaryStructure.basic === 8000, 'saved');
        r = await request(app).get('/admin/salaries/release?month=2026-11').set('Cookie', admin);
        assert(r.body.rows[0].released.gross === 17000, 'a released month keeps its amounts');

        console.log('Admin deletes an employee:');
        const erased: any = await eraseUser(anitaEmail, new Set(), { by: 'admin', admin: ADMIN });
        assert(erased.ok === true, 'erased');
        const kept: any = await db().collection('salaries').findOne({ user: erased.pseudonym });
        assert(!!kept && !kept.slipFileId && !kept.details, 'the salary record stays under a pseudonym, without personal details or slip');
        assert((await db().collection('salary_slips.files').countDocuments({})) === 1 && (await db().collection('offer_letters.files').countDocuments({})) === 3, 'their slip and offer letter files are gone');
    } finally {
        await mongo.close();
    }
    console.log(failed ? `\n${failed} FAILED` : '\nALL TESTS PASSED');
    process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
