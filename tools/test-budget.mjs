// Local test of the budget and change-orders Functions together: runs both index.js files against
// the same in-memory fake of the Blocks token, Data Gateway, Storage and logic endpoints as
// tools/test-reports.mjs, so cost codes, the budget, the lock, the change order flow and the
// money it moves (the ledger) are checked without touching any environment.
//   node tools/test-budget.mjs
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const store = {};
const rows = (schema) => (store[schema] ??= []);
const files = [];
const sent = [];

globalThis.fetch = async (url, init) => {
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).includes("/oidc/token")) return json({ access_token: "test-token" });
  if (String(url).includes("/logic/v4/")) {
    const b = JSON.parse(init.body);
    if (String(url).includes("Notifier")) sent.push({ type: "bell", userIds: b.userIds, payload: JSON.parse(b.denormalizedPayload) });
    else if (String(url).includes("Mail")) sent.push({ type: "mail", to: b.to, subject: b.subjectDataContext.Subject, data: b.bodyDataContext });
    return json({ isSuccess: true });
  }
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

const { default: budget } = await import(pathToFileURL(join(here, "..", "functions", "budget", "index.js")).href);
const { default: changeOrders } = await import(pathToFileURL(join(here, "..", "functions", "change-orders", "index.js")).href);
const { guessDivision } = await import(pathToFileURL(join(here, "..", "functions", "_shared", "budget.js")).href);

// ---------- seed: the GC with one person per role, a second PM, a subcontractor, a designer, the owner ----------
const T = "company-west";
const P = "p1";
rows("Project").push({ ItemId: P, tenantRole: T, number: "PRJ-001", name: "Tank Farm", status: "active", timezone: "Europe/Berlin", settings: { changeOrderApprover: "owner-viewer" } });
rows("Project").push({ ItemId: "p2", tenantRole: T, number: "PRJ-002", name: "Old", status: "archived", timezone: "Europe/Berlin" });
rows("Company").push({ ItemId: "gc", tenantRole: T, name: "West Build GmbH", relation: "self", brandColor: "#1d4ed8", logoUrl: "" });
const people = {
  pm: { role: "project-manager", account: "staff", company: "gc", companyName: "West Build", relation: "self" },
  pm2: { role: "project-manager", account: "staff", company: "gc", companyName: "West Build", relation: "self" },
  supt: { role: "superintendent", account: "staff", company: "gc", companyName: "West Build", relation: "self" },
  dc: { role: "document-controller", account: "staff", company: "gc", companyName: "West Build", relation: "self" },
  sub: { role: "field-user", account: "external", company: "sub-co", companyName: "Dry Walls Ltd", relation: "sub" },
  design: { role: "design-reviewer", account: "external", company: "design-co", companyName: "Arch Studio", relation: "design" },
  owner: { role: "owner-viewer", account: "external", company: "owner-co", companyName: "Owner AG", relation: "owner" },
  stranger: { role: null, account: "staff", company: "gc" }
};
for (const [userId, p] of Object.entries(people)) {
  if (!p.role) continue;
  for (const projectId of [P, "p2"]) {
    rows("ProjectMember").push({
      ItemId: `${projectId}-${userId}`, tenantRole: T, projectId, userId, displayName: userId.toUpperCase(), email: `${userId}@test.example`,
      companyId: p.company, companyName: p.companyName, companyRelation: p.relation, role: p.role, status: "active", joinedAt: "2026-01-01"
    });
  }
}
rows("Rfi").push({ ItemId: "rfi1", tenantRole: T, projectId: P, number: "RFI-003", subject: "Duct clash corridor B", status: "answered", costImpact: "yes", costImpactAmount: 12000 });
// Another company's rows with the same project id: never seen.
rows("CostCode").push({ ItemId: "foreign-cc", tenantRole: "company-other", projectId: P, code: "99 99 99", name: "Not yours", isActive: true });
rows("ChangeOrder").push({ ItemId: "foreign-co", tenantRole: "company-other", projectId: P, number: "CO-001", title: "Not yours", status: "pending", type: "owner", lines: [], ownerVisible: true });
rows("NotificationPreference").push({ ItemId: "pref-pm2", tenantRole: T, userId: "pm2", emailEnabled: false });

