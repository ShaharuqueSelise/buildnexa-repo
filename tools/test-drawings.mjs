// Local test of the drawings Function: runs functions/drawings/index.js against the same in-memory
// fake of the Blocks token, Data Gateway and Storage endpoints as tools/test-photos.mjs, so who
// publishes, revises, voids and pins drawings is checked without touching any environment.
//   node tools/test-drawings.mjs
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const store = {};
const rows = (schema) => (store[schema] ??= []);
const sent = [];
const files = [];
let failSends = 0;

globalThis.fetch = async (url, init) => {
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).includes("/oidc/token")) return json({ access_token: "test-token" });
  if (String(url).includes("/logic/v4/Notifier/Notify") || String(url).includes("/logic/v4/Mail/Send")) {
    if (failSends > 0) {
      failSends -= 1;
      return { ok: false, status: 500, json: async () => ({ isSuccess: false, errors: { server: "down" } }) };
    }
    const b = JSON.parse(init.body);
    if (String(url).includes("Notifier")) sent.push({ type: "bell", userIds: b.userIds, config: b.configurationName, payload: JSON.parse(b.denormalizedPayload) });
    else sent.push({ type: "mail", to: b.to, template: b.purpose, language: b.language, subject: b.subjectDataContext.Subject, data: b.bodyDataContext });
    return json({ isSuccess: true });
  }
  // Storage: every file the service asks for gets an id and a fake upload link.
  if (String(url).includes("/data/v4/files/get-pre-signed-url-for-upload")) {
    const b = JSON.parse(init.body);
    const fileId = `file-${randomUUID().slice(0, 8)}`;
    files.push({ fileId, name: b.Name, props: b.AdditionalProperties, access: b.AccessModifier });
    return json({ isSuccess: true, data: { fileId, uploadUrl: `https://blob.test/${fileId}?sig=x` } });
  }
  if (String(url).includes("/data/v4/files/get-files")) {
    const b = JSON.parse(init.body);
    return json({ isSuccess: true, data: b.FileIds.filter((id) => files.some((f) => f.fileId === id)).map((id) => ({ fileId: id, url: `https://blob.test/${id}?read=1` })) });
  }
  const { query, variables } = JSON.parse(init.body);
  let m;
  if ((m = /\{\s*get(\w+)s\(/.exec(query))) {
    const filter = JSON.parse(variables.input.filter ?? "{}");
    // Like the real gateway, answer only the fields the query asks for (top level; a nested
    // selection such as attachments { … } returns the whole value).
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


const { default: handler } = await import(pathToFileURL(join(here, "..", "functions", "drawings", "index.js")).href);

// ---------- seed: the GC company with one person per role; the subcontractor works for "sub-co" ----------
const T = "company-west";
const P = "p1";
rows("Project").push({ ItemId: P, tenantRole: T, number: "PRJ-001", name: "Tank Farm", status: "active", timezone: "Europe/Berlin" });
rows("Project").push({ ItemId: "p2", tenantRole: T, number: "PRJ-002", name: "Old", status: "archived" });
const people = {
  pm: { role: "project-manager", account: "staff", company: "gc" },
  supt: { role: "superintendent", account: "staff", company: "gc" },
  dc: { role: "document-controller", account: "staff", company: "gc" },
  sub: { role: "field-user", account: "external", company: "sub-co" },
  design: { role: "design-reviewer", account: "external", company: "design-co" },
  owner: { role: "owner-viewer", account: "external", company: "owner-co" },
  admin: { role: null, account: "company-admin", company: "gc" }
};
for (const [userId, p] of Object.entries(people)) {
  if (!p.role) continue;
  for (const projectId of [P, "p2"]) {
    rows("ProjectMember").push({ ItemId: `${projectId}-${userId}`, tenantRole: T, projectId, userId, displayName: userId.toUpperCase(), email: `${userId}@test.example`, companyId: p.company, role: p.role, status: "active" });
  }
}
// Email turned off for the owner.
rows("NotificationPreference").push({ ItemId: "pref-owner", tenantRole: T, userId: "owner", emailEnabled: false });
// RFIs: one the subcontractor is involved in, one they are not, a draft, and a voided one.
rows("Rfi").push(
  { ItemId: "rfi-sub", tenantRole: T, projectId: P, number: "RFI-001", subject: "Anchor bolts", status: "open", createdByUserId: "supt", createdByCompanyId: "gc", ballInCourtUserId: "sub", ballInCourtName: "SUB", assigneeUserIds: ["sub"], distributionUserIds: [] },
  { ItemId: "rfi-gc", tenantRole: T, projectId: P, number: "RFI-002", subject: "Pump spec", status: "answered", createdByUserId: "pm", createdByCompanyId: "gc", ballInCourtUserId: "design", ballInCourtName: "DESIGN", assigneeUserIds: ["design"], distributionUserIds: [] },
  { ItemId: "rfi-draft", tenantRole: T, projectId: P, number: "", subject: "Draft", status: "draft", createdByUserId: "supt", createdByCompanyId: "gc", assigneeUserIds: [], distributionUserIds: [] },
  { ItemId: "rfi-void", tenantRole: T, projectId: P, number: "RFI-003", subject: "Voided", status: "open", isVoided: true, createdByUserId: "pm", createdByCompanyId: "gc", assigneeUserIds: [], distributionUserIds: [] }
);
// Punch items: one for the subcontractor's company, one for another company, a closed and a voided one.
rows("PunchItem").push(
  { ItemId: "pi-sub", tenantRole: T, projectId: P, number: "PI-001", title: "Paint run", status: "open", assigneeCompanyId: "sub-co", assigneeCompanyName: "Sub Co", ballInCourtName: "SUB", createdByUserId: "supt", dueDate: "2026-12-04" },
  { ItemId: "pi-other", tenantRole: T, projectId: P, number: "PI-002", title: "Loose tile", status: "inProgress", assigneeCompanyId: "other-co", assigneeCompanyName: "Other Co", createdByUserId: "pm" },
  { ItemId: "pi-closed", tenantRole: T, projectId: P, number: "PI-003", title: "Done", status: "closed", assigneeCompanyId: "sub-co", createdByUserId: "pm" },
  { ItemId: "pi-void", tenantRole: T, projectId: P, number: "PI-004", title: "Wrong", status: "void", isVoided: true, assigneeCompanyId: "sub-co", createdByUserId: "pm" }
);
// Another company's sheet with the same project id must never show.
rows("Sheet").push({ ItemId: "foreign", tenantRole: "company-other", projectId: P, sheetNumber: "X-999", sheetNumberKey: "X-999", sortKey: "X-000999", title: "Not yours", isVoided: false, currentRevisionIndex: 1 });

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
const sheetBy = (n) => mine("Sheet").find((s) => s.sheetNumber === n && !s.isVoided);
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

// Publishes sheets the way the browser does: upload links (PDF + thumbnail), the PUTs are skipped, then publish.
async function publish(user, list, { sizeBytes = 8_000_000, thumb = true, tamper, projectId = P, name, withDetail, quiet } = {}) {
  const files = list.map((x) => ({ name: name ?? x.fileName ?? `${x.sheetNumber}.pdf`, sizeBytes, ...(thumb ? { thumb: { contentType: "image/png", sizeBytes: 60_000 } } : {}) }));
  const links = await call(user, { action: "uploadLinks", files }, projectId);
  if (!links.ok) return links;
  const sheets = links.uploads.map(({ uploadUrl: _u, thumbUploadUrl: _t, ...a }, i) => ({
    ...a,
    title: "Ground floor plan",
    discipline: "Architectural",
    setName: "Issued for Construction",
    revisionLabel: "0",
    issuedDate: today,
    pageWidthPt: 3370,
    pageHeightPt: 2384,
    ...list[i],
    ...(tamper ?? {})
  }));
  return call(user, { action: "publish", sheets, ...(withDetail ? { withDetail: true } : {}), ...(quiet ? { quiet: true } : {}) }, projectId);
}
const bells = (kind) => sent.filter((s) => s.type === "bell" && s.payload.kind === kind);

console.log("drawings Function, local test");

await test("company admin not on the team gets nothing; what each role may do", async () => {
  refused(await call("admin", { action: "list" }), "NOT_ON_PROJECT", "admin");
  const r = await call("pm", { action: "list" });
  ok(r, "pm list");
  expect(r.sheets.length === 0, "foreign sheet hidden");
  expect(r.disciplines.some((d) => d.name === "Architectural"), "default disciplines");
  const want = {
    pm: "upload manage pin createRfi createPunch followUp approve markup shareMarkup setScale editLinks",
    dc: "upload manage pin createRfi followUp approve markup shareMarkup setScale editLinks", // P8
    design: "upload markup shareMarkup setScale editLinks",
    supt: "pin createRfi createPunch followUp approve markup shareMarkup setScale",
    sub: "pin createRfi confirm markup", // F2: private markups only
    owner: "markup"
  };
  for (const [u, w] of Object.entries(want)) {
    const x = await call(u, { action: "list" });
    ok(x, `${u} list`);
    const got = Object.entries(x.can).filter(([, v]) => v).map(([k]) => k).join(" ");
    expect(got === w, `${u} can: ${got} (want ${w})`);
  }
});

await test("publish: new sheets with thumbnails; the team gets a bell, no email for new sheets", async () => {
  sent.length = 0;
  const r = await publish("pm", [{ sheetNumber: "A-101" }, { sheetNumber: "s-201", title: "Foundation plan", discipline: "structural", revisionLabel: "a" }]);
  ok(r, "pm publishes two");
  expect(r.results.every((x) => x.ok), JSON.stringify(r.results));
  const a = sheetBy("A-101");
  const s = sheetBy("s-201");
  expect(a && a.currentRevisionIndex === 1 && a.currentRevisionLabel === "0" && a.currentFileId && a.currentThumbFileId, JSON.stringify(a));
  expect(s.sheetNumberKey === "S-201" && s.sortKey === "S-000201" && s.discipline === "Structural" && s.currentRevisionLabel === "A", JSON.stringify(s));
  const list = await call("owner", { action: "list" });
  expect(list.sheets.map((x) => x.sheetNumber).join(",") === "A-101,s-201", "sorted register");
  expect(list.sheets.every((x) => x.current?.thumbUrl && x.current.status === "current"), "thumbnails with the register");
  const b = bells("drawing.revision_published");
  expect(b.length === 1 && b[0].userIds.length === 5 && !b[0].userIds.includes("pm"), `bell ${JSON.stringify(b)}`);
  expect(b[0].payload.title === "2 drawing revisions issued", b[0].payload.title);
  expect(!sent.some((x) => x.type === "mail"), "no email for new sheets");
});

await test("publish refusals: roles, files, tickets, fields", async () => {
  refused(await publish("owner", [{ sheetNumber: "A-102" }]), "NOT_ALLOWED", "owner");
  refused(await publish("supt", [{ sheetNumber: "A-102" }]), "NOT_ALLOWED", "supt");
  refused(await publish("sub", [{ sheetNumber: "A-102" }]), "NOT_ALLOWED", "sub");
  refused(await publish("pm", [{ sheetNumber: "A-102" }], { name: "plan.dwg" }), "FILE_TYPE_NOT_ALLOWED", "dwg");
  refused(await publish("pm", [{ sheetNumber: "A-102" }], { sizeBytes: 51 * 1024 * 1024 }), "FILE_TOO_LARGE", "51 MB");
  refused(await publish("pm", "abcdefghijk".split("").map((x) => ({ sheetNumber: `A-1${x}` }))), "TOO_MANY_FILES", "11 at once");
  refused(await publish("pm", [{ sheetNumber: "A-102" }], { projectId: "p2" }), "ARCHIVED", "archived");
  refused(await publish("pm", [{ sheetNumber: "A-102" }], { tamper: { sizeBytes: 1 } }), "BAD_FILE_TICKET", "tampered ticket");
  refused(await publish("pm", [{ sheetNumber: "A-102" }, { sheetNumber: "a-102 " }]), "SAME_SHEET_TWICE", "same sheet twice");
  refused(await publish("pm", [{ sheetNumber: "A-102", discipline: "Plumbing art" }]), "BAD_DISCIPLINE", "discipline");
  refused(await publish("pm", [{ sheetNumber: "A-102", issuedDate: "2999-01-01" }]), "BAD_DATE", "future date");
  refused(await publish("pm", [{ sheetNumber: "A-102", pageWidthPt: 0 }]), "BAD_PAGE", "no page size");
  refused(await publish("pm", [{ sheetNumber: "<b>" }]), "BAD_SHEET_NUMBER", "sheet number");
  refused(await publish("pm", [{ sheetNumber: "A-102", revisionLabel: "" }]), "BAD_REVISION", "label");
  expect(!sheetBy("A-102"), "nothing written");
});

await test("revision: a designer's waits for approval, then supersedes the old one, emails the team, designer can't rename, labels unique, retry safe", async () => {
  sent.length = 0;
  const r = await publish("design", [{ sheetNumber: "A-101", title: "Renamed by designer", revisionLabel: "A", note: "Pump room moved" }]);
  ok(r, "designer publishes rev A");
  expect(r.results[0].ok && r.results[0].proposed === true, JSON.stringify(r.results));
  let a = sheetBy("A-101");
  expect(a.currentRevisionIndex === 1 && a.currentRevisionLabel === "0", `still rev 0 until approved: ${JSON.stringify(a)}`);
  const asked = bells("drawing.revision_proposed");
  expect(asked.length === 1 && asked[0].userIds.sort().join(",") === "dc,pm,supt", `approvers told: ${JSON.stringify(asked.map((b) => b.userIds))}`);
  expect(!bells("drawing.revision_published").length, "nobody else hears yet");
  expect(sent.filter((x) => x.type === "mail").map((m) => m.to[0].split("@")[0]).sort().join(",") === "dc,pm,supt", "approvers emailed");
  sent.length = 0;
  ok(await call("pm", { action: "reviewRevision", revisionId: r.results[0].revisionId, decision: "approve" }), "pm approves rev A");
  a = sheetBy("A-101");
  expect(a.currentRevisionIndex === 2 && a.currentRevisionLabel === "A" && a.title === "Ground floor plan", JSON.stringify(a));
  const revs = mine("SheetRevision").filter((x) => x.sheetId === a.ItemId).sort((x, y) => x.revisionIndex - y.revisionIndex);
  expect(revs.map((x) => `${x.revisionLabel}:${x.status}`).join(",") === "0:superseded,A:current", revs.map((x) => `${x.revisionLabel}:${x.status}`).join(","));
  expect(revs[1].reviewedByUserId === "pm" && revs[1].reviewedAt, "approval recorded");
  const told = bells("drawing.revision_published");
  expect(told.length === 1 && told[0].payload.body.includes("approved by PM") && told[0].userIds.includes("design") && !told[0].userIds.includes("pm"), JSON.stringify(told));
  const mails = sent.filter((x) => x.type === "mail");
  expect(mails.length === 4 && !mails.some((m) => m.to[0].startsWith("owner") || m.to[0].startsWith("pm")), `mails ${mails.map((m) => m.to[0])}`);
  expect(mails[0].subject === "[PRJ-001] A-101 revised to rev A", mails[0].subject);
  const dup = await publish("pm", [{ sheetNumber: "a-101", revisionLabel: "a" }]);
  ok(dup, "call itself is ok");
  expect(dup.results[0].ok === false && dup.results[0].code === "DUPLICATE_LABEL", JSON.stringify(dup.results));
  // A retry of the same upload (lost answer) is not a second revision.
  const links = await call("pm", { action: "uploadLinks", files: [{ name: "A-101.pdf", sizeBytes: 1000 }] });
  const once = { ...links.uploads[0], sheetNumber: "A-101", title: "Ground floor plan", discipline: "Architectural", revisionLabel: "B", pageWidthPt: 3370, pageHeightPt: 2384 };
  delete once.uploadUrl;
  ok(await call("pm", { action: "publish", sheets: [once] }), "rev B");
  const again = await call("pm", { action: "publish", sheets: [once] });
  expect(again.results[0].ok && again.results[0].repeated, "repeated");
  expect(sheetBy("A-101").currentRevisionIndex === 3, "still rev 3");
  // void rev B again so the pin tests start from rev A
  ok(await call("pm", { action: "voidRevision", revisionId: again.results[0].revisionId, reason: "test" }), "void B");
  expect(sheetBy("A-101").currentRevisionLabel === "A" && sheetBy("A-101").currentRevisionIndex === 2, "A current again");
});

let a101;
let supPin;
let subPin;
await test("pins: on the current revision only, for records the person can open; subs see only theirs", async () => {
  a101 = sheetBy("A-101");
  const at = { sheetId: a101.ItemId, revisionIndex: 2, recordType: "rfi" };
  const r = await call("supt", { action: "pin", ...at, x: 0.4, y: 0.5, recordId: "rfi-gc" });
  ok(r, "supt pins RFI-002");
  supPin = r.pin;
  expect(supPin.number === "RFI-002" && supPin.fromRevisionIndex === 2 && supPin.canMove, JSON.stringify(supPin));
  refused(await call("supt", { action: "pin", ...at, revisionIndex: 1, x: 0.1, y: 0.1, recordId: "rfi-sub" }), "NOT_CURRENT", "old revision");
  refused(await call("supt", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "rfi-gc" }), "ALREADY_PINNED", "twice");
  refused(await call("supt", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "rfi-draft" }), "NOT_FOUND", "draft");
  refused(await call("supt", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "rfi-void" }), "NOT_FOUND", "voided");
  refused(await call("supt", { action: "pin", ...at, x: 1.5, y: 0.1, recordId: "rfi-sub" }), "BAD_POINT", "off the sheet");
  refused(await call("owner", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "rfi-sub" }), "NOT_ALLOWED", "owner");
  refused(await call("design", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "rfi-sub" }), "NOT_ALLOWED", "designer");
  // P8 (2026-11-25): the document controller pins too. Removed again so the sub can pin RFI-001 below.
  const d = await call("dc", { action: "pin", ...at, x: 0.2, y: 0.2, recordId: "rfi-sub" });
  ok(d, "dc pins RFI-001");
  ok(await call("dc", { action: "removePin", pinId: d.pin.ItemId }), "dc removes its own pin");
  refused(await call("sub", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "rfi-gc" }), "NOT_FOUND", "sub on an RFI they can't open");
  const s = await call("sub", { action: "pin", ...at, x: 0.7, y: 0.3, recordId: "rfi-sub" });
  ok(s, "sub pins RFI-001");
  subPin = s.pin;
  const forSub = await call("sub", { action: "sheet", sheetId: a101.ItemId });
  ok(forSub, "sub opens the sheet");
  expect(forSub.pins.map((p) => p.number).join(",") === "RFI-001" && forSub.hiddenPins === 1, `sub pins ${forSub.pins.map((p) => p.number)} hidden ${forSub.hiddenPins}`);
  expect(forSub.revisions.every((x) => x.pdfUrl) && forSub.revisions.length === 2, "pdf links, void revision hidden from the sub");
  expect(forSub.rfis.map((x) => x.number).join(",") === "RFI-001", `sub pinnable ${forSub.rfis.map((x) => x.number)}`);
  const forPm = await call("pm", { action: "sheet", sheetId: a101.ItemId });
  expect(forPm.pins.length === 2 && forPm.hiddenPins === 0 && forPm.revisions.length === 3, `pm ${forPm.pins.length} pins, ${forPm.revisions.length} revisions`);
  expect(forPm.sheet.pins === 2, `open pins ${forPm.sheet.pins}`);
  const reg = await call("sub", { action: "list" });
  const row = reg.sheets.find((x) => x.sheetNumber === "A-101");
  expect(row.pins === 1 && row.hiddenPins === 1, `register for sub ${row.pins}/${row.hiddenPins}`);
});

