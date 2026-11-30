/**
 * GET /admin/status and /admin/status/net (routes/status.ts run scripts/strategy-status.sh), and the script's FrontendStrategy rows, against a
 * fake API server and a temporary config.yml. The script's Mongo read (resting sells) is read only.
 * Run: npx tsc, then: node ./dist/test/statusApi.test.js
 */
import assert from 'assert';
import express from 'express';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import statusRoutes, { __setStatusRunner, runStatusScript } from '../routes/status';

const listen = (app: express.Express | http.RequestListener) => new Promise<{ port: number; close: () => void }>((resolve) => {
    const s = http.createServer(app as any).listen(0, '127.0.0.1', () => resolve({ port: (s.address() as any).port, close: () => s.close() }));
});
const get = (port: number, url: string) => new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode!, type: String(res.headers['content-type']), body: b })); }).on('error', reject);
});

async function routes() {
    const calls: string[][] = [];
    let fail = false;
    __setStatusRunner(async (args) => {
        calls.push(args);
        await new Promise((r) => setTimeout(r, 50));
        return fail ? { ok: false, output: 'order process not reachable\n' } : { ok: true, output: `ran ${args.join(' ')}\n  TOTAL  +1.00\n` };
    });
    const app = express();
    app.use(statusRoutes);
    const s = await listen(app);
    const a = await get(s.port, '/admin/status');
    assert.strictEqual(a.status, 200);
    assert.ok(/^text\/plain/.test(a.type), a.type);
    assert.strictEqual(a.body, 'ran \n  TOTAL  +1.00\n', 'the console text, unchanged');
    assert.strictEqual((await get(s.port, '/admin/status?all=true')).body.split('\n')[0], 'ran all');
    assert.strictEqual((await get(s.port, '/admin/status/net')).body.split('\n')[0], 'ran net');
    const before = calls.length;
    await Promise.all([get(s.port, '/admin/status'), get(s.port, '/admin/status')]);
    assert.strictEqual(calls.length, before + 1, 'concurrent calls share one run');
    // Anything in the query other than all=true is ignored: no request text reaches the command line.
    await get(s.port, '/admin/status?all=;rm%20-rf');
    assert.deepStrictEqual(calls[calls.length - 1], []);
    fail = true;
    const f = await get(s.port, '/admin/status/net');
    assert.strictEqual(f.status, 503);
    assert.strictEqual(f.body, 'order process not reachable\n');
    s.close();
    __setStatusRunner(undefined);
}

async function script() {
    const row = (strategy: string, realized: number, unrealized: number, open: number, closed: number) => ({ strategy, realized, unrealized, open, closed });
    const api = await listen((req, res) => {
        const u = new URL(req.url!, 'http://x');
        const match = u.searchParams.get('match') ? new RegExp(u.searchParams.get('match')!, 'i') : null;
        let body: any[];
        if (u.searchParams.get('detail') === '1') body = [{ strategy: 'me@x.com', user: 'me@x.com', broker: 'kite', tsym: 'NIFTYFE', quantity: 65, price: 100, ltp: 110, liveQuote: true, unrealized: 650, targetPrice: null, stopLossPrice: null },
            { strategy: 'other@x.com', user: 'other@x.com', broker: 'kite', tsym: 'NIFTYOTHER', quantity: 65, price: 100, ltp: 90, liveQuote: true, unrealized: -650, targetPrice: null, stopLossPrice: null }];
        else if (u.searchParams.get('closed') === '1') body = [];
        else if (u.searchParams.get('by') === 'broker') {
            const trades = [{ name: 'me@x.com', realized: 1000 }, { name: 'second@x.com', realized: 5 }, { name: 'other@x.com', realized: 7777 }, { name: 'S1', realized: 200 }].filter((t) => !match || match.test(t.name));
            body = [row('kite', trades.reduce((s, t) => s + t.realized, 0), 0, 1, trades.length)];
        } else body = [row('me@x.com', 1000, 650, 1, 2), row('second@x.com', 5, 0, 0, 1), row('other@x.com', 7777, -650, 1, 1), row('S1', 200, 0, 0, 1)];
        res.setHeader('X-Opened-Filter', 'today');
        res.end(JSON.stringify(body));
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-'));
    const config = path.join(dir, 'config.yml');
    fs.writeFileSync(config, 'settings: {}\nstrategies:\n  - type: SimpleContinuousStrategy\n    userId: S1\n    enabled: true\n    brokers: [kite]\n  - type: FrontendStrategy\n    users: [Me@x.com, second@x.com]\n');
    process.env.CONFIG_PATH = config;
    const out = await runStatusScript([], api.port);
    assert.ok(out.ok, out.output);
    const lines = out.output.split('\n');
    const section = (title: string) => { const i = lines.indexOf(title); return lines.slice(i + 1, lines.findIndex((l, j) => j > i && l === '') >>> 0).join('\n'); };
    const byStrategy = section('BY STRATEGY');
    assert.ok(/FrontendStrategy\s+realized\s+\+1005\.00\s+unrealized\s+\+650\.00\s+\(open 1, closed 3\)/.test(byStrategy), out.output);
    assert.ok(/TOTAL\s+realized\s+\+1205\.00\s+unrealized\s+\+650\.00/.test(byStrategy), out.output);
    assert.ok(/^  NET \(realized \+ unrealized\)\s+\+1855\.00$/m.test(byStrategy), out.output); // 1205 realized + 650 unrealized
    assert.ok(!/@x\.com|NIFTYOTHER|7777/.test(out.output), 'unlisted users and emails never show');
    assert.ok(/kite\s+realized\s+\+1205\.00\s+unrealized\s+\+650\.00/.test(section('BY BROKER')), out.output);
    assert.ok(/kite\s+FrontendStrategy\s+NIFTYFE\s+65\s+100\.00\s+110\.00/.test(out.output), out.output);
    api.close();
    fs.rmSync(dir, { recursive: true, force: true });
}

(async () => {
    await routes();
    await script();
    console.log('ALL TESTS PASSED');
    process.exit(0);
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
