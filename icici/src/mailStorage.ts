/**
 * Copies of the PDFs we email or issue, kept on this machine under ./storage/<user>/ (override the root with STORAGE_DIR; git-ignored: customer
 * documents), e.g. storage/<user>/trading-summary-<user>-<date>.pdf (one per end-of-day email). While settings.eodEmailTestRecipient is set (test
 * mode) the end-of-day copies go under storage/_test/ instead. <user> is the lower-cased email, made path-safe.
 */
import * as fs from 'fs';
import * as path from 'path';
import { normalizeEmail } from './user';

export function storageRoot(test: boolean): string {
    const base = path.resolve(process.env.STORAGE_DIR || path.join(__dirname, '..', 'storage'));
    return test ? path.join(base, '_test') : base;
}

export function userFolderName(email: string): string {
    const safe = normalizeEmail(email).replace(/[^a-z0-9._@+-]/g, '_');
    return safe.startsWith('.') || safe === '' ? `_${safe}` : safe;
}

export interface StoredFile { filename: string; content: Buffer }

/** Saves one emailed PDF into the user's folder (created if missing). Returns the stored path. */
export function storeUserFile(email: string, test: boolean, file: StoredFile): string {
    const dir = path.join(storageRoot(test), userFolderName(email));
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, path.basename(file.filename));
    fs.writeFileSync(target, file.content, { mode: 0o600 });
    return target;
}

/** Deletes everything stored for this user (live and test folders, and leftovers of the earlier welcome / upgrade emails). Returns true if anything was removed. */
export function removeUserStorage(email: string): boolean {
    let removed = false;
    for (const test of [false, true]) {
        const dir = path.join(storageRoot(test), userFolderName(email));
        for (const d of [dir, `${dir}.sending`, `${dir}.upgrade`, `${dir}.upgrade.sending`]) {
            if (fs.existsSync(d)) { fs.rmSync(d, { recursive: true, force: true }); removed = true; }
        }
    }
    return removed;
}
