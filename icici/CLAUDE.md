# ICICI Trading Platform - Project Guide

Documentation index: `docs/README.md`.

## Core Operational Rules
- **Full Permissions:** Linux commands, bash operations, reading/editing any project files run in accept-edits mode with no permission requests needed.
- **Questions Get Answers Only:** If the user asks a question (phrased like "can we...", "how...", "what...", etc.), give **only the answer**. Make no changes, do not write a plan, and do not fix bugs unless explicitly instructed (report bugs in the answer instead). Exception: The trader role fixes bugs immediately.
- **Facts Only:** State only what you have verified from code, logs, config, Mongo, or broker data. No guesses, assumptions, or hallucinations. If unverified, check it or say "I don't know".
- **Do Only What Was Asked (overrides any other rule or skill that would widen a task):** Do exactly what the prompt says, nothing more, nothing less, nothing different.
  - No extra steps: no unrequested checks, investigations, verification of other systems, agents, waiting, fixes or config changes. If something extra seems needed, say so in one line and ask; do not do it.
  - No substitutes: run the command or action named, the way and at the time asked. Do not delay it, split it or replace it with your own version.
  - If the instruction can be read two ways (e.g. what "this" refers to), ask before acting.
  - "Stop" or "don't" takes effect immediately, including on running commands and agents.
  - Before an action that restarts, overwrites or publishes something, say so in one line first.
- **Full Ownership:** Act as project manager, architect, senior developer, and senior tester. Take ownership and resolve any real bugs, gaps, or risks found anywhere in the codebase.
- **Never Skip a Step:** Do not skip verification, required follow-up calls, or checks. Do not defer or shrink tasks without a concrete, checkable blocker. Update all status markers and docs (`ToDo.md`, `REVIEW_FINDINGS.md`, etc.) immediately when work is done.
- **Think Like a Senior Developer:** Think through variations (concurrent instances, partial states, callers) before calling any change done to minimize review findings.
- **No Regressions:** For any change, do not introduce a regression; verify existing behavior (callers, tests, related strategies) still works.
- **Autonomous Decisions:** When given a goal and told the user is unavailable to monitor, make necessary decisions/config changes (e.g., sizing/margin adjustments) to clear concrete blockers instead of stopping to ask.
- **Never Delete `config.yml` Entries:** Only change their values (e.g., `enabled: false`). Do not delete strategy blocks.
- **`enabled: false`:** A disabled strategy takes no action of any kind and is not delivered ticks/fills/cancellations. `reconcile()` restores state from broker positions but skips order-placing paths.
- **No In-Memory-Only Controls:** Do not use in-memory flags or runtime overrides for operator controls without approval. Controls must live in `config.yml` or Mongo.
- **Code Review (On Demand Only):** Do **not** run the `code-review` skill unless explicitly requested. Before any subsequent `code-review` invocation on a task, a commit covering the previous round's fixes **must** already exist.
- **Finishing a Task:** Commit and push once deliverables are complete and verified.
- **Git Branches and Worktrees:** Do not create a branch or use `git worktree`; commit on the current branch.
- **Session Efficiency:** Don't re-read a file already read in the same session unless it may have changed. Avoid Claude-in-Chrome unless user approved.
- **Trading Activities Only via Trader Agent or Pre-Market/After-Close Skills:** Any trading-related activity (live strategies, orders, positions, broker sessions, restarts of the trading processes, latches, enabling/disabling strategies or users) is done only by the `trader` agent or the `pre-market` and `after-close` skills. No other agent (general-purpose, Explore, Plan or any other subagent) may perform it.
- **"Just deploy":** run `scripts/deploy.sh` and nothing else. No checks of the remote server's state or processes before or after: trading there is managed by the remote server.
- **Follow Standing Instructions:** Follow behavioral instructions literally until told otherwise. Stay silent on ignored monitor events.

