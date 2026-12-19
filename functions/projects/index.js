// Projects (Phase 1): create a project and manage its team, as on the demo app's All projects and
// Directory pages. Reading projects and teams needs no Function: the app reads them directly
// (Project and ProjectMember are readable by everyone in the company organization).
// Called from the app with the signed-in user's token (blocksClient.logic.functions.call).
//
//   { action: "create", number, name, clientName?, projectType?, street, city, startDate, endDate,
//     timezone, stage, contractValue?, team?: [{ orgMemberId, role }] }  -> { projectId }
//   { action: "addMembers", projectId, team: [{ orgMemberId, role }] }
//   { action: "setRole", projectId, projectMemberId, role }
//   { action: "removeMember", projectId, projectMemberId }
//   { action: "notificationSettings" }                       -> { emailEnabled, reminderEmails }
//   { action: "setNotificationSettings", emailEnabled?, reminderEmails? } -> { emailEnabled, reminderEmails }
//     The caller's own notification settings (one row per person per company). Email is on unless
//     they turn it off; the bell is always on. The rfis Function reads them before it emails.
//   { action: "settings", projectId }                        -> { settings, general, canEdit }
//   { action: "updateSettings", projectId, settings: { rfiDefaultDueWorkingDays?,
//     submittalReviewWorkingDays?, punchDefaultDueDays?, trades?: [{ code, name, colour, isActive }],
//     punchChecklists?: [{ id?, name, items }], dailyLogChecklists?: [{ id?, name, items, everyDay }],
//     inspectionTemplates?: [{ id?, name, items }] } }   (inspection items: "# Heading" starts a section)
//                                                            -> { settings }
//     Project settings (Block A, Part 1): the due-date defaults and the trade categories punch items
//     use. The project's own Project Manager only (project.update). A trade code used by punch items
//     can be switched off but not removed. An empty trade list means the defaults (trades.js).
//   { action: "saveGeneral", projectId, general: { name?, clientName?, projectType?, street?, postalCode?,
//     city?, country?, stage?, startDate?, endDate?, currency?, timezone?, locale? } } -> { general, changed }
//     Block E, Part 1: the project's facts, PM only; the currency is fixed while the budget is locked.
//     Country US or DE, currency USD or EUR, locale en-US or de-DE (the MVP's two markets); working
//     days are Monday to Friday everywhere (the per-project calendar was removed on 7 Dec 2026).
//   { action: "savePlaces", projectId, places: [{ code, name, level, parentCode, sortOrder }] } -> { places, changed }
//     The Building › Level › Room tree; a code punch items or RFIs carry can be renamed, not removed.
//   { action: "activity", projectId, limit? }                 -> { role, events: [{ ItemId, recordType, recordId,
//     recordNumber, action, actorUserId, actorName, at, summary, reason, fromStatus, toStatus }] }
//     The project home's Recent activity (PRJ-02 §6): the newest history lines the caller may read.
//
// Security (docs/architecture/01 §3, §4.3, §4.4):
// - The caller's company is taken from THEIR token (their one `co-` role). Every read is filtered
//   to it and every write is stamped with it.
// - Create: company admins, or staff whose OrgMember has canCreateProjects. The creator becomes
//   the project's Project Manager.
// - Team changes: company admins (every project) or the project's own Project Manager.
// - Nobody changes or removes themselves; a project always keeps at least one Project Manager.
// - The service password (Blocks secret) is readable by the roles on its access list only, so
//   Blocks stops the run for anyone else before this code starts.
// Never returns or logs a token.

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

// >>> shared trades: functions/_shared/trades.js (copied by tools/sync-functions.mjs, do not edit here)
// Trade categories (Block A, Part 1): the per-project list a punch item's `trade` code comes from,
// kept in Project.settings.trades (TradeCategory Dto: code, name, colour, isActive). A project
// without a list uses DEFAULT_TRADES (every project made before the list existed). The Project
// Manager edits the list on the Project settings page (projects Function, updateSettings).
// Shared by the projects, punch and drawings Functions (copied in by tools/sync-functions.mjs
// between the "shared trades" markers) and by the screens (src/lib/trades.ts imports this file),
// so the server and the app agree on codes, names and colours.

const DEFAULT_TRADES = [
  { code: "EL", name: "Electrical", colour: "#f59e0b", isActive: true },
  { code: "PL", name: "Plumbing", colour: "#2563eb", isActive: true },
  { code: "HV", name: "HVAC", colour: "#0891b2", isActive: true },
  { code: "DR", name: "Drywall", colour: "#a16207", isActive: true },
  { code: "PA", name: "Paint", colour: "#db2777", isActive: true },
  { code: "FL", name: "Flooring", colour: "#7c3aed", isActive: true },
  { code: "CO", name: "Concrete", colour: "#6b7280", isActive: true },
  { code: "MA", name: "Masonry", colour: "#b91c1c", isActive: true },
  { code: "RO", name: "Roofing", colour: "#475569", isActive: true },
  { code: "CA", name: "Carpentry", colour: "#ca8a04", isActive: true },
  { code: "DW", name: "Doors and windows", colour: "#0d9488", isActive: true },
  { code: "LA", name: "Landscaping", colour: "#16a34a", isActive: true },
  { code: "SA", name: "Safety", colour: "#ea580c", isActive: true },
  { code: "CU", name: "Clean-up", colour: "#64748b", isActive: true },
  { code: "GE", name: "General", colour: "#1d4ed8", isActive: true }
];

/** A code is 2 or 3 capital letters (EL, HV, DRY). */
const TRADE_CODE = /^[A-Z]{2,3}$/;
const TRADE_COLOUR = /^#[0-9a-fA-F]{6}$/;
const TRADE_NAME_MAX = 40;
const MAX_TRADES = 40;
const FALLBACK_COLOUR = "#6b7280";

/** The project's trade list, cleaned: what its settings hold, else the defaults. */
function tradesOf(settings) {
  const raw = Array.isArray(settings?.trades) ? settings.trades : [];
  const list = raw
    .filter((t) => t && TRADE_CODE.test(String(t.code ?? "")))
    .map((t) => ({
      code: String(t.code),
      name: String(t.name ?? "").trim() || String(t.code),
      colour: TRADE_COLOUR.test(String(t.colour ?? "")) ? String(t.colour).toLowerCase() : FALLBACK_COLOUR,
      isActive: t.isActive !== false
    }));
  return list.length ? list : DEFAULT_TRADES;
}

/** The trades a new item may be given (the inactive ones stay on old items only). */
function activeTrades(trades) {
  return trades.filter((t) => t.isActive);
}

/**
 * The category behind a stored `trade` value: by code (EL), else by name (older items and a
 * company's trade text hold names such as "Electrical"), else the first category whose name the
 * text contains ("Electrical contractor"). Undefined when nothing matches.
 */
function tradeOf(trades, value) {
  const v = String(value ?? "").trim();
  if (!v) return undefined;
  const lower = v.toLowerCase();
  return (
    trades.find((t) => t.code.toLowerCase() === lower) ??
    trades.find((t) => t.name.toLowerCase() === lower) ??
    trades.find((t) => t.name.length >= 4 && lower.includes(t.name.toLowerCase()))
  );
}

/** The code to store for a value people typed or a company's trade text; "" when it matches nothing. */
function tradeCodeOf(trades, value) {
  return tradeOf(trades, value)?.code ?? "";
}
// <<< shared trades

