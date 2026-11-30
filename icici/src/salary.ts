/**
 * Employee salaries: Admin keeps each employee's monthly structure (users.salaryStructure) and records one salary per employee and month
 * (Mongo `salaries`), amounts editable when it is recorded (loss of pay), then marks it paid. Totals are always computed here. The slip PDF is
 * made by src/salarySlip.ts.
 */
import { ObjectId } from 'mongodb';
import Mongo from './tools/mongo';
import Log from './util/Log';
import { EMPLOYEE_ROLE } from './employee';
import { getUser, getAllUsers } from './user';

export const EARNING_KEYS = ['basic', 'hra', 'otherAllowance'] as const;
export const DEDUCTION_KEYS = ['pf', 'professionalTax', 'tds'] as const;
export type Earnings = Record<typeof EARNING_KEYS[number], number>;
export type Deductions = Record<typeof DEDUCTION_KEYS[number], number>;
export type SalaryStructure = Earnings & Deductions;

export interface SalaryRecord {
    _id?: any; user: string; month: string; // YYYY-MM
    earnings: Earnings; deductions: Deductions; gross: number; totalDeductions: number; net: number;
    status: 'pending' | 'paid'; createdAt: Date; createdBy: string;
    paidOn?: string; paymentRef?: string; paidAt?: Date; paidBy?: string;
    slipFileId?: string; slipGeneratedAt?: Date;
}

/** An error a route answers with this status. */
export class SalaryError extends Error {
    constructor(message: string, public readonly status = 400) { super(message); }
}

export const salaries = () => Mongo.getInstance().db.collection('salaries');
export const validMonth = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const validDate = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const paise = (n: number) => Math.round(n * 100);

function amounts<K extends string>(source: any, keys: readonly K[]): Record<K, number> {
    const out = {} as Record<K, number>;
    for (const k of keys) {
        const v = source?.[k];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100_000_000) throw new SalaryError(`${k} must be an amount of 0 or more`);
        out[k] = paise(v) / 100;
    }
    return out;
}

export function salaryTotals(earnings: Earnings, deductions: Deductions): { gross: number; totalDeductions: number; net: number } {
    const sum = (o: Record<string, number>) => Object.values(o).reduce((s, v) => s + paise(v), 0);
    const gross = sum(amounts(earnings, EARNING_KEYS)), total = sum(amounts(deductions, DEDUCTION_KEYS));
    if (total > gross) throw new SalaryError('Deductions cannot be more than the earnings');
    return { gross: gross / 100, totalDeductions: total / 100, net: (gross - total) / 100 };
}

async function employee(email: string) {
    const user = await getUser(email);
    if (!user || user.role !== EMPLOYEE_ROLE) throw new SalaryError('Salaries are for employee accounts');
    return user;
}

export async function setSalaryStructure(email: string, body: unknown) {
    await employee(email);
    const structure: SalaryStructure = { ...amounts(body, EARNING_KEYS), ...amounts(body, DEDUCTION_KEYS) };
    salaryTotals(structure, structure);
    await Mongo.getInstance().db.collection('users').updateOne({ email }, { $set: { salaryStructure: structure } });
    return getUser(email);
}

let indexReady = false;
async function ensureIndex(): Promise<void> {
    if (indexReady) return;
    try {
        await salaries().createIndex({ user: 1, month: 1 }, { unique: true });
        indexReady = true;
    } catch (e) { Log.log('[salary] could not create the unique index (continuing):', e); }
}

/** One record for an employee's month: each amount from the request, else from their structure. */
export async function createSalary(body: any, admin: string): Promise<SalaryRecord> {
    const user = await employee(String(body?.user ?? ''));
    if (!validMonth(body?.month)) throw new SalaryError('month must be YYYY-MM');
    const merged: any = { ...((user as any).salaryStructure ?? {}) };
    for (const k of [...EARNING_KEYS, ...DEDUCTION_KEYS]) if (body[k] !== undefined) merged[k] = body[k];
    const earnings = amounts(merged, EARNING_KEYS), deductions = amounts(merged, DEDUCTION_KEYS);
    const record: SalaryRecord = { user: user.email, month: body.month, earnings, deductions, ...salaryTotals(earnings, deductions), status: 'pending', createdAt: new Date(), createdBy: admin };
    await ensureIndex();
    const taken = new SalaryError(`${user.name} already has a salary record for ${body.month}`, 409);
    if (await salaries().findOne({ user: user.email, month: body.month })) throw taken;
    try {
        const r = await salaries().insertOne(record as any);
        return { ...record, _id: r.insertedId };
    } catch (e: any) {
        if (e?.code === 11000) throw taken;
        throw e;
    }
}

function idOf(id: string): ObjectId {
    if (!ObjectId.isValid(id)) throw new SalaryError('Salary record not found', 404);
    return new ObjectId(id);
}

export async function getSalary(id: string): Promise<SalaryRecord | null> {
    return ObjectId.isValid(id) ? ((await salaries().findOne({ _id: new ObjectId(id) })) as SalaryRecord | null) : null;
}

async function refuseUnlessPending(_id: ObjectId): Promise<never> {
    const existing: any = await salaries().findOne({ _id });
    if (!existing) throw new SalaryError('Salary record not found', 404);
    throw new SalaryError(`This salary is already ${existing.status}`, 409);
}

export async function markSalaryPaid(id: string, body: any, admin: string): Promise<SalaryRecord> {
    if (!validDate(body?.paidOn)) throw new SalaryError('paidOn must be a date (YYYY-MM-DD)');
    const paymentRef = typeof body.paymentRef === 'string' ? body.paymentRef.trim().slice(0, 100) : '';
    const _id = idOf(id);
    const r: any = await salaries().findOneAndUpdate({ _id, status: 'pending' },
        { $set: { status: 'paid', paidOn: body.paidOn, paidAt: new Date(), paidBy: admin, ...(paymentRef ? { paymentRef } : {}) } }, { returnOriginal: false });
    return r?.value ?? refuseUnlessPending(_id);
}

export async function deletePendingSalary(id: string): Promise<void> {
    const _id = idOf(id);
    const r = await salaries().deleteOne({ _id, status: 'pending' });
    if (!r.deletedCount) await refuseUnlessPending(_id);
}

/** What a browser gets: the record without the file id, with whether a slip can be downloaded. */
export function salaryView(r: any) {
    const { slipFileId, ...rest } = r;
    return { ...rest, hasSlip: !!slipFileId };
}

export async function listSalaries(filter: { user?: string; month?: string }): Promise<any[]> {
    const rows = await salaries().find({ ...(filter.user ? { user: filter.user } : {}), ...(filter.month ? { month: filter.month } : {}) }).sort({ month: -1, user: 1 }).toArray();
    const names = new Map((await getAllUsers()).map((u) => [u.email, u]));
    return rows.map((r: any) => ({ ...salaryView(r), name: names.get(r.user)?.name, username: names.get(r.user)?.username }));
}
