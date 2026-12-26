// Local test of the meetings Function (docs/R2_MEETINGS_PLAN.md): runs functions/meetings/index.js
// against the same in-memory fake of the Blocks token and Data Gateway as tools/test-inspections.mjs,
// so who writes, issues and sees minutes, how actions become tasks, and who gets a bell and an
// email, is checked without touching any environment.
//   node tools/test-meetings.mjs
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
const storedFiles = [];
let bellDown = false;
globalThis.fetch = async (url, init) => {
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).includes("/oidc/token")) return json({ access_token: "test-token" });
  if (String(url).includes("/proxy/gateway/")) return fakeProxy(String(url));
  // Storage (files of the minutes): an id and a fake link per file.
  if (String(url).includes("/data/v4/files/get-pre-signed-url-for-upload")) {
    const fileId = `file-${Math.random().toString(36).slice(2, 10)}`;
    storedFiles.push(fileId);
    return json({ isSuccess: true, data: { fileId, uploadUrl: `https://blob.test/${fileId}?sig=x` } });
  }
  if (String(url).includes("/data/v4/files/get-files")) {
    const b = JSON.parse(init.body);
    return json({ isSuccess: true, data: b.FileIds.filter((id) => storedFiles.includes(id)).map((id) => ({ fileId: id, url: `https://blob.test/${id}?read=1` })) });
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
const { default: handler } = await import(pathToFileURL(join(here, "..", "functions", "meetings", "index.js")).href);

// ---------- seed: the GC with one person per role, two subcontractor people, design and owner ----------
const T = "company-west";
const P = "p1";
rows("Project").push({ ItemId: P, tenantRole: T, number: "PRJ-001", name: "Tank Farm", status: "active", timezone: "Europe/Berlin" });
rows("Project").push({ ItemId: "p2", tenantRole: T, number: "PRJ-002", name: "Old", status: "archived", timezone: "Europe/Berlin" });
const people = {
  pm: { role: "project-manager", account: "staff", company: "gc", companyName: "West Build" },
  supt: { role: "superintendent", account: "staff", company: "gc", companyName: "West Build" },
  dc: { role: "document-controller", account: "staff", company: "gc", companyName: "West Build" },
  sub: { role: "field-user", account: "external", company: "sub-co", companyName: "Dry Walls Ltd" },
  sub2: { role: "field-user", account: "external", company: "sub-co", companyName: "Dry Walls Ltd" },
  other: { role: "field-user", account: "external", company: "paint-co", companyName: "Paint & Co" },
  design: { role: "design-reviewer", account: "external", company: "design-co", companyName: "Arch Studio" },
  owner: { role: "owner-viewer", account: "external", company: "owner-co", companyName: "Owner AG" },
  stranger: { role: null, account: "staff", company: "gc" }
};
for (const [userId, p] of Object.entries(people)) {
  if (!p.role) continue;
  for (const projectId of [P, "p2"]) {
    rows("ProjectMember").push({
      ItemId: `${projectId}-${userId}`, tenantRole: T, projectId, userId, displayName: userId.toUpperCase(), email: `${userId}@test.example`,
      companyId: p.company, companyName: p.companyName, companyRelation: p.company === "gc" ? "self" : "sub", role: p.role, status: "active", joinedAt: "2026-01-01"
    });
  }
}
// Someone who left the project, and the owner has email turned off.
rows("ProjectMember").push({ ItemId: "p1-gone", tenantRole: T, projectId: P, userId: "gone", displayName: "GONE", email: "gone@test.example", companyId: "gc", companyName: "West Build", companyRelation: "self", role: "superintendent", status: "removed" });
rows("NotificationPreference").push({ ItemId: "pref-owner", tenantRole: T, userId: "owner", emailEnabled: false });
// Another company's records on the same project id: never seen.
rows("Meeting").push({ ItemId: "foreign", tenantRole: "company-other", projectId: P, number: "MTG-900", title: "Not yours", status: "issued", attendees: [{ userId: "sub" }], actions: [] });
rows("Task").push({ ItemId: "foreign-task", tenantRole: "company-other", projectId: P, number: "TSK-900", title: "Not yours", status: "open", assigneeUserId: "sub" });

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
const bells = (kind) => sent.filter((x) => x.type === "bell" && x.payload.kind === kind);
const mails = () => sent.filter((x) => x.type === "mail");
const mailedTo = () => mails().map((x) => x.to[0].split("@")[0]).sort().join(",");
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

console.log("meetings Function");
const draft = {
  action: "save",
  clientRequestId: "m1",
  title: "Weekly site meeting 12",
  heldOn: "2026-12-18",
  location: "Site office",
  attendeeUserIds: ["pm", "supt", "sub", "design", "owner"],
  guests: "Mr Hahn (fire inspector)",
  notesB64: b64("Client: Western Refinery GmbH. Doors on level 2 late; Ines to send the detail."),
  summary: "Doors on level 2 are late. Fire stopping to be inspected next week.",
  decisions: ["Level 2 doors move to week 2", "  "],
  actions: [
    { id: "a1", title: "Send the revised door detail", ownerUserId: "design", dueDate: "2026-12-23", source: "Ines to send the detail" },
    { id: "a2", title: "Order the fire doors", ownerUserId: "sub", dueDate: "2026-12-29" },
    { id: "a3", title: "Book the fire inspection", ownerUserId: "sub" },
    { id: "a4", title: "Update the lookahead", ownerUserId: "pm", dueDate: "2026-12-22" }
  ],
  openQuestions: ["Who pays for the temporary doors?"],
  aiDrafted: true
};
let m1;

await test("people off the team get nothing; everyone on it can open the list", async () => {
  refused(await call("stranger", { action: "list" }), "NOT_ON_PROJECT", "not on the team");
  for (const u of ["pm", "supt", "dc", "sub", "design", "owner"]) {
    const r = await call(u, { action: "list" });
    ok(r, u);
    expect(r.meetings.length === 0 && r.tasks.length === 0, `${u}: empty, never another company's`);
    expect(r.can.run === ["pm", "supt", "dc"].includes(u) && r.can.createTask === ["pm", "supt", "dc"].includes(u), `${u}: ${JSON.stringify(r.can)}`);
    expect(r.people.length === 8 && !r.people.some((p) => p.userId === "gone"), "active people only");
  }
});

await test("only the contractor's team writes minutes; a draft needs a title and a date", async () => {
  for (const u of ["sub", "design", "owner"]) refused(await call(u, { ...draft, clientRequestId: `x-${u}` }), "NOT_ALLOWED", u);
  refused(await call("pm", { ...draft, title: " " }), "NO_TITLE", "title");
  refused(await call("pm", { ...draft, heldOn: "" }), "NO_DATE", "date");
  refused(await call("pm", { ...draft, heldOn: "18.12.2026" }), "BAD_DATE", "date form");
  refused(await call("pm", { ...draft, attendeeUserIds: ["pm", "gone"] }), "NOT_ON_PROJECT", "attendee who left");
  refused(await call("pm", { ...draft, actions: [{ title: "x", ownerUserId: "gone" }] }), "NOT_ON_PROJECT", "owner who left");
  refused(await call("pm", { ...draft, actions: [{ title: " " }] }), "NO_ACTION_TITLE", "action without words");
  refused(await call("pm", { ...draft, actions: [{ title: "x", dueDate: "soon" }] }), "BAD_DATE", "action date");
  refused(await call("pm", { ...draft, notesB64: "not base64 !" }), "BAD_NOTES", "notes");
  refused(await call("pm", draft, "p2"), "ARCHIVED", "archived project");
  expect(mine("Meeting").length === 0, "nothing written");
});

await test("the PM saves a draft: MTG-001, names filled in, sent twice makes one", async () => {
  const r = await call("pm", draft);
  ok(r, "save");
  m1 = r.meeting;
  expect(r.created === true && m1.number === "MTG-001" && m1.status === "draft" && m1.aiDrafted === true, JSON.stringify(m1).slice(0, 200));
  expect(m1.attendees.length === 5 && m1.attendees.find((a) => a.userId === "sub").companyName === "Dry Walls Ltd", "attendee names");
  expect(m1.decisions.length === 1 && m1.actions.length === 4 && m1.actions[0].ownerName === "DESIGN" && m1.actions[0].taskId === "", JSON.stringify(m1.actions[0]));
  expect(Buffer.from(m1.notesB64, "base64").toString("utf8").startsWith("Client: Western"), "notes come back to the team");
  expect(m1.can.edit && m1.can.issue && m1.can.discard, "draft actions");
  const again = await call("pm", draft);
  expect(again.created === false && again.meeting.ItemId === m1.ItemId && mine("Meeting").length === 1, "same request, same meeting");
  expect(events(m1.ItemId).join(",") === "created", events(m1.ItemId).join(","));
  expect(sent.length === 0, "a draft tells nobody");
});

await test("a draft is the team's only: the others don't see it, even as attendees", async () => {
  for (const u of ["supt", "dc"]) expect((await call(u, { action: "list" })).meetings.length === 1, `${u} sees the draft`);
  for (const u of ["sub", "design", "owner"]) {
    expect((await call(u, { action: "list" })).meetings.length === 0, `${u} list`);
    refused(await call(u, { action: "get", meetingId: m1.ItemId }), "NOT_FOUND", `${u} get`);
  }
  refused(await call("pm", { action: "get", meetingId: "foreign" }), "NOT_FOUND", "another company's");
});

await test("editing a draft: version checked, an action may wait for its owner, issue asks for one", async () => {
  refused(await call("supt", { ...draft, meetingId: m1.ItemId, version: 7 }), "CHANGED", "stale version");
  const noOwner = draft.actions.map((a) => (a.id === "a3" ? { ...a, ownerUserId: "" } : a));
  const r = await call("supt", { ...draft, meetingId: m1.ItemId, version: m1.version, actions: noOwner });
  ok(r, "edit");
  expect(r.meeting.version === m1.version + 1 && r.meeting.actions[2].ownerUserId === "", "saved without an owner");
  refused(await call("pm", { action: "issue", meetingId: m1.ItemId, version: r.meeting.version }), "NO_OWNER", "issue without an owner");
  expect(mine("Task").length === 0 && sent.length === 0, "nothing made or sent");
  const same = await call("pm", { ...draft, meetingId: m1.ItemId, version: r.meeting.version, actions: noOwner });
  expect(same.meeting.version === r.meeting.version, "an unchanged save writes nothing");
  const back = await call("pm", { ...draft, meetingId: m1.ItemId, version: r.meeting.version });
  ok(back, "owner back");
  m1 = back.meeting;
  refused(await call("sub", { action: "issue", meetingId: m1.ItemId, version: m1.version }), "NOT_ALLOWED", "sub issues");
});

await test("issue: every action becomes a task; owners get their list, attendees the notice, by bell and email", async () => {
  const r = await call("pm", { action: "issue", meetingId: m1.ItemId, version: m1.version });
  ok(r, "issue");
  m1 = r.meeting;
  expect(m1.status === "issued" && m1.issuedByName === "PM" && !m1.can.edit && !m1.can.issue, JSON.stringify(m1.can));
  expect(r.tasks.length === 4 && mine("Task").length === 4, `tasks ${r.tasks.length}`);
  expect(m1.actions.map((a) => a.taskNumber).join(",") === "TSK-001,TSK-002,TSK-003,TSK-004", m1.actions.map((a) => a.taskNumber).join(","));
  const t2 = mine("Task").find((t) => t.number === "TSK-002");
  expect(t2.assigneeUserId === "sub" && t2.assigneeCompanyId === "sub-co" && t2.dueDate === "2026-12-29" && t2.meetingNumber === "MTG-001" && t2.status === "open", JSON.stringify(t2));
  // Owners (not the PM, who issued): one message each with their tasks.
  const owners = bells("meeting.tasks_assigned");
  expect(owners.length === 2, `owner bells ${owners.length}`);
  const subBell = owners.find((b) => b.userIds.includes("sub"));
  expect(subBell.payload.title === "MTG-001: 2 tasks for you" && subBell.payload.body.includes("TSK-002 Order the fire doors, due 29 Dec 2026") && subBell.payload.body.includes("TSK-003 Book the fire inspection"), JSON.stringify(subBell.payload));
  expect(owners.find((b) => b.userIds.includes("design")).payload.title === "MTG-001: 1 task for you", "designer's bell");
  expect(subBell.payload.link === `/meetings/${m1.ItemId}?project=${P}`, subBell.payload.link);
  // Attendees without a task: the superintendent and the owner. Never the PM who issued.
  const notice = bells("meeting.issued");
  expect(notice.length === 1 && notice[0].userIds.sort().join(",") === "owner,supt", JSON.stringify(notice.map((b) => b.userIds)));
  expect(!sent.some((x) => x.type === "bell" && x.userIds.includes("pm")), "the issuer isn't told");
  // Email: everyone told, except the owner (email off).
  expect(mailedTo() === "design,sub,supt", `emailed: ${mailedTo()}`);
  const subMail = mails().find((x) => x.to[0].startsWith("sub@"));
  expect(subMail.to.length === 1 && subMail.subject === "[PRJ-001] MTG-001: 2 tasks for you" && subMail.data.ButtonLabel === "Open the minutes" && subMail.data.ButtonUrl.endsWith(`/meetings/${m1.ItemId}?project=${P}`), JSON.stringify(subMail));
  expect(r.notified.bell === 4 && r.notified.email === 3 && r.notified.failed.length === 0, JSON.stringify(r.notified));
  expect(events(m1.ItemId).join(",") === "created,edited,edited,issued", events(m1.ItemId).join(","));
  // Issuing again changes nothing and tells nobody.
  const n = sent.length;
  const again = await call("pm", { action: "issue", meetingId: m1.ItemId, version: m1.version });
  expect(again.already === true && mine("Task").length === 4 && sent.length === n, "issued once");
  refused(await call("pm", { ...draft, meetingId: m1.ItemId, version: m1.version }), "ISSUED", "edit after issue");
  refused(await call("pm", { action: "discard", meetingId: m1.ItemId, version: m1.version }), "ISSUED", "discard after issue");
});

await test("issued minutes: attendees and task owners open them without the raw notes; others don't", async () => {
  for (const u of ["sub", "design", "owner"]) {
    const l = await call(u, { action: "list" });
    expect(l.meetings.length === 1, `${u} list`);
    const g = await call(u, { action: "get", meetingId: m1.ItemId });
    ok(g, `${u} get`);
    expect(g.meeting.notesB64 === undefined && g.meeting.hasNotes === undefined && g.meeting.actions.every((a) => a.source === ""), `${u}: no notes, no source quotes`);
    expect(g.history.length === 0, `${u}: no history`);
  }
  expect((await call("other", { action: "list" })).meetings.length === 0, "a subcontractor who wasn't there");
  refused(await call("other", { action: "get", meetingId: m1.ItemId }), "NOT_FOUND", "other get");
  expect((await call("sub2", { action: "list" })).meetings.length === 0, "a colleague who wasn't there");
});

await test("who sees which tasks: the team all, the others their own and their company's", async () => {
  const count = async (u) => (await call(u, { action: "list" })).tasks.length;
  expect((await count("pm")) === 4 && (await count("supt")) === 4 && (await count("dc")) === 4, "team sees all");
  expect((await count("sub")) === 2 && (await count("sub2")) === 2, "the subcontractor's people see their company's");
  expect((await count("design")) === 1 && (await count("owner")) === 0 && (await count("other")) === 0, "designer 1, owner and other 0");
  const d = await call("design", { action: "get", meetingId: m1.ItemId });
  expect(d.tasks.length === 1 && d.tasks[0].mine && d.tasks[0].can.complete && !d.tasks[0].can.edit, JSON.stringify(d.tasks[0].can));
  const s2 = (await call("sub2", { action: "list" })).tasks[0];
  expect(!s2.mine && !s2.can.complete, "a colleague sees it but doesn't tick it");
});

await test("the owner of a task marks it done: the creator hears by bell and email", async () => {
  sent.length = 0;
  const t = mine("Task").find((x) => x.number === "TSK-001");
  refused(await call("sub", { action: "completeTask", taskId: t.ItemId, version: 0 }), "NOT_FOUND", "someone else's task");
  refused(await call("design", { action: "completeTask", taskId: t.ItemId, version: 9 }), "CHANGED", "stale");
  const r = await call("design", { action: "completeTask", taskId: t.ItemId, version: 0, note: "Sent as rev C" });
  ok(r, "done");
  expect(r.task.status === "done" && r.task.doneByName === "DESIGN" && r.task.doneNote === "Sent as rev C" && !r.task.can.complete, JSON.stringify(r.task).slice(0, 200));
  const bell = bells("task.done");
  expect(bell.length === 1 && bell[0].userIds.join(",") === "pm" && bell[0].payload.title === "Done: TSK-001 · Send the revised door detail" && bell[0].payload.body.includes("Sent as rev C"), JSON.stringify(bell));
  expect(mailedTo() === "pm" && mails()[0].data.ButtonLabel === "Open the task", mailedTo());
  expect(bell[0].payload.link === `/tasks?project=${P}&task=${t.ItemId}`, bell[0].payload.link);
  refused(await call("design", { action: "completeTask", taskId: t.ItemId, version: 1 }), "NOT_OPEN", "done twice");
  refused(await call("design", { action: "reopenTask", taskId: t.ItemId, version: 1 }), "NOT_ALLOWED", "designer reopens");
});

await test("the team reopens, and ticks a task for someone: both sides hear, never the one who did it", async () => {
  sent.length = 0;
  const t = mine("Task").find((x) => x.number === "TSK-001");
  const r = await call("supt", { action: "reopenTask", taskId: t.ItemId, version: 1 });
  ok(r, "reopen");
  expect(r.task.status === "open" && r.task.doneByName === "" && t.doneAt === null, `doneAt ${t.doneAt}`);
  expect(bells("task.reopened").length === 1 && bells("task.reopened")[0].userIds.sort().join(",") === "design,pm", JSON.stringify(bells("task.reopened")));
  sent.length = 0;
  // The PM's own task (TSK-004), ticked by the PM: nobody to tell.
  const own = mine("Task").find((x) => x.number === "TSK-004");
  ok(await call("pm", { action: "completeTask", taskId: own.ItemId, version: 0 }), "own");
  expect(sent.length === 0, "nobody told about your own task");
  // The superintendent ticks the subcontractor's task: the PM (creator) and the subcontractor hear.
  const t3 = mine("Task").find((x) => x.number === "TSK-003");
  ok(await call("supt", { action: "completeTask", taskId: t3.ItemId, version: 0 }), "for someone");
  expect(bells("task.done")[0].userIds.sort().join(",") === "pm,sub" && mailedTo() === "pm,sub", JSON.stringify(bells("task.done")));
});

await test("a task on its own: the team creates, changes, hands over and removes it", async () => {
  sent.length = 0;
  for (const u of ["sub", "design", "owner"]) refused(await call(u, { action: "saveTask", title: "x", assigneeUserId: u }), "NOT_ALLOWED", u);
  refused(await call("pm", { action: "saveTask", title: "", assigneeUserId: "sub" }), "NO_TITLE", "title");
  refused(await call("pm", { action: "saveTask", title: "x", assigneeUserId: "gone" }), "NO_OWNER", "left the project");
  refused(await call("pm", { action: "saveTask", title: "x", assigneeUserId: "sub", dueDate: "x" }), "BAD_DATE", "date");
  const made = await call("dc", { action: "saveTask", clientRequestId: "t-own", title: "Upload the test report", details: "Pressure test, level 1", assigneeUserId: "other", dueDate: "2026-12-30" });
  ok(made, "create");
  expect(made.created && made.task.number === "TSK-005" && made.task.meetingId === "" && made.task.assigneeCompanyName === "Paint & Co", JSON.stringify(made.task).slice(0, 200));
  expect((await call("dc", { action: "saveTask", clientRequestId: "t-own", title: "Upload the test report", assigneeUserId: "other" })).created === false && mine("Task").length === 5, "sent twice makes one");
  expect(bells("task.assigned").length === 1 && bells("task.assigned")[0].userIds.join(",") === "other" && mailedTo() === "other", JSON.stringify(sent.map((x) => x.type)));
  expect((await call("other", { action: "list" })).tasks.length === 1, "the owner of the task sees it");
  // A new due date: the owner hears.
  sent.length = 0;
  const due = await call("pm", { action: "saveTask", taskId: made.task.ItemId, version: 0, title: "Upload the test report", details: "Pressure test, level 1", assigneeUserId: "other", dueDate: "2027-01-05" });
  ok(due, "due date");
  expect(bells("task.changed").length === 1 && bells("task.changed")[0].payload.body.includes("due 5 Jan 2027"), JSON.stringify(bells("task.changed")));
  // Handed over: the new owner and the old one hear.
  sent.length = 0;
  const moved = await call("pm", { action: "saveTask", taskId: made.task.ItemId, version: 1, title: "Upload the test report", details: "Pressure test, level 1", assigneeUserId: "sub", dueDate: "2027-01-05" });
  ok(moved, "reassign");
  expect(moved.task.assigneeName === "SUB" && bells("task.assigned")[0].userIds.join(",") === "sub" && bells("task.unassigned")[0].userIds.join(",") === "other", JSON.stringify(sent.filter((x) => x.type === "bell").map((b) => [b.payload.kind, b.userIds])));
  expect((await call("other", { action: "list" })).tasks.length === 0, "the old owner no longer sees it");
  // Removed: the owner hears; it is gone from every list.
  sent.length = 0;
  refused(await call("sub", { action: "voidTask", taskId: made.task.ItemId, version: 2 }), "NOT_ALLOWED", "sub removes");
  ok(await call("pm", { action: "voidTask", taskId: made.task.ItemId, version: 2 }), "remove");
  expect(bells("task.removed")[0].userIds.join(",") === "sub" && (await call("pm", { action: "list" })).tasks.length === 4, "removed and told");
});

await test("a draft can be discarded; empty minutes can't be issued; a failed notice doesn't undo the issue", async () => {
  sent.length = 0;
  const d = await call("supt", { action: "save", clientRequestId: "m2", title: "Kick-off", heldOn: "2026-12-19", attendeeUserIds: ["supt", "owner"] });
  ok(d, "second draft");
  expect(d.meeting.number === "MTG-002", d.meeting.number);
  refused(await call("supt", { action: "issue", meetingId: d.meeting.ItemId, version: 0 }), "EMPTY", "empty");
  ok(await call("dc", { action: "discard", meetingId: d.meeting.ItemId, version: 0 }), "discard");
  expect((await call("pm", { action: "list" })).meetings.length === 1, "gone from the list");
  refused(await call("pm", { action: "get", meetingId: d.meeting.ItemId }), "NOT_FOUND", "discarded");
  const e = await call("pm", { action: "save", clientRequestId: "m3", title: "Coordination", heldOn: "2026-12-19", attendeeUserIds: ["pm", "owner"], decisions: ["Crane stays one more week"], actions: [{ id: "x1", title: "Confirm the crane hire", ownerUserId: "supt" }] });
  bellDown = true;
  const r = await call("pm", { action: "issue", meetingId: e.meeting.ItemId, version: 0 });
  bellDown = false;
  ok(r, "issue with the bell down");
  expect(r.meeting.status === "issued" && r.tasks.length === 1 && r.notified.bell === 0 && r.notified.failed.length > 0, JSON.stringify(r.notified));
  expect(r.meeting.number === "MTG-003" && r.tasks[0].number === "TSK-006" && r.tasks[0].dueDate === "" && r.tasks[0].late === false, JSON.stringify(r.tasks[0]).slice(0, 160));
});

await test("save and issue in one call: a new meeting, and a draft changed on the way out", async () => {
  sent.length = 0;
  const body = { action: "save", clientRequestId: "m4", title: "Handover prep", heldOn: "2026-12-19", attendeeUserIds: ["pm", "sub"], decisions: ["Handover on 15 Jan"], actions: [{ id: "h1", title: "Collect the as-built drawings", ownerUserId: "sub", dueDate: "2027-01-08" }], issue: true };
  const r = await call("pm", body);
  ok(r, "save + issue");
  expect(r.created === true && r.meeting.status === "issued" && r.meeting.number === "MTG-004" && r.tasks.length === 1 && r.notified.bell === 1, JSON.stringify(r.notified));
  expect(bells("meeting.tasks_assigned")[0].userIds.join(",") === "sub" && mailedTo() === "sub", "the owner is told");
  const n = sent.length;
  const again = await call("pm", body);
  expect(again.already === true && sent.length === n && mine("Task").filter((t) => t.meetingNumber === "MTG-004").length === 1, "the same request again makes nothing new");
  refused(await call("pm", { ...body, clientRequestId: "m5", actions: [{ title: "No owner yet" }] }), "NO_OWNER", "issue without an owner");
  const kept = mine("Meeting").find((x) => x.clientRequestId === "m5");
  expect(kept && kept.status === "draft", "the draft is kept when the issue is refused");
  const fixed = await call("pm", { ...body, clientRequestId: undefined, meetingId: kept.ItemId, version: kept.version, actions: [{ title: "No owner yet", ownerUserId: "supt" }] });
  ok(fixed, "edit + issue");
  expect(fixed.meeting.status === "issued" && fixed.tasks[0].assigneeName === "SUPT", "changed and issued in one call");
});

await test("files on the minutes: writers upload, the draft keeps them, attendees open them; others can't upload", async () => {
  const links = await call("dc", { action: "uploadLinks", files: [{ name: "Site plan.pdf", contentType: "application/pdf", sizeBytes: 1200 }] });
  expect(links.ok, `links ${links.code} ${links.error}`);
  const { uploadUrl: _u, thumbnailUploadUrl: _t, ...file } = links.uploads[0];
  const d = await call("dc", { action: "save", clientRequestId: "files-1", title: "Files check", heldOn: "2026-12-19", attendeeUserIds: ["dc", "sub"], attachments: [file] });
  expect(d.ok && d.meeting.attachments.length === 1 && d.meeting.attachments[0].fileName === "Site plan.pdf", JSON.stringify(d.meeting?.attachments ?? d));
  expect(d.files[file.fileId]?.startsWith("https://"), "a link for the file");
  const forged = await call("dc", { action: "save", meetingId: d.meeting.ItemId, version: d.meeting.version, title: "Files check", heldOn: "2026-12-19", attendeeUserIds: ["dc", "sub"], attachments: [file, { ...file, fileId: "file-other", ticket: "x" }] });
  expect(!forged.ok && forged.code === "BAD_FILE_TICKET", `an unsigned file is refused: ${forged.ok ? "ok" : forged.code}`);
  const kept = await call("dc", { action: "save", meetingId: d.meeting.ItemId, version: d.meeting.version, title: "Files check", heldOn: "2026-12-19", attendeeUserIds: ["dc", "sub"], summary: "Plan agreed", attachments: d.meeting.attachments });
  expect(kept.ok && kept.meeting.attachments.length === 1, "kept on a later save");
  const issued = await call("dc", { action: "issue", meetingId: d.meeting.ItemId, version: kept.meeting.version });
  expect(issued.ok, `issue ${issued.code}`);
  const asSub = await call("sub", { action: "get", meetingId: d.meeting.ItemId });
  expect(asSub.ok && asSub.meeting.attachments.length === 1 && asSub.files[file.fileId], "the attendee opens the file");
  const subLinks = await call("sub", { action: "uploadLinks", files: [{ name: "x.pdf", contentType: "application/pdf", sizeBytes: 5 }] });
  expect(!subLinks.ok && subLinks.code === "NOT_ALLOWED", "a subcontractor can't upload to minutes");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
