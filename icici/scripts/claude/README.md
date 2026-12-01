# Claude scripts

Scripts written by Claude. Before writing a new one, check this table and run the script whose description fits. Add a row for every script added here.
Run from the repo root.

| File | Description |
|---|---|
| `non-platform-fills.js` | Lists today's non-platform (manual / hand-placed) fills per broker, contract and side, and each broker's sell-minus-buy cash over all fills; read-only, needs the processes running and `dist/` built. `node scripts/claude/non-platform-fills.js` |