// >>> shared calendar: functions/_shared/calendar.js (copied by tools/sync-functions.mjs, do not edit here)
// Working days and places per project. A working day is Monday to Friday: the MVP sells in the US
// and Germany, where the weekend is Saturday and Sunday, and public holidays are not tracked (the
// per-project WorkingCalendar with its weekend toggles and holiday presets was removed on 7 Dec
// 2026; Project.calendar stays in the schema but nothing reads it). Every due-date rule in the
// Functions goes through these helpers, and web/src/lib/workdays.ts counts the same days.
//
// Dates are "YYYY-MM-DD" strings in the project's timezone; the helpers never touch the clock.
// Copied into each Function's index.js by tools/sync-functions.mjs ("shared calendar" markers).

const dayOf = (iso) => new Date(`${String(iso).slice(0, 10)}T12:00:00Z`);
const isoOf = (d) => d.toISOString().slice(0, 10);

function addDays(iso, n) {
  const d = dayOf(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return isoOf(d);
}

/** Monday to Friday. */
function isWorkingDay(iso) {
  const day = dayOf(String(iso).slice(0, 10)).getUTCDay();
  return day !== 0 && day !== 6;
}

/** The same day if it is a working day, else the next one that is. */
function nextWorkingDay(iso) {
  let d = String(iso).slice(0, 10);
  let guard = 0;
  while (!isWorkingDay(d) && guard++ < 400) d = addDays(d, 1);
  return d;
}

/** The same day if it is a working day, else the previous one that is. */
function previousWorkingDay(iso) {
  let d = String(iso).slice(0, 10);
  let guard = 0;
  while (!isWorkingDay(d) && guard++ < 400) d = addDays(d, -1);
  return d;
}

/** Adds (or, for negative n, subtracts) working days; the result is always a working day. */
function addWorkingDays(iso, n) {
  let d = String(iso).slice(0, 10);
  let left = Math.abs(Number(n) || 0);
  const step = n < 0 ? -1 : 1;
  let guard = 0;
  while (left > 0 && guard++ < 5000) {
    d = addDays(d, step);
    if (isWorkingDay(d)) left -= 1;
  }
  return d;
}

/** Working days after `from` up to and including `to` (0 when `to` is not later). */
function workingDaysBetween(from, to) {
  let count = 0;
  let d = String(from).slice(0, 10);
  const end = String(to).slice(0, 10);
  let guard = 0;
  while (d < end && guard++ < 20000) {
    d = addDays(d, 1);
    if (isWorkingDay(d)) count += 1;
  }
  return count;
}

// ---------- places (Project settings › Places): the Building › Level › Room tree ----------
// Punch items, RFIs and crew rows carry a place's code; the name and the path are looked up when shown.
const PLACES_FIELDS = "places { code name level parentCode sortOrder }";
const PLACE_CODE = /^[A-Z0-9][A-Z0-9.\-]{0,23}$/;
const MAX_PLACES = 500;

/** The places a project's settings carry, cleaned and in order. */
function sitePlacesOf(settings) {
  const rows = Array.isArray(settings?.places) ? settings.places : [];
  return rows
    .filter((p) => p && typeof p.code === "string" && p.code)
    .map((p) => ({ code: String(p.code), name: String(p.name ?? ""), level: Number(p.level) || 1, parentCode: String(p.parentCode ?? ""), sortOrder: Number(p.sortOrder) || 0 }))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code));
}

/** A place code someone chose: "" clears it; anything else must be in the project's tree. */
function placeCodeInput(value, places) {
  const code = String(value ?? "").trim().toUpperCase().slice(0, 24);
  if (!code) return "";
  if (!places.some((p) => p.code === code)) throw new Refused("BAD_PLACE", `"${code}" is not one of this project's places. The project manager keeps the tree in Project settings.`);
  return code;
}

/** "Building A › Level 2 › Room 2.04" for a code ("" when unknown). */
function placePathOf(code, places) {
  const byCode = new Map(places.map((p) => [p.code, p]));
  const parts = [];
  let cur = byCode.get(code);
  let guard = 0;
  while (cur && guard++ < 5) {
    parts.unshift(cur.name || cur.code);
    cur = cur.parentCode ? byCode.get(cur.parentCode) : undefined;
  }
  return parts.join(" › ");
}
// <<< shared calendar

const STAGES = ["preconstruction", "construction", "closeout"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const ORG_FIELDS = "ItemId userId email displayName firstName lastName companyId companyName companyRelation orgRole canCreateProjects status";
const PM_FIELDS = "ItemId projectId userId orgMemberId displayName companyRelation role status";

const roleNotForPartner = () =>
  new Refused("PARTNER_ROLE", "People from partner companies can be Subcontractor, Designer/Consultant or Owner on a project, not Project Manager, Superintendent or Document Controller.");

const actorName = (orgMembers, me) => {
  const m = orgMembers.find((x) => x.userId === me.userId);
  return m ? personName(m) : undefined;
};

function checkTeam(team) {
  if (!Array.isArray(team)) return [];
  const seen = new Set();
  return team.map((t) => {
    const orgMemberId = String(t?.orgMemberId ?? "");
    const role = String(t?.role ?? "");
    if (!PROJECT_ROLES.includes(role)) throw new Refused("BAD_ROLE", "Choose a project role for every person.");
    if (seen.has(orgMemberId)) throw new Refused("DUPLICATE_PERSON", "A person is listed twice.");
    seen.add(orgMemberId);
    return { orgMemberId, role };
  });
}

function memberRow(me, projectId, m, role, now) {
  return {
    tenantRole: me.tenantRole,
    projectId,
    userId: m.userId,
    orgMemberId: m.ItemId,
    email: m.email,
    displayName: personName(m),
    companyId: m.companyId,
    companyName: m.companyName,
    companyRelation: m.companyRelation,
    role,
    status: "active",
    isBallInCourtEligible: true,
    joinedAt: now
  };
}

// Adds people to a project; someone removed earlier gets their row back with the new role.
async function addTeam(db, me, projectId, team, orgMembers, rows) {
  const now = new Date().toISOString();
  // Check everyone first, so a refused person never leaves the team half added.
  for (const t of team) {
    const m = orgMembers.find((x) => x.ItemId === t.orgMemberId && x.status !== "removed");
    if (!m) throw new Refused("NOT_IN_COMPANY", "One of these people is not in your company. Invite them in Company admin first.");
    if (!mayHoldProjectRole(m.companyRelation, t.role)) throw roleNotForPartner();
  }
  const added = [];
  for (const t of team) {
    const m = orgMembers.find((x) => x.ItemId === t.orgMemberId && x.status !== "removed");
    const existing = rows.find((r) => r.projectId === projectId && r.userId === m.userId);
    if (existing?.status === "active") continue;
    if (existing) await db.update("ProjectMember", existing.ItemId, me.tenantRole, { role: t.role, status: "active", joinedAt: now, removedAt: null, removedReason: null });
    else await db.insert("ProjectMember", memberRow(me, projectId, m, t.role, now));
    added.push({ name: personName(m), role: t.role, userId: m.userId, email: m.email });
  }
  return added;
}

// ---------- telling people they are on a project (bell + email) ----------
// Everyone just added to a team hears about it right away: a bell notice and an email that names
// the project and their role, with a link to the project. Never the person who added them, and
// emails follow each person's settings (email off = bell only). A failure here never fails the
// change: it comes back as `notified.failed` for support.
const ROLE_WORDS = {
  "project-manager": "Project Manager",
  superintendent: "Superintendent",
  "document-controller": "Document Controller",
  "field-user": "Subcontractor",
  "design-reviewer": "Designer / Consultant",
  "owner-viewer": "Owner"
};
// Mail escapes every template value itself, so values go in as plain text (a second escape showed "&amp;" in emails, fixed 17 Dec 2026).
const TELL_PREF_FIELDS = "ItemId userId emailEnabled";

async function tellAdded(db, me, project, added, actorName) {
  const result = { bell: 0, email: 0, failed: [] };
  const people = added.filter((a) => a.userId && a.userId !== me.userId);
  if (!people.length) return result;
  try {
    const prefs = await db.list("NotificationPreference", TELL_PREF_FIELDS, me.tenantRole).catch(() => []);
    // One row per person; if two were ever made, the first by id counts (as in the other Functions).
    const emailsOn = new Map();
    for (const p of [...prefs].sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)))) if (!emailsOn.has(p.userId)) emailsOn.set(p.userId, p.emailEnabled !== false);
    const link = `/?project=${project.ItemId}`;
    const who = actorName || "Your project manager";
    const tasks = people.map(async (a) => {
      const roleWord = ROLE_WORDS[a.role] ?? a.role;
      const title = `You're on ${project.number} ${project.name} as ${roleWord}`;
      const body = `${who} added you to the project team. Open the project to see what's yours.`;
      await db.notify([a.userId], { title, body, link, projectId: project.ItemId, kind: "project.added" });
      result.bell += 1;
      if (!a.email || emailsOn.get(a.userId) === false) return;
      await db.mail(a.email, `[${project.number}] ${title}`, {
        DisplayName: a.name || "",
        Heading: title,
        Text: body,
        ProjectName: project.name || "",
        ButtonLabel: "Open the project",
        ButtonUrl: `${db.appUrl}${link}`,
        SettingsUrl: `${db.appUrl}/inbox?tab=settings`
      });
      result.email += 1;
    });
    for (const r of await Promise.allSettled(tasks)) if (r.status === "rejected") result.failed.push(String(r.reason?.message ?? r.reason).slice(0, 200));
  } catch (error) {
    result.failed.push(String(error?.message ?? error).slice(0, 200));
  }
  return result;
}

