// Budget (Block D, basic version; docs/architecture/07-budget.md): the project's cost codes, one
// budget with an original amount per cost code, and the lock after which only approved change
// orders move it. Approved and pending changes come from the change-orders Function through the
// shared budget maths (BudgetLineChange ledger, pending orders), never from a screen.
// Called from the app with the signed-in user's token (blocksClient.logic.functions.call).
//
//   { action: "get", projectId }                                              -> { budget, lines, costCodes, changes, can, … } (owner: divisions only)
//   { action: "saveCostCode", projectId, costCodeId?, code, name, division?, isActive? } -> { costCode, costCodes }
//   { action: "seedCostCodes", projectId }                                    -> { added, costCodes }
//   { action: "saveLine", projectId, costCodeId, originalAmount, description? } -> { line, budget, lines }
//   { action: "removeLine", projectId, lineId }                               -> { budget, lines }
//   { action: "importLines", projectId, rows: [{ code, name?, division?, amount }], mode? } -> { added, updated, unchanged, budget, lines, costCodes }
//   { action: "lock", projectId }                                             -> { budget }
//   { action: "unlock", projectId, reason }                                   -> { budget }
//
// Who sees what (functions/_shared/permissions.js):
// - budget.view / budget.manage: the project manager reads every line and edits the draft budget.
// - budget.view_summary: the owner's representative sees totals by division (original, approved
//   changes, revised) and the pending owner change orders, never a line, a code or a note.
// - Everyone else (superintendent, document controller, partners) is refused: the budget is the
//   contractor's own figures (spec §6).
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
const MAX_IMPORT_ROWS = 500;
const CODE_RE = /^[0-9A-Za-z][0-9A-Za-z .\-/]{0,19}$/;

const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const actor = (c) => c.mine.displayName || "Someone";
const normCode = (v) => text(v, 20).toUpperCase();

function todayIn(timeZone) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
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
  if (!mine) throw new Refused("NOT_ON_PROJECT", "You're not on this project's team. The budget is open to the project team only.");
  const archived = project.status === "archived";
  if (write && archived) throw new Refused("ARCHIVED", "This project is archived and read-only.");
  const role = mine.role;
  const full = projectCan(role, "budget.view");
  const summary = projectCan(role, "budget.view_summary");
  if (!full && !summary) throw new Refused("NOT_ALLOWED", "Your project role doesn't include the budget.");
  const manager = projectCan(role, "budget.manage");
  if (write && !manager) throw new Refused("NOT_ALLOWED", "Only the project manager edits the budget.");
  return { me, project, projectId: id, active, mine, role, archived, today: todayIn(project.timezone), full, summary: !full && summary, manager: manager && !archived };
}

const history = (db, c, action, summary, extra = {}) =>
  db.audit(c.me, { projectId: c.projectId, recordType: "budget", recordId: extra.recordId ?? c.projectId, recordNumber: extra.recordNumber, action, actorName: actor(c), summary, reason: extra.reason, fromStatus: extra.fromStatus, toStatus: extra.toStatus });

const presentBudget = (b) => {
  if (!b) return undefined;
  const { tenantRole: _t, ...out } = b;
  return { ...out, status: b.status || "draft", currency: b.currency || DEFAULT_CURRENCY, originalAmount: Number(b.originalAmount ?? 0), approvedChanges: Number(b.approvedChanges ?? 0), pendingChanges: Number(b.pendingChanges ?? 0), revisedAmount: units(cents(b.originalAmount) + cents(b.approvedChanges)), lineCount: Number(b.lineCount ?? 0), rev: Number(b.rev ?? 0) };
};
const presentLine = (l) => {
  const { tenantRole: _t, ...out } = l;
  return { ...out, originalAmount: Number(l.originalAmount ?? 0), approvedChanges: Number(l.approvedChanges ?? 0), pendingChanges: Number(l.pendingChanges ?? 0), revisedAmount: units(cents(l.originalAmount) + cents(l.approvedChanges)), projectedAmount: units(cents(l.originalAmount) + cents(l.approvedChanges) + cents(l.pendingChanges)), createdByChangeOrder: l.createdByChangeOrder === true };
};
const presentCode = (x) => {
  const { tenantRole: _t, ...out } = x;
  return { ...out, division: x.division ?? "", isActive: x.isActive !== false, sortOrder: Number(x.sortOrder ?? 0) };
};

