---
name: check-broker-sessions
description: Use when asked to check ANT/AliceBlue, Kite/Kite, or Breeze/ICICI Direct session/token/login status, whether re-login is needed, or whether the tick feed (Prism capture) is connected/streaming.
---

# Check Broker Sessions

## Overview
Verifies, against the live running server, whether ANT (AliceBlue), Kite
(Kite), and Breeze (ICICI Direct) session tokens are valid, and whether the tick
feed is streaming. Since Part B (2026-12-16) every tick (NIFTY/SENSEX/future/options,
for every broker) comes from the Prism capture (`~/work/data`, tick socket
`/tmp/prism-ticks.sock`) through the `data` process's `PrismDataStream`; ANT and
Breeze are used for orders and order notifications only, so they have no WS row
(`N/A`). The capture must be running and logged in to Prism. Session files existing on disk
is not sufficient proof — Kite tokens expire daily and any broker's token
can be revoked server-side, so this always makes a live read-only API call
rather than just inspecting `.ant_session.json` / `.kite_session.json` /
`.breeze_session.json`. Results are printed as a single table, one row per
broker.

## When to Use
- "Check if ANT/Kite/Breeze sessions are valid"
- "Is the tick feed (Prism capture) connected/streaming?"
- Before relying on live trading for the day, or after any server/orchestrator restart
- Debugging "no ticks arriving" or "order failed - no active session" type issues
- Before enabling a strategy whose entry point depends on live ticks it doesn't obviously touch (e.g. `BulkPcrStrategy` trades via Breeze but its NIFTY ticks and PCR check are ANT-sourced — both sessions must be live)

## Running the Check

Run from the repo root (`/home/karthikeyan/work/icici`) — the script lives in
the project's own `scripts/` directory, not under this skill's directory:

```bash
scripts/check-broker-sessions.sh
```

Requires the `server` process to be up (`npm run server` or the orchestrator)
on port 3000 — override with `BASE_URL=http://host:port` if different. Exits
non-zero if any check fails, so it composes in other scripts/CI.

Output looks like:

```
== Broker session status ==
Broker     | Session File             | Token Valid | WS Streaming
---------- | ------------------------ | ------------ | ------------
ANT        | OK (2026-09-21 12:32:20) | OK           | OK (12:32:21)
Kite    | OK (2026-09-03 07:46:44) | FAIL (...)   | N/A (no live tick stream for this broker)
Breeze     | OK (2026-09-21 12:34:23) | OK           | OK (12:21:24)
```

It checks, per broker, in order:
1. `.ant_session.json` / `.kite_session.json` / `.breeze_session.json` exist, reporting last-written time
2. `GET /broker/<ant|kite|breeze>/<trades|positions>` actually succeeds (live token probe, not just file presence)
3. The Prism row: the capture socket `/tmp/prism-ticks.sock` exists, `orchestrator.log` has a `[PrismDataStream] Connected and streaming` line with no `Capture socket closed` / `Connect failed` after it, and in market hours a recent `[VWAP-FEED]` heartbeat (ANT, Kite and Breeze have no WS row: `N/A`)

## Interpreting Failures

| Symptom | Likely cause | Fix |
|---|---|---|
| Session file missing/stale | Never logged in, or process restarted and lost in-memory token reference | Re-run `scripts/login.sh` (opens `/prism/login`, `/ant/login`, `/kite/login`, `/breeze/login`) |
| Token check fails despite a recent session file | Token expired (Kite tokens expire daily, ~6am) or revoked | Re-login via `scripts/login.sh` |
| Prism WS shows FAIL (socket missing, no connect line, or a close after the last connect) | The capture (`~/work/data`, `npm run server`) is not running or not logged in to Prism, or `PrismDataStream` has not reconnected yet (it retries with backoff, up to once a minute) | Start/log in the capture (`scripts/login.sh prism` starts it), then `POST /ant/connect` (admin) to re-trigger, or check `orchestrator.log` for `[PrismDataStream]` / `ALERT: no NIFTY tick` |
| Script reports server unreachable | `server`/orchestrator process not running | Start it (`npm run server` / `npm run processes`) |

Note: the tick connection is in-memory in the `data` process and does not
survive a restart (the capture keeps running; `data` re-sends its subscriptions
on connect) — always re-check after any orchestrator/process restart.