async function create(ctx, db, me, args) {
  const number = String(args.number ?? "").trim();
  const projectName = String(args.name ?? "").trim();
  const street = String(args.street ?? "").trim();
  const city = String(args.city ?? "").trim();
  const startDate = String(args.startDate ?? "");
  const endDate = String(args.endDate ?? "");
  const stage = String(args.stage ?? "preconstruction");
  const contractValue = args.contractValue === undefined || args.contractValue === "" ? undefined : Number(args.contractValue);
  if (!number) throw new Refused("BAD_NUMBER", "Project number is required.");
  if (!projectName) throw new Refused("BAD_NAME", "Name is required.");
  if (!street) throw new Refused("BAD_ADDRESS", "Address is required.");
  if (!DATE.test(startDate) || !DATE.test(endDate)) throw new Refused("BAD_DATES", "Enter a start date and a planned completion date.");
  if (endDate <= startDate) throw new Refused("BAD_DATES", "End date must be after the start date.");
  if (!STAGES.includes(stage)) throw new Refused("BAD_STAGE", "Choose a stage.");
  if (contractValue !== undefined && !(Number.isFinite(contractValue) && contractValue >= 0)) throw new Refused("BAD_VALUE", "Contract value must be a positive number.");
  const team = checkTeam(args.team);
  // Where the project is and how it counts, as chosen in the wizard (the US + Germany lists in the app).
  const country = String(args.country ?? "").trim().toUpperCase() || "US";
  const currency = String(args.currency ?? "").trim().toUpperCase() || "USD";
  const timezone = String(args.timezone ?? "").trim() || "UTC";
  const locale = String(args.locale ?? "").trim() || "en-US";
  if (!COUNTRIES.includes(country)) throw new Refused("BAD_ADDRESS", "Country: US or DE.");
  if (!CURRENCIES.includes(currency)) throw new Refused("BAD_CURRENCY", "Currency: USD or EUR.");
  if (!LOCALES.includes(locale)) throw new Refused("BAD_LOCALE", "Number and date format: en-US or de-DE.");
  try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }); } catch { throw new Refused("BAD_TIMEZONE", `"${timezone}" is not a timezone (America/New_York, Europe/Berlin).`); }

  const [orgMembers, projects, company] = await Promise.all([
    db.list("OrgMember", ORG_FIELDS, me.tenantRole),
    db.list("Project", "ItemId number", me.tenantRole),
    db.list("Company", "ItemId name relation defaultLanguage", me.tenantRole)
  ]);
  const self = orgMembers.find((m) => m.userId === me.userId && m.status !== "removed" && m.status !== "deactivated");
  if (!self) throw new Refused("NOT_IN_COMPANY", "Your account has no member record in this company.");
  const mayCreate = accountCan(me.roles, "project.create") || (accountCan(me.roles, "project.create_when_allowed") && self.canCreateProjects === true);
  if (!mayCreate) throw new Refused("NOT_ALLOWED_TO_CREATE", "Only Company Admins and staff allowed to create projects can do this.");
  if (projects.some((p) => (p.number ?? "").toLowerCase() === number.toLowerCase())) {
    throw new Refused("DUPLICATE_PROJECT_NUMBER", "That project number already exists.");
  }

  const own = company.find((c) => c.relation === "self");
  const projectId = await db.insert("Project", {
    tenantRole: me.tenantRole,
    number,
    name: projectName,
    clientName: String(args.clientName ?? "").trim() || undefined,
    projectType: String(args.projectType ?? "").trim() || undefined,
    address: { street, city, country },
    status: "active",
    stage,
    startDate: `${startDate}T00:00:00Z`,
    endDate: `${endDate}T00:00:00Z`,
    currency,
    timezone,
    locale,
    defaultLanguage: own?.defaultLanguage || "en",
    contractValue,
    createdByUserId: me.userId,
    settings: { rfiDefaultDueWorkingDays: 7, submittalReviewWorkingDays: 10, punchDefaultDueDays: 7, changeOrderApprover: "owner-viewer", disciplines: [], trades: DEFAULT_TRADES }
  });

  // Number counters (RFI-001, SUB-001, …) exist from the start, so the first records never race
  // to create them.
  await Promise.all(Object.keys(SEQUENCES).map((key) => db.insert("Sequence", sequenceRow(me, projectId, key))));

  // The creator is the Project Manager; the rest of the team as chosen (the creator is skipped there).
  const rows = [];
  const now = new Date().toISOString();
  await db.insert("ProjectMember", memberRow(me, projectId, self, "project-manager", now));
  rows.push({ projectId, userId: self.userId, status: "active" });
  const added = await addTeam(db, me, projectId, team.filter((t) => t.orgMemberId !== self.ItemId), orgMembers, rows);
  const who = personName(self);
  await db.audit(me, { projectId, recordType: "project", recordId: projectId, recordNumber: number, action: "created", actorName: who, summary: `${who} created ${number} ${projectName}` });
  for (const a of added) {
    await db.audit(me, { projectId, recordType: "projectMember", recordId: a.userId, recordNumber: number, action: "memberAdded", actorName: who, after: { role: a.role }, summary: `${who} added ${a.name} as ${a.role}` });
  }
  const notified = await tellAdded(db, me, { ItemId: projectId, number, name: projectName }, added, who);
  ctx.log.info("project created", { projectId, team: added.length, notified });
  return { ok: true, projectId, added: added.length, notified };
}

