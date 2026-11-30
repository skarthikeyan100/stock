/**
 * Employee accounts: Admin creates them with a username and password, they sign in with those, change their own password, and Admin can reset
 * it. Invitation links are for Analysts only. Real routes on a throwaway local Mongo database.
 * Run: npx tsc, then node ./dist/test/employeeAuth.test.js
 */
process.env.ORDER_IPC_SOCKET = `/tmp/no-such-order-${process.pid}.sock`; // never reach the live trading process
require('dotenv').config();
for (const k of ['GMAIL_USER', 'GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN']) delete process.env[k];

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
import { employeeEmail, hashPassword, validPassword, validUsername, verifyPassword } from '../employee';
import { sessionCookieValue } from '../routes/session';
import authRoutes from '../routes/auth';
import usersRoutes from '../routes/users';
import ownerRoutes from '../routes/ownerContractors';

const SECRET = 'test-secret';
const ADMIN = 'boss@example.com';
let failed = 0;
function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) { failed++; process.exitCode = 1; }
}
const cookieFor = (email: string) => `session=${encodeURIComponent('s:' + signature.sign(sessionCookieValue(email), SECRET))}`;
const cookieFromRes = (res: any): string => {
    const raw = (res.headers['set-cookie'] ?? []).find((c: string) => c.startsWith('session=') && !c.startsWith('session=;'));
    return raw ? raw.split(';')[0] : '';
};
const noHash = (body: unknown) => !JSON.stringify(body).includes('passwordHash') && !JSON.stringify(body).includes('scrypt$');
const pause = () => new Promise((r) => setTimeout(r, 15));

