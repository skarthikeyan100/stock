import Log from '../util/Log';
import { revokeSessions, getOrCreateUser, getUser, toClientUser, isAdminEmail } from '../user';
import { CONTRACTOR_ROLE } from '../contractors/types';
import { getContractorByEmail } from '../contractors/store';
import { currentVersion, upcomingVersion } from '../contractors/agreements';
import { submissionBlock } from '../contractors/store';
import { toContractorClient } from '../contractors/clientUser';
import { setContractorCookie, shouldRotate } from '../contractors/session';
import { RateLimiter } from '../contractors/rateLimit';
import { EMPLOYEE_ROLE, PASSWORD_RULE, authenticateEmployee, normalizeUsername, setEmployeePassword, validPassword, verifyPassword } from '../employee';
import { OAuth2Client } from 'google-auth-library';
import express from 'express';
import { asyncRouter } from './asyncRouter';
import { pushUserToOrderProcess, sessionCookieValue, parseSession, parseActAs, actAsCookieValue, authenticateRealAdmin, getActiveUser, sessionRevoked, invalidateUserCache, SESSION_MAX_AGE_MS, ACTAS_MAX_AGE_MS } from './session';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID; // presence is enforced at start-up (server.ts)
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

const router = asyncRouter();

// Password guessing: a username allows 10 tries in 5 minutes (a successful sign-in clears them), an address 30 a minute.
const usernameLimiter = new RateLimiter(10, 5 * 60_000);
const addressLimiter = new RateLimiter(30, 60_000);
const clientIp = (req: express.Request) => String(req.get('cf-connecting-ip') || req.ip || req.socket.remoteAddress || '');
const setSessionCookie = (res: express.Response, value: string) => res.cookie('session', value, { signed: true, httpOnly: true, secure: true, sameSite: 'lax', maxAge: SESSION_MAX_AGE_MS });

// ============================== Auth ==============================

router.post('/auth/login', async function (req, res) {
    try {
        const { credential } = req.body;
        if (!credential) {
            res.status(400).json({ error: 'credential (Google ID token) is required' });
            return;
        }
        let payload: { email?: string; email_verified?: boolean; name?: string; picture?: string };
        try {
            const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
            payload = ticket.getPayload() ?? {};
        } catch (e) {
            Log.log('Google ID token verification failed:', e);
            res.status(401).json({ error: 'Invalid credential' });
            return;
        }
        const { email, name, picture } = payload;
        if (!email) {
            res.status(400).json({ error: 'Verified token had no email' });
            return;
        }
        // An unverified Google address can be set to anything the account holder likes (including an ADMIN_EMAILS entry).
        if (payload.email_verified !== true) {
            res.status(401).json({ error: 'Google account email is not verified' });
            return;
        }
        // Invite-only (spec v2.1 section 3): Google sign-in is for the owner/admin accounts alone; nobody else is created or signed in here.
        // Contractors enter through their invite link, employees through /auth/employee-login. Only a minimal log line is kept for an unlisted email.
        if (!isAdminEmail(email)) {
            Log.log('[auth] Google sign-in refused: not an admin account (invitation only)');
            res.status(403).json({ error: 'This portal is by invitation only.' });
            return;
        }
        const user = await getOrCreateUser(email, name as string, picture as string);
        if (user.enabled === false) {
            res.status(403).json({ error: 'Account disabled' });
            return;
        }
        invalidateUserCache(user.email);
        await pushUserToOrderProcess(user, 'login');
        res.cookie('session', sessionCookieValue(user.email), { signed: true, httpOnly: true, secure: true, sameSite: 'lax', maxAge: 30 * 24 * 60 * 60 * 1000 });
        res.clearCookie('actas'); // a new login never inherits an old acting-as
        res.json(toClientUser(user));
    } catch (e) {
        Log.log('Login error:', e);
        res.sendStatus(500);
    }
});

router.post('/auth/employee-login', async function (req, res) {
    const username = normalizeUsername(req.body?.username);
    if (!addressLimiter.allow(clientIp(req)) || !usernameLimiter.allow(username)) {
        res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.' });
        return;
    }
    const user = await authenticateEmployee(username, req.body?.password);
    if (!user) { res.status(401).json({ error: 'Wrong username or password' }); return; }
    usernameLimiter.reset(username);
    invalidateUserCache(user.email);
    await pushUserToOrderProcess(user, 'login');
    setSessionCookie(res, sessionCookieValue(user.email));
    res.clearCookie('actas');
    res.json(toClientUser(user));
});