await test("a new revision carries the pins; ball holders hear once the browser has compared it", async () => {
  sent.length = 0;
  ok(await publish("dc", [{ sheetNumber: "A-101", revisionLabel: "C", pageWidthPt: 2384, pageHeightPt: 3370 }]), "dc publishes rev C");
  const forPm = await call("pm", { action: "sheet", sheetId: a101.ItemId });
  const cur = forPm.sheet.current.revisionIndex;
  expect(cur === 4, `current index ${cur}`);
  expect(forPm.pins.every((p) => p.fromRevisionIndex <= cur && !p.toRevisionIndex), "both pins still on the current revision");
  expect(forPm.impact.state === "pending" && forPm.impact.previousLabel === "A", `impact ${JSON.stringify(forPm.impact)}`);
  expect(bells("drawing.pinned_sheet_revised").length === 0 && bells("drawing.revision_impact").length === 0, "nobody hears about pins before the comparison");
  // The page turned from landscape to portrait: the browser can't compare, so every pin is to check.
  const saved = await call("dc", { action: "saveChanges", revisionId: forPm.impact.revisionId, status: "notComparable" });
  ok(saved, "dc saves the result");
  const told = bells("drawing.revision_impact");
  expect(told.map((b) => b.userIds[0]).sort().join(",") === "design,sub", `told ${told.map((b) => b.userIds)}`);
  expect(told.every((b) => b.payload.link.endsWith("&tab=changes")), "links to the Changes tab");
});

await test("moving a pin keeps it on the older revisions; only the placer or a manager moves or removes it", async () => {
  refused(await call("sub", { action: "movePin", pinId: supPin.ItemId, revisionIndex: 4, x: 0.2, y: 0.2 }), "NOT_FOUND", "sub can't see supt's pin");
  refused(await call("supt", { action: "movePin", pinId: supPin.ItemId, revisionIndex: 2, x: 0.2, y: 0.2 }), "NOT_CURRENT", "old revision");
  const m = await call("supt", { action: "movePin", pinId: supPin.ItemId, revisionIndex: 4, x: 0.25, y: 0.35 });
  ok(m, "supt moves");
  expect(m.replacedPinId === supPin.ItemId && m.pin.fromRevisionIndex === 4 && m.pin.x === 0.25, JSON.stringify(m));
  const old = mine("Pin").find((p) => p.ItemId === supPin.ItemId);
  expect(old.toRevisionIndex === 3 && old.x === 0.4, `old row ${old.toRevisionIndex} ${old.x}`);
  const again = await call("supt", { action: "movePin", pinId: m.pin.ItemId, revisionIndex: 4, x: 0.3, y: 0.35 });
  expect(again.ok && !again.replacedPinId && again.pin.x === 0.3, "moved in place on the same revision");
  ok(await call("sub", { action: "removePin", pinId: subPin.ItemId }), "sub removes own");
  refused(await call("design", { action: "removePin", pinId: m.pin.ItemId }), "NOT_ALLOWED", "designer");
  ok(await call("dc", { action: "removePin", pinId: m.pin.ItemId }), "dc removes any");
  const forPm = await call("pm", { action: "sheet", sheetId: a101.ItemId });
  expect(forPm.pins.length === 1 && forPm.pins[0].toRevisionIndex === 3, `left: the old placement only (${forPm.pins.length})`);
});