// ---------- reading ----------
async function get(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const { budget, lines } = await loadBudget(db, me.tenantRole, c.projectId);
  const b = presentBudget(budget);
  if (c.summary) {
    // The owner: totals by division and what waits for their decision; no line, code or note.
    const orders = await db.list("ChangeOrder", "ItemId number title type status total ownerVisible submittedAt", me.tenantRole, { projectId: c.projectId, type: "owner" });
    const shared = orders.filter((o) => o.ownerVisible && o.status !== "draft");
    return {
      ok: true,
      role: c.role,
      archived: c.archived,
      today: c.today,
      summaryOnly: true,
      can: { manage: false, lock: false, unlock: false },
      budget: b ? { status: b.status, currency: b.currency, originalAmount: b.originalAmount, approvedChanges: b.approvedChanges, revisedAmount: b.revisedAmount, lineCount: b.lineCount, lockedAt: b.lockedAt ?? "" } : undefined,
      divisions: divisionSummary(lines).map(({ pendingChanges: _p, ...d }) => d),
      ownerOrders: shared.map((o) => ({ ItemId: o.ItemId, number: o.number, title: o.title, status: o.status, total: Number(o.total ?? 0), submittedAt: o.submittedAt ?? "" })).sort((x, y) => String(y.submittedAt).localeCompare(String(x.submittedAt)))
    };
  }
  const [costCodes, orders] = await Promise.all([
    loadCostCodes(db, me.tenantRole, c.projectId),
    db.list("ChangeOrder", "ItemId number title type status lines { costCodeId costCode description amount } total decidedAt submittedAt", me.tenantRole, { projectId: c.projectId })
  ]);
  // Every change order line that is in a figure on the page: pending and approved ones.
  const changes = [];
  for (const o of orders) {
    if (o.status !== "pending" && o.status !== "approved") continue;
    for (const l of o.lines ?? []) changes.push({ changeOrderId: o.ItemId, number: o.number, title: o.title, type: o.type, status: o.status, costCodeId: l.costCodeId, costCode: l.costCode, amount: Number(l.amount ?? 0), decidedAt: o.decidedAt ?? "", submittedAt: o.submittedAt ?? "" });
  }
  const approvedCount = orders.filter((o) => o.status === "approved").length;
  const pendingCount = orders.filter((o) => o.status === "pending").length;
  const locked = b?.status === "locked";
  return {
    ok: true,
    role: c.role,
    archived: c.archived,
    today: c.today,
    summaryOnly: false,
    can: { manage: c.manager && !locked, lock: c.manager && !locked && lines.length > 0, unlock: c.manager && locked, codes: c.manager },
    budget: b,
    lines: lines.map(presentLine),
    costCodes: costCodes.map(presentCode),
    divisions: divisionSummary(lines),
    changes,
    counts: { approved: approvedCount, pending: pendingCount }
  };
}

