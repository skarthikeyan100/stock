# Merge the two stock strategies (implementation plan for Haiku)

## Context
`WeeklyMomentumStrategy` (shares: Monday buy, Friday sell) and `TopStockOptionsOpeningGapStrategy`
(stock options at the opening, plus Monday CEs on the weekly picks) are both stock strategies and
already share the picks. The user wants one strategy: time based, no self-disable, and shares left
over from a Friday holiday are sold on the next Monday unless picked again.

## Decisions
1. The merged strategy is the class `TopStockOptionsOpeningGapStrategy` (same type name, userId, reset button).
2. `enabled` on its config block is the only on/off switch. The automatic self-disable is removed.
3. Gap options are bought **every trading day** at the opening while enabled (confirmed by the user).
4. User rule: **if Monday is a holiday, skip** the Monday job (no share buys, no weekly CEs, nothing moved to Tuesday).
   Shares still held are then sold by that week's Friday sell. The same applies if Monday is missed.
5. All settings move into the TopStock block (Step 4). The share brokers are a separate key `shareBrokers`
   (`[]` = no share orders). The old `WeeklyMomentumStrategy` block is **removed** from config.yml (the user
   allowed this, although the project rule is never to delete a block).
6. A failed or unknown sell is not retried (it could sell twice): it is logged as ALERT for manual action.

## Rules for the implementer
- Commit on the current branch `main`. No new branch, no worktree.
- Run `git status --short` first. `docs/guides/strategies.md`, `frontend/src/pages/AdminPage.tsx` and
  `config.yml` already hold earlier uncommitted changes. The user allows committing these three files,
  earlier changes included. The committed `AdminPage.tsx` imports the untracked
  `frontend/src/components/LossBudgetPanel.tsx`, so commit that file with it. Leave all other changes alone.
- Do not run the frontend build (it deploys, and other uncommitted frontend work would ship with it).
- Do Steps 1-5 together (the code, config and picks script depend on each other), after 15:30 IST.
- Do not run the full test suite. Do not start or restart the platform.

## Step 0: save this plan in the repo
Copy this file to `docs/superpowers/plans/2026-12-14-merge-stock-strategies.md`.

## Step 1: create `src/strategy/equityWeek.ts`
```ts
import fs from 'fs';
import path from 'path';
import Log from '../util/Log';

// Weekly momentum shares. The ledger records what was bought and is still held.
// `sold: true` means a sell was attempted, or the shares were carried into a later week's record: never sell that entry again.
export const LEDGER = path.join(__dirname, '../../data/momentum-weekly/positions.json');

export interface Buy { symbol: string; qty: number; orderId: string; sold: boolean }
export interface WeekRecord { week: string; brokers: Record<string, { buys: Buy[] }> }
export type Ledger = Record<string, WeekRecord>;
export type Place = (order: { broker: string; symbol: string; qty: number; side: 'BUY' | 'SELL' }) => Promise<{ orderId: string }>;
export interface Ctx { userId: string; brokers: string[]; place: Place; file?: string }

const addDays = (ymd: string, n: number): string => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const mondayOf = (ymd: string): string => addDays(ymd, -((new Date(`${ymd}T00:00:00Z`).getUTCDay() + 6) % 7));

// A missing file is an empty ledger. A damaged file throws: trading on an empty ledger would buy or keep the wrong shares.
function read(file: string): Ledger {
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e: any) { if (e?.code === 'ENOENT') return {}; throw e; }
    return JSON.parse(text);
}
function write(file: string, ledger: Ledger) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(ledger, null, 2));
}

// Unsold entries of one broker, from every week before `beforeWeek` (all weeks when omitted).
function unsold(ledger: Ledger, broker: string, beforeWeek?: string): Buy[] {
    return Object.keys(ledger).filter((w) => !beforeWeek || w < beforeWeek)
        .flatMap((w) => ledger[w].brokers[broker]?.buys ?? []).filter((b) => !b.sold);
}

async function order(ctx: Ctx, broker: string, symbol: string, qty: number, side: 'BUY' | 'SELL'): Promise<string | null> {
    try {
        const { orderId } = await ctx.place({ broker, symbol, qty, side });
        Log.log(`[${ctx.userId}] ${broker}: ${side} ${qty} ${symbol} placed (${orderId})`);
        return orderId;
    } catch (e: any) {
        Log.log(`[${ctx.userId}] ALERT: ${broker}: ${side} ${qty} ${symbol} FAILED - not retried, check the broker's order book and holdings: ${e?.message ?? e}`);
        return null;
    }
}

