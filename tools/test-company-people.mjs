// Local test of the company-people Function's branding actions (Block B part 3): runs
// functions/company-people/index.js against the same in-memory fake of the Blocks token, Data
// Gateway and Storage endpoints as tools/test-reports.mjs, so who may change the logo, colour and
// footer line, and what is stored, is checked without touching any environment.
//   node tools/test-company-people.mjs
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

const { default: handler } = await import(pathToFileURL(join(here, "..", "functions", "company-people", "index.js")).href);

// ---------- seed: the company (relation self) with an admin and a staff member ----------
const T = "company-west";
rows("Company").push({ ItemId: "gc", tenantRole: T, name: "West Build GmbH", legalName: "West Build GmbH & Co. KG", vatId: "DE811", relation: "self", address: { street: "Speicherstr. 12", postalCode: "20457", city: "Hamburg" }, isVoided: false });
rows("Company").push({ ItemId: "old", tenantRole: T, name: "Old Self", relation: "self", isVoided: true });
rows("Company").push({ ItemId: "other", tenantRole: "company-other", name: "Other GmbH", relation: "self", brandColor: "#ff0000", isVoided: false });
rows("OrgMember").push({ ItemId: "m-admin", tenantRole: T, userId: "admin", displayName: "Anna Admin", firstName: "Anna", lastName: "Admin", email: "admin@test.example", companyId: "gc" });
rows("OrgMember").push({ ItemId: "m-staff", tenantRole: T, userId: "staff", displayName: "Sam Staff", firstName: "Sam", lastName: "Staff", email: "staff@test.example", companyId: "gc" });

const accounts = { admin: [T, "company-admin", "staff"], staff: [T, "staff"] };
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
const own = () => rows("Company").find((c) => c.ItemId === "gc");

console.log("company-people Function: branding");

await test("only a company admin reads or changes the branding", async () => {
  refused(await call("staff", { action: "branding" }), "NOT_ADMIN", "branding");
  refused(await call("staff", { action: "logoUploadLink", contentType: "image/png", sizeBytes: 100 }), "NOT_ADMIN", "logoUploadLink");
  refused(await call("staff", { action: "saveBranding", brandColor: "#123456" }), "NOT_ADMIN", "saveBranding");
});

await test("the branding read gives the live company and a footer built from its record", async () => {
  const r = await call("admin", { action: "branding" });
  ok(r, "branding");
  expect(r.company.ItemId === "gc" && r.company.name === "West Build GmbH", "the live self company, not the voided one");
  expect(r.company.legalName === "West Build GmbH & Co. KG" && r.company.vatId === "DE811", "legal name and VAT id");
  expect(r.company.brandColor === "" && r.company.logoUrl === "" && r.company.letterheadFooter === "", "nothing set yet");
  expect(r.defaultFooter === "West Build GmbH & Co. KG · Speicherstr. 12 · 20457 Hamburg · VAT DE811", `default footer: ${r.defaultFooter}`);
  expect(r.limits.logoBytes === 1024 * 1024 && r.limits.logoTypes.join() === "image/png,image/jpeg", "limits for the screen");
});

await test("a logo link: PNG or JPEG, 1 MB at most, stored as a Public file with a ticket", async () => {
  refused(await call("admin", { action: "logoUploadLink", contentType: "image/gif", sizeBytes: 100 }), "LOGO_TYPE", "gif");
  refused(await call("admin", { action: "logoUploadLink", contentType: "image/svg+xml", sizeBytes: 100 }), "LOGO_TYPE", "svg");
  refused(await call("admin", { action: "logoUploadLink", contentType: "image/png", sizeBytes: 0 }), "EMPTY_FILE", "empty");
  refused(await call("admin", { action: "logoUploadLink", contentType: "image/png", sizeBytes: 1024 * 1024 + 1 }), "LOGO_TOO_LARGE", "too large");
  const r = await call("admin", { action: "logoUploadLink", contentType: "image/PNG", sizeBytes: 5000 });
  ok(r, "png");
  expect(r.fileId && r.uploadUrl.startsWith("https://blob.test/Public/") && r.ticket, "link and ticket");
  const f = files.find((x) => x.fileId === r.fileId);
  expect(f.access === "Public" && f.name.startsWith("logo-gc") && f.name.endsWith(".png") && f.props.record === "branding", `stored as ${f.access} ${f.name}`);
});

