/**
 * A throwaway database on the local Mongo for tests that need real behaviour (GridFS, unique indexes), and an express request helper whose
 * callers are NOT loopback (so the session checks apply). The database is dropped by close().
 */
import Mongo from '../tools/mongo';

export async function openTempMongo(label: string): Promise<{ close: () => Promise<void> }> {
    const mongo: any = new (Mongo as any)();
    mongo.dbName = `stocks_test_${label}_${process.pid}`;
    (Mongo as any).instance = mongo;
    await mongo._init([]);
    return { close: async () => { await mongo.db.dropDatabase(); await mongo.close(); } };
}

/** Makes every request look like it came from outside this machine. */
export function remoteCaller(req: any, _res: any, next: () => void): void {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '203.0.113.7', configurable: true });
    next();
}
