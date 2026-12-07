// Where a project is and how it counts. The MVP sells in the United States and Germany (narrowed
// from Europe + US on 7 Dec 2026), so the choices here are the US and German time zones, the dollar
// and the euro, the two countries, and their number/date locales. Adding a market is adding to
// these lists. Defaults come from the device (its time zone and language), never from a fixed city.
// The project's own locale (Project settings › General) drives every date and money format in the
// app once the shell has set it with setProjectLocale.

/** The browser's language tag, e.g. "en-US" or "de-DE". */
export function deviceLocale(): string {
  return (typeof navigator !== "undefined" && navigator.language) || "en-US";
}
/** The device's IANA time zone, e.g. "America/Chicago". */
export function deviceTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}
/** The device's region code ("US", "DE"), from its language tag; "" when unknown. */
export function deviceRegion(): string {
  try { return (new Intl.Locale(deviceLocale()).maximize().region ?? "").toUpperCase(); } catch { return ""; }
}

let projectLocale = "";
/** The shell calls this when the current project changes; "" means the device's own locale. */
export function setProjectLocale(l?: string) { projectLocale = l ?? ""; }

let uiLanguage = "";
/** The localization provider sets the UI language ("en", "de"). Every word a formatter writes (month and weekday names, country names) is in it. */
export function setUiLanguage(l?: string) { uiLanguage = l ?? ""; }
const nameLocale = () => uiLanguage || deviceLocale();

const regionOf = (tag: string) => { try { return new Intl.Locale(tag).region ?? ""; } catch { return ""; } };
/**
 * The locale every formatter uses: the UI language for the words, the project's region for the
 * order and separators. A German project in an English UI gives "en-DE": "14 Dec 2026", "1.250.000 €",
 * Monday-first weeks; a US project gives "en-US": "Dec 14, 2026", "$1,250,000", Sunday-first.
 */
export function uiLocale(): string {
  return uiLocaleFor(projectLocale || deviceLocale());
}
/** The same, for a project locale that is not the current one (the New project form, before the project exists). */
export function uiLocaleFor(projectTag: string): string {
  const lang = (uiLanguage || deviceLocale()).split("-")[0] || "en";
  const region = regionOf(projectTag || deviceLocale());
  return region ? `${lang}-${region}` : lang;
}

/** A list with the current value kept in front when the list would not offer it (an older project). */
export const withCurrent = (list: string[], value: string) => (value && !list.includes(value) ? [value, ...list] : list);

// ---------- Time zones ----------
// The US zones (the continental four, Alaska, Hawaii, Arizona's no-DST zone) and Germany's one.
const ZONES = ["UTC", "America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu", "Europe/Berlin"];
/** The US and German zones, UTC first, the device's zone kept even if it is elsewhere. */
export function timeZones(current = ""): string[] {
  return withCurrent(withCurrent(ZONES, deviceTimeZone()), current);
}
/** The zone a new project starts with: the device's own when it is a US or German zone, else the country's main zone (New York, Berlin). */
export function defaultTimeZone(country = defaultCountry()): string {
  const device = deviceTimeZone();
  if (ZONES.includes(device) && (country === "DE") === (device === "Europe/Berlin")) return device;
  return country === "DE" ? "Europe/Berlin" : "America/New_York";
}

// ---------- Currencies ----------
/** The US dollar and the euro. */
export const CURRENCIES = ["USD", "EUR"];
/** The currency a country pays in: EUR in Germany, USD in the US and when the region is unknown. */
export function currencyFor(region: string): string {
  return region === "DE" ? "EUR" : "USD";
}
/** Money in the project's locale: $1,250,000 or 1.250.000 €; compact gives $1.3M. */
export function fmtMoney(v: number, currency: string, opts: { compact?: boolean; maxDigits?: number; minDigits?: number } = {}): string {
  const cur = /^[A-Z]{3}$/.test(currency) ? currency : "USD";
  try {
    return new Intl.NumberFormat(uiLocale(), { style: "currency", currency: cur, notation: opts.compact ? "compact" : "standard", maximumFractionDigits: opts.maxDigits ?? (opts.compact ? 1 : 0), minimumFractionDigits: opts.minDigits ?? 0 }).format(v);
  } catch {
    return `${v} ${cur}`;
  }
}

/** The same money string as parts (currency symbol, digits, separators), for a display that sets the symbol in another font. */
export function fmtMoneyParts(v: number, currency: string, opts: { compact?: boolean; maxDigits?: number; minDigits?: number } = {}): { type: string; value: string }[] {
  const cur = /^[A-Z]{3}$/.test(currency) ? currency : "USD";
  try {
    return new Intl.NumberFormat(uiLocale(), { style: "currency", currency: cur, notation: opts.compact ? "compact" : "standard", maximumFractionDigits: opts.maxDigits ?? (opts.compact ? 1 : 0), minimumFractionDigits: opts.minDigits ?? 0 }).formatToParts(v).map((p) => ({ type: p.type, value: p.value }));
  } catch {
    return [{ type: "integer", value: `${v} ${cur}` }];
  }
}

// ---------- Countries ----------
/** The United States and Germany. */
export const COUNTRIES = ["US", "DE"];
/** "Germany", "United States": the country's name in the UI locale. */
export function countryName(code: string): string {
  try { return new Intl.DisplayNames([nameLocale()], { type: "region" }).of(code) ?? code; } catch { return code; }
}
/** The device's country when it is one we sell in, else the US. */
export function defaultCountry(): string {
  const r = deviceRegion();
  return COUNTRIES.includes(r) ? r : "US";
}

// ---------- Locales (number and date format) ----------
/** US English (12/31/2026, $1,250,000) and German (31.12.2026, 1.250.000 €). */
export const LOCALES = ["en-US", "de-DE"];
/** de-DE for a German device, else en-US. */
export function defaultLocale(country = deviceRegion()): string {
  return country === "DE" ? "de-DE" : "en-US";
}
/** "English (United States)" for a locale tag, in the UI locale. */
export function localeName(tag: string): string {
  try { return new Intl.DisplayNames([nameLocale()], { type: "language" }).of(tag) ?? tag; } catch { return tag; }
}

// ---------- Calendar conventions of the locale ----------
const SUNDAY_FIRST = new Set(["US"]);
/** 0 = Sunday … 6 = Saturday: the first day of the week in the UI locale (Monday in Germany, Sunday in the US). */
export function weekStartsOn(tag = uiLocale()): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
  try {
    const loc = new Intl.Locale(tag) as unknown as { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (info?.firstDay) return (info.firstDay % 7) as 0 | 1 | 2 | 3 | 4 | 5 | 6;
    const region = (new Intl.Locale(tag).maximize().region ?? "").toUpperCase();
    return SUNDAY_FIRST.has(region) ? 0 : 1;
  } catch { return 1; }
}
export type DateOrder = "dmy" | "mdy" | "ymd";
/** The order a typed date takes in the UI locale: 31/12/2026 in Europe, 12/31/2026 in the US. */
export function dateOrder(tag = uiLocale()): DateOrder {
  try {
    const types = new Intl.DateTimeFormat(tag, { year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(2001, 11, 31)).map((p) => p.type).filter((t) => t === "year" || t === "month" || t === "day");
    const key = types.map((t) => t[0]).join("");
    return key === "mdy" || key === "ymd" ? key : "dmy";
  } catch { return "dmy"; }
}
