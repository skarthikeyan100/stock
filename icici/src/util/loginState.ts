// Whether a broker/feed has been logged in today, kept in a small file per name (data/login-state/<name>.json) so every process, and the next
// start, can read it. The first start of a day finds nothing logged in: sessions of an earlier day are then not used or checked and failed connects are
// not retried (nothing can succeed before the login). A login, or a connect that worked, marks the name logged in for the day; from then on a
// restart or a dropped link is retried as usual.
import fs from 'fs';
import path from 'path';

const dir = (): string => process.env.LOGIN_STATE_DIR || path.join(__dirname, '../../data/login-state');

function today(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fileOf(name: string): string {
    return path.join(dir(), `${name}.json`);
}

export function markLoggedIn(name: string): void {
    try {
        fs.mkdirSync(dir(), { recursive: true });
        const tmp = `${fileOf(name)}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ loggedIn: true, date: today(), at: new Date().toISOString() }));
        fs.renameSync(tmp, fileOf(name));
    } catch { /* the state is an optimisation: a failed write must never break a login */ }
}

export function markLoggedOut(name: string): void {
    try { fs.rmSync(fileOf(name), { force: true }); } catch { /* ignore */ }
}

// `existingSessionFile`: a session saved before this state file existed counts as today's login when that file was written today (seeds the state).
export function isLoggedInToday(name: string, existingSessionFile?: string): boolean {
    try {
        const state = JSON.parse(fs.readFileSync(fileOf(name), 'utf-8'));
        return state?.loggedIn === true && state?.date === today();
    } catch { /* no state yet */ }
    if (existingSessionFile) {
        try {
            const m = fs.statSync(existingSessionFile).mtime;
            if (m.toDateString() === new Date().toDateString()) { markLoggedIn(name); return true; }
        } catch { /* no file */ }
    }
    return false;
}

// Any broker or the tick feed logged in today: the platform is in the "logged in" state, in which dropped links are retried.
export function platformLoggedIn(): boolean {
    return ['prism', 'kite', 'ant', 'breeze'].some((n) => isLoggedInToday(n));
}
