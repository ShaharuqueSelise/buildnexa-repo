// RFIs, part 1 (docs/architecture/03-rfis.md; permissions in docs/permissions/PERMISSIONS.md).
// Every RFI read and write goes through here: the Data Gateway rules let only the service identity
// touch Rfi and RfiResponse, because they can't check a person's role on ONE project.
// Called from the app with the signed-in user's token (blocksClient.logic.functions.call).
//
//   { action: "list", projectId }                         -> { rfis, role, canCreate }
//   { action: "get", projectId, rfiId }                   -> detail
//     (every detail carries `drawings`: where the RFI is pinned, one entry per sheet, for roles that see drawings)
//   { action: "create", projectId, clientRequestId, submit, subject, question, suggestedAnswer?,
//     priority?, discipline?, location?, placeCode?, dueDate?, assigneeUserIds, distributionUserIds,
//     costImpact?, scheduleImpact?, costImpactAmount?, scheduleImpactDays?, internalNote?,
//     pin?: { sheetId, revisionIndex, x, y } }   ("New RFI here" on a drawing: the pin is saved with it)
//                                                          -> detail (+ created: true)
//   { action: "edit", projectId, rfiId, changes: { same fields as create } }  -> detail
//   { action: "submit" | "close", projectId, rfiId }                           -> detail
//   { action: "reassign", projectId, rfiId, toUserId, note? }                  -> detail
//   { action: "respond", projectId, rfiId, body, asOfficial? }                 -> detail
//   { action: "markOfficial", projectId, rfiId, responseId }                   -> detail
//   { action: "askAgain" | "reopen" | "void", projectId, rfiId, reason, toUserId? } -> detail
//   { action: "uploadLinks", projectId, rfiId?, files: [{ name, contentType, sizeBytes, thumbnail? }] }
//                                                          -> { uploads: [{ fileId, uploadUrl, …, ticket }] }
//   { action: "fileLinks", projectId, rfiId }             -> { files: { fileId: download link } }
// Reminders (Part 4) run only when the hourly `rfi-reminders` workflow calls this Function (see
// runReminders near the end); people can't start them.
// create / edit (changes.attachments) / respond take `attachments`: the uploads with their tickets.
// detail = { rfi, can, responses, history, files }. Every change answers with the fresh detail, so
// the screen needs no second call.
//
// Security:
// - The caller must be an active member of the project (spec: membership required). Company
//   admins get no RFIs from their company role.
// - What a role may do comes from the shared permission table (projectCan); what depends on the
//   record (creator, manager, assignee, ball holder, company) is checked here.
// - Subcontractors see RFIs they or their company raised, or that involve them; drafts are seen by
//   their creator and the PM. Cost and schedule impact and internal notes are removed from every
//   answer for roles without rfi.see_cost / rfi.see_internal, and refused on input.
// - Every update matches the row's `version` (compare-and-set): when two people act at once, the
//   second gets STATE_CHANGED and reloads.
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

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const IMPACTS = ["no", "yes", "tbd"];
const PRIORITIES = ["low", "normal", "high"];
const ACTIVE = ["open", "answered"];

const ATTACHMENT_FIELDS = "attachments { fileId thumbnailFileId fileName contentType sizeBytes uploadedBy uploadedAt }";
const TEAM_FIELDS = "ItemId userId displayName email companyId companyName companyRelation role status";
const RFI_FIELDS =
  "ItemId projectId number seq version clientRequestId subject question suggestedAnswer status priority discipline location placeCode dueDate " +
  "managerUserId assigneeUserIds distributionUserIds ballInCourtUserId ballInCourtCompanyId ballInCourtName ballInCourtRole " +
  "createdByUserId createdByCompanyId createdByName createdAt openedDate answeredDate closedDate closedByUserId " +
  "officialResponseId officialAnswerText costImpact scheduleImpact costImpactAmount scheduleImpactDays internalNote " +
  "responseCount lastResponseAt isVoided voidReason waitingRevisionId " + ATTACHMENT_FIELDS;
const RESPONSE_FIELDS = "ItemId rfiId rfiNumber body authorUserId authorCompanyId authorName authorRole postedAt isOfficial markedOfficialByUserId markedOfficialAt mentionUserIds revisionIds isVoided " + ATTACHMENT_FIELDS;
// Drawing revisions uploaded as the answer to an RFI (docs/RFI_ANSWER_WITH_REVISION_PLAN.md).
const REV_FIELDS =
  "ItemId sheetId sheetNumber revisionIndex revisionLabel issuedDate status isVoided rfiIds basedOnRevisionIndex fileId thumbFileId " +
  "uploadedByUserId uploadedByName uploadedAt reviewedByName reviewedAt rejectReason changesStatus";
const SHEET_FIELDS = "ItemId sheetNumber title version currentRevisionIndex currentRevisionId currentRevisionLabel isVoided";
const MAX_REVISIONS = 3;
const COMPARED = ["compared", "redrawn", "notComparable", "failed"];
const EVENT_FIELDS = "ItemId recordId action actorUserId actorName at summary reason fromStatus toStatus";

const COST_FIELDS = ["costImpact", "scheduleImpact", "costImpactAmount", "scheduleImpactDays"];

// ---------- dates (project timezone; working days are Monday to Friday) ----------
function todayIn(timeZone) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}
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

// >>> shared revision review: functions/_shared/revisionReview.js (copied by tools/sync-functions.mjs, do not edit here)
// Approving a designer's drawing revision (docs/RFI_ANSWER_WITH_REVISION_PLAN.md).
// Copied into the drawings and rfis Functions by tools/sync-functions.mjs ("shared revision review"
// markers), so both decide a revision the same way. Needs Refused + projectCan (shared blocks.js and
// permissions.js) and the Function's `db`; a context `c` has me, project, projectId, active, mine, role.
//
// A revision uploaded by someone without `drawing.approve_revision` (a designer) is saved as `pending`:
// it isn't current, nothing is superseded, the site keeps building from the current revision. The PM,
// superintendent or document controller approves it (it becomes current and everyone hears) or rejects
// it with a reason (it stays `rejected` and never becomes current). Only approvers and the uploader see
// pending and rejected revisions.

const RR_PROPOSED = ["pending", "rejected"];
const RR_PREF_FIELDS = "ItemId userId emailEnabled";
// Mail escapes every template value itself: values go in as plain text (17 Dec 2026, "&amp;" fix).
const rrName = (c) => c.mine?.displayName || "Someone";

/** Issued to the team (current or superseded): not a proposal and not voided. */
function isIssued(r) {
  return Boolean(r) && !r.isVoided && !RR_PROPOSED.includes(r.status);
}
/** A designer's revision waiting for approval, or one that was rejected. */
function isProposal(r) {
  return Boolean(r) && !r.isVoided && RR_PROPOSED.includes(r.status);
}
/** Does an upload by this project role wait for approval? */
function needsApproval(role) {
  return !projectCan(role, "drawing.approve_revision");
}
/** Approvers and the person who uploaded it see a pending or rejected revision. */
function seesProposal(r, role, userId) {
  return projectCan(role, "drawing.approve_revision") || (Boolean(userId) && r.uploadedByUserId === userId);
}
/** The issued revision before this one (proposals and voided ones skipped), or undefined for the first issue. */
function issuedBefore(rev, revs) {
  return revs.filter((r) => isIssued(r) && Number(r.revisionIndex) < Number(rev.revisionIndex)).sort((a, b) => b.revisionIndex - a.revisionIndex)[0];
}
/** A pending proposal made against an older current revision can't be approved any more. */
function isOutOfDate(r, s) {
  return r.status === "pending" && Number(r.basedOnRevisionIndex ?? 0) !== Number(s.currentRevisionIndex ?? 0);
}

/**
 * Checks a decision before anything is written. Returns "already" when the same decision was made
 * before (a double click or a retry), so the caller answers ok without writing twice.
 */
function checkDecision(r, s, role, decision, reason) {
  if (!projectCan(role, "drawing.approve_revision")) throw new Refused("NOT_ALLOWED", "Only the project manager, the superintendent or the document controller approves a designer's revision.");
  if (!r || r.isVoided || !s || s.isVoided) throw new Refused("NOT_FOUND", "This revision doesn't exist any more.");
  if (decision !== "approve" && decision !== "reject") throw new Refused("BAD_DECISION", "Approve or reject the revision.");
  const label = `${s.sheetNumber} rev ${r.revisionLabel}`;
  if (r.status !== "pending") {
    const done = r.status === "rejected" ? "reject" : isIssued(r) && r.reviewedAt ? "approve" : "";
    if (done === decision) return "already";
    throw new Refused("ALREADY_DECIDED", done === "reject" ? `${label} was already rejected by ${r.reviewedByName || "an approver"}.` : `${label} isn't waiting for approval.`);
  }
  if (decision === "reject" && !String(reason ?? "").trim()) throw new Refused("NO_REASON", "Say why the revision is rejected, so the designer can correct it.");
  if (decision === "approve" && isOutOfDate(r, s)) {
    throw new Refused("OUT_OF_DATE", `A newer revision of ${s.sheetNumber} was issued (rev ${s.currentRevisionLabel || "?"}) since rev ${r.revisionLabel} was proposed. Reject it and ask the designer to upload again.`);
  }
  return "decide";
}

// The sheet first (compare-and-set): two decisions, or a decision and a publish, can't both win.
async function rrClaimSheet(db, c, s, changes, kind, reason = "") {
  const version = Number(s.version ?? 0);
  const n = await db.updateWhere("Sheet", { ItemId: { eq: s.ItemId }, version: { eq: version } }, c.me.tenantRole, {
    ...changes,
    version: version + 1,
    updatedAt: new Date().toISOString(),
    lastChange: { kind, nonce: crypto.randomUUID(), actorUserId: c.me.userId, reason }
  });
  if (n !== 1) throw new Refused("STATE_CHANGED", "Someone else just changed this sheet. It has been reloaded; please try again.");
}

/**
 * Makes a pending revision current: the sheet points at it, the old current one is superseded.
 * Returns the line tellIssued sends ({ sheetId, revisionId, sheetNumber, title, label, previous, created }).
 */