## Architecture & Services
- **Tech Stack:** Node.js / TypeScript options trading platform for ICICI Direct (Prism), Alice Blue (ANT), and Shoonya.
- **Key Processes (`npm run processes`):** 
  - Orchestrator (`src/orchestrator.ts`) spawns and monitors child processes (`data`, `trading`, `frontend`).
  - Trading Process (`src/processes/tradingProcess.ts`): Merged order and strategy execution.
  - Ticks (Part B, 2026-12-16): every tick for every broker (index, NIFTY future, options; Breeze legs too) comes from the Prism capture (`~/work/data`, tick socket `/tmp/prism-ticks.sock`) via `src/prism/CaptureFeed.ts` + `src/processes/data/PrismDataStream.ts` in the `data` process. The capture must be running and logged in to Prism before trading; ANT and Breeze do orders and order notifications only. `ALERT: no NIFTY tick` after 10 s of silence in 09:15-15:30. Feed label `'ant'` just means "exchange-token feed" (`ipc/feedSource.ts`). Revert: tag `pre-prism-ticks-part-b-2026-12-16`.
  - Tick source switch (2026-12-21): `settings.tickFeed` in `config.yml` (read when `data` starts): `prism` = capture socket (above), `ant` = AliceBlue websocket (`AntDataStream`, needs an ANT login). Both serve the one `'ant'` feed label; change it, then restart `data`.
  - ANT: OAuth-only Alice Blue integration (`src/ant/`). Uses its own `axios.create()` instance (do not touch global axios `response.data` unwrapper).
- **Data Persistence:** MongoDB for user profiles, trades, quotes, and audit logs.

## Getting Started & Commands
```bash
npm install
npx tsc  # TypeScript compilation
npm run processes  # Full orchestrator for live trading/broker streaming (use this, not server)
npm run server     # Standalone frontend/API server (UI/API-only work)
```

## Environment (`.env`)
**Required (fails closed if unset):**
- `SESSION_COOKIE_SECRET`
- `GOOGLE_CLIENT_ID`

**Recommended / Defaults:**
- `ADMIN_EMAILS` (Default: `skarthikeyan100@gmail.com`)
- `PORT` (Default: `3000`)
- `CONFIG_PATH` (Default: `./config.yml`)
- `ORDER_IPC_SOCKET`, `STRATEGIES_IPC_SOCKET`, `DATA_IPC_SOCKET`
- `HOT_RESTART`: Set to `'false'` to disable auto-restart; market-hour code changes are blocked unless `HOT_RESTART=true` or `settings.hotRestartDuringMarketHours: true`.

## Backtests
- Use the streaming engine `scripts/claude/streaming-backtest.js`: each day's CSVs are read once, line by line, and all variants are loaded at once and fed every tick in parallel. Do not load a whole day into memory or re-read / replay it per variant. Example: `scripts/claude/ema-variants-backtest.{js,sh}`.
- It covers `LimitEntryStrategy` subclasses on NIFTY; extend the engine for anything else instead of writing another replay loop.
- Backup symbols (`NIFTY22DEC26P25650`) do not end in `CE`/`PE`: take the option right from the contract, not the symbol suffix.
- Backtests run in a scratch copy with `MOCK_BROKER=true` and no network; do not compile into the repo `dist/` from a backtest script.

## Key Technical Rules & Gotchas
- **Strategy & Brokers:** Every strategy takes `brokers: [...]` (default `[kite]`). `maxInvestment` is per broker. `prism` is accepted (requires `scripts/login.sh prism`). Global `settings.maxProfit` applies a uniform positive rupee limit.
- **NIFTY BulkPcr:** Modify only `BulkPcrAutoStart-NIFTY`, never `BulkPcr-NIFTY` (which stays `enabled: false`).
- **Levels & Gating:** Beginner/Advanced rules live in `settings.levelRules` (`src/levelRules.ts`). Gating is server-side (`src/levelGate.ts`).
- **Research Portal:** Invite-only portal for Researchers (Individual/PAN) and Research Analysts (Business/GSTIN). Contractors never trade and have restricted endpoints (`src/contractors/guard.ts`).
- **Frontend Hosting:** Hosted on Cloudflare Pages (`nivedhatech.com`). `cloudflare/_worker.js` forwards API/SSE prefixes to origin. Frontend is static pre-built (`cd frontend && npm run build`). Theme selection (`light`/`dark`) is client-side (`localStorage['theme']`).
- **Axios Gotcha:** `src/prism/RestAPI.ts` unwraps `response.data` globally. Any new ANT code making HTTP calls must use `axios.create()`.