// Run on Monday's first trading tick only. Keep what is picked again, sell the rest of the leftovers, buy the difference.
// Stale picks: sell the leftovers, buy nothing. A broker that already has a record for this week is done.
export async function runWeekStart(ctx: Ctx, today: string, cfg: any): Promise<void> {
    const file = ctx.file ?? LEDGER, week = mondayOf(today), ledger = read(file);
    const fresh = String(cfg?.picksWeek) === week;
    if (!fresh) Log.log(`[${ctx.userId}] ALERT: picks are for week '${cfg?.picksWeek}', not ${week} - no shares bought`);
    const wanted: Record<string, number> = {};
    if (fresh) for (const [symbol, q] of Object.entries(cfg.stocks ?? {})) {
        const qty = Math.floor(Number(q));
        if (qty >= 1) wanted[symbol] = qty;
    }
    for (const broker of ctx.brokers) {
        if (ledger[week]?.brokers[broker]) continue;
        const old = unsold(ledger, broker, week);
        const held: Record<string, number> = {};
        for (const b of old) held[b.symbol] = (held[b.symbol] ?? 0) + b.qty;
        if (!Object.keys(held).length && !Object.keys(wanted).length) continue;

        const rec = (ledger[week] = ledger[week] || { week, brokers: {} });
        const buys: Buy[] = [];
        rec.brokers[broker] = { buys };
        for (const b of old) b.sold = true; // sold or carried below
        for (const [symbol, h] of Object.entries(held)) {
            const keep = Math.min(h, wanted[symbol] ?? 0);
            if (keep > 0) buys.push({ symbol, qty: keep, orderId: 'carried', sold: false });
        }
        write(file, ledger); // before any order: a restart never repeats one
        for (const [symbol, h] of Object.entries(held)) {
            const extra = h - Math.min(h, wanted[symbol] ?? 0);
            if (extra > 0) await order(ctx, broker, symbol, extra, 'SELL');
        }
        for (const [symbol, want] of Object.entries(wanted)) {
            const more = want - Math.min(held[symbol] ?? 0, want);
            if (more <= 0) continue;
            const orderId = await order(ctx, broker, symbol, more, 'BUY');
            if (orderId === null) continue;
            buys.push({ symbol, qty: more, orderId, sold: false });
            write(file, ledger);
        }
    }
}

// Friday 15:00: sell everything still held.
export async function sellAllShares(ctx: Ctx): Promise<void> {
    const file = ctx.file ?? LEDGER, ledger = read(file);
    for (const broker of ctx.brokers) for (const buy of unsold(ledger, broker)) {
        buy.sold = true;
        write(file, ledger); // before the order: never sell twice
        await order(ctx, broker, buy.symbol, buy.qty, 'SELL');
    }
}
```

## Step 2: edit `src/strategy/TopStockOptionsOpeningGapStrategy.ts`
1. Add import: `import { runWeekStart, sellAllShares, Ctx } from './equityWeek';`
2. Add below `DEFAULT_TARGET_AMOUNT`:
```ts
const SHARE_BROKERS = ['kite', 'breeze', 'ant', 'prism'];
const SELL_FROM_MIN = 15 * 60, SELL_UNTIL_MIN = 15 * 60 + 30;
```
3. Add inside the class, right after `private lastAttemptAt = 0;`:
```ts
    private lastTickDay = '';     // the last day a NIFTY tick stamped with that day arrived (no holiday list exists)
    private sharesStartDay = '';  // the week-start share flow ran on this day
    private sharesSellDay = '';   // the Friday sell ran on this day
    private sharesBusy = false;

    constructor(userId?: string) {
        super(userId);
        setInterval(() => { void this.fridayShareSell(); }, 1000).unref(); // clock driven, it does not wait for a tick
    }

    // Share settings come from this instance's own block. An empty or missing `shareBrokers` means no share orders.
    private shareSettings(): { cfg: any; ctx: Ctx } {
        const cfg = configService.getInstanceConfig('TopStockOptionsOpeningGapStrategy', this.userId) as any;
        const list = Array.isArray(cfg?.shareBrokers) ? normalizeBrokerList(cfg.shareBrokers) : [];
        const ctx: Ctx = {
            userId: this.userId,
            brokers: list.filter((b) => SHARE_BROKERS.includes(b)),
            place: (o) => OrderClient.getInstance().equityOrder(this.userId, o),
        };
        return { cfg, ctx };
    }

    private async runShares(flow: () => Promise<void>): Promise<void> {
        this.sharesBusy = true;
        try { await flow(); } catch (e: any) { Log.log(`[${this.userId}] ALERT: share flow failed: ${e?.message ?? e}`); } finally { this.sharesBusy = false; }
    }

    private async startShareDay(now: Date): Promise<void> {
        const day = localDayKey(now);
        if (now.getDay() !== 1 || this.sharesBusy || this.sharesStartDay === day || now.getHours() * 60 + now.getMinutes() >= SELL_FROM_MIN) return;
        this.sharesStartDay = day;
        const { cfg, ctx } = this.shareSettings();
        await this.runShares(() => runWeekStart(ctx, day, cfg));
    }

    private async fridayShareSell(): Promise<void> {
        if (!this.enabled || !this.stateLoaded || this.sharesBusy) return;
        const now = this.today(), day = localDayKey(now), minutes = now.getHours() * 60 + now.getMinutes();
        if (now.getDay() !== 5 || minutes < SELL_FROM_MIN || minutes >= SELL_UNTIL_MIN || this.sharesSellDay === day) return;
        if (this.lastTickDay !== day) return; // holiday: nothing traded today, sold on the next Monday
        this.sharesSellDay = day;
        await this.runShares(() => sellAllShares(this.shareSettings().ctx));
    }