// Company admins may change every project's team; otherwise the caller must hold
// project.manage_members on THIS project (its Project Manager).
async function teamContext(db, me, args) {
  const projectId = String(args.projectId ?? "");
  const [projects, team, orgMembers] = await Promise.all([
    db.list("Project", "ItemId number name status", me.tenantRole, { ItemId: projectId }),
    db.list("ProjectMember", PM_FIELDS, me.tenantRole, { projectId }),
    db.list("OrgMember", ORG_FIELDS, me.tenantRole)
  ]);
  const project = projects[0];
  if (!project) throw new Refused("NOT_FOUND", "This project is not in your company.");
  if (project.status === "archived") throw new Refused("ARCHIVED", "This project is archived and read-only.");
  const mine = team.find((r) => r.userId === me.userId && r.status === "active");
  if (!accountCan(me.roles, "project.manage_members_any") && !projectCan(mine?.role, "project.manage_members")) {
    throw new Refused("NOT_ALLOWED", "Only the Project Manager or a Company Admin can change the team.");
  }
  return { projectId, project, rows: team, team, orgMembers, actor: actorName(orgMembers, me) };
}

function findRow(me, ctx, id) {
  const row = ctx.team.find((r) => r.ItemId === id && r.status === "active");
  if (!row) throw new Refused("NOT_FOUND", "This person is not on the project.");
  if (row.userId === me.userId) throw new Refused("SELF", "You can't change your own project role.");
  return row;
}

function keepOnePm(ctx, row) {
  const pms = ctx.team.filter((r) => r.status === "active" && r.role === "project-manager");
  if (row.role === "project-manager" && pms.length <= 1) throw new Refused("LAST_PM", "A project needs at least one Project Manager. Make someone else Project Manager first.");
}

async function addMembers(db, me, args) {
  const team = checkTeam(args.team);
  if (team.length === 0) throw new Refused("EMPTY", "Choose at least one person.");
  const ctx = await teamContext(db, me, args);
  const added = await addTeam(db, me, ctx.projectId, team, ctx.orgMembers, ctx.rows);
  for (const a of added) {
    await db.audit(me, { projectId: ctx.projectId, recordType: "projectMember", recordId: a.userId, recordNumber: ctx.project.number, action: "memberAdded", actorName: ctx.actor, after: { role: a.role }, summary: `${ctx.actor ?? "Someone"} added ${a.name} as ${a.role}` });
  }
  const notified = await tellAdded(db, me, ctx.project, added, ctx.actor);
  return { ok: true, added: added.length, notified };
}

async function setRole(db, me, args) {
  const role = String(args.role ?? "");
  if (!PROJECT_ROLES.includes(role)) throw new Refused("BAD_ROLE", "Choose a project role.");
  const ctx = await teamContext(db, me, args);
  const row = findRow(me, ctx, String(args.projectMemberId ?? ""));
  if (!mayHoldProjectRole(row.companyRelation, role)) throw roleNotForPartner();
  if (role !== "project-manager") keepOnePm(ctx, row);
  if (row.role === role) return { ok: true };
  await db.update("ProjectMember", row.ItemId, me.tenantRole, { role });
  await db.audit(me, { projectId: ctx.projectId, recordType: "projectMember", recordId: row.userId, recordNumber: ctx.project.number, action: "roleChanged", actorName: ctx.actor, changedFields: ["role"], before: { role: row.role }, after: { role }, summary: `${ctx.actor ?? "Someone"} changed ${row.displayName ?? "a person"} from ${row.role} to ${role}` });
  return { ok: true };
}

async function removeMember(db, me, args) {
  const ctx = await teamContext(db, me, args);
  const row = findRow(me, ctx, String(args.projectMemberId ?? ""));
  keepOnePm(ctx, row);
  // Records they created stay on the project; only their access to it ends.
  await db.update("ProjectMember", row.ItemId, me.tenantRole, {
    status: "removed",
    removedAt: new Date().toISOString(),
    removedReason: "removed from the project team"
  });
  await db.audit(me, { projectId: ctx.projectId, recordType: "projectMember", recordId: row.userId, recordNumber: ctx.project.number, action: "memberRemoved", actorName: ctx.actor, before: { role: row.role }, summary: `${ctx.actor ?? "Someone"} removed ${row.displayName ?? "a person"} (${row.role}) from the project` });
  return { ok: true };
}

// What a person from a partner company may see: only the projects they are on, those projects'
// teams, the people on them and the companies involved. Company staff read these records directly
// (Data Gateway rules allow staff and admins only), so this is the partners' only way in.
// Since 9 Dec 2026 the firewall in front of the Blocks gateway answers 403 when the query text has a
// brace followed by `id` and another field (web/docs/BLOCKS_GATEWAY_NESTED_ID_403.md). Nested ids are read
// under another name (`templateId: id`, `entryId: id`) and renamed back here, so the rest is unchanged.
const renameId = (list, alias) => (Array.isArray(list) ? list.map((x) => { if (!x || typeof x !== "object") return x; const { [alias]: aliased, ...rest } = x; return { ...rest, id: rest.id ?? aliased }; }) : list);
const withTemplateIds = (p) => (p?.settings ? { ...p, settings: { ...p.settings, punchChecklists: renameId(p.settings.punchChecklists, "templateId"), dailyLogChecklists: renameId(p.settings.dailyLogChecklists, "templateId"), inspectionTemplates: renameId(p.settings.inspectionTemplates, "templateId") } } : p);
const W_PROJECT = "ItemId number name clientName projectType address { street city } status stage startDate endDate timezone createdByUserId settings { rfiDefaultDueWorkingDays submittalReviewWorkingDays punchDefaultDueDays trades { code name colour isActive } punchChecklists { templateId: id name items } }";
const W_TEAM = "ItemId projectId userId orgMemberId email displayName companyId companyName companyRelation role status joinedAt";
const W_PEOPLE = "ItemId userId email displayName firstName lastName phone jobTitle companyId companyName companyRelation orgRole defaultRole status joinedAt";
const W_COMPANY = "ItemId name relation brandColor isVoided address { city } tradeCodes";

async function workspace(db, me) {
  const [projects, team, people, companies] = await Promise.all([
    db.list("Project", W_PROJECT, me.tenantRole).then((rows) => rows.map(withTemplateIds)),
    db.list("ProjectMember", W_TEAM, me.tenantRole),
    db.list("OrgMember", W_PEOPLE, me.tenantRole),
    db.list("Company", W_COMPANY, me.tenantRole)
  ]);
  const mine = new Set(team.filter((r) => r.userId === me.userId && r.status === "active").map((r) => r.projectId));
  const myTeam = team.filter((r) => mine.has(r.projectId));
  const onMyProjects = new Set(myTeam.map((r) => r.userId).concat(me.userId));
  const companyIds = new Set(myTeam.map((r) => r.companyId));
  // The caller is signed in, so their account is set up: an invited member record becomes active
  // (the company admin's People list does the same from IAM; partners never open it).
  const self = people.find((m) => m.userId === me.userId && m.status === "invited");
  if (self) {
    const joinedAt = new Date().toISOString();
    try {
      await db.update("OrgMember", self.ItemId, me.tenantRole, { status: "active", joinedAt });
      Object.assign(self, { status: "active", joinedAt });
    } catch {
      // still shown as invited; the next load tries again
    }
  }
  const strip = ({ tenantRole: _t, ...rest }) => rest;
  return {
    ok: true,
    // No contract value: the budget is the Project Manager's.
    projects: projects.filter((p) => mine.has(p.ItemId)).map(strip),
    team: myTeam.map(strip),
    people: people.filter((m) => onMyProjects.has(m.userId)).map(strip),
    companies: companies.filter((c) => c.relation === "self" || companyIds.has(c.ItemId)).map(strip)
  };
}

