// The contracts that still had an open position at the last full look at `Trade`, stored in Mongo so a restart does not walk the whole collection.
// A restart reads these plus every contract bought since (with a day of overlap), so the set can only be too big, never too small. A full restore
// (every broker sync, so `npm run sync`) rewrites it. A hand edit of `Trade` that reopens an old position (e.g. deleting a Sell) needs a sync.
import Log from '../../util/Log';

export interface OpenContract { broker: string; token?: string; newest: string; tsyms: string[] }

const COLLECTION = 'openContracts';
const OVERLAP_MS = 24 * 3600 * 1000;

// null (no snapshot, or unreadable) means: read the whole collection.
export async function readOpenContracts(db: any): Promise<{ since: Date; contracts: OpenContract[] } | null> {
    try {
        const doc = await db.collection(COLLECTION).findOne({ _id: 'snapshot' });
        if (!doc?.asOf || !Array.isArray(doc.contracts)) return null;
        return { since: new Date(new Date(doc.asOf).getTime() - OVERLAP_MS), contracts: doc.contracts };
    } catch (e: any) {
        Log.log('[order] open-contracts snapshot not readable (full restore):', e?.message ?? e);
        return null;
    }
}

// A failed write leaves the older snapshot, which is still safe: its `asOf` makes the next restart read more.
export async function saveOpenContracts(db: any, asOf: Date, contracts: OpenContract[]): Promise<void> {
    try {
        await db.collection(COLLECTION).replaceOne({ _id: 'snapshot' }, { asOf, contracts }, { upsert: true });
    } catch (e: any) {
        Log.log('[order] open-contracts snapshot not stored:', e?.message ?? e);
    }
}