await test("punch pins: existing active items, one live pin each; subs see their company's; history on the item", async () => {
  const at = { sheetId: a101.ItemId, revisionIndex: 4, recordType: "punchItem" };
  const forPm = await call("pm", { action: "sheet", sheetId: a101.ItemId });
  expect(forPm.punchItems.map((i) => i.number).join(",") === "PI-002,PI-001", `pinnable ${forPm.punchItems.map((i) => i.number)}`);
  const r = await call("supt", { action: "pin", ...at, x: 0.6, y: 0.6, recordId: "pi-sub" });
  ok(r, "supt pins PI-001");
  expect(r.pin.type === "punchItem" && r.pin.number === "PI-001" && r.pin.companyName === "Sub Co" && r.pin.canMove, JSON.stringify(r.pin));
  refused(await call("supt", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "pi-sub" }), "ALREADY_PINNED", "one live pin per item");
  refused(await call("supt", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "pi-closed" }), "NOT_ACTIVE", "closed item");
  refused(await call("supt", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "pi-void" }), "NOT_FOUND", "voided item");
  refused(await call("sub", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "pi-other" }), "NOT_FOUND", "sub on another company's item");
  refused(await call("owner", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "pi-other" }), "NOT_ALLOWED", "owner");
  const o = await call("pm", { action: "pin", ...at, x: 0.2, y: 0.8, recordId: "pi-other" });
  ok(o, "pm pins PI-002");
  const forSub = await call("sub", { action: "sheet", sheetId: a101.ItemId });
  const subPunch = forSub.pins.filter((p) => p.type === "punchItem").map((p) => p.number).join(",");
  expect(subPunch === "PI-001" && forSub.hiddenPins >= 1, `sub sees ${subPunch}, hidden ${forSub.hiddenPins}`);
  expect(forSub.punchItems.length === 0, "nothing left for the sub to pin");
  expect(!forSub.can.createPunch, "subs don't create punch items");
  expect(mine("ActivityEvent").some((e) => e.recordType === "punchItem" && e.recordId === "pi-sub" && e.action === "pinned"), "item history: pinned");
  refused(await call("supt", { action: "removePin", pinId: o.pin.ItemId }), "NOT_ALLOWED", "supt removes the PM's pin");
  ok(await call("pm", { action: "removePin", pinId: o.pin.ItemId }), "pm removes own");
  expect(mine("ActivityEvent").some((e) => e.recordType === "punchItem" && e.recordId === "pi-other" && e.action === "unpinned"), "item history: unpinned");
  const after = await call("pm", { action: "sheet", sheetId: a101.ItemId });
  expect(after.punchItems.map((i) => i.number).join(",") === "PI-002", `pinnable again ${after.punchItems.map((i) => i.number)}`);
  expect(after.pins.some((p) => p.number === "PI-001") && !after.pins.some((p) => p.number === "PI-002"), "PI-001 stays, PI-002 gone");
  const m = await call("supt", { action: "movePin", pinId: r.pin.ItemId, revisionIndex: 4, x: 0.65, y: 0.6 });
  ok(m, "supt moves own punch pin");
  expect(mine("ActivityEvent").some((e) => e.recordType === "punchItem" && e.recordId === "pi-sub" && e.action === "pinMoved"), "item history: moved");
  const reg = await call("pm", { action: "list" });
  expect(reg.sheets.find((x) => x.sheetNumber === "A-101").pins === 1, "register counts the punch pin (the RFI pins were removed)");
});

await test("void: managers only, with a reason; the previous revision is current again; last one removes the sheet", async () => {
  const forPm = await call("pm", { action: "sheet", sheetId: a101.ItemId });
  const c = forPm.revisions.find((x) => x.revisionLabel === "C");
  refused(await call("design", { action: "voidRevision", revisionId: c.ItemId, reason: "x" }), "NOT_ALLOWED", "designer");
  refused(await call("pm", { action: "voidRevision", revisionId: c.ItemId, reason: " " }), "NO_REASON", "no reason");
  const v = await call("dc", { action: "voidRevision", revisionId: c.ItemId, reason: "Uploaded to the wrong sheet" });
  ok(v, "dc voids C");
  expect(v.sheet.current.revisionLabel === "A" && v.revisions.find((x) => x.revisionLabel === "C").status === "void", "A current again");
  expect(v.revisions.find((x) => x.revisionLabel === "C").voidReason === "Uploaded to the wrong sheet", "reason kept");
  const s = sheetBy("s-201");
  const [only] = mine("SheetRevision").filter((x) => x.sheetId === s.ItemId);
  const gone = await call("pm", { action: "voidRevision", revisionId: only.ItemId, reason: "Wrong project" });
  expect(gone.ok && gone.sheetRemoved, JSON.stringify(gone));
  const list = await call("pm", { action: "list" });
  expect(list.sheets.map((x) => x.sheetNumber).join(",") === "A-101", "removed sheet left the register");
  refused(await call("sub", { action: "sheet", sheetId: s.ItemId }), "NOT_FOUND", "sub can't open the removed sheet");
});

await test("sheet details: managers only, version checked, numbers unique", async () => {
  const a = sheetBy("A-101");
  refused(await call("design", { action: "updateSheet", sheetId: a.ItemId, version: a.version, title: "x" }), "NOT_ALLOWED", "designer");
  refused(await call("pm", { action: "updateSheet", sheetId: a.ItemId, version: a.version - 1, title: "x" }), "STATE_CHANGED", "stale version");
  ok(await publish("pm", [{ sheetNumber: "A-102", title: "First floor plan" }]), "A-102");
  refused(await call("pm", { action: "updateSheet", sheetId: a.ItemId, version: sheetBy("A-101").version, sheetNumber: "a-102" }), "SHEET_NUMBER_TAKEN", "taken");
  const r = await call("pm", { action: "updateSheet", sheetId: a.ItemId, version: sheetBy("A-101").version, title: "Ground floor plan, tank area", setName: "Bulletin 03" });
  ok(r, "pm edits");
  expect(r.sheet.title === "Ground floor plan, tank area" && r.sheet.setName === "Bulletin 03", JSON.stringify(r.sheet));
  expect(mine("ActivityEvent").some((e) => e.recordType === "sheet" && e.action === "edited"), "history");
});

await test("a new revision also tells who holds the ball on a pinned punch item; closed items stay quiet", async () => {
  const pi = mine("PunchItem").find((i) => i.ItemId === "pi-other");
  Object.assign(pi, { status: "readyForReview", ballInCourtUserId: "supt", ballInCourtName: "SUPT" });
  const s = sheetBy("A-102");
  const at = { sheetId: s.ItemId, revisionIndex: s.currentRevisionIndex, recordType: "punchItem" };
  ok(await call("pm", { action: "pin", ...at, x: 0.3, y: 0.3, recordId: "pi-other" }), "pm pins PI-002 on A-102");
  sent.length = 0;
  ok(await publish("dc", [{ sheetNumber: "A-102", revisionLabel: "A" }]), "dc publishes A-102 rev A");
  const revA = mine("SheetRevision").find((r) => r.sheetId === s.ItemId && r.revisionLabel === "A");
  ok(await call("dc", { action: "saveChanges", revisionId: revA.ItemId, status: "compared", areas: [{ x: 0.25, y: 0.25, w: 0.1, h: 0.1 }] }), "a change where PI-002 is");
  const told = bells("drawing.revision_impact");
  expect(told.length === 1 && told[0].userIds.join(",") === "supt", `told ${JSON.stringify(told.map((b) => b.userIds))}`);
  expect(told[0].payload.title === "A-102 rev A: check PI-002", told[0].payload.title);
  expect(told[0].payload.body === "On A-102, rev A changed the drawing where PI-002 is pinned. Confirm it still fits or move the pin.", told[0].payload.body);
  Object.assign(pi, { status: "closed" });
  sent.length = 0;
  ok(await publish("dc", [{ sheetNumber: "A-102", revisionLabel: "B" }]), "rev B");
  const revB = mine("SheetRevision").find((r) => r.sheetId === s.ItemId && r.revisionLabel === "B");
  ok(await call("dc", { action: "saveChanges", revisionId: revB.ItemId, status: "compared", areas: [{ x: 0.25, y: 0.25, w: 0.1, h: 0.1 }] }), "same spot again");
  expect(bells("drawing.revision_impact").length === 0, "a closed item's pin tells nobody");
});

// ---------- daily log photos pinned on a sheet (Phase 3 small gap, 2026-11-26) ----------
rows("DailyLog").push(
  { ItemId: "log-draft", tenantRole: T, projectId: P, logDate: "2026-11-26", status: "draft" },
  { ItemId: "log-done", tenantRole: T, projectId: P, logDate: "2026-11-25", status: "submitted" },
  { ItemId: "log-dup", tenantRole: T, projectId: P, logDate: "2026-11-26", status: "draft", duplicateOf: "log-draft" }
);
const photo = (id, extra) => {
  files.push({ fileId: `th-${id}` }, { fileId: `pv-${id}` });
  rows("Photo").push({ ItemId: id, tenantRole: T, projectId: P, thumbFileId: `th-${id}`, previewFileId: `pv-${id}`, fileName: `${id}.jpg`, takenAt: "2026-11-26T09:00:00Z", uploadedByUserId: "supt", uploadedByName: "SUPT", uploaderCompanyId: "gc", linkedRecordType: "dailyLog", linkedRecordId: "log-draft", linkedRecordNumber: "2026-11-26", isVoided: false, ...extra });
};
photo("ph-gc", { caption: "Cracked slab" });
photo("ph-sub", { uploadedByUserId: "sub", uploadedByName: "SUB", uploaderCompanyId: "sub-co" });
photo("ph-done", { linkedRecordId: "log-done", linkedRecordNumber: "2026-11-25" });
photo("ph-void", { isVoided: true });
photo("ph-rfi", { linkedRecordType: "rfi", linkedRecordId: "rfi-gc" });
photo("ph-orphan", { linkedRecordId: "log-dup" });
photo("ph-punch", { linkedRecordType: "punchItem", linkedRecordId: "pi-sub", linkedRecordNumber: "PI-001" });
photo("ph-rfi-void", { linkedRecordType: "rfi", linkedRecordId: "rfi-void", linkedRecordNumber: "RFI-003" });
let photoPin;

