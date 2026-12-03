// Billing periods and India-time calendar helpers. PURE: every function takes
// the instant it works on; nothing here reads the clock.
//
// The business runs on Indian months. India has no daylight saving, so a
// fixed +05:30 offset is exact. A period is the string 'YYYY-MM'; an India
// calendar date is 'YYYY-MM-DD'. Both compare correctly as plain strings.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const pad = (n: number): string => String(n).padStart(2, '0');

/** The instant shifted so its UTC fields read as India wall-clock time. */
function istShifted(date: Date): Date {
  return new Date(date.getTime() + IST_OFFSET_MS);
}

/** India calendar date ('YYYY-MM-DD') of an instant. */
export function istDate(date: Date): string {
  const d = istShifted(date);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** Billing period ('YYYY-MM', India time) an instant falls in. */
export function periodOf(date: Date): string {
  return istDate(date).slice(0, 7);
}

/** The period in progress at `now`. */
export function currentPeriod(now: Date): string {
  return periodOf(now);
}

export function previousPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

/** The instant the period AFTER `period` begins: 00:00 India time on its 1st. */
export function nextPeriodStart(period: string): Date {
  const [y, m] = period.split('-').map(Number);
  // Month index `m` (1-based month used as 0-based) is the following month;
  // Date.UTC rolls December over into the next year.
  return new Date(Date.UTC(y, m, 1) - IST_OFFSET_MS);
}

/**
 * 12:00 India time on an India calendar date. Noon is the instant to store
 * for a date-only value: the day and month read the same in India time and
 * in UTC, whichever a later reader uses.
 */
export function istNoon(date: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12) - IST_OFFSET_MS);
}

/** A calendar date `days` after `date` (negative for before). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}
