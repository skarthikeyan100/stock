// Read-only: each broker's own open (non-flat) positions, raw rows. Needs dist/ built and valid sessions. Run from the repo root.
// node scripts/claude/broker-positions.js [kite ant breeze prism]
const path = require('path');
require('dotenv').config();
const { BROKER_CLIENTS } = require(path.resolve(__dirname, '../../dist/broker/brokerClients'));
const qtyOf = p => Number(p.netqty ?? p.netQuantity ?? p.net_quantity ?? p.quantity ?? p.netQty ?? p.Netqty ?? p.net_qty ?? p.position_quantity ?? p.Quantity ?? 0);
(async () => {
    const want = process.argv.slice(2);
    for (const b of (want.length ? want : ['kite', 'ant', 'breeze', 'prism'])) {
        try {
            let rows = await BROKER_CLIENTS[b].getPositions();
            if (rows && !Array.isArray(rows)) rows = rows.net || rows.Success || rows.result || [];
            const open = rows.filter(p => qtyOf(p) !== 0);
            console.log(`${b.toUpperCase()}: ${rows.length} rows, ${open.length} non-flat`);
            for (const p of open) console.log('  ', JSON.stringify(p));
        } catch (e) { console.log(`${b.toUpperCase()}: could not read - ${e.message}`); }
    }
    process.exit(0);
})();