// ---------- project settings (Block A, Part 1) ----------
// The due-date defaults and the trade categories. Read by anyone on the team (the page shows them
// read-only), changed by the project's own Project Manager (project.update). The rest of
// ProjectSettings (disciplines, RFI manager, distribution, change-order approver) is kept as is.
const SETTINGS_FIELDS = `ItemId number name status clientName projectType stage startDate endDate currency timezone locale address { street postalCode city region country } settings { rfiDefaultDueWorkingDays submittalReviewWorkingDays punchDefaultDueDays rfiManagerUserId drawingDistributionUserIds disciplines { code name sheetPrefix } trades { code name colour isActive } punchChecklists { templateId: id name items } dailyLogChecklists { templateId: id name items everyDay } inspectionTemplates { templateId: id name items } changeOrderApprover ${PLACES_FIELDS} }`;
const fieldText = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
// The MVP's two markets (web/src/lib/region.ts carries the same lists): adding a market is adding here.
const COUNTRIES = ["US", "DE"];
const CURRENCIES = ["USD", "EUR"];
const LOCALES = ["en-US", "de-DE"];
// Checklist templates for punch items (Block A, Part 2; the same limits as src/lib/checklists.ts).
const TEMPLATES_MAX = 20;
const TEMPLATE_NAME_MAX = 60;
const CHECKLIST_MAX_LINES = 30;
const CHECKLIST_LINE_MAX = 120;
const DAY_RULES = {
  rfiDefaultDueWorkingDays: { min: 1, max: 60, fallback: 7, label: "RFI response due" },
  submittalReviewWorkingDays: { min: 1, max: 60, fallback: 10, label: "Submittal review period" },
  punchDefaultDueDays: { min: 1, max: 60, fallback: 7, label: "Punch item due" }
};

async function settingsContext(db, me, args, { write = false } = {}) {
  const projectId = String(args.projectId ?? "");
  if (!projectId) throw new Refused("NOT_FOUND", "Choose a project first.");
  const [projects, team, orgMembers] = await Promise.all([
    db.list("Project", SETTINGS_FIELDS, me.tenantRole, { ItemId: projectId }).then((rows) => rows.map(withTemplateIds)),
    db.list("ProjectMember", PM_FIELDS, me.tenantRole, { projectId }),
    db.list("OrgMember", ORG_FIELDS, me.tenantRole)
  ]);
  const project = projects[0];
  if (!project) throw new Refused("NOT_FOUND", "This project is not in your company.");
  const mine = team.find((r) => r.userId === me.userId && r.status === "active");
  if (!mine && !accountCan(me.roles, "project.list_all")) throw new Refused("NOT_ON_PROJECT", "You're not on this project's team.");
  const canEdit = projectCan(mine?.role, "project.update") && project.status !== "archived";
  if (write) {
    if (project.status === "archived") throw new Refused("ARCHIVED", "This project is archived and read-only.");
    if (!projectCan(mine?.role, "project.update")) throw new Refused("NOT_ALLOWED", "Only the Project Manager changes the project settings.");
  }
  return { projectId, project, canEdit, actor: actorName(orgMembers, me) };
}

// The settings as the page shows them: every number filled in, the trade list cleaned (defaults when empty).
function presentSettings(settings) {
  const s = settings ?? {};
  const days = {};
  for (const [key, rule] of Object.entries(DAY_RULES)) {
    const n = Number(s[key]);
    days[key] = Number.isInteger(n) && n >= rule.min && n <= rule.max ? n : rule.fallback;
  }
  return {
    ...days,
    rfiManagerUserId: s.rfiManagerUserId ?? "",
    drawingDistributionUserIds: Array.isArray(s.drawingDistributionUserIds) ? s.drawingDistributionUserIds : [],
    disciplines: Array.isArray(s.disciplines) ? s.disciplines.filter(Boolean) : [],
    trades: tradesOf(s),
    tradesAreDefault: !(Array.isArray(s.trades) && s.trades.length),
    punchChecklists: (Array.isArray(s.punchChecklists) ? s.punchChecklists : [])
      .filter((tp) => tp && tp.id && tp.name)
      .map((tp) => ({ id: String(tp.id), name: String(tp.name), items: (Array.isArray(tp.items) ? tp.items : []).map(String).filter(Boolean) })),
    // Daily log checklists: the same shape, plus everyDay (added to each new day's log by itself).
    dailyLogChecklists: (Array.isArray(s.dailyLogChecklists) ? s.dailyLogChecklists : [])
      .filter((tp) => tp && tp.id && tp.name)
      .map((tp) => ({ id: String(tp.id), name: String(tp.name), items: (Array.isArray(tp.items) ? tp.items : []).map(String).filter(Boolean), everyDay: tp.everyDay === true })),
    // Inspection templates (Inspections, Part 2): the same shape; an item "# Electrical" is a section
    // heading for the lines after it. Kept here so every settings save carries them along.
    inspectionTemplates: (Array.isArray(s.inspectionTemplates) ? s.inspectionTemplates : [])
      .filter((tp) => tp && tp.id && tp.name)
      .map((tp) => ({ id: String(tp.id), name: String(tp.name), items: (Array.isArray(tp.items) ? tp.items : []).map(String).filter(Boolean) })),
    places: sitePlacesOf(s),
    changeOrderApprover: s.changeOrderApprover || "owner-viewer"
  };
}

// The project's facts as the General section edits them (dates as yyyy-MM-dd).
function presentGeneral(project) {
  const a = project.address ?? {};
  return {
    number: project.number ?? "",
    name: project.name ?? "",
    clientName: project.clientName ?? "",
    projectType: project.projectType ?? "",
    street: a.street ?? "",
    postalCode: a.postalCode ?? "",
    city: a.city ?? "",
    country: a.country ?? "",
    startDate: String(project.startDate ?? "").slice(0, 10),
    endDate: String(project.endDate ?? "").slice(0, 10),
    stage: project.stage ?? "preconstruction",
    currency: project.currency || "",
    timezone: project.timezone || "UTC",
    locale: project.locale || "en-US"
  };
}

async function settings(db, me, args) {
  const c = await settingsContext(db, me, args);
  return { ok: true, canEdit: c.canEdit, settings: presentSettings(c.project.settings), general: presentGeneral(c.project) };
}

async function settingsAudit(db, me, c, action, changed, before, after, summary) {
  await db.audit(me, {
    projectId: c.projectId, recordType: "project", recordId: c.projectId, recordNumber: c.project.number, action, actorName: c.actor,
    changedFields: changed,
    before: Object.fromEntries(changed.map((k) => [k, before[k]])),
    after: Object.fromEntries(changed.map((k) => [k, after[k]])),
    summary
  });
}