// ---------- cost codes ----------
async function saveCostCode(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const codes = await loadCostCodes(db, me.tenantRole, c.projectId);
  const code = normCode(args.code);
  const name = text(args.name, 120);
  if (!code || !CODE_RE.test(code)) throw new Refused("BAD_CODE", "A cost code is up to 20 letters, digits, spaces, dots or dashes (for example 03 30 00).");
  if (!name) throw new Refused("BAD_NAME", "Give the cost code a name.");
  const division = text(args.division, 80) || guessDivision(code, codes);
  const id = String(args.costCodeId ?? "");
  const existing = id ? codes.find((x) => x.ItemId === id) : undefined;
  if (id && !existing) throw new Refused("NOT_FOUND", "This cost code is not on the project.");
  if (codes.some((x) => x.ItemId !== id && normCode(x.code) === code)) throw new Refused("DUPLICATE_CODE", `Cost code ${code} is already on this project.`);
  const isActive = args.isActive === undefined ? (existing ? existing.isActive !== false : true) : args.isActive !== false;
  let saved;
  if (existing) {
    const patch = { code, name, division, isActive };
    await db.update("CostCode", id, me.tenantRole, patch);
    saved = { ...existing, ...patch };
    // Lines carry the code's text for the table and the owner's division totals.
    const { lines } = await loadBudget(db, me.tenantRole, c.projectId);
    for (const l of lines.filter((x) => x.costCodeId === id && (x.costCode !== code || x.costCodeName !== name || (x.division ?? "") !== division))) {
      await db.update("BudgetLine", l.ItemId, me.tenantRole, { costCode: code, costCodeName: name, division });
    }
    await history(db, c, "costCodeEdited", `${actor(c)} edited cost code ${code} · ${name}${isActive ? "" : " (inactive)"}`, { recordNumber: code });
  } else {
    const row = { tenantRole: me.tenantRole, projectId: c.projectId, code, name, division, isActive, sortOrder: (Math.max(0, ...codes.map((x) => Number(x.sortOrder ?? 0))) || 0) + 10 };
    const ItemId = await db.insert("CostCode", row);
    saved = { ...row, ItemId };
    await history(db, c, "costCodeAdded", `${actor(c)} added cost code ${code} · ${name}`, { recordNumber: code });
  }
  const all = await loadCostCodes(db, me.tenantRole, c.projectId);
  return { ok: true, costCode: presentCode(saved), costCodes: all.map(presentCode) };
}

// The standard list for a project that has no cost codes yet (codes already there are kept).
async function seedCostCodes(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const codes = await loadCostCodes(db, me.tenantRole, c.projectId);
  const have = new Set(codes.map((x) => normCode(x.code)));
  let added = 0;
  for (const d of DEFAULT_COST_CODES) {
    if (have.has(normCode(d.code))) continue;
    await db.insert("CostCode", { tenantRole: me.tenantRole, projectId: c.projectId, code: d.code, name: d.name, division: d.division, isActive: true, sortOrder: d.sortOrder });
    added += 1;
  }
  if (added) await history(db, c, "costCodesSeeded", `${actor(c)} added the standard list of ${added} cost codes`);
  const all = await loadCostCodes(db, me.tenantRole, c.projectId);
  return { ok: true, added, costCodes: all.map(presentCode) };
}

// ---------- lines ----------
async function draftBudget(db, c) {
  const budget = await ensureBudget(db, c.me, c.projectId);
  if (budget.status === "locked") throw new Refused("LOCKED", "The budget is locked. Changes go through change orders; unlock it to edit the original amounts.");
  return budget;
}

async function saveLine(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const codes = await loadCostCodes(db, me.tenantRole, c.projectId);
  const code = codes.find((x) => x.ItemId === String(args.costCodeId ?? ""));
  if (!code) throw new Refused("NOT_FOUND", "Choose a cost code that is on this project.");
  const amount = toCents(args.originalAmount, { what: "The original amount" });
  const budget = await draftBudget(db, c);
  const line = await ensureLine(db, me, budget, code);
  const description = args.description === undefined ? line.description || code.name : text(args.description, 200) || code.name;
  const before = cents(line.originalAmount);
  await db.update("BudgetLine", line.ItemId, me.tenantRole, { originalAmount: units(amount), description, createdByChangeOrder: false });
  const fresh = await recomputeBudget(db, me, c.projectId);
  if (before !== amount) await history(db, c, "lineSaved", `${actor(c)} set ${code.code} ${code.name} original to ${units(amount)} ${budget.currency || DEFAULT_CURRENCY}${before ? ` (was ${units(before)})` : ""}`, { recordId: line.ItemId, recordNumber: code.code });
  const saved = fresh.lines.find((l) => l.ItemId === line.ItemId) ?? { ...line, originalAmount: units(amount), description };
  return { ok: true, line: presentLine(saved), budget: presentBudget(fresh.budget), lines: fresh.lines.map(presentLine) };
}