await test("log photo pins: who may pin which photo; one live pin per photo; also on a submitted log", async () => {
  const a = sheetBy("A-101");
  const at = { sheetId: a.ItemId, revisionIndex: a.currentRevisionIndex, recordType: "photo" };
  const r = await call("supt", { action: "pin", ...at, x: 0.5, y: 0.5, recordId: "ph-gc" });
  ok(r, "supt pins a log photo");
  photoPin = r.pin;
  expect(r.pin.type === "photo" && r.pin.recordId === "ph-gc" && r.pin.title === "Cracked slab" && r.pin.logDate === "2026-11-26" && r.pin.logId === "log-draft", JSON.stringify(r.pin));
  expect(r.pin.thumbUrl && r.pin.previewUrl && r.pin.closed === false && r.pin.canMove, "thumbnail links and own pin");
  refused(await call("pm", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "ph-gc" }), "ALREADY_PINNED", "one live pin per photo");
  for (const [id, why] of [["ph-void", "removed photo"], ["ph-orphan", "duplicate log"], ["ph-rfi-void", "photo of a voided RFI"], ["nope", "unknown"]]) {
    refused(await call("supt", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: id }), "NOT_FOUND", why);
  }
  refused(await call("owner", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "ph-done" }), "NOT_ALLOWED", "owner");
  refused(await call("design", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "ph-gc" }), "NOT_ALLOWED", "designer");
  refused(await call("sub", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "ph-done" }), "NOT_FOUND", "sub on the GC's photo");
  ok(await call("sub", { action: "pin", ...at, x: 0.3, y: 0.7, recordId: "ph-sub" }), "sub pins their company's photo");
  ok(await call("pm", { action: "pin", ...at, x: 0.8, y: 0.2, recordId: "ph-done" }), "pm pins a photo of a submitted log");
  const logLines = mine("ActivityEvent").filter((e) => e.recordType === "dailyLog" && e.action === "photoPinned");
  expect(logLines.length === 3 && logLines.some((e) => e.recordId === "log-draft" && e.summary === `SUPT pinned a photo on A-101`) && logLines.some((e) => e.recordId === "log-done"), JSON.stringify(logLines.map((e) => e.summary)));
  expect(mine("ActivityEvent").some((e) => e.recordType === "sheet" && e.summary === `SUPT pinned a photo (log 26 Nov) on A-101 rev ${a.currentRevisionLabel}`), "sheet history");
});

await test("log photo pins follow the photo's visibility and aren't counted as open pins", async () => {
  const a = sheetBy("A-101");
  const photosOf = (r) => r.pins.filter((p) => p.type === "photo").map((p) => p.recordId).sort().join(",");
  const pm = await call("pm", { action: "sheet", sheetId: a.ItemId });
  expect(photosOf(pm) === "ph-done,ph-gc,ph-sub", `pm ${photosOf(pm)}`);
  const issues = pm.pins.filter((p) => p.type !== "photo" && !p.toRevisionIndex && !p.closed).length;
  expect(pm.sheet.pins === issues, `open pins ${pm.sheet.pins} = issues ${issues}`);
  const sub = await call("sub", { action: "sheet", sheetId: a.ItemId });
  expect(photosOf(sub) === "ph-sub", `sub ${photosOf(sub)}`);
  const owner = await call("owner", { action: "sheet", sheetId: a.ItemId });
  expect(photosOf(owner) === "ph-done", `owner ${photosOf(owner)}`);
  const design = await call("design", { action: "sheet", sheetId: a.ItemId });
  expect(photosOf(design) === "", `designer ${photosOf(design)}`);
  const subNoPhotos = await call("sub", { action: "list" });
  expect(subNoPhotos.sheets.find((x) => x.sheetNumber === "A-101").hiddenPins === sub.hiddenPins, "no hidden count for photos");
  // The chip: where each photo is pinned.
  const map = (u) => call(u, { action: "photoPins", photoIds: ["ph-gc", "ph-sub", "ph-done", "ph-void"] });
  const forPm = await map("pm");
  expect(Object.keys(forPm.pins).sort().join(",") === "ph-done,ph-gc,ph-sub" && forPm.pins["ph-gc"].sheetNumber === "A-101" && forPm.pins["ph-gc"].pinId === photoPin.ItemId, JSON.stringify(forPm));
  expect(Object.keys((await map("sub")).pins).join(",") === "ph-sub", "sub: own company's only");
  expect(Object.keys((await map("owner")).pins).join(",") === "ph-done", "owner: submitted logs only");
  expect(Object.keys((await map("design")).pins).length === 0, "designer: none");
  // Removing the photo hides its pin (restoring brings it back).
  const ph = mine("Photo").find((x) => x.ItemId === "ph-done");
  ph.isVoided = true;
  expect(photosOf(await call("pm", { action: "sheet", sheetId: a.ItemId })) === "ph-gc,ph-sub", "removed photo's pin is gone");
  ph.isVoided = false;
});

await test("RFI and punch item photos are pinned too, seen as the photo is, with history on the record", async () => {
  const b = sheetBy("A-102");
  const at = { sheetId: b.ItemId, revisionIndex: b.currentRevisionIndex, recordType: "photo" };
  const r = await call("supt", { action: "pin", ...at, x: 0.2, y: 0.3, recordId: "ph-rfi" });
  ok(r, "supt pins an RFI photo");
  expect(r.pin.type === "photo" && r.pin.linkType === "rfi" && r.pin.linkNumber === "RFI-002" && r.pin.linkTitle === "Pump spec" && r.pin.logDate === "" && r.pin.linkId === "rfi-gc", JSON.stringify(r.pin));
  ok(await call("supt", { action: "pin", ...at, x: 0.6, y: 0.6, recordId: "ph-punch" }), "supt pins a punch item photo");
  refused(await call("pm", { action: "pin", ...at, x: 0.1, y: 0.1, recordId: "ph-rfi" }), "ALREADY_PINNED", "one live pin per RFI photo");
  expect(mine("ActivityEvent").some((e) => e.recordType === "rfi" && e.recordId === "rfi-gc" && e.action === "photoPinned" && e.summary === "SUPT pinned a photo on A-102"), "history on the RFI");
  expect(mine("ActivityEvent").some((e) => e.recordType === "punchItem" && e.recordId === "pi-sub" && e.action === "photoPinned"), "history on the punch item");
  expect(mine("ActivityEvent").some((e) => e.recordType === "sheet" && e.summary === `SUPT pinned a photo (RFI-002) on A-102 rev ${b.currentRevisionLabel}`), "sheet history names the RFI");
  const photosOf = (x) => x.pins.filter((p) => p.type === "photo").map((p) => p.recordId).sort().join(",");
  const view = (u) => call(u, { action: "sheet", sheetId: b.ItemId });
  expect(photosOf(await view("pm")) === "ph-punch,ph-rfi", "pm sees both");
  expect(photosOf(await view("design")) === "ph-punch,ph-rfi", "designer sees RFI and punch photos (photo.view)");
  expect(photosOf(await view("sub")) === "ph-punch", "sub sees the photo of their punch item, not the RFI they can't open");
  const chips = await call("sub", { action: "photoPins", photoIds: ["ph-rfi", "ph-punch"] });
  expect(Object.keys(chips.pins).join(",") === "ph-punch", JSON.stringify(chips));
});

await test("log photo pins: move and remove with history on the log; a new revision tells nobody", async () => {
  refused(await call("sub", { action: "removePin", pinId: photoPin.ItemId }), "NOT_FOUND", "sub can't see the GC photo's pin");
  refused(await call("owner", { action: "movePin", pinId: photoPin.ItemId, revisionIndex: sheetBy("A-101").currentRevisionIndex, x: 0.1, y: 0.1 }), "NOT_FOUND", "owner can't see a draft log's photo pin");
  const m = await call("supt", { action: "movePin", pinId: photoPin.ItemId, revisionIndex: sheetBy("A-101").currentRevisionIndex, x: 0.55, y: 0.5 });
  ok(m, "supt moves own photo pin");
  expect(m.pin.type === "photo" && m.pin.x === 0.55 && m.pin.thumbUrl, JSON.stringify(m.pin));
  expect(mine("ActivityEvent").some((e) => e.recordType === "dailyLog" && e.recordId === "log-draft" && e.action === "photoPinMoved"), "log history: moved");
  sent.length = 0;
  ok(await publish("dc", [{ sheetNumber: "A-101", revisionLabel: "D" }]), "dc publishes rev D");
  expect(bells("drawing.pinned_sheet_revised").length === 0, "photo pins tell nobody about a new revision");
  const pm = await call("pm", { action: "sheet", sheetId: sheetBy("A-101").ItemId });
  expect(pm.pins.some((p) => p.type === "photo" && p.recordId === "ph-gc" && !p.toRevisionIndex), "carried to rev D");
  const live = pm.pins.find((p) => p.recordId === "ph-gc");
  ok(await call("dc", { action: "removePin", pinId: live.ItemId }), "dc removes any pin");
  expect(mine("ActivityEvent").some((e) => e.recordType === "dailyLog" && e.recordId === "log-draft" && e.action === "photoUnpinned" && e.summary === "DC removed a photo's pin from A-101"), "log history: removed");
  expect(!(await call("pm", { action: "photoPins", photoIds: ["ph-gc"] })).pins["ph-gc"], "no chip once removed");
  ok(await call("supt", { action: "pin", sheetId: sheetBy("A-101").ItemId, revisionIndex: sheetBy("A-101").currentRevisionIndex, recordType: "photo", x: 0.5, y: 0.5, recordId: "ph-gc" }), "can be pinned again");
});

// ---------- revision impact (2026-11-27, docs/architecture/02-drawings.md §4.7) ----------
// A second subcontractor company on the team.
people.sub2 = { role: "field-user", account: "external", company: "sub2-co" };
rows("ProjectMember").push({ ItemId: "p1-sub2", tenantRole: T, projectId: P, userId: "sub2", displayName: "SUB2", email: "sub2@test.example", companyId: "sub2-co", companyName: "Sub Two", role: "field-user", status: "active" });
rows("PunchItem").push({ ItemId: "pi-m", tenantRole: T, projectId: P, number: "PI-003", title: "Duct clash", status: "open", assigneeCompanyId: "sub-co", assigneeCompanyName: "Sub Co", ballInCourtName: "SUB", createdByUserId: "supt" });
let m201;
let rev0;

await test("impact: the first issue needs nothing; a revision waits for the comparison", async () => {
  ok(await publish("pm", [{ sheetNumber: "M-201", title: "Level 2 HVAC", discipline: "Mechanical", revisionLabel: "0" }]), "pm issues M-201");
  m201 = sheetBy("M-201");
  rev0 = mine("SheetRevision").find((r) => r.sheetId === m201.ItemId);
  expect(rev0.changesStatus === "first", `rev 0 ${rev0.changesStatus}`);
  const sub = await call("sub", { action: "sheet", sheetId: m201.ItemId });
  expect(sub.impact.state === "first", "first issue");
  expect(!mine("RevisionAck").some((a) => a.sheetId === m201.ItemId), "nothing to confirm on a first issue");
  const at = { sheetId: m201.ItemId, revisionIndex: 1 };
  ok(await call("supt", { action: "pin", ...at, recordType: "rfi", x: 0.5, y: 0.5, recordId: "rfi-gc" }), "RFI-002 in the middle");
  ok(await call("sub", { action: "pin", ...at, recordType: "rfi", x: 0.1, y: 0.1, recordId: "rfi-sub" }), "RFI-001 in a corner");
  ok(await call("pm", { action: "pin", ...at, recordType: "punchItem", x: 0.52, y: 0.52, recordId: "pi-m" }), "PI-003 next to RFI-002");
  sent.length = 0;
  ok(await publish("pm", [{ sheetNumber: "M-201", title: "Level 2 HVAC", discipline: "Mechanical", revisionLabel: "A" }]), "rev A");
  const pm = await call("pm", { action: "sheet", sheetId: m201.ItemId });
  expect(pm.impact.state === "pending" && pm.impact.toCheck.length === 0 && pm.impact.total === 2, JSON.stringify(pm.impact));
  const reg = (await call("pm", { action: "list" })).sheets.find((x) => x.sheetNumber === "M-201");
  expect(reg.impact.state === "pending" && reg.impact.revisionLabel === "A" && reg.impact.previousLabel === "0", JSON.stringify(reg.impact));
});

