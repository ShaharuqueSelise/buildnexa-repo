// Meetings and tasks (Release 2, E1; docs/R2_MEETINGS_PLAN.md): the minutes of a site meeting (who
// was there, what was decided, who does what by when) written as a draft by the contractor's team,
// by hand or from an AI draft of pasted notes, then issued. Issuing turns every action into a Task
// (TSK-001…) and tells the people: each task owner hears about their tasks, the other attendees hear
// that the minutes are out. Bell for everyone, email for those who have email on. Issued minutes are
// a record and aren't edited. A task can also be created on its own.
// Called from the app with the signed-in user's token (blocksClient.logic.functions.call).
//
//   { action: "list", projectId }                                   -> { meetings, tasks, people, can, … }
//   { action: "get", projectId, meetingId }                         -> { meeting, tasks, history }
//   { action: "save", projectId, meetingId?, version?, clientRequestId?, title, heldOn, location?, attendeeUserIds?,
//                      guests?, notesB64?, summary?, decisions?, actions?: [{ id?, title, details?, ownerUserId?, dueDate?, source? }],
//                      openQuestions?, aiDrafted?, issue? }         -> the fresh detail   (drafts only; issue: true saves
//                                                                      and issues in one call, answering like "issue")
//   { action: "issue", projectId, meetingId, version }              -> the fresh detail + { notified }
//   { action: "discard", projectId, meetingId, version }            -> { meetingId }      (drafts only)
//   { action: "uploadLinks", projectId, files }                    -> { uploads }  (files of a draft; `save` takes
//                                                                      `attachments`: uploads or files "From Documents")
//   { action: "saveTask", projectId, taskId?, version?, clientRequestId?, title, details?, assigneeUserId, dueDate? } -> { task, notified }
//   { action: "completeTask", projectId, taskId, version, note? }   -> { task, notified }
//   { action: "reopenTask" | "voidTask", projectId, taskId, version } -> { task, notified }
//
// Who sees what (functions/_shared/permissions.js, decisions M1-M7):
// - meeting.view / meeting.run: the PM, superintendent and document controller see every meeting,
//   write drafts and issue. meeting.view_involved: everyone else sees issued minutes of meetings
//   they attended or got an action from; never drafts, never the raw notes.
// - task.view: the contractor's team sees every task. task.view_own: everyone else sees the tasks
//   assigned to them or to someone of their company, and tasks they created.
// - task.create: the contractor's team. task.complete_assigned: the person a task is assigned to
//   marks it done (the contractor's team may too).
// The AI is not here: the browser asks the Blocks Agent for a draft and sends it to `save` like
// typed text. Never returns or logs a token.

// >>> shared: functions/_shared/blocks.js (copied by tools/sync-functions.mjs, do not edit here)
// Shared code for every Buildnexa Function. Blocks uploads only index.js + package.json per
// Function, so `node tools/sync-functions.mjs` copies this file into each Function's index.js
// between the "shared" markers (with `export ` removed). Edit it here, never in a Function.
//
// What is here:
// - Refused: an expected refusal; handle() turns it into { ok:false, code, error }.
// - serviceToken / client: the Buildnexa service identity (cpm-service) and its Data Gateway +
//   IAM calls. Every read is filtered to one company, every update is matched by id AND company.
// - caller: who is calling and which company they belong to (from THEIR token).
// - allocateNumber: gap-free per-project numbers (RFI-001…) on the Sequence entity
//   (docs/architecture/13 §4.1), compare-and-set as proven by spike M1b.
// - handle: the common handler shell (errors, logging, never a token in the answer).
// - client().notify / mail: the bell and email, sent only by the service identity.
// - client().presignUpload / downloadUrls / sign + issueUploads / acceptAttachments: files on
//   records, owned by the service identity, attached with a signed upload ticket.

// - permissions.js (next to this file) is copied in after it: PROJECT_ROLES, projectCan, accountCan.

const API = "https://blocksapi.slsblx.com";