// An employee changes their own password: the real session only (never an admin acting as them), with the current password.
router.post('/auth/change-password', async function (req, res) {
    const session = parseSession(req);
    const user = session ? await getUser(session.email) : null;
    if (!user || sessionRevoked(req, user) || user.enabled === false) { res.status(401).json({ error: 'Not logged in' }); return; }
    if (parseActAs(req) || user.role !== EMPLOYEE_ROLE) { res.status(403).json({ error: 'Only an employee can change their own password' }); return; }
    const { currentPassword, newPassword } = req.body ?? {};
    if (!validPassword(newPassword)) { res.status(400).json({ error: PASSWORD_RULE }); return; }
    const key = user.username ?? user.email;
    if (!usernameLimiter.allow(key)) { res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.' }); return; }
    if (typeof currentPassword !== 'string' || !(await verifyPassword(currentPassword, user.passwordHash))) { res.status(400).json({ error: 'The current password is wrong' }); return; }
    usernameLimiter.reset(key);
    const revokedUpTo = await setEmployeePassword(user.email, newPassword);
    invalidateUserCache(user.email);
    setSessionCookie(res, sessionCookieValue(user.email, revokedUpTo + 1)); // issued just after the revocation, so only this browser stays signed in
    res.json({ ok: true });
});

router.get('/auth/me', async function (req, res) {
    const session = parseSession(req);
    const email = session?.email;
    if (!session || !email) {
        res.status(401).json({ error: 'Not logged in' });
        return;
    }
    const user = await getUser(email);
    if (!user || sessionRevoked(req, user)) {
        res.status(401).json({ error: 'Unknown user' });
        return;
    }
    // A contractor gets a contractor-safe view (no capital, limits or broker fields), and a sliding, rotated cookie (src/contractors/session.ts).
    if (user.role === CONTRACTOR_ROLE && user.enabled !== false) {
        const c = await getContractorByEmail(user.email);
        if (!c) { res.status(401).json({ error: 'Unknown user' }); return; }
        if (shouldRotate(session.issuedAt)) setContractorCookie(res, user.email, c.type);
        const required = await currentVersion();
        res.json(toContractorClient(c, { agreementVersionRequired: required, upcomingAgreement: await upcomingVersion(), blockedReason: submissionBlock(c, required) }));
        return;
    }
    // Re-issue a legacy (timestamp-less) cookie so it picks up server-side expiry and revocation.
    if (session.legacy) res.cookie('session', sessionCookieValue(user.email), { signed: true, httpOnly: true, secure: true, sameSite: 'lax', maxAge: SESSION_MAX_AGE_MS });
    if (user.enabled === false) {
        res.status(403).json({ error: 'Account disabled' });
        return;
    }
    // A resumed session (cookie only, no fresh POST /auth/login) would
    // otherwise never re-sync this user's settings into the order process's
    // in-memory cache after a restart - refresh it here too, on every session
    // check, so a stale/empty cache entry doesn't silently fall back to
    // hardcoded defaults (e.g. investmentAmount=0) for manual order sizing.
    // Admin acting as another user: answer with the target (so the whole UI is theirs) plus who is really behind it. An acting-as cookie
    // that no longer holds (target gone/disabled/now an admin, or this user is no longer an admin) is dropped and the admin is themself again.
    const act = parseActAs(req);
    if (act) {
        const target = user.role === 'admin' ? await getActiveUser(act.target) : null;
        if (target && target.enabled !== false && target.role !== 'admin') {
            await pushUserToOrderProcess(target, 'session check (acting as)');
            res.json({ ...toClientUser(target), actingAs: { admin: user.email, adminName: user.name } });
            return;
        }
        res.clearCookie('actas');
    }
    await pushUserToOrderProcess(user, 'session check');
    res.json(toClientUser(user));
});

// Admin "use as another user". Authorised by the REAL session (never the effective identity, which is the target while acting).
router.post('/admin/act-as', async function (req, res) {
    const auth = await authenticateRealAdmin(req);
    if ('error' in auth) { res.status(auth.status).json({ error: auth.error }); return; }
    const email = typeof req.body?.email === 'string' ? req.body.email : '';
    if (!email) { res.status(400).json({ error: 'email is required' }); return; }
    if (email === auth.admin) { res.status(400).json({ error: 'You cannot act as yourself' }); return; }
    const target = await getUser(email);
    if (!target) { res.status(404).json({ error: 'User not found' }); return; }
    if (target.role === 'admin') { res.status(400).json({ error: 'You cannot act as another admin' }); return; }
    if (target.enabled === false) { res.status(400).json({ error: 'That account is disabled' }); return; }
    res.cookie('actas', actAsCookieValue(target.email, auth.admin), { signed: true, httpOnly: true, secure: true, sameSite: 'lax', maxAge: ACTAS_MAX_AGE_MS });
    res.json({ ok: true, target: target.email });
});

router.post('/act-as/stop', async function (req, res) {
    const auth = await authenticateRealAdmin(req);
    if ('error' in auth) { res.status(auth.status).json({ error: auth.error }); return; }
    res.clearCookie('actas');
    res.json({ ok: true });
});

router.post('/auth/logout', async function (req, res) {
    // Revokes the user's sessions server-side too (not just this browser's copy), so a leaked or copied cookie stops working.
    // The REAL session identity: while an admin is acting as a trader, logging out must never revoke the trader's sessions.
    const email = parseSession(req)?.email;
    if (email) {
        try {
            await revokeSessions(email);
            invalidateUserCache(email);
        } catch (e) {
            // Surfaced, and the cookie is NOT cleared: reporting success would leave a copied cookie valid for up to 30 days.
            Log.log('[frontend] session revoke on logout failed:', e);
            res.status(500).json({ error: 'Logout could not be completed - try again' });
            return;
        }
    }
    res.clearCookie('session');
    res.clearCookie('actas');
    res.sendStatus(200);
});


export default router;
