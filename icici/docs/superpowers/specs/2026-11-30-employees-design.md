# Individual traders become employees (2026-11-30)

## Why
Regulation does not permit an outside individual to access the trading account. Users of the app are now: **Admin** (Google sign-in), **Analysts** (contractors, by invitation link) and **Employees** (username and password set by Admin).

## Decisions (owner)
- Employee keeps: Trade page, own trades, phone, trading mode, PAN / Aadhaar / bank details, account level with "Request Advanced" and capital requests (no terms acceptance, no GSTIN upgrade).
- Payouts are replaced by itemised monthly salaries; GST and invoices are removed. Admin reviews a month on the Users tab ("Release salaries"), may add a bonus per employee, and releases it; each employee sees their payslips under Profile > Salaries. This replaces the earlier Salaries tab and letterhead-only slip.
- Agreement emails are replaced by an offer letter generated when Admin creates the employee (no upload).
- Both PDFs follow the owner's templates. Printed employer: Nivedha Tech, admin@nivedhatech.com, +91 9840479447, proprietor Karthikeyan S; no registered address or Udyam line.
- No self-delete. No end-of-day email for employees. Admin picks the username.
- Daily and weekly loss limits keep blocking trading.
- Invitation links are for Analysts only.

## Identity (approach)
Trades, sessions and notifications are keyed by `users.email`.
- Chosen: keep that key; an employee gets `<username>@employee.invalid` (never mailed or shown) plus `username`. The trading engine is unchanged.
- Rejected: a bare username as key (`src/util/realUser.ts` treats an id without `@` as a strategy, so lock profits and the combined profit limit would take employees' positions); a new user-id field (large change to order bookkeeping).

## Not included
- No button to reopen an account closed by the weekly loss limit (cleared in Mongo, as before).
- Employees are not in `FrontendStrategy.users` (`config.yml`) unless listed there.
- Researcher (Individual) forecast code remains, unused: no invitation can be created for it. Re-invite of an existing Researcher is unchanged (none exists).

API: `docs/architecture/API.md`. Tests: `src/test/employeeAuth.test.ts`, `salary.test.ts`.