const ctxOf = (user) => ({
  context: { tenantId: "TEN", userId: user, organizationId: "ORG", roles: [T, people[user].account] },
  env: { CLIENT_ID: "id", CLIENT_SECRET: "secret" },
  log: { error: (...a) => console.error("  [function error]", ...a), warn() {}, info() {} }
});
const bud = (user, body, projectId = P) => budget({ method: "POST", body: { projectId, ...body } }, ctxOf(user));
const co = (user, body, projectId = P) => changeOrders({ method: "POST", body: { projectId, ...body } }, ctxOf(user));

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
const bellsTo = (u) => sent.filter((x) => x.type === "bell" && x.userIds.includes(u));
const mailsTo = (u) => sent.filter((x) => x.type === "mail" && x.to.includes(`${u}@test.example`));
const codeId = (code) => mine("CostCode").find((x) => x.code === code)?.ItemId;
const lineOf = (code) => mine("BudgetLine").find((x) => x.costCode === code && !x.isVoided);

console.log("budget Function");

await test("a stranger to the project, a subcontractor, a designer, the superintendent and the document controller are refused", async () => {
  refused(await bud("stranger", { action: "get" }), "NOT_ON_PROJECT", "stranger");
  refused(await bud("sub", { action: "get" }), "NOT_ALLOWED", "sub");
  refused(await bud("design", { action: "get" }), "NOT_ALLOWED", "designer");
  refused(await bud("supt", { action: "get" }), "NOT_ALLOWED", "superintendent");
  refused(await bud("dc", { action: "get" }), "NOT_ALLOWED", "document controller");
});

await test("the PM starts with no budget, no lines and no cost codes (the other company's code is invisible)", async () => {
  const r = await bud("pm", { action: "get" });
  ok(r, "get");
  expect(r.budget === undefined && r.lines.length === 0 && r.costCodes.length === 0 && r.summaryOnly === false, "empty start");
  expect(r.can.manage === true && r.can.lock === false && r.can.codes === true, `can ${JSON.stringify(r.can)}`);
});

await test("the PM seeds the standard cost codes once; seeding again adds nothing", async () => {
  const r = await bud("pm", { action: "seedCostCodes" });
  ok(r, "seed");
  expect(r.added === 29 && r.costCodes.length === 29, `added ${r.added}, codes ${r.costCodes.length}`);
  const again = await bud("pm", { action: "seedCostCodes" });
  expect(again.added === 0 && again.costCodes.length === 29, "second seed adds nothing");
});

await test("a cost code needs a valid code and a name, and codes are unique on the project", async () => {
  refused(await bud("pm", { action: "saveCostCode", code: "", name: "X" }), "BAD_CODE", "empty code");
  refused(await bud("pm", { action: "saveCostCode", code: "03 30 00", name: "Dup" }), "DUPLICATE_CODE", "duplicate");
  refused(await bud("pm", { action: "saveCostCode", code: "03 30 01", name: "" }), "BAD_NAME", "no name");
  const r = await bud("pm", { action: "saveCostCode", code: "03 30 01", name: "Precast concrete", division: "03 Concrete" });
  ok(r, "add");
  expect(r.costCode.code === "03 30 01" && r.costCodes.length === 30, "added as the 30th");
  const edit = await bud("pm", { action: "saveCostCode", costCodeId: r.costCode.ItemId, code: "03 30 01", name: "Precast elements", isActive: false });
  ok(edit, "edit");
  expect(edit.costCode.name === "Precast elements" && edit.costCode.isActive === false, "edited and inactive");
});

await test("the superintendent and the owner may not edit cost codes or lines", async () => {
  refused(await bud("supt", { action: "saveCostCode", code: "01 00 00", name: "X" }), "NOT_ALLOWED", "supt code");
  refused(await bud("owner", { action: "saveLine", costCodeId: codeId("03 30 00"), originalAmount: 1 }), "NOT_ALLOWED", "owner line");
  refused(await bud("owner", { action: "lock" }), "NOT_ALLOWED", "owner lock");
});

