# User onboarding: open items and numbers to finalize

Status as of 2026-11-30. Individual traders are now **employees**: Admin creates each one on the Admin page (username, password and employment details, which generate the offer letter) and releases salaries there (`docs/superpowers/specs/2026-11-30-employees-design.md`). Every number below is a placeholder until the owner confirms it.

## 1. Rules per proficiency level (`config.yml` -> `settings.levelRules`)

| Rule | Beginner | Advanced | Status |
|---|---|---|---|
| Daily loss limit (% of allocated capital) | 25% | 25% | PLACEHOLDER: today's global value copied to both levels. Real figures to be decided. |
| Weekly loss limit (% of allocated capital) | 50% | 50% | PLACEHOLDER: same as above. |

- A user's level is `proficiencyLevel` on the user document (`beginner` by default, `advanced`). The frontend has no screen for requesting or approving Advanced; an admin can set it with "Make Advanced" on the Admin users list.
- Missing fields fall back to global `settings.maxDailyDrawdownPercent` / `maxWeeklyDrawdownPercent`.

## 2. Where these numbers appear

- `config.yml` `settings.levelRules`: the single source; live loss limits (`bookkeeping.ts`) and the level table (`levelTable.ts`) read it.

## 3. Decisions pending

- Final daily and weekly percentages per level.
- Privacy Policy and Privacy Notice wording for employees (sign-in by password, salary records, offer letter).
- Remove `settings.eodEmailTestRecipient` from `config.yml` only when the email content is approved; until then every customer email goes to the test recipient.

## 4. Account deletion (DPDP Act)

- Only an admin deletes an employee (`DELETE /users/:email`); there is no self-delete. Code: `src/accountDeletion.ts`.
- Deleted: the user row, KYC documents, offer letter, salary slips, bank/UPI details, notifications, email records, mirror legs, and `./storage/<user>/`.
- Kept: `Trade`, `closedTrades`, `orderOwners`, `salaries` (and pending-order rows) with the account key replaced by a random pseudonym `deleted-<12 hex>`; the pseudonym is not derivable from the key and is not stored anywhere else.
- The same username can be created again, with a clean history.
- Refused while the employee has open positions or an unpaid salary record; admin accounts cannot be deleted.
- Not covered (decide): emails already delivered to the user's own mailbox; server logs (`logs/`) that may contain the email; database backups; an erasure log (currently only a log line without the email).
- Erasure log: Mongo `erasureLog` (one row per request, never deleted; `GET /admin/erasure-log`). Fields: pseudonym, HMAC-SHA256 of the email keyed with `SESSION_COOKIE_SECRET` (shows "this email was erased" on request, cannot be reversed; changing the secret breaks that lookup), requester (admin's email), status (started / completed / failed), timestamps, per-collection counts, documents deleted, storage removed. No name, email or other personal data. Retention period of the log itself is to be decided.
