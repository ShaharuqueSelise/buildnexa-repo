// Calendar days as "YYYY-MM-DD" strings, and working days. A working day is Monday to Friday:
// the MVP sells in the US and Germany, where the weekend is Saturday and Sunday, and public
// holidays are not tracked (removed 7 Dec 2026 with the Working days settings; every due date in
// the app and in the Functions counts the same five days). The Functions use the same rules on
// the server (functions/_shared/calendar.js).

/** Today in the browser's timezone. */
export const todayIso = () => new Date().toLocaleDateString("en-CA");

const weekday = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00Z`).getUTCDay();
export const isWeekend = (iso: string) => weekday(iso) === 0 || weekday(iso) === 6;

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const isWorkingDay = (iso: string) => !isWeekend(iso);

/** The same day if it is a working day, else the next one that is. */
export function nextWorkingDay(iso: string): string {
  let d = iso.slice(0, 10);
  let guard = 0;
  while (!isWorkingDay(d) && guard++ < 400) d = addDays(d, 1);
  return d;
}

/** Adds (or, for negative n, subtracts) working days. */
export function addWorkingDays(iso: string, n: number): string {
  let d = iso.slice(0, 10);
  let left = Math.abs(n);
  const step = n < 0 ? -1 : 1;
  let guard = 0;
  while (left > 0 && guard++ < 5000) {
    d = addDays(d, step);
    if (isWorkingDay(d)) left -= 1;
  }
  return d;
}

/** Working days after `from` up to and including `to` (0 when `to` is not later). */
export function workingDaysBetween(from: string, to: string): number {
  let count = 0;
  let d = from.slice(0, 10);
  const end = to.slice(0, 10);
  let guard = 0;
  while (d < end && guard++ < 20000) {
    d = addDays(d, 1);
    if (isWorkingDay(d)) count += 1;
  }
  return count;
}