await test("impact: who saves the comparison, once; areas are checked", async () => {
  const revA = mine("SheetRevision").find((r) => r.sheetId === m201.ItemId && r.revisionLabel === "A");
  refused(await call("owner", { action: "saveChanges", revisionId: revA.ItemId, status: "compared", areas: [] }), "NOT_ALLOWED", "owner");
  refused(await call("sub", { action: "saveChanges", revisionId: revA.ItemId, status: "compared", areas: [] }), "NOT_ALLOWED", "sub");
  refused(await call("supt", { action: "saveChanges", revisionId: revA.ItemId, status: "compared", areas: [] }), "NOT_ALLOWED", "supt doesn't upload");
  refused(await call("dc", { action: "saveChanges", revisionId: rev0.ItemId, status: "compared", areas: [] }), "FIRST_ISSUE", "rev 0");
  refused(await call("dc", { action: "saveChanges", revisionId: revA.ItemId, status: "maybe" }), "BAD_STATUS", "status");
  const many = Array.from({ length: 61 }, () => ({ x: 0.1, y: 0.1, w: 0.01, h: 0.01 }));
  refused(await call("dc", { action: "saveChanges", revisionId: revA.ItemId, status: "compared", areas: many }), "TOO_MANY_AREAS", "61 areas");
  // A failed attempt may be tried again; it tells everyone holding a pinned item to check it.
  sent.length = 0;
  ok(await call("dc", { action: "saveChanges", revisionId: revA.ItemId, status: "failed" }), "dc's browser failed");
  expect(bells("drawing.revision_impact").map((b) => b.userIds[0]).sort().join(",") === "design,sub", `failed tells ${bells("drawing.revision_impact").map((b) => b.userIds)}`);
  sent.length = 0;
  const r = await call("dc", { action: "saveChanges", revisionId: revA.ItemId, status: "compared", areas: [{ x: 0.45, y: 0.45, w: 0.1, h: 0.1 }, { x: 2, y: 0.2, w: 0.1, h: 0.1 }, { x: 0.9, y: 0.9, w: 0.5, h: 0.5 }] });
  ok(r, "dc's browser compared");
  expect(r.state === "compared" && r.areas === 2, JSON.stringify(r));
  const row = mine("SheetRevision").find((x) => x.ItemId === revA.ItemId);
  expect(JSON.stringify(row.changeAreas) === JSON.stringify([{ x: 0.45, y: 0.45, w: 0.1, h: 0.1 }, { x: 0.9, y: 0.9, w: 0.1, h: 0.1 }]), JSON.stringify(row.changeAreas));
  expect(bells("drawing.revision_impact").length === 0, "after a failed attempt nobody is told twice");
  const again = await call("pm", { action: "saveChanges", revisionId: revA.ItemId, status: "compared", areas: [] });
  expect(again.ok && again.already, "the first result stays");
  expect(mine("ActivityEvent").some((e) => e.recordId === m201.ItemId && e.action === "compared" && e.summary === "Comparing rev A with rev 0 found 2 changed areas"), "history");
});

await test("impact: what each person sees; subs mark the revision opened", async () => {
  const pm = await call("pm", { action: "sheet", sheetId: m201.ItemId });
  const num = (ids) => ids.map((id) => pm.pins.find((p) => p.ItemId === id)?.number).sort().join(",");
  expect(pm.impact.state === "compared" && pm.impact.areas.length === 2, JSON.stringify(pm.impact));
  expect(num(pm.impact.toCheck) === "PI-003,RFI-002", `pm to check ${num(pm.impact.toCheck)}`);
  expect(pm.revisions[0].changeAreas.length === 2 && pm.revisions[0].changesStatus === "compared", "areas with the revision");
  const sub = await call("sub", { action: "sheet", sheetId: m201.ItemId });
  expect(sub.impact.toCheck.length === 1 && sub.impact.hiddenToCheck === 1, `sub ${sub.impact.toCheck.length} + ${sub.impact.hiddenToCheck} hidden`);
  expect(sub.impact.companies.length === 0 && sub.impact.mine?.status === "opened", JSON.stringify(sub.impact));
  await call("sub", { action: "sheet", sheetId: m201.ItemId });
  expect(mine("RevisionAck").filter((a) => a.sheetId === m201.ItemId).length === 1, "opened once per company");
  const again = await call("pm", { action: "sheet", sheetId: m201.ItemId });
  expect(again.impact.companies.map((c) => `${c.companyId}:${c.status}`).join(",") === "sub-co:opened,sub2-co:notOpened", JSON.stringify(again.impact.companies));
  expect(again.impact.confirmed === 0 && again.impact.total === 2 && !again.impact.mine, "counts for the GC");
  const owner = await call("owner", { action: "sheet", sheetId: m201.ItemId });
  expect(owner.impact.companies.length === 0 && owner.impact.toCheck.length === 2, "owner sees what changed, not who confirmed");
});

await test("impact: checking a pin, undoing it, moving it", async () => {
  const pm = await call("pm", { action: "sheet", sheetId: m201.ItemId });
  const pin = (n) => pm.pins.find((p) => p.number === n);
  const subView = await call("sub", { action: "sheet", sheetId: m201.ItemId });
  expect(subView.pins.find((p) => p.number === "PI-003").canCheck === false && subView.pins.find((p) => p.number === "RFI-001").canCheck === true, "sub may check their own pin only");
  expect((await call("design", { action: "sheet", sheetId: m201.ItemId })).pins.find((p) => p.number === "RFI-002").canCheck === true, "the ball holder may check");
  expect(pin("PI-003").canCheck === true, "the GC may check");
  refused(await call("sub", { action: "checkPin", pinId: pin("PI-003").ItemId }), "NOT_ALLOWED", "sub didn't place it and doesn't hold the ball");
  refused(await call("owner", { action: "checkPin", pinId: pin("RFI-002").ItemId }), "NOT_ALLOWED", "owner");
  const d = await call("design", { action: "checkPin", pinId: pin("RFI-002").ItemId });
  ok(d, "the designer holds the ball on RFI-002");
  expect(d.pin.checkedRevisionIndex === 2 && d.pin.checkedByName === "DESIGN", JSON.stringify(d.pin));
  ok(await call("supt", { action: "checkPin", pinId: pin("PI-003").ItemId }), "supt checks PI-003");
  let now = await call("pm", { action: "sheet", sheetId: m201.ItemId });
  expect(now.impact.toCheck.length === 0 && now.impact.checked.length === 2, JSON.stringify(now.impact));
  ok(await call("supt", { action: "checkPin", pinId: pin("PI-003").ItemId, undo: true }), "undo");
  now = await call("pm", { action: "sheet", sheetId: m201.ItemId });
  expect(now.impact.toCheck.length === 1, "PI-003 to check again");
  const moved = await call("pm", { action: "movePin", pinId: pin("PI-003").ItemId, revisionIndex: 2, x: 0.8, y: 0.2 });
  ok(moved, "pm moves PI-003");
  now = await call("pm", { action: "sheet", sheetId: m201.ItemId });
  expect(now.impact.toCheck.length === 0 && now.impact.checked.includes(moved.pin.ItemId), "a moved pin counts as checked");
  expect(mine("ActivityEvent").some((e) => e.recordId === m201.ItemId && e.action === "pinChecked" && e.summary === "DESIGN checked that RFI-002 still fits rev A"), "history");
  const reg = (await call("pm", { action: "list" })).sheets.find((x) => x.sheetNumber === "M-201");
  expect(reg.impact.toCheck === 0 && reg.impact.changes === 2, JSON.stringify(reg.impact));
});

await test("impact: subcontractors confirm the current revision; the GC reminds, at most twice a day", async () => {
  const revA = mine("SheetRevision").find((r) => r.sheetId === m201.ItemId && r.revisionLabel === "A");
  refused(await call("pm", { action: "confirmRevision", revisionId: revA.ItemId }), "NOT_ALLOWED", "pm doesn't confirm");
  refused(await call("sub", { action: "confirmRevision", revisionId: rev0.ItemId }), "NOT_CURRENT", "old revision");
  ok(await call("sub", { action: "confirmRevision", revisionId: revA.ItemId }), "sub confirms");
  const twice = await call("sub", { action: "confirmRevision", revisionId: revA.ItemId });
  expect(twice.ok && twice.already, "twice is fine");
  const sub = await call("sub", { action: "sheet", sheetId: m201.ItemId });
  expect(sub.impact.mine.status === "confirmed" && sub.impact.mine.confirmedByName === "SUB", JSON.stringify(sub.impact.mine));
  refused(await call("sub", { action: "remindRevision", revisionId: revA.ItemId }), "NOT_ALLOWED", "sub doesn't remind");
  refused(await call("design", { action: "remindRevision", revisionId: revA.ItemId }), "NOT_ALLOWED", "designer doesn't remind");
  sent.length = 0;
  const r = await call("supt", { action: "remindRevision", revisionId: revA.ItemId });
  ok(r, "supt reminds");
  expect(r.reminded.join(",") === "Sub Two" && r.skipped === 0, JSON.stringify(r));
  const b = bells("drawing.revision_reminder");
  expect(b.length === 1 && b[0].userIds.join(",") === "sub2" && b[0].payload.title === "Confirm M-201 rev A", JSON.stringify(b));
  const soon = await call("pm", { action: "remindRevision", revisionId: revA.ItemId, companyId: "sub2-co" });
  expect(soon.reminded.length === 0 && soon.skipped === 1, "not again within 12 hours");
  refused(await call("pm", { action: "remindRevision", revisionId: revA.ItemId, companyId: "nobody" }), "NOT_FOUND", "unknown company");
  const pm = await call("pm", { action: "sheet", sheetId: m201.ItemId });
  expect(pm.impact.confirmed === 1 && pm.impact.companies.find((c) => c.companyId === "sub2-co").remindedAt, JSON.stringify(pm.impact.companies));
  ok(await call("sub2", { action: "confirmRevision", revisionId: revA.ItemId }), "sub2 confirms after the reminder");
  const reg = (await call("pm", { action: "list" })).sheets.find((x) => x.sheetNumber === "M-201");
  expect(reg.impact.confirmed === 2 && reg.impact.total === 2, JSON.stringify(reg.impact));
  expect((await call("sub", { action: "list" })).sheets.find((x) => x.sheetNumber === "M-201").impact.mine === "confirmed", "sub's register knows");
});