async function approveRevision(db, c, s, r, revs) {
  const issued = revs.filter((x) => isIssued(x) && x.ItemId !== r.ItemId);
  const now = new Date().toISOString();
  await rrClaimSheet(db, c, s, {
    currentRevisionIndex: Number(r.revisionIndex),
    currentRevisionId: r.ItemId,
    currentRevisionLabel: r.revisionLabel,
    currentFileId: r.fileId,
    currentThumbFileId: r.thumbFileId ?? "",
    lastIssuedDate: r.issuedDate ?? "",
    revisionCount: issued.length + 1
  }, "revisionApproved");
  await db.updateWhere("SheetRevision", { ItemId: { eq: r.ItemId } }, c.me.tenantRole, {
    status: "current",
    reviewedByUserId: c.me.userId,
    reviewedByName: rrName(c),
    reviewedAt: now,
    lastChange: { kind: "approved", nonce: crypto.randomUUID(), actorUserId: c.me.userId }
  });
  const older = issued.filter((x) => x.status === "current");
  await Promise.all(older.map((x) => db.updateWhere("SheetRevision", { ItemId: { eq: x.ItemId } }, c.me.tenantRole, {
    status: "superseded",
    supersededAt: now,
    lastChange: { kind: "superseded", nonce: crypto.randomUUID(), actorUserId: c.me.userId }
  })));
  const prev = issuedBefore(r, revs);
  return { sheetId: s.ItemId, revisionId: r.ItemId, sheetNumber: s.sheetNumber, title: s.title ?? "", label: r.revisionLabel, previous: prev?.revisionLabel ?? "", created: !prev };
}

