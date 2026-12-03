// Local test of the reports Function: runs functions/reports/index.js against the same in-memory
// fake of the Blocks token, Data Gateway, Storage and logic endpoints as tools/test-punch.mjs, so
// who builds, opens, sends, receives and removes PDF reports is checked without touching any
// environment.
//   node tools/test-reports.mjs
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

const { default: handler } = await import(pathToFileURL(join(here, "..", "functions", "reports", "index.js")).href);

// ---------- seed: the GC with one person per role, two subcontractors, a designer, the owner ----------
const T = "company-west";
const P = "p1";
rows("Project").push({ ItemId: P, tenantRole: T, number: "PRJ-001", name: "Tank Farm", status: "active", timezone: "Europe/Berlin", address: { street: "Hafenstr. 1", postalCode: "20457", city: "Hamburg" } });
rows("Project").push({ ItemId: "p2", tenantRole: T, number: "PRJ-002", name: "Old", status: "archived", timezone: "Europe/Berlin" });
rows("Company").push({ ItemId: "gc", tenantRole: T, name: "West Build GmbH", legalName: "West Build GmbH & Co. KG", vatId: "DE811", relation: "self", address: { street: "Speicherstr. 12", postalCode: "20457", city: "Hamburg" }, brandColor: "#1d4ed8", logoUrl: "https://blob.test/Public/logo.png" });
rows("Company").push({ ItemId: "sub-co", tenantRole: T, name: "Dry Walls Ltd", relation: "sub" });
const people = {
  pm: { role: "project-manager", account: "staff", company: "gc", companyName: "West Build", relation: "self" },
  supt: { role: "superintendent", account: "staff", company: "gc", companyName: "West Build", relation: "self" },
  dc: { role: "document-controller", account: "staff", company: "gc", companyName: "West Build", relation: "self" },
  sub: { role: "field-user", account: "external", company: "sub-co", companyName: "Dry Walls Ltd", relation: "sub" },
  other: { role: "field-user", account: "external", company: "paint-co", companyName: "Paint & Co", relation: "sub" },
  design: { role: "design-reviewer", account: "external", company: "design-co", companyName: "Arch Studio", relation: "design" },
  owner: { role: "owner-viewer", account: "external", company: "owner-co", companyName: "Owner AG", relation: "owner" },
  stranger: { role: null, account: "staff", company: "gc" }
};
for (const [userId, p] of Object.entries(people)) {
  if (!p.role) continue;
  for (const projectId of [P, "p2"]) {
    rows("ProjectMember").push({
      ItemId: `${projectId}-${userId}`, tenantRole: T, projectId, userId, displayName: userId.toUpperCase(), email: `${userId}@test.example`,
      companyId: p.company, companyName: p.companyName, companyRelation: p.relation, trade: "", role: p.role, status: "active", joinedAt: "2026-01-01"
    });
  }
}
// Another company's report with the same project id: never seen.
rows("Report").push({ ItemId: "foreign", tenantRole: "company-other", projectId: P, kind: "punch", title: "Not yours", fileId: "f-x", createdByUserId: "pm", sentToUserIds: [], isVoided: false });
rows("NotificationPreference").push({ ItemId: "pref-dc", tenantRole: T, userId: "dc", emailEnabled: false });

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
const bellsTo = (u) => sent.filter((x) => x.type === "bell" && x.userIds.includes(u));
const mailsTo = (u) => sent.filter((x) => x.type === "mail" && x.to.includes(`${u}@test.example`));

// Builds a report as `user`: upload link, (the PUT is the browser's), save with the signed facts.
async function build(user, { kind = "punch", title = "Punch list by trade", subtitle = "4 open items", companyId = "", filters = { status: "active" }, sizeBytes = 120_000, pages = 2, rowCount = 4 } = {}) {
  const up = await call(user, { action: "uploadLink", fileName: "PRJ-001-punch-list.pdf", sizeBytes });
  ok(up, "uploadLink");
  const { uploadUrl: _u, thumbnailUploadUrl: _t, ...file } = up.upload;
  const saved = await call(user, { action: "save", kind, title, subtitle, filters, companyId, pages, rowCount, file });
  ok(saved, "save");
  return saved.report;
}

