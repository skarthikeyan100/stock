/**
 * Salaries and offer letters of employees: amounts are totalled on the server, one record per employee and month, an employee sees only their own,
 * slips are PDFs made by the script, the offer letter is a PDF Admin uploads, and Admin's delete removes all of it. Real routes on a throwaway
 * local Mongo database. Run: npx tsc, then node ./dist/test/salary.test.js
 */
process.env.ORDER_IPC_SOCKET = `/tmp/no-such-order-${process.pid}.sock`; // never reach the live trading process
require('dotenv').config(); // the PDF signing certificate
for (const k of ['GMAIL_USER', 'GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN']) delete process.env[k];
import * as fs from 'fs';
process.env.STORAGE_DIR = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'stor-'));

import express from 'express';
import bodyParser from 'body-parser';
import cookieParser from 'cookie-parser';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const request = require('supertest');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const signature = require('cookie-signature');
import { openTempMongo, remoteCaller } from './tempMongo';
import Mongo from '../tools/mongo';
import { createEmployee } from '../employee';
import { salaryTotals } from '../salary';
import { generateSalarySlips } from '../salarySlip';
import { eraseUser } from '../accountDeletion';
import { sessionCookieValue } from '../routes/session';
import salaryRoutes from '../routes/salaries';

const SECRET = 'test-secret';
const ADMIN = 'boss@example.com';
let failed = 0;
function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) { failed++; process.exitCode = 1; }
}
const cookieFor = (email: string) => `session=${encodeURIComponent('s:' + signature.sign(sessionCookieValue(email), SECRET))}`;
const binary = (req: any) => req.buffer(true).parse((res: any, cb: any) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
const structure = { basic: 30000, hra: 12000, otherAllowance: 3000.5, pf: 1800, professionalTax: 200, tds: 1000 };

async function main() {
    const mongo = await openTempMongo('salary');
    const app = express();
    app.use(bodyParser.json());
    app.use(cookieParser(SECRET));
    app.use(remoteCaller);
    app.use(salaryRoutes);
    const db = () => Mongo.getInstance().db;
    try {
        await db().collection('users').insertOne({ email: ADMIN, name: 'Boss', role: 'admin', enabled: true });
        const a = await createEmployee({ username: 'anita', name: 'Anita', password: 'pass-word-1' });
        const b = await createEmployee({ username: 'balu', name: 'Balu', password: 'pass-word-2' });
        const admin = cookieFor(ADMIN), anita = cookieFor(a.email), balu = cookieFor(b.email);
        const at = (email: string, tail: string) => `/users/${encodeURIComponent(email)}${tail}`;

        console.log('totals:');
        const t = salaryTotals({ basic: 100.1, hra: 0.2, otherAllowance: 0 }, { pf: 0.1, professionalTax: 0, tds: 0 });
        assert(t.gross === 100.3 && t.totalDeductions === 0.1 && t.net === 100.2, 'rounded to paise');
        const threw = (f: () => unknown) => { try { f(); return false; } catch { return true; } };
        assert(threw(() => salaryTotals({ basic: -1, hra: 0, otherAllowance: 0 }, { pf: 0, professionalTax: 0, tds: 0 })), 'no negative amount');
        assert(threw(() => salaryTotals({ basic: 100, hra: 0, otherAllowance: 0 }, { pf: 101, professionalTax: 0, tds: 0 })), 'deductions cannot exceed earnings');
        assert(threw(() => salaryTotals({ basic: '100' as any, hra: 0, otherAllowance: 0 }, { pf: 0, professionalTax: 0, tds: 0 })), 'amounts must be numbers');

        console.log('structure and monthly record:');
        let r = await request(app).post('/admin/salaries').set('Cookie', admin).send({ user: a.email, month: '2026-11' });
        assert(r.status === 400, 'without a structure or amounts there is nothing to record');
        r = await request(app).post(at(a.email, '/salary-structure')).set('Cookie', anita).send(structure);
        assert(r.status === 403, 'an employee cannot set their own structure');
        r = await request(app).post(at(a.email, '/salary-structure')).set('Cookie', admin).send({ ...structure, basic: -5 });
        assert(r.status === 400, 'a bad structure is refused');
        r = await request(app).post(at(a.email, '/salary-structure')).set('Cookie', admin).send(structure);
        assert(r.status === 200 && r.body.salaryStructure.basic === 30000, 'structure saved');
        r = await request(app).post('/admin/salaries').set('Cookie', anita).send({ user: a.email, month: '2026-11' });
        assert(r.status === 403, 'an employee cannot create a salary record');
        r = await request(app).post('/admin/salaries').set('Cookie', admin).send({ user: a.email, month: '2026-13' });
        assert(r.status === 400, 'a bad month is refused');
        r = await request(app).post('/admin/salaries').set('Cookie', admin).send({ user: ADMIN, month: '2026-11' });
        assert(r.status === 400, 'salaries are for employees');
        r = await request(app).post('/admin/salaries').set('Cookie', admin).send({ user: a.email, month: '2026-11', basic: 28000, net: 999999 });
        const rec = r.body;
        assert(r.status === 200 && rec.earnings.basic === 28000 && rec.earnings.hra === 12000 && rec.gross === 43000.5 && rec.totalDeductions === 3000 && rec.net === 40000.5 && rec.status === 'pending', 'prefilled from the structure, one amount overridden, totals computed here');
        r = await request(app).post('/admin/salaries').set('Cookie', admin).send({ user: a.email, month: '2026-11' });
        assert(r.status === 409, 'one record per employee and month');

        console.log('own records only:');
        r = await request(app).get(at(a.email, '/salaries')).set('Cookie', anita);
        assert(r.status === 200 && r.body.length === 1 && r.body[0].net === 40000.5 && r.body[0].hasSlip === false, 'the employee sees their record');
        assert((await request(app).get(at(a.email, '/salaries')).set('Cookie', balu)).status === 403, 'another employee does not');
        assert((await request(app).get('/admin/salaries').set('Cookie', anita)).status === 403, 'nor the admin list');
        r = await request(app).get('/admin/salaries?month=2026-11').set('Cookie', admin);
        assert(r.status === 200 && r.body.length === 1 && r.body[0].name === 'Anita' && r.body[0].username === 'anita', 'the admin list names the employee');

        console.log('slips and payment:');
        let gen = await generateSalarySlips('2026-11');
        assert(gen.generated.length === 0 && gen.skipped.length === 1, 'no slip for an unpaid salary');
        r = await request(app).post(`/admin/salaries/${rec._id}/pay`).set('Cookie', admin).send({ paidOn: '30-11-2026' });
        assert(r.status === 400, 'a payment date is YYYY-MM-DD');
        r = await request(app).post(`/admin/salaries/${rec._id}/pay`).set('Cookie', admin).send({ paidOn: '2026-11-30', paymentRef: 'UTR1' });
        assert(r.status === 200 && r.body.status === 'paid' && r.body.paymentRef === 'UTR1', 'marked paid');
        assert((await request(app).post(`/admin/salaries/${rec._id}/pay`).set('Cookie', admin).send({ paidOn: '2026-11-30' })).status === 409, 'only once');
        assert((await request(app).delete(`/admin/salaries/${rec._id}`).set('Cookie', admin)).status === 409, 'a paid record cannot be deleted');
        assert((await request(app).get(at(a.email, `/salaries/${rec._id}/slip`)).set('Cookie', anita)).status === 404, 'no slip until the script runs');
        gen = await generateSalarySlips('2026-11');
        assert(gen.generated.length === 1 && gen.skipped.length === 0, 'the script makes it');
        r = await binary(request(app).get(at(a.email, `/salaries/${rec._id}/slip`)).set('Cookie', anita));
        assert(r.status === 200 && r.headers['content-type'].startsWith('application/pdf') && r.body.slice(0, 5).toString() === '%PDF-', 'the employee downloads a PDF');
        assert((await request(app).get(at(a.email, `/salaries/${rec._id}/slip`)).set('Cookie', balu)).status === 403, 'not another employee');
        assert((await request(app).get(at(b.email, `/salaries/${rec._id}/slip`)).set('Cookie', balu)).status === 404, 'nor through their own address with another id');
        await generateSalarySlips('2026-11');
        assert((await db().collection('salary_slips.files').countDocuments({})) === 1, 'running again replaces the file');
        r = await request(app).post('/admin/salaries').set('Cookie', admin).send({ user: b.email, month: '2026-11', ...structure });
        assert(r.status === 200, 'a record with amounts and no structure');
        assert((await request(app).delete(`/admin/salaries/${r.body._id}`).set('Cookie', admin)).status === 200 && (await db().collection('salaries').countDocuments({})) === 1, 'a pending record can be deleted');

        console.log('offer letter:');
        const pdf = Buffer.from('%PDF-1.4\n% offer one\n'), pdf2 = Buffer.from('%PDF-1.4\n% offer two\n');
        const upload = (cookie: string, email: string, body: Buffer) => request(app).post(at(email, '/offer-letter')).set('Cookie', cookie).attach('file', body, 'offer.pdf');
        assert((await request(app).get(at(a.email, '/offer-letter')).set('Cookie', anita)).status === 404, 'none yet');
        assert((await upload(anita, a.email, pdf)).status === 403, 'only Admin uploads');
        assert((await upload(admin, a.email, Buffer.from('<html>no</html>'))).status === 400, 'PDF only');
        assert((await upload(admin, ADMIN, pdf)).status === 400, 'for employees only');
        assert((await upload(admin, a.email, pdf)).status === 200, 'uploaded');
        assert((await upload(admin, a.email, pdf2)).status === 200 && (await db().collection('offer_letters.files').countDocuments({})) === 1, 'a new upload replaces the old file');
        r = await binary(request(app).get(at(a.email, '/offer-letter')).set('Cookie', anita));
        assert(r.status === 200 && r.body.equals(pdf2), 'the employee downloads it');
        assert((await request(app).get(at(a.email, '/offer-letter')).set('Cookie', balu)).status === 403, 'not another employee');
        assert((await request(app).get(at(a.email, '/offer-letter')).set('Cookie', admin)).status === 200, 'Admin can read it');

        console.log('Admin deletes an employee:');
        await db().collection('salaries').insertOne({ user: a.email, month: '2026-12', status: 'pending' });
        let erased: any = await eraseUser(a.email, new Set(), { by: 'admin', admin: ADMIN });
        assert(erased.ok === false && erased.status === 409, 'refused while a salary is unpaid');
        await db().collection('salaries').deleteOne({ user: a.email, month: '2026-12' });
        erased = await eraseUser(a.email, new Set(), { by: 'admin', admin: ADMIN });
        assert(erased.ok === true, 'erased');
        const kept: any = await db().collection('salaries').findOne({});
        assert(!!kept && kept.user === erased.pseudonym && !kept.slipFileId, 'the paid record stays under a pseudonym, without its slip');
        assert((await db().collection('salary_slips.files').countDocuments({})) === 0 && (await db().collection('offer_letters.files').countDocuments({})) === 0, 'slip and offer letter files are gone');
        assert(!(await db().collection('users').findOne({ email: a.email })), 'the account is gone');
    } finally {
        await mongo.close();
    }
    console.log(failed ? `\n${failed} FAILED` : '\nALL TESTS PASSED');
    process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