class Refused extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function serviceToken(ctx) {
  const res = await fetch(`${API}/iam/v4/oidc/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-blocks-key": ctx.context.tenantId },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: ctx.env.CLIENT_ID ?? "",
      client_secret: ctx.env.CLIENT_SECRET ?? ""
    })
  });
  const json = await res.json().catch(() => undefined);
  const token = json?.accessToken ?? json?.access_token;
  if (!token) throw new Error(`service token refused (${res.status})`);
  return token;
}

function client(ctx, token) {
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}`, "x-blocks-key": ctx.context.tenantId };
  async function iam(path, body) {
    const res = await fetch(`${API}${path}`, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.isSuccess === false) {
      const detail = json?.errors ? JSON.stringify(json.errors).slice(0, 200) : json?.message ?? res.status;
      throw new Error(`IAM ${path.split("?")[0]} failed: ${detail}`);
    }
    return json;
  }
  // An error is `uncertain` when the write may still have happened: no answer at all, or a 5xx.
  // A 4xx or a GraphQL error means the gateway refused it (giveBackNumber relies on this).
  async function gql(query, variables) {
    const res = await fetch(`${API}/data/v4/gateway`, { method: "POST", headers, body: JSON.stringify({ query, variables }) }).catch((error) => {
      error.uncertain = true;
      throw error;
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.errors?.length) {
      const error = new Error(`gateway ${res.status}: ${JSON.stringify(body.errors?.map((e) => e.message) ?? body).slice(0, 200)}`);
      error.uncertain = res.status >= 500;
      throw error;
    }
    return body.data;
  }
  // Every company's rows: only for platform work (counts per company), never sent to a company.
  async function listAll(schema, fields) {
    const q = `get${schema}s`;
    const data = await gql(`query q($input: DynamicQueryInput) { ${q}(input: $input) { items { tenantRole ${fields} } } }`, { input: { pageNo: 1, pageSize: 1000 } });
    return data?.[q]?.items ?? [];
  }
  // The service reads every tenant, so every read names the caller's company: the gateway filters
  // on the server (DynamicQueryInput.filter, a JSON string) and the result is checked again here.
  // `where` adds equality filters, e.g. { projectId }.
  // The fields filtered on are always fetched too: the result is checked against them below.
  async function list(schema, fields, tenantRole, where = {}) {
    const q = `get${schema}s`;
    const filter = JSON.stringify({ ...where, tenantRole });
    // Nested selections ("attachments { fileId … }") stay as written; only top-level names count.
    const top = new Set(fields.replace(/\{[^{}]*\}/g, " ").split(/\s+/).filter(Boolean));
    const selected = [fields.trim(), ...Object.keys(where).filter((k) => !top.has(k))].join(" ");
    const data = await gql(`query q($input: DynamicQueryInput) { ${q}(input: $input) { items { tenantRole ${selected} } } }`, { input: { pageNo: 1, pageSize: 1000, filter } });
    const items = data?.[q]?.items ?? [];
    return items.filter((r) => r.tenantRole === tenantRole && Object.entries(where).every(([k, v]) => r[k] === v));
  }
  // Activity history (audit trail): who did what, when. Never blocks the action it records.
  async function audit(me, entry) {
    try {
      await insert("ActivityEvent", {
        tenantRole: me.tenantRole,
        projectId: entry.projectId,
        recordType: entry.recordType,
        recordId: entry.recordId,
        recordNumber: entry.recordNumber,
        action: entry.action,
        actorUserId: me.userId,
        actorName: entry.actorName,
        at: new Date().toISOString(),
        fromStatus: entry.fromStatus,
        toStatus: entry.toStatus,
        reason: firewallSafe(entry.reason),
        changedFields: entry.changedFields,
        beforeJson: entry.before === undefined ? undefined : JSON.stringify(entry.before),
        afterJson: entry.after === undefined ? undefined : JSON.stringify(entry.after),
        summary: firewallSafe(entry.summary),
        source: "app"
      });
    } catch {
      // The change itself succeeded; a missing history line must not turn it into an error.
    }
  }
  async function insert(schema, input) {
    const data = await gql(`mutation m($input: ${schema}InsertInput!) { insert${schema}(input: $input) { acknowledged itemId } }`, { input });
    const r = data?.[`insert${schema}`];
    if (!r?.acknowledged) throw new Error(`insert${schema} not acknowledged`);
    return r.itemId;
  }
  // Updates rows matching `where` (always AND the company); returns how many changed. Used as
  // compare-and-set: put the expected old value in `where` and check for 1. When nothing matches,
  // Blocks answers { acknowledged: false, totalImpactedData: 0 } (spike M1b), which is "0" here,
  // not an error.
  async function updateWhere(schema, where, tenantRole, input) {
    const data = await gql(
      `mutation m($where: ${schema}FilterInput, $input: ${schema}UpdateInput) { update${schema}(where: $where, input: $input) { acknowledged totalImpactedData } }`,
      { where: { ...where, tenantRole: { eq: tenantRole } }, input }
    );
    const r = data?.[`update${schema}`];
    if (!r) throw new Error(`update${schema} gave no answer`);
    return r.acknowledged ? Number(r.totalImpactedData ?? 0) : 0;
  }
  // Updates one row, matched by id AND company, so a wrong id can never touch another company.
  async function update(schema, itemId, tenantRole, input) {
    const changed = await updateWhere(schema, { ItemId: { eq: itemId } }, tenantRole, input);
    if (changed === 0) throw new Error(`update${schema} matched no row`);
  }
  // ---------- telling people: the bell (Notifier) and email (Mail) ----------
  // The service identity's role holds blocks-logic::notifier::send and the mail send permission;
  // no browser can push to someone else's bell. Both answer { isSuccess, errors } like IAM.
  async function logic(path, body) {
    const res = await fetch(`${API}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.isSuccess === false) {
      const detail = json?.errors ? JSON.stringify(json.errors).slice(0, 200) : json?.message ?? res.status;
      throw new Error(`${path} failed: ${detail}`);
    }
    return json;
  }
  // One bell notification to several people. `payload` is what the bell shows:
  // { title, body?, link?, projectId?, kind? } (no cost figures, no internal notes).
  async function notify(userIds, payload) {
    if (!userIds.length) return;
    await logic("/logic/v4/Notifier/Notify", {
      configurationName: NOTIFIER_CONFIGURATION,
      userIds,
      denormalizedPayload: JSON.stringify(payload),
      connectionId: "server",
      responseKey: "notification",
      responseValue: "notification"
    });
  }
  // The company's branding for the email header, button and footer (Block B part 3): read once
  // per company per run from its own Company row (relation "self"). `tenantRole` is the caller's
  // company unless given (a scheduled run has no caller; it passes the project's).
  const brandCache = new Map();
  function brandingFor(tenantRole) {
    const key = tenantRole ?? "";
    if (!brandCache.has(key)) {
      brandCache.set(key, (async () => {
        try {
          const role = tenantRole ?? caller(ctx).tenantRole;
          const rows = await list("Company", "name legalName vatId address { street postalCode city } brandColor logoUrl letterheadFooter isVoided", role, { relation: "self" });
          return brandOf(rows.find((r) => !r.isVoided));
        } catch {
          return brandOf(undefined);
        }
      })());
    }
    return brandCache.get(key);
  }
  // One email to one person (never a shared "to" list, so addresses stay private), through the
  // Buildnexa template. `data` fills its {{Placeholders}}; the brand placeholders (LogoUrl,
  // LogoHeight, LogoGap, BrandName, BrandColor, FooterLine) are filled here from the company's
  // branding. Mail escapes every value as text, so none of them may carry HTML.
  async function mail(to, subject, data, tenantRole) {
    const brand = await brandingFor(tenantRole);
    await logic("/logic/v4/Mail/Send", {
      to: [to],
      purpose: MAIL_TEMPLATE,
      language: MAIL_LANGUAGE,
      projectKey: ctx.context.tenantId,
      subjectDataContext: { Subject: firewallSafe(subject) },
      bodyDataContext: Object.fromEntries(Object.entries({ ...brand, ...data }).map(([k, v]) => [k, /Url$/.test(k) ? v : firewallSafe(v)]))
    });
  }
  // Where links in emails point: the app's address in this environment.
  const appUrl = String(ctx.env.APP_URL || DEFAULT_APP_URL).replace(/\/+$/, "");

  // ---------- files (Blocks Storage) ----------
  // Every file belongs to the service identity: people hold no Storage permission at all (a
  // person asking Storage directly gets 403), so a file can only be uploaded through a link a
  // Function handed out, and only downloaded through a short-lived link a Function handed out
  // after checking that the person may see the record it belongs to.
  async function storage(path, body) {
    const res = await fetch(`${API}/data/v4/files/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.isSuccess === false) {
      const detail = json?.errors ? JSON.stringify(json.errors).slice(0, 200) : json?.message ?? res.status;
      throw new Error(`storage ${path} failed: ${detail}`);
    }
    return json;
  }
  // A new file and the link the browser PUTs its bytes to (valid for 10 minutes). Private unless
  // said otherwise: a Public file gets a permanent link anyone can open (company logos only).
  async function presignUpload(name, props, access = "Private") {
    const json = await storage("get-pre-signed-url-for-upload", { Name: name, AccessModifier: access, AdditionalProperties: props });
    const d = json?.data && typeof json.data === "object" ? json.data : json;
    const fileId = d.fileId ?? d.FileId;
    const uploadUrl = d.uploadUrl ?? d.UploadUrl;
    if (!fileId || !uploadUrl) throw new Error(`storage gave no upload link (answer had ${Object.keys(d).join(", ")})`);
    return { fileId: String(fileId), uploadUrl: String(uploadUrl) };
  }
  // fileId -> a download link that works for a few minutes.
  async function downloadUrls(fileIds) {
    const ids = [...new Set(fileIds.filter(Boolean).map(String))];
    if (!ids.length) return {};
    const json = await storage("get-files", { FileIds: ids });
    const d = json?.data ?? json?.files ?? json?.items ?? json;
    const items = Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : Array.isArray(d?.files) ? d.files : [];
    const out = {};
    for (const it of items) {
      const id = it?.fileId ?? it?.FileId ?? it?.itemId ?? it?.ItemId ?? it?.id;
      const url = it?.url ?? it?.Url ?? it?.downloadUrl ?? it?.DownloadUrl ?? Object.values(it ?? {}).find((v) => typeof v === "string" && /^https:\/\//.test(v));
      if (id && url && ids.includes(String(id))) out[String(id)] = String(url);
    }
    if (!Object.keys(out).length) ctx.log?.warn?.("storage get-files: no links found", { shape: JSON.stringify(json).slice(0, 300).replace(/https:\/\/[^"]+/g, "<url>") });
    return out;
  }
  // A signature over an upload's facts, made with this Function's own secret: the browser hands
  // it back when it attaches the file, so nobody can attach a file they did not upload, to a
  // project they did not upload it for, or change its name, size or type on the way.
  async function sign(parts) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(`files:${ctx.env.CLIENT_SECRET ?? ""}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(parts.map(String).join("\n"))));
    let s = "";
    for (const b of mac) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  return { iam, gql, insert, list, listAll, update, updateWhere, audit, notify, mail, appUrl, presignUpload, downloadUrls, sign };
}

// ---------- attachments (docs/architecture/13 §4.6, XC-03) ----------
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_THUMB_BYTES = 1024 * 1024;
const MAX_ATTACHMENTS = 20;
// Files that would run or render as a page when opened: never stored.
const BLOCKED_FILE = /\.(exe|msi|bat|cmd|com|scr|ps1|vbs|js|mjs|jar|sh|app|dll|html?|xhtml|svg|php|hta)$/i;
const THUMB_TYPES = ["image/jpeg", "image/webp", "image/png"];
const TICKET_HOURS = 24;

// A file name people can read, safe for any storage: no folders, no control characters.
function safeFileName(name) {
  const base = String(name ?? "").split(/[\\/]/).pop().replace(/[\u0000-\u001f<>:"|?*]/g, "").replace(/\s+/g, " ").trim();
  return (base || "file").slice(-120);
}

const ticketParts = (a, me, projectId) => ["v1", a.fileId, a.thumbnailFileId || "", me.userId, me.tenantRole, projectId, a.fileName, a.contentType, a.sizeBytes, a.uploadedAt];

// Upload links for up to 10 files. `files`: [{ name, contentType, sizeBytes, thumbnail?: { contentType, sizeBytes } }].
// Answers what the browser needs: where to PUT the file (and its preview), and the signed facts
// it sends back when it attaches them.
async function issueUploads(db, me, projectId, files, record) {
  if (!Array.isArray(files) || !files.length) throw new Refused("NO_FILES", "Choose a file first.");
  if (files.length > 10) throw new Refused("TOO_MANY_FILES", "Add at most 10 files at a time.");
  const now = new Date().toISOString();
  const props = { app: "buildnexa", tenantRole: me.tenantRole, projectId, uploadedBy: me.userId, record };
  const out = [];
  for (const f of files) {
    const fileName = safeFileName(f?.name);
    const sizeBytes = Number(f?.sizeBytes);
    const contentType = String(f?.contentType || "application/octet-stream").slice(0, 100);
    if (BLOCKED_FILE.test(fileName)) throw new Refused("FILE_TYPE_NOT_ALLOWED", `${fileName}: this type of file can't be attached.`);
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) throw new Refused("EMPTY_FILE", `${fileName} is empty.`);
    if (sizeBytes > MAX_FILE_BYTES) throw new Refused("FILE_TOO_LARGE", `${fileName} is ${Math.round(sizeBytes / 1048576)} MB. The limit is 50 MB per file.`);
    // Storage wants unique names; a short tag keeps "photo.jpg" from clashing with another one.
    const tag = crypto.randomUUID().slice(0, 8);
    const dot = fileName.lastIndexOf(".");
    const stored = dot > 0 ? `${fileName.slice(0, dot)}-${tag}${fileName.slice(dot)}` : `${fileName}-${tag}`;
    const main = await db.presignUpload(stored, props);
    let thumb;
    const t = f.thumbnail;
    if (t && THUMB_TYPES.includes(String(t.contentType)) && Number(t.sizeBytes) > 0 && Number(t.sizeBytes) <= MAX_THUMB_BYTES) {
      thumb = await db.presignUpload(`preview-${tag}.${String(t.contentType).split("/")[1]}`, { ...props, previewOf: main.fileId });
    }
    const a = { fileId: main.fileId, thumbnailFileId: thumb?.fileId ?? "", fileName, contentType, sizeBytes, uploadedAt: now };
    out.push({ ...a, uploadUrl: main.uploadUrl, thumbnailUploadUrl: thumb?.uploadUrl, ticket: await db.sign(ticketParts(a, me, projectId)) });
  }
  return out;
}

// What a record stores for each file: from the signed facts, after checking the signature.
// `kept`: attachments the record already has (they need no new signature).
async function acceptAttachments(db, me, projectId, list, kept = []) {
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) throw new Refused("BAD_FILES", "The attachments could not be read. Add them again.");
  const keptById = new Map(kept.map((a) => [a.fileId, a]));
  const out = [];
  for (const x of list) {
    const id = String(x?.fileId ?? "");
    if (out.some((a) => a.fileId === id)) continue;
    if (keptById.has(id)) {
      out.push(keptById.get(id));
      continue;
    }
    const a = {
      fileId: id,
      thumbnailFileId: String(x?.thumbnailFileId ?? ""),
      fileName: safeFileName(x?.fileName),
      contentType: String(x?.contentType ?? ""),
      sizeBytes: Number(x?.sizeBytes),
      uploadedAt: String(x?.uploadedAt ?? "")
    };
    const age = Date.now() - Date.parse(a.uploadedAt);
    const expected = await db.sign(ticketParts(a, me, projectId));
    if (!id || x?.ticket !== expected || !(age >= -60_000 && age <= TICKET_HOURS * 3600_000)) {
      throw new Refused("BAD_FILE_TICKET", `${a.fileName}: the upload could not be confirmed. Remove it and add it again.`);
    }
    out.push({ ...a, uploadedBy: me.userId });
  }
  if (out.length > MAX_ATTACHMENTS) throw new Refused("TOO_MANY_FILES", `At most ${MAX_ATTACHMENTS} files per RFI or response.`);
  return out;
}

const fileCount = (n) => (n ? ` · ${n} file${n === 1 ? "" : "s"}` : "");

// The Notifier configuration that keeps the bell inbox (user-specific, persistence on), and the
// one email template every notice uses (`blocks mail template`, language en-US: Blocks Mail has no
// language fallback, and the app is English only).
const NOTIFIER_CONFIGURATION = "cpm-inbox";
const MAIL_TEMPLATE = "BuildnexaNotice";

// The firewall in front of Blocks (docs/BLOCKS_GATEWAY_NESTED_ID_403.md) refuses a request whose
// text has a closing bracket followed by an opening one, such as "Meeting 14 (test) (1 decision)"
// or "(test)" (19 Dec); quotes in between don't help. Measured 2026-12-20 with signed-out probes. A
// comma between the brackets, and typographic quotes in place of straight ones, read the same and
// pass. Used on the free text of emails and history lines, which carry people's titles.
function firewallSafe(value) {
  if (typeof value !== "string" || !/[)\]][\s"'\u201d\u2019]*\(/.test(value)) return value;
  const s = value.replace(/"([^"\n]*)"/g, "\u201c$1\u201d").replace(/"/g, "\u201d").replace(/'/g, "\u2019");
  return s.replace(/([)\]])([\s\u201d\u2019]*)\(/g, (_, close, between) => `${close}${between.trim()}, (`);
}
const MAIL_LANGUAGE = "en-US";
// Development until the app is released (then the Function variable APP_URL says where it runs).
const DEFAULT_APP_URL = "https://dbldiu.slsblx.com:5173";

// ---------- branding (Block B part 3) ----------
// The company's name, colour, logo and footer line as the email template and the reports use
// them. Without a company (or a colour) the Buildnexa look stays.
const DEFAULT_BRAND_COLOR = "#0f1729";
const BRAND_COLOR = /^#[0-9a-f]{6}$/i;
// The footer line when the company wrote none: legal name (else the name), street, postcode and
// city, VAT id.
function defaultFooter(co) {
  const a = co?.address ?? {};
  const city = [a.postalCode, a.city].filter(Boolean).join(" ");
  return [co?.legalName || co?.name, a.street, city, co?.vatId ? `VAT ${co.vatId}` : ""].map((v) => String(v ?? "").trim()).filter(Boolean).join(" · ");
}
function brandOf(co) {
  const name = String(co?.name ?? "").trim();
  const color = BRAND_COLOR.test(String(co?.brandColor ?? "").trim()) ? String(co.brandColor).trim().toLowerCase() : DEFAULT_BRAND_COLOR;
  const logo = /^https:\/\/[^\s"'<>]+$/.test(String(co?.logoUrl ?? "")) ? String(co.logoUrl) : "";
  const footer = String(co?.letterheadFooter ?? "").trim() || (co ? defaultFooter(co) : "");
  // Blocks Mail escapes every placeholder value as text, so the header cannot take HTML: the
  // template holds an <img> whose address, height and gap are filled here. Without a logo the
  // picture collapses to nothing and the name stands alone. Values go in plain (no entities).
  return {
    LogoUrl: logo,
    LogoHeight: logo ? "32" : "0",
    LogoGap: logo ? "10" : "0",
    BrandName: name || "Buildnexa",
    BrandColor: color,
    FooterLine: footer
  };
}

// A company's tag (its tenant role): "company-<short name>", or "co-<short name>" for companies
// set up before 21 Nov 2026. "company-admin" is a job role, not a tag.
const isCompanyTag = (r) => typeof r === "string" && (r.startsWith("co-") || (r.startsWith("company-") && r !== "company-admin"));

function caller(ctx) {
  const roles = ctx.context.roles ?? [];
  const companyRoles = roles.filter(isCompanyTag);
  if (companyRoles.length !== 1) throw new Refused("NO_COMPANY", "Your account is not linked to exactly one company in this organization.");
  return {
    userId: ctx.context.userId,
    organizationId: ctx.context.organizationId,
    tenantRole: companyRoles[0],
    isAdmin: roles.includes("company-admin"),
    isStaff: roles.includes("staff") || roles.includes("company-admin"),
    // A person from a partner company (subcontractor, design firm, owner): sees only their projects.
    isPartner: roles.includes("external") && !roles.includes("staff") && !roles.includes("company-admin"),
    // IAM account roles, for accountCan() (company and platform permissions).
    roles
  };
}

function personName(m) {
  return m.displayName || [m.firstName, m.lastName].filter(Boolean).join(" ") || m.email;
}

// ---------- numbering (docs/architecture/13 §4.1) ----------
const SEQUENCES = {
  rfi: { prefix: "RFI", targetSchema: "Rfi" },
  submittal: { prefix: "SUB", targetSchema: "Submittal" },
  punchItem: { prefix: "PI", targetSchema: "PunchItem" },
  changeEvent: { prefix: "CE", targetSchema: "ChangeEvent" },
  changeOrder: { prefix: "CO", targetSchema: "ChangeOrder" },
  inspection: { prefix: "INS", targetSchema: "Inspection" },
  meeting: { prefix: "MTG", targetSchema: "Meeting" },
  task: { prefix: "TSK", targetSchema: "Task" }
};
const formatNumber = (prefix, n, padWidth = 3) => `${prefix}-${String(n).padStart(padWidth, "0")}`;
const SEQ_FIELDS = "ItemId projectId key prefix padWidth lastValue claimRef claimedAt";
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// A project's counter row; projects create all of them when the project is created.
function sequenceRow(me, projectId, key) {
  const def = SEQUENCES[key];
  return { tenantRole: me.tenantRole, projectId, key, prefix: def.prefix, padWidth: 3, targetSchema: def.targetSchema, lastValue: 0 };
}

// Has the record that claimed number `n` (with claim ref `ref`) been written with it? The ref is the
// record's clientRequestId (create) or its ItemId (RFI submit). Only text filters: a number filter
// on the gateway is unproven, and a list of all records stops at 1000.
async function numberWritten(db, me, projectId, def, ref, n) {
  const [byRequest, byId] = await Promise.all([
    db.list(def.targetSchema, "ItemId seq", me.tenantRole, { projectId, clientRequestId: ref }),
    db.list(def.targetSchema, "ItemId seq", me.tenantRole, { projectId, ItemId: ref })
  ]);
  return [...byRequest, ...byId].some((r) => Number(r.seq) === n);
}

// A claim older than this can no longer be written: every Buildnexa Function stops after 45 s
// (timeoutSeconds in its settings; docs/architecture/13 §4.1 said 35 s for the old 30 s limit).
// Raise this if a Function's timeout is raised.
const STALE_CLAIM_MS = 60_000;

// Next number for `key` in one project. A project created before numbering existed gets its
// counter on first use (two first callers at once can each create one; everyone then uses the
// same one, sorted by id, and the others stay unused).
// Repair (docs/architecture/13 §4.1): when the last number was claimed over 60 s ago and its record
// was never written (the Function crashed or timed out), the next caller gets that number again.
// Gaps lower down are not repaired: a newer number already exists above them.
async function allocateNumber(db, me, projectId, key, claimRef) {
  const def = SEQUENCES[key];
  if (!def) throw new Error(`unknown sequence ${key}`);
  const ref = claimRef || crypto.randomUUID();
  // Spike M1b: 20 callers at once on one counter gave 17 numbers in 9 s and 3 gave up after 8
  // tries; real projects see a few creates at once, so 10 tries with a growing pause is plenty.
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const rows = (await db.list("Sequence", SEQ_FIELDS, me.tenantRole, { projectId, key }))
      .sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)));
    let seq = rows[0];
    if (!seq) {
      await db.insert("Sequence", sequenceRow(me, projectId, key));
      continue;
    }
    const last = Number(seq.lastValue ?? 0);
    const numbered = (n) => ({ seq: n, number: formatNumber(seq.prefix || def.prefix, n, seq.padWidth || 3), claimRef: ref, sequenceId: seq.ItemId });
    const claimedAt = Date.parse(seq.claimedAt ?? "");
    if (last > 0 && seq.claimRef && claimedAt && Date.now() - claimedAt > STALE_CLAIM_MS && !(await numberWritten(db, me, projectId, def, seq.claimRef, last))) {
      // Take the stale claim over; only one caller can, because the old claim ref must still be there.
      const healed = await db.updateWhere("Sequence", { ItemId: { eq: seq.ItemId }, lastValue: { eq: last }, claimRef: { eq: seq.claimRef } }, me.tenantRole, {
        claimRef: ref,
        claimedAt: new Date().toISOString()
      });
      if (healed === 1) return numbered(last);
      continue; // someone else moved the counter: read it again
    }
    const n = last + 1;
    const won = await db.updateWhere("Sequence", { ItemId: { eq: seq.ItemId }, lastValue: { eq: last } }, me.tenantRole, {
      lastValue: n,
      claimRef: ref,
      claimedAt: new Date().toISOString()
    });
    if (won === 1) return numbered(n);
    await pause(attempt * 40 + Math.floor(Math.random() * 80));
  }
  throw new Refused("SEQUENCE_CONTENDED", "Too many people are creating records right now. Please try again.");
}