/** Keeps the revision as rejected, with the reason; it never becomes current. */
async function rejectRevision(db, c, s, r, reason) {
  const why = String(reason ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
  await rrClaimSheet(db, c, s, {}, "revisionRejected", why);
  await db.updateWhere("SheetRevision", { ItemId: { eq: r.ItemId } }, c.me.tenantRole, {
    status: "rejected",
    reviewedByUserId: c.me.userId,
    reviewedByName: rrName(c),
    reviewedAt: new Date().toISOString(),
    rejectReason: why,
    lastChange: { kind: "rejected", nonce: crypto.randomUUID(), actorUserId: c.me.userId, reason: why }
  });
  return why;
}

// Email settings: the first row per person wins (two saves at once may both have written one).
async function rrEmailOff(db, c) {
  const prefs = await db.list("NotificationPreference", RR_PREF_FIELDS, c.me.tenantRole).catch(() => []);
  const first = new Map();
  for (const p of [...prefs].sort((x, y) => String(x.ItemId).localeCompare(String(y.ItemId)))) if (!first.has(p.userId)) first.set(p.userId, p);
  return new Set([...first.values()].filter((p) => p.emailEnabled === false).map((p) => p.userId));
}

// One bell for everyone in `people`, and an email to each who has email on.
// `noBell`: email only (the bell went out already).
async function rrSend(db, c, people, { title, body, link, kind, subject, text, button, noBell = false }) {
  const result = { bell: 0, email: 0, failed: [] };
  try {
    if (!people.length) return result;
    const tasks = noBell ? [] : [db.notify(people.map((m) => m.userId), { title, body, link, projectId: c.projectId, kind }).then(() => { result.bell += people.length; })];
    if (subject) {
      const off = await rrEmailOff(db, c);
      const fullSubject = `${c.project?.number ? `[${c.project.number}] ` : ""}${subject}`;
      for (const m of people) {
        if (!m.email || off.has(m.userId)) continue;
        tasks.push(db.mail(m.email, fullSubject, {
          DisplayName: m.displayName || "",
          Heading: subject,
          Text: text,
          ProjectName: c.project?.name || "",
          ButtonLabel: button,
          ButtonUrl: `${db.appUrl}${link}`,
          SettingsUrl: `${db.appUrl}/inbox?tab=settings`
        }).then(() => { result.email += 1; }));
      }
    }
    for (const x of await Promise.allSettled(tasks)) if (x.status === "rejected") result.failed.push(String(x.reason?.message ?? x.reason).slice(0, 200));
  } catch (error) {
    result.failed.push(String(error?.message ?? error).slice(0, 200));
  }
  return result;
}

// The team hears about new sheets and revisions: a bell for everyone, an email when a revision
// replaces an older one ("don't build from the old sheet"). People holding the ball on a pinned RFI
// or punch item hear once the browser has compared the revisions (drawings: tellImpact).
// `approvedFrom`: the designer's name when an approver made their proposal current.
async function tellIssued(db, c, issued, { approvedFrom = "" } = {}) {
  const empty = { bell: 0, email: 0, failed: [] };
  const others = c.active.filter((m) => m.userId !== c.me.userId);
  if (!others.length || !issued.length) return empty;
  const revised = issued.filter((r) => !r.created);
  const line = (r) => (r.created ? `${r.sheetNumber} ${r.title} rev ${r.label} (new sheet)` : `${r.sheetNumber} rev ${r.label} supersedes rev ${r.previous}`);
  const one = issued.length === 1;
  const title = one
    ? issued[0].created ? `New sheet ${issued[0].sheetNumber} rev ${issued[0].label}` : `${issued[0].sheetNumber} revised to rev ${issued[0].label}`
    : `${issued.length} drawing revisions issued`;
  const by = approvedFrom ? `by ${approvedFrom}, approved by ${rrName(c)}` : `by ${rrName(c)}`;
  const link = one ? `/drawings/${issued[0].sheetId}?project=${c.projectId}` : `/drawings?project=${c.projectId}`;
  const bell = { title, body: `${issued.map(line).join("; ").slice(0, 400)} · ${by}`, link, kind: "drawing.revision_published" };
  if (!revised.length) return rrSend(db, c, others, bell);
  // Bell for everyone, email only about revisions that replace an older one.
  const subject = revised.length === 1 ? `${revised[0].sheetNumber} revised to rev ${revised[0].label}` : `${revised.length} drawings revised`;
  const mailLink = revised.length === 1 ? `/drawings/${revised[0].sheetId}?project=${c.projectId}` : `/drawings?project=${c.projectId}`;
  const text = `${revised.map(line).join("; ")}${approvedFrom ? ` (${by})` : ""}. Older revisions stay viewable but are marked superseded: build from the current one.`;
  const a = await rrSend(db, c, others, bell);
  const b = await rrSend(db, c, others.filter((m) => m.email), { ...bell, link: mailLink, subject, text, button: "Open the drawing", noBell: true });
  return { bell: a.bell, email: b.email, failed: [...a.failed, ...b.failed] };
}

/**
 * The approvers hear that a designer proposed a revision (bell and email). `rfis`: the RFIs it was
 * uploaded for ({ ItemId, number }); one revision for one RFI is decided on the RFI, so the link opens it.
 */
async function tellProposed(db, c, proposed, rfis = []) {
  const approvers = c.active.filter((m) => m.userId !== c.me.userId && projectCan(m.role, "drawing.approve_revision"));
  const one = proposed.length === 1;
  const numbers = [...new Set(rfis.map((x) => x.number).filter(Boolean))];
  const forRfi = numbers.length ? ` (for ${numbers.join(", ")})` : "";
  const onRfi = one && rfis.length === 1;
  const what = one ? `${proposed[0].sheetNumber} rev ${proposed[0].label}` : `${proposed.length} drawing revisions`;
  const link = onRfi ? `/rfis/${rfis[0].ItemId}?project=${c.projectId}`
    : one ? `/drawings/${proposed[0].sheetId}?project=${c.projectId}&rev=${proposed[0].revisionIndex}` : `/drawings?project=${c.projectId}`;
  const subject = `Approve ${what}`;
  return rrSend(db, c, approvers, {
    title: subject,
    body: `${rrName(c)} proposed ${what}${forRfi}. It isn't issued until you or another approver approves it.`,
    link,
    kind: "drawing.revision_proposed",
    subject,
    text: `${rrName(c)} proposed ${what}${forRfi}. The site keeps building from the current revision until it is approved. `
      + (onRfi ? "Open the RFI to see the answer and what changed, then approve or reject it there." : "Open it to see what changed, then approve or reject it."),
    button: onRfi ? "Open the RFI" : "Review the revision"
  });
}

/**
 * The designer hears that their revision was rejected, and why. `rfi` ({ ItemId, number }): it came
 * with an answer to that RFI, which is back with them; the link opens the RFI.
 */
async function tellRejected(db, c, s, r, reason, { rfi } = {}) {
  const uploader = c.active.find((m) => m.userId === r.uploadedByUserId && m.userId !== c.me.userId);
  if (!uploader) return { bell: 0, email: 0, failed: [] };
  const subject = `${s.sheetNumber} rev ${r.revisionLabel} was rejected`;
  const back = rfi ? ` ${rfi.number || "The RFI"} is back with you.` : "";
  return rrSend(db, c, [uploader], {
    title: subject,
    body: `${rrName(c)}: ${reason}${rfi ? ` ·${back}` : ""}`.slice(0, 400),
    link: rfi ? `/rfis/${rfi.ItemId}?project=${c.projectId}` : `/drawings/${s.ItemId}?project=${c.projectId}&rev=${r.revisionIndex}`,
    kind: "drawing.revision_rejected",
    subject,
    text: `${rrName(c)} rejected ${s.sheetNumber} rev ${r.revisionLabel}: ${reason}.${back} Upload a corrected revision when it's ready.`,
    button: rfi ? "Open the RFI" : "Open the drawing"
  });
}
// <<< shared revision review

// ---------- who is asking, on which project ----------
async function projectContext(db, me, projectId, { write = false } = {}) {
  const id = String(projectId ?? "");
  if (!id) throw new Refused("NOT_FOUND", "Choose a project first.");
  const [projects, team] = await Promise.all([
    db.list("Project", `ItemId number name status timezone settings { ${PLACES_FIELDS} }`, me.tenantRole, { ItemId: id }),
    db.list("ProjectMember", TEAM_FIELDS, me.tenantRole, { projectId: id })
  ]);
  const project = projects[0];
  if (!project) throw new Refused("NOT_FOUND", "This project is not in your company.");
  const active = team.filter((r) => r.status === "active");
  const mine = active.find((r) => r.userId === me.userId);
  if (!mine) throw new Refused("NOT_ON_PROJECT", "You're not on this project's team. RFIs are open to the project team only.");
  const archived = project.status === "archived";
  if (write && archived) throw new Refused("ARCHIVED", "This project is archived and read-only.");
  return { me, project, projectId: id, active, mine, role: mine.role, archived, today: todayIn(project.timezone), sitePlaces: sitePlacesOf(project.settings) };
}

const memberOf = (c, userId) => c.active.find((r) => r.userId === userId);

// ---------- visibility and what the caller may do ----------
function involved(r, c) {
  const u = c.me.userId;
  return r.createdByUserId === u || r.ballInCourtUserId === u || (r.assigneeUserIds ?? []).includes(u) || (r.distributionUserIds ?? []).includes(u);
}

// `c.answered` (roles that see only what involves them): RFIs that the caller or their company
// has responded to. Someone who answered keeps seeing the RFI after the ball moves on.
function canSee(r, c) {
  // A draft voided before it was submitted never got a number: it stays as private as the draft was
  // (an owner saw "Test draft - to be voided" in the list, 7 Dec 2026).
  if (r.status === "draft" || (r.status === "void" && !r.number)) return r.createdByUserId === c.me.userId || projectCan(c.role, "rfi.edit");
  if (projectCan(c.role, "rfi.view")) return true;
  if (projectCan(c.role, "rfi.view_involved")) {
    return involved(r, c) || (Boolean(r.createdByCompanyId) && r.createdByCompanyId === c.mine.companyId) || Boolean(c.answered?.has(r.ItemId));
  }
  return false;
}

// Loads c.answered for roles that need it; `rfiId` limits the read to one RFI.
async function loadAnswered(db, c, rfiId) {
  if (projectCan(c.role, "rfi.view") || !projectCan(c.role, "rfi.view_involved")) return;
  const where = rfiId ? { projectId: c.projectId, rfiId } : { projectId: c.projectId };
  const rows = await db.list("RfiResponse", "rfiId authorUserId authorCompanyId isVoided", c.me.tenantRole, where);
  const company = c.mine.companyId;
  c.answered = new Set(rows.filter((x) => !x.isVoided && (x.authorUserId === c.me.userId || (company && x.authorCompanyId === company))).map((x) => x.rfiId));
}

// ---------- @mentions in responses (Block A, part 3) ----------
// The people a response may mention: everyone on the team who can open this RFI (the general
// contractor, the designers and owner who read every RFI, and the subcontractor people it involves).
function mentionable(c, r) {
  return c.active
    .filter((m) => canSee(r, { me: { userId: m.userId }, role: m.role, mine: m }))
    .map((m) => ({ userId: m.userId, displayName: m.displayName ?? "", role: m.role, companyName: m.companyName ?? "" }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}
const MAX_MENTIONS = 10;
// Cleans what the browser sent: ids as strings, no doubles, at most ten, each a person who can open
// the RFI; anyone else is refused by name.
function mentionsInput(raw, c, r) {
  const ids = [...new Set((Array.isArray(raw) ? raw : []).map((v) => String(v ?? "").trim()).filter(Boolean))];
  if (ids.length > MAX_MENTIONS) throw new Refused("TOO_MANY_MENTIONS", `At most ${MAX_MENTIONS} people can be mentioned in one response.`);
  const allowed = new Set(mentionable(c, r).map((p) => p.userId));
  for (const id of ids) {
    if (allowed.has(id)) continue;
    const who = memberOf(c, id)?.displayName || "That person";
    throw new Refused("CANT_MENTION", `${who} can't open ${r.number || "this RFI"}, so can't be mentioned on it.`);
  }
  return ids;
}
// The mentions of one stored response, with today's names (someone who left the team is dropped).
const mentionsOf = (c, row) => (Array.isArray(row.mentionUserIds) ? row.mentionUserIds : []).filter(Boolean).map((id) => memberOf(c, id)).filter(Boolean).map((m) => ({ userId: m.userId, displayName: m.displayName ?? "" }));

function abilities(r, c) {
  const u = c.me.userId;
  const s = r.status;
  const creator = r.createdByUserId === u;
  const manager = r.managerUserId === u;
  const gc = projectCan(c.role, "rfi.respond");
  const assigned = (r.assigneeUserIds ?? []).includes(u) || r.ballInCourtUserId === u;
  const live = ACTIVE.includes(s) && !c.archived;
  const can = {
    edit: !c.archived && (s === "draft" ? creator || projectCan(c.role, "rfi.edit") : live && (projectCan(c.role, "rfi.edit") || manager)),
    submit: !c.archived && s === "draft" && (creator || projectCan(c.role, "rfi.edit")),
    reassign: live && (projectCan(c.role, "rfi.reassign") || manager || (creator && gc)),
    respond: live && (projectCan(c.role, "rfi.respond") || (projectCan(c.role, "rfi.respond_assigned") && assigned)),
    markOfficial: live && (projectCan(c.role, "rfi.mark_official") || manager),
    markOfficialOwn: live && projectCan(c.role, "rfi.mark_official_own"),
    askAgain: !c.archived && s === "answered" && (projectCan(c.role, "rfi.edit") || manager),
    close: !c.archived && s === "answered" && Boolean(r.officialResponseId) && !r.waitingRevisionId && (projectCan(c.role, "rfi.close") || creator),
    reopen: !c.archived && s === "closed" && projectCan(c.role, "rfi.reopen"),
    void: !c.archived && (s === "draft" ? creator || projectCan(c.role, "rfi.void") : live && projectCan(c.role, "rfi.void"))
  };
  return can;
}

function present(r, c) {
  const { tenantRole: _t, clientRequestId: _c, ...out } = r;
  if (!projectCan(c.role, "rfi.see_cost")) for (const k of COST_FIELDS) delete out[k];
  if (!projectCan(c.role, "rfi.see_internal")) delete out.internalNote;
  return out;
}

// ---------- input ----------
const text = (v, max) => String(v ?? "").trim().slice(0, max);

function people(c, ids, { label, max, allowOwner }) {
  if (ids === undefined) return undefined;
  if (!Array.isArray(ids)) throw new Refused("BAD_PEOPLE", `Choose the ${label} from the project team.`);
  const out = [...new Set(ids.map(String))];
  if (out.length > max) throw new Refused("BAD_PEOPLE", `At most ${max} ${label}.`);
  for (const id of out) {
    const m = memberOf(c, id);
    if (!m) throw new Refused("ASSIGNEE_NOT_MEMBER", `Everyone in ${label} must be on the project team.`);
    if (!allowOwner && m.role === "owner-viewer") throw new Refused("ASSIGNEE_NOT_ALLOWED", "Owners read RFIs but don't answer them. Put them on the distribution list instead.");
  }
  return out;
}

// Merges `args` over `base` (an existing RFI, or {} for a new one) and checks the result.
// `submit`: the RFI is (or becomes) open, so everything needed to answer it must be there.
function rfiInput(args, base, c, { submit }) {
  const seesCost = projectCan(c.role, "rfi.see_cost");
  const seesInternal = projectCan(c.role, "rfi.see_internal");
  const has = (k) => args[k] !== undefined;
  const v = {
    subject: has("subject") ? text(args.subject, 200) : base.subject ?? "",
    question: has("question") ? String(args.question ?? "").trim() : base.question ?? "",
    suggestedAnswer: has("suggestedAnswer") ? String(args.suggestedAnswer ?? "").trim() : base.suggestedAnswer ?? "",
    priority: has("priority") ? String(args.priority) : base.priority ?? "normal",
    discipline: has("discipline") ? text(args.discipline, 60) : base.discipline ?? "",
    location: has("location") ? text(args.location, 120) : base.location ?? "",
    placeCode: has("placeCode") ? placeCodeInput(args.placeCode, c.sitePlaces) : base.placeCode ?? "",
    dueDate: has("dueDate") ? String(args.dueDate ?? "") : base.dueDate ?? "",
    assigneeUserIds: people(c, args.assigneeUserIds, { label: "assignees", max: 10, allowOwner: false }) ?? base.assigneeUserIds ?? [],
    distributionUserIds: people(c, args.distributionUserIds, { label: "the distribution list", max: 50, allowOwner: true }) ?? base.distributionUserIds ?? []
  };
  if (v.subject.length < 3) throw new Refused("BAD_SUBJECT", "Write a subject (at least 3 characters).");
  if (v.question.length > 10000 || v.suggestedAnswer.length > 10000) throw new Refused("TOO_LONG", "The question and the suggested answer can be at most 10 000 characters.");
  if (!PRIORITIES.includes(v.priority)) throw new Refused("BAD_PRIORITY", "Choose a priority.");
  if (v.dueDate && !DATE.test(v.dueDate)) throw new Refused("BAD_DUE_DATE", "Enter a valid due date.");
  if (v.dueDate) v.dueDate = nextWorkingDay(v.dueDate);
  if (has("dueDate") && v.dueDate && v.dueDate < c.today) throw new Refused("DUE_DATE_IN_PAST", "The due date can't be in the past.");
  if (submit) {
    if (!v.question) throw new Refused("BAD_QUESTION", "Write the question before submitting.");
    if (!v.assigneeUserIds.length) throw new Refused("NO_ASSIGNEE", "Choose who should answer before submitting.");
    if (!v.dueDate) throw new Refused("BAD_DUE_DATE", "Choose a due date before submitting.");
  }

  // Cost and schedule impact: only roles that see them may set them.
  const costSent = COST_FIELDS.some((k) => has(k) && args[k] !== "" && args[k] !== null && !(k.endsWith("Impact") && args[k] === "tbd"));
  if (costSent && !seesCost) throw new Refused("FORBIDDEN_FIELD", "Cost and schedule impact are set by the general contractor.");
  if (has("internalNote") && String(args.internalNote ?? "").trim() && !seesInternal) throw new Refused("FORBIDDEN_FIELD", "Internal notes are for the general contractor only.");
  if (seesCost) {
    v.costImpact = has("costImpact") ? String(args.costImpact) : base.costImpact ?? "tbd";
    v.scheduleImpact = has("scheduleImpact") ? String(args.scheduleImpact) : base.scheduleImpact ?? "tbd";
    if (!IMPACTS.includes(v.costImpact) || !IMPACTS.includes(v.scheduleImpact)) throw new Refused("BAD_IMPACT", "Cost and schedule impact are No, Yes or To be decided.");
    if (has("costImpactAmount")) {
      const n = args.costImpactAmount === "" || args.costImpactAmount === null ? undefined : Number(args.costImpactAmount);
      if (n !== undefined && !(Number.isFinite(n) && n >= 0)) throw new Refused("BAD_AMOUNT", "The cost amount must be a positive number.");
      if (n !== undefined) v.costImpactAmount = n;
    }
    if (has("scheduleImpactDays")) {
      const n = args.scheduleImpactDays === "" || args.scheduleImpactDays === null ? undefined : Number(args.scheduleImpactDays);
      if (n !== undefined && !(Number.isInteger(n) && n >= 0)) throw new Refused("BAD_DAYS", "The schedule impact must be a whole number of days.");
      if (n !== undefined) v.scheduleImpactDays = n;
    }
  } else if (!base.ItemId) {
    v.costImpact = "tbd";
    v.scheduleImpact = "tbd";
  }
  if (seesInternal && has("internalNote")) v.internalNote = text(args.internalNote, 5000);
  return v;
}

// ---------- ball in court ----------
function ball(c, userId, role) {
  const m = userId ? memberOf(c, userId) : undefined;
  return { ballInCourtUserId: userId || "", ballInCourtCompanyId: m?.companyId ?? "", ballInCourtName: m?.displayName ?? "", ballInCourtRole: userId ? role : "none" };
}
const NO_BALL = { ballInCourtUserId: "", ballInCourtCompanyId: "", ballInCourtName: "", ballInCourtRole: "none" };

// The RFI manager reviews answers and closes: the creator when they are a PM, else the first PM.
function defaultManager(c) {
  if (c.role === "project-manager") return c.me.userId;
  return c.active.find((r) => r.role === "project-manager")?.userId ?? c.me.userId;
}

// Opening: a GC role sends it straight to the first assignee; a subcontractor's RFI goes to the
// manager first, who reviews it and passes it on (03-rfis §5).
const openingBall = (c, v, managerUserId) => (projectCan(c.role, "rfi.respond") ? ball(c, v.assigneeUserIds[0], "assignee") : ball(c, managerUserId, "manager"));

const searchTextOf = (r) => [r.number, r.subject, r.ballInCourtName].filter(Boolean).join(" ").toLowerCase();

// ---------- reading ----------
async function loadRfi(db, c, rfiId) {
  const rows = await db.list("Rfi", RFI_FIELDS, c.me.tenantRole, { projectId: c.projectId, ItemId: String(rfiId ?? "") });
  const r = rows[0];
  if (r && !canSee(r, c)) await loadAnswered(db, c, r.ItemId);
  if (!r || !canSee(r, c)) throw new Refused("NOT_FOUND", "This RFI doesn't exist, or you can't open it.");
  return r;
}

async function detail(db, c, rfiOrId) {
  const r = typeof rfiOrId === "string" ? await loadRfi(db, c, rfiOrId) : rfiOrId;
  const [all, events, drawings] = await Promise.all([
    db.list("RfiResponse", RESPONSE_FIELDS, c.me.tenantRole, { projectId: c.projectId, rfiId: r.ItemId }),
    db.list("ActivityEvent", EVENT_FIELDS, c.me.tenantRole, { projectId: c.projectId, recordId: r.ItemId }),
    drawingsOf(db, c, r)
  ]);
  const responses = all.filter((x) => !x.isVoided).sort((a, b) => String(a.postedAt).localeCompare(String(b.postedAt)));
  return {
    ok: true,
    rfi: present(r, c),
    can: abilities(r, c),
    files: await fileLinksFor(db, r, responses),
    responses: responses.map(({ tenantRole: _t, ...x }) => ({ ...x, mentions: mentionsOf(c, x) })),
    people: mentionable(c, r),
    drawings,
    history: events
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .map((e) => ({ ItemId: e.ItemId, action: e.action, actorName: e.actorName, at: e.at, summary: e.summary, reason: e.reason, fromStatus: e.fromStatus, toStatus: e.toStatus }))
  };
}

// Where the RFI is pinned on drawings (a pinned RFI is linked both ways: the pin opens the RFI, and
// the RFI opens the sheet at the pin). One entry per sheet: the pin shown on the sheet's current
// revision, else the newest one (a pin can end on an older revision). Voided pins and sheets are
// left out; roles without drawings get none. A failed read leaves the section empty rather than
// failing the whole RFI.
async function drawingsOf(db, c, r) {
  if (!projectCan(c.role, "drawing.view") && !projectCan(c.role, "drawing.view_relevant")) return [];
  try {
    const pins = (await db.list("Pin", "ItemId sheetId fromRevisionIndex toRevisionIndex x y isVoided", c.me.tenantRole, { projectId: c.projectId, linkedRecordType: "rfi", linkedRecordId: r.ItemId }))
      .filter((p) => !p.isVoided && p.sheetId);
    if (!pins.length) return [];
    const sheetIds = [...new Set(pins.map((p) => p.sheetId))];
    const out = await Promise.all(sheetIds.map(async (sheetId) => {
      const [[sheet], revs] = await Promise.all([
        db.list("Sheet", SHEET_FIELDS, c.me.tenantRole, { projectId: c.projectId, ItemId: sheetId }),
        db.list("SheetRevision", REV_FIELDS, c.me.tenantRole, { projectId: c.projectId, sheetId })
      ]);
      if (!sheet || sheet.isVoided) return undefined;
      const current = Number(sheet.currentRevisionIndex ?? 0);
      const on = (p, n) => Number(p.fromRevisionIndex) <= n && (!Number(p.toRevisionIndex) || Number(p.toRevisionIndex) >= n);
      const mine = pins.filter((p) => p.sheetId === sheetId).sort((a, b) => Number(b.fromRevisionIndex) - Number(a.fromRevisionIndex));
      const pin = mine.find((p) => on(p, current)) ?? mine[0];
      const label = (n) => revs.find((x) => Number(x.revisionIndex) === Number(n) && !x.isVoided)?.revisionLabel ?? "";
      return {
        pinId: pin.ItemId,
        sheetId,
        sheetNumber: sheet.sheetNumber ?? "",
        title: sheet.title ?? "",
        x: Number(pin.x),
        y: Number(pin.y),
        placedOnIndex: Number(pin.fromRevisionIndex),
        placedOnLabel: label(pin.fromRevisionIndex),
        currentLabel: sheet.currentRevisionLabel ?? label(current),
        onCurrent: on(pin, current),
        revisions: revs
          .filter((x) => !x.isVoided && (x.rfiIds ?? []).includes(r.ItemId) && seesRev(x, c))
          .sort((a, b) => Number(b.revisionIndex) - Number(a.revisionIndex))
          .map((x) => presentRev(x, sheet, c))
      };
    }));
    return out.filter(Boolean).sort((a, b) => String(a.sheetNumber).localeCompare(String(b.sheetNumber)));
  } catch {
    return [];
  }
}

// ---------- drawing revisions that answer an RFI (docs/RFI_ANSWER_WITH_REVISION_PLAN.md) ----------
// A designer answering a pinned RFI uploads the next revision of that sheet in the drawings Function
// (publish with rfiId), then posts the answer with it here (respond with revisionIds). The revision
// waits for approval; the PM, superintendent or document controller decides it on the RFI page.

/** Issued revisions for everyone; a pending or rejected one for approvers and its uploader. */
const seesRev = (x, c) => isIssued(x) || (isProposal(x) && seesProposal(x, c.role, c.me.userId));

function presentRev(x, sheet, c) {
  return {
    revisionId: x.ItemId,
    sheetId: x.sheetId,
    revisionIndex: Number(x.revisionIndex),
    revisionLabel: x.revisionLabel ?? "",
    status: x.status,
    uploadedByName: x.uploadedByName ?? "",
    uploadedAt: x.uploadedAt,
    reviewedByName: x.reviewedByName ?? "",
    reviewedAt: x.reviewedAt ?? null,
    rejectReason: x.rejectReason ?? "",
    outOfDate: isOutOfDate(x, sheet),
    canDecide: x.status === "pending" && !c.archived && projectCan(c.role, "drawing.approve_revision")
  };
}

async function revisionsByIds(db, c, ids) {
  const rows = await Promise.all(ids.map((id) => db.list("SheetRevision", REV_FIELDS, c.me.tenantRole, { projectId: c.projectId, ItemId: id })));
  return rows.map((x) => x[0]).filter(Boolean);
}

/** The revisions an answer comes with: uploaded for this RFI, visible to the caller, not rejected. */
async function revisionsInput(db, c, r, raw) {
  const ids = [...new Set((Array.isArray(raw) ? raw : []).map((v) => String(v ?? "").trim()).filter(Boolean))];
  if (!ids.length) return [];
  if (ids.length > MAX_REVISIONS) throw new Refused("TOO_MANY_REVISIONS", `An answer can come with at most ${MAX_REVISIONS} drawing revisions.`);
  const found = await revisionsByIds(db, c, ids);
  return ids.map((id) => {
    const x = found.find((y) => y.ItemId === id);
    if (!x || x.isVoided || !seesRev(x, c) || !(x.rfiIds ?? []).includes(r.ItemId)) {
      throw new Refused("REVISION_NOT_FOR_RFI", `That drawing revision wasn't uploaded for ${label(r)}. Upload it from this RFI.`);
    }
    if (x.status === "rejected") throw new Refused("REVISION_REJECTED", `${x.sheetNumber} rev ${x.revisionLabel} was rejected. Upload a corrected revision.`);
    return x;
  });
}

/** The revision an answer still waits on: pending, or rejected (rule 8: the RFI can't close meanwhile). */
const waitingOf = (revs) => revs.find((x) => !x.isVoided && (x.status === "pending" || x.status === "rejected"))?.ItemId ?? "";
const revName = (x) => `${x.sheetNumber} rev ${x.revisionLabel}`;

/** One RFI update that is retried on a concurrent change; `changesFor(r)` returns undefined for "nothing to do". */
async function saveRetrying(db, c, r, changesFor, kind, extra) {
  for (let attempt = 1; ; attempt += 1) {
    const changes = changesFor(r);
    if (!changes) return r;
    try {
      return await save(db, c, r, changes, kind, extra);
    } catch (error) {
      if (!(error instanceof Refused) || error.code !== "STATE_CHANGED" || attempt >= 3) throw error;
      r = await loadRfi(db, c, r.ItemId);
    }
  }
}

function sheetHistory(db, c, s, action, summary, extra = {}) {
  return db.audit(c.me, { projectId: c.projectId, recordType: "sheet", recordId: s.ItemId, recordNumber: s.sheetNumber, action, actorName: c.mine.displayName, summary, reason: extra.reason });
}

async function list(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const [rows] = await Promise.all([db.list("Rfi", RFI_FIELDS, me.tenantRole, { projectId: c.projectId }), loadAnswered(db, c)]);
  return {
    ok: true,
    role: c.role,
    canCreate: !c.archived && projectCan(c.role, "rfi.create"),
    seesCost: projectCan(c.role, "rfi.see_cost"),
    seesInternal: projectCan(c.role, "rfi.see_internal"),
    rfis: rows.filter((r) => canSee(r, c)).map((r) => present(r, c))
  };
}

// ---------- writing ----------
// One compare-and-set update: matches the version read, bumps it, stamps lastChange.
async function save(db, c, r, changes, kind, extra = {}) {
  const next = { ...r, ...changes };
  const version = Number(r.version ?? 0);
  const n = await db.updateWhere("Rfi", { ItemId: { eq: r.ItemId }, version: { eq: version } }, c.me.tenantRole, {
    ...changes,
    version: version + 1,
    searchText: searchTextOf(next),
    lastChange: {
      kind,
      nonce: crypto.randomUUID(),
      fromStatus: r.status,
      toStatus: next.status,
      previousBallUserId: r.ballInCourtUserId ?? "",
      actorUserId: c.me.userId,
      reason: extra.reason ?? ""
    }
  });
  if (n !== 1) throw new Refused("STATE_CHANGED", "Someone else just changed this RFI. It has been reloaded; please try again.");
  return { ...next, version: version + 1 };
}

const label = (r) => r.number || "a draft RFI";
const withFiles = (n) => (n ? ` (${n} file${n === 1 ? "" : "s"})` : "");
const actor = (c) => c.mine.displayName || "Someone";

function history(db, c, r, action, summary, extra = {}) {
  return db.audit(c.me, {
    projectId: c.projectId,
    recordType: "rfi",
    recordId: r.ItemId,
    recordNumber: r.number || undefined,
    action,
    actorName: c.mine.displayName,
    summary,
    reason: extra.reason,
    fromStatus: extra.fromStatus,
    toStatus: extra.toStatus
  });
}

// ---------- telling people (bell + email; docs/architecture/10-notifications.md) ----------
// After a change that moves work, the people concerned hear about it:
// - whoever now holds the ball: bell AND email ("RFI-002 needs your answer");
// - the creator, when their RFI is answered or closed: bell and email;
// - the distribution list (and, on void or close, the others involved): bell only.
// Never the person who made the change, never someone who can't open the RFI, and never cost
// figures or internal notes. Each person gets one notice per change (the first that applies).
// A failure here never fails the change: it is returned as `notified.failed` for support.
const PREF_FIELDS = "ItemId userId emailEnabled";
// Email bodies are HTML: what people typed (subjects, names) is escaped before it goes in.
// Mail escapes every template value itself, so values go in as plain text (a second escape showed "&amp;" in emails, fixed 17 Dec 2026).
const shortDate = (iso) => {
  try {
    return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${String(iso).slice(0, 10)}T12:00:00Z`));
  } catch {
    return String(iso);
  }
};

function notices(c, before, r, event, extra) {
  const num = r.number || "An RFI";
  const who = actor(c);
  const due = r.dueDate && ACTIVE.includes(r.status) ? ` · due ${shortDate(r.dueDate)}` : "";
  const why = extra.reason ? ` · “${extra.reason.slice(0, 200)}”` : "";
  const files = fileCount(extra.files);
  const out = new Map();
  const add = (userId, kind, title, body, email) => {
    if (!userId || userId === c.me.userId || out.has(userId)) return;
    out.set(userId, { kind, title, body, email });
  };
  const ballMoved = Boolean(r.ballInCourtUserId) && r.ballInCourtUserId !== (before?.ballInCourtUserId ?? "");
  if (ballMoved) {
    const title = r.ballInCourtRole !== "manager" ? `${num} needs your answer`
      // Close waits while the official answer's drawing revision waits: say what comes first.
      : r.status === "answered" && r.waitingRevisionId ? `${num} was answered with a drawing revision: decide on it, then close`
      : r.status === "answered" ? `${num} was answered: please review and close`
      : `${num} is waiting for you`;
    add(r.ballInCourtUserId, "turn", title, `${r.subject}${due} · from ${who}${why}${files}`, true);
  }
  // Named with @ in a response: a bell and an email with the words.
  if (extra.mentionUserIds?.length) {
    const words = String(extra.body ?? "");
    const quote = words ? ` · “${words.length > 200 ? `${words.slice(0, 200)}…` : words}”` : "";
    for (const u of extra.mentionUserIds) add(u, "mention", `${who} mentioned you on ${num}`, `${r.subject}${quote}${files}`, true);
  }
  if (event === "answered") add(r.createdByUserId, "decided", `Your ${num} was answered`, `${r.subject} · answered by ${extra.answeredBy || who}${files}`, true);
  if (event === "closed") add(r.createdByUserId, "decided", `Your ${num} was closed`, `${r.subject} · closed by ${who}`, true);
  const info = { submitted: "was raised", answered: "was answered", closed: "was closed", voided: "was voided", reopened: "was reopened" }[event];
  if (info) {
    const others = [...(r.distributionUserIds ?? [])];
    if (event === "closed") others.push(...(r.assigneeUserIds ?? []));
    if (event === "voided") others.push(r.createdByUserId, before?.ballInCourtUserId, ...(r.assigneeUserIds ?? []));
    for (const u of others) add(u, "info", `${num} ${info}`, `${r.subject} · ${who}${why}${files}`, false);
  }
  // A response while the ball stays put: the holder hears about it in the bell.
  if (event === "responded" && !ballMoved) add(r.ballInCourtUserId, "info", `New response on ${num}`, `${r.subject} · ${who}${files}`, false);
  return out;
}

async function tell(db, c, before, r, event, extra = {}) {
  const result = { bell: 0, email: 0, failed: [] };
  try {
    if (r.status === "draft") return result;
    const wanted = notices(c, before, r, event, extra);
    // Only active team members who can open this RFI (subcontractors see only what involves them).
    const ids = [...wanted.keys()].filter((u) => {
      const m = memberOf(c, u);
      return m && canSee(r, { me: { userId: u }, role: m.role, mine: m });
    });
    if (!ids.length) return result;
    const link = `/rfis/${r.ItemId}?project=${c.projectId}`;
    const prefs = await db.list("NotificationPreference", PREF_FIELDS, c.me.tenantRole).catch(() => []);
    // One row per person; if two were ever made, the first by id counts (as in the projects Function).
    const firstPref = new Map();
    for (const p of [...prefs].sort((x, y) => String(x.ItemId).localeCompare(String(y.ItemId)))) if (!firstPref.has(p.userId)) firstPref.set(p.userId, p);
    const emailOff = new Set([...firstPref.values()].filter((p) => p.emailEnabled === false).map((p) => p.userId));
    const groups = new Map();
    for (const u of ids) {
      const n = wanted.get(u);
      const key = `${n.kind}\n${n.title}\n${n.body}`;
      if (!groups.has(key)) groups.set(key, { n, users: [] });
      groups.get(key).users.push(u);
    }
    const tasks = [];
    for (const { n, users } of groups.values()) {
      tasks.push(db.notify(users, { title: n.title, body: n.body, link, projectId: c.projectId, kind: `rfi.${n.kind}` }).then(() => { result.bell += users.length; }));
    }
    for (const u of ids) {
      const n = wanted.get(u);
      const m = memberOf(c, u);
      if (!n.email || emailOff.has(u) || !m.email) continue;
      const subject = `${c.project.number ? `[${c.project.number}] ` : ""}${n.title}`;
      tasks.push(db.mail(m.email, subject, {
        DisplayName: m.displayName || "",
        Heading: n.title,
        Text: n.body,
        ProjectName: c.project.name || "",
        ButtonLabel: "Open the RFI",
        ButtonUrl: `${db.appUrl}${link}`,
        SettingsUrl: `${db.appUrl}/inbox?tab=settings`
      }).then(() => { result.email += 1; }));
    }
    for (const x of await Promise.allSettled(tasks)) if (x.status === "rejected") result.failed.push(String(x.reason?.message ?? x.reason).slice(0, 200));
  } catch (error) {
    result.failed.push(String(error?.message ?? error).slice(0, 200));
  }
  return result;
}

// ---------- a pin on a drawing (New RFI here, from the sheet viewer) ----------
// Same rules as the drawings Function: drawing.pin, on the sheet's current revision only.
async function checkPin(db, c, pin) {
  if (!projectCan(c.role, "drawing.pin")) throw new Refused("NOT_ALLOWED", "Your role can't place pins on drawings.");
  const [sheet] = await db.list("Sheet", "ItemId sheetNumber currentRevisionIndex currentRevisionLabel isVoided", c.me.tenantRole, { projectId: c.projectId, ItemId: String(pin?.sheetId ?? "") });
  if (!sheet || sheet.isVoided) throw new Refused("NOT_FOUND", "That sheet doesn't exist in this project.");
  if (Number(pin.revisionIndex) !== Number(sheet.currentRevisionIndex ?? 0)) {
    throw new Refused("NOT_CURRENT", `Pins go on the current revision (rev ${sheet.currentRevisionLabel}). Reload the sheet and try again.`);
  }
  const at = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new Refused("BAD_POINT", "Place the pin on the sheet.");
    return Math.round(n * 100000) / 100000;
  };
  return { sheet, x: at(pin.x), y: at(pin.y) };
}

async function placePin(db, c, { sheet, x, y }, r) {
  await db.insert("Pin", {
    tenantRole: c.me.tenantRole,
    projectId: c.projectId,
    sheetId: sheet.ItemId,
    fromRevisionIndex: Number(sheet.currentRevisionIndex),
    toRevisionIndex: 0,
    version: 0,
    x,
    y,
    linkedRecordType: "rfi",
    linkedRecordId: r.ItemId,
    linkedRecordNumber: r.number || "",
    createdByUserId: c.me.userId,
    createdByCompanyId: c.mine.companyId ?? "",
    createdByName: c.mine.displayName ?? "",
    createdAt: new Date().toISOString(),
    isVoided: false,
    lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: c.me.userId }
  });
}

async function create(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!projectCan(c.role, "rfi.create")) throw new Refused("NOT_ALLOWED", "Your project role can't raise RFIs.");
  const clientRequestId = text(args.clientRequestId, 64);
  if (!clientRequestId) throw new Refused("BAD_REQUEST", "Missing request id. Reload the page and try again.");
  // A retried request (double click, network retry) returns the RFI the first one made.
  const earlier = await db.list("Rfi", "ItemId", me.tenantRole, { projectId: c.projectId, clientRequestId });
  if (earlier[0]) return { ...(await detail(db, c, earlier[0].ItemId)), created: false };

  const submit = args.submit === true;
  const v = rfiInput(args, {}, c, { submit });
  const pinAt = args.pin ? await checkPin(db, c, args.pin) : undefined;
  const attachments = (await acceptAttachments(db, me, c.projectId, args.attachments)) ?? [];
  const now = new Date().toISOString();
  const managerUserId = defaultManager(c);
  const row = {
    tenantRole: me.tenantRole,
    projectId: c.projectId,
    clientRequestId,
    ...v,
    attachments,
    status: submit ? "open" : "draft",
    number: "",
    version: 0,
    managerUserId,
    createdByUserId: me.userId,
    createdByCompanyId: c.mine.companyId ?? "",
    createdByName: c.mine.displayName ?? "",
    createdAt: now,
    responseCount: 0,
    isVoided: false,
    ...(submit ? openingBall(c, v, managerUserId) : ball(c, me.userId, "creator"))
  };
  const n = submit ? await allocateNumber(db, me, c.projectId, "rfi", clientRequestId) : undefined;
  if (n) Object.assign(row, { number: n.number, seq: n.seq, openedDate: now });
  row.searchText = searchTextOf(row);
  row.lastChange = { kind: "created", nonce: crypto.randomUUID(), fromStatus: "", toStatus: row.status, previousBallUserId: "", actorUserId: me.userId, reason: "" };
  // A failed save hands its number back, so the next try gets the same one (no gap).
  const rfiId = await db.insert("Rfi", row).catch((error) => giveBackNumber(db, me, c.projectId, "rfi", n, error));
  const saved = { ...row, ItemId: rfiId };
  if (pinAt) await placePin(db, c, pinAt, saved);
  const [, notified] = await Promise.all([
    history(db, c, saved, submit ? "submitted" : "draftCreated", (submit ? `${actor(c)} raised ${row.number} and passed it to ${row.ballInCourtName || "the manager"}` : `${actor(c)} saved a draft`) + withFiles(attachments.length), { toStatus: row.status }),
    submit ? tell(db, c, undefined, saved, "submitted", { files: attachments.length }) : undefined
  ]);
  return { ...(await detail(db, c, saved)), created: true, notified };
}

async function edit(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const r = await loadRfi(db, c, args.rfiId);
  if (!abilities(r, c).edit) throw new Refused("NOT_ALLOWED", r.status === "draft" ? "Only the creator or the Project Manager edits a draft." : "Only the Project Manager or the RFI manager edits an RFI after it is submitted.");
  const changes = rfiInput(args.changes ?? {}, r, c, { submit: r.status !== "draft" });
  const kept = r.attachments ?? [];
  const attachments = await acceptAttachments(db, me, c.projectId, args.changes?.attachments, kept);
  if (attachments) {
    // Once submitted, an RFI's files are part of the record: more can be added, none removed.
    if (r.status !== "draft" && kept.some((a) => !attachments.some((x) => x.fileId === a.fileId))) {
      throw new Refused("FILES_LOCKED", "Files on a submitted RFI stay with it. You can add more, but not remove them.");
    }
    changes.attachments = attachments;
  }
  // The ball holder was an assignee who is no longer one: the ball moves to the first assignee.
  if (r.ballInCourtRole === "assignee" && !changes.assigneeUserIds.includes(r.ballInCourtUserId)) Object.assign(changes, ball(c, changes.assigneeUserIds[0], "assignee"));
  const changed = Object.keys(changes).filter((k) => JSON.stringify(changes[k]) !== JSON.stringify(r[k]));
  if (!changed.length) return detail(db, c, r);
  const saved = await save(db, c, r, changes, "edited");
  await history(db, c, saved, "edited", `${actor(c)} edited ${label(saved)} (${changed.filter((k) => !k.startsWith("ballInCourt")).map((k) => (k === "attachments" ? "files" : k)).join(", ")})`);
  return detail(db, c, saved);
}

async function submit(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const r = await loadRfi(db, c, args.rfiId);
  if (!abilities(r, c).submit) throw new Refused("NOT_ALLOWED", r.status === "draft" ? "Only the creator or the Project Manager submits a draft." : "This RFI is already submitted.");
  const v = rfiInput({}, r, c, { submit: true });
  if (v.dueDate < c.today) throw new Refused("DUE_DATE_IN_PAST", "The due date has passed. Choose a new one before submitting.");
  const managerUserId = r.managerUserId || defaultManager(c);
  const n = await allocateNumber(db, me, c.projectId, "rfi", r.ItemId);
  const now = new Date().toISOString();
  // A failed save hands the number back. If two people submit the same draft at once, the loser's
  // number goes back too, unless a newer one was taken meanwhile: then it stays unused (a gap in
  // the log). Rare enough to accept; the number is claimed with this RFI's id, so it can be traced.
  const saved = await save(db, c, r, { status: "open", number: n.number, seq: n.seq, openedDate: now, managerUserId, ...openingBall(c, v, managerUserId) }, "statusChanged").catch((error) =>
    giveBackNumber(db, me, c.projectId, "rfi", n, error)
  );
  const [, notified] = await Promise.all([
    history(db, c, saved, "submitted", `${actor(c)} submitted ${saved.number} to ${saved.ballInCourtName || "the manager"}`, { fromStatus: "draft", toStatus: "open" }),
    tell(db, c, r, saved, "submitted")
  ]);
  return { ...(await detail(db, c, saved)), notified };
}

async function reassign(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const r = await loadRfi(db, c, args.rfiId);
  if (!abilities(r, c).reassign) throw new Refused("NOT_ALLOWED", "Only the Project Manager, the RFI manager or a GC creator passes the ball.");
  const to = String(args.toUserId ?? "");
  const m = memberOf(c, to);
  if (!m) throw new Refused("ASSIGNEE_NOT_MEMBER", "Choose someone on the project team.");
  if (m.role === "owner-viewer") throw new Refused("ASSIGNEE_NOT_ALLOWED", "Owners read RFIs but don't answer them.");
  if (to === r.ballInCourtUserId) return detail(db, c, r);
  const note = text(args.note, 1000);
  const saved = await save(db, c, r, ball(c, to, to === r.managerUserId ? "manager" : "assignee"), "ballChanged", { reason: note });
  const [, notified] = await Promise.all([
    history(db, c, saved, "ballChanged", `${actor(c)} passed the ball from ${r.ballInCourtName || "nobody"} to ${saved.ballInCourtName}`, { reason: note || undefined }),
    tell(db, c, r, saved, "ballChanged", { reason: note })
  ]);
  return { ...(await detail(db, c, saved)), notified };
}

// Marks one response official (and any earlier one not), then moves the RFI to answered.
async function setOfficial(db, c, r, response, extraChanges = {}) {
  const now = new Date().toISOString();
  const previous = r.officialResponseId && r.officialResponseId !== response.ItemId ? r.officialResponseId : "";
  await db.update("RfiResponse", response.ItemId, c.me.tenantRole, { isOfficial: true, markedOfficialByUserId: c.me.userId, markedOfficialAt: now });
  try {
    const saved = await save(db, c, r, {
      ...extraChanges,
      status: "answered",
      officialResponseId: response.ItemId,
      officialAnswerText: response.body,
      ...(r.answeredDate ? {} : { answeredDate: now }),
      ...ball(c, r.managerUserId, "manager")
    }, "statusChanged");
    if (previous) await db.update("RfiResponse", previous, c.me.tenantRole, { isOfficial: false }).catch(() => undefined);
    return saved;
  } catch (error) {
    await db.update("RfiResponse", response.ItemId, c.me.tenantRole, { isOfficial: false }).catch(() => undefined);
    throw error;
  }
}

async function respond(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  let r = await loadRfi(db, c, args.rfiId);
  const before = r;
  const can = abilities(r, c);
  if (!can.respond) {
    throw new Refused("NOT_ALLOWED_TO_RESPOND", r.status === "draft" ? "Submit the draft before anyone responds." : !ACTIVE.includes(r.status) ? `This RFI is ${r.status}.` : "You can respond when the RFI is assigned to you.");
  }
  const body = String(args.body ?? "").trim();
  const official = args.asOfficial === true;
  const attachments = (await acceptAttachments(db, me, c.projectId, args.attachments)) ?? [];
  const revisions = await revisionsInput(db, c, r, args.revisionIds);
  const waiting = waitingOf(revisions);
  // A photo or a drawing revision alone is a fine reply; an official answer always needs words.
  if (!body && (official || !(attachments.length || revisions.length))) throw new Refused("BAD_BODY", official ? "Write the answer before marking it official." : "Write a response or add a file first.");
  if (body.length > 10000) throw new Refused("TOO_LONG", "A response can be at most 10 000 characters.");
  if (official && !(can.markOfficial || can.markOfficialOwn)) throw new Refused("OFFICIAL_NOT_ALLOWED", "Your role can't mark an answer as official.");
  const mentionUserIds = mentionsInput(args.mentionUserIds, c, r);
  const now = new Date().toISOString();
  const responseId = await db.insert("RfiResponse", {
    tenantRole: me.tenantRole,
    projectId: c.projectId,
    rfiId: r.ItemId,
    rfiNumber: r.number,
    body,
    authorUserId: me.userId,
    authorCompanyId: c.mine.companyId ?? "",
    authorName: c.mine.displayName ?? "",
    authorRole: c.role,
    postedAt: now,
    isOfficial: false,
    source: "app",
    attachments,
    mentionUserIds,
    revisionIds: revisions.map((x) => x.ItemId),
    isVoided: false
  });
  const response = { ItemId: responseId, body, authorUserId: me.userId };
  // The response is stored; the RFI's counters follow. If someone changed the RFI meanwhile, read
  // it again and retry, so the response is never left uncounted.
  for (let attempt = 1; ; attempt += 1) {
    const changes = { responseCount: Number(r.responseCount ?? 0) + 1, lastResponseAt: now };
    // The RFI waits for the drawing of its answer: an official answer decides; a revision that waits holds it.
    if (official || waiting) changes.waitingRevisionId = waiting;
    // The assignee holding the ball answered: it goes to the manager to review.
    if (r.ballInCourtUserId === me.userId && r.ballInCourtRole === "assignee" && r.managerUserId && r.managerUserId !== me.userId) Object.assign(changes, ball(c, r.managerUserId, "manager"));
    try {
      if (official) r = await setOfficial(db, c, r, response, changes);
      else r = await save(db, c, r, changes, "responded");
      break;
    } catch (error) {
      if (!(error instanceof Refused) || error.code !== "STATE_CHANGED" || attempt >= 3) throw error;
      r = await loadRfi(db, c, r.ItemId);
    }
  }
  const [, notified] = await Promise.all([
    history(db, c, r, official ? "answeredOfficially" : "responded", (official ? `${actor(c)} answered ${label(r)} and marked the answer official` : `${actor(c)} responded`) + withFiles(attachments.length)
      + (revisions.length ? ` with ${revisions.map(revName).join(", ")}${waiting ? " (waiting for approval)" : ""}` : ""), official ? { toStatus: "answered" } : {}),
    tell(db, c, before, r, official ? "answered" : "responded", { files: attachments.length, mentionUserIds, body })
  ]);
  return { ...(await detail(db, c, r)), notified };
}

async function markOfficial(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const r = await loadRfi(db, c, args.rfiId);
  const can = abilities(r, c);
  const rows = await db.list("RfiResponse", RESPONSE_FIELDS, me.tenantRole, { projectId: c.projectId, rfiId: r.ItemId, ItemId: String(args.responseId ?? "") });
  const response = rows.find((x) => !x.isVoided);
  if (!response) throw new Refused("NOT_FOUND", "This response doesn't exist.");
  if (!(can.markOfficial || (can.markOfficialOwn && response.authorUserId === me.userId))) {
    throw new Refused("OFFICIAL_NOT_ALLOWED", "Only the Project Manager, the RFI manager, or a designer for their own answer marks it official.");
  }
  if (r.officialResponseId === response.ItemId && r.status === "answered") return detail(db, c, r);
  const waiting = waitingOf(await revisionsByIds(db, c, response.revisionIds ?? []));
  const saved = await setOfficial(db, c, r, response, { waitingRevisionId: waiting });
  const whose = response.authorUserId === me.userId ? "their own answer" : `the answer by ${response.authorName || "someone"}`;
  const [, notified] = await Promise.all([
    history(db, c, saved, "officialAnswer", `${actor(c)} marked ${whose} as official`, { fromStatus: r.status, toStatus: "answered" }),
    tell(db, c, r, saved, "answered", { answeredBy: response.authorName })
  ]);
  return { ...(await detail(db, c, saved)), notified };
}

const requireReason = (args) => {
  const reason = text(args.reason, 1000);
  if (!reason) throw new Refused("REASON_REQUIRED", "Give a reason.");
  return reason;
};

async function clearOfficial(db, c, r) {
  if (r.officialResponseId) await db.update("RfiResponse", r.officialResponseId, c.me.tenantRole, { isOfficial: false }).catch(() => undefined);
}

async function askAgain(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const r = await loadRfi(db, c, args.rfiId);
  if (!abilities(r, c).askAgain) throw new Refused("NOT_ALLOWED", "Only the Project Manager or the RFI manager sends an answered RFI back.");
  const reason = requireReason(args);
  const to = String(args.toUserId ?? "") || (r.assigneeUserIds ?? []).find((u) => memberOf(c, u)) || "";
  if (!memberOf(c, to)) throw new Refused("ASSIGNEE_NOT_MEMBER", "Choose who should answer again.");
  const saved = await save(db, c, r, { status: "open", officialResponseId: "", officialAnswerText: "", ...ball(c, to, "assignee") }, "statusChanged", { reason });
  await clearOfficial(db, c, r);
  const [, notified] = await Promise.all([
    history(db, c, saved, "askedAgain", `${actor(c)} asked ${saved.ballInCourtName} again`, { reason, fromStatus: "answered", toStatus: "open" }),
    tell(db, c, r, saved, "askedAgain", { reason })
  ]);
  return { ...(await detail(db, c, saved)), notified };
}

async function close(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const r = await loadRfi(db, c, args.rfiId);
  const can = abilities(r, c);
  if (!can.close) {
    if (r.status === "closed") return detail(db, c, r); // a double click
    if (r.status === "answered" && r.officialResponseId && r.waitingRevisionId) {
      const [x] = await revisionsByIds(db, c, [r.waitingRevisionId]);
      const what = x ? revName(x) : "Its drawing revision";
      throw new Refused("DRAWING_WAITING", x?.status === "rejected"
        ? `${what} was rejected. Ask for a corrected revision, or mark another answer official, before closing.`
        : `${what} is waiting for approval. Close the RFI once it's approved.`);
    }
    throw new Refused(r.status === "answered" && !r.officialResponseId ? "OFFICIAL_ANSWER_REQUIRED" : "NOT_ALLOWED", r.status !== "answered" ? "Only an answered RFI can be closed." : !r.officialResponseId ? "Mark a response as the official answer first." : "Only the Project Manager or the creator closes an RFI.");
  }
  const saved = await save(db, c, r, { status: "closed", closedDate: new Date().toISOString(), closedByUserId: me.userId, ...NO_BALL }, "statusChanged");
  const [, notified] = await Promise.all([
    history(db, c, saved, "closed", `${actor(c)} closed ${label(saved)}`, { fromStatus: "answered", toStatus: "closed" }),
    tell(db, c, r, saved, "closed")
  ]);
  return { ...(await detail(db, c, saved)), notified };
}

async function reopen(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const r = await loadRfi(db, c, args.rfiId);
  if (!abilities(r, c).reopen) throw new Refused("NOT_ALLOWED", r.status === "closed" ? "Only the Project Manager reopens an RFI." : "Only a closed RFI can be reopened.");
  const reason = requireReason(args);
  const to = String(args.toUserId ?? "") || (r.assigneeUserIds ?? []).find((u) => memberOf(c, u)) || r.managerUserId;
  const saved = await save(db, c, r, { status: "open", officialResponseId: "", officialAnswerText: "", ...ball(c, to, to === r.managerUserId ? "manager" : "assignee") }, "statusChanged", { reason });
  await clearOfficial(db, c, r);
  const [, notified] = await Promise.all([
    history(db, c, saved, "reopened", `${actor(c)} reopened ${label(saved)}`, { reason, fromStatus: "closed", toStatus: "open" }),
    tell(db, c, r, saved, "reopened", { reason })
  ]);
  return { ...(await detail(db, c, saved)), notified };
}

async function voidRfi(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const r = await loadRfi(db, c, args.rfiId);
  if (!abilities(r, c).void) {
    throw new Refused("NOT_ALLOWED", r.status === "draft" ? "Only the creator or the Project Manager voids a draft." : r.status === "closed" || r.status === "void" ? `A ${r.status} RFI can't be voided.` : "Only the Project Manager voids a submitted RFI.");
  }
  const reason = requireReason(args);
  const saved = await save(db, c, r, { status: "void", isVoided: true, voidReason: reason, ...NO_BALL }, "statusChanged", { reason });
  const [, notified] = await Promise.all([
    history(db, c, saved, "voided", `${actor(c)} voided ${label(saved)}`, { reason, fromStatus: r.status, toStatus: "void" }),
    r.status === "draft" ? undefined : tell(db, c, r, saved, "voided", { reason })
  ]);
  return { ...(await detail(db, c, saved)), notified };
}

async function get(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  return detail(db, c, String(args.rfiId ?? ""));
}

// ---------- files (Part 3) ----------
// Download links for the files of an RFI and its responses: { fileId: link }, valid for the
// storage's download expiry. Only ever built after loadRfi() said the caller may see the RFI.
// A storage hiccup leaves the links out instead of failing the page (the files show, without links).
async function fileLinksFor(db, r, responses) {
  const ids = [];
  for (const a of [...(r.attachments ?? []), ...responses.flatMap((x) => x.attachments ?? [])]) ids.push(a.fileId, a.thumbnailFileId);
  if (!ids.some(Boolean)) return {};
  return db.downloadUrls(ids).catch(() => ({}));
}

// Upload links: for a new RFI (anyone who may raise one), or for an RFI the caller may edit or
// answer. The files are attached when the RFI or the response is saved.
async function uploadLinks(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (args.rfiId) {
    const r = await loadRfi(db, c, args.rfiId);
    const can = abilities(r, c);
    if (!(can.edit || can.respond)) throw new Refused("NOT_ALLOWED", "You can add files while you can edit or answer this RFI.");
  } else if (!projectCan(c.role, "rfi.create")) {
    throw new Refused("NOT_ALLOWED", "Your project role can't raise RFIs.");
  }
  return { ok: true, uploads: await issueUploads(db, me, c.projectId, args.files, "rfi") };
}

// Fresh download links (the page asks again when the ones it has are about to run out).
async function fileLinks(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const r = await loadRfi(db, c, args.rfiId);
  const responses = (await db.list("RfiResponse", RESPONSE_FIELDS, me.tenantRole, { projectId: c.projectId, rfiId: r.ItemId })).filter((x) => !x.isVoided);
  return { ok: true, files: await fileLinksFor(db, r, responses) };
}

// ---------- reminders (Part 4, RFI-05; docs/architecture/03-rfis.md §4.7) ----------
// Run only by the hourly `rfi-reminders` workflow (and by a Blocks project admin's
// `blocks logic function test`): see handler(). A person's call can never start it, because it is
// not one of the actions people can name.
// For every active project where it is a working day and 07:00 or later (project timezone):
// - due soon: an open RFI due within 2 working days, not yet reminded for this due date
//   → whoever holds the ball (bell + email);
// - overdue: an open RFI past its due date, not yet reminded today → the ball holder, every working
//   day until it moves (bell + email);
// - the RFI manager: one list of the RFIs that became overdue notices in this run, apart from the
//   ones whose ball they hold themselves (bell + email).
// The marker (dueSoonNotifiedFor / overdueNoticeLastDate) is written BEFORE sending: a crash then
// loses that day's notice instead of sending it twice. Runs that Blocks skips are caught up: the
// next run tells whatever was not told yet today. Emails follow the person's settings (email on,
// and reminder emails on); the bell always rings. Answered, closed, void and draft RFIs never remind.
const REMINDER_HOUR = 7;
const DUE_SOON_DAYS = 2;
const REMINDER_BUDGET_MS = 22_000;


function hourIn(timeZone) {
  try {
    return Number(new Intl.DateTimeFormat("en-GB", { timeZone: timeZone || "UTC", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  } catch {
    return new Date().getUTCHours();
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// What the reminder says, and to whom. `c` is a project context for the service (no caller).
function reminderFor(r, c) {
  const today = c.today;
  const holder = r.ballInCourtUserId && memberOf(c, r.ballInCourtUserId) ? r.ballInCourtUserId : "";
  // Nobody (or someone who left the team) holds the ball: the manager, else every PM, hears instead.
  const to = holder ? [holder]
    : r.managerUserId && memberOf(c, r.managerUserId) ? [r.managerUserId]
    : c.active.filter((m) => m.role === "project-manager").map((m) => m.userId);
  const num = r.number || "An RFI";
  const waiting = r.ballInCourtRole === "manager" ? "waiting for your review" : "waiting for your answer";
  if (r.dueDate < today) {
    const late = workingDaysBetween(r.dueDate, today);
    return { kind: "overdue", to, late, title: `${num} is ${plural(late, "working day")} overdue`, body: `${r.subject} · was due ${shortDate(r.dueDate)} · ${waiting}` };
  }
  const left = workingDaysBetween(today, r.dueDate);
  const when = left === 0 ? "today" : `in ${plural(left, "working day")}`;
  return { kind: "due", to, left, title: `${num} is due ${when}`, body: `${r.subject} · due ${shortDate(r.dueDate)} · ${waiting}` };
}

async function remindProject(db, project, rfis, now, out, options) {
  const tenantRole = project.tenantRole;
  const today = todayIn(project.timezone);
  const team = await db.list("ProjectMember", TEAM_FIELDS, tenantRole, { projectId: project.ItemId });
  const c = { me: { userId: "", tenantRole }, project, projectId: project.ItemId, active: team.filter((m) => m.status === "active"), today };
  const due = [];
  for (const r of rfis) {
    if (r.status !== "open" || r.isVoided || !DATE.test(String(r.dueDate ?? ""))) continue;
    if (r.dueDate < today) {
      if (r.overdueNoticeLastDate !== today) due.push(r);
    } else if (workingDaysBetween(today, r.dueDate) <= DUE_SOON_DAYS && r.dueSoonNotifiedFor !== r.dueDate) {
      due.push(r);
    }
  }
  if (!due.length) return;
  const prefs = await db.list("NotificationPreference", "ItemId userId emailEnabled reminderEmails", tenantRole).catch(() => []);
  const firstPref = new Map();
  for (const p of [...prefs].sort((x, y) => String(x.ItemId).localeCompare(String(y.ItemId)))) if (!firstPref.has(p.userId)) firstPref.set(p.userId, p);
  const emailsOn = (u) => firstPref.get(u)?.emailEnabled !== false && firstPref.get(u)?.reminderEmails !== false;
  const send = async (userIds, n, link, kind) => {
    const ids = userIds.filter((u) => {
      const m = memberOf(c, u);
      return m && (kind === "rfi.digest" || canSee(n.rfi, { me: { userId: u }, role: m.role, mine: m }));
    });
    if (!ids.length || options.dryRun) {
      out.planned.push({ project: project.number, kind, title: n.title, people: ids.length });
      return;
    }
    const tasks = [db.notify(ids, { title: n.title, body: n.body, link, projectId: c.projectId, kind }).then(() => { out.bell += ids.length; })];
    for (const u of ids) {
      const m = memberOf(c, u);
      if (!m.email || !emailsOn(u)) continue;
      tasks.push(db.mail(m.email, `${project.number ? `[${project.number}] ` : ""}${n.title}`, {
        DisplayName: m.displayName || "",
        Heading: n.title,
        Text: n.body,
        ProjectName: project.name || "",
        ButtonLabel: kind === "rfi.digest" ? "Open the overdue RFIs" : "Open the RFI",
        ButtonUrl: `${db.appUrl}${link}`,
        SettingsUrl: `${db.appUrl}/inbox?tab=settings`
      }, tenantRole).then(() => { out.email += 1; }));
    }
    for (const x of await Promise.allSettled(tasks)) if (x.status === "rejected") out.failed.push(String(x.reason?.message ?? x.reason).slice(0, 200));
  };
  const overdueByManager = new Map();
  for (const r of due) {
    if (Date.now() - now > REMINDER_BUDGET_MS) {
      out.leftForNextRun += 1;
      continue;
    }
    const n = { ...reminderFor(r, c), rfi: r };
    // Claim first: a second run (or the retry of this one) finds the marker and skips the RFI.
    if (!options.dryRun) {
      const marker = n.kind === "overdue" ? { overdueNoticeLastDate: today } : { dueSoonNotifiedFor: r.dueDate };
      const claimed = await db.updateWhere("Rfi", { ItemId: { eq: r.ItemId }, version: { eq: Number(r.version ?? 0) } }, tenantRole, marker);
      if (claimed !== 1) continue; // changed meanwhile (answered, moved…): the next run decides again
    }
    out[n.kind === "overdue" ? "overdue" : "dueSoon"] += 1;
    await send(n.to, n, `/rfis/${r.ItemId}?project=${c.projectId}`, n.kind === "overdue" ? "rfi.overdue" : "rfi.due");
    if (n.kind === "overdue") {
      const manager = r.managerUserId && memberOf(c, r.managerUserId) ? r.managerUserId : "";
      if (manager && !n.to.includes(manager)) {
        if (!overdueByManager.has(manager)) overdueByManager.set(manager, []);
        overdueByManager.get(manager).push({ r, late: n.late });
      }
    }
  }
  for (const [manager, items] of overdueByManager) {
    items.sort((a, b) => b.late - a.late);
    const shown = items.slice(0, 6).map(({ r, late }) => `${r.number} (${plural(late, "day")}, ${r.ballInCourtName || "nobody"})`);
    const more = items.length > shown.length ? ` · and ${items.length - shown.length} more` : "";
    const n = {
      title: `${plural(items.length, "RFI")} overdue on ${project.number || project.name}`,
      body: `${shown.join(" · ")}${more}`,
      rfi: items[0].r
    };
    out.digests += 1;
    await send([manager], n, `/rfis?project=${c.projectId}&overdue=1`, "rfi.digest");
  }
}

async function runReminders(ctx, options = {}) {
  const now = Date.now();
  const out = { ok: true, projects: 0, dueSoon: 0, overdue: 0, digests: 0, bell: 0, email: 0, leftForNextRun: 0, failed: [], planned: [] };
  try {
    const db = client(ctx, await serviceToken(ctx));
    // Every company's open RFIs in one read (filtered on the server); then per project.
    const data = await db.gql(
      "query q($input: DynamicQueryInput) { getRfis(input: $input) { items { tenantRole dueSoonNotifiedFor overdueNoticeLastDate " + RFI_FIELDS + " } } }",
      { input: { pageNo: 1, pageSize: 1000, filter: JSON.stringify({ status: "open" }) } }
    );
    const open = (data?.getRfis?.items ?? []).filter((r) => r.status === "open" && r.dueDate);
    if (!open.length) return out;
    const projects = await db.listAll("Project", `ItemId number name status timezone`);
    for (const project of projects) {
      if (project.status === "archived") continue;
      const today = todayIn(project.timezone);
      if (!options.anyTime && !isWorkingDay(today)) continue;
      if (!options.anyTime && hourIn(project.timezone) < REMINDER_HOUR) continue;
      const rfis = open.filter((r) => r.tenantRole === project.tenantRole && r.projectId === project.ItemId);
      if (!rfis.length) continue;
      if (Date.now() - now > REMINDER_BUDGET_MS) {
        out.leftForNextRun += rfis.length;
        continue;
      }
      out.projects += 1;
      await remindProject(db, project, rfis, now, out, options);
    }
  } catch (error) {
    ctx.log.error("rfis reminders failed", { message: error.message });
    out.ok = false;
    out.failed.push(String(error?.message ?? error).slice(0, 200));
  }
  ctx.log.info("rfis reminders", { ...out, planned: out.planned.length });
  if (!options.dryRun) delete out.planned;
  return out;
}

// Approve or reject a revision uploaded for this RFI (the PM, superintendent or document controller).
// Approve: it becomes current, the team hears, the RFI no longer waits for it. Reject: it stays
// rejected; the answer it came with is no longer official, the RFI is Open again with the designer.
// The revision is decided first (it can lose a race on the sheet); the RFI follows, retried.
async function reviewRevision(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  let r = await loadRfi(db, c, args.rfiId);
  const decision = String(args.decision ?? "");
  const [x] = await revisionsByIds(db, c, [String(args.revisionId ?? "")]);
  if (!x || x.isVoided || !(x.rfiIds ?? []).includes(r.ItemId)) throw new Refused("NOT_FOUND", `That drawing revision wasn't uploaded for ${label(r)}.`);
  const [[s], revs] = await Promise.all([
    db.list("Sheet", SHEET_FIELDS, me.tenantRole, { projectId: c.projectId, ItemId: x.sheetId }),
    db.list("SheetRevision", REV_FIELDS, me.tenantRole, { projectId: c.projectId, sheetId: x.sheetId })
  ]);
  const step = checkDecision(x, s, c.role, decision, args.reason);
  if (step === "already") return { ...(await detail(db, c, r)), already: true };
  const from = x.uploadedByName || "the designer";
  const before = r;
  let notified;
  let impactRevisionId;
  if (decision === "approve") {
    const issued = await approveRevision(db, c, s, x, revs);
    await sheetHistory(db, c, s, "revisionApproved", `${actor(c)} approved ${revName(x)} from ${from} for ${label(r)}${issued.previous ? ` (supersedes rev ${issued.previous})` : ""}`);
    notified = await tellIssued(db, c, [issued], { approvedFrom: from });
    // Compared at upload: the screen asks the drawings Function to tell whoever holds the ball on
    // other items pinned in the changed areas (askHolders). Not compared yet: the drawings Function
    // tells them when the comparison is saved.
    if (COMPARED.includes(x.changesStatus)) impactRevisionId = x.ItemId;
    r = await saveRetrying(db, c, r, (cur) => (cur.waitingRevisionId === x.ItemId ? { waitingRevisionId: "" } : undefined), "revisionApproved");
    await history(db, c, r, "revisionApproved", `${actor(c)} approved ${revName(x)} from ${from}`);
  } else {
    const why = await rejectRevision(db, c, s, x, args.reason);
    await sheetHistory(db, c, s, "revisionRejected", `${actor(c)} rejected ${revName(x)} from ${from} for ${label(r)}: ${why}`, { reason: why });
    let reopened = false;
    if (ACTIVE.includes(r.status)) {
      const responses = await db.list("RfiResponse", "ItemId revisionIds isVoided", me.tenantRole, { projectId: c.projectId, rfiId: r.ItemId });
      const withIt = new Set(responses.filter((y) => !y.isVoided && (y.revisionIds ?? []).includes(x.ItemId)).map((y) => y.ItemId));
      const to = memberOf(c, x.uploadedByUserId) ? x.uploadedByUserId : (r.assigneeUserIds ?? []).find((u) => memberOf(c, u)) || r.managerUserId;
      const kind = withIt.has(r.officialResponseId) ? "statusChanged" : "revisionRejected";
      r = await saveRetrying(db, c, r, (cur) => {
        reopened = withIt.has(cur.officialResponseId);
        return {
          waitingRevisionId: x.ItemId,
          ...ball(c, to, to === cur.managerUserId ? "manager" : "assignee"),
          ...(reopened ? { status: "open", officialResponseId: "", officialAnswerText: "" } : {})
        };
      }, kind, { reason: why });
      if (reopened) await clearOfficial(db, c, before);
    }
    await history(db, c, r, "revisionRejected", `${actor(c)} rejected ${revName(x)} from ${from}${reopened ? `; ${label(r)} is open again with ${r.ballInCourtName || from}` : ""}`,
      { reason: why, ...(reopened ? { fromStatus: before.status, toStatus: "open" } : {}) });
    notified = await tellRejected(db, c, s, x, why, { rfi: { ItemId: r.ItemId, number: r.number } });
    // The ball went to someone else (the designer left the team): they hear it's their turn.
    if (r.ballInCourtUserId && r.ballInCourtUserId !== x.uploadedByUserId) {
      const more = await tell(db, c, before, r, "revisionRejected", { reason: why });
      notified = { bell: notified.bell + more.bell, email: notified.email + more.email, failed: [...notified.failed, ...more.failed] };
    }
  }
  return { ...(await detail(db, c, r)), decision, notified, ...(impactRevisionId ? { impactRevisionId } : {}) };
}

export default async function handler(input, ctx) {
  // The hourly reminder workflow. `ctx.run.invokedBy` is set by Blocks, not by the caller, so an
  // app user can't start this. A project admin's test run may ask for a dry run (nothing written
  // or sent) and ignore the working-day and 07:00 rules (anyTime).
  const by = ctx.run?.invokedBy?.type;
  if (by === "workflow") return runReminders(ctx);
  if (by === "test" && input?.action === "reminders") return runReminders(ctx, { dryRun: input.dryRun === true, anyTime: input.anyTime === true });
  return handle(input, ctx, "rfis", {
    list: (args, { db, me }) => list(db, me, args),
    get: (args, { db, me }) => get(db, me, args),
    create: (args, { db, me }) => create(db, me, args),
    edit: (args, { db, me }) => edit(db, me, args),
    submit: (args, { db, me }) => submit(db, me, args),
    reassign: (args, { db, me }) => reassign(db, me, args),
    respond: (args, { db, me }) => respond(db, me, args),
    markOfficial: (args, { db, me }) => markOfficial(db, me, args),
    askAgain: (args, { db, me }) => askAgain(db, me, args),
    close: (args, { db, me }) => close(db, me, args),
    reopen: (args, { db, me }) => reopen(db, me, args),
    void: (args, { db, me }) => voidRfi(db, me, args),
    reviewRevision: (args, { db, me }) => reviewRevision(db, me, args),
    uploadLinks: (args, { db, me }) => uploadLinks(db, me, args),
    fileLinks: (args, { db, me }) => fileLinks(db, me, args)
  });
}