await test("saving a line makes the draft budget, and amounts are whole money with two decimals at most", async () => {
  refused(await bud("pm", { action: "saveLine", costCodeId: "nope", originalAmount: 100 }), "NOT_FOUND", "unknown code");
  refused(await bud("pm", { action: "saveLine", costCodeId: codeId("03 30 00"), originalAmount: "1.2M" }), "BAD_AMOUNT", "not a number");
  refused(await bud("pm", { action: "saveLine", costCodeId: codeId("03 30 00"), originalAmount: -5 }), "BAD_AMOUNT", "negative");
  refused(await bud("pm", { action: "saveLine", costCodeId: codeId("03 30 00"), originalAmount: "10.123" }), "BAD_AMOUNT", "three decimals");
  const r = await bud("pm", { action: "saveLine", costCodeId: codeId("03 30 00"), originalAmount: "3100000" });
  ok(r, "save");
  expect(r.budget.status === "draft" && r.budget.originalAmount === 3100000 && r.budget.lineCount === 1, `budget ${JSON.stringify(r.budget)}`);
  expect(r.line.costCode === "03 30 00" && r.line.description === "Cast-in-place concrete" && r.line.revisedAmount === 3100000, `line ${JSON.stringify(r.line)}`);
  expect(mine("Budget").length === 1, "one budget row");
  const again = await bud("pm", { action: "saveLine", costCodeId: codeId("03 30 00"), originalAmount: "3200000.50", description: "Concrete incl. pumping" });
  ok(again, "edit");
  expect(again.budget.originalAmount === 3200000.5 && mine("BudgetLine").length === 1, "same line updated, not a second one");
});

await test("the import adds lines, makes new cost codes when named, and rejects bad rows as a whole", async () => {
  refused(await bud("pm", { action: "importLines", rows: [] }), "NO_ROWS", "empty");
  refused(await bud("pm", { action: "importLines", rows: [{ code: "05 12 00", amount: "1650000" }, { code: "2630", amount: "x" }] }), "BAD_AMOUNT", "bad amount in row 2");
  refused(await bud("pm", { action: "importLines", rows: [{ code: "05 12 00", amount: 1 }, { code: "05 12 00", amount: 2 }] }), "BAD_ROW", "duplicate in file");
  refused(await bud("pm", { action: "importLines", rows: [{ code: "40 10 00", amount: 1 }] }), "BAD_ROW", "new code without a name");
  expect(mine("BudgetLine").length === 1, "nothing written by the refused imports");
  const r = await bud("pm", { action: "importLines", rows: [
    { code: "05 12 00", name: "Structural steel framing", amount: "1650000" },
    { code: "08 44 00", amount: "2 300 000" },
    { code: "26 05 00", amount: "1200000" },
    { code: "40 10 00", name: "Process piping", division: "40 Process", amount: "420000" },
    { code: "03 30 00", amount: "3100000" }
  ] });
  ok(r, "import");
  expect(r.added === 4 && r.updated === 1 && r.unchanged === 0, `counts ${JSON.stringify([r.added, r.updated, r.unchanged])}`);
  expect(r.budget.originalAmount === 8670000 && r.budget.lineCount === 5, `budget ${JSON.stringify(r.budget)}`);
  expect(r.costCodes.some((x) => x.code === "40 10 00" && x.division === "40 Process"), "new cost code made");
  // A code that comes without a division is filed by its prefix (the unit, then the save path).
  expect(guessDivision("07 50 00") === "07 Thermal & moisture", "standard code gets its division");
  expect(guessDivision("07 99 00") === "07 Thermal & moisture", "unknown code gets the prefix's division");
  expect(guessDivision("40 20 00", [{ code: "40 10 00", division: "40 Process" }]) === "40 Process", "a prefix only this project knows uses the project's division");
  expect(guessDivision("40 20 00") === "" && guessDivision("ZZ-1") === "", "no match, no division");
  const manual = await bud("pm", { action: "saveCostCode", code: "09 30 00", name: "Tiling" });
  expect(manual.costCode.division === "09 Finishes", `Add my own without a division is filed under its prefix (${manual.costCode.division})`);
  rows("CostCode").splice(rows("CostCode").findIndex((x) => x.ItemId === manual.costCode.ItemId), 1); // keep the counts below as they were
  const same = await bud("pm", { action: "importLines", rows: [{ code: "26 05 00", amount: 1200000 }] });
  expect(same.unchanged === 1 && same.added === 0 && same.updated === 0, "an unchanged row is counted as unchanged");
});

await test("a line is removed from the draft; the get shows the lines by division", async () => {
  const l = lineOf("40 10 00");
  const r = await bud("pm", { action: "removeLine", lineId: l.ItemId });
  ok(r, "remove");
  expect(r.budget.lineCount === 4 && r.budget.originalAmount === 8250000, `after remove ${JSON.stringify(r.budget)}`);
  const g = await bud("pm", { action: "get" });
  expect(g.lines.length === 4 && g.divisions.length === 4 && g.divisions[0].division === "03 Concrete", `divisions ${JSON.stringify(g.divisions.map((d) => d.division))}`);
});