// The record that took number `n` failed to save: hand the number back so the next one gets it,
// then rethrow `error`. Only when the gateway refused the write (not when it may have happened),
// no record holds the number, and nobody took a newer one since. The claim ref is cleared, so the
// repair in allocateNumber leaves the counter alone afterwards. `n` may be undefined (no number).
async function giveBackNumber(db, me, projectId, key, n, error) {
  if (n && !error?.uncertain) {
    try {
      if (!(await numberWritten(db, me, projectId, SEQUENCES[key], n.claimRef, n.seq))) {
        await db.updateWhere("Sequence", { ItemId: { eq: n.sequenceId }, lastValue: { eq: n.seq }, claimRef: { eq: n.claimRef } }, me.tenantRole, {
          lastValue: n.seq - 1,
          claimRef: "",
          claimedAt: new Date().toISOString()
        });
      }
    } catch {
      // The save error is what the caller needs to see; a number left taken is repaired later.
    }
  }
  throw error;
}

// ---------- handler shell ----------
// actions: { name: async (args, env) => result }, env = { ctx, me, db }. `db` is created only when
// an action needs it (service token costs one IAM call).
// A platform admin (Buildnexa operations). They belong to no company.
function platformCaller(ctx) {
  const roles = ctx.context.roles ?? [];
  if (!roles.includes("platform-admin")) throw new Refused("NOT_PLATFORM_ADMIN", "Only a platform admin can do this.");
  return { userId: ctx.context.userId, organizationId: ctx.context.organizationId, isPlatformAdmin: true };
}

