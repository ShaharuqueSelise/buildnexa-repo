// Local test of the inspections Function (Inspections, Part 1): runs functions/inspections/index.js
// against the same in-memory fake of the Blocks token and Data Gateway as tools/test-daily-logs.mjs,
// so who runs, answers, signs off, re-inspects and voids an inspection, and what each role sees, is
// checked without touching any environment.
//   node tools/test-inspections.mjs
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const store = {};
const rows = (schema) => (store[schema] ??= []);
// The gateway stamps CreatedDate on every insert; each one a little later than the last.
let clock = Date.parse("2026-11-01T08:00:00Z");

// Open-Meteo behind the two proxies: two towns called Hamburg (the German one is not the first
// answer, so the country has to pick it), then the day's figures. `wx.down` makes both fail.
const wx = { down: false, calls: [] };
function fakeProxy(url) {
  const u = new URL(url);
  wx.calls.push(u.pathname.replace("/logic/v4/proxy/gateway/", "") + u.search);
  if (wx.down) return { ok: false, status: 503, json: async () => ({ code: "PROXY_GATEWAY_UNAVAILABLE" }) };
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  if (u.pathname.endsWith("/gateway/geocoding")) {
    return json({ results: [
      { name: "Hamburg", latitude: 42.71, longitude: -78.83, country: "United States", country_code: "US", timezone: "America/New_York" },
      { name: "Hamburg", latitude: 53.55, longitude: 9.99, country: "Germany", country_code: "DE", timezone: "Europe/Berlin" }
    ] });
  }
  if (u.pathname.endsWith("/gateway/weather")) {
    const date = u.searchParams.get("start_date");
    return json({ daily: { time: [date], weather_code: [63], temperature_2m_max: [7.24], temperature_2m_min: [2.06], precipitation_sum: [4.5], wind_speed_10m_max: [55.38] } });
  }
  return { ok: false, status: 403, json: async () => ({}) };
}