await test("the owner sees totals by division only: no lines, no cost codes", async () => {
  const r = await bud("owner", { action: "get" });
  ok(r, "owner get");
  expect(r.summaryOnly === true && r.lines === undefined && r.costCodes === undefined, "no lines or codes");
  expect(r.budget.originalAmount === 8250000 && r.budget.revisedAmount === 8250000, `owner totals ${JSON.stringify(r.budget)}`);
  expect(r.divisions.length === 4 && r.divisions.every((d) => d.pendingChanges === undefined), "divisions without pending figures");
});

await test("locking needs lines and the PM; the owner gets a bell; a locked budget refuses edits and imports", async () => {
  const r = await bud("pm", { action: "lock" });
  ok(r, "lock");
  expect(r.budget.status === "locked" && r.budget.lockedByName === "PM", `locked ${JSON.stringify(r.budget)}`);
  expect(bellsTo("owner").length === 1 && bellsTo("owner")[0].payload.kind === "budget.locked", "owner bell");
  refused(await bud("pm", { action: "lock" }), "LOCKED", "lock twice");
  refused(await bud("pm", { action: "saveLine", costCodeId: codeId("03 30 00"), originalAmount: 1 }), "LOCKED", "edit locked");
  refused(await bud("pm", { action: "importLines", rows: [{ code: "03 30 00", amount: 1 }] }), "LOCKED", "import locked");
  refused(await bud("pm", { action: "removeLine", lineId: lineOf("03 30 00").ItemId }), "LOCKED", "remove locked");
  const g = await bud("pm", { action: "get" });
  expect(g.can.manage === false && g.can.lock === false && g.can.unlock === true, `can when locked ${JSON.stringify(g.can)}`);
  expect(mine("ActivityEvent").some((e) => e.recordType === "budget" && e.action === "locked"), "history line");
});

await test("unlocking needs a reason and works while no change order has moved money", async () => {
  refused(await bud("pm", { action: "unlock" }), "REASON_REQUIRED", "no reason");
  const r = await bud("pm", { action: "unlock", reason: "Steel quote came in lower" });
  ok(r, "unlock");
  expect(r.budget.status === "draft", "draft again");
  ok(await bud("pm", { action: "lock" }), "lock again");
});

console.log("change-orders Function");

await test("who may see change orders: team roles with change_order.view; a subcontractor and a stranger are refused", async () => {
  refused(await co("stranger", { action: "list" }), "NOT_ON_PROJECT", "stranger");
  refused(await co("sub", { action: "list" }), "NOT_ALLOWED", "sub");
  for (const u of ["pm", "supt", "dc", "design", "owner"]) ok(await co(u, { action: "list" }), `list as ${u}`);
  const r = await co("pm", { action: "list" });
  expect(r.changeOrders.length === 0, "the other company's order is invisible");
  expect(r.can.create === true && r.approvers.owner.map((p) => p.userId).join() === "owner" && r.approvers.internal.map((p) => p.userId).sort().join() === "pm,pm2", `approvers ${JSON.stringify(r.approvers)}`);
  // 29 seeded + "40 10 00" from the import; "03 30 01" is inactive and left out.
  expect(r.costCodes.length === 30 && r.budget.status === "locked", `codes ${r.costCodes.length} budget ${JSON.stringify(r.budget)}`);
  const s = await co("supt", { action: "list" });
  expect(s.can.create === false, "supt reads only");
});