// `who` says who may call: company people (default) or platform admins (platformCaller).
async function handle(input, ctx, label, actions, who = caller) {
  const args = (input && input.method ? input.body : input) ?? {};
  try {
    const action = actions[args.action];
    if (!action) return { ok: false, code: "BAD_ACTION", error: "Unknown action." };
    const me = who(ctx);
    const db = client(ctx, await serviceToken(ctx));
    return await action(args, { ctx, me, db });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, code: error.code, error: error.message };
    ctx.log.error(`${label} failed`, { action: args.action, message: error.message });
    return { ok: false, code: "FAILED", error: "Something went wrong. Please try again." };
  }
}

// Who may do what: the ONE permission table for the Functions and the screens.
// Source: the client's spec (docs/permissions/Buildnexa_RBAC_Role_and_Permission_Specification.pdf),
// agreed adjustments in docs/permissions/PERMISSIONS.md.
// - Functions: tools/sync-functions.mjs copies this file into every Function's shared block.
// - Screens: src/lib/permissions.ts imports it, so a button and the server never disagree.
//
// Roles are bundles of permission keys. Code checks keys (`projectCan(role, "rfi.close")`), never
// role names, so a custom role later is one more entry here.
// Keys ending in _assigned, _own, _involved or _relevant are the spec's "Limited": the key is
// granted, and the module's Function also checks that the record belongs to the person or their
// company. Keys for modules not built yet are refined when the module is built.
//
// Company Admins and Platform Admins get NO project content from their company or platform role:
// RFIs, documents, logs and budgets need a project role (spec §6, "Company Admin access").

const PROJECT_ROLES = ["project-manager", "superintendent", "document-controller", "field-user", "design-reviewer", "owner-viewer"];
// People from partner companies (subcontractor, design firm, owner) work in these roles only.
const PARTNER_PROJECT_ROLES = ["field-user", "design-reviewer", "owner-viewer"];

const PM = "project-manager";
const SUPT = "superintendent";
const DC = "document-controller";
const SUB = "field-user";
const DESIGN = "design-reviewer";
const OWNER = "owner-viewer";
const ALL = PROJECT_ROLES;

// permission key -> project roles that hold it
const PROJECT_PERMISSIONS = {
  // Project
  "project.view": ALL,
  "project.update": [PM],
  "project.manage_members": [PM],
  // RFIs
  "rfi.view": [PM, SUPT, DC, DESIGN, OWNER],
  "rfi.view_involved": [SUB], // created by me or my company, or involving me
  "rfi.create": [PM, SUPT, DC, SUB],
  "rfi.respond": [PM, SUPT, DC],
  "rfi.respond_assigned": [SUB, DESIGN], // only when assigned or holding the ball
  "rfi.edit": [PM], // subject, question, due date and people after submit (drafts: the creator too)
  "rfi.reassign": [PM], // the GC creator may also pass the ball on their own RFI
  "rfi.mark_official": [PM],
  "rfi.mark_official_own": [DESIGN], // their own response only
  "rfi.close": [PM], // the creator may also close their own RFI (checked per record)
  "rfi.void": [PM], // the creator may also void their own draft
  "rfi.reopen": [PM],
  "rfi.see_cost": [PM, SUPT, DC, OWNER],
  "rfi.see_internal": [PM, SUPT, DC],
  // Drawings
  "drawing.view": [PM, SUPT, DC, DESIGN, OWNER],
  "drawing.view_relevant": [SUB],
  "drawing.pin": [PM, SUPT, DC, SUB], // DC added 2026-11-25 (P8, client agreed)
  "drawing.upload": [PM, DC, DESIGN], // design: revisions of their own discipline
  "drawing.manage_versions": [PM, DC], // supersede, void, register
  // Markups (F2, docs/R2_DRAWINGS_PLAN.md, decisions D1-D2 of 17 Dec 2026): everyone who opens a sheet
  // draws private markups; the GC team and the designer share theirs with the team; the PM and the
  // document controller may remove a shared markup that is wrong or out of date.
  "drawing.markup": ALL,
  "drawing.share_markup": [PM, SUPT, DC, DESIGN],
  "drawing.remove_shared_markup": [PM, DC],
  // Scale (F3): the GC team and the designer set a revision's scale for everyone; the others set one
  // just for themselves in their browser.
  "drawing.set_scale": [PM, SUPT, DC, DESIGN],
  // Sheet links (F4): who fixes the links found on a drawing (adds one by hand, hides a wrong one).
  "drawing.edit_links": [PM, DC, DESIGN],
  // Revision impact (2026-11-27): the GC team follows up a new revision (who confirmed, reminders,
  // flagged pins still valid); each subcontractor company confirms it builds to the new revision.
  "drawing.follow_up_revision": [PM, SUPT, DC],
  "drawing.confirm_revision": [SUB],
  // Approval (docs/RFI_ANSWER_WITH_REVISION_PLAN.md): a designer's new revision waits until one of
  // these approves it (it becomes current, everyone is told) or rejects it with a reason.
  "drawing.approve_revision": [PM, SUPT, DC],
  // Documents and photos
  "document.view": [PM, SUPT, DC, OWNER],
  "document.view_relevant": [SUB, DESIGN],
  "document.upload": [PM, SUPT, DC, SUB, DESIGN],
  "document.manage": [PM, DC], // every folder: upload, version, move, rename, trash, restore, new folders
  "document.folder_access": [PM], // who views and who uploads, per folder
  "photo.view": [PM, SUPT, DC, DESIGN, OWNER],
  "photo.view_company": [SUB], // own company's photos, and photos on records they can open
  "photo.upload": [PM, SUPT, DC, SUB, DESIGN],
  "photo.manage": [PM, DC], // edit, tag and remove any photo, see and restore removed ones
  // Submittals
  "submittal.view": [PM, SUPT, DC, DESIGN, OWNER],
  "submittal.view_own": [SUB],
  "submittal.manage": [PM, DC],
  "submittal.upload_own": [SUB],
  "submittal.review": [PM, DESIGN], // design: when assigned; the PM may decide for the design team
  "submittal.void": [PM],
  "submittal.comment": [PM, SUPT, DC, DESIGN, SUB], // subcontractors on their company's; the owner reads only
  "submittal.see_internal": [PM, SUPT, DC], // internal notes
  // Daily logs
  "daily_log.view": [PM, SUPT, DC], // every section, drafts included
  "daily_log.view_submitted": [OWNER], // submitted logs only; designers get none (decided 2026-11-26)
  "daily_log.create": [PM, SUPT], // open a day, fill the sections and every company's crew, submit
  "daily_log.crew_own": [SUB], // the day's header and their own company's crew and notes
  "daily_log.correct": [PM], // audited correction after submit, reason required
  // Punch list
  "punch_item.view": [PM, SUPT, DC, DESIGN, OWNER],
  "punch_item.view_assigned": [SUB],
  "punch_item.create": [PM, SUPT],
  "punch_item.assign": [PM, SUPT],
  "punch_item.close": [PM, SUPT],
  "punch_item.update_assigned": [SUB],
  "punch_item.void": [PM], // the creator may also void their own item while it is still open
  // Inspections (decided 2026-12-13): the PM and the superintendent run them (create, answer, sign
  // off, re-inspect); the DC reads; a subcontractor reads its company's; the owner signed-off ones.
  "inspection.view": [PM, SUPT, DC],
  "inspection.view_own": [SUB],
  "inspection.view_signed_off": [OWNER],
  "inspection.run": [PM, SUPT],
  "inspection.void": [PM],
  // Budget
  "budget.view": [PM],
  "budget.manage": [PM],
  "budget.view_summary": [OWNER],
  // Change orders
  "change_order.view": [PM, SUPT, DC, DESIGN, OWNER],
  "change_order.create": [PM],
  "change_order.approve": [PM], // within thresholds, never their own (comes with change orders)
  "change_order.approve_assigned": [OWNER],
  // Meetings and tasks (docs/R2_MEETINGS_PLAN.md, decisions M1-M7): the contractor's team writes and
  // issues minutes and sees all of them; everyone else sees issued minutes they attended or got a
  // task from, and the tasks that are theirs or their company's.
  "meeting.view": [PM, SUPT, DC],
  "meeting.view_involved": [SUB, DESIGN, OWNER],
  "meeting.run": [PM, SUPT, DC],
  "task.view": [PM, SUPT, DC],
  "task.view_own": [SUB, DESIGN, OWNER],
  "task.create": [PM, SUPT, DC],
  "task.complete_assigned": ALL,
  // Reports
  "report.view": [PM, OWNER],
  "report.view_relevant": [SUPT, DC, SUB, DESIGN],
  "report.export": [PM],
  "report.send": [PM, SUPT] // email a built PDF report to people on the team (Block B, part 1)
};