```
4. In `processNiftyQuote`, replace the first two lines (`if (!this.enabled) return;` and
   `this.resetIfNewDay(moment());`) with:
```ts
        if (!this.enabled) return;
        const now = this.today();
        // No holiday list exists: only a tick stamped today shows that the market trades today.
        const tickMs = this.toMillis(quote?.ltt);
        if (!MOCK_BROKER && (tickMs === undefined || localDayKey(new Date(tickMs)) !== localDayKey(now))) return;
        this.lastTickDay = localDayKey(now);
        void this.startShareDay(now); // not awaited: the option entries must not wait for share orders
        this.resetIfNewDay(moment());
```
5. In `weeklyGapUpPicks`, replace `configService.getStrategyConfig('WeeklyMomentumStrategy') as any` with
   `configService.getInstanceConfig('TopStockOptionsOpeningGapStrategy', this.userId) as any`, and change its
   comment to say the picks are in this strategy's own block.
6. Remove the self-disable: delete the whole `durablyDisable` method and its comment; in `executeTrade`
   delete the line `if (enteredCount > 0) this.durablyDisable(...)` and the two comment lines above it.
   In comments that mention `durablyDisable`, drop that mention.

## Step 3: remove the old class
- Delete `src/strategy/WeeklyMomentumStrategy.ts`.
- `src/strategy/StrategyFactory.ts`: delete its `import` and `STRATEGY_REGISTRY.set('WeeklyMomentumStrategy', ...)`.
- `src/util/strategyInstances.ts`: delete the `'WeeklyMomentumStrategy', // ...` line from `MULTI_BROKER_TYPES`.
- `src/ipc/orderProtocol.ts`: in the `equityOrder` comment, replace `WeeklyMomentumStrategy` with
  `TopStockOptionsOpeningGapStrategy`.

## Step 4: update the config blocks and the picks script
`config.yml`: change only these two blocks (use the Edit tool). Copy `investment`, `picksWeek` and `stocks`
**from the file as it is when you do this** (the picks change weekly); the values below are from 2026-12-14.
```yaml
  - type: TopStockOptionsOpeningGapStrategy
    enabled: false
    brokers:            # option orders
      - kite
    rankStart: 3
    rankCount: 3
    lots: 1
    targetAmount: 1000
    logEnabled: true
    shareBrokers:       # weekly momentum share orders; [] = none
      - kite
    investment: 100000  # rupees per share broker
    picksWeek: '2026-12-14'
    stocks:
      BOSCHLTD: 0
      ETERNAL: 42
      DIVISLAB: 1
      BANKBARODA: 73
      GAIL: 128
```
Then delete the whole `- type: WeeklyMomentumStrategy` block, down to the next top-level key (`forecast:`).

`scripts/momentum_picks.py`:
- `BLOCK = "  - type: TopStockOptionsOpeningGapStrategy"`
- Replace `WeeklyMomentumStrategy` with `TopStockOptionsOpeningGapStrategy` in its docstring and its two error messages.

`scripts/login.sh`: in the header comment only, make the same name replacement.

Check: `python3 scripts/momentum_picks.py --dry-run` prints 5 picks and no error.

## Step 5: tests
- `src/test/topStockOpeningGap.test.ts`: delete the line `s.durablyDisable = () => {}; ...` and the
  `getStrategyConfig` stub, and change the `getInstanceConfig` stub to
  `() => ({ enabled: true, brokers: ['kite'], rankStart: 3, rankCount: 3, lots: 1, targetAmount: 1000, ...weekly })`.