await test("only the PM creates; a draft needs a title and valid lines; it is numbered CO-001 on creation", async () => {
  refused(await co("supt", { action: "save", title: "X", lines: [] }), "NOT_ALLOWED", "supt");
  refused(await co("owner", { action: "save", title: "X", lines: [] }), "NOT_ALLOWED", "owner");
  refused(await co("pm", { action: "save", title: "", lines: [] }), "TITLE_REQUIRED", "no title");
  refused(await co("pm", { action: "save", title: "X", lines: [{ costCodeId: "nope", amount: 1 }] }), "BAD_LINE", "bad code");
  refused(await co("pm", { action: "save", title: "X", lines: [{ costCodeId: codeId("03 30 00"), amount: 0 }] }), "BAD_AMOUNT", "zero line");
  refused(await co("pm", { action: "save", title: "X", type: "subcontract", lines: [] }), "BAD_TYPE", "bad type");
  refused(await co("pm", { action: "save", title: "X", lines: [], approverUserId: "supt" }), "BAD_APPROVER", "supt as approver");
  refused(await co("pm", { action: "save", title: "X", lines: [], rfiId: "nope" }), "BAD_RFI", "unknown rfi");
  const r = await co("pm", {
    action: "save", clientRequestId: "req-1", title: "Re-route duct at corridor B", type: "owner", origin: "rfi", rfiId: "rfi1", reason: "Design clarification via RFI with cost impact",
    lines: [{ costCodeId: codeId("23 30 00"), description: "Ductwork re-route", amount: "12000" }, { costCodeId: codeId("09 21 00"), amount: "-1500.50" }],
    scheduleImpactDays: 3, approverUserId: "owner"
  });
  ok(r, "create");
  expect(r.created === true && r.changeOrder.number === "CO-001" && r.changeOrder.status === "draft" && r.changeOrder.revision === 0, `created ${JSON.stringify([r.changeOrder.number, r.changeOrder.status])}`);
  expect(r.changeOrder.total === 10499.5 && r.changeOrder.lines[1].description === "Gypsum board assemblies" && r.changeOrder.rfiNumber === "RFI-003", `fields ${JSON.stringify(r.changeOrder.lines)} ${r.changeOrder.total}`);
  expect(r.changeOrder.approverName === "OWNER" && r.changeOrder.ownerVisible === false, "approver named, not yet owner-visible");
  expect(r.impact.length === 2 && r.impact[0].before === 0 && r.impact[0].after === 12000 && r.impact[0].onBudget === false, `impact preview ${JSON.stringify(r.impact)}`);
  expect(r.changeOrder.can.submit === true && r.changeOrder.can.edit === true && r.changeOrder.can.decide === false, `can ${JSON.stringify(r.changeOrder.can)}`);
  const retry = await co("pm", { action: "save", clientRequestId: "req-1", title: "Dup", lines: [] });
  expect(retry.created === false && retry.changeOrder.ItemId === r.changeOrder.ItemId, "a retried request answers the same order");
  expect(mine("ChangeOrder").length === 1, "one order written");
});

const first = () => mine("ChangeOrder").find((x) => x.number === "CO-001");

await test("a draft is invisible to the owner; the superintendent sees it without the internal note", async () => {
  await co("pm", { action: "save", changeOrderId: first().ItemId, internalNote: "Sub quote has 8% margin" });
  const o = await co("owner", { action: "list" });
  expect(o.changeOrders.length === 0, "owner sees no draft");
  refused(await co("owner", { action: "get", changeOrderId: first().ItemId }), "NOT_FOUND", "owner get draft");
  const s = await co("supt", { action: "get", changeOrderId: first().ItemId });
  ok(s, "supt get");
  expect(s.changeOrder.internalNote === "Sub quote has 8% margin", "staff see the internal note");
  const d = await co("design", { action: "get", changeOrderId: first().ItemId });
  expect(d.changeOrder.internalNote === undefined, "a designer never sees the internal note");
});

await test("submitting needs lines and an approver, tells the approver (bell + email), and the budget shows the money as pending", async () => {
  const empty = await co("pm", { action: "save", clientRequestId: "req-empty", title: "Empty one", lines: [] });
  refused(await co("pm", { action: "submit", changeOrderId: empty.changeOrder.ItemId }), "NO_LINES", "no lines");
  await co("pm", { action: "save", changeOrderId: empty.changeOrder.ItemId, lines: [{ costCodeId: codeId("03 30 00"), amount: 500 }], approverUserId: "" });
  refused(await co("pm", { action: "submit", changeOrderId: empty.changeOrder.ItemId }), "APPROVER_REQUIRED", "no approver");
  refused(await co("supt", { action: "submit", changeOrderId: first().ItemId }), "NOT_ALLOWED", "supt submits");
  sent.length = 0;
  const r = await co("pm", { action: "submit", changeOrderId: first().ItemId });
  ok(r, "submit");
  expect(r.changeOrder.status === "pending" && r.changeOrder.ownerVisible === true && r.changeOrder.dueDate > r.changeOrder.submittedAt.slice(0, 10), `pending ${JSON.stringify([r.changeOrder.status, r.changeOrder.dueDate])}`);
  expect(bellsTo("owner").length === 1 && mailsTo("owner").length === 1 && mailsTo("owner")[0].subject === "[PRJ-001] CO-001 awaits your approval", `told ${JSON.stringify(sent.map((x) => x.type))}`);
  expect(mailsTo("owner")[0].data.ButtonUrl.includes(`/change-orders/${first().ItemId}?project=p1`), "email links to the order");
  expect(r.notified.bell === 1 && r.notified.email === 1, `notified ${JSON.stringify(r.notified)}`);
  const b = await bud("pm", { action: "get" });
  expect(b.budget.pendingChanges === 10499.5 && b.budget.approvedChanges === 0, `budget pending ${JSON.stringify(b.budget)}`);
  const duct = b.lines.find((l) => l.costCode === "23 30 00");
  expect(duct && duct.createdByChangeOrder === true && duct.originalAmount === 0 && duct.pendingChanges === 12000 && duct.projectedAmount === 12000, `line made by the order ${JSON.stringify(duct)}`);
  expect(b.changes.length === 2 && b.changes.every((x) => x.status === "pending" && x.number === "CO-001"), `changes ${JSON.stringify(b.changes)}`);
  expect(b.budget.lineCount === 6, "two lines added by the order");
});