// The bell (Notifier) and email (Mail): recorded in `sent` instead of going anywhere. `bellDown`
// makes both fail.
const sent = [];
let bellDown = false;
globalThis.fetch = async (url, init) => {
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).includes("/oidc/token")) return json({ access_token: "test-token" });
  if (String(url).includes("/proxy/gateway/")) return fakeProxy(String(url));
  if (String(url).includes("/logic/v4/")) {
    if (bellDown) return { ok: false, status: 503, json: async () => ({ isSuccess: false }) };
    const b = JSON.parse(init.body);
    if (String(url).includes("Notifier")) sent.push({ type: "bell", userIds: b.userIds, payload: JSON.parse(b.denormalizedPayload) });
    else if (String(url).includes("Mail")) sent.push({ type: "mail", to: b.to, subject: b.subjectDataContext.Subject, data: b.bodyDataContext });
    return json({ isSuccess: true });
  }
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
    const wanted = query.slice(at + 1, end).replace(/\{[^{}]*\}/g, " ").trim().split(/\s+/);
    const items = rows(m[1])
      .filter((r) => Object.entries(filter).every(([k, v]) => r[k] === v))
      .map((r) => Object.fromEntries(wanted.filter((f) => f in r).map((f) => [f, structuredClone(r[f])])));
    return json({ data: { [`get${m[1]}s`]: { items } } });
  }
  if ((m = /insert(\w+)\(/.exec(query))) {
    const itemId = randomUUID();
    clock += 1000;
    rows(m[1]).push({ ...structuredClone(variables.input), ItemId: itemId, CreatedDate: new Date(clock).toISOString() });
    return json({ data: { [`insert${m[1]}`]: { acknowledged: true, itemId } } });
  }
  if ((m = /update(\w+)\(/.exec(query))) {
    const hit = rows(m[1]).filter((r) => Object.entries(variables.where).every(([k, cond]) => r[k] === cond.eq));
    for (const r of hit) Object.assign(r, structuredClone(variables.input));
    return json({ data: { [`update${m[1]}`]: { acknowledged: hit.length > 0, totalImpactedData: hit.length } } });
  }
  throw new Error(`fake gateway: unknown query ${query.slice(0, 60)}`);
};

// ---- tests ----
const { default: handler } = await import(pathToFileURL(join(here, "..", "functions", "inspections", "index.js")).href);

// ---------- seed: the GC with one person per role, two subcontractors, design and owner ----------
const T = "company-west";
const P = "p1";
const settings = {
  places: [
    { code: "A", name: "Building A", level: 1, parentCode: "", sortOrder: 1 },
    { code: "A.L2", name: "Level 2", level: 2, parentCode: "A", sortOrder: 2 }
  ],
  inspectionTemplates: [
    { id: "tpl-dry", name: "Pre-drywall", items: ["# Electrical", "Boxes fixed", "Cables labelled", "# Plumbing", "Pipes pressure tested"] },
    { id: "tpl-empty", name: "Only headings", items: ["# Nothing"] }
  ]
};
rows("Project").push({ ItemId: P, tenantRole: T, number: "PRJ-001", name: "Tank Farm", status: "active", timezone: "Europe/Berlin", settings });
rows("Project").push({ ItemId: "p2", tenantRole: T, number: "PRJ-002", name: "Old", status: "archived", timezone: "Europe/Berlin", settings });
const people = {
  pm: { role: "project-manager", account: "staff", company: "gc", companyName: "West Build" },
  supt: { role: "superintendent", account: "staff", company: "gc", companyName: "West Build" },
  dc: { role: "document-controller", account: "staff", company: "gc", companyName: "West Build" },
  sub: { role: "field-user", account: "external", company: "sub-co", companyName: "Dry Walls Ltd", trade: "Drywall" },
  other: { role: "field-user", account: "external", company: "paint-co", companyName: "Paint & Co", trade: "Painting" },
  design: { role: "design-reviewer", account: "external", company: "design-co", companyName: "Arch Studio" },
  owner: { role: "owner-viewer", account: "external", company: "owner-co", companyName: "Owner AG" },
  stranger: { role: null, account: "staff", company: "gc" }
};
for (const [userId, p] of Object.entries(people)) {
  if (!p.role) continue;
  for (const projectId of [P, "p2"]) {
    rows("ProjectMember").push({
      ItemId: `${projectId}-${userId}`, tenantRole: T, projectId, userId, displayName: userId.toUpperCase(), email: `${userId}@test.example`,
      companyId: p.company, companyName: p.companyName, companyRelation: p.company === "gc" ? "self" : "sub",
      trade: p.trade ?? "", role: p.role, status: "active", joinedAt: "2026-01-01"
    });
  }
}
// Another company's inspection on the same project id: never seen.
rows("Inspection").push({ ItemId: "foreign", tenantRole: "company-other", projectId: P, number: "INS-900", title: "Not yours", status: "open", lines: [] });

const call = (user, body, projectId = P) =>
  handler({ method: "POST", body: { projectId, ...body } }, {
    context: { tenantId: "TEN", userId: user, organizationId: "ORG", roles: [T, people[user].account] },
    env: { CLIENT_ID: "id", CLIENT_SECRET: "secret" },
    log: { error: (...a) => console.error("  [function error]", ...a), warn() {}, info() {} }
  });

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
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}
const ok = (r, what) => expect(r.ok === true, `${what}: expected ok, got ${r.code} ${r.error}`);
const refused = (r, code, what) => expect(r.ok === false && r.code === code, `${what}: expected ${code}, got ${r.ok ? "ok" : `${r.code} ${r.error}`}`);
const mine = (schema) => rows(schema).filter((x) => x.tenantRole === T);
const events = (id) => mine("ActivityEvent").filter((e) => e.recordId === id).map((e) => e.action);
const lineOf = (r, t) => r.inspection.lines.find((l) => l.text === t);

console.log("inspections Function");
let first;

await test("designers and people off the team get no inspections", async () => {
  refused(await call("design", { action: "list" }), "NOT_ALLOWED", "designer");
  refused(await call("stranger", { action: "list" }), "NOT_ON_PROJECT", "not on the team");
});

await test("only the PM and the superintendent start one", async () => {
  for (const u of ["dc", "sub", "owner"]) refused(await call(u, { action: "create", clientRequestId: `c-${u}`, templateId: "tpl-dry" }), "NOT_ALLOWED", u);
  expect(mine("Inspection").length === 0, "nothing written");
});

