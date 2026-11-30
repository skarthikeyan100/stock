/**
 * Employee accounts. Admin creates them with a username and a password; they sign in with those (there is no email). The account key stays
 * `users.email`, filled with `<username>@employee.invalid` (never mailed, never shown): trades, sessions and notifications are keyed by it, and
 * an id without '@' would be taken for a strategy (src/util/realUser.ts). Passwords are stored as `scrypt$<salt>$<hash>`.
 */
import * as crypto from 'crypto';
import Mongo from './tools/mongo';
import Log from './util/Log';
import { User, getUser, levelDefaultsFor, withCanonicalFields } from './user';

export const EMPLOYEE_ROLE = 'employee';
export const EMPLOYEE_EMAIL_DOMAIN = 'employee.invalid';
export const USERNAME_RULE = 'Username: 3 to 32 characters (lower-case letters, digits, dot, underscore, hyphen), starting with a letter or digit';
export const PASSWORD_RULE = 'Password: 8 to 128 characters';

export const normalizeUsername = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');
export const validUsername = (v: unknown): boolean => typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{2,31}$/.test(v);
export const validPassword = (v: unknown): boolean => typeof v === 'string' && v.length >= 8 && v.length <= 128;
export const employeeEmail = (username: string): string => `${username}@${EMPLOYEE_EMAIL_DOMAIN}`;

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

export async function createEmployee(a: { username: unknown; name: unknown; password: unknown; lossLimit?: number; lotLimit?: number }): Promise<User> {
    const username = normalizeUsername(a.username);
    const name = typeof a.name === 'string' ? a.name.trim().slice(0, 100) : '';
    if (!validUsername(username)) throw new Error(USERNAME_RULE);
    if (!name) throw new Error('Name is required');
    if (!validPassword(a.password)) throw new Error(PASSWORD_RULE);
    await ensureIndexes();
    const email = employeeEmail(username);
    if (await users().findOne({ $or: [{ email }, { username }] })) throw new Error('That username is taken');
    const defaults = levelDefaultsFor('beginner');
    const lotLimit = a.lotLimit ?? 10;
    const user: User = {
        email, username, name, picture: '', passwordHash: await hashPassword(a.password as string),
        lossLimit: a.lossLimit ?? 15000, lotLimit, lotCount: lotLimit, investmentMode: 'investmentAmount',
        accountCapital: defaults.accountCapital, investmentAmount: defaults.accountCapital, useGTT: true, role: EMPLOYEE_ROLE, createdAt: new Date(), enabled: true,
        emailVerified: false, phoneVerified: false, addressVerified: false, dobVerified: false, panVerified: false, aadharVerified: false,
        profitSplitPercent: defaults.profitSplitPercent, entityType: 'individual', gstVerified: false,
    };
    try {
        await users().insertOne({ ...user });
    } catch (e: any) {
        if (e?.code === 11000) throw new Error('That username is taken');
        throw e;
    }
    return withCanonicalFields(user);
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
