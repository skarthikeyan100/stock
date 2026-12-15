/**
 * Employee accounts. Admin creates them with a username, a password and their employment details, which generate the offer letter
 * (src/offerLetter.ts); they sign in with username and password (there is no email). The account key stays
 * `users.email`, filled with `<username>@employee.invalid` (never mailed, never shown): trades, sessions and notifications are keyed by it, and
 * an id without '@' would be taken for a strategy (src/util/realUser.ts). Passwords are stored as `scrypt$<salt>$<hash>`.
 */
import * as crypto from 'crypto';
import Mongo from './tools/mongo';
import Log from './util/Log';
import { User, getUser, levelDefaultsFor, withCanonicalFields } from './user';
import { DEFAULT_DESIGNATION } from './employer';
import { SalaryError, parseStructure } from './salaryAmounts';
import { buildOfferLetterPdf } from './offerLetter';
import { OFFER_LETTER_BUCKET, savePdf } from './employeeFiles';
import { nextSequence } from './util/sequence';

export const EMPLOYEE_ROLE = 'employee';
export const EMPLOYEE_EMAIL_DOMAIN = 'employee.invalid';
export const USERNAME_RULE = 'Username: 3 to 32 characters (lower-case letters, digits, dot, underscore, hyphen), starting with a letter or digit';
export const PASSWORD_RULE = 'Password: 6 to 128 characters';

export const normalizeUsername = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');
export const validUsername = (v: unknown): boolean => typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{2,31}$/.test(v);
export const validPassword = (v: unknown): boolean => typeof v === 'string' && v.length >= 6 && v.length <= 128;
export const employeeEmail = (username: string): string => `${username}@${EMPLOYEE_EMAIL_DOMAIN}`;

/** A refused request about an account; routes answer it with this status. */
export class EmployeeError extends Error {
    constructor(message: string, public readonly status = 400) { super(message); }
}

const KEY_BYTES = 64;
const scrypt = (password: string, salt: Buffer) => new Promise<Buffer>((resolve, reject) =>
    crypto.scrypt(password, salt, KEY_BYTES, (err, key) => (err ? reject(err) : resolve(key))));

