// Change orders (Block C, basic version; docs/architecture/08-change-orders.md): a priced change
// to the project, line by line per cost code, sent to one approver and approved or rejected with a
// comment. An approved order moves the budget's approved changes in the same step, through the
// shared ledger (applied once even if the Function runs twice). Numbered CO-001… on creation.
// The full design's separate change event is folded in here as `origin` + the linked RFI; the
// deeper version (events, markup, PDF with signatures, revisions sent again) comes later.
// Called from the app with the signed-in user's token (blocksClient.logic.functions.call).
//
//   { action: "list", projectId }                                   -> { changeOrders, can, approvers, costCodes, budget, … }
//   { action: "get", projectId, changeOrderId }                     -> { changeOrder, history, impact, can, files }
//   { action: "uploadLinks", projectId, files }                     -> { uploads }
//   { action: "save", projectId, changeOrderId?, clientRequestId?, title, type, origin?, rfiId?, reason?, description?,
//                      lines: [{ costCodeId, description?, amount }], scheduleImpactDays?, approverUserId?, attachments?, internalNote?, submit? }
//   { action: "submit" | "withdraw" | "revise" | "retryApply", projectId, changeOrderId }
//   { action: "approve", projectId, changeOrderId, comment? }
//   { action: "reject", projectId, changeOrderId, comment }         (comment required)
//   { action: "void", projectId, changeOrderId, reason? }           (reason required for an approved order: its money is taken back)
//   Every change answers the fresh detail.
//
// Who sees what (functions/_shared/permissions.js):
// - change_order.view: the PM, superintendent, document controller and designer see every order
//   (internal notes: the contractor's own staff only). The owner's representative sees owner
//   orders once submitted, never drafts or internal orders.
// - change_order.create: the PM writes, submits, withdraws, revises and voids.
// - change_order.approve_assigned: the owner approves the owner orders addressed to them;
//   change_order.approve: the PM approves internal orders (and owner orders when the project's
//   settings say the PM records the owner's decision). Nobody approves an order they submitted
//   while someone else could.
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

// >>> shared budget: functions/_shared/budget.js (copied by tools/sync-functions.mjs, do not edit here)
// Budget maths shared by the budget and change-orders Functions (copied into both by
// tools/sync-functions.mjs between the "shared budget" markers). One place, so the budget page,
// the owner's summary and a change order's "budget impact" always reconcile.
//
// Money: the gateway stores a Float in whole currency units; every sum here is done in integer
// cents and rounded once (docs/architecture/07-budget.md §1).
// - revised = original + approved changes (from the BudgetLineChange ledger)
// - projected = revised + pending changes (lines of change orders waiting for a decision)
//
// Applying a change order is idempotent: one ledger row per change order line and cost code, with
// key "<changeOrderId>:<costCodeId>:apply" (or ":reversal" when an approved order is voided). A
// second run finds the row and writes nothing, so a Function that runs twice moves the budget once.

const BUDGET_FIELDS = "ItemId projectId status currency rev lineCount originalAmount approvedChanges pendingChanges lockedAt unlockedAt lockedByUserId lockedByName";
const LINE_FIELDS = "ItemId projectId budgetId costCodeId costCode costCodeName division description originalAmount approvedChanges pendingChanges sortOrder createdByChangeOrder isVoided";
const LEDGER_FIELDS = "ItemId projectId key kind budgetLineId costCodeId changeOrderId changeOrderNumber amount appliedAt";
const COST_CODE_FIELDS = "ItemId projectId code name division isActive sortOrder";
const CO_LINE_FIELDS = "ItemId number title type status lines { costCodeId costCode description amount } total decidedAt";
const DEFAULT_CURRENCY = "EUR";
// Largest amount accepted on a line or an original: 1 billion.
const MAX_AMOUNT_CENTS = 100_000_000_000;

// A money input ("1250.50", 1250.5) as integer cents; refused when it is not a number with at most
// two decimals. `allowZero` for originals; a change order line must move something.
function toCents(v, { allowZero = true, allowNegative = false, what = "The amount" } = {}) {
  const s = String(v ?? "").replace(/\s|€/g, "").replace(",", ".").trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) throw new Refused("BAD_AMOUNT", `${what} must be a number with at most two decimals.`);
  const cents = Math.round(Number(s) * 100);
  if (!allowZero && cents === 0) throw new Refused("BAD_AMOUNT", `${what} can't be zero.`);
  if (!allowNegative && cents < 0) throw new Refused("BAD_AMOUNT", `${what} can't be negative.`);
  if (Math.abs(cents) > MAX_AMOUNT_CENTS) throw new Refused("BAD_AMOUNT", `${what} is too large.`);
  return cents;
}
const cents = (v) => Math.round(Number(v ?? 0) * 100) || 0;
const units = (c) => Math.round(c) / 100;

// Cost codes sort by code ("01 50 00" < "03 30 00"), whatever the sortOrder says.
const byCode = (a, b) => String(a.code ?? a.costCode ?? "").localeCompare(String(b.code ?? b.costCode ?? ""), "en", { numeric: true });

async function loadCostCodes(db, tenantRole, projectId) {
  return (await db.list("CostCode", COST_CODE_FIELDS, tenantRole, { projectId })).sort(byCode);
}

// The project's budget and its live lines. Two budgets made at once (Blocks has no unique index):
// the one with the smaller id is the budget, the other is ignored.
async function loadBudget(db, tenantRole, projectId) {
  const [budgets, lines] = await Promise.all([
    db.list("Budget", BUDGET_FIELDS, tenantRole, { projectId }),
    db.list("BudgetLine", LINE_FIELDS, tenantRole, { projectId })
  ]);
  const budget = budgets.sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)))[0];
  return { budget, lines: budget ? lines.filter((l) => l.budgetId === budget.ItemId && !l.isVoided).sort(byCode) : [] };
}

