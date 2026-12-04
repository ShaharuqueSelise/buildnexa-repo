// Public-holiday presets for Project settings › Working days (Block E, Part 1). A preset is a
// country (and for Germany a state) whose holidays are computed for the project's years and put in
// the calendar as rows with source "preset:<code>"; custom days and shutdowns are added by hand.
// Germany: the nine national days plus the state days; Austria and Switzerland: the national days
// (Swiss cantonal days differ too much to guess, so a PM adds those as custom days).
import type { HolidayRow } from "./workdays";

export type HolidayPreset = { code: string; country: string; name: string };

/** Easter Sunday (Gregorian, Anonymous algorithm) as yyyy-MM-dd. */
export function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const shift = (iso: string, days: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const fixed = (year: number, mmdd: string) => `${year}-${mmdd}`;

/** Buß- und Bettag: the Wednesday before 23 November. */
function repentanceDay(year: number): string {
  const d = new Date(`${year}-11-23T12:00:00Z`);
  const back = ((d.getUTCDay() - 3 + 7) % 7) || 7;
  return shift(`${year}-11-23`, -back);
}

type Rule = (year: number, easter: string) => [string, string][];

const DE_NATIONAL: Rule = (y, e) => [
  [fixed(y, "01-01"), "Neujahr"],
  [shift(e, -2), "Karfreitag"],
  [shift(e, 1), "Ostermontag"],
  [fixed(y, "05-01"), "Tag der Arbeit"],
  [shift(e, 39), "Christi Himmelfahrt"],
  [shift(e, 50), "Pfingstmontag"],
  [fixed(y, "10-03"), "Tag der Deutschen Einheit"],
  [fixed(y, "12-25"), "1. Weihnachtstag"],
  [fixed(y, "12-26"), "2. Weihnachtstag"]
];
const DE_STATE: Record<string, Rule> = {
  BW: (y, e) => [[fixed(y, "01-06"), "Heilige Drei Könige"], [shift(e, 60), "Fronleichnam"], [fixed(y, "11-01"), "Allerheiligen"]],
  BY: (y, e) => [[fixed(y, "01-06"), "Heilige Drei Könige"], [shift(e, 60), "Fronleichnam"], [fixed(y, "08-15"), "Mariä Himmelfahrt"], [fixed(y, "11-01"), "Allerheiligen"]],
  BE: (y) => [[fixed(y, "03-08"), "Internationaler Frauentag"]],
  BB: (y, e) => [[e, "Ostersonntag"], [shift(e, 49), "Pfingstsonntag"], [fixed(y, "10-31"), "Reformationstag"]],
  HB: (y) => [[fixed(y, "10-31"), "Reformationstag"]],
  HH: (y) => [[fixed(y, "10-31"), "Reformationstag"]],
  HE: (y, e) => [[shift(e, 60), "Fronleichnam"]],
  MV: (y) => [[fixed(y, "03-08"), "Internationaler Frauentag"], [fixed(y, "10-31"), "Reformationstag"]],
  NI: (y) => [[fixed(y, "10-31"), "Reformationstag"]],
  NW: (y, e) => [[shift(e, 60), "Fronleichnam"], [fixed(y, "11-01"), "Allerheiligen"]],
  RP: (y, e) => [[shift(e, 60), "Fronleichnam"], [fixed(y, "11-01"), "Allerheiligen"]],
  SL: (y, e) => [[shift(e, 60), "Fronleichnam"], [fixed(y, "08-15"), "Mariä Himmelfahrt"], [fixed(y, "11-01"), "Allerheiligen"]],
  SN: (y) => [[fixed(y, "10-31"), "Reformationstag"], [repentanceDay(y), "Buß- und Bettag"]],
  ST: (y) => [[fixed(y, "01-06"), "Heilige Drei Könige"], [fixed(y, "10-31"), "Reformationstag"]],
  SH: (y) => [[fixed(y, "10-31"), "Reformationstag"]],
  TH: (y) => [[fixed(y, "09-20"), "Weltkindertag"], [fixed(y, "10-31"), "Reformationstag"]]
};
const AT_NATIONAL: Rule = (y, e) => [
  [fixed(y, "01-01"), "Neujahr"],
  [fixed(y, "01-06"), "Heilige Drei Könige"],
  [shift(e, 1), "Ostermontag"],
  [fixed(y, "05-01"), "Staatsfeiertag"],
  [shift(e, 39), "Christi Himmelfahrt"],
  [shift(e, 50), "Pfingstmontag"],
  [shift(e, 60), "Fronleichnam"],
  [fixed(y, "08-15"), "Mariä Himmelfahrt"],
  [fixed(y, "10-26"), "Nationalfeiertag"],
  [fixed(y, "11-01"), "Allerheiligen"],
  [fixed(y, "12-08"), "Mariä Empfängnis"],
  [fixed(y, "12-25"), "Christtag"],
  [fixed(y, "12-26"), "Stefanitag"]
];
const CH_NATIONAL: Rule = (y, e) => [
  [fixed(y, "01-01"), "Neujahr"],
  [shift(e, -2), "Karfreitag"],
  [shift(e, 1), "Ostermontag"],
  [shift(e, 39), "Auffahrt"],
  [shift(e, 50), "Pfingstmontag"],
  [fixed(y, "08-01"), "Bundesfeiertag"],
  [fixed(y, "12-25"), "Weihnachten"],
  [fixed(y, "12-26"), "Stephanstag"]
];

const DE_STATE_NAMES: Record<string, string> = {
  BW: "Baden-Württemberg", BY: "Bayern", BE: "Berlin", BB: "Brandenburg", HB: "Bremen", HH: "Hamburg", HE: "Hessen", MV: "Mecklenburg-Vorpommern",
  NI: "Niedersachsen", NW: "Nordrhein-Westfalen", RP: "Rheinland-Pfalz", SL: "Saarland", SN: "Sachsen", ST: "Sachsen-Anhalt", SH: "Schleswig-Holstein", TH: "Thüringen"
};

/** Every preset the page offers, grouped by country in the order shown. */
export const HOLIDAY_PRESETS: HolidayPreset[] = [
  ...Object.keys(DE_STATE_NAMES).map((code) => ({ code: `de-${code.toLowerCase()}`, country: "DE", name: `Germany · ${DE_STATE_NAMES[code]}` })),
  { code: "at", country: "AT", name: "Austria" },
  { code: "ch", country: "CH", name: "Switzerland (national days)" }
];

export const presetOf = (code: string) => HOLIDAY_PRESETS.find((p) => p.code === code);

/** The holidays of a preset for the given years, as calendar rows (source "preset:<code>"). */
export function holidaysFor(presetCode: string, years: number[]): HolidayRow[] {
  const preset = presetOf(presetCode);
  if (!preset) return [];
  const out: HolidayRow[] = [];
  for (const year of years) {
    const easter = easterSunday(year);
    const rows: [string, string][] = preset.country === "AT" ? AT_NATIONAL(year, easter) : preset.country === "CH" ? CH_NATIONAL(year, easter) : [...DE_NATIONAL(year, easter), ...(DE_STATE[presetCode.slice(3).toUpperCase()]?.(year, easter) ?? [])];
    for (const [date, name] of rows) out.push({ date, name, source: `preset:${presetCode}` });
  }
  const seen = new Set<string>();
  return out.filter((h) => (seen.has(h.date) ? false : (seen.add(h.date), true))).sort((a, b) => a.date.localeCompare(b.date));
}

/** The years a project spans (start to end, at least this year), capped to 12. */
export function projectYears(startDate?: string, endDate?: string): number[] {
  const thisYear = new Date().getFullYear();
  const from = Number(String(startDate ?? "").slice(0, 4)) || thisYear;
  const to = Number(String(endDate ?? "").slice(0, 4)) || thisYear;
  const a = Math.min(from, thisYear);
  const b = Math.min(Math.max(to, thisYear), a + 11);
  const years: number[] = [];
  for (let y = a; y <= b; y += 1) years.push(y);
  return years;
}
