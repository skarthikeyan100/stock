/**
 * Employee salaries: each employee has a monthly structure (users.salaryStructure, set when they are created, revisable by Admin). Admin reviews a
 * month and RELEASES it: one record per employee and month (Mongo `salaries`), recorded as paid, with its payslip PDF (src/salarySlip.ts). Totals
 * are always computed here. A released month is not released again.
 */
import { ObjectId } from 'mongodb';
import Mongo from './tools/mongo';
import Log from './util/Log';
import { EMPLOYEE_ROLE } from './employee';
import { User, getUser, getAllUsers } from './user';
import { Deductions, Earnings, SalaryError, amounts, lossOfPay, parseStructure, salaryTotals, sumOf } from './salaryAmounts';
import { SlipDetails, makeSlip, slipDetails } from './salarySlip';

export * from './salaryAmounts';

export const PAYMENT_MODES = ['Bank Transfer', 'UPI'] as const;

export interface SalaryRecord {
    _id?: any; user: string; month: string; // YYYY-MM
    earnings: Earnings; deductions: Deductions; gross: number; totalDeductions: number; net: number;
    paidDays: number; totalDays: number; paidOn: string; paymentMode: typeof PAYMENT_MODES[number]; paymentRef?: string;
    status: 'paid'; createdAt: Date; createdBy: string;
    /** Who the slip was made for, as it stood at release (removed when the account is erased). */
    details?: SlipDetails;
    slipFileId?: string; slipGeneratedAt?: Date;
}

export const salaries = () => Mongo.getInstance().db.collection('salaries');
export const validMonth = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
export const validDate = (v: unknown): boolean => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};
const daysIn = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
const currentMonthIst = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 7);

/** The days of the month an employee was employed (from their joining date); 0 when they join later. */
function employedDays(user: User, month: string): number {
    const joined = user.dateOfJoining ?? '';
    const total = daysIn(month);
    if (joined.slice(0, 7) > month) return 0;
    return joined.slice(0, 7) === month ? total - Number(joined.slice(8, 10)) + 1 : total;
}

const releasable = (u: User, month: string) => u.role === EMPLOYEE_ROLE && u.enabled !== false && !!u.salaryStructure && !!u.dateOfJoining && employedDays(u, month) > 0;

export async function setSalaryStructure(email: string, body: unknown) {
    const user = await getUser(email);
    if (!user || user.role !== EMPLOYEE_ROLE) throw new SalaryError('Salaries are for employee accounts');
    await Mongo.getInstance().db.collection('users').updateOne({ email }, { $set: { salaryStructure: parseStructure(body) } });
    return getUser(email);
}

/** What a browser gets: the record without the file id and the slip's personal details, with whether a slip can be viewed. */
export function salaryView(r: any) {
    const { slipFileId, details: _details, ...rest } = r;
    return { ...rest, hasSlip: !!slipFileId };
}

export async function listSalaries(user: string): Promise<any[]> {
    return (await salaries().find({ user }).sort({ month: -1 }).toArray()).map(salaryView);
}

/** Everyone whose salary can be released for a month, with what is already released. */
export async function reviewMonth(month: unknown) {
    if (!validMonth(month)) throw new SalaryError('month must be YYYY-MM');
    const m = month as string;
    const done = new Map((await salaries().find({ month: m }).toArray()).map((r: any) => [r.user, r]));
    const rows = (await getAllUsers()).filter((u) => releasable(u, m))
        .sort((a, b) => String(a.employeeId).localeCompare(String(b.employeeId), undefined, { numeric: true }))
        .map((u) => {
            const released = done.get(u.email);
            return { user: u.email, username: u.username, name: u.name, employeeId: u.employeeId, dateOfJoining: u.dateOfJoining, structure: u.salaryStructure, paidDays: employedDays(u, m), released: released ? salaryView(released) : null };
        });
    return { month: m, totalDays: daysIn(m), rows };
}

type Draft = { user: User; record: SalaryRecord };