console.log("reports Function");

await test("a stranger to the project is refused", async () => {
  refused(await call("stranger", { action: "list" }), "NOT_ON_PROJECT", "list");
});

await test("the list carries the letterhead from the company and the project", async () => {
  const r = await call("pm", { action: "list" });
  ok(r, "list");
  expect(r.letterhead.companyName === "West Build GmbH", `company name ${r.letterhead.companyName}`);
  expect(r.letterhead.companyAddress === "Speicherstr. 12 · 20457 Hamburg", `company address ${r.letterhead.companyAddress}`);
  expect(r.letterhead.projectNumber === "PRJ-001" && r.letterhead.projectAddress === "Hafenstr. 1 · 20457 Hamburg", "project line");
  expect(r.letterhead.logoUrl === "https://blob.test/Public/logo.png", `logo ${r.letterhead.logoUrl}`);
  expect(r.letterhead.footer === "West Build GmbH & Co. KG · Speicherstr. 12 · 20457 Hamburg · VAT DE811", `footer built from the record: ${r.letterhead.footer}`);
  expect(r.can.build === true && r.can.send === true && r.can.seesAll === true, "pm can build, send, sees all");
  expect(r.reports.length === 0, "another company's report is never listed");
  expect(!r.people.some((p) => p.userId === "pm"), "the caller is not in the recipient list");
  expect(r.people.find((p) => p.userId === "owner").receivesAll === true && r.people.find((p) => p.userId === "sub").receivesAll === false, "receivesAll flags");
});

await test("an upload link needs a PDF under 25 MB", async () => {
  refused(await call("pm", { action: "uploadLink", fileName: "list.xlsx", sizeBytes: 100 }), "BAD_FILE", "xlsx");
  refused(await call("pm", { action: "uploadLink", fileName: "list.pdf", sizeBytes: 0 }), "EMPTY_FILE", "empty");
  refused(await call("pm", { action: "uploadLink", fileName: "list.pdf", sizeBytes: 26 * 1024 * 1024 }), "FILE_TOO_LARGE", "too large");
  const up = await call("pm", { action: "uploadLink", fileName: "list.pdf", sizeBytes: 100 });
  ok(up, "ok");
  expect(up.upload.uploadUrl && up.upload.ticket && up.upload.contentType === "application/pdf", "link, ticket and type");
  expect(files.at(-1).access === "Private" && files.at(-1).props.record === "report", "a private file tagged as a report");
});

let built;
await test("the PM builds a report: saved with the signed facts, with a history line", async () => {
  built = await build("pm");
  expect(built.kind === "punch" && built.title === "Punch list by trade" && built.rowCount === 4 && built.pages === 2, "fields kept");
  expect(built.filters.status === "active", "filters kept as an object");
  expect(built.createdByName === "PM" && built.sentToUserIds.length === 0, "builder, nobody sent");
  const ev = mine("ActivityEvent").find((e) => e.recordId === built.ItemId);
  expect(ev && ev.action === "built" && ev.recordType === "report", "history line");
});

await test("a tampered ticket, a wrong kind or a company off the team are refused", async () => {
  const up = await call("pm", { action: "uploadLink", fileName: "list.pdf", sizeBytes: 100 });
  const { uploadUrl: _u, ...file } = up.upload;
  refused(await call("pm", { action: "save", kind: "punch", title: "x", file: { ...file, sizeBytes: 999 } }), "BAD_FILE_TICKET", "size changed");
  refused(await call("pm", { action: "save", kind: "budget", title: "x", file }), "BAD_KIND", "kind");
  refused(await call("pm", { action: "save", kind: "punch", title: "x", companyId: "nobody-co", file }), "BAD_COMPANY", "company");
});