// The budget row, made as a draft when the project has none yet.
async function ensureBudget(db, me, projectId) {
  const { budget } = await loadBudget(db, me.tenantRole, projectId);
  if (budget) return budget;
  // A new budget is in the project's currency (General settings); a draft one follows later changes.
  const [project] = await db.list("Project", "ItemId currency", me.tenantRole, { ItemId: projectId });
  const row = { tenantRole: me.tenantRole, projectId, status: "draft", currency: project?.currency || DEFAULT_CURRENCY, rev: 0, lineCount: 0, originalAmount: 0, approvedChanges: 0, pendingChanges: 0 };
  const ItemId = await db.insert("Budget", row);
  // Someone else may have made one in the same moment: the smaller id wins for both of us.
  return (await loadBudget(db, me.tenantRole, projectId)).budget ?? { ...row, ItemId };
}

// The budget line of one cost code, made with an original of 0 when a change order reaches a cost
// code the budget never had (createdByChangeOrder). A voided line comes back instead of a new one.
async function ensureLine(db, me, budget, costCode, { byChangeOrder = false } = {}) {
  const all = await db.list("BudgetLine", LINE_FIELDS, me.tenantRole, { projectId: budget.projectId, budgetId: budget.ItemId, costCodeId: costCode.ItemId });
  const sorted = all.sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)));
  const live = sorted.find((l) => !l.isVoided) ?? sorted[0];
  if (live) {
    if (live.isVoided) {
      await db.update("BudgetLine", live.ItemId, me.tenantRole, { isVoided: false, createdByChangeOrder: byChangeOrder });
      return { ...live, isVoided: false, createdByChangeOrder: byChangeOrder };
    }
    return live;
  }
  const row = {
    tenantRole: me.tenantRole,
    projectId: budget.projectId,
    budgetId: budget.ItemId,
    costCodeId: costCode.ItemId,
    costCode: costCode.code,
    costCodeName: costCode.name,
    division: costCode.division ?? "",
    description: costCode.name,
    originalAmount: 0,
    approvedChanges: 0,
    pendingChanges: 0,
    sortOrder: Number(costCode.sortOrder ?? 0) || 0,
    createdByChangeOrder: byChangeOrder,
    isVoided: false
  };
  const ItemId = await db.insert("BudgetLine", row);
  return { ...row, ItemId };
}

// Rebuilds approved changes (from the ledger) and pending changes (from change orders waiting for
// a decision) on every line, then the budget's totals. Called after every write that can move
// them; writes only the rows whose figures changed. Answers the fresh budget and lines.
async function recomputeBudget(db, me, projectId) {
  const { budget, lines } = await loadBudget(db, me.tenantRole, projectId);
  if (!budget) return { budget: undefined, lines: [] };
  const [ledger, orders] = await Promise.all([
    db.list("BudgetLineChange", LEDGER_FIELDS, me.tenantRole, { projectId }),
    db.list("ChangeOrder", CO_LINE_FIELDS, me.tenantRole, { projectId, status: "pending" })
  ]);
  const approved = new Map();
  for (const x of ledger) {
    const sign = x.kind === "reversal" ? -1 : 1;
    approved.set(x.costCodeId, (approved.get(x.costCodeId) ?? 0) + sign * cents(x.amount));
  }
  const pending = new Map();
  for (const co of orders) for (const l of co.lines ?? []) pending.set(l.costCodeId, (pending.get(l.costCodeId) ?? 0) + cents(l.amount));
  const totals = { original: 0, approved: 0, pending: 0 };
  const fresh = [];
  for (const l of lines) {
    const a = approved.get(l.costCodeId) ?? 0;
    const p = pending.get(l.costCodeId) ?? 0;
    totals.original += cents(l.originalAmount);
    totals.approved += a;
    totals.pending += p;
    const next = { ...l, approvedChanges: units(a), pendingChanges: units(p) };
    fresh.push(next);
    if (cents(l.approvedChanges) !== a || cents(l.pendingChanges) !== p) await db.update("BudgetLine", l.ItemId, me.tenantRole, { approvedChanges: next.approvedChanges, pendingChanges: next.pendingChanges });
  }
  const summary = { originalAmount: units(totals.original), approvedChanges: units(totals.approved), pendingChanges: units(totals.pending), lineCount: lines.length };
  const changed = ["originalAmount", "approvedChanges", "pendingChanges", "lineCount"].some((k) => Number(budget[k] ?? 0) !== summary[k]);
  if (changed) await db.update("Budget", budget.ItemId, me.tenantRole, { ...summary, rev: Number(budget.rev ?? 0) + 1 });
  return { budget: { ...budget, ...summary, rev: changed ? Number(budget.rev ?? 0) + 1 : Number(budget.rev ?? 0) }, lines: fresh };
}

// Writes the ledger rows of an approved change order (kind "apply"), or takes them back when an
// approved order is voided (kind "reversal"). Idempotent by key. Lines the budget never had are
// made on the way (original 0). Answers how many rows were written this time.
async function applyChangeOrder(db, me, co, kind = "apply") {
  const projectId = co.projectId;
  const budget = await ensureBudget(db, me, projectId);
  const codes = await loadCostCodes(db, me.tenantRole, projectId);
  const byCostCode = new Map();
  for (const l of co.lines ?? []) byCostCode.set(l.costCodeId, (byCostCode.get(l.costCodeId) ?? 0) + cents(l.amount));
  const existing = await db.list("BudgetLineChange", LEDGER_FIELDS, me.tenantRole, { projectId, changeOrderId: co.ItemId });
  const have = new Set(existing.map((x) => x.key));
  let written = 0;
  for (const [costCodeId, amount] of byCostCode) {
    const key = `${co.ItemId}:${costCodeId}:${kind}`;
    if (have.has(key)) continue;
    const code = codes.find((x) => x.ItemId === costCodeId);
    if (!code) throw new Error(`cost code ${costCodeId} of ${co.number} is gone`);
    const line = await ensureLine(db, me, budget, code, { byChangeOrder: true });
    await db.insert("BudgetLineChange", {
      tenantRole: me.tenantRole,
      projectId,
      key,
      kind,
      budgetLineId: line.ItemId,
      costCodeId,
      changeOrderId: co.ItemId,
      changeOrderNumber: co.number ?? "",
      amount: units(amount),
      appliedAt: new Date().toISOString()
    });
    written += 1;
  }
  return written;
}