async function draft(month: string, paidOn: string, row: any, admin: string): Promise<Draft> {
    const user = await getUser(String(row?.user ?? ''));
    if (!user || !releasable(user, month)) throw new SalaryError(`${user?.name ?? row?.user}: not an enabled employee who had joined by that month`);
    try {
        const totalDays = daysIn(month);
        const paidDays = row.paidDays ?? employedDays(user, month);
        if (typeof paidDays !== 'number' || !(paidDays >= 0 && paidDays <= totalDays)) throw new SalaryError(`paid days must be 0 to ${totalDays}`);
        const structure = parseStructure(user.salaryStructure);
        const earnings: Earnings = { ...structure, ...amounts({ bonus: row.bonus ?? 0 }, ['bonus'] as const) };
        // EPF and ESIC are not applicable (fewer than 5 employees: the template's compliance note).
        const deductions: Deductions = { epf: 0, esic: 0, ...amounts({ professionalTax: row.professionalTax ?? 0, otherDeductions: row.otherDeductions ?? lossOfPay(sumOf(structure), paidDays, totalDays) }, ['professionalTax', 'otherDeductions'] as const) };
        const paymentMode = row.paymentMode ?? 'Bank Transfer';
        if (!PAYMENT_MODES.includes(paymentMode)) throw new SalaryError(`payment mode must be ${PAYMENT_MODES.join(' or ')}`);
        const paymentRef = typeof row.paymentRef === 'string' ? row.paymentRef.trim().slice(0, 60) : '';
        return { user, record: { user: user.email, month, earnings, deductions, ...salaryTotals(earnings, deductions), paidDays, totalDays, paidOn, paymentMode, ...(paymentRef ? { paymentRef } : {}), status: 'paid', details: slipDetails(user), createdAt: new Date(), createdBy: admin } };
    } catch (e: any) {
        if (e instanceof SalaryError) throw new SalaryError(`${user.name}: ${e.message}`, e.status);
        throw e;
    }
}

let indexReady = false;
async function ensureIndex(): Promise<void> {
    if (indexReady) return;
    try {
        await salaries().createIndex({ user: 1, month: 1 }, { unique: true });
        indexReady = true;
    } catch (e) { Log.log('[salary] could not create the unique index (continuing):', e); }
}

export interface ReleaseResult { released: Array<{ user: string; name: string; net: number }>; skipped: Array<{ user: string; name: string; reason: string }> }

/** Releases a month for the given employees: every row is checked first (one bad row releases nothing), then each gets a record and its slip. */
export async function releaseSalaries(body: any, admin: string): Promise<ReleaseResult> {
    const { month, paidOn, rows } = body ?? {};
    if (!validMonth(month)) throw new SalaryError('month must be YYYY-MM');
    if (month > currentMonthIst()) throw new SalaryError('That month has not begun');
    if (!validDate(paidOn)) throw new SalaryError('paidOn must be a date (YYYY-MM-DD)');
    if (!Array.isArray(rows) || rows.length === 0) throw new SalaryError('Choose at least one employee');
    if (new Set(rows.map((r: any) => r?.user)).size !== rows.length) throw new SalaryError('An employee is listed twice');
    const drafts: Draft[] = [];
    for (const row of rows) drafts.push(await draft(month, paidOn, row, admin));
    await ensureIndex();
    const out: ReleaseResult = { released: [], skipped: [] };
    for (const { user, record } of drafts) {
        const who = { user: user.email, name: user.name };
        let id: ObjectId | undefined;
        try {
            if (await salaries().findOne({ user: user.email, month })) { out.skipped.push({ ...who, reason: 'already released' }); continue; }
            id = (await salaries().insertOne({ ...record } as any)).insertedId as ObjectId; // claims the month before the slip is made
            await makeSlip({ ...record, _id: id });
            out.released.push({ ...who, net: record.net });
        } catch (e: any) {
            if (e?.code === 11000) { out.skipped.push({ ...who, reason: 'already released' }); continue; }
            if (id) await salaries().deleteOne({ _id: id }).catch(() => undefined); // no record without its slip: it can be released again
            Log.log(`[salary] release of ${month} for ${user.email} failed:`, e);
            out.skipped.push({ ...who, reason: `failed: ${e?.message ?? e}` });
        }
    }
    return out;
}

export async function getSalary(id: string): Promise<SalaryRecord | null> {
    return ObjectId.isValid(id) ? ((await salaries().findOne({ _id: new ObjectId(id) })) as SalaryRecord | null) : null;
}