// Company and platform permissions, from the IAM account roles.
const ACCOUNT_PERMISSIONS = {
  "company.manage_people": ["company-admin"],
  "company.manage_partners": ["company-admin"],
  "company.settings": ["company-admin"],
  "project.create": ["company-admin"],
  "project.create_when_allowed": ["staff"], // staff whose admin ticked "can create projects"
  "project.list_all": ["company-admin"], // project list and teams, not their content
  "project.manage_members_any": ["company-admin"],
  "platform.manage_companies": ["platform-admin"],
  "platform.manage_admins": ["platform-admin"]
};

/** Does this project role (the person's role on ONE project) hold the permission? */
function projectCan(projectRole, key) {
  return Boolean(projectRole) && (PROJECT_PERMISSIONS[key] ?? []).includes(projectRole);
}

/** Does any of these IAM account roles hold the company or platform permission? */
function accountCan(accountRoles, key) {
  const holders = ACCOUNT_PERMISSIONS[key] ?? [];
  return (accountRoles ?? []).some((r) => holders.includes(r));
}

/** Every permission key of a project role, in table order (the Company admin › Roles tab). */
function projectPermissionsOf(projectRole) {
  return Object.keys(PROJECT_PERMISSIONS).filter((key) => PROJECT_PERMISSIONS[key].includes(projectRole));
}

/**
 * May a person hold this project role? `companyRelation` is their company's relation to the
 * customer: "self" for the customer's own staff, otherwise sub | design | owner | supplier.
 * People from partner companies only get the partner roles (never PM, Superintendent, DC).
 */
function mayHoldProjectRole(companyRelation, projectRole) {
  if (!PROJECT_ROLES.includes(projectRole)) return false;
  const isPartner = Boolean(companyRelation) && companyRelation !== "self";
  return !isPartner || PARTNER_PROJECT_ROLES.includes(projectRole);
}
// <<< shared

const TEAM_FIELDS = "ItemId userId displayName email companyId companyName companyRelation role status";
const PREF_FIELDS = "ItemId userId emailEnabled";
const EVENT_FIELDS = "ItemId recordId action actorUserId actorName at summary reason fromStatus toStatus";
const MEETING_FIELDS =
  "ItemId projectId number seq version clientRequestId title heldOn location attendees { userId name companyName } guests notesB64 summary " +
  "decisions actions { id title details ownerUserId ownerName dueDate source taskId taskNumber } openQuestions status aiDrafted " +
  "createdByUserId createdByName createdAt issuedAt issuedByUserId issuedByName " +
  "attachments { fileId thumbnailFileId fileName contentType sizeBytes uploadedBy uploadedAt }";
const TASK_FIELDS =
  "ItemId projectId number seq version clientRequestId title details assigneeUserId assigneeName assigneeCompanyId assigneeCompanyName dueDate " +
  "status meetingId meetingNumber createdByUserId createdByName createdAt doneAt doneByUserId doneByName doneNote";

const MAX_ACTIONS = 30;
const MAX_DECISIONS = 50;
const MAX_ATTENDEES = 60;
const MAX_NOTES_B64 = 160_000; // about 120,000 characters of notes or transcript
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const longText = (v, max) => String(v ?? "").trim().slice(0, max);
const actor = (c) => c.mine.displayName || "Someone";
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function todayIn(timeZone) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}
// 2026-12-19 -> 19 Dec 2026 (notices are English for now, like every other module's).
function dayText(iso) {
  if (!DAY.test(String(iso ?? ""))) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1]} ${y}`;
}
function dayInput(v, what, { required = false } = {}) {
  const s = String(v ?? "").trim();
  if (!s) {
    if (required) throw new Refused("NO_DATE", `${what} is missing.`);
    return "";
  }
  if (!DAY.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) throw new Refused("BAD_DATE", `${what} isn't a date.`);
  return s;
}

// ---------- who is asking, on which project ----------
async function projectContext(db, me, projectId, { write = false } = {}) {
  const id = String(projectId ?? "");
  if (!id) throw new Refused("NOT_FOUND", "Choose a project first.");
  const [projects, team] = await Promise.all([
    db.list("Project", "ItemId number name status timezone", me.tenantRole, { ItemId: id }),
    db.list("ProjectMember", TEAM_FIELDS, me.tenantRole, { projectId: id })
  ]);
  const project = projects[0];
  if (!project) throw new Refused("NOT_FOUND", "This project is not in your company.");
  const active = team.filter((r) => r.status === "active");
  const mine = active.find((r) => r.userId === me.userId);
  if (!mine) throw new Refused("NOT_ON_PROJECT", "You're not on this project's team. Meetings and tasks are open to the project team only.");
  const archived = project.status === "archived";
  if (write && archived) throw new Refused("ARCHIVED", "This project is archived and read-only.");
  const role = mine.role;
  return {
    me,
    project,
    projectId: id,
    active,
    mine,
    role,
    archived,
    today: todayIn(project.timezone),
    // Meetings: the contractor's team sees all and writes; the others see what they were part of.
    allMeetings: projectCan(role, "meeting.view"),
    someMeetings: projectCan(role, "meeting.view") || projectCan(role, "meeting.view_involved"),
    runner: !archived && projectCan(role, "meeting.run"),
    // Tasks.
    allTasks: projectCan(role, "task.view"),
    someTasks: projectCan(role, "task.view") || projectCan(role, "task.view_own"),
    tasker: !archived && projectCan(role, "task.create"),
    completer: !archived && projectCan(role, "task.complete_assigned")
  };
}

const memberOf = (c, userId) => c.active.find((r) => r.userId === userId);
const person = (m) => ({ userId: m.userId, displayName: m.displayName ?? "", role: m.role, companyId: m.companyId ?? "", companyName: m.companyName ?? "" });

// ---------- what a person sees ----------
const partOf = (m, c) => (m.attendees ?? []).some((a) => a.userId === c.me.userId) || (m.actions ?? []).some((a) => a.ownerUserId === c.me.userId);
function seesMeeting(m, c) {
  if (m.status === "void") return false;
  if (c.allMeetings) return true;
  return c.someMeetings && m.status === "issued" && partOf(m, c);
}
function seesTask(t, c) {
  if (t.status === "void") return false;
  if (c.allTasks) return true;
  if (!c.someTasks) return false;
  return t.assigneeUserId === c.me.userId || t.createdByUserId === c.me.userId || (Boolean(t.assigneeCompanyId) && t.assigneeCompanyId === c.mine.companyId);
}

function presentMeeting(m, c, { full = false } = {}) {
  const { tenantRole: _t, notesB64, clientRequestId: _r, ...out } = m;
  const draft = m.status === "draft";
  const actions = (m.actions ?? []).map((a) => ({
    id: a.id ?? "",
    title: a.title ?? "",
    details: a.details ?? "",
    ownerUserId: a.ownerUserId ?? "",
    ownerName: a.ownerName ?? "",
    dueDate: a.dueDate ?? "",
    source: c.allMeetings ? a.source ?? "" : "",
    taskId: a.taskId ?? "",
    taskNumber: a.taskNumber ?? ""
  }));
  return {
    ...out,
    version: Number(m.version ?? 0),
    attendees: (m.attendees ?? []).map((a) => ({ userId: a.userId ?? "", name: a.name ?? "", companyName: a.companyName ?? "" })),
    guests: m.guests ?? "",
    summary: m.summary ?? "",
    decisions: Array.isArray(m.decisions) ? m.decisions : [],
    openQuestions: Array.isArray(m.openQuestions) ? m.openQuestions : [],
    actions,
    aiDrafted: m.aiDrafted === true,
    // Files of the minutes (R2): uploaded here or attached from Documents; seen by all who see the minutes.
    attachments: (m.attachments ?? []).map((a) => ({ fileId: a.fileId ?? "", thumbnailFileId: a.thumbnailFileId ?? "", fileName: a.fileName ?? "", contentType: a.contentType ?? "", sizeBytes: Number(a.sizeBytes ?? 0), uploadedBy: a.uploadedBy ?? "", uploadedAt: a.uploadedAt ?? "" })),
    // The pasted notes are the writer's working paper: the contractor's team only, on the detail.
    notesB64: full && c.allMeetings ? notesB64 ?? "" : undefined,
    hasNotes: c.allMeetings ? Boolean(notesB64) : undefined,
    can: {
      edit: c.runner && draft,
      issue: c.runner && draft,
      discard: c.runner && draft
    }
  };
}

function presentTask(t, c) {
  const { tenantRole: _t, clientRequestId: _r, ...out } = t;
  const open = t.status === "open";
  const mine = t.assigneeUserId === c.me.userId;
  return {
    ...out,
    version: Number(t.version ?? 0),
    details: t.details ?? "",
    dueDate: t.dueDate ?? "",
    late: open && Boolean(t.dueDate) && t.dueDate < c.today,
    mine,
    can: {
      complete: open && !c.archived && ((mine && c.completer) || c.tasker),
      reopen: t.status === "done" && c.tasker,
      edit: open && c.tasker,
      void: t.status !== "void" && c.tasker
    }
  };
}

