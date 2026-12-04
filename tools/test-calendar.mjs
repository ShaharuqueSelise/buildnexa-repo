// Local test of Block E, Part 1: the shared working-day and places helpers (functions/_shared/
// calendar.js) and the projects Function's General, Working days and Places actions, against the same
// in-memory fake of the Blocks token and Data Gateway as tools/test-punch.mjs.
//   node tools/test-calendar.mjs
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const store = {};
const rows = (schema) => (store[schema] ??= []);

globalThis.fetch = async (url, init) => {
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).includes("/oidc/token")) return json({ access_token: "test-token" });
  if (String(url).includes("/logic/v4/")) return json({ isSuccess: true });
  const { query, variables } = JSON.parse(init.body);
  let m;
  if ((m = /\{\s*get(\w+)s\(/.exec(query))) {
    const filter = JSON.parse(variables.input.filter ?? "{}");
    const at = query.indexOf("{", query.indexOf("items"));
    let depth = 0;
    let end = at;
    for (; end < query.length; end += 1) {
      if (query[end] === "{") depth += 1;
      if (query[end] === "}" && --depth === 0) break;
    }
    const wanted = query.slice(at + 1, end).replace(/\{[^{}]*\}/g, " ").replace(/\{[^{}]*\}/g, " ").trim().split(/\s+/);
    const items = rows(m[1])
      .filter((r) => Object.entries(filter).every(([k, v]) => r[k] === v))
      .map((r) => Object.fromEntries(wanted.filter((f) => f in r).map((f) => [f, structuredClone(r[f])])));
    return json({ data: { [`get${m[1]}s`]: { items } } });
  }
  if ((m = /insert(\w+)\(/.exec(query))) {
    const itemId = randomUUID();
    rows(m[1]).push({ ...structuredClone(variables.input), ItemId: itemId });
    return json({ data: { [`insert${m[1]}`]: { acknowledged: true, itemId } } });
  }
  if ((m = /update(\w+)\(/.exec(query))) {
    const hit = rows(m[1]).filter((r) => Object.entries(variables.where).every(([k, cond]) => r[k] === cond.eq));
    for (const r of hit) Object.assign(r, structuredClone(variables.input));
    return json({ data: { [`update${m[1]}`]: { acknowledged: hit.length > 0, totalImpactedData: hit.length } } });
  }
  throw new Error(`fake gateway: unknown query ${query.slice(0, 60)}`);
};

// The shared helpers refer to Refused (defined by blocks.js inside a Function); here the test provides it.
globalThis.Refused = class Refused extends Error { constructor(code, message) { super(message); this.code = code; } };
const cal = await import(pathToFileURL(join(here, "..", "functions", "_shared", "calendar.js")).href);
const { default: handler } = await import(pathToFileURL(join(here, "..", "functions", "projects", "index.js")).href);

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${error.message}`);
  }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const eq = (a, b, what) => expect(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const ok = (r, what) => expect(r.ok === true, `${what}: expected ok, got ${r.code} ${r.error}`);
const refused = (r, code, what) => expect(r.ok === false && r.code === code, `${what}: expected ${code}, got ${r.ok ? "ok" : `${r.code} ${r.error}`}`);

console.log("shared calendar");
const DE = cal.calendarOf({ calendar: { country: "DE", weekendDays: [0, 6], holidays: [{ date: "2026-04-03T00:00:00Z", name: "Karfreitag" }, { date: "2026-04-06", name: "Ostermontag" }] } });
await test("no calendar: Monday to Friday, no holidays", () => {
  const c = cal.calendarOf({});
  eq([...c.weekend], [0, 6], "weekend");
  eq(cal.nextWorkingDay("2026-04-11", c), "2026-04-13", "Saturday → Monday"); // 2026-04-11 is a Saturday
  eq(cal.addWorkingDays("2026-04-10", 1, c), "2026-04-13", "Friday + 1 = Monday");
  eq(cal.workingDaysBetween("2026-04-10", "2026-04-13", c), 1, "Fri → Mon is one working day");
  eq(cal.workingDaysBetween("2026-04-13", "2026-04-10", c), 0, "backwards is 0");
});
await test("holidays are skipped like weekends (Easter 2026)", () => {
  expect(!cal.isWorkingDay("2026-04-03", DE), "Good Friday is off");
  expect(!cal.isWorkingDay("2026-04-06", DE), "Easter Monday is off");
  eq(cal.addWorkingDays("2026-04-02", 1, DE), "2026-04-07", "Thu + 1 skips Fri, Sat, Sun, Mon");
  eq(cal.workingDaysBetween("2026-04-02", "2026-04-07", DE), 1, "one working day across Easter");
  eq(cal.nextWorkingDay("2026-04-03", DE), "2026-04-07", "a holiday due date moves to the next working day");
  eq(cal.previousWorkingDay("2026-04-06", DE), "2026-04-02", "and back over it");
  eq(cal.addWorkingDays("2026-04-07", -1, DE), "2026-04-02", "minus one working day over Easter");
});
await test("a Friday-Saturday weekend makes Sunday a working day", () => {
  const c = cal.calendarOf({ calendar: { weekendDays: [5, 6] } });
  expect(cal.isWorkingDay("2026-04-12", c), "Sunday works");
  eq(cal.nextWorkingDay("2026-04-10", c), "2026-04-12", "Friday → Sunday");
});
await test("every weekday off falls back to Saturday and Sunday; bad dates are ignored", () => {
  const c = cal.calendarOf({ calendar: { weekendDays: [0, 1, 2, 3, 4, 5, 6], holidays: [{ date: "nope" }, { date: "2026-05-01" }] } });
  eq([...c.weekend], [0, 6], "weekend");
  eq([...c.holidays], ["2026-05-01"], "holidays");
});
await test("places: the path, the cleaned list and a chosen code", () => {
  const places = cal.sitePlacesOf({ places: [{ code: "A.2.04", name: "Room 2.04", level: 3, parentCode: "A.2", sortOrder: 2 }, { code: "A", name: "Building A", level: 1, parentCode: "", sortOrder: 0 }, { code: "A.2", name: "Level 2", level: 2, parentCode: "A", sortOrder: 1 }, { code: "", name: "junk" }] });
  eq(places.map((p) => p.code), ["A", "A.2", "A.2.04"], "sorted, junk dropped");
  eq(cal.placePathOf("A.2.04", places), "Building A › Level 2 › Room 2.04", "path");
  eq(cal.placeCodeInput(" a.2 ", places), "A.2", "upper-cased and trimmed");
  eq(cal.placeCodeInput("", places), "", "empty clears");
  let code = "";
  try { cal.placeCodeInput("B.1", places); } catch (e) { code = e.code; }
  eq(code, "BAD_PLACE", "unknown code refused");
});

console.log("projects Function: General, Working days, Places");
const T = "company-west";
const P = "p1";
rows("Project").push({
  ItemId: P, tenantRole: T, number: "PRJ-001", name: "Tank Farm", status: "active", timezone: "Europe/Berlin", currency: "EUR", locale: "de-DE",
  clientName: "Owner AG", projectType: "Industrial", stage: "construction", address: { street: "Hafenstr. 1", city: "Hamburg", country: "DE" },
  startDate: "2026-01-05T00:00:00Z", endDate: "2026-12-18T00:00:00Z", settings: { trades: [{ code: "EL", name: "Electrical", colour: "#f59e0b", isActive: true }] },
  calendar: { country: "DE", weekendDays: [0, 6], holidays: [] }
});
for (const [userId, role] of [["pm", "project-manager"], ["supt", "superintendent"]]) {
  rows("OrgMember").push({ ItemId: `om-${userId}`, tenantRole: T, userId, email: `${userId}@test.example`, displayName: userId.toUpperCase(), companyId: "gc", companyName: "West Build", companyRelation: "self", orgRole: "staff", status: "active" });
  rows("ProjectMember").push({ ItemId: `${P}-${userId}`, tenantRole: T, projectId: P, userId, orgMemberId: `om-${userId}`, displayName: userId.toUpperCase(), companyRelation: "self", role, status: "active" });
}
const call = (user, body) =>
  handler({ method: "POST", body: { projectId: P, ...body } }, {
    context: { tenantId: "TEN", userId: user, organizationId: "ORG", roles: [T, "staff"] },
    env: { CLIENT_ID: "id", CLIENT_SECRET: "secret" },
    log: { error: (...a) => console.error("  [function error]", ...a), warn() {}, info() {} }
  });
const project = () => rows("Project").find((r) => r.ItemId === P);
const audits = (action) => rows("ActivityEvent").filter((r) => r.action === action);

await test("settings: the facts, the calendar and the (empty) places come with the settings", async () => {
  const r = await call("pm", { action: "settings" });
  ok(r, "settings");
  expect(r.canEdit === true, "PM may edit");
  eq(r.general.currency, "EUR", "currency");
  eq(r.general.startDate, "2026-01-05", "start as yyyy-MM-dd");
  eq(r.general.street, "Hafenstr. 1", "street");
  eq(r.calendar.weekendDays, [0, 6], "weekend");
  eq(r.settings.places, [], "no places yet");
  const s = await call("supt", { action: "settings" });
  ok(s, "supt reads");
  expect(s.canEdit === false, "supt may not edit");
});
await test("General: the superintendent is refused; bad name and dates are refused", async () => {
  refused(await call("supt", { action: "saveGeneral", general: { name: "New name" } }), "NOT_ALLOWED", "supt");
  refused(await call("pm", { action: "saveGeneral", general: { name: "X" } }), "BAD_NAME", "short name");
  refused(await call("pm", { action: "saveGeneral", general: { endDate: "2026-01-01" } }), "BAD_DATES", "end before start");
  refused(await call("pm", { action: "saveGeneral", general: { timezone: "Mars/Olympus" } }), "BAD_TIMEZONE", "timezone");
  refused(await call("pm", { action: "saveGeneral", general: { currency: "Euro" } }), "BAD_CURRENCY", "currency");
});
await test("General: the currency is fixed while the budget is locked; a draft budget follows it", async () => {
  rows("Budget").push({ ItemId: "b1", tenantRole: T, projectId: P, status: "locked", currency: "EUR", lockedAt: "2026-03-01T00:00:00Z" });
  refused(await call("pm", { action: "saveGeneral", general: { currency: "CHF" } }), "BUDGET_LOCKED", "locked");
  rows("Budget")[0].status = "draft";
  const r = await call("pm", { action: "saveGeneral", general: { currency: "CHF", clientName: "Owner GmbH", endDate: "2027-01-29" } });
  ok(r, "save");
  eq(r.changed.sort(), ["clientName", "currency", "endDate"], "changed");
  eq(project().currency, "CHF", "project currency");
  eq(project().endDate, "2027-01-29T00:00:00Z", "end stored as a DateTime");
  eq(project().address.street, "Hafenstr. 1", "address kept");
  eq(rows("Budget")[0].currency, "CHF", "draft budget follows");
  eq(audits("generalChanged").length, 1, "one history entry");
  eq(JSON.parse(audits("generalChanged")[0].beforeJson).currency, "EUR", "before");
  const same = await call("pm", { action: "saveGeneral", general: { currency: "CHF" } });
  ok(same, "no change");
  eq(same.changed, [], "nothing changed");
});
await test("Working days: keep one working day; bad dates and sources refused", async () => {
  refused(await call("pm", { action: "saveCalendar", calendar: { weekendDays: [0, 1, 2, 3, 4, 5, 6] } }), "BAD_WEEKEND", "all off");
  refused(await call("pm", { action: "saveCalendar", calendar: { weekendDays: [7] } }), "BAD_WEEKEND", "7");
  refused(await call("pm", { action: "saveCalendar", calendar: { holidays: [{ date: "2026-13-01" }] } }), "BAD_HOLIDAYS", "date");
  refused(await call("pm", { action: "saveCalendar", calendar: { holidays: [{ date: "2026-05-01", source: "whatever" }] } }), "BAD_HOLIDAYS", "source");
  refused(await call("supt", { action: "saveCalendar", calendar: { weekendDays: [0] } }), "NOT_ALLOWED", "supt");
});
await test("Working days: saved sorted and without duplicates; the settings read it back", async () => {
  const r = await call("pm", {
    action: "saveCalendar",
    calendar: { country: "de", region: "hh", weekendDays: [6, 0], holidays: [
      { date: "2026-12-24", name: "Shutdown", source: "shutdown" }, { date: "2026-05-01", name: "Tag der Arbeit", source: "preset:de-hh" },
      { date: "2026-05-01", name: "dup", source: "custom" }, { date: "2026-10-31", name: "Reformationstag", source: "PRESET:de-hh" }
    ] }
  });
  ok(r, "save");
  eq(r.calendar.holidays.map((h) => h.date), ["2026-05-01", "2026-10-31", "2026-12-24"], "sorted, deduped");
  eq(r.calendar.holidays[0].source, "preset:de-hh", "the first entry for a date wins");
  eq(r.calendar.country, "DE", "country upper-cased");
  eq(project().calendar.holidays[0].date, "2026-05-01T00:00:00Z", "stored as a DateTime");
  const s = await call("pm", { action: "settings" });
  eq(s.calendar.holidays.map((h) => h.date), ["2026-05-01", "2026-10-31", "2026-12-24"], "read back as yyyy-MM-dd");
  eq(audits("calendarChanged").length, 1, "history");
});
const tree = [
  { code: "A", name: "Building A", level: 1, parentCode: "", sortOrder: 0 },
  { code: "A.2", name: "Level 2", level: 2, parentCode: "A", sortOrder: 1 },
  { code: "A.2.04", name: "Room 2.04", level: 3, parentCode: "A.2", sortOrder: 2 }
];
await test("Places: codes, levels and parents are checked", async () => {
  refused(await call("pm", { action: "savePlaces", places: [{ code: "A 1", name: "x", level: 1 }] }), "BAD_PLACE_CODE", "space in code");
  refused(await call("pm", { action: "savePlaces", places: [{ code: "A", name: "", level: 1 }] }), "BAD_PLACE_NAME", "no name");
  refused(await call("pm", { action: "savePlaces", places: [{ code: "A", name: "A", level: 4 }] }), "BAD_PLACE_LEVEL", "level 4");
  refused(await call("pm", { action: "savePlaces", places: [{ code: "A.2", name: "Level 2", level: 2, parentCode: "A" }] }), "BAD_PLACE_PARENT", "parent missing");
  refused(await call("pm", { action: "savePlaces", places: [tree[0], { ...tree[0] }] }), "DUPLICATE_PLACE", "duplicate");
  refused(await call("pm", { action: "savePlaces", places: [tree[0], { code: "A.2.04", name: "Room", level: 3, parentCode: "A" }] }), "BAD_PLACE_PARENT", "room under a building");
  refused(await call("supt", { action: "savePlaces", places: tree }), "NOT_ALLOWED", "supt");
});
await test("Places: saved, read back, and a code in use can be renamed but not removed", async () => {
  const r = await call("pm", { action: "savePlaces", places: tree.map((p) => ({ ...p, code: p.code.toLowerCase() })) });
  ok(r, "save");
  eq(r.places.map((p) => p.code), ["A", "A.2", "A.2.04"], "upper-cased");
  const s = await call("pm", { action: "settings" });
  eq(s.settings.places.length, 3, "read back");
  eq(s.settings.trades[0].code, "EL", "other settings kept");
  rows("PunchItem").push({ ItemId: "pi1", tenantRole: T, projectId: P, number: "PI-001", placeCode: "A.2.04" });
  refused(await call("pm", { action: "savePlaces", places: tree.slice(0, 2) }), "PLACE_IN_USE", "room in use");
  const renamed = await call("pm", { action: "savePlaces", places: [tree[0], tree[1], { ...tree[2], name: "Group room 4" }] });
  ok(renamed, "rename");
  eq(renamed.places[2].name, "Group room 4", "renamed");
  eq(audits("placesChanged").length, 2, "history twice");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