// Takes a line off the draft budget. A line a change order has moved money on stays: voiding it
// would hide an approved or pending change.
async function removeLine(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const budget = await draftBudget(db, c);
  const { lines } = await loadBudget(db, me.tenantRole, c.projectId);
  const line = lines.find((l) => l.ItemId === String(args.lineId ?? "") && l.budgetId === budget.ItemId);
  if (!line) throw new Refused("NOT_FOUND", "This line is not on the budget.");
  if (cents(line.approvedChanges) !== 0 || cents(line.pendingChanges) !== 0) throw new Refused("LINE_IN_USE", `${line.costCode} has change orders on it. Set its original to 0 instead.`);
  await db.update("BudgetLine", line.ItemId, me.tenantRole, { isVoided: true });
  const fresh = await recomputeBudget(db, me, c.projectId);
  await history(db, c, "lineRemoved", `${actor(c)} removed ${line.costCode} ${line.costCodeName || ""} (original ${Number(line.originalAmount ?? 0)})`, { recordId: line.ItemId, recordNumber: line.costCode });
  return { ok: true, budget: presentBudget(fresh.budget), lines: fresh.lines.map(presentLine) };
}

// A CSV the page already parsed: [{ code, name?, division?, amount }]. Codes the project lacks are
// made on the way when the row names them. mode "merge" (default) touches only the codes in the
// file; "replace" also takes off the lines the file leaves out (those with changes stay).
async function importLines(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const rows = Array.isArray(args.rows) ? args.rows : [];
  if (!rows.length) throw new Refused("NO_ROWS", "The file has no rows to import.");
  if (rows.length > MAX_IMPORT_ROWS) throw new Refused("TOO_MANY_ROWS", `Import at most ${MAX_IMPORT_ROWS} rows at a time.`);
  const mode = args.mode === "replace" ? "replace" : "merge";
  const budget = await draftBudget(db, c);
  const codes = await loadCostCodes(db, me.tenantRole, c.projectId);
  const seen = new Set();
  const parsed = rows.map((r, i) => {
    const code = normCode(r?.code);
    const where = `Row ${i + 1}`;
    if (!code || !CODE_RE.test(code)) throw new Refused("BAD_ROW", `${where}: "${text(r?.code, 30)}" is not a cost code.`);
    if (seen.has(code)) throw new Refused("BAD_ROW", `${where}: cost code ${code} is in the file twice.`);
    seen.add(code);
    return { code, name: text(r?.name, 120), division: text(r?.division, 80), amount: toCents(r?.amount, { what: `${where} (${code}): the amount` }) };
  });
  let nextSort = (Math.max(0, ...codes.map((x) => Number(x.sortOrder ?? 0))) || 0) + 10;
  const result = { added: 0, updated: 0, unchanged: 0, removed: 0, kept: [] };
  const { lines: before } = await loadBudget(db, me.tenantRole, c.projectId);
  const touched = new Set();
  for (const p of parsed) {
    let code = codes.find((x) => normCode(x.code) === p.code);
    if (!code) {
      if (!p.name) throw new Refused("BAD_ROW", `Cost code ${p.code} is new to this project: the file must name it.`);
      const row = { tenantRole: me.tenantRole, projectId: c.projectId, code: p.code, name: p.name, division: p.division || guessDivision(p.code, codes), isActive: true, sortOrder: nextSort };
      nextSort += 10;
      code = { ...row, ItemId: await db.insert("CostCode", row) };
      codes.push(code);
    }
    const line = await ensureLine(db, me, budget, code);
    touched.add(line.ItemId);
    const had = before.some((l) => l.ItemId === line.ItemId);
    if (had && cents(line.originalAmount) === p.amount && (!p.name || line.description === p.name)) {
      result.unchanged += 1;
      continue;
    }
    await db.update("BudgetLine", line.ItemId, me.tenantRole, { originalAmount: units(p.amount), description: p.name || line.description || code.name, createdByChangeOrder: false });
    if (had) result.updated += 1;
    else result.added += 1;
  }
  if (mode === "replace") {
    for (const l of before.filter((x) => !touched.has(x.ItemId))) {
      if (cents(l.approvedChanges) !== 0 || cents(l.pendingChanges) !== 0) {
        result.kept.push(l.costCode);
        continue;
      }
      await db.update("BudgetLine", l.ItemId, me.tenantRole, { isVoided: true });
      result.removed += 1;
    }
  }
  const fresh = await recomputeBudget(db, me, c.projectId);
  await history(db, c, "imported", `${actor(c)} imported ${parsed.length} budget rows (${result.added} added, ${result.updated} updated${result.removed ? `, ${result.removed} removed` : ""})`);
  const all = await loadCostCodes(db, me.tenantRole, c.projectId);
  return { ok: true, ...result, budget: presentBudget(fresh.budget), lines: fresh.lines.map(presentLine), costCodes: all.map(presentCode) };
}