await test("the superintendent starts one from a template: INS-001, sections, company trade, history", async () => {
  const r = await call("supt", { action: "create", clientRequestId: "c1", templateId: "tpl-dry", placeCode: "a.l2", companyId: "sub-co" });
  ok(r, "create");
  first = r.inspection;
  expect(r.created === true && first.number === "INS-001" && first.status === "open", JSON.stringify(first).slice(0, 200));
  expect(first.title === "Pre-drywall" && first.templateName === "Pre-drywall", "title from the template");
  expect(first.lines.length === 3 && first.lines[0].section === "Electrical" && first.lines[2].section === "Plumbing", "sections");
  expect(first.lines.every((l) => l.result === "open" && l.id), "open lines with ids");
  expect(first.counts.open === 3 && first.placePath === "Building A › Level 2", JSON.stringify(first.counts) + first.placePath);
  expect(first.companyName === "Dry Walls Ltd" && first.trade === "DR", `company ${first.companyName} trade ${first.trade}`);
  expect(r.can.answer && r.can.editLines && !r.can.signOff && r.can.openLines === 3 && !r.can.void, JSON.stringify(r.can));
  expect(events(first.id).includes("created"), "history");
  const again = await call("supt", { action: "create", clientRequestId: "c1", templateId: "tpl-dry" });
  ok(again, "retry");
  expect(again.created === false && again.inspection.id === first.id && mine("Inspection").length === 1, "one inspection");
});

await test("create checks its input", async () => {
  refused(await call("pm", { action: "create", clientRequestId: "x1", templateId: "nope" }), "TEMPLATE_GONE", "unknown template");
  refused(await call("pm", { action: "create", clientRequestId: "x2", templateId: "tpl-empty" }), "TEMPLATE_GONE", "a template with headings only is not offered");
  refused(await call("pm", { action: "create", clientRequestId: "x3", title: "Walk", lines: [] }), "BAD_LINES", "no lines");
  refused(await call("pm", { action: "create", clientRequestId: "x4", title: "Walk", lines: [{ text: " " }] }), "BAD_LINES", "empty line");
  refused(await call("pm", { action: "create", clientRequestId: "x5", title: "Wa", lines: [{ text: "Gate" }] }), "BAD_TITLE", "short title");
  refused(await call("pm", { action: "create", clientRequestId: "x6", title: "Walk", lines: [{ text: "Gate" }], companyId: "design-co" }), "COMPANY_NOT_ON_PROJECT", "not a sub");
  refused(await call("pm", { action: "create", clientRequestId: "x7", title: "Walk", lines: [{ text: "Gate" }], placeCode: "ZZ" }), "BAD_PLACE", "unknown place");
  refused(await call("pm", { action: "create", clientRequestId: "x8", title: "Walk", lines: [{ text: "Gate" }] }, "p2"), "ARCHIVED", "archived project");
  expect(mine("Inspection").length === 1, "nothing else written");
});

await test("answers: several in one call, one history line; a fail needs a note and nothing is half saved", async () => {
  const [a, b, c] = first.lines;
  const bad = await call("supt", { action: "answer", inspectionId: first.id, answers: [{ lineId: a.id, result: "pass" }, { lineId: b.id, result: "fail" }] });
  refused(bad, "NOTE_REQUIRED", "fail without note");
  expect(mine("Inspection")[0].passCount === 0, "the pass was not saved either");
  const r = await call("supt", { action: "answer", inspectionId: first.id, answers: [{ lineId: a.id, result: "pass" }, { lineId: b.id, result: "fail", note: "Two cables without labels in 2.04" }] });
  ok(r, "answer");
  expect(lineOf(r, "Boxes fixed").result === "pass" && lineOf(r, "Boxes fixed").answeredByName === "SUPT", "pass + who");
  expect(lineOf(r, "Cables labelled").note.startsWith("Two cables"), "note");
  expect(r.inspection.counts.pass === 1 && r.inspection.counts.fail === 1 && r.inspection.counts.open === 1, JSON.stringify(r.inspection.counts));
  const answered = mine("ActivityEvent").filter((e) => e.recordId === first.id && e.action === "answered");
  expect(answered.length === 1 && answered[0].summary.includes("passed 1 line, failed 1 line"), answered.map((e) => e.summary).join(" | "));
  refused(await call("supt", { action: "answer", inspectionId: first.id, answers: [{ lineId: "gone", result: "pass" }] }), "NOT_FOUND", "unknown line");
  refused(await call("supt", { action: "answer", inspectionId: first.id, answers: [{ lineId: c.id, result: "maybe" }] }), "BAD_ANSWER", "bad result");
  refused(await call("dc", { action: "answer", inspectionId: first.id, answers: [{ lineId: c.id, result: "pass" }] }), "NOT_ALLOWED", "the DC reads only");
  refused(await call("sub", { action: "answer", inspectionId: first.id, answers: [{ lineId: c.id, result: "pass" }] }), "NOT_ALLOWED", "the sub reads only");
});

