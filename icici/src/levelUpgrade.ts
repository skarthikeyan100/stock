/**
 * Becoming Advanced: a Beginner REQUESTS it and an admin approves (or an admin sets it directly). Permanent: nothing here, or reachable by a user,
 * sets a level back to Beginner. Mongo collection `upgradeRequests` {user, status: 'pending'|'approved'|'rejected', createdAt, decidedAt,
 * decidedBy, note, capital}; one pending request per user (a unique partial index backs the check, so two simultaneous requests cannot both be
 * stored).
 */
import { ObjectId } from 'mongodb';
import Mongo from './tools/mongo';
import Log from './util/Log';
import { getUser, markAdvanced, levelDefaultsFor } from './user';
import { normalizeLevel } from './levelRules';
import { successfulWeeksFor } from './successfulWeeks';

const requests = () => Mongo.getInstance().db.collection('upgradeRequests');

let indexReady = false;
async function ensureIndex(): Promise<void> {
    if (indexReady) return;
    try {
        await requests().createIndex({ user: 1 }, { unique: true, partialFilterExpression: { status: 'pending' } });
        indexReady = true;
    } catch (e) { Log.log('[upgrade] could not create the pending-request index (continuing):', e); }
}

export function canRequestUpgrade(u: { proficiencyLevel?: unknown; accountClosed?: boolean; role?: string }): { ok: boolean; reason?: string } {
    if (u.role === 'employee') return { ok: false, reason: 'Employees are changed to Advanced by an admin' };
    if (normalizeLevel(u.proficiencyLevel) === 'advanced') return { ok: false, reason: 'You are already Advanced' };
    if (u.accountClosed === true) return { ok: false, reason: 'Your account is closed' };
    return { ok: true };
}

export async function createUpgradeRequest(email: string): Promise<{ id: string }> {
    const user = await getUser(email);
    if (!user) throw new Error('User not found');
    const can = canRequestUpgrade(user);
    if (!can.ok) throw new Error(can.reason);
    await ensureIndex();
    if (await requests().findOne({ user: email, status: 'pending' })) throw new Error('You already have an upgrade request waiting for an admin');
    try {
        const res = await requests().insertOne({ user: email, status: 'pending', createdAt: new Date() });
        return { id: String(res.insertedId) };
    } catch (e: any) {
        if (e?.code === 11000) throw new Error('You already have an upgrade request waiting for an admin');
        throw e;
    }
}

export async function listUpgradeRequests(status?: 'pending' | 'approved' | 'rejected'): Promise<any[]> {
    const rows = await requests().find(status ? { status } : {}).sort({ createdAt: -1 }).toArray();
    const out: any[] = [];
    for (const r of rows) {
        const user = await getUser(r.user);
        let successfulWeeks = 0;
        try { successfulWeeks = (await successfulWeeksFor(r.user)).count; } catch (e) { Log.log('[upgrade] successful weeks unavailable for', r.user, e); }
        out.push({ ...r, id: String(r._id), userName: user?.name, level: normalizeLevel(user?.proficiencyLevel), currentCapital: user?.accountCapital ?? user?.investmentAmount, successfulWeeks });
    }
    return out;
}

/** Makes the user Advanced: capital (default: the Advanced level's), and when. Idempotent. */
export async function applyAdvanced(email: string, a: { capital?: number } = {}): Promise<any> {
    const user = await getUser(email);
    if (!user) throw new Error('User not found');
    if (normalizeLevel(user.proficiencyLevel) === 'advanced') return user;
    const defaults = levelDefaultsFor('advanced');
    await markAdvanced(email, { accountCapital: a.capital ?? defaults.accountCapital, profitSplitPercent: defaults.profitSplitPercent });
    return getUser(email);
}

export async function decideUpgradeRequest(id: string, decision: 'approve' | 'reject', adminEmail: string, opts: { capital?: number; note?: string } = {}): Promise<{ user?: any; request: any }> {
    if (opts.capital !== undefined && !(typeof opts.capital === 'number' && Number.isFinite(opts.capital) && opts.capital > 0)) throw new Error('capital must be a positive number');
    let oid: ObjectId;
    try { oid = new ObjectId(id); } catch { throw new Error('Request not found'); }
    const now = new Date();
    const status = decision === 'approve' ? 'approved' : 'rejected';
    // Compare-and-set: only a PENDING request can be decided, exactly once (a double click or two admins cannot upgrade twice).
    const res: any = await requests().findOneAndUpdate(
        { _id: oid, status: 'pending' },
        { $set: { status, decidedAt: now, decidedBy: adminEmail, ...(opts.note ? { note: opts.note } : {}), ...(decision === 'approve' && opts.capital ? { capital: opts.capital } : {}) } },
        { returnDocument: 'after' }
    );
    const request = res?.value;
    if (!request) {
        const existing = await requests().findOne({ _id: oid });
        throw new Error(existing ? `Request already decided (${existing.status})` : 'Request not found');
    }
    if (decision === 'reject') return { request };
    try {
        const user = await applyAdvanced(request.user, { capital: opts.capital });
        return { user, request };
    } catch (e) {
        // The upgrade itself failed: put the request back so the admin can retry instead of losing it.
        await requests().updateOne({ _id: oid }, { $set: { status: 'pending' }, $unset: { decidedAt: '', decidedBy: '', note: '', capital: '' } });
        throw e;
    }
}