await test("impact: asking holders again; a newer revision starts over", async () => {
  const revA = mine("SheetRevision").find((r) => r.sheetId === m201.ItemId && r.revisionLabel === "A");
  ok(await call("supt", { action: "checkPin", pinId: (await call("pm", { action: "sheet", sheetId: m201.ItemId })).pins.find((p) => p.number === "RFI-002").ItemId, undo: true }), "RFI-002 unchecked");
  sent.length = 0;
  refused(await call("design", { action: "askHolders", revisionId: revA.ItemId }), "NOT_ALLOWED", "designer");
  const asked = await call("pm", { action: "askHolders", revisionId: revA.ItemId });
  expect(asked.ok && asked.notified === 1 && bells("drawing.revision_impact")[0].userIds.join(",") === "design", JSON.stringify(asked));
  ok(await publish("pm", [{ sheetNumber: "M-201", title: "Level 2 HVAC", discipline: "Mechanical", revisionLabel: "B" }]), "rev B");
  refused(await call("pm", { action: "askHolders", revisionId: revA.ItemId }), "NOT_CURRENT", "rev A is superseded");
  const revB = mine("SheetRevision").find((r) => r.sheetId === m201.ItemId && r.revisionLabel === "B");
  refused(await call("pm", { action: "askHolders", revisionId: revB.ItemId }), "NOT_COMPARED", "not compared yet");
  const sub = await call("sub", { action: "sheet", sheetId: m201.ItemId });
  expect(sub.impact.revisionLabel === "B" && sub.impact.mine.status === "opened", JSON.stringify(sub.impact.mine));
  ok(await call("pm", { action: "saveChanges", revisionId: revB.ItemId, status: "compared", areas: [] }), "no visible change");
  const pm = await call("pm", { action: "sheet", sheetId: m201.ItemId });
  expect(pm.impact.state === "compared" && pm.impact.areas.length === 0 && pm.impact.toCheck.length === 0, JSON.stringify(pm.impact));
});

// ---------- approving a designer's revision (docs/RFI_ANSWER_WITH_REVISION_PLAN.md, Part 3) ----------
const revsOf = (sheet) => mine("SheetRevision").filter((x) => x.sheetId === sheet.ItemId).sort((x, y) => x.revisionIndex - y.revisionIndex);
const statuses = (sheet) => revsOf(sheet).map((x) => `${x.revisionLabel}:${x.status}`).join(",");

await test("designer proposals: hidden from subs and owners, one at a time per sheet, out-of-date approvals refused", async () => {
  ok(await publish("pm", [{ sheetNumber: "D-301", title: "Roof plan" }]), "pm issues D-301 rev 0");
  const d = sheetBy("D-301");
  const p = await publish("design", [{ sheetNumber: "D-301", revisionLabel: "1" }]);
  expect(p.results[0].ok && p.results[0].proposed, JSON.stringify(p.results));
  const revId = p.results[0].revisionId;
  expect(!p.sheet, "no detail unless asked");
  expect(statuses(d) === "0:current,1:pending", statuses(d));
  expect(revsOf(d)[1].basedOnRevisionIndex === 1 && revsOf(d)[1].changesStatus === "pending", "based on rev 0, compare next");
  // Subcontractors and owners never see it: register, sheet, thumbnails, decisions.
  for (const u of ["sub", "owner"]) {
    const row = (await call(u, { action: "list" })).sheets.find((x) => x.sheetNumber === "D-301");
    expect(row && row.current.revisionLabel === "0" && !row.proposal && row.revisions.length === 1, `${u} register: ${JSON.stringify(row)}`);
    const det = await call(u, { action: "sheet", sheetId: d.ItemId });
    expect(det.revisions.map((x) => x.revisionLabel).join(",") === "0", `${u} sheet: ${det.revisions.map((x) => x.revisionLabel)}`);
    expect(Object.keys((await call(u, { action: "links", revisionIds: [revId] })).links).length === 0, `${u} no thumbnail link`);
    refused(await call(u, { action: "reviewRevision", revisionId: revId, decision: "approve" }), "NOT_FOUND", `${u} decides`);
  }
  // Approvers and the designer see it; only approvers decide.
  const supt = (await call("supt", { action: "list" })).sheets.find((x) => x.sheetNumber === "D-301");
  expect(supt.proposal?.revisionLabel === "1" && supt.proposal.canDecide === true && supt.proposal.previousLabel === "0" && supt.proposal.outOfDate === false, JSON.stringify(supt.proposal));
  const des = await call("design", { action: "sheet", sheetId: d.ItemId });
  expect(des.sheet.proposal?.canDecide === false && des.revisions.some((x) => x.status === "pending"), JSON.stringify(des.sheet.proposal));
  refused(await call("design", { action: "reviewRevision", revisionId: revId, decision: "approve" }), "NOT_ALLOWED", "designer approves own");
  // One proposal at a time per sheet.
  const second = await publish("design", [{ sheetNumber: "D-301", revisionLabel: "2" }]);
  expect(second.results[0].ok === false && second.results[0].code === "PROPOSAL_WAITING", JSON.stringify(second.results));
  // The superintendent may compare a proposal (and only a proposal).
  ok(await call("supt", { action: "saveChanges", revisionId: revId, status: "compared", areas: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }] }), "supt compares the proposal");
  expect((await call("pm", { action: "sheet", sheetId: d.ItemId })).sheet.proposal.state === "compared", "proposal compared");
  expect(!bells("drawing.revision_impact").some((b) => b.payload.title.startsWith("D-301")), "nobody hears about impact before approval");
  refused(await call("supt", { action: "reviewRevision", revisionId: revId, decision: "reject" }), "NO_REASON", "reject without a reason");
  refused(await call("supt", { action: "reviewRevision", revisionId: revId, decision: "maybe" }), "BAD_DECISION", "unknown decision");
  // The PM issues rev 2 directly meanwhile: the proposal is out of date.
  ok(await publish("pm", [{ sheetNumber: "D-301", revisionLabel: "2" }]), "pm issues rev 2");
  expect(statuses(d) === "0:superseded,1:pending,2:current", statuses(d));
  expect((await call("supt", { action: "sheet", sheetId: d.ItemId })).sheet.proposal.outOfDate === true, "shown as out of date");
  refused(await call("supt", { action: "reviewRevision", revisionId: revId, decision: "approve" }), "OUT_OF_DATE", "approve an out-of-date proposal");
  expect(sheetBy("D-301").currentRevisionLabel === "2", "rev 2 stays current");
});

await test("reject: kept with the reason, the designer hears; decided twice is fine; the label can be used again", async () => {
  const d = sheetBy("D-301");
  const revId = revsOf(d).find((x) => x.status === "pending").ItemId;
  sent.length = 0;
  const r = await call("dc", { action: "reviewRevision", revisionId: revId, decision: "reject", reason: "Wrong title block" });
  ok(r, "dc rejects");
  expect(statuses(d) === "0:superseded,1:rejected,2:current", statuses(d));
  const row = revsOf(d)[1];
  expect(row.rejectReason === "Wrong title block" && row.reviewedByUserId === "dc", JSON.stringify(row));
  const b = bells("drawing.revision_rejected");
  expect(b.length === 1 && b[0].userIds.join(",") === "design" && b[0].payload.body.includes("Wrong title block"), JSON.stringify(b));
  expect(sent.some((x) => x.type === "mail" && x.to[0].startsWith("design")), "designer emailed");
  ok(await call("pm", { action: "reviewRevision", revisionId: revId, decision: "reject", reason: "again" }), "rejecting twice is fine");
  expect(revsOf(d)[1].rejectReason === "Wrong title block", "first reason kept");
  refused(await call("pm", { action: "reviewRevision", revisionId: revId, decision: "approve" }), "ALREADY_DECIDED", "approve after reject");
  // The designer sees why; subs never see the rejected one.
  const des = await call("design", { action: "sheet", sheetId: d.ItemId });
  expect(des.revisions.find((x) => x.ItemId === revId)?.rejectReason === "Wrong title block" && !des.sheet.proposal, "designer sees the reason");
  expect(!(await call("sub", { action: "sheet", sheetId: d.ItemId })).revisions.some((x) => x.ItemId === revId), "sub doesn't");
  // A corrected upload may reuse the rejected label; approving it twice is fine.
  const again = await publish("design", [{ sheetNumber: "D-301", revisionLabel: "1" }], { withDetail: true });
  expect(again.results[0].ok && again.results[0].proposed, JSON.stringify(again.results));
  // withDetail: the answer carries the sheet as the uploader now sees it, proposal included.
  expect(again.sheet?.sheet.ItemId === d.ItemId && again.sheet.sheet.proposal?.revisionId === again.results[0].revisionId
    && again.sheet.revisions.filter((x) => x.revisionLabel === "1").length === 2, `detail with the answer: ${JSON.stringify(again.sheet?.sheet.proposal)}`);
  sent.length = 0;
  const yes = await call("supt", { action: "reviewRevision", revisionId: again.results[0].revisionId, decision: "approve" });
  ok(yes, "supt approves");
  expect(yes.sheet.current.revisionLabel === "1" && !yes.sheet.proposal, "the answer is the fresh sheet");
  ok(await call("supt", { action: "reviewRevision", revisionId: again.results[0].revisionId, decision: "approve" }), "approving twice is fine");
  expect(bells("drawing.revision_published").length === 1, "the team hears once");
  expect(statuses(d) === "0:superseded,1:rejected,2:superseded,1:current", statuses(d));
  expect(sheetBy("D-301").revisionCount === 3, `rejected not counted: ${sheetBy("D-301").revisionCount}`);
  const subView = await call("sub", { action: "sheet", sheetId: d.ItemId });
  expect(subView.sheet.current.revisionLabel === "1" && subView.revisions.map((x) => x.revisionLabel).join(",") === "1,2,0", subView.revisions.map((x) => x.revisionLabel).join(","));
  expect(subView.impact.previousLabel === "2", `compared with rev 2, not the rejected one: ${subView.impact.previousLabel}`);
});