await test("a fail's note can't be emptied; the same answer again changes nothing", async () => {
  const b = first.lines[1];
  refused(await call("pm", { action: "answer", inspectionId: first.id, answers: [{ lineId: b.id, note: "" }] }), "NOTE_REQUIRED", "empty note on a fail");
  const before = mine("Inspection")[0].version;
  ok(await call("pm", { action: "answer", inspectionId: first.id, answers: [{ lineId: b.id, result: "fail" }] }), "same answer");
  expect(mine("Inspection")[0].version === before, "no write");
});

await test("the lines can change while open: answers stay on kept lines", async () => {
  const cur = (await call("pm", { action: "get", inspectionId: first.id })).inspection;
  const lines = [...cur.lines.map((l) => ({ id: l.id, text: l.text, section: l.section })), { text: "Insulation complete", section: "Plumbing" }];
  const r = await call("pm", { action: "setLines", inspectionId: first.id, lines });
  ok(r, "setLines");
  expect(r.inspection.lines.length === 4 && lineOf(r, "Boxes fixed").result === "pass" && lineOf(r, "Insulation complete").result === "open", "kept answers");
  expect(r.inspection.counts.open === 2, "counts follow");
  refused(await call("pm", { action: "setLines", inspectionId: first.id, lines: [] }), "BAD_LINES", "no lines left");
  const e = await call("pm", { action: "edit", inspectionId: first.id, changes: { title: "Pre-drywall Level 2" } });
  ok(e, "edit");
  expect(e.inspection.title === "Pre-drywall Level 2" && events(first.id).includes("edited") && events(first.id).includes("linesChanged"), "edited");
});

await test("sign off is refused while lines are open, then locks the inspection", async () => {
  const r0 = await call("supt", { action: "signOff", inspectionId: first.id });
  refused(r0, "LINES_OPEN", "open lines");
  expect(r0.error.includes("2 lines"), r0.error);
  const cur = (await call("supt", { action: "get", inspectionId: first.id })).inspection;
  const open = cur.lines.filter((l) => l.result === "open");
  ok(await call("supt", { action: "answer", inspectionId: first.id, answers: [{ lineId: open[0].id, result: "na" }, { lineId: open[1].id, result: "fail", note: "Gap at the stair" }] }), "answer the rest");
  const r = await call("supt", { action: "signOff", inspectionId: first.id, note: "Fix and re-inspect" });
  ok(r, "sign off");
  expect(r.inspection.status === "signedOff" && r.inspection.signedOffByName === "SUPT" && r.inspection.signOffNote === "Fix and re-inspect", "signed");
  expect(!r.can.answer && !r.can.editLines && r.can.reInspect, JSON.stringify(r.can));
  refused(await call("supt", { action: "answer", inspectionId: first.id, answers: [{ lineId: open[0].id, result: "pass" }] }), "SIGNED_OFF", "locked");
  refused(await call("supt", { action: "signOff", inspectionId: first.id }), "SIGNED_OFF", "twice");
  expect(mine("ActivityEvent").some((e) => e.recordId === first.id && e.action === "signedOff" && e.summary.includes("2 lines failed")), "history");
});