export async function hashPassword(password: string): Promise<string> {
    const salt = crypto.randomBytes(16);
    return `scrypt$${salt.toString('base64')}$${(await scrypt(password, salt)).toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
    const [scheme, salt, hash] = String(stored ?? '').split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const expected = Buffer.from(hash, 'base64');
    if (expected.length !== KEY_BYTES) return false;
    return crypto.timingSafeEqual(await scrypt(password, Buffer.from(salt, 'base64')), expected);
}

const users = () => Mongo.getInstance().db.collection('users');

let indexReady = false;
async function ensureIndexes(): Promise<void> {
    if (indexReady) return;
    try {
        await users().createIndex({ email: 1 }, { unique: true });
        await users().createIndex({ username: 1 }, { unique: true, sparse: true });
        indexReady = true;
    } catch (e) { Log.log('[employee] could not create the unique user indexes (continuing):', e); }
}

export interface NewEmployee {
    username: unknown; name: unknown; password: unknown; lossLimit?: number; lotLimit?: number;
    address?: unknown; city?: unknown; pincode?: unknown; mobile: unknown; contactEmail?: unknown;
    designation?: unknown; dateOfJoining?: unknown; level?: unknown; managerName?: unknown; salary: unknown;
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const need = (ok: boolean, message: string) => { if (!ok) throw new EmployeeError(message); };
const todayIst = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

/** The employment details an offer letter needs, checked. */
function employmentDetails(a: NewEmployee) {
    const address = text(a.address, 200), city = text(a.city, 60), pincode = text(a.pincode, 6), mobile = text(a.mobile, 20);
    const contactEmail = text(a.contactEmail, 120).toLowerCase(), managerName = text(a.managerName, 80);
    const designation = text(a.designation, 80) || DEFAULT_DESIGNATION, dateOfJoining = text(a.dateOfJoining, 10) || todayIst();
    need(!pincode || /^\d{6}$/.test(pincode), 'PIN code must be 6 digits');
    need(/^(\+91)?\d{10}$/.test(mobile.replace(/[\s-]/g, '')), 'Mobile must be a 10 digit number (+91 optional)');
    need(!contactEmail || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail), 'Email is not valid');
    need(isDate(dateOfJoining), 'Date of joining must be YYYY-MM-DD');
    let salaryStructure;
    try { salaryStructure = parseStructure(a.salary); } catch (e) { if (e instanceof SalaryError) throw new EmployeeError(`Salary: ${e.message}`); throw e; }
    return { ...(address ? { address } : {}), ...(city ? { city } : {}), ...(pincode ? { pincode } : {}), phone: mobile, designation, dateOfJoining, salaryStructure, ...(contactEmail ? { contactEmail } : {}), ...(managerName ? { managerName } : {}) };
}

export async function createEmployee(a: NewEmployee): Promise<User> {
    const username = normalizeUsername(a.username);
    const name = text(a.name, 100);
    need(validUsername(username), USERNAME_RULE);
    need(!!name, 'Name is required');
    need(validPassword(a.password), PASSWORD_RULE);
    const details = employmentDetails(a);
    await ensureIndexes();
    const email = employeeEmail(username);
    const taken = new EmployeeError('That username is taken', 409);
    if (await users().findOne({ $or: [{ email }, { username }] })) throw taken;
    need(a.level === undefined || a.level === 'beginner' || a.level === 'advanced', 'Level must be beginner or advanced');
    const level = a.level === 'advanced' ? 'advanced' : 'beginner';
    const defaults = levelDefaultsFor(level);
    const lotLimit = a.lotLimit ?? 10;
    const today = todayIst(), year = today.slice(0, 4);
    const employeeId = `EMP-${String(await nextSequence('employeeId')).padStart(3, '0')}`;
    const offerRef = `OFFER/${year}/${String(await nextSequence(`offerRef-${year}`)).padStart(3, '0')}`;
    // The letter is made before the account: if it cannot be built and signed, nothing is created.
    const letter = await buildOfferLetterPdf({
        ref: offerRef, date: today, name, address: details.address, city: details.city, pincode: details.pincode, mobile: details.phone, contactEmail: details.contactEmail,
        designation: details.designation, dateOfJoining: details.dateOfJoining, managerName: details.managerName, salary: details.salaryStructure,
    });
    const user: User = {
        email, username, name, picture: '', passwordHash: await hashPassword(a.password as string), employeeId, offerRef, ...details,
        ...(a.lossLimit !== undefined ? { lossLimit: a.lossLimit } : {}), lotLimit, lotCount: lotLimit, investmentMode: level === 'advanced' ? 'investmentAmount' : 'lotCount',
        accountCapital: defaults.accountCapital, investmentAmount: defaults.accountCapital, useGTT: true, role: EMPLOYEE_ROLE, createdAt: new Date(), enabled: true,
        emailVerified: false, phoneVerified: false, addressVerified: false, dobVerified: false, panVerified: false, aadharVerified: false,
        profitSplitPercent: defaults.profitSplitPercent, entityType: 'individual', gstVerified: false,
        ...(level === 'advanced' ? { proficiencyLevel: 'advanced' as const, advancedSince: new Date() } : {}),
    };
    try {
        await users().insertOne({ ...user });
    } catch (e: any) {
        if (e?.code === 11000) throw taken;
        throw e;
    }
    try {
        const offerLetterId = await savePdf(OFFER_LETTER_BUCKET, `offer-letter-${username}.pdf`, letter);
        const set = { offerLetterId, offerLetterAt: new Date() };
        await users().updateOne({ email }, { $set: set });
        return withCanonicalFields({ ...user, ...set });
    } catch (e) {
        await users().deleteOne({ email }).catch(() => undefined); // no employee without their offer letter
        throw e;
    }
}

/** The enabled employee these credentials belong to, else null. A password is always hashed, so an unknown username takes as long as a wrong one. */
export async function authenticateEmployee(usernameIn: unknown, password: unknown): Promise<User | null> {
    const username = normalizeUsername(usernameIn);
    if (!validUsername(username) || !validPassword(password)) return null;
    const doc: any = await users().findOne({ username });
    if (!doc) { await hashPassword(password as string); return null; }
    if (!(await verifyPassword(password as string, doc.passwordHash))) return null;
    if (doc.role !== EMPLOYEE_ROLE || doc.enabled === false) return null;
    return getUser(doc.email);
}

/** Stores a new password and ends every session issued up to the returned instant. */
export async function setEmployeePassword(email: string, password: unknown): Promise<number> {
    if (!validPassword(password)) throw new Error(PASSWORD_RULE);
    const at = Date.now();
    const r = await users().updateOne({ email, role: EMPLOYEE_ROLE }, { $set: { passwordHash: await hashPassword(password as string), sessionsValidAfter: at } });
    if (!r.matchedCount) throw new Error('Only an employee account has a password');
    return at;
}