await test("a designer's new sheet waits too; voiding never makes a proposal current", async () => {
  sent.length = 0;
  const p = await publish("design", [{ sheetNumber: "Z-900", title: "Canopy detail" }]);
  expect(p.results[0].ok && p.results[0].proposed && p.results[0].created, JSON.stringify(p.results));
  const z = sheetBy("Z-900");
  expect(z.currentRevisionIndex === 0 && !z.currentRevisionId, JSON.stringify(z));
  for (const u of ["sub", "owner"]) {
    expect(!(await call(u, { action: "list" })).sheets.some((x) => x.sheetNumber === "Z-900"), `${u}: not in the register`);
    refused(await call(u, { action: "sheet", sheetId: z.ItemId }), "NOT_FOUND", `${u} opens it`);
  }
  const pmRow = (await call("pm", { action: "list" })).sheets.find((x) => x.sheetNumber === "Z-900");
  expect(pmRow && !pmRow.current && pmRow.proposal?.state === "first", JSON.stringify(pmRow));
  ok(await call("pm", { action: "reviewRevision", revisionId: p.results[0].revisionId, decision: "approve" }), "pm approves");
  expect(bells("drawing.revision_published").some((b) => b.payload.title === "New sheet Z-900 rev 0"), "new sheet bell");
  expect((await call("owner", { action: "list" })).sheets.some((x) => x.sheetNumber === "Z-900" && x.current?.revisionLabel === "0"), "owner sees it now");
  // A proposal waiting on a sheet whose current revision is voided stays a proposal.
  const q = await publish("design", [{ sheetNumber: "Z-900", revisionLabel: "1" }]);
  ok(await publish("pm", [{ sheetNumber: "Z-900", revisionLabel: "2" }]), "pm issues rev 2");
  const rev2 = revsOf(sheetBy("Z-900")).find((x) => x.revisionLabel === "2");
  ok(await call("pm", { action: "voidRevision", revisionId: rev2.ItemId, reason: "wrong file" }), "void rev 2");
  expect(sheetBy("Z-900").currentRevisionLabel === "0" && statuses(sheetBy("Z-900")) === "0:current,1:pending,2:void", statuses(sheetBy("Z-900")));
  // Rev 0 is current again: the proposal made against it can be approved now.
  ok(await call("dc", { action: "reviewRevision", revisionId: q.results[0].revisionId, decision: "approve" }), "dc approves");
  expect(sheetBy("Z-900").currentRevisionLabel === "1", "rev 1 current");
});

await test("a revision uploaded for an RFI: checked, linked, approvers sent to the RFI; decided there while the RFI is open", async () => {
  const d = sheetBy("D-301");
  const row = { sheetNumber: "D-301", revisionLabel: "3", rfiId: "rfi-gc" };
  const count = mine("SheetRevision").length;
  refused(await publish("design", [row]), "RFI_NOT_PINNED", "RFI-002 isn't pinned on D-301");
  rows("Pin").push({ ItemId: "pin-rfi-gc-d301", tenantRole: T, projectId: P, sheetId: d.ItemId, linkedRecordType: "rfi", linkedRecordId: "rfi-gc", linkedRecordNumber: "RFI-002", fromRevisionIndex: 1, toRevisionIndex: 0, x: 0.5, y: 0.5, isVoided: false });
  refused(await publish("design", [{ ...row, rfiId: "rfi-sub" }]), "RFI_NOT_YOURS", "an RFI assigned to someone else");
  refused(await publish("design", [{ ...row, rfiId: "rfi-void" }]), "RFI_NOT_FOUND", "a voided RFI");
  refused(await publish("design", [{ ...row, rfiId: "nope" }]), "RFI_NOT_FOUND", "an unknown RFI");
  expect(mine("SheetRevision").length === count, "nothing written while refused");
  sent.length = 0;
  const p = await publish("design", [row]);
  expect(p.results[0].ok && p.results[0].proposed, JSON.stringify(p.results));
  const rev = mine("SheetRevision").find((x) => x.ItemId === p.results[0].revisionId);
  expect(rev.status === "pending" && (rev.rfiIds ?? []).join() === "rfi-gc", `linked: ${JSON.stringify(rev.rfiIds)}`);
  const asked = bells("drawing.revision_proposed");
  expect(asked.length === 1 && asked[0].payload.link.startsWith("/rfis/rfi-gc") && /\(for RFI-002\)/.test(asked[0].payload.body), JSON.stringify(asked));
  expect(sent.some((s) => s.type === "mail" && s.data?.ButtonLabel === "Open the RFI"), "the email opens the RFI");
  expect(rows("ActivityEvent").some((e) => e.recordType === "rfi" && e.recordId === "rfi-gc" && /proposed D-301 rev 3 for RFI-002/.test(e.summary)), "RFI history");
  refused(await call("pm", { action: "reviewRevision", revisionId: rev.ItemId, decision: "approve" }), "DECIDE_ON_RFI", "approve in Drawings");
  let prop = (await call("pm", { action: "sheet", sheetId: d.ItemId })).sheet.proposal;
  expect(prop.rfiIds.join() === "rfi-gc" && prop.decideOn?.number === "RFI-002" && !prop.canDecide && prop.rfis[0].number === "RFI-002", `proposal: ${JSON.stringify(prop)}`);
  // Once the RFI is closed, nobody is left to decide it there: Drawings decides.
  const rfi = rows("Rfi").find((x) => x.ItemId === "rfi-gc");
  rfi.status = "closed";
  prop = (await call("pm", { action: "sheet", sheetId: d.ItemId })).sheet.proposal;
  expect(prop.canDecide && !prop.decideOn, "decided in Drawings");
  ok(await call("pm", { action: "reviewRevision", revisionId: rev.ItemId, decision: "reject", reason: "RFI closed meanwhile" }), "reject in Drawings");
  rfi.status = "answered";
  // An approver uploading for the RFI issues it at once, still linked.
  const issued = await publish("pm", [{ ...row, revisionLabel: "4" }]);
  expect(issued.results[0].ok && !issued.results[0].proposed, JSON.stringify(issued.results));
  expect((mine("SheetRevision").find((x) => x.ItemId === issued.results[0].revisionId).rfiIds ?? []).join() === "rfi-gc", "issued and linked");
});

await test("a whole set: batches publish quietly, then one notice for all of it", async () => {
  sent.length = 0;
  const one = await publish("pm", [{ sheetNumber: "Z-901" }, { sheetNumber: "Z-902" }], { quiet: true });
  const two = await publish("pm", [{ sheetNumber: "Z-903" }], { quiet: true });
  expect([...one.results, ...two.results].every((x) => x.ok), JSON.stringify([one, two]));
  expect(!bells("drawing.revision_published").length && !sent.some((x) => x.type === "mail"), "quiet batches tell nobody");
  const ids = [...one.results, ...two.results].map((x) => x.revisionId);
  // Someone else can't announce the PM's revisions.
  const other = await call("dc", { action: "announce", revisionIds: ids });
  ok(other, "dc call");
  expect(other.notified.bell === 0 && !bells("drawing.revision_published").length, "not dc's uploads");
  const told = await call("pm", { action: "announce", revisionIds: [...ids, "made-up-id"] });
  ok(told, "announce");
  const b = bells("drawing.revision_published");
  expect(b.length === 1 && b[0].payload.title === "3 drawing revisions issued" && b[0].payload.body.includes("Z-903"), JSON.stringify(b.map((x) => x.payload)));
  // A designer's set: proposals, the approvers told once.
  sent.length = 0;
  const d = await publish("design", [{ sheetNumber: "Z-904" }, { sheetNumber: "Z-905" }], { quiet: true });
  expect(d.results.every((x) => x.ok && x.proposed) && !bells("drawing.revision_proposed").length, JSON.stringify(d.results));
  ok(await call("design", { action: "announce", revisionIds: d.results.map((x) => x.revisionId) }), "designer announce");
  const p = bells("drawing.revision_proposed");
  expect(p.length === 1 && p[0].payload.title === "Approve 2 drawing revisions", JSON.stringify(p.map((x) => x.payload)));
  refused(await call("owner", { action: "announce", revisionIds: ids }), "NOT_ALLOWED", "owner");
});

await test("markups: private by default, shared by the GC team and the designer, removed by their author or the PM/DC", async () => {
  sent.length = 0;
  const made = await publish("pm", [{ sheetNumber: "K-101", title: "Markup sheet" }]);
  ok(made, "sheet");
  const sheetId = made.results[0].sheetId;
  const detail = (u) => call(u, { action: "sheet", sheetId });
  const rev = (await detail("pm")).revisions.find((r) => r.status === "current").revisionIndex;
  const cloud = { action: "addMarkup", sheetId, revisionIndex: rev, kind: "cloud", color: "red", points: [0.1, 0.1, 0.3, 0.2], text: "Check with the architect" };
  // Private: only its author sees it.
  const mine = await call("pm", cloud);
  ok(mine, "pm cloud");
  expect(!mine.markup.shared && mine.markup.mine && mine.markup.canEdit && mine.markup.canShare && mine.notified === 0, JSON.stringify(mine.markup));
  expect((await detail("pm")).markups.length === 1, "pm sees it");
  expect((await detail("dc")).markups.length === 0, "dc doesn't see a private markup");
  // Everyone who opens drawings draws private markups; only the GC team and the designer share.
  ok(await call("owner", { ...cloud, text: "Owner's own note" }), "owner private");
  ok(await call("sub", { ...cloud, kind: "pen", points: [0.1, 0.1, 0.2, 0.2, 0.25, 0.3] }), "sub private pen");
  refused(await call("sub", { ...cloud, shared: true }), "NOT_ALLOWED", "sub can't share");
  const subOwn = (await detail("sub")).markups[0];
  refused(await call("sub", { action: "shareMarkup", markupId: subOwn.ItemId, shared: true }), "NOT_ALLOWED", "sub can't share later either");
  expect(!subOwn.canShare && subOwn.canEdit, "sub: edit yes, share no");
  // Shapes, text and colour are checked.
  refused(await call("pm", { ...cloud, kind: "arrow", points: [0.1, 0.2, 0.3] }), "BAD_SHAPE", "3 numbers");
  refused(await call("pm", { ...cloud, kind: "text", points: [0.5, 0.5], text: "  " }), "NO_TEXT", "empty text");
  refused(await call("pm", { ...cloud, color: "pink" }), "BAD_COLOR", "colour");
  refused(await call("pm", { ...cloud, points: [0.1, 0.1, 1.4, 0.2] }), "BAD_SHAPE", "off the sheet");
  refused(await call("pm", { ...cloud, kind: "laser" }), "BAD_KIND", "kind");
  refused(await call("pm", { ...cloud, revisionIndex: rev + 5 }), "NOT_CURRENT", "not current");
  // Sharing tells the team once, on the bell only.
  const shared = await call("pm", { action: "shareMarkup", markupId: mine.markup.ItemId, shared: true });
  ok(shared, "share");
  const bell = bells("drawing.markup_shared");
  expect(bell.length === 1 && !bell[0].userIds.includes("pm") && bell[0].userIds.includes("sub") && bell[0].userIds.includes("owner"), JSON.stringify(bell.map((b) => b.userIds)));
  expect(bell[0].payload.body.includes("Check with the architect") && bell[0].payload.link.includes(`markup=${mine.markup.ItemId}`), JSON.stringify(bell[0].payload));
  expect(!sent.some((x) => x.type === "mail"), "no email for a markup");
  const dcSees = (await detail("dc")).markups.find((m) => m.ItemId === mine.markup.ItemId);
  expect(dcSees && dcSees.shared && !dcSees.canEdit && dcSees.canRemove && !dcSees.mine, JSON.stringify(dcSees));
  const suptSees = (await detail("supt")).markups.find((m) => m.ItemId === mine.markup.ItemId);
  expect(suptSees && !suptSees.canRemove, "supt sees it but doesn't remove others' markups");
  expect((await detail("owner")).markups.length === 2, "owner: the shared one and their own");
  // Only the author edits; versions catch a stale edit.
  refused(await call("dc", { action: "editMarkup", markupId: mine.markup.ItemId, text: "dc's change" }), "NOT_ALLOWED", "dc edit");
  const edited = await call("pm", { action: "editMarkup", markupId: mine.markup.ItemId, version: shared.markup.version, text: "Check with the architect today", color: "blue" });
  ok(edited, "pm edit");
  expect(edited.markup.text === "Check with the architect today" && edited.markup.color === "blue", JSON.stringify(edited.markup));
  refused(await call("pm", { action: "editMarkup", markupId: mine.markup.ItemId, version: shared.markup.version, text: "stale" }), "STATE_CHANGED", "stale edit");
  // The DC removes the PM's shared markup; it's gone for everyone.
  refused(await call("supt", { action: "removeMarkup", markupId: mine.markup.ItemId }), "NOT_ALLOWED", "supt remove");
  ok(await call("dc", { action: "removeMarkup", markupId: mine.markup.ItemId }), "dc remove");
  expect(!(await detail("pm")).markups.some((m) => m.ItemId === mine.markup.ItemId), "gone for pm");
  refused(await call("pm", { action: "removeMarkup", markupId: mine.markup.ItemId }), "NOT_FOUND", "already gone");
});