// ---------- General: the project's facts (Block E, Part 1) ----------
// The number stays (every RFI-007 and PI-014 carries it); everything else the PM may correct.
// The currency can't change while the budget is locked (its lines are in that currency).
async function saveGeneral(db, me, args) {
  const c = await settingsContext(db, me, args, { write: true });
  const g = args.general && typeof args.general === "object" ? args.general : {};
  const before = presentGeneral(c.project);
  const next = { ...before };
  const has = (k) => g[k] !== undefined;
  for (const k of ["name", "clientName", "projectType", "street", "postalCode", "city", "stage", "startDate", "endDate"]) if (has(k)) next[k] = fieldText(g[k], k === "name" ? 120 : 200);
  if (has("country")) next.country = fieldText(g.country, 10).toUpperCase();
  if (has("currency")) next.currency = fieldText(g.currency, 10).toUpperCase();
  if (has("timezone")) next.timezone = fieldText(g.timezone, 60);
  if (has("locale")) next.locale = fieldText(g.locale, 10);
  if (next.name.length < 2) throw new Refused("BAD_NAME", "Give the project a name (at least 2 characters).");
  if (!next.street) throw new Refused("BAD_ADDRESS", "The address needs a street.");
  if (!COUNTRIES.includes(next.country)) throw new Refused("BAD_ADDRESS", "Country: US or DE.");
  if (!DATE.test(next.startDate) || !DATE.test(next.endDate)) throw new Refused("BAD_DATES", "Enter a start date and a planned completion date.");
  if (next.endDate <= next.startDate) throw new Refused("BAD_DATES", "The planned completion must be after the start.");
  if (!STAGES.includes(next.stage)) throw new Refused("BAD_STAGE", "Choose a stage.");
  if (!CURRENCIES.includes(next.currency)) throw new Refused("BAD_CURRENCY", "Currency: USD or EUR.");
  if (!LOCALES.includes(next.locale)) throw new Refused("BAD_LOCALE", "Number and date format: en-US or de-DE.");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: next.timezone });
  } catch {
    throw new Refused("BAD_TIMEZONE", `"${next.timezone}" is not a timezone (America/New_York, Europe/Berlin).`);
  }
  const changed = Object.keys(next).filter((k) => next[k] !== before[k]);
  if (!changed.length) return { ok: true, general: before, changed: [] };
  if (changed.includes("currency")) {
    const budgets = await db.list("Budget", "ItemId status lockedAt currency", me.tenantRole, { projectId: c.projectId });
    if (budgets.some((b) => b.status === "locked")) throw new Refused("BUDGET_LOCKED", `The budget is locked in ${before.currency}. Unlock it before changing the project's currency.`);
    // A draft budget follows the project's currency.
    for (const b of budgets) if (b.currency !== next.currency) await db.update("Budget", b.ItemId, me.tenantRole, { currency: next.currency });
  }
  const a = c.project.address ?? {};
  await db.update("Project", c.projectId, me.tenantRole, {
    name: next.name,
    clientName: next.clientName || undefined,
    projectType: next.projectType || undefined,
    address: { ...a, street: next.street, postalCode: next.postalCode || undefined, city: next.city || undefined, country: next.country },
    stage: next.stage,
    startDate: `${next.startDate}T00:00:00Z`,
    endDate: `${next.endDate}T00:00:00Z`,
    currency: next.currency,
    timezone: next.timezone,
    locale: next.locale
  });
  await settingsAudit(db, me, c, "generalChanged", changed, before, next, `${c.actor ?? "The project manager"} changed the project's facts (${changed.join(", ")})`);
  return { ok: true, general: next, changed };
}

// ---------- Places: the Building › Level › Room tree (Block E, Part 1) ----------
// Codes are what punch items and RFIs carry, so a code they use can be renamed but not removed.
async function savePlaces(db, me, args) {
  const c = await settingsContext(db, me, args, { write: true });
  const raw = args.places;
  if (!Array.isArray(raw)) throw new Refused("BAD_PLACES", "Send the places as a list.");
  if (raw.length > MAX_PLACES) throw new Refused("BAD_PLACES", `Up to ${MAX_PLACES} places per project.`);
  const before = sitePlacesOf(c.project.settings);
  const codes = new Set();
  const next = [];
  raw.forEach((p, i) => {
    const code = fieldText(p?.code, 24).toUpperCase();
    const name = fieldText(p?.name, 80);
    const level = Number(p?.level);
    const parentCode = fieldText(p?.parentCode, 24).toUpperCase();
    if (!PLACE_CODE.test(code)) throw new Refused("BAD_PLACE_CODE", `"${code || name}": a place code is 1-24 letters, digits, dots or dashes (A, A.2, A.2.04).`);
    if (codes.has(code)) throw new Refused("DUPLICATE_PLACE", `Place code ${code} is listed twice.`);
    if (!name) throw new Refused("BAD_PLACE_NAME", `${code}: give the place a name.`);
    if (![1, 2, 3].includes(level)) throw new Refused("BAD_PLACE_LEVEL", `${code}: a place is a building (1), a level (2) or a room (3).`);
    if (level === 1 && parentCode) throw new Refused("BAD_PLACE_PARENT", `${code}: a building has no parent.`);
    if (level > 1) {
      const parent = next.find((q) => q.code === parentCode);
      if (!parent || parent.level !== level - 1) throw new Refused("BAD_PLACE_PARENT", `${code}: its parent ${parentCode || "(none)"} must be listed before it, one level up.`);
    }
    codes.add(code);
    next.push({ code, name, level, parentCode, sortOrder: Number.isInteger(Number(p?.sortOrder)) ? Number(p.sortOrder) : i });
  });
  const dropped = before.filter((p) => !codes.has(p.code)).map((p) => p.code);
  if (dropped.length) {
    const [items, rfis] = await Promise.all([
      db.list("PunchItem", "ItemId placeCode", me.tenantRole, { projectId: c.projectId }),
      db.list("Rfi", "ItemId placeCode", me.tenantRole, { projectId: c.projectId })
    ]);
    const used = dropped.filter((code) => items.some((r) => r.placeCode === code) || rfis.some((r) => r.placeCode === code));
    if (used.length) throw new Refused("PLACE_IN_USE", `${used.join(", ")}: punch items or RFIs are at this place. Rename it instead of removing it.`);
  }
  if (JSON.stringify(next) === JSON.stringify(before)) return { ok: true, places: before, changed: false };
  const { tradesAreDefault: _d, ...stored } = presentSettings(c.project.settings);
  await db.update("Project", c.projectId, me.tenantRole, { settings: { ...stored, places: next } });
  await db.audit(me, {
    projectId: c.projectId, recordType: "project", recordId: c.projectId, recordNumber: c.project.number, action: "placesChanged", actorName: c.actor,
    changedFields: ["places"], before: { count: before.length }, after: { count: next.length, removed: dropped },
    summary: `${c.actor ?? "The project manager"} changed the places (${next.length} now${dropped.length ? `, removed ${dropped.join(", ")}` : ""})`
  });
  return { ok: true, places: next, changed: true };
}

