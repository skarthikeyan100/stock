/** Salaries and offer letters of employees. Admin writes; an employee reads and downloads their own. */
import express from 'express';
import multer from 'multer';
import Mongo from '../tools/mongo';
import { asyncRouter } from './asyncRouter';
import { requireAdmin, requireSelfOrAdmin, resolveUser, invalidateUserCache } from './session';
import { getUser, toClientUser } from '../user';
import { EMPLOYEE_ROLE } from '../employee';
import { SalaryError, createSalary, deletePendingSalary, getSalary, listSalaries, markSalaryPaid, salaryView, setSalaryStructure } from '../salary';
import { OFFER_LETTER_BUCKET, SALARY_SLIP_BUCKET, deleteFile, savePdf, sendPdf } from '../employeeFiles';

const router = asyncRouter();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

/** Runs a salary operation, answering its own errors with their status. */
async function answer(res: express.Response, run: () => Promise<unknown>): Promise<void> {
    try { res.json(await run()); } catch (e: any) {
        if (e instanceof SalaryError) { res.status(e.status).json({ error: e.message }); return; }
        throw e;
    }
}
const caller = (req: express.Request) => resolveUser(req) ?? 'loopback';

router.post('/users/:email/salary-structure', requireAdmin, async function (req, res) {
    await answer(res, async () => {
        const user = await setSalaryStructure(req.params.email, req.body);
        invalidateUserCache(req.params.email);
        return toClientUser(user!);
    });
});

router.get('/admin/salaries', requireAdmin, async function (req, res) {
    const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    await answer(res, () => listSalaries({ user: text(req.query.user), month: text(req.query.month) }));
});
router.post('/admin/salaries', requireAdmin, async function (req, res) {
    await answer(res, async () => salaryView(await createSalary(req.body, caller(req))));
});
router.post('/admin/salaries/:id/pay', requireAdmin, async function (req, res) {
    await answer(res, async () => salaryView(await markSalaryPaid(req.params.id, req.body, caller(req))));
});
router.delete('/admin/salaries/:id', requireAdmin, async function (req, res) {
    await answer(res, async () => { await deletePendingSalary(req.params.id); return { ok: true }; });
});

router.get('/users/:email/salaries', requireSelfOrAdmin('email'), async function (req, res) {
    await answer(res, () => listSalaries({ user: req.params.email }));
});
router.get('/users/:email/salaries/:id/slip', requireSelfOrAdmin('email'), async function (req, res) {
    const record = await getSalary(req.params.id);
    const mine = record && record.user === req.params.email ? record : null;
    if (!mine || !(await sendPdf(res, SALARY_SLIP_BUCKET, mine.slipFileId, `salary-slip-${mine.month}.pdf`))) res.status(404).json({ error: 'Salary slip not found' });
});

router.post('/users/:email/offer-letter', requireAdmin, upload.single('file'), async function (req, res) {
    const user = await getUser(req.params.email);
    if (!user || user.role !== EMPLOYEE_ROLE) { res.status(400).json({ error: 'An offer letter is for an employee account' }); return; }
    if (!req.file || req.file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') { res.status(400).json({ error: 'Choose a PDF file' }); return; }
    const fileId = await savePdf(OFFER_LETTER_BUCKET, `offer-letter-${user.username}.pdf`, req.file.buffer);
    await Mongo.getInstance().db.collection('users').updateOne({ email: user.email }, { $set: { offerLetterId: fileId, offerLetterAt: new Date() } });
    await deleteFile(OFFER_LETTER_BUCKET, user.offerLetterId);
    invalidateUserCache(user.email);
    res.json({ ok: true });
});
router.get('/users/:email/offer-letter', requireSelfOrAdmin('email'), async function (req, res) {
    const user = await getUser(req.params.email);
    if (!user || !(await sendPdf(res, OFFER_LETTER_BUCKET, user.offerLetterId, `offer-letter-${user.username}.pdf`))) res.status(404).json({ error: 'No offer letter yet' });
});

export default router;