const history = (db, c, recordType, r, action, summary, extra = {}) =>
  db.audit(c.me, { projectId: c.projectId, recordType, recordId: r.ItemId, recordNumber: r.number || undefined, action, actorName: actor(c), summary, reason: extra.reason, fromStatus: extra.fromStatus, toStatus: extra.toStatus });

// ---------- reading ----------
const loadMeetings = (db, c, where = {}) => db.list("Meeting", MEETING_FIELDS, c.me.tenantRole, { projectId: c.projectId, ...where });
const loadTasks = (db, c, where = {}) => db.list("Task", TASK_FIELDS, c.me.tenantRole, { projectId: c.projectId, ...where });

async function loadMeeting(db, c, meetingId) {
  const [m] = await loadMeetings(db, c, { ItemId: String(meetingId ?? "") });
  if (!m || !seesMeeting(m, c)) throw new Refused("NOT_FOUND", "These minutes don't exist, or you can't open them.");
  return m;
}
async function loadTask(db, c, taskId) {
  const [t] = await loadTasks(db, c, { ItemId: String(taskId ?? "") });
  if (!t || !seesTask(t, c)) throw new Refused("NOT_FOUND", "This task doesn't exist, or you can't open it.");
  return t;
}

const byNewest = (a, b) => String(b.heldOn ?? "").localeCompare(String(a.heldOn ?? "")) || Number(b.seq ?? 0) - Number(a.seq ?? 0);
// Open first (late, then by due date, undated last), then done by when.
function byUrgency(a, b) {
  const open = (t) => (t.status === "open" ? 0 : 1);
  if (open(a) !== open(b)) return open(a) - open(b);
  if (open(a) === 0) return String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999")) || Number(a.seq ?? 0) - Number(b.seq ?? 0);
  return String(b.doneAt ?? "").localeCompare(String(a.doneAt ?? ""));
}

async function detail(db, c, meetingOrId) {
  const m = typeof meetingOrId === "string" ? await loadMeeting(db, c, meetingOrId) : meetingOrId;
  const fileIds = (m.attachments ?? []).flatMap((a) => [a.fileId, a.thumbnailFileId]).filter(Boolean);
  const [events, tasks, files] = await Promise.all([
    c.allMeetings ? db.list("ActivityEvent", EVENT_FIELDS, c.me.tenantRole, { projectId: c.projectId, recordId: m.ItemId }) : [],
    m.status === "issued" ? loadTasks(db, c, { meetingId: m.ItemId }) : [],
    fileIds.length ? db.downloadUrls(fileIds).catch(() => ({})) : {}
  ]);
  return {
    ok: true,
    meeting: presentMeeting(m, c, { full: true }),
    files,
    tasks: tasks.filter((t) => seesTask(t, c)).sort(byUrgency).map((t) => presentTask(t, c)),
    history: events
      .map(({ ItemId, action, actorUserId, actorName, at, summary, reason, fromStatus, toStatus }) => ({ ItemId, action, actorUserId, actorName, at, summary, reason, fromStatus, toStatus }))
      .sort((a, b) => String(a.at).localeCompare(String(b.at)))
  };
}

async function list(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const [meetings, tasks] = await Promise.all([c.someMeetings ? loadMeetings(db, c) : [], c.someTasks ? loadTasks(db, c) : []]);
  return {
    ok: true,
    role: c.role,
    archived: c.archived,
    today: c.today,
    myUserId: me.userId,
    can: { run: c.runner, createTask: c.tasker, seeAllTasks: c.allTasks },
    people: c.active.map(person).sort((a, b) => a.displayName.localeCompare(b.displayName)),
    meetings: meetings.filter((m) => seesMeeting(m, c)).sort(byNewest).map((m) => presentMeeting(m, c)),
    tasks: tasks.filter((t) => seesTask(t, c)).sort(byUrgency).map((t) => presentTask(t, c))
  };
}

async function get(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  return detail(db, c, String(args.meetingId ?? ""));
}

// ---------- writing minutes ----------
function lines(raw, max, each, what) {
  const list = (Array.isArray(raw) ? raw : []).map((x) => text(x, each)).filter(Boolean);
  if (list.length > max) throw new Refused("TOO_MANY", `Keep it to ${max} ${what}.`);
  return list;
}

// The draft's fields from the request. Owners must be active people on the project; an action may
// stay without an owner or a date while it is a draft (issue asks for the owner).
function meetingInput(c, args, existing) {
  const title = text(args.title, 160);
  if (!title) throw new Refused("NO_TITLE", "Give the meeting a title.");
  const heldOn = dayInput(args.heldOn, "The meeting date", { required: true });
  const ids = [...new Set((Array.isArray(args.attendeeUserIds) ? args.attendeeUserIds : []).map(String))];
  if (ids.length > MAX_ATTENDEES) throw new Refused("TOO_MANY", `Keep it to ${MAX_ATTENDEES} attendees.`);
  const attendees = ids.map((u) => {
    const m = memberOf(c, u);
    // Someone who has left the project stays on a draft they were already on.
    const was = (existing?.attendees ?? []).find((a) => a.userId === u);
    if (!m && !was) throw new Refused("NOT_ON_PROJECT", "An attendee is no longer on this project. Reload and choose again.");
    return m ? { userId: m.userId, name: m.displayName ?? "", companyName: m.companyName ?? "" } : was;
  });
  const notesB64 = String(args.notesB64 ?? existing?.notesB64 ?? "");
  if (notesB64.length > MAX_NOTES_B64) throw new Refused("TOO_LONG", "The notes are too long. Keep the part that matters and paste again.");
  if (!BASE64.test(notesB64)) throw new Refused("BAD_NOTES", "The notes couldn't be read. Paste them again.");
  const rawActions = Array.isArray(args.actions) ? args.actions : [];
  if (rawActions.length > MAX_ACTIONS) throw new Refused("TOO_MANY", `Keep it to ${MAX_ACTIONS} actions per meeting.`);
  const seen = new Set();
  const actions = rawActions.map((a) => {
    const t = text(a?.title, 200);
    if (!t) throw new Refused("NO_ACTION_TITLE", "Every action needs a few words on what is to be done.");
    let id = text(a?.id, 64);
    if (!id || seen.has(id)) id = crypto.randomUUID();
    seen.add(id);
    const ownerUserId = String(a?.ownerUserId ?? "");
    const owner = ownerUserId ? memberOf(c, ownerUserId) : undefined;
    if (ownerUserId && !owner) throw new Refused("NOT_ON_PROJECT", `"${t}" is given to someone who is not on this project any more. Choose another person.`);
    return {
      id,
      title: t,
      details: longText(a?.details, 2000),
      ownerUserId: owner?.userId ?? "",
      ownerName: owner?.displayName ?? "",
      dueDate: dayInput(a?.dueDate, `The due date of "${t}"`),
      source: text(a?.source, 400),
      taskId: "",
      taskNumber: ""
    };
  });
  return {
    title,
    heldOn,
    location: text(args.location, 160),
    attendees,
    guests: text(args.guests, 600),
    notesB64,
    summary: longText(args.summary, 4000),
    decisions: lines(args.decisions, MAX_DECISIONS, 600, "decisions"),
    actions,
    openQuestions: lines(args.openQuestions, MAX_DECISIONS, 600, "open questions"),
    aiDrafted: args.aiDrafted === undefined ? existing?.aiDrafted === true : args.aiDrafted === true
  };
}

// Writes the fields, +1 on version, matched on the version (and status) the caller read.
async function writeRow(db, c, schema, row, patch, extra = {}) {
  const version = Number(row.version ?? 0);
  const next = { ...patch, version: version + 1, lastChange: { kind: extra.kind ?? "edited", nonce: crypto.randomUUID(), actorUserId: c.me.userId, fromStatus: extra.fromStatus ?? "", toStatus: extra.toStatus ?? "" } };
  const where = { ItemId: { eq: row.ItemId }, version: { eq: version } };
  if (extra.fromStatus) where.status = { eq: extra.fromStatus };
  const won = await db.updateWhere(schema, where, c.me.tenantRole, next);
  if (won !== 1) throw new Refused("CHANGED", `${row.number || "This record"} changed while you were looking at it. It has been reloaded.`);
  return { ...row, ...next };
}
function sameVersion(row, args) {
  if (args.version !== undefined && Number(args.version) !== Number(row.version ?? 0)) throw new Refused("CHANGED", `${row.number || "This record"} changed while you were looking at it. It has been reloaded.`);
}