// Totals by division for the owner's summary (original, approved, revised), never line by line.
function divisionSummary(lines) {
  const map = new Map();
  for (const l of lines) {
    const key = l.division || "Other";
    const d = map.get(key) ?? { division: key, originalAmount: 0, approvedChanges: 0, pendingChanges: 0, lineCount: 0 };
    d.originalAmount += cents(l.originalAmount);
    d.approvedChanges += cents(l.approvedChanges);
    d.pendingChanges += cents(l.pendingChanges);
    d.lineCount += 1;
    map.set(key, d);
  }
  return [...map.values()]
    .sort((a, b) => a.division.localeCompare(b.division, "en", { numeric: true }))
    .map((d) => ({ division: d.division, lineCount: d.lineCount, originalAmount: units(d.originalAmount), approvedChanges: units(d.approvedChanges), pendingChanges: units(d.pendingChanges), revisedAmount: units(d.originalAmount + d.approvedChanges) }));
}

// The standard list a new project starts from (CSI MasterFormat divisions, as in the demo app).
const DEFAULT_COST_CODES = [
  ["01 50 00", "01 General requirements", "Temporary facilities & controls"],
  ["01 71 00", "01 General requirements", "Site supervision & surveying"],
  ["02 41 00", "02 Existing conditions", "Demolition & site clearance"],
  ["03 11 00", "03 Concrete", "Formwork"],
  ["03 21 00", "03 Concrete", "Reinforcement"],
  ["03 30 00", "03 Concrete", "Cast-in-place concrete"],
  ["04 20 00", "04 Masonry", "Unit masonry"],
  ["05 12 00", "05 Metals", "Structural steel framing"],
  ["05 50 00", "05 Metals", "Metal fabrications & stairs"],
  ["06 10 00", "06 Wood & plastics", "Rough carpentry"],
  ["07 50 00", "07 Thermal & moisture", "Membrane roofing"],
  ["07 84 00", "07 Thermal & moisture", "Firestopping"],
  ["08 11 00", "08 Openings", "Metal doors & frames"],
  ["08 44 00", "08 Openings", "Curtain wall & glazed assemblies"],
  ["09 21 00", "09 Finishes", "Gypsum board assemblies"],
  ["09 51 00", "09 Finishes", "Acoustical ceilings"],
  ["09 65 00", "09 Finishes", "Resilient flooring"],
  ["09 91 00", "09 Finishes", "Painting"],
  ["14 21 00", "14 Conveying", "Elevators"],
  ["21 13 00", "21 Fire suppression", "Sprinkler systems"],
  ["22 10 00", "22 Plumbing", "Plumbing piping & fixtures"],
  ["23 30 00", "23 HVAC", "Air distribution"],
  ["23 64 00", "23 HVAC", "Chillers & plant"],
  ["26 05 00", "26 Electrical", "Power distribution"],
  ["26 50 00", "26 Electrical", "Lighting"],
  ["27 10 00", "27 Communications", "Structured cabling"],
  ["28 31 00", "28 Safety & security", "Fire detection & alarm"],
  ["31 23 00", "31 Earthwork", "Excavation & fill"],
  ["32 12 00", "32 Exterior improvements", "Paving"]
].map(([code, division, name], i) => ({ code, division, name, sortOrder: (i + 1) * 10 }));

// The division for a cost code that came without one (a CSV row, a quick Add my own): the standard
// list's division for that exact code, else the division the standard list or this project already
// uses for the same two-digit prefix ("07 50 00" -> "07 Thermal & moisture"), else nothing.
function guessDivision(code, projectCodes = []) {
  const norm = String(code ?? "").trim().toUpperCase();
  const exact = DEFAULT_COST_CODES.find((d) => d.code.toUpperCase() === norm);
  if (exact) return exact.division;
  const prefix = /^(\d{2})(?!\d)/.exec(norm)?.[1];
  if (!prefix) return "";
  const std = DEFAULT_COST_CODES.find((d) => d.code.startsWith(prefix));
  if (std) return std.division;
  const own = projectCodes.find((d) => String(d.code ?? "").trim().startsWith(prefix) && String(d.division ?? "").trim());
  return own ? String(own.division).trim() : "";
}
// <<< shared budget

const TEAM_FIELDS = "ItemId userId displayName email companyId companyName companyRelation role status";
const PREF_FIELDS = "ItemId userId emailEnabled reminderEmails";
const EVENT_FIELDS = "ItemId recordId action actorUserId actorName at summary reason fromStatus toStatus";
const CO_FIELDS =
  "ItemId projectId number seq version revision clientRequestId title description reason type status origin rfiId rfiNumber " +
  "lines { costCodeId costCode description amount } total scheduleImpactDays approverUserId approverName dueDate " +
  "createdByUserId createdByName createdAt submittedAt decidedAt submittedByUserId decidedByUserId decidedByName decisionComment " +
  "ownerVisible attachments { fileId thumbnailFileId fileName contentType sizeBytes uploadedAt } internalNote budgetState budgetError budgetAppliedAt voidReason";
const TYPES = ["owner", "internal"];
const ORIGINS = ["rfi", "owner", "design", "site", "other"];
const MAX_LINES = 100;
const DUE_WORKING_DAYS = 5;

