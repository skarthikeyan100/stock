/**
 * PDF copies under ./storage (src/mailStorage.ts): one folder per user, test mode in its own root, path-safe names, removed with the account.
 * Run: npx tsc && node ./dist/test/mailStorage.test.js
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let failed = false;
function assert(cond: boolean, msg: string) { console.log(`  ${cond ? 'PASS' : 'FAIL'}: ${msg}`); if (!cond) { failed = true; process.exitCode = 1; } }

process.env.STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-test-'));
import('../mailStorage').then((m) => {
    const buf = Buffer.from('%PDF-x');
    console.log('names');
    assert(m.userFolderName('Ramaraj@Gmail.com') === 'ramaraj@gmail.com', 'lower-cased email');
    assert(m.userFolderName('../../etc/passwd') === '_.._.._etc_passwd'.replace('_.._.._', '_.._.._') && !m.userFolderName('../../etc/passwd').includes('/'), 'no path separators');
    assert(m.userFolderName('..') .startsWith('_') && m.userFolderName('.hidden@x.com').startsWith('_'), 'never a dot-folder');

    console.log('copies');
    const root = process.env.STORAGE_DIR as string;
    const p = m.storeUserFile('b@x.com', false, { filename: 'trading-summary-b-2026-11-13.pdf', content: buf });
    assert(p === path.join(root, 'b@x.com', 'trading-summary-b-2026-11-13.pdf') && fs.existsSync(p), 'a copy is stored in the user folder');
    const escaped = m.storeUserFile('b@x.com', false, { filename: '../evil.pdf', content: buf });
    assert(escaped === path.join(root, 'b@x.com', 'evil.pdf'), 'a file name cannot escape the folder');
    m.storeUserFile('b@x.com', true, { filename: 'x.pdf', content: buf });
    m.storeUserFile('a@x.com', true, { filename: 'x.pdf', content: buf });
    assert(fs.existsSync(path.join(root, '_test', 'b@x.com', 'x.pdf')), 'test mode has its own root');

    console.log('account deletion');
    assert(m.removeUserStorage('B@x.com') === true, 'removeUserStorage finds the folder (case-insensitive)');
    assert(!fs.existsSync(path.join(root, 'b@x.com')) && !fs.existsSync(path.join(root, '_test', 'b@x.com')), 'live and test folders of that user are gone');
    assert(fs.existsSync(path.join(root, '_test', 'a@x.com')), "another user's folder is untouched");
    assert(m.removeUserStorage('nobody@x.com') === false, 'nothing to remove -> false');

    fs.rmSync(process.env.STORAGE_DIR as string, { recursive: true, force: true });
    console.log(failed ? 'FAILED' : 'ALL PASSED');
    process.exit(failed ? 1 : 0);
});