async function save(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.runner) throw new Refused("NOT_ALLOWED", "Minutes are written by the project manager, the superintendent or the document controller.");
  const id = String(args.meetingId ?? "");
  if (id) {
    const existing = await loadMeeting(db, c, id);
    if (existing.status !== "draft") throw new Refused("ISSUED", `${existing.number} is issued. Issued minutes are a record and aren't edited.`);
    sameVersion(existing, args);
    const v = meetingInput(c, args, existing);
    const files = await acceptAttachments(db, me, c.projectId, args.attachments, existing.attachments ?? []);
    if (files) v.attachments = files;
    const changed = Object.keys(v).filter((k) => JSON.stringify(v[k] ?? "") !== JSON.stringify(existing[k] ?? ""));
    let m = existing;
    if (changed.length) {
      m = await writeRow(db, c, "Meeting", existing, v);
      await history(db, c, "meeting", m, "edited", `${actor(c)} edited the draft of ${m.number}`);
    }
    if (args.issue === true) return { ...(await issueMeeting(db, c, m)), created: false };
    return { ...(await detail(db, c, m)), created: false };
  }
  const clientRequestId = text(args.clientRequestId, 64) || crypto.randomUUID();
  const earlier = await db.list("Meeting", "ItemId", me.tenantRole, { projectId: c.projectId, clientRequestId });
  if (earlier[0]) {
    // The same request again (a retry): the draft is there; issue it if that was asked and is still open.
    const again = await loadMeeting(db, c, earlier[0].ItemId);
    if (args.issue === true) return { ...(await issueMeeting(db, c, again)), created: false };
    return { ...(await detail(db, c, again)), created: false };
  }
  const v = meetingInput(c, args);
  v.attachments = (await acceptAttachments(db, me, c.projectId, args.attachments)) ?? [];
  const n = await allocateNumber(db, me, c.projectId, "meeting", clientRequestId);
  const row = {
    tenantRole: me.tenantRole,
    projectId: c.projectId,
    number: n.number,
    seq: n.seq,
    version: 0,
    clientRequestId,
    ...v,
    status: "draft",
    createdByUserId: me.userId,
    createdByName: actor(c),
    createdAt: new Date().toISOString(),
    issuedByUserId: "",
    issuedByName: "",
    lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: me.userId }
  };
  let itemId;
  try {
    itemId = await db.insert("Meeting", row);
  } catch (error) {
    await giveBackNumber(db, me, c.projectId, "meeting", n, error);
  }
  const m = { ...row, ItemId: itemId };
  await history(db, c, "meeting", m, "created", `${actor(c)} started the minutes ${m.number} · ${m.title}${m.aiDrafted ? " (from an AI draft)" : ""}`, { toStatus: "draft" });
  if (args.issue === true) return { ...(await issueMeeting(db, c, m)), created: true };
  return { ...(await detail(db, c, m)), created: true };
}

// Upload links for files of a draft's minutes (the writers only); the files are attached by `save`.
async function uploadLinks(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.runner) throw new Refused("NOT_ALLOWED", "Minutes are written by the project manager, the superintendent or the document controller.");
  return { ok: true, uploads: await issueUploads(db, me, c.projectId, args.files, "meeting") };
}

async function discard(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.runner) throw new Refused("NOT_ALLOWED", "Minutes are written by the project manager, the superintendent or the document controller.");
  const m = await loadMeeting(db, c, args.meetingId);
  if (m.status !== "draft") throw new Refused("ISSUED", `${m.number} is issued. Issued minutes stay on record.`);
  sameVersion(m, args);
  await writeRow(db, c, "Meeting", m, { status: "void" }, { kind: "discarded", fromStatus: "draft", toStatus: "void" });
  await history(db, c, "meeting", m, "discarded", `${actor(c)} discarded the draft of ${m.number}`, { fromStatus: "draft", toStatus: "void" });
  return { ok: true, meetingId: m.ItemId };
}

// ---------- tasks ----------
// A new Task row. `key` makes the create safe to repeat: the same key never makes a second task.
async function createTask(db, c, key, fields) {
  const earlier = await db.list("Task", TASK_FIELDS, c.me.tenantRole, { projectId: c.projectId, clientRequestId: key });
  if (earlier[0]) return { task: earlier[0], created: false };
  const n = await allocateNumber(db, c.me, c.projectId, "task", key);
  const row = {
    tenantRole: c.me.tenantRole,
    projectId: c.projectId,
    number: n.number,
    seq: n.seq,
    version: 0,
    clientRequestId: key,
    title: fields.title,
    details: fields.details ?? "",
    assigneeUserId: fields.assignee.userId,
    assigneeName: fields.assignee.displayName ?? "",
    assigneeCompanyId: fields.assignee.companyId ?? "",
    assigneeCompanyName: fields.assignee.companyName ?? "",
    dueDate: fields.dueDate ?? "",
    status: "open",
    meetingId: fields.meetingId ?? "",
    meetingNumber: fields.meetingNumber ?? "",
    createdByUserId: c.me.userId,
    createdByName: actor(c),
    createdAt: new Date().toISOString(),
    doneByUserId: "",
    doneByName: "",
    doneNote: "",
    lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: c.me.userId }
  };
  let itemId;
  try {
    itemId = await db.insert("Task", row);
  } catch (error) {
    await giveBackNumber(db, c.me, c.projectId, "task", n, error);
  }
  return { task: { ...row, ItemId: itemId }, created: true };
}

const meetingLink = (c, m) => `/meetings/${encodeURIComponent(m.ItemId)}?project=${encodeURIComponent(c.projectId)}`;
const taskLink = (c, t) => `/tasks?project=${encodeURIComponent(c.projectId)}&task=${encodeURIComponent(t.ItemId)}`;
const dueText = (t) => (t.dueDate ? `, due ${dayText(t.dueDate)}` : "");

// Draft → issued: every action becomes a task, then the people hear. Safe to run again after a
// crash halfway: a task already made for an action is found by its key and not made twice.
async function issue(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.runner) throw new Refused("NOT_ALLOWED", "Minutes are issued by the project manager, the superintendent or the document controller.");
  const m = await loadMeeting(db, c, args.meetingId);
  if (m.status !== "issued") sameVersion(m, args);
  return issueMeeting(db, c, m);
}

async function issueMeeting(db, c, m) {
  const me = c.me;
  if (m.status === "issued") return { ...(await detail(db, c, m)), notified: { bell: 0, email: 0, failed: [] }, already: true };
  const actions = m.actions ?? [];
  if (!(m.summary ?? "").trim() && !(m.decisions ?? []).length && !actions.length) throw new Refused("EMPTY", "These minutes are empty. Add a summary, a decision or an action first.");
  const owners = new Map();
  for (const a of actions) {
    const owner = a.ownerUserId ? memberOf(c, a.ownerUserId) : undefined;
    if (!owner) throw new Refused("NO_OWNER", a.ownerUserId ? `"${a.title}" is given to someone who is not on this project any more. Choose another person.` : `"${a.title}" has no owner yet. Every action needs one person.`);
    owners.set(a.id, owner);
  }
  const made = [];
  const issued = [];
  for (const a of actions) {
    const { task } = await createTask(db, c, `${m.ItemId}:${a.id}`, { title: a.title, details: a.details, assignee: owners.get(a.id), dueDate: a.dueDate, meetingId: m.ItemId, meetingNumber: m.number });
    made.push(task);
    issued.push({ ...a, taskId: task.ItemId, taskNumber: task.number });
  }
  const saved = await writeRow(db, c, "Meeting", m, { status: "issued", actions: issued, issuedAt: new Date().toISOString(), issuedByUserId: me.userId, issuedByName: actor(c) }, { kind: "issued", fromStatus: "draft", toStatus: "issued" });
  await history(db, c, "meeting", saved, "issued", `${actor(c)} issued ${saved.number} · ${saved.title}: ${plural((saved.decisions ?? []).length, "decision")}, ${plural(made.length, "task")}`, { fromStatus: "draft", toStatus: "issued" });
  await Promise.allSettled(made.map((t) => history(db, c, "task", t, "created", `${t.number} · ${t.title} for ${t.assigneeName}${dueText(t)}, from ${saved.number}`, { toStatus: "open" })));

  // One message per person: task owners get their list, the other attendees get "minutes issued".
  const when = dayText(saved.heldOn);
  const link = meetingLink(c, saved);
  const messages = [];
  const told = new Set([me.userId]);
  const mineOf = new Map();
  for (const t of made) {
    if (!mineOf.has(t.assigneeUserId)) mineOf.set(t.assigneeUserId, []);
    mineOf.get(t.assigneeUserId).push(t);
  }
  for (const [userId, tasks] of mineOf) {
    const mbr = memberOf(c, userId);
    if (!mbr || told.has(userId)) continue;
    told.add(userId);
    messages.push({
      m: mbr,
      kind: "meeting.tasks_assigned",
      title: `${saved.number}: ${plural(tasks.length, "task")} for you`,
      body: `${actor(c)} issued the minutes of “${saved.title}”, held on ${when}. Your ${tasks.length === 1 ? "task" : "tasks"}: ${tasks.map((t) => `${t.number} ${t.title}${dueText(t)}`).join("; ")}.`.slice(0, 900),
      link,
      button: "Open the minutes"
    });
  }
  for (const a of saved.attendees ?? []) {
    const mbr = memberOf(c, a.userId);
    if (!mbr || told.has(a.userId)) continue;
    told.add(a.userId);
    messages.push({
      m: mbr,
      kind: "meeting.issued",
      title: `Minutes issued: ${saved.number} · ${saved.title}`,
      body: `${actor(c)} issued the minutes of the meeting on ${when}: ${plural((saved.decisions ?? []).length, "decision")}, ${plural(made.length, "task")}.`,
      link,
      button: "Open the minutes"
    });
  }
  const notified = { bell: 0, email: 0, failed: [] };
  await deliver(db, c, messages, notified);
  return { ...(await detail(db, c, saved)), notified };
}

function taskInput(c, args) {
  const title = text(args.title, 200);
  if (!title) throw new Refused("NO_TITLE", "Say in a few words what is to be done.");
  const assignee = memberOf(c, String(args.assigneeUserId ?? ""));
  if (!assignee) throw new Refused("NO_OWNER", "Choose the person who owes this task.");
  return { title, details: longText(args.details, 2000), assignee, dueDate: dayInput(args.dueDate, "The due date") };
}