const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const longText = (v, max) => String(v ?? "").trim().slice(0, max);
const actor = (c) => c.mine.displayName || "Someone";
const label = (co) => co.number || "the change order";
const money = (v, currency) => `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 }).format(Number(v ?? 0))} ${currency || DEFAULT_CURRENCY}`;
const signed = (v, currency) => `${Number(v) > 0 ? "+" : ""}${money(v, currency)}`;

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

// ---------- who is asking, on which project ----------
async function projectContext(db, me, projectId, { write = false } = {}) {
  const id = String(projectId ?? "");
  if (!id) throw new Refused("NOT_FOUND", "Choose a project first.");
  const [projects, team] = await Promise.all([
    db.list("Project", `ItemId number name status timezone currency settings { changeOrderApprover }`, me.tenantRole, { ItemId: id }),
    db.list("ProjectMember", TEAM_FIELDS, me.tenantRole, { projectId: id })
  ]);
  const project = projects[0];
  if (!project) throw new Refused("NOT_FOUND", "This project is not in your company.");
  const active = team.filter((r) => r.status === "active");
  const mine = active.find((r) => r.userId === me.userId);
  if (!mine) throw new Refused("NOT_ON_PROJECT", "You're not on this project's team. Change orders are open to the project team only.");
  const archived = project.status === "archived";
  if (write && archived) throw new Refused("ARCHIVED", "This project is archived and read-only.");
  const role = mine.role;
  if (!projectCan(role, "change_order.view")) throw new Refused("NOT_ALLOWED", "Your project role doesn't include change orders.");
  return {
    me,
    project,
    projectId: id,
    active,
    mine,
    role,
    archived,
    today: todayIn(project.timezone),
    // The owner's representative: owner orders only, once submitted.
    ownerOnly: role === "owner-viewer" || mine.companyRelation === "owner",
    staff: mine.companyRelation === "self",
    creator: !archived && projectCan(role, "change_order.create"),
    approverSetting: project.settings?.changeOrderApprover === "project-manager" ? "project-manager" : "owner-viewer"
  };
}

const memberOf = (c, userId) => c.active.find((r) => r.userId === userId);

// Who may be the approver of an order of this type.
function candidatesFor(c, type) {
  const key = type === "owner" && c.approverSetting === "owner-viewer" ? "change_order.approve_assigned" : "change_order.approve";
  return c.active.filter((m) => projectCan(m.role, key));
}
const mayDecide = (co, c) => co.status === "pending" && co.approverUserId === c.me.userId && !c.archived && candidatesFor(c, co.type).some((m) => m.userId === c.me.userId);

function visible(co, c) {
  if (c.ownerOnly) return co.type === "owner" && co.ownerVisible === true && co.status !== "draft";
  return true;
}

function present(co, c) {
  const { tenantRole: _t, searchText: _s, internalNote, ...out } = co;
  return {
    ...out,
    revision: Number(co.revision ?? 0),
    version: Number(co.version ?? 0),
    lines: (co.lines ?? []).map((l) => ({ costCodeId: l.costCodeId ?? "", costCode: l.costCode ?? "", description: l.description ?? "", amount: Number(l.amount ?? 0) })),
    total: Number(co.total ?? 0),
    scheduleImpactDays: Number(co.scheduleImpactDays ?? 0),
    attachments: Array.isArray(co.attachments) ? co.attachments : [],
    ownerVisible: co.ownerVisible === true,
    budgetState: co.budgetState || "not_applied",
    internalNote: c.staff ? internalNote ?? "" : undefined,
    can: {
      edit: c.creator && co.status === "draft",
      submit: c.creator && co.status === "draft" && (co.lines ?? []).length > 0,
      withdraw: c.creator && co.status === "pending",
      decide: mayDecide(co, c),
      revise: c.creator && co.status === "rejected",
      void: c.creator && ["draft", "pending", "rejected", "approved"].includes(co.status),
      retryApply: c.creator && co.status === "approved" && co.budgetState === "failed"
    }
  };
}

const history = (db, c, co, action, summary, extra = {}) =>
  db.audit(c.me, { projectId: c.projectId, recordType: "changeOrder", recordId: co.ItemId, recordNumber: co.number || undefined, action, actorName: actor(c), summary, reason: extra.reason, fromStatus: extra.fromStatus, toStatus: extra.toStatus });

// ---------- reading ----------
async function loadAll(db, c) {
  return db.list("ChangeOrder", CO_FIELDS, c.me.tenantRole, { projectId: c.projectId });
}
async function loadOne(db, c, changeOrderId) {
  const [co] = await db.list("ChangeOrder", CO_FIELDS, c.me.tenantRole, { projectId: c.projectId, ItemId: String(changeOrderId ?? "") });
  if (!co || !visible(co, c)) throw new Refused("NOT_FOUND", "This change order doesn't exist, or you can't open it.");
  return co;
}

// What the revised budget is for each cost code of the order, before and after it.
function impactOf(co, lines) {
  const byCode = new Map();
  for (const l of co.lines ?? []) byCode.set(l.costCodeId, { costCodeId: l.costCodeId, costCode: l.costCode, amount: (byCode.get(l.costCodeId)?.amount ?? 0) + cents(l.amount) });
  return [...byCode.values()].map((x) => {
    const bl = lines.find((l) => l.costCodeId === x.costCodeId);
    const revisedNow = bl ? cents(bl.originalAmount) + cents(bl.approvedChanges) : 0;
    const applied = co.status === "approved" && co.budgetState === "applied";
    const before = applied ? revisedNow - x.amount : revisedNow;
    const after = co.status === "rejected" || co.status === "void" ? before : before + x.amount;
    return { costCodeId: x.costCodeId, costCode: x.costCode, costCodeName: bl?.costCodeName ?? "", amount: units(x.amount), before: units(before), after: units(after), pending: bl ? Number(bl.pendingChanges ?? 0) : 0, onBudget: Boolean(bl) };
  });
}