// The trade list people typed: codes 2-3 capital letters and unique, names short, colours #rrggbb.
function tradesInput(raw) {
  if (!Array.isArray(raw)) throw new Refused("BAD_TRADES", "Send the trade list as a list.");
  if (raw.length > MAX_TRADES) throw new Refused("BAD_TRADES", `Up to ${MAX_TRADES} trades per project.`);
  const seen = new Set();
  const out = [];
  for (const t of raw) {
    const code = String(t?.code ?? "").trim().toUpperCase();
    const name = String(t?.name ?? "").replace(/\s+/g, " ").trim();
    const colour = String(t?.colour ?? "").trim().toLowerCase();
    if (!TRADE_CODE.test(code)) throw new Refused("BAD_TRADE_CODE", `"${code || name}": a trade code is 2 or 3 letters (EL, HV, DRY).`);
    if (seen.has(code)) throw new Refused("DUPLICATE_TRADE", `Trade code ${code} is listed twice.`);
    if (name.length < 2 || name.length > TRADE_NAME_MAX) throw new Refused("BAD_TRADE_NAME", `${code}: give the trade a name (2-${TRADE_NAME_MAX} characters).`);
    if (!TRADE_COLOUR.test(colour)) throw new Refused("BAD_TRADE_COLOUR", `${code}: choose a colour.`);
    seen.add(code);
    out.push({ code, name, colour, isActive: t?.isActive !== false });
  }
  if (!out.some((t) => t.isActive)) throw new Refused("BAD_TRADES", "Keep at least one trade switched on.");
  return out;
}

// The checklist templates people typed: unique names, 1-30 lines of up to 120 characters each.
// A template keeps its id when it comes back (items pick templates by id), new ones get one.
// Inspection templates (`inspection`): up to 80 lines of 160 characters, "# Heading" lines start a
// section, and the same line may stand under two headings (so no de-duplication).
const INSPECTION_MAX_LINES = 80;
const INSPECTION_LINE_MAX = 160;
function templatesInput(raw, current, { everyDay = false, inspection = false } = {}) {
  const maxLines = inspection ? INSPECTION_MAX_LINES : CHECKLIST_MAX_LINES;
  const lineMax = inspection ? INSPECTION_LINE_MAX : CHECKLIST_LINE_MAX;
  if (!Array.isArray(raw)) throw new Refused("BAD_TEMPLATES", "Send the checklist templates as a list.");
  if (raw.length > TEMPLATES_MAX) throw new Refused("BAD_TEMPLATES", `Up to ${TEMPLATES_MAX} checklist templates per project.`);
  const known = new Set(current.map((tp) => tp.id));
  const names = new Set();
  const out = [];
  for (const tp of raw) {
    const name = String(tp?.name ?? "").replace(/\s+/g, " ").trim();
    if (name.length < 2 || name.length > TEMPLATE_NAME_MAX) throw new Refused("BAD_TEMPLATE_NAME", `"${name}": a template name is 2-${TEMPLATE_NAME_MAX} characters.`);
    if (names.has(name.toLowerCase())) throw new Refused("DUPLICATE_TEMPLATE", `Template "${name}" is listed twice.`);
    names.add(name.toLowerCase());
    const items = [];
    for (const line of Array.isArray(tp?.items) ? tp.items : []) {
      const text = String(line ?? "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      if (text.length > lineMax) throw new Refused("BAD_TEMPLATE", `"${name}": a line is up to ${lineMax} characters.`);
      if (inspection) items.push(text.startsWith("#") ? `# ${text.replace(/^#+\s*/, "")}` : text);
      else if (!items.some((x) => x.toLowerCase() === text.toLowerCase())) items.push(text);
    }
    const checks = inspection ? items.filter((x) => !x.startsWith("#")) : items;
    if (!checks.length) throw new Refused("BAD_TEMPLATE", `"${name}": give the template at least one line${inspection ? " that is not a heading" : ""}.`);
    if (checks.length > maxLines) throw new Refused("BAD_TEMPLATE", `"${name}": up to ${maxLines} lines per template.`);
    if (inspection && items.some((x) => x.trim() === "#")) throw new Refused("BAD_TEMPLATE", `"${name}": a heading needs a name after the #.`);
    const id = tp?.id && known.has(String(tp.id)) ? String(tp.id) : crypto.randomUUID();
    out.push(everyDay ? { id, name, items, everyDay: tp?.everyDay === true } : { id, name, items });
  }
  return out;
}

async function updateSettings(db, me, args) {
  const c = await settingsContext(db, me, args, { write: true });
  const input = args.settings ?? {};
  const before = presentSettings(c.project.settings);
  const next = { ...before };
  const changed = [];
  for (const [key, rule] of Object.entries(DAY_RULES)) {
    if (input[key] === undefined) continue;
    const n = Number(input[key]);
    if (!Number.isInteger(n) || n < rule.min || n > rule.max) throw new Refused("BAD_DAYS", `${rule.label}: ${rule.min} to ${rule.max} days.`);
    if (n !== before[key]) { next[key] = n; changed.push(key); }
  }
  if (input.trades !== undefined) {
    const trades = tradesInput(input.trades);
    // A code punch items carry stays on the list (switch it off instead), so old items keep their trade.
    const dropped = before.trades.filter((t) => !trades.some((n) => n.code === t.code));
    if (dropped.length) {
      const items = await db.list("PunchItem", "ItemId trade", me.tenantRole, { projectId: c.projectId });
      const used = dropped.filter((t) => items.some((i) => tradeOf(before.trades, i.trade)?.code === t.code));
      if (used.length) throw new Refused("TRADE_IN_USE", `${used.map((t) => `${t.code} ${t.name}`).join(", ")}: punch items use this trade. Switch it off instead of removing it.`);
    }
    if (JSON.stringify(trades) !== JSON.stringify(before.trades)) { next.trades = trades; changed.push("trades"); }
  }
  if (input.punchChecklists !== undefined) {
    const templates = templatesInput(input.punchChecklists, before.punchChecklists);
    if (JSON.stringify(templates) !== JSON.stringify(before.punchChecklists)) { next.punchChecklists = templates; changed.push("punchChecklists"); }
  }
  if (input.dailyLogChecklists !== undefined) {
    const templates = templatesInput(input.dailyLogChecklists, before.dailyLogChecklists, { everyDay: true });
    if (JSON.stringify(templates) !== JSON.stringify(before.dailyLogChecklists)) { next.dailyLogChecklists = templates; changed.push("dailyLogChecklists"); }
  }
  if (input.inspectionTemplates !== undefined) {
    const templates = templatesInput(input.inspectionTemplates, before.inspectionTemplates, { inspection: true });
    if (JSON.stringify(templates) !== JSON.stringify(before.inspectionTemplates)) { next.inspectionTemplates = templates; changed.push("inspectionTemplates"); }
  }
  if (!changed.length) return { ok: true, settings: before, changed: [] };
  const { tradesAreDefault: _d, ...stored } = next;
  await db.update("Project", c.projectId, me.tenantRole, { settings: stored });
  await db.audit(me, {
    projectId: c.projectId, recordType: "project", recordId: c.projectId, recordNumber: c.project.number, action: "settingsChanged", actorName: c.actor,
    changedFields: changed,
    before: Object.fromEntries(changed.map((k) => [k, before[k]])),
    after: Object.fromEntries(changed.map((k) => [k, next[k]])),
    summary: `${c.actor ?? "The project manager"} changed the project settings (${changed.join(", ")})`
  });
  return { ok: true, settings: { ...next, tradesAreDefault: false }, changed };
}

// ---------- my notification settings ----------
// Email on or off as a whole, and reminder emails (RFI due soon / overdue) on or off; unset = on.
const PREF_FIELDS = "ItemId userId emailEnabled reminderEmails updatedAt";
const settingsOf = (row) => ({ emailEnabled: row?.emailEnabled !== false, reminderEmails: row?.reminderEmails !== false });

async function myPreference(db, me) {
  const rows = await db.list("NotificationPreference", PREF_FIELDS, me.tenantRole, { userId: me.userId });
  return rows.sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)))[0];
}

