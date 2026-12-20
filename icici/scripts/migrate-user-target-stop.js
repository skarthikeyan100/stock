// One-off: renames the users' manual-order defaults targetPoints -> manualTarget, stopLossPoints -> manualCompleteStop (docs/plans/rename-keys-glossary.md).
// Idempotent. A document that already has the new field keeps it and is reported (its old field is left alone).
// Run before the restarted trading / frontend processes:
//       node scripts/migrate-user-target-stop.js            (report only)
//       node scripts/migrate-user-target-stop.js --write    (write)
const { MongoClient } = require('mongodb');
const WRITE = process.argv.includes('--write');

(async () => {
    const client = await MongoClient.connect(process.env.MONGO_URL || 'mongodb://localhost:27017/stocks', { useUnifiedTopology: true });
    const users = client.db('stocks').collection('users');
    for (const [old, now] of [['targetPoints', 'manualTarget'], ['stopLossPoints', 'manualCompleteStop']]) {
        const pending = { [old]: { $exists: true }, [now]: { $exists: false } };
        const n = await users.countDocuments(pending);
        if (WRITE && n) await users.updateMany(pending, { $rename: { [old]: now } });
        console.log(`${old} -> ${now}: ${n} user(s) ${WRITE ? '' : 'would be '}renamed`);
        const both = await users.countDocuments({ [old]: { $exists: true }, [now]: { $exists: true } });
        if (both) console.log(`  ${both} user(s) have both ${old} and ${now}: left as they are, check them by hand`);
    }
    await client.close();
})().catch((e) => { console.error(e); process.exit(1); });