await test("who sees what: own company, signed-off for the owner, no history for partners", async () => {
  const draft = await call("pm", { action: "create", clientRequestId: "c2", title: "Paint walk", lines: [{ text: "Primer applied" }], companyId: "paint-co" });
  ok(draft, "second");
  const ids = (r) => r.inspections.map((i) => i.number).sort().join(",");
  const dc = await call("dc", { action: "list" });
  ok(dc, "dc list");
  expect(ids(dc) === "INS-001,INS-002" && !dc.can.create && dc.templates.length === 0, `dc ${ids(dc)}`);
  const sub = await call("sub", { action: "list" });
  expect(ids(sub) === "INS-001", `sub ${ids(sub)}`);
  const other = await call("other", { action: "list" });
  expect(ids(other) === "INS-002", `other ${ids(other)}`);
  refused(await call("other", { action: "get", inspectionId: first.id }), "NOT_FOUND", "other company's inspection");
  const owner = await call("owner", { action: "list" });
  expect(ids(owner) === "INS-001", `owner sees signed off only: ${ids(owner)}`);
  refused(await call("owner", { action: "get", inspectionId: draft.inspection.id }), "NOT_FOUND", "owner, open one");
  const og = await call("owner", { action: "get", inspectionId: first.id });
  ok(og, "owner get");
  expect(og.history.length === 0 && !og.can.answer && !og.can.reInspect && og.inspection.lines.length === 4, "owner read-only");
  const sg = await call("sub", { action: "get", inspectionId: first.id });
  expect(sg.history.length === 0 && sg.inspection.lines.some((l) => l.note === "Gap at the stair"), "sub sees the failed lines' notes");
  expect(!JSON.stringify(dc).includes("Not yours"), "another company's inspection never shows");
  const pmList = await call("pm", { action: "list" });
  expect(pmList.can.create && pmList.templates.length === 1 && pmList.templates[0].lines === 3 && pmList.companies.length === 2 && pmList.places.length === 2, "PM gets what the new dialog needs");
  expect(ids(await call("pm", { action: "list", status: "open" })) === "INS-002", "status filter");
});

let re;
await test("re-inspection: the failed lines in a new one, linked both ways, only once", async () => {
  const r = await call("supt", { action: "reInspect", inspectionId: first.id, clientRequestId: "r1" });
  ok(r, "reInspect");
  re = r.inspection;
  expect(r.created && re.number === "INS-003" && re.title === "Re-inspection: Pre-drywall Level 2", re.number + re.title);
  expect(re.lines.length === 2 && re.lines.every((l) => l.result === "open" && !l.note), "failed lines, open, notes cleared");
  expect(re.reInspectionOfNumber === "INS-001" && re.companyId === "sub-co" && re.placeCode === "A.L2", "copied header");
  const parent = await call("pm", { action: "get", inspectionId: first.id });
  expect(parent.inspection.reInspectedByNumber === "INS-003" && !parent.can.reInspect, "link back");
  const again = await call("supt", { action: "reInspect", inspectionId: first.id, clientRequestId: "r1" });
  expect(again.ok && again.created === false && again.inspection.id === re.id, "retry returns it");
  refused(await call("supt", { action: "reInspect", inspectionId: first.id, clientRequestId: "r2" }), "ALREADY_REINSPECTED", "second time");
  refused(await call("supt", { action: "reInspect", inspectionId: re.id, clientRequestId: "r3" }), "NOT_SIGNED_OFF", "still open");
  const ok2 = await call("supt", { action: "answer", inspectionId: re.id, answers: re.lines.map((l) => ({ lineId: l.id, result: "pass" })) });
  ok(ok2, "all pass");
  ok(await call("supt", { action: "signOff", inspectionId: re.id }), "sign off");
  refused(await call("supt", { action: "reInspect", inspectionId: re.id, clientRequestId: "r4" }), "NOTHING_FAILED", "nothing failed");
});

await test("void: the PM only, with a reason; partners stop seeing it", async () => {
  refused(await call("supt", { action: "void", inspectionId: first.id, reason: "Wrong floor" }), "NOT_ALLOWED", "supt");
  refused(await call("pm", { action: "void", inspectionId: first.id, reason: "" }), "REASON_REQUIRED", "no reason");
  const r = await call("pm", { action: "void", inspectionId: first.id, reason: "Wrong floor" });
  ok(r, "void");
  expect(r.inspection.status === "void" && r.inspection.voidReason === "Wrong floor" && !r.can.void, "void");
  refused(await call("pm", { action: "void", inspectionId: first.id, reason: "Again" }), "VOIDED", "twice");
  refused(await call("sub", { action: "get", inspectionId: first.id }), "NOT_FOUND", "sub");
  refused(await call("owner", { action: "get", inspectionId: first.id }), "NOT_FOUND", "owner");
  ok(await call("dc", { action: "get", inspectionId: first.id }), "the DC still reads it");
});

await test("numbers have no gaps and stay per project", async () => {
  const nums = mine("Inspection").map((i) => i.number).sort();
  expect(nums.join(",") === "INS-001,INS-002,INS-003", nums.join(","));
});