async function notificationSettings(db, me) {
  return { ok: true, ...settingsOf(await myPreference(db, me)) };
}

async function setNotificationSettings(db, me, args) {
  const changes = {};
  if (typeof args.emailEnabled === "boolean") changes.emailEnabled = args.emailEnabled;
  if (typeof args.reminderEmails === "boolean") changes.reminderEmails = args.reminderEmails;
  if (!Object.keys(changes).length) throw new Refused("BAD_REQUEST", "Choose whether you want emails.");
  const row = await myPreference(db, me);
  const values = { ...changes, updatedAt: new Date().toISOString() };
  // Two first saves at once can make two rows; every reader uses the first by id, and so does this.
  if (row) await db.update("NotificationPreference", row.ItemId, me.tenantRole, values);
  else await db.insert("NotificationPreference", { tenantRole: me.tenantRole, userId: me.userId, ...values });
  return { ok: true, ...settingsOf({ ...row, ...changes }) };
}

// ---------- recent activity (PRJ-02 §6) ----------
// Every module writes its history to ActivityEvent (the audit trail, docs/architecture/13 §2.2), and
// only the service identity reads that entity, so the project home asks here. A line is shown only
// when the caller could open the record it is about, with the rules of that record's own Function
// (rfis canSee, submittals canSee, punch canSee, change-orders visible, photos: the company's own;
// kept in step by hand). The "relevant" views of drawings and documents (partner roles) are folder
// rules this Function does not repeat, so those roles get no drawing or document lines.
const EVENT_FIELDS = "ItemId recordType recordId recordNumber action actorUserId actorName at summary reason fromStatus toStatus";
const ACTIVITY_DEFAULT = 20;
const ACTIVITY_MAX = 50;
// What an owner or a subcontractor sees of a daily log: the day as submitted, not the work on it.
const LOG_PUBLIC_ACTIONS = new Set(["submitted", "corrected"]);

async function activity(db, me, args) {
  const projectId = String(args.projectId ?? "");
  const limit = Math.min(ACTIVITY_MAX, Math.max(1, Number(args.limit) || ACTIVITY_DEFAULT));
  const [projects, team] = await Promise.all([
    db.list("Project", "ItemId status", me.tenantRole, { ItemId: projectId }),
    db.list("ProjectMember", W_TEAM, me.tenantRole, { projectId })
  ]);
  if (!projects[0]) throw new Refused("NOT_FOUND", "This project is not in your company.");
  const mine = team.find((r) => r.userId === me.userId && r.status === "active");
  if (!mine) throw new Refused("NOT_ALLOWED", "You are not on this project's team.");
  const role = mine.role;
  const can = (key) => projectCan(role, key);
  // Newest first. One gateway page (1000 rows) of the project's history; a project with more than
  // that shows the newest lines of that page, which is plenty for a feed.
  const events = (await db.list("ActivityEvent", EVENT_FIELDS, me.tenantRole, { projectId })).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const companyOf = new Map(team.map((r) => [r.userId, r.companyId]));
  // The records of a type are read once, and only when the caller's view of that type depends on them.
  const loaded = {};
  const records = (schema, fields) => (loaded[schema] ??= db.list(schema, fields, me.tenantRole, { projectId }).then((rows) => new Map(rows.map((r) => [r.ItemId, r]))));
  const involved = (r) => r.createdByUserId === me.userId || r.ballInCourtUserId === me.userId || (r.assigneeUserIds ?? []).includes(me.userId) || (r.distributionUserIds ?? []).includes(me.userId);

  async function readable(e) {
    switch (e.recordType) {
      case "project":
      case "projectMember":
        return true;
      case "rfi": {
        if (!can("rfi.view") && !can("rfi.view_involved")) return false;
        const r = (await records("Rfi", "ItemId status createdByUserId createdByCompanyId ballInCourtUserId assigneeUserIds distributionUserIds")).get(e.recordId);
        if (!r) return false;
        if (r.status === "draft") return r.createdByUserId === me.userId || can("rfi.edit");
        // The RFI page also keeps an RFI visible to a company that answered it; the feed does not look that far.
        return can("rfi.view") || involved(r) || (Boolean(r.createdByCompanyId) && r.createdByCompanyId === mine.companyId);
      }
      case "submittal": {
        if (!can("submittal.view") && !can("submittal.view_own")) return false;
        const s = (await records("Submittal", "ItemId status responsibleCompanyId")).get(e.recordId);
        if (!s) return false;
        if (s.status === "draft") return can("submittal.manage");
        return can("submittal.view") || (Boolean(s.responsibleCompanyId) && s.responsibleCompanyId === mine.companyId);
      }
      case "punchItem": {
        if (can("punch_item.view")) return true;
        if (!can("punch_item.view_assigned")) return false;
        const item = (await records("PunchItem", "ItemId assigneeCompanyId createdByUserId")).get(e.recordId);
        return Boolean(item) && ((Boolean(item.assigneeCompanyId) && item.assigneeCompanyId === mine.companyId) || item.createdByUserId === me.userId);
      }
      case "dailyLog":
        if (can("daily_log.view")) return true;
        return (can("daily_log.view_submitted") || can("daily_log.crew_own")) && LOG_PUBLIC_ACTIONS.has(e.action);
      case "photo":
        return can("photo.view") || (can("photo.view_company") && Boolean(mine.companyId) && companyOf.get(e.actorUserId) === mine.companyId);
      case "sheet":
        return can("drawing.view");
      case "document":
        return can("document.view");
      case "changeOrder": {
        if (!can("change_order.view")) return false;
        if (role !== "owner-viewer" && mine.companyRelation !== "owner") return true;
        const co = (await records("ChangeOrder", "ItemId type ownerVisible status")).get(e.recordId);
        return Boolean(co) && co.type === "owner" && co.ownerVisible === true && co.status !== "draft";
      }
      case "budget":
        return can("budget.view") || can("budget.view_summary");
      case "report":
        return can("report.view");
      default:
        return false;
    }
  }

  const kept = [];
  for (const e of events) {
    if (kept.length >= limit) break;
    if (await readable(e)) kept.push(e);
  }
  return {
    ok: true,
    role,
    events: kept.map(({ ItemId, recordType, recordId, recordNumber, action, actorUserId, actorName, at, summary, reason, fromStatus, toStatus }) => ({ ItemId, recordType, recordId, recordNumber, action, actorUserId, actorName, at, summary, reason, fromStatus, toStatus }))
  };
}

export default async function handler(input, ctx) {
  return handle(input, ctx, "projects", {
    create: (args, { ctx, db, me }) => create(ctx, db, me, args),
    addMembers: (args, { db, me }) => addMembers(db, me, args),
    setRole: (args, { db, me }) => setRole(db, me, args),
    removeMember: (args, { db, me }) => removeMember(db, me, args),
    workspace: (args, { db, me }) => workspace(db, me),
    notificationSettings: (args, { db, me }) => notificationSettings(db, me),
    setNotificationSettings: (args, { db, me }) => setNotificationSettings(db, me, args),
    settings: (args, { db, me }) => settings(db, me, args),
    updateSettings: (args, { db, me }) => updateSettings(db, me, args),
    saveGeneral: (args, { db, me }) => saveGeneral(db, me, args),
    savePlaces: (args, { db, me }) => savePlaces(db, me, args),
    activity: (args, { db, me }) => activity(db, me, args)
  });
}