async function detail(db, c, coOrId) {
  const co = typeof coOrId === "string" ? await loadOne(db, c, coOrId) : coOrId;
  const [events, { budget, lines }, files] = await Promise.all([
    db.list("ActivityEvent", EVENT_FIELDS, c.me.tenantRole, { projectId: c.projectId, recordId: co.ItemId }),
    loadBudget(db, c.me.tenantRole, c.projectId),
    db.downloadUrls((co.attachments ?? []).flatMap((a) => [a.fileId, a.thumbnailFileId]).filter(Boolean)).catch(() => ({}))
  ]);
  return {
    ok: true,
    changeOrder: present(co, c),
    history: events.map(({ ItemId, action, actorUserId, actorName, at, summary, reason, fromStatus, toStatus }) => ({ ItemId, action, actorUserId, actorName, at, summary, reason, fromStatus, toStatus })).sort((a, b) => String(a.at).localeCompare(String(b.at))),
    impact: impactOf(co, lines),
    budget: budget ? { status: budget.status || "draft", currency: budget.currency || DEFAULT_CURRENCY } : undefined,
    files
  };
}

async function list(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const [all, costCodes, { budget }] = await Promise.all([loadAll(db, c), loadCostCodes(db, me.tenantRole, c.projectId), loadBudget(db, me.tenantRole, c.projectId)]);
  const rows = all.filter((co) => visible(co, c)).sort((a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0));
  const person = (m) => ({ userId: m.userId, displayName: m.displayName ?? "", role: m.role, companyName: m.companyName ?? "" });
  return {
    ok: true,
    role: c.role,
    archived: c.archived,
    today: c.today,
    myUserId: me.userId,
    ownerOnly: c.ownerOnly,
    approverSetting: c.approverSetting,
    can: { create: c.creator },
    approvers: { owner: candidatesFor(c, "owner").map(person), internal: candidatesFor(c, "internal").map(person) },
    costCodes: c.ownerOnly ? [] : costCodes.filter((x) => x.isActive !== false).map(({ ItemId, code, name, division }) => ({ ItemId, code, name, division: division ?? "" })),
    budget: budget ? { status: budget.status || "draft", currency: budget.currency || DEFAULT_CURRENCY, lineCount: Number(budget.lineCount ?? 0) } : undefined,
    changeOrders: rows.map((co) => present(co, c))
  };
}

async function get(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  return detail(db, c, String(args.changeOrderId ?? ""));
}

async function uploadLinks(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.creator) throw new Refused("NOT_ALLOWED", "Only the project manager attaches files to change orders.");
  return { ok: true, uploads: await issueUploads(db, me, c.projectId, args.files, "changeOrder") };
}

// ---------- writing ----------
// The order's own fields from the request, checked. `existing` for an edit.
async function coInput(db, c, args, existing) {
  const title = text(args.title ?? existing?.title, 200);
  if (!title) throw new Refused("TITLE_REQUIRED", "Give the change order a title.");
  const type = String(args.type ?? existing?.type ?? "owner");
  if (!TYPES.includes(type)) throw new Refused("BAD_TYPE", "A change order is an owner change or an internal change.");
  const origin = String(args.origin ?? existing?.origin ?? "other");
  if (!ORIGINS.includes(origin)) throw new Refused("BAD_ORIGIN", "Unknown origin.");
  const scheduleImpactDays = args.scheduleImpactDays === undefined ? Number(existing?.scheduleImpactDays ?? 0) : Number(args.scheduleImpactDays);
  if (!Number.isInteger(scheduleImpactDays) || scheduleImpactDays < 0 || scheduleImpactDays > 3650) throw new Refused("BAD_DAYS", "Schedule impact is a whole number of days (0 or more).");

  let rfiId = args.rfiId === undefined ? existing?.rfiId ?? "" : String(args.rfiId ?? "");
  let rfiNumber = existing?.rfiNumber ?? "";
  if (rfiId && rfiId !== existing?.rfiId) {
    const [rfi] = await db.list("Rfi", "ItemId number subject", c.me.tenantRole, { projectId: c.projectId, ItemId: rfiId });
    if (!rfi) throw new Refused("BAD_RFI", "That RFI is not on this project.");
    rfiNumber = rfi.number ?? "";
  }
  if (!rfiId) rfiNumber = "";

  const rawLines = args.lines === undefined ? existing?.lines ?? [] : args.lines;
  if (!Array.isArray(rawLines)) throw new Refused("BAD_LINES", "The lines could not be read.");
  if (rawLines.length > MAX_LINES) throw new Refused("TOO_MANY_LINES", `A change order has at most ${MAX_LINES} lines.`);
  const codes = await loadCostCodes(db, c.me.tenantRole, c.projectId);
  const lines = [];
  let total = 0;
  for (const [i, l] of rawLines.entries()) {
    const code = codes.find((x) => x.ItemId === String(l?.costCodeId ?? ""));
    if (!code) throw new Refused("BAD_LINE", `Line ${i + 1}: choose a cost code that is on this project.`);
    const amount = toCents(l?.amount, { allowZero: false, allowNegative: true, what: `Line ${i + 1} (${code.code}): the amount` });
    total += amount;
    lines.push({ costCodeId: code.ItemId, costCode: code.code, description: text(l?.description, 200) || code.name, amount: units(amount) });
  }

  let approverUserId = args.approverUserId === undefined ? existing?.approverUserId ?? "" : String(args.approverUserId ?? "");
  let approverName = "";
  if (approverUserId) {
    const m = candidatesFor(c, type).find((x) => x.userId === approverUserId);
    if (!m) throw new Refused("BAD_APPROVER", type === "owner" && c.approverSetting === "owner-viewer" ? "An owner change order is approved by the owner's representative." : "Choose a project manager as the approver.");
    approverName = m.displayName ?? "";
  }

  const attachments = await acceptAttachments(db, c.me, c.projectId, args.attachments, existing?.attachments ?? []);
  if (attachments && attachments.length > MAX_ATTACHMENTS) throw new Refused("TOO_MANY_FILES", `Attach at most ${MAX_ATTACHMENTS} files.`);

  const reason = text(args.reason ?? existing?.reason, 1000);
  const description = longText(args.description ?? existing?.description, 4000);
  const internalNote = args.internalNote === undefined ? existing?.internalNote ?? "" : longText(args.internalNote, 2000);
  return {
    title, type, origin, rfiId, rfiNumber, lines, total: units(total), scheduleImpactDays, approverUserId, approverName, reason, description, internalNote,
    attachments: attachments ?? existing?.attachments ?? [],
    searchText: `${existing?.number ?? ""} ${title} ${reason} ${description}`.toLowerCase().slice(0, 2000)
  };
}