await test("a subcontractor can build from their own view, but sees nobody else's reports", async () => {
  const own = await build("sub", { subtitle: "my items", companyId: "sub-co" });
  expect(own.companyId === "sub-co" && own.companyName === "Dry Walls Ltd", "company kept");
  const r = await call("sub", { action: "list" });
  ok(r, "list");
  expect(r.reports.length === 1 && r.reports[0].ItemId === own.ItemId, `sub sees only their own (${r.reports.length})`);
  expect(r.can.send === false, "a subcontractor can't send");
  refused(await call("sub", { action: "link", reportId: built.ItemId }), "NOT_FOUND", "link to the PM's report");
  refused(await call("sub", { action: "send", reportId: own.ItemId, userIds: ["pm"] }), "NOT_ALLOWED", "send");
});

await test("the builder and the PM get a download link; the superintendent not until it is sent", async () => {
  const r = await call("pm", { action: "link", reportId: built.ItemId });
  ok(r, "pm link");
  expect(/^https:\/\/blob\.test\//.test(r.url) && r.expiresAt, "a link and its expiry");
  refused(await call("supt", { action: "link", reportId: built.ItemId }), "NOT_FOUND", "supt before send");
});

await test("sending to someone who can't hold the whole report is refused by name", async () => {
  const r = await call("pm", { action: "send", reportId: built.ItemId, userIds: ["owner", "sub"] });
  refused(r, "RECIPIENT_NOT_ALLOWED", "sub on an unfiltered report");
  expect(r.error.startsWith("SUB can't receive Punch list by trade"), `message: ${r.error}`);
  refused(await call("pm", { action: "send", reportId: built.ItemId, userIds: ["design"] }), "RECIPIENT_NOT_ALLOWED", "designer");
  refused(await call("pm", { action: "send", reportId: built.ItemId, userIds: [] }), "NO_RECIPIENTS", "nobody");
  refused(await call("pm", { action: "send", reportId: built.ItemId, userIds: ["pm"] }), "NO_RECIPIENTS", "only myself");
  expect(sent.length === 0, "nothing was sent");
});

await test("the PM sends it to the owner, the superintendent and the DC: bell to all, email to those with emails on", async () => {
  sent.length = 0;
  const r = await call("pm", { action: "send", reportId: built.ItemId, userIds: ["owner", "supt", "dc"], note: "For Thursday's walk" });
  ok(r, "send");
  expect(r.sentTo === 3 && r.notified.bell === 3 && r.notified.email === 2 && r.notified.failed.length === 0, `notified ${JSON.stringify(r.notified)}`);
  expect(r.report.sentToUserIds.join() === "owner,supt,dc" && r.report.sentToNames === "OWNER, SUPT, DC" && r.report.sentAt, "sent-to kept");
  const bell = bellsTo("owner")[0];
  expect(bell && bell.payload.kind === "report.sent" && bell.payload.title === "PM sent you Punch list by trade", `bell ${JSON.stringify(bell?.payload)}`);
  expect(bell.payload.body === "4 open items · “For Thursday's walk”", `bell body ${bell.payload.body}`);
  expect(bell.payload.link === `/reports?open=${built.ItemId}&project=p1`, `link ${bell.payload.link}`);
  const mail = mailsTo("owner")[0];
  expect(mail.data.BrandName === "West Build GmbH" && mail.data.BrandColor === "#1d4ed8", `email carries the company's name and colour: ${mail.data.BrandName} ${mail.data.BrandColor}`);
  expect(mail.data.LogoUrl === "https://blob.test/Public/logo.png" && mail.data.LogoHeight === "32" && mail.data.LogoGap === "10", `email header shows the logo: ${JSON.stringify(mail.data.LogoUrl)}`);
  expect(Object.values(mail.data).every((v) => !/[<>]/.test(String(v))), "no HTML in any placeholder (Mail escapes them as text)");
  expect(mail.data.FooterLine === "West Build GmbH & Co. KG · Speicherstr. 12 · 20457 Hamburg · VAT DE811", `email footer line, plain text: ${mail.data.FooterLine}`);
  expect(mail && mail.subject === "[PRJ-001] PM sent you Punch list by trade" && mail.data.ButtonLabel === "Open the report", `mail ${JSON.stringify(mail)}`);
  expect(mail.data.ButtonUrl.endsWith(bell.payload.link), "button opens the report");
  expect(mailsTo("dc").length === 0 && bellsTo("dc").length === 1, "DC has emails off: bell only");
  expect(mailsTo("pm").length === 0 && bellsTo("pm").length === 0, "the sender hears nothing");
});

await test("after sending, the owner lists and opens it; a second send adds people and keeps the first", async () => {
  const r = await call("owner", { action: "list" });
  ok(r, "owner list");
  expect(r.reports.length === 1 && r.reports[0].ItemId === built.ItemId, "owner sees it");
  expect(r.can.send === false && r.can.build === true, "owner builds, never sends");
  ok(await call("owner", { action: "link", reportId: built.ItemId }), "owner link");
  ok(await call("supt", { action: "link", reportId: built.ItemId }), "supt link");
  sent.length = 0;
  const again = await call("supt", { action: "send", reportId: built.ItemId, userIds: ["owner", "dc"] });
  ok(again, "supt sends (report.send)");
  expect(again.report.sentToUserIds.join() === "owner,supt,dc", `union ${again.report.sentToUserIds.join()}`);
  expect(bellsTo("owner").length === 1 && bellsTo("dc").length === 1, "told again");
});

await test("a report filtered to one company can go to that company's people, not to another's", async () => {
  const filtered = await build("supt", { title: "Punch list: Dry Walls Ltd", subtitle: "3 open items · Dry Walls Ltd", companyId: "sub-co" });
  refused(await call("supt", { action: "send", reportId: filtered.ItemId, userIds: ["other"] }), "RECIPIENT_NOT_ALLOWED", "other company");
  sent.length = 0;
  const r = await call("supt", { action: "send", reportId: filtered.ItemId, userIds: ["sub"], note: "" });
  ok(r, "send to sub");
  expect(mailsTo("sub").length === 1 && bellsTo("sub")[0].payload.body === "3 open items · Dry Walls Ltd", "sub told without a note");
  const list = await call("sub", { action: "list" });
  expect(list.reports.some((x) => x.ItemId === filtered.ItemId), "sub now sees it");
  ok(await call("sub", { action: "link", reportId: filtered.ItemId }), "sub link");
});

await test("the PM sees every report; the DC only what was sent to them", async () => {
  const pm = await call("pm", { action: "list" });
  expect(pm.reports.length === 3, `pm sees ${pm.reports.length}`);
  const dc = await call("dc", { action: "list" });
  expect(dc.reports.length === 1 && dc.reports[0].ItemId === built.ItemId, `dc sees ${dc.reports.length}`);
});

await test("the builder or the PM removes a report; others can't; it leaves every list", async () => {
  const own = (await call("sub", { action: "list" })).reports.find((x) => x.createdByUserId === "sub");
  refused(await call("pm", { action: "remove", reportId: "nope" }), "NOT_FOUND", "unknown");
  ok(await call("sub", { action: "remove", reportId: own.ItemId }), "sub removes their own");
  const sentOne = (await call("supt", { action: "list" })).reports.find((x) => x.createdByUserId === "supt");
  refused(await call("dc", { action: "remove", reportId: sentOne.ItemId }), "NOT_FOUND", "dc never saw it");
  refused(await call("sub", { action: "remove", reportId: sentOne.ItemId }), "NOT_ALLOWED", "a recipient can't remove");
  ok(await call("pm", { action: "remove", reportId: sentOne.ItemId }), "pm removes any");
  expect((await call("pm", { action: "list" })).reports.length === 1, "one left");
  expect(mine("Report").every((x) => x.ItemId === "foreign" || typeof x.isVoided === "boolean"), "voided, not deleted");
});

await test("an archived project is read-only", async () => {
  ok(await call("pm", { action: "list" }, "p2"), "list");
  refused(await call("pm", { action: "uploadLink", fileName: "a.pdf", sizeBytes: 10 }, "p2"), "ARCHIVED", "upload");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