async function main() {
    const mongo = await openTempMongo('employee');
    const app = express();
    app.use(bodyParser.json());
    app.use(cookieParser(SECRET));
    app.use(remoteCaller);
    app.use(authRoutes);
    app.use(usersRoutes);
    app.use(ownerRoutes);
    const users = () => Mongo.getInstance().db.collection('users');
    try {
        await users().insertOne({ email: ADMIN, name: 'Boss', role: 'admin', enabled: true });
        const admin = cookieFor(ADMIN);
        let ip = 0;
        const login = (username: string, password: string, from = `198.51.100.${++ip}`) => request(app).post('/auth/employee-login').set('cf-connecting-ip', from).send({ username, password });

        console.log('rules and hashing:');
        assert(validUsername('ramesh01') && validUsername('a.b-c_1') && !validUsername('ab') && !validUsername('Ramesh') && !validUsername('x@y') && !validUsername('.abc') && !validUsername('a'.repeat(33)), 'username rule');
        assert(validPassword('12345678') && !validPassword('1234567') && !validPassword('a'.repeat(129)) && !validPassword(12345678 as any), 'password: 8 to 128 characters');
        const h1 = await hashPassword('correct horse'), h2 = await hashPassword('correct horse');
        assert(h1 !== h2 && !h1.includes('correct'), 'salted: two hashes of one password differ and hide it');
        assert(await verifyPassword('correct horse', h1) && !(await verifyPassword('wrong horse', h1)) && !(await verifyPassword('correct horse', '')) && !(await verifyPassword('correct horse', 'garbage')), 'verify');
        assert(employeeEmail('ramesh01') === 'ramesh01@employee.invalid', 'the account key keeps an @, so it is never mistaken for a strategy');

        console.log('admin creates an employee:');
        let r = await request(app).post('/users').set('Cookie', admin).send(sampleEmployee({ username: 'ramesh01', name: 'Ramesh', password: 'first-pass-1', role: 'admin', lossLimit: 5000, lotLimit: 4 }));
        assert(r.status === 200 && r.body.role === 'employee' && r.body.username === 'ramesh01' && r.body.email === 'ramesh01@employee.invalid' && r.body.lossLimit === 5000 && r.body.lotLimit === 4, 'created as an employee even when the body asks for admin');
        assert(noHash(r.body), 'the create response carries no password hash');
        const stored: any = await users().findOne({ username: 'ramesh01' });
        assert(!!stored?.passwordHash && !stored.passwordHash.includes('first-pass-1'), 'stored hashed');
        r = await request(app).post('/users').set('Cookie', admin).send(sampleEmployee({ username: 'ramesh01', name: 'Other', password: 'first-pass-1' }));
        assert(r.status === 409, 'a taken username is refused');
        r = await request(app).post('/users').set('Cookie', admin).send(sampleEmployee({ username: 'Bad Name', name: 'X' }));
        assert(r.status === 400, 'a bad username is refused');
        r = await request(app).post('/users').set('Cookie', admin).send(sampleEmployee({ username: 'suresh', name: 'Suresh', password: 'short' }));
        assert(r.status === 400 && !(await users().findOne({ username: 'suresh' })), 'a short password creates nothing');
        r = await request(app).get('/users').set('Cookie', admin);
        assert(r.status === 200 && r.body.length === 2 && noHash(r.body), 'the user list carries no password hash');

        console.log('sign-in:');
        r = await login('ramesh01', 'wrong-password');
        const wrong = r.body.error;
        assert(r.status === 401 && !cookieFromRes(r), 'a wrong password is refused');
        r = await login('nobody', 'wrong-password');
        assert(r.status === 401 && r.body.error === wrong, 'an unknown username gets the same answer');
        r = await login('  Ramesh01 ', 'first-pass-1');
        let emp = cookieFromRes(r);
        assert(r.status === 200 && !!emp && r.body.role === 'employee' && noHash(r.body), 'the right password signs in (username is not case-sensitive)');
        r = await request(app).get('/auth/me').set('Cookie', emp);
        assert(r.status === 200 && r.body.username === 'ramesh01' && noHash(r.body), '/auth/me answers the employee without the hash');
        r = await request(app).post('/users').set('Cookie', emp).send(sampleEmployee({ username: 'sneaky' }));
        assert(r.status === 403, 'an employee cannot create accounts');
        await users().updateOne({ username: 'ramesh01' }, { $set: { enabled: false } });
        r = await login('ramesh01', 'first-pass-1');
        assert(r.status === 401 && r.body.error === wrong, 'a disabled account cannot sign in');
        await users().updateOne({ username: 'ramesh01' }, { $set: { enabled: true, role: 'admin' } });
        r = await login('ramesh01', 'first-pass-1');
        assert(r.status === 401, 'only employees sign in with a password (never an admin account)');
        await users().updateOne({ username: 'ramesh01' }, { $set: { role: 'employee' } });

        console.log('change own password:');
        const second = cookieFromRes(await login('ramesh01', 'first-pass-1')); // another device
        await pause();
        const change = (cookie: string, currentPassword: string, newPassword: string) => request(app).post('/auth/change-password').set('Cookie', cookie).send({ currentPassword, newPassword });
        r = await change(emp, 'not-my-password', 'second-pass-2');
        assert(r.status === 400, 'the current password must be right');
        r = await change(emp, 'first-pass-1', 'short');
        assert(r.status === 400, 'the new password must meet the rule');
        r = await request(app).post('/auth/change-password').send({ currentPassword: 'first-pass-1', newPassword: 'second-pass-2' });
        assert(r.status === 401, 'needs a session');
        r = await change(admin, 'anything-1', 'second-pass-2');
        assert(r.status === 403, 'an admin account has no password to change');
        r = await request(app).post('/admin/act-as').set('Cookie', admin).send({ email: 'ramesh01@employee.invalid' });
        const actas = (r.headers['set-cookie'] ?? []).find((c: string) => c.startsWith('actas='))?.split(';')[0];
        r = await change(`${admin}; ${actas}`, 'first-pass-1', 'second-pass-2');
        assert(r.status === 403, 'not while an admin is acting as the employee');
        r = await change(emp, 'first-pass-1', 'second-pass-2');
        const fresh = cookieFromRes(r);
        assert(r.status === 200 && !!fresh, 'changed, with a new session cookie');
        assert((await request(app).get('/auth/me').set('Cookie', fresh)).status === 200, 'the new cookie works at once');
        assert((await request(app).get('/auth/me').set('Cookie', second)).status === 401 && (await request(app).get('/auth/me').set('Cookie', emp)).status === 401, 'every older session ends');
        assert((await login('ramesh01', 'first-pass-1')).status === 401, 'the old password no longer works');
        r = await login('ramesh01', 'second-pass-2');
        emp = cookieFromRes(r);
        assert(r.status === 200, 'the new password works');

        console.log('admin reset:');
        await pause();
        const url = '/users/ramesh01%40employee.invalid/password';
        r = await request(app).post(url).set('Cookie', emp).send({ password: 'third-pass-3' });
        assert(r.status === 403, 'an employee cannot use the reset route');
        r = await request(app).post(url).set('Cookie', admin).send({ password: 'tiny' });
        assert(r.status === 400, 'the rule applies to a reset');
        r = await request(app).post('/users/boss%40example.com/password').set('Cookie', admin).send({ password: 'third-pass-3' });
        assert(r.status === 400, 'only an employee account gets a password');
        r = await request(app).post(url).set('Cookie', admin).send({ password: 'third-pass-3' });
        assert(r.status === 200 && noHash(r.body), 'reset');
        assert((await request(app).get('/auth/me').set('Cookie', emp)).status === 401, 'the reset ends their sessions');
        assert((await login('ramesh01', 'third-pass-3')).status === 200, 'they sign in with the new one');

        console.log('removed routes:');
        const me = cookieFromRes(await login('ramesh01', 'third-pass-3'));
        const base = '/users/ramesh01%40employee.invalid';
        assert((await request(app).post(`${base}/delete-account`).set('Cookie', me).send({ confirm: 'DELETE' })).status === 404, 'no self-delete');
        assert((await request(app).patch(`${base}/role`).set('Cookie', admin).send({ role: 'admin' })).status === 404, 'no role change: an employee cannot become an admin');
        assert((await request(app).patch(`${base}/entity-type`).set('Cookie', me).send({ entityType: 'company' })).status === 404
            && (await request(app).patch(`${base}/company-profile`).set('Cookie', me).send({ gstin: '33ABCDE1234F1Z5' })).status === 404, 'no company / GSTIN routes');

        console.log('invitations are for analysts only:');
        r = await request(app).post('/owner/invites').set('Cookie', admin).send({ type: 'INDIVIDUAL' });
        assert(r.status === 400 && (await Mongo.getInstance().db.collection('invites').countDocuments({})) === 0, 'an Individual invite is refused');
        r = await request(app).post('/owner/invites').set('Cookie', admin).send({ type: 'BUSINESS' });
        assert(r.status === 200 && r.body.type === 'BUSINESS', 'an Analyst invite is created');

        console.log('guessing is limited:');
        await request(app).post('/users').set('Cookie', admin).send(sampleEmployee({ username: 'guessme', name: 'G', password: 'right-pass-9' }));
        const statuses: number[] = [];
        for (let i = 0; i < 12; i++) statuses.push((await login('guessme', `wrong-${i}-pass`)).status);
        assert(statuses.slice(0, 10).every((s) => s === 401) && statuses.slice(10).every((s) => s === 429), 'ten wrong tries for one username, then 429');
        assert((await login('guessme', 'right-pass-9')).status === 429, 'even the right password waits');
        const fromOne: number[] = [];
        for (let i = 0; i < 32; i++) fromOne.push((await login(`spray${i}`, 'wrong-pass-0', '192.0.2.99')).status);
        assert(fromOne.slice(0, 30).every((s) => s === 401) && fromOne.slice(30).every((s) => s === 429), 'thirty tries a minute from one address');
    } finally {
        await mongo.close();
    }
    console.log(failed ? `\n${failed} FAILED` : '\nALL TESTS PASSED');
    process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
