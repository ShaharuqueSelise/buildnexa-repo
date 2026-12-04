// Working days and places per project (Block E, Part 1). A project's WorkingCalendar says which weekdays are
// off (weekendDays, 0 = Sunday … 6 = Saturday; default Saturday and Sunday) and which dates are
// holidays (a public-holiday preset, custom days, site shutdown days). Every due-date rule in the
// Functions goes through these helpers with the project's calendar, so an RFI due "in 5 working
// days" skips Good Friday in Berlin and the Christmas shutdown alike. With no calendar the rules
// are the old ones: Monday to Friday, no holidays.
//
// Dates are "YYYY-MM-DD" strings in the project's timezone; the helpers never touch the clock.
// Copied into each Function's index.js by tools/sync-functions.mjs ("shared calendar" markers).

const CAL_FIELDS = "calendar { country region weekendDays holidays { date name source } }";
const DEFAULT_WEEKEND = [0, 6];
const MAX_HOLIDAYS = 400;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const dayOf = (iso) => new Date(`${String(iso).slice(0, 10)}T12:00:00Z`);
const isoOf = (d) => d.toISOString().slice(0, 10);

/** The calendar a project row carries, cleaned: a Set of off weekdays and a Set of holiday dates. */
function calendarOf(project) {
  const cal = project?.calendar ?? {};
  const weekend = Array.isArray(cal.weekendDays) && cal.weekendDays.length ? cal.weekendDays.map(Number).filter((n) => n >= 0 && n <= 6) : DEFAULT_WEEKEND;
  const safeWeekend = weekend.length >= 7 ? DEFAULT_WEEKEND : weekend;
  const holidays = new Set((Array.isArray(cal.holidays) ? cal.holidays : []).map((h) => String(h?.date ?? "").slice(0, 10)).filter((d) => DATE_RE.test(d)));
  return { weekend: new Set(safeWeekend), holidays, country: cal.country ?? "", region: cal.region ?? "" };
}

const NO_CALENDAR = { weekend: new Set(DEFAULT_WEEKEND), holidays: new Set(), country: "", region: "" };

function addDays(iso, n) {
  const d = dayOf(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return isoOf(d);
}

function isWorkingDay(iso, cal = NO_CALENDAR) {
  const day = String(iso).slice(0, 10);
  return !cal.weekend.has(dayOf(day).getUTCDay()) && !cal.holidays.has(day);
}

/** The same day if it is a working day, else the next one that is. */
function nextWorkingDay(iso, cal = NO_CALENDAR) {
  let d = String(iso).slice(0, 10);
  let guard = 0;
  while (!isWorkingDay(d, cal) && guard++ < 400) d = addDays(d, 1);
  return d;
}

/** The same day if it is a working day, else the previous one that is. */
function previousWorkingDay(iso, cal = NO_CALENDAR) {
  let d = String(iso).slice(0, 10);
  let guard = 0;
  while (!isWorkingDay(d, cal) && guard++ < 400) d = addDays(d, -1);
  return d;
}

/** Adds (or, for negative n, subtracts) working days; the result is always a working day. */
function addWorkingDays(iso, n, cal = NO_CALENDAR) {
  let d = String(iso).slice(0, 10);
  let left = Math.abs(Number(n) || 0);
  const step = n < 0 ? -1 : 1;
  let guard = 0;
  while (left > 0 && guard++ < 5000) {
    d = addDays(d, step);
    if (isWorkingDay(d, cal)) left -= 1;
  }
  return d;
}

/** Working days after `from` up to and including `to` (0 when `to` is not later). */
function workingDaysBetween(from, to, cal = NO_CALENDAR) {
  let count = 0;
  let d = String(from).slice(0, 10);
  const end = String(to).slice(0, 10);
  let guard = 0;
  while (d < end && guard++ < 20000) {
    d = addDays(d, 1);
    if (isWorkingDay(d, cal)) count += 1;
  }
  return count;
}

// ---------- places (Project settings › Places): the Building › Level › Room tree ----------
// Punch items, RFIs and crew rows carry a place's code; the name and the path are looked up when shown.
const PLACES_FIELDS = "places { code name level parentCode sortOrder }";
const PLACE_CODE = /^[A-Z0-9][A-Z0-9.\-]{0,23}$/;
const MAX_PLACES = 500;

/** The places a project's settings carry, cleaned and in order. */
function sitePlacesOf(settings) {
  const rows = Array.isArray(settings?.places) ? settings.places : [];
  return rows
    .filter((p) => p && typeof p.code === "string" && p.code)
    .map((p) => ({ code: String(p.code), name: String(p.name ?? ""), level: Number(p.level) || 1, parentCode: String(p.parentCode ?? ""), sortOrder: Number(p.sortOrder) || 0 }))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code));
}

/** A place code someone chose: "" clears it; anything else must be in the project's tree. */
function placeCodeInput(value, places) {
  const code = String(value ?? "").trim().toUpperCase().slice(0, 24);
  if (!code) return "";
  if (!places.some((p) => p.code === code)) throw new Refused("BAD_PLACE", `"${code}" is not one of this project's places. The project manager keeps the tree in Project settings.`);
  return code;
}

/** "Building A › Level 2 › Room 2.04" for a code ("" when unknown). */
function placePathOf(code, places) {
  const byCode = new Map(places.map((p) => [p.code, p]));
  const parts = [];
  let cur = byCode.get(code);
  let guard = 0;
  while (cur && guard++ < 5) {
    parts.unshift(cur.name || cur.code);
    cur = cur.parentCode ? byCode.get(cur.parentCode) : undefined;
  }
  return parts.join(" › ");
}

export { CAL_FIELDS, MAX_PLACES, PLACES_FIELDS, PLACE_CODE, placeCodeInput, placePathOf, sitePlacesOf, DEFAULT_WEEKEND, MAX_HOLIDAYS, NO_CALENDAR, addDays, addWorkingDays, calendarOf, isWorkingDay, nextWorkingDay, previousWorkingDay, workingDaysBetween };
