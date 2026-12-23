/** Trading window and per-hour limit (src/tradingHours.ts). */
import { tradingHoursError, tradingHoursFrom, hourlyLimit, DEFAULT_TRADING_HOURS } from '../tradingHours';

let failed = false;
function assert(cond: boolean, msg: string) { console.log(`  ${cond ? 'PASS' : 'FAIL'}: ${msg}`); if (!cond) { failed = true; process.exitCode = 1; } }
const ist = (hh: number, mm: number) => Date.UTC(2026, 11, 21, hh, mm) - 5.5 * 3600_000; // 2026-12-21 hh:mm IST
const h = DEFAULT_TRADING_HOURS;

assert(tradingHoursError({ now: ist(9, 59), hours: h, startedMs: [], waiting: 0 })?.includes('10:00 to 15:00') === true, '09:59 refused');
assert(tradingHoursError({ now: ist(10, 0), hours: h, startedMs: [], waiting: 0 }) === undefined, '10:00 allowed');
assert(tradingHoursError({ now: ist(14, 59), hours: h, startedMs: [], waiting: 0 }) === undefined, '14:59 allowed');
assert(tradingHoursError({ now: ist(15, 0), hours: h, startedMs: [], waiting: 0 }) !== undefined, '15:00 refused');
assert(tradingHoursError({ now: ist(10, 40), hours: h, startedMs: [ist(10, 5)], waiting: 0 })?.includes('per hour') === true, 'second trade in the 10 o clock hour refused');
assert(tradingHoursError({ now: ist(11, 0), hours: h, startedMs: [ist(10, 59)], waiting: 0 }) === undefined, 'next clock hour allowed');
assert(tradingHoursError({ now: ist(12, 30), hours: h, startedMs: [], waiting: 1 }) !== undefined, 'a buy waiting to fill counts');
assert(tradingHoursError({ now: ist(12, 30), hours: { ...h, maxTradesPerHour: 2 }, startedMs: [ist(12, 1)], waiting: 0 }) === undefined, 'limit 2: second allowed');
assert(JSON.stringify(tradingHoursFrom(undefined)) === JSON.stringify(h), 'absent config -> defaults');
assert(tradingHoursFrom({ tradingWindow: { start: '15:00', end: '10:00' } }).start === '10:00', 'reversed window -> default');
assert(tradingHoursFrom({ tradingWindow: { start: '09:30', end: '14:00' }, maxTradesPerHour: 2 }).maxTradesPerHour === 2, 'config values read');
// hourlyLimit: the Flash Trade panel's status (GET /order/trade-limit-status), the same rule and message as tradingHoursError's per-hour part.
const full = hourlyLimit({ now: ist(10, 40), hours: h, startedMs: [ist(10, 5)], waiting: 0 });
assert(full.reached && full.inHour === 1 && full.nextHour === '11:00' && full.nextHourAt === ist(11, 0), `reached, next hour 11:00 (${JSON.stringify(full)})`);
assert(full.error === tradingHoursError({ now: ist(10, 40), hours: h, startedMs: [ist(10, 5)], waiting: 0 }), 'same message as the buy refusal');
assert(!hourlyLimit({ now: ist(11, 0), hours: h, startedMs: [ist(10, 59)], waiting: 0 }).reached, 'a new clock hour clears it');
assert(hourlyLimit({ now: ist(12, 30), hours: h, startedMs: [], waiting: 1 }).reached, 'a buy waiting to fill counts');
assert(!hourlyLimit({ now: ist(12, 30), hours: { ...h, maxTradesPerHour: 2 }, startedMs: [ist(12, 1)], waiting: 0 }).reached, 'limit 2: one trade does not reach it');
assert(hourlyLimit({ now: ist(14, 10), hours: h, startedMs: [ist(14, 0)], waiting: 0 }).nextHour === '15:00', 'next hour after 14:xx is 15:00');
// The last slot of the window (14:00-15:00): there is no next slot today.
const last = hourlyLimit({ now: ist(14, 10), hours: h, startedMs: [ist(14, 0)], waiting: 0 });
assert(last.closedForDay === true && /closed for the day/i.test(last.error ?? '') && !/15:00/.test(last.error ?? ''), `last slot: closed for the day (${JSON.stringify(last)})`);
assert(full.closedForDay === false, 'an earlier slot is not closed for the day');
if (failed) console.log('FAILED'); else console.log('OK');