// Writes the fields, +1 on version, with the compare-and-set on the version the caller read.
async function write(db, c, co, patch, extra = {}) {
  const version = Number(co.version ?? 0);
  const next = { ...patch, version: version + 1, lastChange: { kind: extra.kind ?? "edited", nonce: crypto.randomUUID(), actorUserId: c.me.userId, fromStatus: extra.fromStatus ?? "", toStatus: extra.toStatus ?? "" } };
  const where = { ItemId: { eq: co.ItemId }, version: { eq: version } };
  if (extra.fromStatus) where.status = { eq: extra.fromStatus };
  const won = await db.updateWhere("ChangeOrder", where, c.me.tenantRole, next);
  if (won !== 1) throw new Refused("CHANGED", `${label(co)} changed while you were looking at it. Reload and try again.`);
  return { ...co, ...next };
}

async function save(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.creator) throw new Refused("NOT_ALLOWED", "Only the project manager writes change orders.");
  const id = String(args.changeOrderId ?? "");
  let co;
  if (id) {
    const existing = await loadOne(db, c, id);
    if (existing.status !== "draft") throw new Refused("NOT_DRAFT", `${label(existing)} is ${existing.status}. Only drafts are edited; a rejected order is revised first.`);
    const v = await coInput(db, c, args, existing);
    const changed = Object.keys(v).filter((k) => k !== "searchText" && JSON.stringify(v[k] ?? "") !== JSON.stringify(existing[k] ?? ""));
    co = changed.length ? await write(db, c, existing, v) : existing;
    if (changed.length) await history(db, c, co, "edited", `${actor(c)} edited ${label(co)} (${changed.filter((k) => !["approverName", "rfiNumber"].includes(k)).join(", ")})`);
  } else {
    const clientRequestId = text(args.clientRequestId, 64) || crypto.randomUUID();
    const earlier = await db.list("ChangeOrder", "ItemId", me.tenantRole, { projectId: c.projectId, clientRequestId });
    if (earlier[0]) return { ...(await detail(db, c, earlier[0].ItemId)), created: false };
    const v = await coInput(db, c, args);
    const n = await allocateNumber(db, me, c.projectId, "changeOrder", clientRequestId);
    const now = new Date().toISOString();
    const row = {
      tenantRole: me.tenantRole,
      projectId: c.projectId,
      number: n.number,
      seq: n.seq,
      version: 0,
      revision: 0,
      clientRequestId,
      ...v,
      searchText: `${n.number} ${v.searchText}`.toLowerCase().slice(0, 2000),
      status: "draft",
      dueDate: "",
      createdByUserId: me.userId,
      createdByName: actor(c),
      createdAt: now,
      submittedByUserId: "",
      decidedByUserId: "",
      decidedByName: "",
      decisionComment: "",
      ownerVisible: false,
      budgetState: "not_applied",
      budgetError: "",
      voidReason: "",
      lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: me.userId }
    };
    let itemId;
    try {
      itemId = await db.insert("ChangeOrder", row);
    } catch (error) {
      await giveBackNumber(db, me, c.projectId, "changeOrder", n, error);
    }
    co = { ...row, ItemId: itemId };
    await history(db, c, co, "created", `${actor(c)} created ${co.number} · ${co.title} (${signed(co.total, c.project.currency)})${co.rfiNumber ? ` from ${co.rfiNumber}` : ""}`, { toStatus: "draft" });
  }
  if (args.submit === true) return { ...(await submitOrder(db, c, co)), created: !id };
  return { ...(await detail(db, c, co)), created: !id };
}