await test("the owner now sees the pending owner order and may decide it; nobody else may", async () => {
  const o = await co("owner", { action: "list" });
  expect(o.changeOrders.length === 1 && o.changeOrders[0].can.decide === true && o.changeOrders[0].internalNote === undefined, `owner list ${JSON.stringify(o.changeOrders.map((x) => x.can))}`);
  refused(await co("pm", { action: "approve", changeOrderId: first().ItemId }), "NOT_APPROVER", "pm approves owner order");
  refused(await co("supt", { action: "approve", changeOrderId: first().ItemId }), "NOT_APPROVER", "supt approves");
  refused(await co("owner", { action: "reject", changeOrderId: first().ItemId, comment: "" }), "COMMENT_REQUIRED", "reject without comment");
  refused(await co("pm", { action: "save", changeOrderId: first().ItemId, title: "Changed" }), "NOT_DRAFT", "edit while pending");
});

await test("rejecting with a comment tells the PM; pending money leaves the budget; revise reopens the draft as revision 1", async () => {
  sent.length = 0;
  const r = await co("owner", { action: "reject", changeOrderId: first().ItemId, comment: "Quote too high, get a second one" });
  ok(r, "reject");
  expect(r.changeOrder.status === "rejected" && r.changeOrder.decisionComment === "Quote too high, get a second one" && r.changeOrder.decidedByName === "OWNER", "rejected");
  expect(bellsTo("pm").length === 1 && mailsTo("pm").length === 1 && mailsTo("pm")[0].data.Heading === "CO-001 rejected by OWNER", `told pm ${JSON.stringify(sent)}`);
  const b = await bud("pm", { action: "get" });
  expect(b.budget.pendingChanges === 0 && b.budget.approvedChanges === 0, `budget after reject ${JSON.stringify(b.budget)}`);
  expect(r.changeOrder.can.revise === false && r.changeOrder.can.decide === false, `owner can ${JSON.stringify(r.changeOrder.can)}`);
  const asPm = await co("pm", { action: "get", changeOrderId: first().ItemId });
  expect(asPm.changeOrder.can.revise === true && asPm.changeOrder.can.edit === false && asPm.changeOrder.can.void === true, `pm can ${JSON.stringify(asPm.changeOrder.can)}`);
  refused(await co("owner", { action: "approve", changeOrderId: first().ItemId }), "NOT_PENDING", "approve a rejected one");
  const v = await co("pm", { action: "revise", changeOrderId: first().ItemId });
  ok(v, "revise");
  expect(v.changeOrder.status === "draft" && v.changeOrder.revision === 1 && v.changeOrder.number === "CO-001" && v.changeOrder.ownerVisible === false, `revised ${JSON.stringify([v.changeOrder.status, v.changeOrder.revision])}`);
  expect(v.history.map((h) => h.action).join() === "created,edited,submitted,rejected,revised", `history ${v.history.map((h) => h.action).join()}`);
});

