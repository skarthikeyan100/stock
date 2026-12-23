import Mongo from '../../tools/mongo';
import Log from '../../util/Log';

// Keeps the paper broker across restarts (the book itself stays in memory). Three Mongo collections:
//   paperTrades        one row per paper fill, appended, never deleted
//   paperClosedTrades  one row per closed paper trade with its realized P&L, appended, never deleted
//   paperBook          one document: the open paper positions and resting paper orders, rewritten after every change
// Without Mongo every call does nothing and the paper broker behaves as before.
const db = () => Mongo.getInstance()?.db;

let chain: Promise<void> = Promise.resolve(); // writes run one after another, so an older snapshot never lands on a newer one

function queue(what: string, write: () => Promise<unknown>): void {
    if (!db()) return;
    chain = chain.then(() => write()).then(() => undefined).catch((e) => Log.log(`[paper] ALERT: could not save ${what} - a restart would lose it:`, e?.message ?? e));
}

export function savePaperFill(fill: object): void {
    queue('a paper fill', () => db()!.collection('paperTrades').insertOne({ ...fill }));
}

export function savePaperClosedTrade(row: object): void {
    queue('a closed paper trade', () => db()!.collection('paperClosedTrades').insertOne({ ...row }));
}

export function savePaperBook(positions: object[], orders: object[]): void {
    const doc = { positions: positions.map((p) => ({ ...p })), orders: orders.map((o) => ({ ...o })), savedAt: new Date() };
    queue('the paper book', () => db()!.collection('paperBook').replaceOne({ _id: 'book' as any }, doc, { upsert: true }));
}

export interface SavedPaperState { positions: any[]; orders: any[]; fills: any[]; closed: any[] }

// `since`: closed trades from then on (today's, like the real brokers' closed trades); every fill and the whole open book.
export async function loadPaperState(since: Date): Promise<SavedPaperState | undefined> {
    if (!db()) return undefined;
    const strip = (rows: any[]) => rows.map(({ _id, ...r }) => r);
    const book: any = await db()!.collection('paperBook').findOne({ _id: 'book' as any });
    const fills = await db()!.collection('paperTrades').find({}).toArray();
    const closed = await db()!.collection('paperClosedTrades').find({ exitTime: { $gte: since } }).toArray();
    return { positions: book?.positions ?? [], orders: book?.orders ?? [], fills: strip(fills), closed: strip(closed) };
}