// Draft → pending: the approver is told and the lines count as pending changes on the budget.
async function submitOrder(db, c, co) {
  if (co.status !== "draft") throw new Refused("NOT_DRAFT", `${label(co)} is already ${co.status}.`);
  if (!(co.lines ?? []).length) throw new Refused("NO_LINES", "Add at least one priced line before submitting.");
  if (!co.approverUserId) throw new Refused("APPROVER_REQUIRED", "Choose who approves this change order.");
  const approver = memberOf(c, co.approverUserId);
  if (!approver || !candidatesFor(c, co.type).some((m) => m.userId === co.approverUserId)) throw new Refused("BAD_APPROVER", "The approver is no longer on the team with that role. Choose another one.");
  const others = candidatesFor(c, co.type).filter((m) => m.userId !== c.me.userId);
  if (co.approverUserId === c.me.userId && others.length) throw new Refused("SELF_APPROVAL", "You can't approve a change order you submit while someone else on the team can. Choose another approver.");
  const now = new Date().toISOString();
  const saved = await write(db, c, co, {
    status: "pending",
    submittedAt: now,
    submittedByUserId: c.me.userId,
    dueDate: addWorkingDays(c.today, DUE_WORKING_DAYS),
    ownerVisible: co.type === "owner",
    decidedAt: undefined,
    decidedByUserId: "",
    decidedByName: "",
    decisionComment: ""
  }, { kind: "submitted", fromStatus: "draft", toStatus: "pending" });
  // The budget shows the pending money per cost code from now on.
  const budget = await ensureBudget(db, c.me, c.projectId);
  const codes = await loadCostCodes(db, c.me.tenantRole, c.projectId);
  for (const costCodeId of new Set((saved.lines ?? []).map((l) => l.costCodeId))) {
    const code = codes.find((x) => x.ItemId === costCodeId);
    if (code) await ensureLine(db, c.me, budget, code, { byChangeOrder: true });
  }
  await recomputeBudget(db, c.me, c.projectId);
  const result = { bell: 0, email: 0, failed: [] };
  await Promise.all([
    history(db, c, saved, "submitted", `${actor(c)} submitted ${saved.number} (${signed(saved.total, c.project.currency)}) to ${approver.displayName || "the approver"}, due ${saved.dueDate}`, { fromStatus: "draft", toStatus: "pending" }),
    deliver(db, c, [{ m: approver, kind: "submitted", title: `${saved.number} awaits your approval`, body: `${saved.title} · ${signed(saved.total, c.project.currency)}${saved.scheduleImpactDays ? ` · +${saved.scheduleImpactDays} days` : ""} · please decide by ${saved.dueDate}`, link: linkTo(c, saved), email: true }], result)
  ]);
  return { ...(await detail(db, c, saved)), notified: result };
}

async function submit(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.creator) throw new Refused("NOT_ALLOWED", "Only the project manager submits change orders.");
  return submitOrder(db, c, await loadOne(db, c, args.changeOrderId));
}

// Pending → draft again, by the PM; the approver's bell is cleared with a note.
async function withdraw(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.creator) throw new Refused("NOT_ALLOWED", "Only the project manager withdraws change orders.");
  const co = await loadOne(db, c, args.changeOrderId);
  if (co.status !== "pending") throw new Refused("NOT_PENDING", `${label(co)} is ${co.status}, not waiting for a decision.`);
  const saved = await write(db, c, co, { status: "draft", ownerVisible: false, dueDate: "" }, { kind: "withdrawn", fromStatus: "pending", toStatus: "draft" });
  await recomputeBudget(db, c.me, c.projectId);
  const approver = memberOf(c, co.approverUserId);
  const result = { bell: 0, email: 0, failed: [] };
  await Promise.all([
    history(db, c, saved, "withdrawn", `${actor(c)} withdrew ${saved.number} to edit it`, { fromStatus: "pending", toStatus: "draft" }),
    approver ? deliver(db, c, [{ m: approver, kind: "withdrawn", title: `${saved.number} was withdrawn`, body: `${actor(c)} took ${saved.title} back to edit it. Nothing to decide for now.`, link: linkTo(c, saved), email: false }], result) : Promise.resolve()
  ]);
  return { ...(await detail(db, c, saved)), notified: result };
}

// The approver's decision. Approving moves the budget in the same step (the ledger); if that
// write fails the order stays approved with budgetState "failed" and the PM retries it.
async function decide(db, me, args, approved) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const co = await loadOne(db, c, args.changeOrderId);
  if (co.status !== "pending") throw new Refused("NOT_PENDING", `${label(co)} is ${co.status}, not waiting for a decision.`);
  if (!mayDecide(co, c)) throw new Refused("NOT_APPROVER", `${label(co)} is addressed to ${co.approverName || "someone else"}. Only they can decide it.`);
  const comment = longText(args.comment, 2000);
  if (!approved && !comment) throw new Refused("COMMENT_REQUIRED", "Say why the change order is rejected, so the project manager can act on it.");
  const now = new Date().toISOString();
  const toStatus = approved ? "approved" : "rejected";
  let saved = await write(db, c, co, { status: toStatus, decidedAt: now, decidedByUserId: me.userId, decidedByName: actor(c), decisionComment: comment }, { kind: toStatus, fromStatus: "pending", toStatus });
  let applied = "";
  if (approved) saved = await applyToBudget(db, c, saved);
  else await recomputeBudget(db, c.me, c.projectId);
  if (approved) applied = saved.budgetState === "applied" ? ` · ${signed(saved.total, c.project.currency)} added to the revised budget` : " · the budget could not be updated yet";
  const tell = [...new Set([co.createdByUserId, co.submittedByUserId].filter((u) => u && u !== me.userId))].map((u) => memberOf(c, u)).filter(Boolean);
  const result = { bell: 0, email: 0, failed: [] };
  await Promise.all([
    history(db, c, saved, toStatus, `${actor(c)} ${toStatus} ${saved.number}${comment ? ` · “${comment.length > 200 ? `${comment.slice(0, 200)}…` : comment}”` : ""}${applied}`, { fromStatus: "pending", toStatus, reason: comment || undefined }),
    deliver(db, c, tell.map((m) => ({ m, kind: toStatus, title: `${saved.number} ${toStatus} by ${actor(c)}`, body: `${saved.title} · ${signed(saved.total, c.project.currency)}${comment ? ` · “${comment.length > 200 ? `${comment.slice(0, 200)}…` : comment}”` : ""}${applied}`, link: linkTo(c, saved), email: true })), result)
  ]);
  return { ...(await detail(db, c, saved)), notified: result };
}

// Writes the ledger for an approved order and recomputes the budget; records the outcome on the order.
async function applyToBudget(db, c, co, kind = "apply") {
  try {
    await applyChangeOrder(db, c.me, co, kind);
    await recomputeBudget(db, c.me, c.projectId);
    const patch = { budgetState: kind === "apply" ? "applied" : "reversed", budgetError: "", budgetAppliedAt: new Date().toISOString() };
    await db.update("ChangeOrder", co.ItemId, c.me.tenantRole, patch);
    return { ...co, ...patch };
  } catch (error) {
    const patch = { budgetState: "failed", budgetError: String(error?.message ?? error).slice(0, 300) };
    await db.update("ChangeOrder", co.ItemId, c.me.tenantRole, patch).catch(() => {});
    return { ...co, ...patch };
  }
}

