// Calendar days as "YYYY-MM-DD" strings, and working days. Without a calendar a working day is
// Monday to Friday; with the project's WorkingCalendar (Project settings › Working days) the off
// weekdays and the holidays (public-holiday preset, custom days, site shutdown) are skipped too.
// The Functions use the same rules on the server (functions/_shared/calendar.js).

export type HolidayRow = { date: string; name?: string; source?: string };
export type WorkingCalendarRow = { country?: string; region?: string; weekendDays?: number[]; holidays?: HolidayRow[] };
export type Calendar = { weekend: Set<number>; holidays: Set<string> };

export const DEFAULT_WEEKEND = [0, 6];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Today in the browser's timezone. */
export const todayIso = () => new Date().toLocaleDateString("en-CA");

const weekday = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00Z`).getUTCDay();
export const isWeekend = (iso: string) => weekday(iso) === 0 || weekday(iso) === 6;

export const NO_CALENDAR: Calendar = { weekend: new Set(DEFAULT_WEEKEND), holidays: new Set() };

/** The calendar a project row carries, cleaned (the default when the project has none). */
export function calendarOf(cal?: WorkingCalendarRow | null): Calendar {
  const weekend = (cal?.weekendDays ?? []).map(Number).filter((n) => n >= 0 && n <= 6);
  const holidays = new Set((cal?.holidays ?? []).map((h) => String(h?.date ?? "").slice(0, 10)).filter((d) => DATE_RE.test(d)));
  return { weekend: new Set(weekend.length && weekend.length < 7 ? weekend : DEFAULT_WEEKEND), holidays };
}

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const isWorkingDay = (iso: string, cal: Calendar = NO_CALENDAR) => {
  const day = iso.slice(0, 10);
  return !cal.weekend.has(weekday(day)) && !cal.holidays.has(day);
};

/** The same day if it is a working day, else the next one that is. */
export function nextWorkingDay(iso: string, cal: Calendar = NO_CALENDAR): string {
  let d = iso.slice(0, 10);
  let guard = 0;
  while (!isWorkingDay(d, cal) && guard++ < 400) d = addDays(d, 1);
  return d;
}

/** Adds (or, for negative n, subtracts) working days. */
export function addWorkingDays(iso: string, n: number, cal: Calendar = NO_CALENDAR): string {
  let d = iso.slice(0, 10);
  let left = Math.abs(n);
  const step = n < 0 ? -1 : 1;
  let guard = 0;
  while (left > 0 && guard++ < 5000) {
    d = addDays(d, step);
    if (isWorkingDay(d, cal)) left -= 1;
  }
  return d;
}

/** Working days after `from` up to and including `to` (0 when `to` is not later). */
export function workingDaysBetween(from: string, to: string, cal: Calendar = NO_CALENDAR): number {
  let count = 0;
  let d = from.slice(0, 10);
  const end = to.slice(0, 10);
  let guard = 0;
  while (d < end && guard++ < 20000) {
    d = addDays(d, 1);
    if (isWorkingDay(d, cal)) count += 1;
  }
  return count;
}