- New `src/test/equityWeek.test.ts`:
```ts
/** Run: npx tsc, then: node ./dist/test/equityWeek.test.js */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runWeekStart, sellAllShares, Ctx } from '../strategy/equityWeek';

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'eqw-')), 'positions.json');
let sent: string[] = [];
const ctx: Ctx = { userId: 't', brokers: ['kite'], file, place: async (o) => { sent.push(`${o.side} ${o.qty} ${o.symbol}`); return { orderId: '1' }; } };
const take = () => { const s = sent.sort(); sent = []; return s; };

(async () => {
    // Monday: buy the picks; a second run the same week does nothing.
    const week1 = { picksWeek: '2026-12-14', stocks: { A: 10, B: 5, C: 4, D: 2, Z: 0 } };
    await runWeekStart(ctx, '2026-12-14', week1);
    assert.deepStrictEqual(take(), ['BUY 10 A', 'BUY 2 D', 'BUY 4 C', 'BUY 5 B']);
    await runWeekStart(ctx, '2026-12-14', week1);
    assert.deepStrictEqual(take(), []);
    // Friday was a holiday: next Monday keeps A, buys 3 more B, sells 3 C and all D.
    await runWeekStart(ctx, '2026-12-21', { picksWeek: '2026-12-21', stocks: { A: 10, B: 8, C: 1 } });
    assert.deepStrictEqual(take(), ['BUY 3 B', 'SELL 2 D', 'SELL 3 C']);
    // Friday: everything held is sold, once.
    await sellAllShares(ctx);
    assert.deepStrictEqual(take(), ['SELL 1 C', 'SELL 10 A', 'SELL 3 B', 'SELL 5 B']);
    await sellAllShares(ctx);
    assert.deepStrictEqual(take(), []);
    // Whatever is still held (e.g. after a skipped Monday) goes at the next Friday sell.
    await runWeekStart(ctx, '2026-12-28', { picksWeek: '2026-12-28', stocks: { E: 7 } });
    take();
    await sellAllShares(ctx);
    assert.deepStrictEqual(take(), ['SELL 7 E']);
    // Stale picks: leftovers are sold, nothing is bought.
    await runWeekStart(ctx, '2027-01-11', { picksWeek: '2027-01-11', stocks: { F: 3 } });
    take();
    await runWeekStart(ctx, '2027-01-18', { picksWeek: '2027-01-11', stocks: { F: 3 } });
    assert.deepStrictEqual(take(), ['SELL 3 F']);
    console.log('equityWeek: all passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
```

## Step 6: docs and UI text
- `docs/guides/momentum-weekly.md`: rewrite the Config block, Monday, Friday and Order path bullets to
  match "Decisions": settings are in the TopStock block, `shareBrokers` chooses the share brokers, its `enabled`
  switches shares too, a Monday holiday skips the week's buys.
- `docs/guides/strategies.md`, TopStock section: add that it also runs the weekly shares, no longer
  disables itself, and needs a tick stamped today.
- `frontend/src/pages/AdminPage.tsx`, key `'topStockOptionsOpeningGapStrategy.enabled'`: set description to
  `'Turn the stock strategy on/off: opening-gap options every trading day, plus the weekly momentum shares (buy Monday, sell Friday 15:00). It does not disable itself.'`
 

## Step 7: verify
```bash
npx tsc
node ./dist/test/equityWeek.test.js
node ./dist/test/topStockOpeningGap.test.js
node ./dist/test/frontendStrategy.test.js
grep -rn "WeeklyMomentum" src config.yml scripts/momentum_picks.py scripts/login.sh   # nothing
git check-ignore data/momentum-weekly/positions.json || echo "add it to .gitignore"
```
`dist/strategy/WeeklyMomentumStrategy.js` may remain from an old build; nothing imports it.

Commit by path (never `git add -A`): `equityWeek.ts`, `TopStockOptionsOpeningGapStrategy.ts`,
`StrategyFactory.ts`, the deleted file, both tests, `momentum-weekly.md`, `momentum_picks.py`,
`login.sh`, `StrategyFactory.ts`'s neighbours `strategyInstances.ts` and `orderProtocol.ts`, `config.yml`,
`strategies.md`, `AdminPage.tsx`, `LossBudgetPanel.tsx`, the plan file (and `.gitignore` if changed). Then push.

## Tell the user after implementing
- Daily gap options have no stop loss; unsold stock options near expiry are physically settled.
- Share orders are not live-verified on any broker: check the first ones in the order book. A rejected
  buy still counts as held in the ledger, so a later sell of it must be checked too.
- Unverified: what the NIFTY feed sends on a holiday, and that every NIFTY tick carries a timestamp.
- A combined max-profit trip disables the strategy, so the Friday share sell will not run until re-enabled.
- The commit of `config.yml`, `strategies.md` and `AdminPage.tsx` also carried their earlier changes.
- The frontend is not built or deployed, so the new help text is not live.
- The change takes effect after the platform restarts.