async function retryApply(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.creator) throw new Refused("NOT_ALLOWED", "Only the project manager retries the budget update.");
  const co = await loadOne(db, c, args.changeOrderId);
  if (!((co.status === "approved" || co.status === "void") && co.budgetState === "failed")) throw new Refused("NOTHING_TO_RETRY", `${label(co)} has nothing to retry.`);
  const saved = await applyToBudget(db, c, co, co.status === "void" ? "reversal" : "apply");
  await history(db, c, saved, "budgetRetried", `${actor(c)} retried the budget update of ${saved.number}: ${saved.budgetState}`);
  return detail(db, c, saved);
}

// Rejected → draft, one revision up, keeping the number; the PM edits and submits again.
async function revise(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.creator) throw new Refused("NOT_ALLOWED", "Only the project manager revises change orders.");
  const co = await loadOne(db, c, args.changeOrderId);
  if (co.status !== "rejected") throw new Refused("NOT_REJECTED", `${label(co)} is ${co.status}; only a rejected order is revised.`);
  const saved = await write(db, c, co, { status: "draft", revision: Number(co.revision ?? 0) + 1, ownerVisible: false, dueDate: "", decidedAt: undefined, decidedByUserId: "", decidedByName: "" }, { kind: "revised", fromStatus: "rejected", toStatus: "draft" });
  await history(db, c, saved, "revised", `${actor(c)} opened revision ${saved.revision} of ${saved.number} after the rejection`, { fromStatus: "rejected", toStatus: "draft" });
  return detail(db, c, saved);
}

// Void, never delete. An approved order's money is taken back through the ledger (a reversal row
// per cost code), with a reason.
async function voidOrder(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.creator) throw new Refused("NOT_ALLOWED", "Only the project manager voids change orders.");
  const co = await loadOne(db, c, args.changeOrderId);
  if (co.status === "void") throw new Refused("ALREADY_VOID", `${label(co)} is already void.`);
  const reason = text(args.reason, 500);
  if (co.status === "approved" && !reason) throw new Refused("REASON_REQUIRED", "Say why an approved change order is voided: its money is taken back out of the budget.");
  const from = co.status;
  let saved = await write(db, c, co, { status: "void", voidReason: reason, ownerVisible: co.ownerVisible === true && from !== "draft" }, { kind: "voided", fromStatus: from, toStatus: "void" });
  if (from === "approved" && co.budgetState === "applied") saved = await applyToBudget(db, c, saved, "reversal");
  else await recomputeBudget(db, c.me, c.projectId);
  const approver = from === "pending" ? memberOf(c, co.approverUserId) : undefined;
  const result = { bell: 0, email: 0, failed: [] };
  await Promise.all([
    history(db, c, saved, "voided", `${actor(c)} voided ${saved.number}${reason ? ` · ${reason}` : ""}${from === "approved" ? ` · ${signed(-saved.total, c.project.currency)} taken back out of the revised budget` : ""}`, { fromStatus: from, toStatus: "void", reason: reason || undefined }),
    approver ? deliver(db, c, [{ m: approver, kind: "voided", title: `${saved.number} was voided`, body: `${actor(c)} voided ${saved.title}. Nothing to decide.`, link: linkTo(c, saved), email: false }], result) : Promise.resolve()
  ]);
  return { ...(await detail(db, c, saved)), notified: result };
}

// ---------- telling people ----------
const linkTo = (c, co) => `/change-orders/${encodeURIComponent(co.ItemId)}?project=${encodeURIComponent(c.projectId)}`;

// Sends prepared messages ({ m: team member, kind, title, body, link, email }): one bell call per
// identical message, one email per person who has emails on (never a shared "to" list). Mail
// escapes every placeholder itself, so the values go in plain.
async function deliver(db, c, messages, result) {
  if (!messages.length) return;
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
    tasks.push(db.notify(users, { title: x.title, body: x.body, link: x.link, projectId: c.projectId, kind: `changeOrder.${x.kind}` }).then(() => { result.bell += users.length; }));
  }
  for (const x of messages) {
    if (!x.email || !x.m.email || !emailsOn(x.m.userId)) continue;
    const subject = `${c.project.number ? `[${c.project.number}] ` : ""}${x.title}`;
    tasks.push(db.mail(x.m.email, subject, {
      DisplayName: x.m.displayName || "",
      Heading: x.title,
      Text: x.body,
      ProjectName: c.project.name || "",
      ButtonLabel: "Open the change order",
      ButtonUrl: `${db.appUrl}${x.link}`,
      SettingsUrl: `${db.appUrl}/inbox?tab=settings`
    }).then(() => { result.email += 1; }));
  }
  for (const r of await Promise.allSettled(tasks)) if (r.status === "rejected") result.failed.push(String(r.reason?.message ?? r.reason).slice(0, 200));
}

export default async function handler(input, ctx) {
  return handle(input, ctx, "change-orders", {
    list: (args, { db, me }) => list(db, me, args),
    get: (args, { db, me }) => get(db, me, args),
    uploadLinks: (args, { db, me }) => uploadLinks(db, me, args),
    save: (args, { db, me }) => save(db, me, args),
    submit: (args, { db, me }) => submit(db, me, args),
    withdraw: (args, { db, me }) => withdraw(db, me, args),
    approve: (args, { db, me }) => decide(db, me, args, true),
    reject: (args, { db, me }) => decide(db, me, args, false),
    revise: (args, { db, me }) => revise(db, me, args),
    void: (args, { db, me }) => voidOrder(db, me, args),
    retryApply: (args, { db, me }) => retryApply(db, me, args)
  });
}
