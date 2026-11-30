import { execFile } from 'child_process';
import express from 'express';
import path from 'path';
import Log from '../util/Log';
import { asyncRouter } from './asyncRouter';
import { requireAdmin } from './session';

// The console's `status` and `status net` for the admin page's Status tab: the server runs scripts/strategy-status.sh (the one definition of
// both reports, which reads this server's own routes over loopback) and returns its text unchanged. The arguments are fixed here - nothing
// from the request reaches the command line.
const SCRIPT = path.join(__dirname, '../../scripts/strategy-status.sh');
const TIMEOUT_MS = 60_000;

export interface StatusRun { ok: boolean; output: string }

export function runStatusScript(args: string[], port: number = Number(process.env.PORT) || 3000): Promise<StatusRun> {
    return new Promise((resolve) => {
        execFile('bash', [SCRIPT, ...args, String(port)], { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
            if (!error) { resolve({ ok: true, output: stdout }); return; }
            Log.log(`[status] strategy-status.sh ${args.join(' ')} failed:`, error.message, stderr);
            resolve({ ok: false, output: stdout || (error.killed ? `status did not finish in ${TIMEOUT_MS / 1000}s\n` : 'status could not be run (see the server log)\n') });
        });
    });
}

let runner: (args: string[]) => Promise<StatusRun> = (args) => runStatusScript(args);
/** Test hook only. */
export function __setStatusRunner(r?: (args: string[]) => Promise<StatusRun>): void { runner = r ?? ((args) => runStatusScript(args)); }

// One run at a time per report: a second request while it runs gets the same answer instead of starting another.
const running = new Map<string, Promise<StatusRun>>();
async function send(res: express.Response, args: string[]): Promise<void> {
    const key = args.join(' ');
    let run = running.get(key);
    if (!run) {
        run = runner(args).finally(() => running.delete(key));
        running.set(key, run);
    }
    const { ok, output } = await run;
    res.status(ok ? 200 : 503).set('Cache-Control', 'no-store').type('text/plain').send(output);
}

const router = asyncRouter();
router.get('/admin/status', requireAdmin, (req, res) => send(res, req.query.all === 'true' ? ['all'] : []));
router.get('/admin/status/net', requireAdmin, (_req, res) => send(res, ['net']));
export default router;