await test("saving checks the colour and the logo ticket; nothing is written when refused", async () => {
  refused(await call("admin", { action: "saveBranding", brandColor: "blue" }), "BAD_COLOR", "colour word");
  refused(await call("admin", { action: "saveBranding", brandColor: "#12345" }), "BAD_COLOR", "short hex");
  const link = await call("admin", { action: "logoUploadLink", contentType: "image/png", sizeBytes: 5000 });
  refused(await call("admin", { action: "saveBranding", brandColor: "#123456", logo: { fileId: link.fileId, contentType: "image/png", sizeBytes: 5000, ticket: "forged" } }), "BAD_LOGO", "forged ticket");
  refused(await call("admin", { action: "saveBranding", brandColor: "#123456", logo: { fileId: link.fileId, contentType: "image/png", sizeBytes: 9999, ticket: link.ticket } }), "BAD_LOGO", "changed size");
  refused(await call("admin", { action: "saveBranding", brandColor: "#123456", logo: { fileId: "file-nope", contentType: "image/png", sizeBytes: 5000, ticket: link.ticket } }), "BAD_LOGO", "another file id");
  expect(own().brandColor === undefined && own().logoUrl === undefined, "nothing written");
});

await test("saving stores the colour, texts and the logo's permanent link (no signature)", async () => {
  const link = await call("admin", { action: "logoUploadLink", contentType: "image/jpeg", sizeBytes: 7000 });
  const r = await call("admin", {
    action: "saveBranding", legalName: "  West Build  GmbH ", vatId: "DE811", brandColor: "#1D4ED8", letterheadFooter: "West Build · Hamburg · HRB 1",
    logo: { fileId: link.fileId, contentType: "image/jpeg", sizeBytes: 7000, ticket: link.ticket }
  });
  ok(r, "save");
  expect(r.company.brandColor === "#1d4ed8" && r.company.legalName === "West Build GmbH" && r.company.letterheadFooter === "West Build · Hamburg · HRB 1", "answer carries the saved values");
  expect(r.company.logoFileId === link.fileId && r.company.logoUrl === `https://blob.test/Public/${link.fileId}/${files.find((f) => f.fileId === link.fileId).name}`, `logo link without the signature: ${r.company.logoUrl}`);
  const c = own();
  expect(c.brandColor === "#1d4ed8" && c.logoFileId === link.fileId && c.logoUrl === r.company.logoUrl && c.legalName === "West Build GmbH", "stored on the company");
  expect(rows("Company").find((x) => x.ItemId === "other").brandColor === "#ff0000", "another company untouched");
  const a = rows("ActivityEvent").find((e) => e.action === "brandingChanged");
  expect(a && a.recordId === "gc" && a.actorName === "Anna Admin" && a.summary === "Anna Admin changed the branding of West Build GmbH", "history line");
  const again = await call("admin", { action: "branding" });
  expect(again.company.logoUrl === r.company.logoUrl && again.company.brandColor === "#1d4ed8", "the read gives it back");
});

await test("saving without `logo` keeps the logo; `logo: null` removes it", async () => {
  const before = own().logoUrl;
  const kept = await call("admin", { action: "saveBranding", brandColor: "#1d4ed8", letterheadFooter: "" });
  ok(kept, "save without logo");
  expect(own().logoUrl === before && own().letterheadFooter === "", "logo kept, footer cleared");
  const removed = await call("admin", { action: "saveBranding", brandColor: "", logo: null });
  ok(removed, "remove");
  expect(own().logoUrl === "" && own().logoFileId === "" && own().brandColor === "", "logo and colour gone");
  expect(removed.defaultFooter === "West Build GmbH · Speicherstr. 12 · 20457 Hamburg · VAT DE811", `default footer follows the legal name: ${removed.defaultFooter}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