await test("approval moves the money once: ledger rows, approved changes on the lines, the budget's revised total", async () => {
  await co("pm", { action: "save", changeOrderId: first().ItemId, lines: [{ costCodeId: codeId("23 30 00"), description: "Ductwork re-route (2nd quote)", amount: "9800" }, { costCodeId: codeId("09 21 00"), amount: "-1500.50" }] });
  ok(await co("pm", { action: "submit", changeOrderId: first().ItemId }), "submit again");
  sent.length = 0;
  const r = await co("owner", { action: "approve", changeOrderId: first().ItemId, comment: "Approved per quote of 2 Dec" });
  ok(r, "approve");
  expect(r.changeOrder.status === "approved" && r.changeOrder.budgetState === "applied" && r.changeOrder.total === 8299.5, `approved ${JSON.stringify([r.changeOrder.status, r.changeOrder.budgetState, r.changeOrder.total])}`);
  const ledger = mine("BudgetLineChange");
  expect(ledger.length === 2 && ledger.every((x) => x.kind === "apply" && x.changeOrderNumber === "CO-001"), `ledger ${JSON.stringify(ledger)}`);
  const b = await bud("pm", { action: "get" });
  expect(b.budget.approvedChanges === 8299.5 && b.budget.pendingChanges === 0 && b.budget.revisedAmount === 8258299.5, `budget after approve ${JSON.stringify(b.budget)}`);
  const duct = b.lines.find((l) => l.costCode === "23 30 00");
  const gyp = b.lines.find((l) => l.costCode === "09 21 00");
  expect(duct.approvedChanges === 9800 && duct.revisedAmount === 9800 && gyp.approvedChanges === -1500.5 && gyp.pendingChanges === 0, `lines ${JSON.stringify([duct, gyp])}`);
  expect(r.impact.find((x) => x.costCode === "23 30 00").before === 0 && r.impact.find((x) => x.costCode === "23 30 00").after === 9800, `impact after approve ${JSON.stringify(r.impact)}`);
  expect(mailsTo("pm").length === 1 && mailsTo("pm")[0].data.Text.includes("added to the revised budget"), `pm told ${JSON.stringify(mailsTo("pm"))}`);
  // Applying again (a retried run) writes nothing twice.
  const again = await co("pm", { action: "retryApply", changeOrderId: first().ItemId });
  refused(again, "NOTHING_TO_RETRY", "retry when applied");
  expect(mine("BudgetLineChange").length === 2, "still two ledger rows");
  const o = await bud("owner", { action: "get" });
  expect(o.budget.approvedChanges === 8299.5 && o.divisions.find((d) => d.division === "23 HVAC").revisedAmount === 9800, `owner summary ${JSON.stringify(o.divisions)}`);
  expect(o.ownerOrders.length === 1 && o.ownerOrders[0].status === "approved", `owner orders ${JSON.stringify(o.ownerOrders)}`);
});

await test("an internal order: the PM may not approve what they submitted while another PM can; the other PM approves it and the budget moves", async () => {
  refused(await co("pm", { action: "save", clientRequestId: "req-2", title: "Move contingency to steel", type: "internal", lines: [{ costCodeId: codeId("05 12 00"), amount: 50000 }], approverUserId: "owner" }), "BAD_APPROVER", "owner on an internal order");
  const r = await co("pm", { action: "save", clientRequestId: "req-2", title: "Move contingency to steel", type: "internal", origin: "site", lines: [{ costCodeId: codeId("05 12 00"), amount: 50000 }], approverUserId: "pm" });
  ok(r, "create internal");
  expect(r.changeOrder.number === "CO-003", `numbered CO-003 ("Empty one" took CO-002), got ${r.changeOrder.number}`);
  refused(await co("pm", { action: "submit", changeOrderId: r.changeOrder.ItemId }), "SELF_APPROVAL", "self approval while pm2 exists");
  await co("pm", { action: "save", changeOrderId: r.changeOrder.ItemId, approverUserId: "pm2" });
  sent.length = 0;
  const s = await co("pm", { action: "submit", changeOrderId: r.changeOrder.ItemId });
  ok(s, "submit internal");
  expect(s.changeOrder.ownerVisible === false, "internal orders are never owner-visible");
  expect(bellsTo("pm2").length === 1 && mailsTo("pm2").length === 0, "pm2 has emails off: bell only");
  const o = await co("owner", { action: "list" });
  expect(o.changeOrders.length === 1, "owner does not see the internal order");
  const a = await co("pm2", { action: "approve", changeOrderId: r.changeOrder.ItemId });
  ok(a, "pm2 approves");
  expect(a.changeOrder.budgetState === "applied", "applied");
  const b = await bud("pm", { action: "get" });
  expect(b.budget.approvedChanges === 58299.5 && b.lines.find((l) => l.costCode === "05 12 00").approvedChanges === 50000, `budget ${JSON.stringify(b.budget)}`);
});