// ---------- Part 6: telling people, and "last time" on a re-inspection ----------
const bells = (kind) => sent.filter((x) => x.type === "bell" && x.payload.kind === kind);
const mails = () => sent.filter((x) => x.type === "mail");
let six;
await test("signed off with a fail: the company and the owner get bell + email, the office a bell, nobody else", async () => {
  const c = await call("supt", { action: "create", clientRequestId: "n1", templateId: "tpl-dry", placeCode: "A.L2", companyId: "sub-co" });
  ok(c, "create");
  six = c.inspection;
  const answers = six.lines.map((l, i) => (i === 0 ? { lineId: l.id, result: "fail", note: "Box loose at C3" } : { lineId: l.id, result: "pass" }));
  ok(await call("supt", { action: "answer", inspectionId: six.id, answers }), "answer");
  sent.length = 0;
  const r = await call("supt", { action: "signOff", inspectionId: six.id });
  ok(r, "sign off");
  const failedBell = bells("inspection.failed");
  expect(failedBell.length === 1 && failedBell[0].userIds.join() === "sub", `failed bell to ${failedBell.map((b) => b.userIds)}`);
  expect(/INS-00\d signed off: 1 check failed/.test(failedBell[0].payload.title), failedBell[0].payload.title);
  expect(failedBell[0].payload.body.includes("“Boxes fixed”") && failedBell[0].payload.body.includes("Level 2"), failedBell[0].payload.body);
  expect(failedBell[0].payload.link === `/inspections/${six.id}`, "link");
  const office = bells("inspection.signedOff");
  expect(office.length === 1 && office[0].userIds.join() === "pm", `office bell to ${office.map((b) => b.userIds)} (not the supt who signed)`);
  const ownerBell = bells("inspection.ownerSignedOff");
  expect(ownerBell.length === 1 && ownerBell[0].userIds.join() === "owner" && /INS-00\d signed off: 1 check failed/.test(ownerBell[0].payload.title), JSON.stringify(ownerBell.map((b) => [b.userIds, b.payload.title])));
  expect(ownerBell[0].payload.body.includes("signed off by") && ownerBell[0].payload.link === `/inspections/${six.id}`, ownerBell[0].payload.body);
  const subMail = mails().find((m) => m.to.join() === "sub@test.example");
  const ownerMail = mails().find((m) => m.to.join() === "owner@test.example");
  expect(mails().length === 2 && subMail && ownerMail, `mail to ${mails().map((m) => m.to)}`);
  expect(subMail.data.Text.includes("“Boxes fixed”") && !subMail.data.Text.includes("&"), "plain text in the email");
  expect(ownerMail.data.Heading.includes("signed off: 1 check failed") && ownerMail.data.ButtonLabel === "Open the inspection", JSON.stringify(ownerMail.data));
  expect(r.told.bell === 3 && r.told.email === 2 && !r.told.failed.length, JSON.stringify(r.told));
});

await test("email off in the settings: bell only; the supt hears when the PM signs", async () => {
  rows("NotificationPreference").push({ ItemId: "pref-sub", tenantRole: T, userId: "sub", emailEnabled: false });
  const c = await call("pm", { action: "create", clientRequestId: "n2", title: "Stair rails", lines: [{ text: "Rails fixed" }], companyId: "sub-co" });
  ok(await call("pm", { action: "answer", inspectionId: c.inspection.id, answers: [{ lineId: c.inspection.lines[0].id, result: "fail", note: "Loose" }] }), "answer");
  sent.length = 0;
  ok(await call("pm", { action: "signOff", inspectionId: c.inspection.id }), "sign off");
  expect(bells("inspection.failed").length === 1 && mails().every((m) => m.to.join() !== "sub@test.example"), `bells ${bells("inspection.failed").length} mails ${mails().map((m) => m.to)}`);
  expect(bells("inspection.signedOff")[0]?.userIds.join() === "supt", "the supt hears when the PM signs");
  rows("NotificationPreference").length = 0;
});