async function saveTask(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.tasker) throw new Refused("NOT_ALLOWED", "Tasks are created and changed by the project manager, the superintendent or the document controller.");
  const notified = { bell: 0, email: 0, failed: [] };
  const id = String(args.taskId ?? "");
  if (!id) {
    const v = taskInput(c, args);
    const { task, created } = await createTask(db, c, text(args.clientRequestId, 64) || crypto.randomUUID(), v);
    if (created) {
      await history(db, c, "task", task, "created", `${actor(c)} created ${task.number} · ${task.title} for ${task.assigneeName}${dueText(task)}`, { toStatus: "open" });
      const mbr = memberOf(c, task.assigneeUserId);
      if (mbr && mbr.userId !== me.userId) {
        await deliver(db, c, [{ m: mbr, kind: "task.assigned", title: `New task for you: ${task.number} · ${task.title}`, body: `${actor(c)} gave you this task${dueText(task)}.${task.details ? ` ${task.details.slice(0, 400)}` : ""}`, link: taskLink(c, task), button: "Open the task" }], notified);
      }
    }
    return { ok: true, task: presentTask(task, c), created, notified };
  }
  const existing = await loadTask(db, c, id);
  if (existing.status !== "open") throw new Refused("NOT_OPEN", `${existing.number} is ${existing.status}. Reopen it to change it.`);
  sameVersion(existing, args);
  const v = taskInput(c, args);
  const patch = { title: v.title, details: v.details, assigneeUserId: v.assignee.userId, assigneeName: v.assignee.displayName ?? "", assigneeCompanyId: v.assignee.companyId ?? "", assigneeCompanyName: v.assignee.companyName ?? "", dueDate: v.dueDate };
  const changed = Object.keys(patch).filter((k) => String(patch[k] ?? "") !== String(existing[k] ?? ""));
  if (!changed.length) return { ok: true, task: presentTask(existing, c), created: false, notified };
  const task = await writeRow(db, c, "Task", existing, patch);
  const moved = existing.assigneeUserId !== task.assigneeUserId;
  await history(db, c, "task", task, moved ? "reassigned" : "edited", moved ? `${actor(c)} gave ${task.number} to ${task.assigneeName} (was ${existing.assigneeName})` : `${actor(c)} edited ${task.number} (${changed.filter((k) => !k.startsWith("assignee")).join(", ")})`);
  const messages = [];
  const now = memberOf(c, task.assigneeUserId);
  if (moved) {
    if (now && now.userId !== me.userId) messages.push({ m: now, kind: "task.assigned", title: `New task for you: ${task.number} · ${task.title}`, body: `${actor(c)} gave you this task${dueText(task)}. It was with ${existing.assigneeName} before.`, link: taskLink(c, task), button: "Open the task" });
    const before = memberOf(c, existing.assigneeUserId);
    if (before && before.userId !== me.userId) messages.push({ m: before, kind: "task.unassigned", title: `${task.number} is no longer yours`, body: `${actor(c)} gave "${task.title}" to ${task.assigneeName}.`, link: taskLink(c, task), button: "Open the task" });
  } else if (now && now.userId !== me.userId && (changed.includes("dueDate") || changed.includes("title") || changed.includes("details"))) {
    const what = changed.includes("dueDate") ? (task.dueDate ? `It is now due ${dayText(task.dueDate)}.` : "It has no due date any more.") : "The wording changed.";
    messages.push({ m: now, kind: "task.changed", title: `${task.number} changed: ${task.title}`, body: `${actor(c)} changed your task. ${what}`, link: taskLink(c, task), button: "Open the task" });
  }
  await deliver(db, c, messages, notified);
  return { ok: true, task: presentTask(task, c), created: false, notified };
}

// The two sides of a task hear about what the other did: its creator and its owner, never the
// person who did it.
function otherSide(c, t) {
  return [...new Set([t.createdByUserId, t.assigneeUserId])].filter((u) => u && u !== c.me.userId).map((u) => memberOf(c, u)).filter(Boolean);
}

async function completeTask(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const t = await loadTask(db, c, args.taskId);
  if (!presentTask(t, c).can.complete) {
    throw new Refused(t.status === "open" ? "NOT_ALLOWED" : "NOT_OPEN", t.status === "open" ? "A task is marked done by the person it is assigned to, or by the contractor's team." : `${t.number} is already ${t.status}.`);
  }
  sameVersion(t, args);
  const note = longText(args.note, 1000);
  const task = await writeRow(db, c, "Task", t, { status: "done", doneAt: new Date().toISOString(), doneByUserId: me.userId, doneByName: actor(c), doneNote: note }, { kind: "done", fromStatus: "open", toStatus: "done" });
  await history(db, c, "task", task, "done", `${actor(c)} marked ${task.number} done${note ? `: ${note.slice(0, 200)}` : ""}`, { fromStatus: "open", toStatus: "done" });
  const notified = { bell: 0, email: 0, failed: [] };
  await deliver(db, c, otherSide(c, task).map((m) => ({ m, kind: "task.done", title: `Done: ${task.number} · ${task.title}`, body: `${actor(c)} marked this task done${task.meetingNumber ? ` (from ${task.meetingNumber})` : ""}.${note ? ` Note: ${note.slice(0, 400)}` : ""}`, link: taskLink(c, task), button: "Open the task" })), notified);
  return { ok: true, task: presentTask(task, c), notified };
}

async function reopenTask(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const t = await loadTask(db, c, args.taskId);
  if (!presentTask(t, c).can.reopen) throw new Refused(t.status === "done" ? "NOT_ALLOWED" : "NOT_DONE", t.status === "done" ? "A task is reopened by the contractor's team." : `${t.number} is not done.`);
  sameVersion(t, args);
  // DateTime fields take null, never "" (the gateway refuses an empty date).
  const task = await writeRow(db, c, "Task", t, { status: "open", doneAt: null, doneByUserId: "", doneByName: "", doneNote: "" }, { kind: "reopened", fromStatus: "done", toStatus: "open" });
  await history(db, c, "task", task, "reopened", `${actor(c)} reopened ${task.number}`, { fromStatus: "done", toStatus: "open" });
  const notified = { bell: 0, email: 0, failed: [] };
  await deliver(db, c, otherSide(c, task).map((m) => ({ m, kind: "task.reopened", title: `Reopened: ${task.number} · ${task.title}`, body: `${actor(c)} reopened this task${dueText(task)}.`, link: taskLink(c, task), button: "Open the task" })), notified);
  return { ok: true, task: presentTask(task, c), notified };
}

async function voidTask(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const t = await loadTask(db, c, args.taskId);
  if (!presentTask(t, c).can.void) throw new Refused("NOT_ALLOWED", "A task is removed by the contractor's team.");
  sameVersion(t, args);
  const task = await writeRow(db, c, "Task", t, { status: "void" }, { kind: "removed", fromStatus: t.status, toStatus: "void" });
  await history(db, c, "task", task, "removed", `${actor(c)} removed ${task.number} · ${task.title}`, { fromStatus: t.status, toStatus: "void" });
  const notified = { bell: 0, email: 0, failed: [] };
  const owner = memberOf(c, t.assigneeUserId);
  if (t.status === "open" && owner && owner.userId !== me.userId) {
    await deliver(db, c, [{ m: owner, kind: "task.removed", title: `Removed: ${t.number} · ${t.title}`, body: `${actor(c)} removed this task. Nothing more is needed from you on it.`, link: `/tasks?project=${encodeURIComponent(c.projectId)}`, button: "Open your tasks" }], notified);
  }
  return { ok: true, task: { ...presentTask(task, c), can: { complete: false, reopen: false, edit: false, void: false } }, notified };
}

// Sends prepared messages ({ m: team member, kind, title, body, link, button }): one bell per
// identical message, one email per person who has emails on (never a shared "to" list). A notice
// that fails never undoes the change; it is reported in `result.failed`.
async function deliver(db, c, messages, result) {
  if (!messages.length) return;
  try {
    const prefs = await db.list("NotificationPreference", PREF_FIELDS, c.me.tenantRole).catch(() => []);
    const firstPref = new Map();
    for (const x of [...prefs].sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)))) if (!firstPref.has(x.userId)) firstPref.set(x.userId, x);
    const emailsOn = (u) => firstPref.get(u)?.emailEnabled !== false;
    const groups = new Map();
    for (const x of messages) {
      const key = `${x.kind}\n${x.title}\n${x.body}\n${x.link}`;
      if (!groups.has(key)) groups.set(key, { x, users: [] });
      groups.get(key).users.push(x.m.userId);
    }
    const tasks = [];
    for (const { x, users } of groups.values()) {
      tasks.push(db.notify(users, { title: x.title, body: x.body, link: x.link, projectId: c.projectId, kind: x.kind }).then(() => { result.bell += users.length; }));
    }
    for (const x of messages) {
      if (!x.m.email || !emailsOn(x.m.userId)) continue;
      const subject = `${c.project.number ? `[${c.project.number}] ` : ""}${x.title}`;
      tasks.push(db.mail(x.m.email, subject, {
        DisplayName: x.m.displayName || "",
        Heading: x.title,
        Text: x.body,
        ProjectName: c.project.name || "",
        ButtonLabel: x.button,
        ButtonUrl: `${db.appUrl}${x.link}`,
        SettingsUrl: `${db.appUrl}/inbox?tab=settings`
      }).then(() => { result.email += 1; }));
    }
    for (const r of await Promise.allSettled(tasks)) if (r.status === "rejected") result.failed.push(String(r.reason?.message ?? r.reason).slice(0, 200));
  } catch (error) {
    result.failed.push(String(error?.message ?? error).slice(0, 200));
  }
}

export default async function handler(input, ctx) {
  return handle(input, ctx, "meetings", {
    list: (args, { db, me }) => list(db, me, args),
    get: (args, { db, me }) => get(db, me, args),
    save: (args, { db, me }) => save(db, me, args),
    issue: (args, { db, me }) => issue(db, me, args),
    discard: (args, { db, me }) => discard(db, me, args),
    uploadLinks: (args, { db, me }) => uploadLinks(db, me, args),
    saveTask: (args, { db, me }) => saveTask(db, me, args),
    completeTask: (args, { db, me }) => completeTask(db, me, args),
    reopenTask: (args, { db, me }) => reopenTask(db, me, args),
    voidTask: (args, { db, me }) => voidTask(db, me, args)
  });
}