// ---------- the lock ----------
async function lock(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const { budget, lines } = await loadBudget(db, me.tenantRole, c.projectId);
  if (!budget || !lines.length) throw new Refused("EMPTY_BUDGET", "Add at least one budget line before locking.");
  if (budget.status === "locked") throw new Refused("LOCKED", "The budget is already locked.");
  const now = new Date().toISOString();
  const won = await db.updateWhere("Budget", { ItemId: { eq: budget.ItemId }, rev: { eq: Number(budget.rev ?? 0) } }, me.tenantRole, { status: "locked", lockedAt: now, lockedByUserId: me.userId, lockedByName: actor(c), rev: Number(budget.rev ?? 0) + 1 });
  if (won !== 1) throw new Refused("CHANGED", "The budget changed while you were looking at it. Reload and try again.");
  const fresh = await recomputeBudget(db, me, c.projectId);
  const b = presentBudget(fresh.budget);
  await history(db, c, "locked", `${actor(c)} approved and locked the budget: original ${b.originalAmount} ${b.currency} across ${lines.length} cost codes`, { fromStatus: "draft", toStatus: "locked" });
  // The owner's representatives learn the budget is set (totals only on their page).
  const owners = c.active.filter((m) => projectCan(m.role, "budget.view_summary") && m.userId !== me.userId).map((m) => m.userId);
  if (owners.length) await db.notify(owners, { title: `${c.project.number ? `${c.project.number} · ` : ""}budget approved and locked`, body: `${actor(c)} locked the original budget of ${b.originalAmount} ${b.currency}.`, link: `/budget?project=${encodeURIComponent(c.projectId)}`, projectId: c.projectId, kind: "budget.locked" }).catch(() => {});
  return { ok: true, budget: b };
}

// Back to a draft, with a reason. Not after a change order has moved money on it: the ledger
// would no longer match the originals people approved against.
async function unlock(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const { budget } = await loadBudget(db, me.tenantRole, c.projectId);
  if (!budget || budget.status !== "locked") throw new Refused("NOT_LOCKED", "The budget is not locked.");
  const reason = text(args.reason, 500);
  if (!reason) throw new Refused("REASON_REQUIRED", "Say why the budget is being unlocked.");
  const ledger = await db.list("BudgetLineChange", "ItemId", me.tenantRole, { projectId: c.projectId });
  if (ledger.length) throw new Refused("HAS_CHANGES", "Approved change orders have moved this budget. It stays locked; adjust it with a change order.");
  const now = new Date().toISOString();
  const won = await db.updateWhere("Budget", { ItemId: { eq: budget.ItemId }, rev: { eq: Number(budget.rev ?? 0) } }, me.tenantRole, { status: "draft", unlockedAt: now, rev: Number(budget.rev ?? 0) + 1 });
  if (won !== 1) throw new Refused("CHANGED", "The budget changed while you were looking at it. Reload and try again.");
  await history(db, c, "unlocked", `${actor(c)} unlocked the budget: ${reason}`, { reason, fromStatus: "locked", toStatus: "draft" });
  const fresh = await recomputeBudget(db, me, c.projectId);
  return { ok: true, budget: presentBudget(fresh.budget) };
}

export default async function handler(input, ctx) {
  return handle(input, ctx, "budget", {
    get: (args, { db, me }) => get(db, me, args),
    saveCostCode: (args, { db, me }) => saveCostCode(db, me, args),
    seedCostCodes: (args, { db, me }) => seedCostCodes(db, me, args),
    saveLine: (args, { db, me }) => saveLine(db, me, args),
    removeLine: (args, { db, me }) => removeLine(db, me, args),
    importLines: (args, { db, me }) => importLines(db, me, args),
    lock: (args, { db, me }) => lock(db, me, args),
    unlock: (args, { db, me }) => unlock(db, me, args)
  });
}