await test("a re-inspection: the company hears it's coming; each line shows what failed last time", async () => {
  const boxes = lineOf(await call("supt", { action: "get", inspectionId: six.id }), "Boxes fixed");
  // a punch item made from the failed line, as the punch Function writes it
  const parentRow = rows("Inspection").find((x) => x.ItemId === six.id);
  rows("PunchItem").push({ ItemId: "pi-1", tenantRole: T, projectId: P, number: "PI-001", status: "readyForReview", isVoided: false });
  parentRow.lines = parentRow.lines.map((l) => ((l.id ?? l.lineId) === boxes.id ? { ...l, punchItemId: "pi-1" } : l));
  sent.length = 0;
  const r = await call("supt", { action: "reInspect", inspectionId: six.id, clientRequestId: "n3" });
  ok(r, "re-inspect");
  const b = bells("inspection.reInspect");
  expect(b.length === 1 && b[0].userIds.join() === "sub" && /will check 1 failed check of INS-00\d again/.test(b[0].payload.title), JSON.stringify(b.map((x) => x.payload.title)));
  expect(mails().length === 0, "no email");
  const line = r.inspection.lines[0];
  const prev = r.previous[line.id];
  expect(prev && prev.note === "Box loose at C3" && prev.punchItemId === "pi-1", JSON.stringify(r.previous));
  expect(r.punch["pi-1"]?.number === "PI-001" && r.punch["pi-1"].status === "readyForReview", "last time's punch item");
  const sub = await call("sub", { action: "get", inspectionId: r.inspection.id });
  ok(sub, "sub reads it");
  expect(sub.previous[line.id]?.note === "Box loose at C3", "the sub sees last time too");
  ok(await call("supt", { action: "answer", inspectionId: r.inspection.id, answers: [{ lineId: line.id, result: "pass" }] }), "pass");
  sent.length = 0;
  ok(await call("supt", { action: "signOff", inspectionId: r.inspection.id }), "sign off");
  const passed = bells("inspection.passed");
  expect(passed.length === 1 && /passed: every check is OK/.test(passed[0].payload.title) && /re-inspection of INS-00\d/.test(passed[0].payload.body), JSON.stringify(passed.map((x) => x.payload)));
  const ownerPassed = bells("inspection.ownerSignedOff");
  expect(ownerPassed.length === 1 && ownerPassed[0].userIds.join() === "owner" && /signed off: everything passed/.test(ownerPassed[0].payload.title), JSON.stringify(ownerPassed.map((x) => x.payload.title)));
  expect(mails().length === 1 && mails()[0].to.join() === "owner@test.example", `passed: only the owner gets an email, got ${mails().map((m) => m.to)}`);
  const owner = await call("owner", { action: "get", inspectionId: r.inspection.id });
  ok(owner, "owner reads the signed-off re-inspection");
  expect(owner.previous[line.id]?.note === "Box loose at C3", "owner sees last time (the first one is signed off too)");
});

await test("a broken bell never fails the sign-off", async () => {
  const c = await call("supt", { action: "create", clientRequestId: "n4", title: "Roof edge", lines: [{ text: "Guard rail" }], companyId: "sub-co" });
  ok(await call("supt", { action: "answer", inspectionId: c.inspection.id, answers: [{ lineId: c.inspection.lines[0].id, result: "pass" }] }), "answer");
  bellDown = true;
  const r = await call("supt", { action: "signOff", inspectionId: c.inspection.id });
  bellDown = false;
  ok(r, "sign off");
  expect(r.inspection.status === "signedOff" && r.told.failed.length > 0, JSON.stringify(r.told));
});

// ---------- Part 7: the letterhead for the PDF ----------
await test("letterhead: the company's and the project's, for anyone who may open the inspection", async () => {
  rows("Company").push({ ItemId: "co-1", tenantRole: T, relation: "self", name: "West Build", legalName: "West Build GmbH", vatId: "DE123", address: { street: "Hafenstr. 1", postalCode: "20457", city: "Hamburg" }, brandColor: "#7c3aed", logoUrl: "", letterheadFooter: "", isVoided: false });
  rows("Project").find((p) => p.ItemId === P).address = { street: "Lindenweg 4", postalCode: "22111", city: "Hamburg" };
  const r = await call("supt", { action: "letterhead", inspectionId: six.id });
  ok(r, "supt");
  const l = r.letterhead;
  expect(l.companyName === "West Build" && l.companyAddress === "Hafenstr. 1 · 20457 Hamburg" && l.brandColor === "#7c3aed", JSON.stringify(l));
  expect(r.builtBy === "SUPT", `built by ${r.builtBy}`);
  expect(l.projectNumber === "PRJ-001" && l.projectAddress === "Lindenweg 4 · 22111 Hamburg" && l.footer.includes("VAT DE123"), JSON.stringify(l));
  ok(await call("sub", { action: "letterhead", inspectionId: six.id }), "the inspected company");
  refused(await call("other", { action: "letterhead", inspectionId: six.id }), "NOT_FOUND", "another company");
  refused(await call("design", { action: "letterhead", inspectionId: six.id }), "NOT_ALLOWED", "designer");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