await test("the PM withdraws a pending order (the approver gets a bell, pending money leaves) and voids a draft", async () => {
  const r = await co("pm", { action: "save", clientRequestId: "req-3", title: "Extra lighting", type: "owner", lines: [{ costCodeId: codeId("26 50 00"), amount: 7000 }], approverUserId: "owner", submit: true });
  ok(r, "create and submit");
  expect(r.changeOrder.number === "CO-004" && r.changeOrder.status === "pending", `pending at once, got ${r.changeOrder.number} ${r.changeOrder.status}`);
  expect((await bud("pm", { action: "get" })).budget.pendingChanges === 7000, "pending on the budget");
  sent.length = 0;
  const w = await co("pm", { action: "withdraw", changeOrderId: r.changeOrder.ItemId });
  ok(w, "withdraw");
  expect(w.changeOrder.status === "draft" && w.changeOrder.ownerVisible === false && bellsTo("owner").length === 1 && mailsTo("owner").length === 0, "back to draft, owner bell only");
  expect((await bud("pm", { action: "get" })).budget.pendingChanges === 0, "pending gone");
  const v = await co("pm", { action: "void", changeOrderId: r.changeOrder.ItemId });
  ok(v, "void draft");
  expect(v.changeOrder.status === "void" && v.changeOrder.can.void === false, "void");
  refused(await co("pm", { action: "void", changeOrderId: r.changeOrder.ItemId }), "ALREADY_VOID", "void twice");
  refused(await co("owner", { action: "get", changeOrderId: r.changeOrder.ItemId }), "NOT_FOUND", "owner never saw it submitted for good");
});

await test("voiding an approved order needs a reason and takes its money back through a reversal (never a delete)", async () => {
  refused(await co("pm", { action: "void", changeOrderId: first().ItemId }), "REASON_REQUIRED", "no reason");
  const r = await co("pm", { action: "void", changeOrderId: first().ItemId, reason: "Scope dropped by the owner" });
  ok(r, "void approved");
  expect(r.changeOrder.status === "void" && r.changeOrder.budgetState === "reversed" && r.changeOrder.ownerVisible === true, `voided ${JSON.stringify([r.changeOrder.status, r.changeOrder.budgetState])}`);
  const ledger = mine("BudgetLineChange");
  expect(ledger.length === 5 && ledger.filter((x) => x.kind === "reversal").length === 2, `ledger ${ledger.map((x) => `${x.changeOrderNumber}:${x.kind}:${x.amount}`).join(" ")}`);
  const b = await bud("pm", { action: "get" });
  expect(b.budget.approvedChanges === 50000 && b.lines.find((l) => l.costCode === "23 30 00").approvedChanges === 0, `budget after reversal ${JSON.stringify(b.budget)}`);
  expect(mine("ChangeOrder").length === 4, `nothing deleted (${mine("ChangeOrder").length})`);
  const o = await co("owner", { action: "list" });
  expect(o.changeOrders.some((x) => x.number === "CO-001" && x.status === "void"), "the owner still sees the voided owner order");
});

await test("the locked budget can't be unlocked once change orders moved money", async () => {
  refused(await bud("pm", { action: "unlock", reason: "x" }), "HAS_CHANGES", "unlock with ledger");
});

await test("an archived project is read-only", async () => {
  refused(await co("pm", { action: "save", title: "X", lines: [] }, "p2"), "ARCHIVED", "create on archived");
  refused(await bud("pm", { action: "seedCostCodes" }, "p2"), "ARCHIVED", "seed on archived");
  ok(await co("pm", { action: "list" }, "p2"), "list archived");
});

await test("every row written belongs to the company; nothing of the other company was touched", async () => {
  for (const schema of ["CostCode", "Budget", "BudgetLine", "BudgetLineChange", "ChangeOrder", "ActivityEvent", "Sequence"]) {
    expect(rows(schema).filter((r) => r.tenantRole !== T && r.tenantRole !== "company-other").length === 0, `${schema} rows outside the company`);
  }
  expect(rows("ChangeOrder").find((r) => r.ItemId === "foreign-co").status === "pending", "foreign order untouched");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
