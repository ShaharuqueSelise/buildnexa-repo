// Local test of Inspections Part 5 across three Functions on one in-memory store: photos on an
// inspection line (functions/photos add with link { type: "inspection" }, functions/inspections
// removePhoto and the detail's links) and "make punch item" from a failed line (functions/punch
// create with inspection: { inspectionId, lineId }). Same fake token, Data Gateway and Storage as
// tools/test-inspections.mjs and tools/test-photos.mjs.
//   node tools/test-inspection-flow.mjs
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
const files = [];
let bellDown = false;
globalThis.fetch = async (url, init) => {
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).includes("/oidc/token")) return json({ access_token: "test-token" });
  if (String(url).includes("/proxy/gateway/")) return fakeProxy(String(url));
  // Storage: every file the service asks for gets an id and a fake upload link.
  if (String(url).includes("/data/v4/files/get-pre-signed-url-for-upload")) {
    const fileId = `file-${randomUUID().slice(0, 8)}`;
    files.push(fileId);
    return json({ isSuccess: true, data: { fileId, uploadUrl: `https://blob.test/${fileId}?sig=x` } });
  }
  if (String(url).includes("/data/v4/files/get-files")) {
    const b = JSON.parse(init.body);
    return json({ isSuccess: true, data: b.FileIds.filter((id) => files.includes(id)).map((id) => ({ fileId: id, url: `https://blob.test/${id}?read=1` })) });
  }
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
const load = async (name) => (await import(pathToFileURL(join(here, "..", "functions", name, "index.js")).href)).default;
const fns = { inspections: await load("inspections"), photos: await load("photos"), punch: await load("punch") };

const T = "company-west";
const P = "p1";
const settings = {
  places: [
    { code: "A", name: "Building A", level: 1, parentCode: "", sortOrder: 1 },
    { code: "A.L2", name: "Level 2", level: 2, parentCode: "A", sortOrder: 2 }
  ],
  inspectionTemplates: [
    { id: "tpl-dry", name: "Pre-drywall", items: ["# Electrical", "Boxes fixed", "Cables labelled", "# Plumbing", "Pipes pressure tested"] }
  ]
};
rows("Project").push({ ItemId: P, tenantRole: T, number: "PRJ-001", name: "Tank Farm", status: "active", timezone: "Europe/Berlin", settings });
const people = {
  pm: { role: "project-manager", account: "staff", company: "gc", companyName: "West Build" },
  supt: { role: "superintendent", account: "staff", company: "gc", companyName: "West Build" },
  dc: { role: "document-controller", account: "staff", company: "gc", companyName: "West Build" },
  sub: { role: "field-user", account: "external", company: "sub-co", companyName: "Dry Walls Ltd", trade: "Drywall" },
  other: { role: "field-user", account: "external", company: "paint-co", companyName: "Paint & Co", trade: "Painting" },
  design: { role: "design-reviewer", account: "external", company: "design-co", companyName: "Arch Studio" },
  owner: { role: "owner-viewer", account: "external", company: "owner-co", companyName: "Owner AG" }
};
for (const [userId, p] of Object.entries(people)) {
  rows("ProjectMember").push({
    ItemId: `${P}-${userId}`, tenantRole: T, projectId: P, userId, displayName: userId.toUpperCase(), email: `${userId}@test.example`,
    companyId: p.company, companyName: p.companyName, companyRelation: p.company === "gc" ? "self" : "sub",
    trade: p.trade ?? "", role: p.role, status: "active", joinedAt: "2026-01-01"
  });
}