await test("markups on a newer revision: kept or ended by their author", async () => {
  const sheetId = sheetBy("K-101").ItemId;
  const rev = (await call("pm", { action: "sheet", sheetId })).revisions.find((r) => r.status === "current").revisionIndex;
  const box = await call("pm", { action: "addMarkup", sheetId, revisionIndex: rev, kind: "box", color: "amber", points: [0.4, 0.4, 0.5, 0.5], shared: true });
  const note = await call("pm", { action: "addMarkup", sheetId, revisionIndex: rev, kind: "text", color: "red", points: [0.6, 0.6], text: "Old note" });
  ok(box, "box");
  ok(note, "note");
  refused(await call("pm", { action: "keepMarkup", markupId: box.markup.ItemId, revisionIndex: rev, keep: true }), "NOT_CARRIED", "drawn on this revision");
  ok(await publish("pm", [{ sheetNumber: "K-101", revisionLabel: "A" }]), "rev A");
  const next = (await call("pm", { action: "sheet", sheetId })).revisions.find((r) => r.status === "current").revisionIndex;
  expect(next > rev, "newer revision");
  refused(await call("pm", { action: "keepMarkup", markupId: box.markup.ItemId, revisionIndex: rev, keep: true }), "NOT_CURRENT", "old revision");
  refused(await call("supt", { action: "keepMarkup", markupId: box.markup.ItemId, revisionIndex: next, keep: true }), "NOT_ALLOWED", "supt decides nobody's markup");
  const kept = await call("pm", { action: "keepMarkup", markupId: box.markup.ItemId, revisionIndex: next, keep: true });
  ok(kept, "keep");
  expect(kept.markup.checkedRevisionIndex === next && kept.markup.toRevisionIndex === 0, JSON.stringify(kept.markup));
  const ended = await call("pm", { action: "keepMarkup", markupId: note.markup.ItemId, revisionIndex: next, keep: false });
  ok(ended, "end");
  expect(ended.markup.toRevisionIndex === next - 1, JSON.stringify(ended.markup));
});

await test("scale and measurements: the GC team and the designer set a revision's scale; everyone measures", async () => {
  const sheetId = sheetBy("K-101").ItemId;
  const cur = (await call("pm", { action: "sheet", sheetId })).revisions.find((r) => r.status === "current");
  refused(await call("sub", { action: "setScale", revisionId: cur.ItemId, widthMetres: 42, label: "1:100", source: "paper" }), "NOT_ALLOWED", "sub sets no scale for everyone");
  refused(await call("owner", { action: "setScale", revisionId: cur.ItemId, widthMetres: 42, source: "paper" }), "NOT_ALLOWED", "owner");
  refused(await call("supt", { action: "setScale", revisionId: cur.ItemId, widthMetres: -1, source: "paper" }), "BAD_SCALE", "negative");
  refused(await call("supt", { action: "setScale", revisionId: cur.ItemId, widthMetres: 12, source: "guess" }), "BAD_SCALE", "source");
  const set = await call("supt", { action: "setScale", revisionId: cur.ItemId, widthMetres: 42.04, label: "1:100", source: "paper" });
  ok(set, "supt sets 1:100");
  expect(set.revision.scale && set.revision.scale.widthMetres === 42.04 && set.revision.scale.label === "1:100" && set.revision.scale.setByName === "SUPT", JSON.stringify(set.revision.scale));
  const seen = (await call("sub", { action: "sheet", sheetId })).revisions.find((r) => r.ItemId === cur.ItemId);
  expect(seen.scale && seen.scale.widthMetres === 42.04, "sub sees the scale");
  ok(await call("design", { action: "setScale", revisionId: cur.ItemId, widthMetres: 10.5, label: "", source: "calibrated" }), "designer calibrates");
  const cleared = await call("dc", { action: "setScale", revisionId: cur.ItemId, widthMetres: 0 });
  ok(cleared, "dc clears");
  expect(!cleared.revision.scale, "no scale after clearing");
  const can = (await call("supt", { action: "sheet", sheetId })).can;
  expect(can.setScale && !(await call("sub", { action: "sheet", sheetId })).can.setScale, "can.setScale");
  // Measurements are markups: distance two points, path two or more, area three or more.
  const at = { action: "addMarkup", sheetId, revisionIndex: cur.revisionIndex, color: "blue" };
  ok(await call("sub", { ...at, kind: "distance", points: [0.1, 0.1, 0.4, 0.1] }), "sub measures a distance");
  ok(await call("sub", { ...at, kind: "path", points: [0.1, 0.1, 0.4, 0.1, 0.4, 0.3] }), "path");
  ok(await call("pm", { ...at, kind: "area", points: [0.1, 0.1, 0.4, 0.1, 0.4, 0.3], shared: true }), "pm shares an area");
  refused(await call("pm", { ...at, kind: "area", points: [0.1, 0.1, 0.4, 0.1] }), "BAD_SHAPE", "area of two points");
  refused(await call("pm", { ...at, kind: "distance", points: [0.1, 0.1, 0.4, 0.1, 0.5, 0.5] }), "BAD_SHAPE", "distance of three points");
});

await test("sheet links: the PM, DC and designer keep the hand-made link changes on a revision", async () => {
  const sheetId = sheetBy("K-101").ItemId;
  const other = mine("Sheet").find((s) => !s.isVoided && s.ItemId !== sheetId);
  const cur = (await call("pm", { action: "sheet", sheetId })).revisions.find((r) => r.status === "current");
  const one = { x: 0.1, y: 0.2, w: 0.05, h: 0.02, to: other.ItemId };
  refused(await call("sub", { action: "setLinks", revisionId: cur.ItemId, add: [one], hide: [] }), "NOT_ALLOWED", "sub");
  refused(await call("supt", { action: "setLinks", revisionId: cur.ItemId, add: [one], hide: [] }), "NOT_ALLOWED", "supt");
  refused(await call("pm", { action: "setLinks", revisionId: cur.ItemId, add: [{ ...one, to: sheetId }], hide: [] }), "BAD_LINK", "to itself");
  refused(await call("pm", { action: "setLinks", revisionId: cur.ItemId, add: [{ ...one, to: "nope" }], hide: [] }), "BAD_LINK", "unknown sheet");
  refused(await call("pm", { action: "setLinks", revisionId: cur.ItemId, add: [{ ...one, x: 1.5 }], hide: [] }), "BAD_LINK", "off the sheet");
  refused(await call("pm", { action: "setLinks", revisionId: cur.ItemId, add: [], hide: ["<script>"] }), "BAD_LINK", "bad key");
  const set = await call("dc", { action: "setLinks", revisionId: cur.ItemId, add: [one], hide: ["A501@512,388", "A501@512,388"] });
  ok(set, "dc adds one and hides one");
  expect(set.revision.linkEdits && set.revision.linkEdits.add.length === 1 && set.revision.linkEdits.hide.length === 1 && set.revision.linkEdits.byName === "DC", JSON.stringify(set.revision.linkEdits));
  const seen = (await call("sub", { action: "sheet", sheetId })).revisions.find((r) => r.ItemId === cur.ItemId);
  expect(seen.linkEdits && seen.linkEdits.add[0].to === other.ItemId, "sub sees the link");
  const cleared = await call("design", { action: "setLinks", revisionId: cur.ItemId, add: [], hide: [] });
  ok(cleared, "designer clears");
  expect(!cleared.revision.linkEdits, "no edits after clearing");
});

await test("search inside drawings: text kept at upload or read later; a search finds sheets by their words", async () => {
  ok(await publish("pm", [{ sheetNumber: "Q-101", title: "Fire plan", pageText: "FIRE DAMPER FD-1\n  see  detail 3/Q-501\nfire   damper FD-2\u0007" }]), "with text");
  ok(await publish("pm", [{ sheetNumber: "Q-102", title: "Scan" }]), "without text");
  ok(await publish("pm", [{ sheetNumber: "Q-103", title: "Encoded", pageText64: Buffer.from("Brandschutzklappe BSK-7", "utf8").toString("base64") }]), "text sent base64 at upload");
  expect((await call("pm", { action: "search", q: "bsk-7" })).hits.some((h) => h.sheetId === sheetBy("Q-103").ItemId), "found from base64 upload");
  const q101 = sheetBy("Q-101").ItemId;
  const found = await call("sub", { action: "search", q: "Fire Damper" });
  ok(found, "sub searches");
  const hit = found.hits.find((h) => h.sheetId === q101);
  expect(hit && hit.count === 2 && /FIRE DAMPER/.test(hit.snippet), JSON.stringify(found.hits));
  expect(found.unread >= 1, "unread counts the sheet without text");
  refused(await call("pm", { action: "search", q: "x" }), "BAD_SEARCH", "too short");
  const rev = (await call("pm", { action: "sheet", sheetId: q101 })).revisions.find((r) => r.status === "current");
  expect(rev.textRead === true, "textRead on the revision");
  refused(await call("sub", { action: "textTodo" }), "NOT_ALLOWED", "sub gets no todo");
  const todo = await call("dc", { action: "textTodo" });
  ok(todo, "dc todo");
  const scan = todo.todo.find((x) => x.sheetNumber === "Q-102");
  expect(scan && scan.pdfUrl && !todo.todo.some((x) => x.sheetNumber === "Q-101"), JSON.stringify(todo.todo.map((x) => x.sheetNumber)));
  refused(await call("sub", { action: "saveText", items: [{ revisionId: scan.revisionId, text: "x" }] }), "NOT_ALLOWED", "sub saves no text");
  const saved = await call("design", { action: "saveText", items: [{ revisionId: scan.revisionId, text: "Sprinkler riser SR-3" }] });
  expect(saved.ok && saved.saved === 1, JSON.stringify(saved));
  const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
  ok(await call("pm", { action: "saveText", items: [{ revisionId: scan.revisionId, text64: b64("Client: Western Refinery GmbH\nSprinkler riser SR-3 · Lüftung") }] }), "text sent base64");
  const enc = await call("sub", { action: "search", q64: b64("LÜFTUNG") });
  expect(enc.hits.some((h) => h.sheetId === sheetBy("Q-102").ItemId), "base64 search words, umlauts kept");
  const again = await call("owner", { action: "search", q: "sprinkler riser" });
  expect(again.hits.some((h) => h.sheetId === sheetBy("Q-102").ItemId), "found after reading later");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
