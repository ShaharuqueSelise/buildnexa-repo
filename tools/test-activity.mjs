// Local test of the projects Function's `activity` action (the project home's Recent activity):
// runs functions/projects/index.js against the same in-memory fake of the Blocks token and Data
// Gateway as tools/test-company-people.mjs, so which history lines each project role may read
// (drafts, other companies' records, the owner's view of logs and change orders) is checked
// without touching any environment.
//   node tools/test-activity.mjs
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const store = {};
const rows = (schema) => (store[schema] ??= []);
const files = [];

globalThis.fetch = async (url, init) => {
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).includes("/oidc/token")) return json({ access_token: "test-token" });
  if (String(url).includes("/data/v4/files/get-pre-signed-url-for-upload")) {
    const b = JSON.parse(init.body);
    const fileId = `file-${randomUUID().slice(0, 8)}`;
    files.push({ fileId, name: b.Name, props: b.AdditionalProperties, access: b.AccessModifier });
    return json({ isSuccess: true, data: { fileId, uploadUrl: `https://blob.test/${b.AccessModifier}/${fileId}?sig=x` } });
  }
  if (String(url).includes("/data/v4/files/get-files")) {
    const b = JSON.parse(init.body);
    return json({
      isSuccess: true,
      data: b.FileIds.filter((id) => files.some((f) => f.fileId === id)).map((id) => ({ fileId: id, url: `https://blob.test/${files.find((f) => f.fileId === id).access}/${id}/${files.find((f) => f.fileId === id).name}?read=1` }))
    });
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

const { default: handler } = await import(pathToFileURL(join(here, "..", "functions", "projects", "index.js")).href);

// ---------- seed: one project, a GC team and partners, and a history across every record type ----------
const T = "company-west";
const P = "prj";
rows("Project").push({ ItemId: P, tenantRole: T, number: "PRJ-001", name: "Test", status: "active" });
const member = (userId, role, companyId, companyRelation) =>
  rows("ProjectMember").push({ ItemId: `pm-${userId}`, tenantRole: T, projectId: P, userId, orgMemberId: `om-${userId}`, email: `${userId}@t`, displayName: userId, companyId, companyName: companyId, companyRelation, role, status: "active" });
member("pm", "project-manager", "gc", "self");
member("supt", "superintendent", "gc", "self");
member("sub", "field-user", "elektro", "subcontractor");
member("sub2", "field-user", "sanitaer", "subcontractor");
member("owner", "owner-viewer", "stadt", "owner");
member("designer", "design-reviewer", "archi", "designer");
rows("ProjectMember").push({ ItemId: "pm-gone", tenantRole: T, projectId: P, userId: "gone", role: "field-user", companyId: "elektro", status: "removed" });

rows("Rfi").push({ ItemId: "rfi-open", tenantRole: T, projectId: P, status: "open", createdByUserId: "supt", createdByCompanyId: "gc", ballInCourtUserId: "designer", assigneeUserIds: [], distributionUserIds: ["sub"] });
rows("Rfi").push({ ItemId: "rfi-sub", tenantRole: T, projectId: P, status: "answered", createdByUserId: "sub2", createdByCompanyId: "sanitaer", ballInCourtUserId: "pm", assigneeUserIds: [], distributionUserIds: [] });
rows("Rfi").push({ ItemId: "rfi-draft", tenantRole: T, projectId: P, status: "draft", createdByUserId: "supt", createdByCompanyId: "gc", ballInCourtUserId: "", assigneeUserIds: [], distributionUserIds: [] });
rows("Submittal").push({ ItemId: "sub-el", tenantRole: T, projectId: P, status: "inGcReview", responsibleCompanyId: "elektro" });
rows("Submittal").push({ ItemId: "sub-draft", tenantRole: T, projectId: P, status: "draft", responsibleCompanyId: "sanitaer" });
rows("PunchItem").push({ ItemId: "punch-el", tenantRole: T, projectId: P, assigneeCompanyId: "elektro", createdByUserId: "supt" });
rows("PunchItem").push({ ItemId: "punch-sa", tenantRole: T, projectId: P, assigneeCompanyId: "sanitaer", createdByUserId: "supt" });
rows("ChangeOrder").push({ ItemId: "co-owner", tenantRole: T, projectId: P, type: "owner", ownerVisible: true, status: "sent" });
rows("ChangeOrder").push({ ItemId: "co-hidden", tenantRole: T, projectId: P, type: "owner", ownerVisible: false, status: "draft" });

let clock = Date.parse("2026-12-06T08:00:00Z");
const event = (recordType, recordId, action, actorUserId, extra = {}) => {
  clock += 60_000;
  rows("ActivityEvent").push({ ItemId: randomUUID(), tenantRole: T, projectId: P, recordType, recordId, recordNumber: extra.recordNumber ?? recordId.toUpperCase(), action, actorUserId, actorName: actorUserId, at: new Date(clock).toISOString(), summary: `${actorUserId} ${action} ${recordId}`, reason: extra.reason, fromStatus: extra.fromStatus, toStatus: extra.toStatus });
};
event("projectMember", "pm-sub", "memberAdded", "pm");
event("rfi", "rfi-draft", "draftCreated", "supt", { toStatus: "draft" });
event("rfi", "rfi-open", "submitted", "supt");
event("rfi", "rfi-sub", "answeredOfficially", "pm");
event("submittal", "sub-el", "sent", "sub");
event("submittal", "sub-draft", "draftCreated", "pm");
event("punchItem", "punch-el", "created", "supt");
event("punchItem", "punch-sa", "created", "supt");
event("dailyLog", "log-1", "crewUpdated", "sub", { recordNumber: "2026-12-05" });
event("dailyLog", "log-1", "submitted", "supt", { recordNumber: "2026-12-05" });
event("photo", "ph-1", "created", "sub");
event("photo", "ph-2", "created", "sub2");
event("sheet", "sheet-1", "built", "pm");
event("document", "doc-1", "uploaded", "pm");
event("changeOrder", "co-owner", "sent", "pm");
event("changeOrder", "co-hidden", "created", "pm");
event("budget", P, "locked", "pm");
event("report", "rep-1", "sent", "pm");
event("company", "gc", "brandingChanged", "pm"); // no project line; never in a feed
// Another company's project history must never leak.
rows("ActivityEvent").push({ ItemId: randomUUID(), tenantRole: "company-other", projectId: P, recordType: "rfi", recordId: "x", action: "created", actorUserId: "z", actorName: "z", at: new Date().toISOString(), summary: "other company" });

const accounts = { pm: [T, "staff"], supt: [T, "staff"], sub: [T, "partner"], sub2: [T, "partner"], owner: [T, "partner"], designer: [T, "partner"], stranger: [T, "staff"] };
const call = (user, body) =>
  handler({ method: "POST", body }, {
    context: { tenantId: "TEN", userId: user, organizationId: "ORG", roles: accounts[user] },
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
const keys = (r) => r.events.map((e) => `${e.recordType}:${e.recordId}:${e.action}`);
const same = (got, want, what) => expect(JSON.stringify(got) === JSON.stringify(want), `${what}:\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`);

console.log("projects Function: activity (the project home's Recent activity)");

await test("someone off the team, or an unknown project, gets nothing", async () => {
  refused(await call("stranger", { action: "activity", projectId: P }), "NOT_ALLOWED", "stranger");
  refused(await call("pm", { action: "activity", projectId: "nope" }), "NOT_FOUND", "unknown project");
});

await test("the project manager sees every project line, newest first, and no company-level or foreign lines", async () => {
  const r = await call("pm", { action: "activity", projectId: P });
  ok(r, "pm");
  expect(r.role === "project-manager", "role");
  same(keys(r), [
    "report:rep-1:sent", "budget:prj:locked", "changeOrder:co-hidden:created", "changeOrder:co-owner:sent", "document:doc-1:uploaded", "sheet:sheet-1:built",
    "photo:ph-2:created", "photo:ph-1:created", "dailyLog:log-1:submitted", "dailyLog:log-1:crewUpdated", "punchItem:punch-sa:created", "punchItem:punch-el:created",
    "submittal:sub-draft:draftCreated", "submittal:sub-el:sent", "rfi:rfi-sub:answeredOfficially", "rfi:rfi-open:submitted", "rfi:rfi-draft:draftCreated", "projectMember:pm-sub:memberAdded"
  ], "pm feed");
  const e = r.events[0];
  expect(e.summary === "pm sent rep-1" && e.actorName === "pm" && typeof e.at === "string" && !("tenantRole" in e), "line shape");
});

await test("the superintendent sees the drafts too (rfi.edit for RFIs is the PM only, so not that draft; submittal drafts need submittal.manage)", async () => {
  const r = await call("supt", { action: "activity", projectId: P });
  ok(r, "supt");
  const k = keys(r);
  expect(k.includes("rfi:rfi-draft:draftCreated"), "the superintendent created that draft RFI");
  expect(!k.includes("submittal:sub-draft:draftCreated"), "submittal drafts are the PM's and the DC's");
  expect(!k.includes("budget:prj:locked") && !k.includes("report:rep-1:sent"), "no budget, no report lines without those views");
  expect(k.includes("dailyLog:log-1:crewUpdated"), "every log line");
});

await test("a subcontractor sees only what involves their company", async () => {
  const r = await call("sub", { action: "activity", projectId: P });
  ok(r, "sub");
  same(keys(r), [
    "photo:ph-1:created", "dailyLog:log-1:submitted", "punchItem:punch-el:created", "submittal:sub-el:sent", "rfi:rfi-open:submitted", "projectMember:pm-sub:memberAdded"
  ], "sub feed");
});

await test("the other subcontractor sees their own company's lines, including the RFI their colleague raised", async () => {
  const r = await call("sub2", { action: "activity", projectId: P });
  ok(r, "sub2");
  same(keys(r), ["photo:ph-2:created", "dailyLog:log-1:submitted", "punchItem:punch-sa:created", "rfi:rfi-sub:answeredOfficially", "projectMember:pm-sub:memberAdded"], "sub2 feed");
});

await test("the owner sees the submitted log, visible change orders, the budget, no drafts and no crew work", async () => {
  const r = await call("owner", { action: "activity", projectId: P });
  ok(r, "owner");
  same(keys(r), [
    "report:rep-1:sent", "budget:prj:locked", "changeOrder:co-owner:sent", "document:doc-1:uploaded", "sheet:sheet-1:built", "photo:ph-2:created", "photo:ph-1:created",
    "dailyLog:log-1:submitted", "punchItem:punch-sa:created", "punchItem:punch-el:created", "submittal:sub-el:sent", "rfi:rfi-sub:answeredOfficially", "rfi:rfi-open:submitted", "projectMember:pm-sub:memberAdded"
  ], "owner feed");
});

await test("the design reviewer gets no daily-log, document, budget or report lines", async () => {
  const r = await call("designer", { action: "activity", projectId: P });
  ok(r, "designer");
  const k = keys(r);
  expect(!k.some((x) => /^(dailyLog|document|budget|report):/.test(x)), `no log/document/budget/report lines: ${k.join(" ")}`);
  expect(k.includes("rfi:rfi-open:submitted") && k.includes("sheet:sheet-1:built") && k.includes("changeOrder:co-hidden:created"), "RFIs, sheets and change orders");
});

await test("limit caps the feed after the filtering, and is clamped", async () => {
  const r = await call("sub", { action: "activity", projectId: P, limit: 2 });
  ok(r, "limit 2");
  same(keys(r), ["photo:ph-1:created", "dailyLog:log-1:submitted"], "two newest readable lines");
  const big = await call("pm", { action: "activity", projectId: P, limit: 999 });
  expect(big.events.length === 18, `clamped limit still returns every line here: ${big.events.length}`);
});

// Not the feed, but the same Function and fake (Inspections, Part 2): inspection templates in
// Project settings, and every other settings save keeps them.
await test("inspection templates: headings, 80 lines, kept by other saves", async () => {
  const save = (settings) => call("pm", { action: "updateSettings", projectId: P, settings });
  const r = await save({ inspectionTemplates: [{ name: "Pre-drywall", items: ["#Electrical", "Boxes fixed", "# Plumbing", "Boxes fixed", " "] }] });
  expect(r.ok, `save: ${r.code} ${r.error}`);
  const tp = r.settings.inspectionTemplates[0];
  expect(tp.id && tp.items.join("|") === "# Electrical|Boxes fixed|# Plumbing|Boxes fixed", tp.items.join("|"));
  const bad = async (items, what) => { const x = await save({ inspectionTemplates: [{ name: "X walk", items }] }); expect(!x.ok && x.code === "BAD_TEMPLATE", `${what}: ${x.code}`); };
  await bad(["# Only a heading"], "headings only");
  await bad(["#", "Line"], "empty heading");
  await bad(Array.from({ length: 81 }, (_, i) => `Line ${i}`), "81 lines");
  const many = await save({ inspectionTemplates: [tp, { name: "Big walk", items: Array.from({ length: 80 }, (_, i) => `Line ${i}`) }] });
  expect(many.ok && many.settings.inspectionTemplates[0].id === tp.id, "80 lines ok, id kept");
  const other = await save({ punchDefaultDueDays: 9 });
  expect(other.ok && other.settings.inspectionTemplates.length === 2, "another save keeps them");
  const read = await call("pm", { action: "settings", projectId: P });
  expect(read.settings.inspectionTemplates.length === 2, "read back");
  const sub = await call("sub", { action: "updateSettings", projectId: P, settings: { inspectionTemplates: [] } });
  expect(!sub.ok, "only the PM");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