const call = (fn, user, body) =>
  fns[fn]({ method: "POST", body: { projectId: P, ...body } }, {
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

// A photo the way the browser adds one: upload links, the PUTs skipped, then add with the link.
async function addPhotos(user, count, link) {
  const list = Array.from({ length: count }, (_, i) => ({ name: `p${i}.jpg`, contentType: "image/jpeg", sizeBytes: 3_000_000, preview: { contentType: "image/jpeg", sizeBytes: 400_000 }, thumb: { contentType: "image/jpeg", sizeBytes: 30_000 } }));
  const links = await call("photos", user, { action: "uploadLinks", files: list });
  if (!links.ok) return links;
  const photos = links.uploads.map(({ uploadUrl: _u, previewUploadUrl: _p, thumbUploadUrl: _t, ...a }) => ({ ...a, takenAt: "2026-12-13T09:15:00Z", width: 4032, height: 3024 }));
  return call("photos", user, { action: "add", photos, link });
}

console.log("inspections Part 5: photos on lines, punch items from failed lines");
let insp;
const get = async (user = "supt") => call("inspections", user, { action: "get", inspectionId: insp.id });

await test("setup: the superintendent starts one at Level 2 for Dry Walls", async () => {
  const r = await call("inspections", "supt", { action: "create", clientRequestId: "c1", templateId: "tpl-dry", placeCode: "A.L2", companyId: "sub-co" });
  ok(r, "create");
  insp = r.inspection;
  expect(r.can.photos && r.can.punch, "supt may add photos and make punch items");
  expect(r.photos && Object.keys(r.photos).length === 0 && Object.keys(r.punch).length === 0, "empty maps");
});

await test("a photo on a line: saved in the gallery, its id on the line, a link in the detail, history", async () => {
  const line = insp.lines.find((l) => l.text === "Boxes fixed");
  const r = await addPhotos("supt", 2, { type: "inspection", id: insp.id, lineId: line.id });
  ok(r, "add");
  const d = await get();
  const after = lineOf(d, "Boxes fixed");
  expect(after.photoIds.length === 2, `photo ids ${after.photoIds.length}`);
  expect(after.photoIds.every((id) => d.photos[id]?.thumb.startsWith("https://blob.test/")), "links");
  const p = mine("Photo").find((x) => x.ItemId === after.photoIds[0]);
  expect(p.linkedRecordType === "inspection" && p.linkedRecordId === insp.id && p.linkedRecordNumber === "INS-001", "photo link");
  expect(events(insp.id).includes("photoAdded"), "history");
  expect(d.inspection.version === insp.version + 1, "one version bump");
});

await test("who may add one, and the limits", async () => {
  const line = insp.lines.find((l) => l.text === "Boxes fixed");
  refused(await addPhotos("dc", 1, { type: "inspection", id: insp.id, lineId: line.id }), "NOT_ALLOWED", "DC");
  refused(await addPhotos("sub", 1, { type: "inspection", id: insp.id, lineId: line.id }), "NOT_ALLOWED", "sub");
  refused(await addPhotos("supt", 1, { type: "inspection", id: insp.id, lineId: "nope" }), "NOT_FOUND", "line");
  refused(await addPhotos("supt", 1, { type: "inspection", id: "nope", lineId: line.id }), "NOT_FOUND", "inspection");
  refused(await addPhotos("supt", 9, { type: "inspection", id: insp.id, lineId: line.id }), "TOO_MANY_FILES", "11 on a line");
});

await test("the gallery follows the inspection's rules", async () => {
  const seen = async (user) => {
    const r = await call("photos", user, { action: "list" });
    return r.ok ? r.photos.filter((p) => p.link?.type === "inspection").length : -1;
  };
  expect(await seen("pm") === 2, "pm");
  expect(await seen("dc") === 2, "dc");
  expect(await seen("sub") === 2, "own company");
  expect(await seen("other") === 0, "other company");
  expect(await seen("design") === 0, "designer");
  expect(await seen("owner") === 0, "owner while open");
});

await test("taking a photo off a line keeps it in the gallery", async () => {
  const before = lineOf(await get(), "Boxes fixed");
  refused(await call("inspections", "dc", { action: "removePhoto", inspectionId: insp.id, lineId: before.id, photoId: before.photoIds[1] }), "NOT_ALLOWED", "DC");
  const r = await call("inspections", "supt", { action: "removePhoto", inspectionId: insp.id, lineId: before.id, photoId: before.photoIds[1] });
  ok(r, "remove");
  expect(lineOf(r, "Boxes fixed").photoIds.join() === before.photoIds[0], "one left");
  expect(mine("Photo").some((p) => p.ItemId === before.photoIds[1] && !p.isVoided), "still in the gallery");
  expect(events(insp.id).includes("photoRemoved"), "history");
});

let item;
await test("a punch item from a failed line: defaults from the line and inspection, photos move over", async () => {
  const d = await get();
  const boxes = lineOf(d, "Boxes fixed");
  const cables = lineOf(d, "Cables labelled");
  ok(await call("inspections", "supt", { action: "answer", inspectionId: insp.id, answers: [{ lineId: boxes.id, result: "fail", note: "Box at C3 loose" }, { lineId: cables.id, result: "pass" }] }), "answer");
  refused(await call("punch", "supt", { action: "create", clientRequestId: "x0", inspection: { inspectionId: insp.id, lineId: cables.id } }), "NOT_FAILED", "a passed line");
  refused(await call("punch", "sub", { action: "create", clientRequestId: "x1", inspection: { inspectionId: insp.id, lineId: boxes.id } }), "NOT_ALLOWED", "sub");
  const r = await call("punch", "supt", { action: "create", clientRequestId: "x2", inspection: { inspectionId: insp.id, lineId: boxes.id } });
  ok(r, "create");
  item = r.item;
  expect(item.title === "Boxes fixed" && item.placeCode === "A.L2" && item.assigneeCompanyId === "sub-co", `defaults ${item.title} ${item.placeCode} ${item.assigneeCompanyId}`);
  expect(item.description.includes("Box at C3 loose") && item.inspectionNumber === "INS-001" && item.inspectionLineId === boxes.id, "from the line");
  expect(!item.photoMissing && item.beforePhotos === 1, `before photos ${item.beforePhotos}`);
  const photo = mine("Photo").find((p) => p.ItemId === boxes.photoIds[0]);
  expect(photo.linkedRecordType === "punchItem" && photo.linkedRecordId === item.ItemId && photo.linkRole === "before", "photo moved");
  const after = await get();
  expect(lineOf(after, "Boxes fixed").punchItemId === item.ItemId, "line points to the item");
  expect(after.punch[item.ItemId]?.number === item.number && after.punch[item.ItemId]?.status === "open", "punch map");
  expect(after.photos[boxes.photoIds[0]]?.thumb, "the photo still shows on the line");
  expect(events(insp.id).includes("punchCreated"), "inspection history");
  expect(mine("ActivityEvent").some((e) => e.recordId === item.ItemId && /from INS-001/.test(e.summary)), "item history");
});

await test("once per line; a retry returns the same item", async () => {
  const boxes = lineOf(await get(), "Boxes fixed");
  const again = await call("punch", "supt", { action: "create", clientRequestId: "x2", inspection: { inspectionId: insp.id, lineId: boxes.id } });
  expect(again.ok && again.created === false && again.item.ItemId === item.ItemId, "retry");
  refused(await call("punch", "pm", { action: "create", clientRequestId: "x3", inspection: { inspectionId: insp.id, lineId: boxes.id } }), "ALREADY_PUNCHED", "twice");
  expect(mine("PunchItem").length === 1, "one item");
});

await test("the subcontractor sees the item, its moved photo, and the inspection's photo links", async () => {
  const r = await call("punch", "sub", { action: "get", itemId: item.ItemId });
  ok(r, "sub get item");
  expect(r.photos?.before?.length === 1 || r.item.beforePhotos === 1, "before photo visible");
  const d = await get("sub");
  ok(d, "sub get inspection");
  expect(Object.keys(d.photos).length === 1 && d.punch[item.ItemId], "maps for the sub");
});

await test("signed off: no more photos, but failed lines can still become punch items", async () => {
  const d = await get();
  const pipes = lineOf(d, "Pipes pressure tested");
  ok(await call("inspections", "supt", { action: "answer", inspectionId: insp.id, answers: [{ lineId: pipes.id, result: "fail", note: "Drops 0.3 bar" }] }), "fail pipes");
  ok(await call("inspections", "supt", { action: "signOff", inspectionId: insp.id }), "sign off");
  const s = await get();
  expect(!s.can.photos && s.can.punch, "abilities after sign off");
  refused(await addPhotos("supt", 1, { type: "inspection", id: insp.id, lineId: pipes.id }), "SIGNED_OFF", "photo after sign off");
  const r = await call("punch", "supt", { action: "create", clientRequestId: "x4", inspection: { inspectionId: insp.id, lineId: pipes.id }, title: "Pipe test failed again", assigneeCompanyId: "paint-co" });
  ok(r, "punch after sign off");
  expect(r.item.title === "Pipe test failed again" && r.item.assigneeCompanyId === "paint-co" && r.item.beforePhotos === 0, "the caller's values win");
});

await test("a place or a location is needed; a void inspection makes none", async () => {
  const c = await call("inspections", "supt", { action: "create", clientRequestId: "c2", title: "Stair rails", lines: [{ text: "Rails fixed" }], companyId: "sub-co" });
  ok(c, "create without place");
  const line = c.inspection.lines[0];
  ok(await call("inspections", "supt", { action: "answer", inspectionId: c.inspection.id, answers: [{ lineId: line.id, result: "fail", note: "Loose" }] }), "fail");
  refused(await call("punch", "supt", { action: "create", clientRequestId: "x5", inspection: { inspectionId: c.inspection.id, lineId: line.id } }), "BAD_LOCATION", "no place");
  ok(await call("punch", "supt", { action: "create", clientRequestId: "x6", inspection: { inspectionId: c.inspection.id, lineId: line.id }, location: "Stair 2" }), "with a location");
  const v = await call("inspections", "supt", { action: "create", clientRequestId: "c3", title: "Roof edge", lines: [{ text: "Guard rail" }], location: "Roof" });
  const vl = v.inspection.lines[0];
  ok(await call("inspections", "supt", { action: "answer", inspectionId: v.inspection.id, answers: [{ lineId: vl.id, result: "fail", note: "Missing" }] }), "fail");
  ok(await call("inspections", "pm", { action: "void", inspectionId: v.inspection.id, reason: "Duplicate" }), "void");
  refused(await call("punch", "supt", { action: "create", clientRequestId: "x7", inspection: { inspectionId: v.inspection.id, lineId: vl.id }, assigneeCompanyId: "sub-co" }), "VOIDED", "void inspection");
});

await test("a plain punch item still needs a photo or a pin", async () => {
  refused(await call("punch", "supt", { action: "create", clientRequestId: "x8", title: "Scratch on door", assigneeCompanyId: "sub-co", location: "Hall" }), "PHOTO_OR_PIN", "plain");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
