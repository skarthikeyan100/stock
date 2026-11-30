/** Salaries and offer letters of employees. Admin releases salaries; an employee views their own payslips and offer letter. */
import express from 'express';
import { asyncRouter } from './asyncRouter';
import { requireAdmin, requireSelfOrAdmin, resolveUser, invalidateUserCache } from './session';
import { getUser, toClientUser } from '../user';
import { SalaryError, getSalary, listSalaries, releaseSalaries, reviewMonth, setSalaryStructure } from '../salary';
import { OFFER_LETTER_BUCKET, SALARY_SLIP_BUCKET, sendPdf } from '../employeeFiles';

const router = asyncRouter();

/** Runs a salary operation, answering its own errors with their status. */
async function answer(res: express.Response, run: () => Promise<unknown>): Promise<void> {
    try { res.json(await run()); } catch (e: any) {
        if (e instanceof SalaryError) { res.status(e.status).json({ error: e.message }); return; }
        throw e;
    }
}

router.post('/users/:email/salary-structure', requireAdmin, async function (req, res) {
    await answer(res, async () => {
        const user = await setSalaryStructure(req.params.email, req.body);
        invalidateUserCache(req.params.email);
        return toClientUser(user!);
    });
});

router.get('/admin/salaries/release', requireAdmin, async function (req, res) {
    await answer(res, () => reviewMonth(req.query.month));
});
router.post('/admin/salaries/release', requireAdmin, async function (req, res) {
    await answer(res, () => releaseSalaries(req.body, resolveUser(req) ?? 'loopback'));
});

router.get('/users/:email/salaries', requireSelfOrAdmin('email'), async function (req, res) {
    await answer(res, () => listSalaries(req.params.email));
});
router.get('/users/:email/salaries/:id/slip', requireSelfOrAdmin('email'), async function (req, res) {
    const record = await getSalary(req.params.id);
    const mine = record && record.user === req.params.email ? record : null;
    if (!mine || !(await sendPdf(res, SALARY_SLIP_BUCKET, mine.slipFileId, `payslip-${mine.month}.pdf`))) res.status(404).json({ error: 'Payslip not found' });
});

router.get('/users/:email/offer-letter', requireSelfOrAdmin('email'), async function (req, res) {
    const user = await getUser(req.params.email);
    if (!user || !(await sendPdf(res, OFFER_LETTER_BUCKET, user.offerLetterId, `offer-letter-${user.username}.pdf`))) res.status(404).json({ error: 'No offer letter' });
});

export default router;
