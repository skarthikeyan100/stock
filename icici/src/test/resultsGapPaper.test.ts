/**
 * ResultsGapStrategy's signal rule and the paper broker's storage across a restart (a fake in-memory Mongo; no broker).
 * Run: npx tsc, then: MOCK_BROKER=true node ./dist/test/resultsGapPaper.test.js
 */
import '../util/tz';
import Mongo from '../tools/mongo';
import bookkeeping from '../processes/order/bookkeeping';
import { PaperExecutor, onPaperTick, resetPaperBook, restorePaperBook, paperBookSnapshot } from '../processes/order/paperExecutor';
import { signalsOf } from '../strategy/ResultsGapStrategy';

function assert(condition: boolean, message: string) {
    console.log(`  ${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) process.exitCode = 1;
}
const wait = (ms = 50) => new Promise((r) => setTimeout(r, ms));

const store: Record<string, any[]> = {};
const rows = (n: string) => (store[n] ??= []);
(Mongo as any).instance = {
    db: {
        collection: (n: string) => ({
            insertOne: async (d: any) => { rows(n).push(JSON.parse(JSON.stringify(d))); },
            replaceOne: async (_f: any, d: any) => { store[n] = [JSON.parse(JSON.stringify(d))]; },
            findOne: async () => rows(n)[0] ?? null,
            find: () => ({ toArray: async () => rows(n) }),
        }),
    },
    insert: async () => undefined,
};

async function main() {
    console.log('signals');
    const stocks = { A: { range: 2, results: true }, B: { range: 2, results: false }, C: { range: 2, results: false }, D: { range: 4, results: true } };
    const q = (open: number) => ({ open, prevClose: 100 });
    const s = signalsOf(stocks, new Map([['A', q(104)], ['B', q(105)], ['C', q(95.5)], ['D', q(105)]]), 1.5);
    assert(s.map((x) => x.symbol).join() === 'B,C,A', 'largest gap/range first; D (1.25x) is below 1.5x');
    assert(s.find((x) => x.symbol === 'A')!.right === 'CE', 'results day, gap up: follow with a CE');
    assert(s.find((x) => x.symbol === 'B')!.right === 'PE', 'other day, gap up: fade with a PE');
    assert(s.find((x) => x.symbol === 'C')!.right === 'CE', 'other day, gap down: fade with a CE');

    console.log('paper book across a restart');
    resetPaperBook();
    await onPaperTick({ token: 'T1', ltp: 10 });
    await PaperExecutor.placeLimitBuy('U', 'ABC100CE', 'T1', 500, 10, 'NFO');
    await wait();
    await PaperExecutor.squareOffLimit('U', 'ABC100CE', 'T1', 500, 'NFO', 20);
    await wait();
    assert(rows('paperTrades').length === 1, 'the fill is stored');
    assert(rows('paperBook')[0].positions.length === 1 && rows('paperBook')[0].orders.length === 1, 'open position and resting sell are stored');

    resetPaperBook();
    bookkeeping.trades.length = 0;
    await restorePaperBook();
    const snap = paperBookSnapshot();
    assert(snap.positions.length === 1 && snap.orders.length === 1 && snap.trades.length === 1, 'position, order and fill come back');
    await onPaperTick({ token: 'T1', ltp: 21 });
    await wait();
    assert(paperBookSnapshot().positions.length === 0 && rows('paperTrades').length === 2, 'the restored sell fills and closes the position');
    assert(rows('paperClosedTrades').length === 1 && rows('paperClosedTrades')[0].realizedPnL === 5000, 'the closed trade is stored with its P&L');
    process.exit(process.exitCode ?? 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
