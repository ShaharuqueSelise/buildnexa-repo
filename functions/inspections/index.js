// Inspections, part 1: the server (plan agreed 2026-12-13; permissions in
// functions/_shared/permissions.js). A QA or safety walk: the PM or the superintendent starts one
// from a template (Project settings › Checklists › Inspection templates) or with their own lines,
// answers every line Pass, Fail or N/A, and signs it off; it is then locked. A re-inspection copies
// the failed lines into a new inspection. Every Inspection is written only here.
// Called from the app with the signed-in user's token (blocksClient.logic.functions.call).
//
//   { action: "list", projectId, status? }            -> { inspections, role, can, templates, companies, trades, places, today }
//   { action: "get", projectId, inspectionId }        -> detail
//   { action: "create", projectId, clientRequestId, title?, templateId?, lines?: [{ text, section? }],
//     placeCode?, location?, trade?, companyId? }     -> detail (+ created: true | false)
//   { action: "edit", projectId, inspectionId, changes: { title?, placeCode?, location?, trade?, companyId? } } -> detail
//   { action: "setLines", projectId, inspectionId, lines: [{ id?, text, section? }] } -> detail
//   { action: "answer", projectId, inspectionId, answers: [{ lineId, result?, note? }] } -> detail
//       result: "pass" | "fail" | "na" | "open"; a failed line needs a note. One call saves several taps.
//   { action: "signOff", projectId, inspectionId, note? }                     -> detail
//   { action: "reInspect", projectId, inspectionId, clientRequestId }          -> detail of the NEW one (+ created)
//   { action: "void", projectId, inspectionId, reason }                        -> detail
//   { action: "removePhoto", projectId, inspectionId, lineId, photoId }        -> detail
//   { action: "letterhead", projectId, inspectionId }  -> { letterhead, builtBy } for the PDF (Part 7), built in
//       the browser like the reports (src/features/reports/pdf.ts); anyone who may open the inspection.
// detail = { inspection, can, history, role, photos, punch, previous }. Every change answers with the fresh detail.
// photos = { [photoId]: { thumb?, preview? } } (links for an hour) for the lines' photos;
// punch = { [punchItemId]: { number, status } } for the punch items made from failed lines (and
// last time's, on a re-inspection); previous = { [lineId]: { note, punchItemId, photos } } on a
// re-inspection: what the line said when it failed (Part 6).
// signOff and reInspect also answer told = { bell, email, failed } (see "telling people").
//
// Rules (decided 2026-12-13):
// - Run (create, answer, change lines, sign off, re-inspect): the PM and the superintendent
//   (inspection.run). Void, with a reason: the PM (inspection.void).
// - Read: the PM, the superintendent and the document controller every inspection; a subcontractor
//   the inspections of its company's work (inspection.view_own); the owner signed-off ones only.
//   Voided inspections only for the full readers. History only for the full readers.
// - Answers: pass | fail | na, or back to open. A failed line needs a note; a photo is optional.
//   Sign off is refused while a line is open.
// - Photos on a line (Part 5): added through the photos Function (add with link { type:
//   "inspection", id, lineId }), which saves the Photo and appends its id to the line. Here a
//   runner only takes a photo off a line (removePhoto) while the inspection is open; the Photo itself
//   stays in the gallery. Up to 10 per line.
// - Fail -> punch item (Part 5): made by the punch Function (create with inspection: { inspectionId,
//   lineId }), which writes the item's number onto the line. Here the detail only reads them.
// - Every update matches the row's `version` (compare-and-set); answers retry three times.
// Later parts: notifications, the PDF.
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

const STATUSES = ["open", "signedOff", "void"];
const RESULTS = ["open", "pass", "fail", "na"];
const RESULT_WORD = { pass: "passed", fail: "failed", na: "marked N/A", open: "reopened" };
const MAX_LINES = 80;
const LINE_MAX = 160;
const SECTION_MAX = 80;
const NOTE_MAX = 500;
const TITLE_MAX = 140;
const REASON_MAX = 500;

// Since 9 Dec 2026 the firewall in front of the Blocks gateway answers 403 when the query text has a
// brace followed by `id` and another field (docs/BLOCKS_GATEWAY_NESTED_ID_403.md). Nested ids are read
// under another name (`lineId: id`, `templateId: id`) and renamed back right after the read.
const LINE_FIELDS = "lineId: id section text result note photoIds punchItemId answeredByUserId answeredByName answeredAt";
const INSPECTION_FIELDS =
  "ItemId projectId number seq version clientRequestId title status templateId templateName placeCode location trade " +
  `companyId companyName sheetId pinId lines { ${LINE_FIELDS} } passCount failCount naCount openCount ` +
  "createdByUserId createdByName createdAt signedOffAt signedOffByUserId signedOffByName signOffNote " +
  "reInspectionOf reInspectionOfNumber reInspectedById reInspectedByNumber isVoided voidedAt voidedByUserId voidReason";
const SUMMARY_FIELDS =
  "ItemId number seq title status templateName placeCode location trade companyId companyName passCount failCount naCount openCount " +
  "createdByName createdAt signedOffAt signedOffByName reInspectionOfNumber reInspectedByNumber isVoided";
const TEAM_FIELDS = "ItemId userId displayName email companyId companyName companyRelation trade role status joinedAt";
const EVENT_FIELDS = "ItemId recordId action actorUserId actorName at summary reason fromStatus toStatus";
const renameId = (list, alias) => (Array.isArray(list) ? list.map((x) => { if (!x || typeof x !== "object") return x; const { [alias]: aliased, ...rest } = x; return { ...rest, id: rest.id ?? aliased }; }) : list);

const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const longText = (v, max) => String(v ?? "").trim().slice(0, max);
const actor = (c) => c.mine.displayName || "Someone";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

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
    db.list("Project", `ItemId number name status timezone address { street postalCode city } settings { trades { code name colour isActive } inspectionTemplates { templateId: id name items } ${PLACES_FIELDS} }`, me.tenantRole, { ItemId: id }),
    db.list("ProjectMember", TEAM_FIELDS, me.tenantRole, { projectId: id })
  ]);
  const project = projects[0];
  if (!project) throw new Refused("NOT_FOUND", "This project is not in your company.");
  const active = team.filter((r) => r.status === "active");
  const mine = active.find((r) => r.userId === me.userId);
  if (!mine) throw new Refused("NOT_ON_PROJECT", "You're not on this project's team. Inspections are open to the project team only.");
  const archived = project.status === "archived";
  if (write && archived) throw new Refused("ARCHIVED", "This project is archived and read-only.");
  const role = mine.role;
  const c = {
    me,
    project,
    projectId: id,
    active,
    mine,
    role,
    archived,
    today: todayIn(project.timezone),
    sitePlaces: sitePlacesOf(project.settings),
    trades: tradesOf(project.settings),
    templates: templatesOf(project.settings),
    seesAll: projectCan(role, "inspection.view"),
    seesOwn: projectCan(role, "inspection.view_own"),
    seesSignedOff: projectCan(role, "inspection.view_signed_off"),
    runner: projectCan(role, "inspection.run"),
    voider: projectCan(role, "inspection.void")
  };
  if (!c.seesAll && !c.seesOwn && !c.seesSignedOff && !c.runner) throw new Refused("NOT_ALLOWED", "Your project role doesn't include inspections.");
  return c;
}

function canSee(insp, c) {
  if (c.seesAll || c.runner) return true;
  if (insp.isVoided || insp.status === "void") return false;
  if (c.seesOwn && insp.companyId && insp.companyId === c.mine.companyId) return true;
  return c.seesSignedOff && insp.status === "signedOff";
}

// The companies whose work can be inspected: every company with a field user on the team.
function companiesOf(c) {
  const out = new Map();
  for (const m of c.active) {
    if (m.role !== "field-user" || !m.companyId || out.has(m.companyId)) continue;
    out.set(m.companyId, { companyId: m.companyId, companyName: m.companyName ?? "", tradeCode: tradeCodeOf(c.trades, m.trade) });
  }
  return [...out.values()].sort((a, b) => a.companyName.localeCompare(b.companyName));
}

// ---------- templates and lines ----------
// The inspection templates the PM keeps in Project settings, cleaned. A line starting with "#" is a
// section heading for the lines after it.
function templatesOf(settings) {
  const raw = renameId(Array.isArray(settings?.inspectionTemplates) ? settings.inspectionTemplates : [], "templateId");
  return raw
    .filter((tp) => tp && tp.id && tp.name)
    .map((tp) => ({ id: String(tp.id), name: String(tp.name), items: (Array.isArray(tp.items) ? tp.items : []).map(String).filter((x) => x.trim()) }))
    .filter((tp) => tp.items.some((x) => !x.trim().startsWith("#")));
}
function templateLines(tp) {
  const out = [];
  let section = "";
  for (const raw of tp.items) {
    const item = raw.trim();
    if (item.startsWith("#")) section = text(item.replace(/^#+/, ""), SECTION_MAX);
    else if (out.length < MAX_LINES) out.push({ section, text: text(item, LINE_MAX) });
  }
  return out;
}

const newLine = (l) => ({ id: crypto.randomUUID(), section: l.section ?? "", text: l.text, result: "open", note: "", photoIds: [], punchItemId: "", answeredByUserId: "", answeredByName: "", answeredAt: null });

// The stored lines, cleaned: Blocks returns null for an unset array and may add nulls.
function linesOf(insp) {
  return renameId(Array.isArray(insp?.lines) ? insp.lines : [], "lineId")
    .filter((l) => l && typeof l.text === "string" && l.text.trim())
    .map((l) => ({
      id: String(l.id || ""),
      section: String(l.section ?? ""),
      text: String(l.text),
      result: RESULTS.includes(l.result) ? l.result : "open",
      note: String(l.note ?? ""),
      photoIds: Array.isArray(l.photoIds) ? l.photoIds.filter(Boolean).map(String) : [],
      punchItemId: String(l.punchItemId ?? ""),
      answeredByUserId: String(l.answeredByUserId ?? ""),
      answeredByName: String(l.answeredByName ?? ""),
      answeredAt: l.answeredAt ?? null
    }));
}
// What the gateway stores: answeredAt is a DateTime or null, never "".
const storable = (l) => ({ ...l, answeredAt: l.answeredAt || null });

function countsOf(lines) {
  const n = (r) => lines.filter((l) => l.result === r).length;
  return { passCount: n("pass"), failCount: n("fail"), naCount: n("na"), openCount: n("open") };
}

// The lines people send for a new inspection or a new list: [{ id?, text, section? }].
function linesInput(raw, { keep = new Map() } = {}) {
  if (!Array.isArray(raw)) throw new Refused("BAD_LINES", "Send the lines as a list.");
  if (raw.length > MAX_LINES) throw new Refused("BAD_LINES", `Up to ${MAX_LINES} lines per inspection.`);
  const out = [];
  const seen = new Set();
  for (const l of raw) {
    const t = text(l?.text, LINE_MAX + 1);
    if (!t) throw new Refused("BAD_LINES", "Every line needs some text.");
    if (t.length > LINE_MAX) throw new Refused("BAD_LINES", `A line is up to ${LINE_MAX} characters.`);
    const section = text(l?.section, SECTION_MAX);
    const old = l?.id ? keep.get(String(l.id)) : undefined;
    if (old && !seen.has(old.id)) {
      seen.add(old.id);
      out.push({ ...old, text: t, section });
    } else out.push(newLine({ text: t, section }));
  }
  if (!out.length) throw new Refused("BAD_LINES", "An inspection needs at least one line.");
  return out;
}

// ---------- input ----------
function tradeInput(value, c) {
  const v = text(value, 60);
  if (!v) return "";
  const t = tradeOf(c.trades, v);
  if (!t) throw new Refused("BAD_TRADE", `"${v}" is not one of this project's trades. The project manager keeps the list in Project settings.`);
  return t.code;
}
function companyInput(value, c) {
  const id = String(value ?? "");
  if (!id) return { companyId: "", companyName: "" };
  const co = companiesOf(c).find((x) => x.companyId === id);
  if (!co) throw new Refused("COMPANY_NOT_ON_PROJECT", "Choose a subcontractor that has people on this project's team.");
  return { companyId: co.companyId, companyName: co.companyName, tradeCode: co.tradeCode };
}
function titleInput(value) {
  const t = text(value, TITLE_MAX);
  if (t.length < 3) throw new Refused("BAD_TITLE", "Give the inspection a name (at least 3 characters).");
  return t;
}
const searchTextOf = (i) => [i.number, i.title, i.templateName, i.location, i.companyName].filter(Boolean).join(" ").toLowerCase();

// ---------- reading ----------
async function loadInspection(db, c, inspectionId) {
  const rows = await db.list("Inspection", INSPECTION_FIELDS, c.me.tenantRole, { projectId: c.projectId, ItemId: String(inspectionId ?? "") });
  const insp = rows[0];
  if (!insp || !canSee(insp, c)) throw new Refused("NOT_FOUND", "This inspection doesn't exist, or you can't open it.");
  return insp;
}
async function loadHistory(db, c, insp) {
  if (!c.seesAll && !c.runner) return [];
  const rows = await db.list("ActivityEvent", EVENT_FIELDS, c.me.tenantRole, { projectId: c.projectId, recordType: "inspection", recordId: insp.ItemId }).catch(() => []);
  return rows
    .sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")))
    .map((e) => ({ id: e.ItemId, action: e.action, actorName: e.actorName, at: e.at, summary: e.summary, reason: e.reason || "" }));
}

function summaryOf(i, c) {
  return {
    id: i.ItemId,
    number: i.number ?? "",
    title: i.title ?? "",
    status: i.isVoided ? "void" : i.status,
    templateName: i.templateName ?? "",
    placeCode: i.placeCode ?? "",
    placePath: i.placeCode ? placePathOf(i.placeCode, c.sitePlaces) : "",
    location: i.location ?? "",
    trade: i.trade ?? "",
    companyId: i.companyId ?? "",
    companyName: i.companyName ?? "",
    counts: { pass: Number(i.passCount ?? 0), fail: Number(i.failCount ?? 0), na: Number(i.naCount ?? 0), open: Number(i.openCount ?? 0) },
    createdByName: i.createdByName ?? "",
    createdAt: i.createdAt ?? "",
    signedOffAt: i.signedOffAt ?? "",
    signedOffByName: i.signedOffByName ?? "",
    reInspectionOfNumber: i.reInspectionOfNumber ?? "",
    reInspectedByNumber: i.reInspectedByNumber ?? ""
  };
}
function present(i, c) {
  return {
    ...summaryOf(i, c),
    version: Number(i.version ?? 0),
    templateId: i.templateId ?? "",
    sheetId: i.sheetId ?? "",
    pinId: i.pinId ?? "",
    lines: linesOf(i),
    signOffNote: i.signOffNote ?? "",
    reInspectionOf: i.reInspectionOf ?? "",
    reInspectedById: i.reInspectedById ?? "",
    voidedAt: i.voidedAt ?? "",
    voidReason: c.seesAll || c.runner ? i.voidReason ?? "" : ""
  };
}
function abilities(i, c) {
  const open = i.status === "open" && !i.isVoided && !c.archived;
  const counts = countsOf(linesOf(i));
  return {
    answer: open && c.runner,
    editLines: open && c.runner,
    edit: open && c.runner,
    signOff: open && c.runner && counts.openCount === 0,
    openLines: counts.openCount,
    reInspect: !c.archived && c.runner && i.status === "signedOff" && !i.isVoided && counts.failCount > 0 && !i.reInspectedById,
    void: !c.archived && c.voider && i.status !== "void" && !i.isVoided,
    // Photos on lines: while open, by the people who run it. A punch item from a failed line: by
    // the people who create punch items, while the inspection is not void (signed off is fine).
    photos: open && c.runner,
    punch: !c.archived && !i.isVoided && i.status !== "void" && projectCan(c.role, "punch_item.create")
  };
}
async function detail(db, c, insp) {
  const lines = linesOf(insp);
  const previous = await lastTime(db, c, insp, lines);
  const punchIds = [...lines.map((l) => l.punchItemId), ...Object.values(previous).map((p) => p.punchItemId)];
  const [history, photos, punch] = await Promise.all([loadHistory(db, c, insp), linePhotos(db, c, lines), linePunch(db, c, punchIds)]);
  return { ok: true, inspection: present(insp, c), can: abilities(insp, c), history, role: c.role, photos, punch, previous };
}

// On a re-inspection: what each line said last time (Part 6), so whoever checks again knows what
// failed and whether the fix is reported done. The new lines are copies of the first inspection's
// failed lines, matched here by section and text, in order. line id -> { note, punchItemId, photos }.
async function lastTime(db, c, insp, lines) {
  if (!insp.reInspectionOf) return {};
  const [parent] = await db.list("Inspection", INSPECTION_FIELDS, c.me.tenantRole, { projectId: c.projectId, ItemId: insp.reInspectionOf }).catch(() => []);
  if (!parent || !canSee(parent, c)) return {};
  const pool = linesOf(parent).filter((l) => l.result === "fail");
  const out = {};
  for (const l of lines) {
    const i = pool.findIndex((p) => p.section === l.section && p.text === l.text);
    if (i < 0) continue;
    const [p] = pool.splice(i, 1);
    out[l.id] = { note: p.note ?? "", punchItemId: p.punchItemId ?? "", photos: p.photoIds.length };
  }
  return out;
}

// The lines' photos with links for an hour. A photo stays on the line when it was moved to a punch
// item (its before photo); a removed (voided) photo is left out.
async function linePhotos(db, c, lines) {
  const ids = new Set(lines.flatMap((l) => l.photoIds));
  if (!ids.size) return {};
  const rows = await db.list("Photo", "ItemId fileId previewFileId thumbFileId isVoided", c.me.tenantRole, { projectId: c.projectId }).catch(() => []);
  const mine = rows.filter((p) => ids.has(p.ItemId) && !p.isVoided);
  const files = mine.flatMap((p) => [p.thumbFileId, p.previewFileId]).filter(Boolean);
  const urls = {};
  for (let i = 0; i < files.length; i += 100) Object.assign(urls, await db.downloadUrls(files.slice(i, i + 100)).catch(() => ({})));
  return Object.fromEntries(mine.map((p) => [p.ItemId, { thumb: urls[p.thumbFileId] || urls[p.previewFileId] || "", preview: urls[p.previewFileId] || urls[p.thumbFileId] || "" }]));
}

// The punch items made from failed lines (and, on a re-inspection, last time's): number and status.
async function linePunch(db, c, punchItemIds) {
  const ids = new Set(punchItemIds.filter(Boolean));
  if (!ids.size) return {};
  const rows = await db.list("PunchItem", "ItemId number status isVoided", c.me.tenantRole, { projectId: c.projectId }).catch(() => []);
  return Object.fromEntries(rows.filter((r) => ids.has(r.ItemId)).map((r) => [r.ItemId, { number: r.number ?? "", status: r.isVoided ? "void" : r.status ?? "" }]));
}

// ---------- telling people (Part 6) ----------
// Who hears what, by bell (and email where there is work):
// - signed off with failed checks: the inspected company's people (bell + email: there is work);
// - signed off, everything passed: the inspected company's people (bell);
// - signed off, either way: the other PMs and superintendents on the team (bell);
// - signed off, either way: the owner's representatives (bell + email: owners seldom open the
//   app, and a signed-off inspection is the first time they may see it; added 2026-12-15);
// - a re-inspection started: the inspected company's people (bell), so they know it's coming.
// The person who did it is never told. Punch items made from failed lines tell their company
// through the punch Function. A notice that fails never fails the change.
const PREF_FIELDS = "ItemId userId emailEnabled";
const inspLink = (i) => `/inspections/${i.ItemId}`;
const companyPeople = (c, i) => (i.companyId ? c.active.filter((m) => m.role === SUB && m.companyId === i.companyId) : []);
const officePeople = (c) => c.active.filter((m) => m.role === PM || m.role === SUPT);
const ownerPeople = (c) => c.active.filter((m) => m.role === OWNER);
const whereText = (i, c) => (i.placeCode ? placePathOf(i.placeCode, c.sitePlaces) : "") || i.location || "";
const listOf = (texts, max = 3) => texts.slice(0, max).map((x) => `“${x}”`).join(", ") + (texts.length > max ? `, +${texts.length - max} more` : "");

function noticesFor(c, insp, event, extra = {}) {
  const head = [insp.title, whereText(insp, c)].filter(Boolean).join(" · ");
  if (event === "signedOff") {
    const failed = linesOf(insp).filter((l) => l.result === "fail");
    const outcome = failed.length ? `${plural(failed.length, "check")} failed` : "everything passed";
    const re = insp.reInspectionOfNumber ? ` (re-inspection of ${insp.reInspectionOfNumber})` : "";
    const out = [{
      kind: "signedOff",
      to: officePeople(c),
      title: `${actor(c)} signed off ${insp.number}: ${outcome}`,
      body: `${head}${re}${insp.companyName ? ` · ${insp.companyName}` : ""}`,
      email: false
    }];
    out.push({
      kind: "ownerSignedOff",
      to: ownerPeople(c),
      title: `${insp.number} signed off: ${outcome}`,
      body: `${head}${re}${insp.companyName ? ` · ${insp.companyName}` : ""} · signed off by ${actor(c)}`,
      email: true
    });
    if (failed.length) {
      out.push({
        kind: "failed",
        to: companyPeople(c, insp),
        title: `${insp.number} signed off: ${plural(failed.length, "check")} failed`,
        body: `${head} · ${listOf(failed.map((l) => l.text))} · signed off by ${actor(c)}`,
        email: true
      });
    } else {
      out.push({ kind: "passed", to: companyPeople(c, insp), title: `${insp.number} passed: every check is OK`, body: `${head}${re} · signed off by ${actor(c)}`, email: false });
    }
    return out;
  }
  if (event === "reInspect") {
    return [{
      kind: "reInspect",
      to: companyPeople(c, insp),
      title: `${insp.number} will check ${plural(extra.count, "failed check")} of ${extra.parentNumber} again`,
      body: `${head} · ${listOf(linesOf(insp).map((l) => l.text))} · started by ${actor(c)}`,
      email: false
    }];
  }
  return [];
}

// Sends them: one bell call per identical message, one email per person (never a shared "to").
async function tell(db, c, insp, event, extra) {
  const result = { bell: 0, email: 0, failed: [] };
  try {
    const seen = new Set();
    const messages = [];
    for (const n of noticesFor(c, insp, event, extra)) {
      for (const m of n.to) {
        if (!m || m.userId === c.me.userId || seen.has(`${m.userId}\n${n.kind}`)) continue;
        seen.add(`${m.userId}\n${n.kind}`);
        messages.push({ m, ...n });
      }
    }
    if (!messages.length) return result;
    const prefs = messages.some((x) => x.email)
      ? await db.list("NotificationPreference", PREF_FIELDS, c.me.tenantRole).catch(() => [])
      : [];
    const firstPref = new Map();
    for (const x of [...prefs].sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)))) if (!firstPref.has(x.userId)) firstPref.set(x.userId, x);
    const groups = new Map();
    for (const x of messages) {
      const key = `${x.kind}\n${x.title}\n${x.body}`;
      if (!groups.has(key)) groups.set(key, { x, users: [] });
      groups.get(key).users.push(x.m.userId);
    }
    const tasks = [];
    for (const { x, users } of groups.values()) {
      tasks.push(db.notify(users, { title: x.title, body: x.body, link: inspLink(insp), projectId: c.projectId, kind: `inspection.${x.kind}` }).then(() => { result.bell += users.length; }));
    }
    for (const x of messages) {
      if (!x.email || !x.m.email || firstPref.get(x.m.userId)?.emailEnabled === false) continue;
      tasks.push(db.mail(x.m.email, `${c.project.number ? `[${c.project.number}] ` : ""}${x.title}`, {
        // Plain text: Mail escapes every value itself (see client().mail).
        DisplayName: x.m.displayName || "",
        Heading: x.title,
        Text: x.body,
        ProjectName: c.project.name || "",
        ButtonLabel: "Open the inspection",
        ButtonUrl: `${db.appUrl}${inspLink(insp)}`,
        SettingsUrl: `${db.appUrl}/inbox?tab=settings`
      }, c.me.tenantRole).then(() => { result.email += 1; }));
    }
    for (const r of await Promise.allSettled(tasks)) if (r.status === "rejected") result.failed.push(String(r.reason?.message ?? r.reason).slice(0, 200));
  } catch (error) {
    result.failed.push(String(error?.message ?? error).slice(0, 200));
  }
  return result;
}

// ---------- writing ----------
async function save(db, c, insp, changes, kind, extra = {}) {
  const next = { ...insp, ...changes };
  const version = Number(insp.version ?? 0);
  const n = await db.updateWhere("Inspection", { ItemId: { eq: insp.ItemId }, version: { eq: version } }, c.me.tenantRole, {
    ...changes,
    version: version + 1,
    searchText: searchTextOf(next),
    lastChange: { kind, nonce: crypto.randomUUID(), fromStatus: insp.status, toStatus: next.status, previousBallUserId: "", actorUserId: c.me.userId, reason: extra.reason ?? "", before: "", after: "" }
  });
  if (n !== 1) throw new Refused("STATE_CHANGED", `Someone else just changed ${insp.number}. It has been reloaded; please try again.`);
  return { ...next, version: version + 1 };
}
// The lines and their counts, ready for save().
const withLines = (lines) => ({ lines: lines.map(storable), ...countsOf(lines) });

function history(db, c, insp, action, summary, extra = {}) {
  return db.audit(c.me, {
    projectId: c.projectId,
    recordType: "inspection",
    recordId: insp.ItemId,
    recordNumber: insp.number,
    action,
    actorName: actor(c),
    summary,
    reason: extra.reason,
    fromStatus: extra.fromStatus,
    toStatus: extra.toStatus
  });
}

async function insertInspection(db, c, row, clientRequestId) {
  const me = c.me;
  const n = await allocateNumber(db, me, c.projectId, "inspection", clientRequestId);
  const full = {
    tenantRole: me.tenantRole,
    projectId: c.projectId,
    clientRequestId,
    number: n.number,
    seq: n.seq,
    version: 0,
    status: "open",
    sheetId: "",
    pinId: "",
    createdByUserId: me.userId,
    createdByName: actor(c),
    createdAt: new Date().toISOString(),
    reInspectionOf: "",
    reInspectionOfNumber: "",
    reInspectedById: "",
    reInspectedByNumber: "",
    isVoided: false,
    ...row
  };
  full.searchText = searchTextOf(full);
  full.lastChange = { kind: "created", nonce: crypto.randomUUID(), fromStatus: "", toStatus: "open", previousBallUserId: "", actorUserId: me.userId, reason: "", before: "", after: "" };
  // A failed save hands its number back, so the next try gets the same one (no gap).
  const itemId = await db.insert("Inspection", full).catch((error) => giveBackNumber(db, me, c.projectId, "inspection", n, error));
  return { ...full, ItemId: itemId };
}

// A retried request (double tap, network retry) returns what the first one made.
async function earlier(db, c, clientRequestId) {
  const rows = await db.list("Inspection", "ItemId", c.me.tenantRole, { projectId: c.projectId, clientRequestId });
  return rows[0] ? loadInspection(db, c, rows[0].ItemId) : undefined;
}

function requestId(args) {
  const id = text(args.clientRequestId, 64);
  if (!id) throw new Refused("BAD_REQUEST", "Missing request id. Reload the page and try again.");
  return id;
}

// ---------- actions ----------
async function list(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const wanted = args.status ? String(args.status) : "";
  if (wanted && !STATUSES.includes(wanted)) throw new Refused("BAD_STATUS", "Filter by open, signed off or void.");
  const rows = await db.list("Inspection", SUMMARY_FIELDS, me.tenantRole, { projectId: c.projectId });
  const inspections = rows
    .filter((i) => canSee(i, c))
    .map((i) => summaryOf(i, c))
    .filter((i) => !wanted || i.status === wanted)
    .sort((a, b) => Number(b.number.replace(/\D/g, "")) - Number(a.number.replace(/\D/g, "")));
  return {
    ok: true,
    inspections,
    role: c.role,
    can: { create: c.runner && !c.archived },
    templates: c.runner ? c.templates.map((tp) => ({ id: tp.id, name: tp.name, lines: templateLines(tp).length })) : [],
    companies: c.runner ? companiesOf(c).map(({ companyId, companyName, tradeCode }) => ({ companyId, companyName, tradeCode })) : [],
    trades: c.runner ? activeTrades(c.trades) : [],
    places: c.runner ? c.sitePlaces : [],
    today: c.today
  };
}

async function get(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  return detail(db, c, await loadInspection(db, c, args.inspectionId));
}

async function create(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.runner) throw new Refused("NOT_ALLOWED", "Only the superintendent and the project manager run inspections.");
  const clientRequestId = requestId(args);
  const done = await earlier(db, c, clientRequestId);
  if (done) return { ...(await detail(db, c, done)), created: false };

  let template;
  if (args.templateId) {
    template = c.templates.find((tp) => tp.id === String(args.templateId));
    if (!template) throw new Refused("TEMPLATE_GONE", "That template is no longer in Project settings. Choose another one.");
  }
  const lines = template ? templateLines(template).map(newLine) : linesInput(args.lines ?? []);
  if (!lines.length) throw new Refused("BAD_LINES", "An inspection needs at least one line.");
  const co = companyInput(args.companyId, c);
  const row = {
    title: titleInput(args.title || template?.name),
    templateId: template?.id ?? "",
    templateName: template?.name ?? "",
    placeCode: placeCodeInput(args.placeCode, c.sitePlaces),
    location: text(args.location, 120),
    trade: tradeInput(args.trade, c) || co.tradeCode || "",
    companyId: co.companyId,
    companyName: co.companyName,
    ...withLines(lines)
  };
  const saved = await insertInspection(db, c, row, clientRequestId);
  const where = saved.placeCode ? ` at ${placePathOf(saved.placeCode, c.sitePlaces)}` : saved.location ? ` at ${saved.location}` : "";
  await history(db, c, saved, "created", `${actor(c)} started ${saved.number} "${saved.title}"${where} (${plural(lines.length, "line")})`, { toStatus: "open" });
  return { ...(await detail(db, c, saved)), created: true };
}

// Loads the inspection, checks it is open and the caller runs inspections, then applies `change`
// (returns { changes, action, summary } or null for "nothing to do"). Retries on a parallel change.
async function changeOpen(db, me, args, change) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.runner) throw new Refused("NOT_ALLOWED", "Only the superintendent and the project manager run inspections.");
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const insp = await loadInspection(db, c, args.inspectionId);
    if (insp.isVoided || insp.status === "void") throw new Refused("VOIDED", `${insp.number} is void.`);
    if (insp.status !== "open") throw new Refused("SIGNED_OFF", `${insp.number} is signed off and locked. Start a re-inspection to check again.`);
    const out = change(c, insp, linesOf(insp));
    if (!out) return detail(db, c, insp);
    try {
      const saved = await save(db, c, insp, out.changes, out.action);
      await history(db, c, saved, out.action, out.summary);
      return detail(db, c, saved);
    } catch (error) {
      if (!(error instanceof Refused && error.code === "STATE_CHANGED") || attempt === 3) throw error;
    }
  }
  throw new Refused("STATE_CHANGED", "The inspection is busy. Please try again.");
}

function edit(db, me, args) {
  const ch = args.changes && typeof args.changes === "object" ? args.changes : {};
  return changeOpen(db, me, args, (c, insp) => {
    const changes = {};
    if (ch.title !== undefined) changes.title = titleInput(ch.title);
    if (ch.placeCode !== undefined) changes.placeCode = placeCodeInput(ch.placeCode, c.sitePlaces);
    if (ch.location !== undefined) changes.location = text(ch.location, 120);
    if (ch.trade !== undefined) changes.trade = tradeInput(ch.trade, c);
    if (ch.companyId !== undefined) {
      const { companyId, companyName } = companyInput(ch.companyId, c);
      Object.assign(changes, { companyId, companyName });
    }
    const changed = Object.keys(changes).filter((k) => String(changes[k] ?? "") !== String(insp[k] ?? ""));
    if (!changed.length) return null;
    return { changes: Object.fromEntries(changed.map((k) => [k, changes[k]])), action: "edited", summary: `${actor(c)} changed ${changed.join(", ")} on ${insp.number}` };
  });
}

// The whole list: lines keep their id (and their answer) when they come back, new ones get one.
function setLines(db, me, args) {
  return changeOpen(db, me, args, (c, insp, before) => {
    const next = linesInput(args.lines, { keep: new Map(before.map((l) => [l.id, l])) });
    const added = next.filter((l) => !before.some((b) => b.id === l.id)).length;
    const removed = before.filter((b) => !next.some((l) => l.id === b.id)).length;
    const same = next.length === before.length && next.every((l, i) => l.id === before[i].id && l.text === before[i].text && l.section === before[i].section);
    if (same) return null;
    const what = [added ? `added ${plural(added, "line")}` : "", removed ? `removed ${plural(removed, "line")}` : ""].filter(Boolean).join(", ") || "changed the lines";
    return { changes: withLines(next), action: "linesChanged", summary: `${actor(c)} ${what} on ${insp.number}` };
  });
}

// Pass, fail, N/A or back to open, and the line's note; the app sends the taps of a moment together.
function answer(db, me, args) {
  const raw = Array.isArray(args.answers) ? args.answers : [];
  if (!raw.length || raw.length > MAX_LINES) throw new Refused("BAD_ANSWER", `Send between 1 and ${MAX_LINES} answers.`);
  const answers = new Map();
  for (const a of raw) {
    const lineId = String(a?.lineId ?? "");
    const result = a?.result === undefined ? undefined : String(a.result);
    if (result !== undefined && !RESULTS.includes(result)) throw new Refused("BAD_ANSWER", "Answer a line with pass, fail, N/A or open.");
    const note = a?.note === undefined ? undefined : longText(a.note, NOTE_MAX + 1);
    if (note !== undefined && note.length > NOTE_MAX) throw new Refused("BAD_ANSWER", `A note is up to ${NOTE_MAX} characters.`);
    answers.set(lineId, { ...(answers.get(lineId) ?? {}), ...(result !== undefined ? { result } : {}), ...(note !== undefined ? { note } : {}) });
  }
  return changeOpen(db, me, args, (c, insp, before) => {
    for (const id of answers.keys()) if (!before.some((l) => l.id === id)) throw new Refused("NOT_FOUND", "A line is gone; the inspection has been reloaded.");
    const now = new Date().toISOString();
    const changed = [];
    const next = before.map((l) => {
      const a = answers.get(l.id);
      if (!a) return l;
      const result = a.result ?? l.result;
      const note = a.note ?? l.note;
      if (result === "fail" && !note.trim()) throw new Refused("NOTE_REQUIRED", `Say what failed on "${l.text}".`);
      if (result === l.result && note === l.note) return l;
      changed.push({ text: l.text, result, resultChanged: result !== l.result });
      const answered = result !== "open";
      const who = result !== l.result ? { answeredByUserId: answered ? c.me.userId : "", answeredByName: answered ? actor(c) : "", answeredAt: answered ? now : null } : {};
      return { ...l, result, note, ...who };
    });
    if (!changed.length) return null;
    const results = changed.filter((x) => x.resultChanged);
    const left = next.filter((l) => l.result === "open").length;
    const what = !results.length
      ? `updated ${plural(changed.length, "note")}`
      : results.length === 1
        ? `${RESULT_WORD[results[0].result]} "${results[0].text}"`
        : RESULTS.map((r) => [r, results.filter((x) => x.result === r).length]).filter(([, n]) => n).map(([r, n]) => `${RESULT_WORD[r]} ${plural(n, "line")}`).join(", ");
    return { changes: withLines(next), action: "answered", summary: `${actor(c)} ${what} on ${insp.number}${results.length && !left ? " (all lines answered)" : ""}` };
  });
}

async function signOff(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.runner) throw new Refused("NOT_ALLOWED", "Only the superintendent and the project manager sign off inspections.");
  const insp = await loadInspection(db, c, args.inspectionId);
  if (insp.isVoided || insp.status === "void") throw new Refused("VOIDED", `${insp.number} is void.`);
  if (insp.status !== "open") throw new Refused("SIGNED_OFF", `${insp.number} is already signed off.`);
  const lines = linesOf(insp);
  const open = lines.filter((l) => l.result === "open");
  if (open.length) {
    const names = open.slice(0, 3).map((l) => `"${l.text}"`).join(", ") + (open.length > 3 ? ", …" : "");
    throw new Refused("LINES_OPEN", `${insp.number} can't be signed off yet: ${plural(open.length, "line")} still to answer (${names}).`);
  }
  const counts = countsOf(lines);
  const saved = await save(db, c, insp, {
    status: "signedOff",
    signedOffAt: new Date().toISOString(),
    signedOffByUserId: me.userId,
    signedOffByName: actor(c),
    signOffNote: longText(args.note, NOTE_MAX),
    ...counts
  }, "signedOff");
  const outcome = counts.failCount ? `${plural(counts.failCount, "line")} failed` : "everything passed";
  await history(db, c, saved, "signedOff", `${actor(c)} signed off ${saved.number}: ${outcome}`, { fromStatus: "open", toStatus: "signedOff" });
  const [out, told] = await Promise.all([detail(db, c, saved), tell(db, c, saved, "signedOff")]);
  return { ...out, told };
}

// A new inspection with the failed lines of a signed-off one, open again (notes cleared, the old
// note stays on the first inspection). The first one links to it, so it is re-inspected once.
async function reInspect(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.runner) throw new Refused("NOT_ALLOWED", "Only the superintendent and the project manager run inspections.");
  const clientRequestId = requestId(args);
  const done = await earlier(db, c, clientRequestId);
  if (done) return { ...(await detail(db, c, done)), created: false };
  const parent = await loadInspection(db, c, args.inspectionId);
  if (parent.isVoided || parent.status !== "signedOff") throw new Refused("NOT_SIGNED_OFF", `${parent.number} must be signed off before it can be re-inspected.`);
  if (parent.reInspectedById) throw new Refused("ALREADY_REINSPECTED", `${parent.number} was already re-inspected in ${parent.reInspectedByNumber}.`);
  const failed = linesOf(parent).filter((l) => l.result === "fail");
  if (!failed.length) throw new Refused("NOTHING_FAILED", `Nothing failed on ${parent.number}, so there is nothing to re-inspect.`);
  const lines = failed.map((l) => newLine({ text: l.text, section: l.section }));
  const saved = await insertInspection(db, c, {
    title: titleInput(`Re-inspection: ${parent.title}`),
    templateId: parent.templateId ?? "",
    templateName: parent.templateName ?? "",
    placeCode: parent.placeCode ?? "",
    location: parent.location ?? "",
    trade: parent.trade ?? "",
    companyId: parent.companyId ?? "",
    companyName: parent.companyName ?? "",
    reInspectionOf: parent.ItemId,
    reInspectionOfNumber: parent.number,
    ...withLines(lines)
  }, clientRequestId);
  // The link back; when someone else re-inspected at the same moment, theirs stays and this one says so.
  try {
    await save(db, c, parent, { reInspectedById: saved.ItemId, reInspectedByNumber: saved.number }, "reInspected");
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
  }
  await history(db, c, saved, "created", `${actor(c)} started ${saved.number}, a re-inspection of ${parent.number} (${plural(lines.length, "failed line")})`, { toStatus: "open" });
  await history(db, c, parent, "reInspected", `${actor(c)} started the re-inspection ${saved.number}`);
  const [out, told] = await Promise.all([detail(db, c, saved), tell(db, c, saved, "reInspect", { count: lines.length, parentNumber: parent.number })]);
  return { ...out, created: true, told };
}

function removePhoto(db, me, args) {
  const lineId = String(args.lineId ?? "");
  const photoId = String(args.photoId ?? "");
  return changeOpen(db, me, args, (c, insp, before) => {
    const line = before.find((l) => l.id === lineId);
    if (!line) throw new Refused("NOT_FOUND", "A line is gone; the inspection has been reloaded.");
    if (!line.photoIds.includes(photoId)) return null;
    const next = before.map((l) => (l.id === lineId ? { ...l, photoIds: l.photoIds.filter((x) => x !== photoId) } : l));
    return { changes: withLines(next), action: "photoRemoved", summary: `${actor(c)} took a photo off "${line.text}" on ${insp.number}` };
  });
}

// ---------- the PDF (Part 7) ----------
// The company's name, address, colour, logo and footer, and the project's, as the reports Function
// gives them (functions/reports letterheadOf), for an inspection the caller may open.
async function letterhead(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  await loadInspection(db, c, args.inspectionId);
  const companies = await db.list("Company", "ItemId name legalName vatId relation address { street postalCode city } brandColor logoUrl letterheadFooter isVoided", c.me.tenantRole, { relation: "self" }).catch(() => []);
  const own = companies.find((x) => !x.isVoided) ?? companies[0];
  const line = (a) => [a?.street, [a?.postalCode, a?.city].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
  return {
    ok: true,
    // "Built with Buildnexa on … by <name>"
    builtBy: actor(c),
    letterhead: {
      companyName: own?.name ?? c.mine.companyName ?? "",
      companyAddress: line(own?.address),
      brandColor: own?.brandColor ?? "",
      logoUrl: own?.logoUrl ?? "",
      footer: String(own?.letterheadFooter ?? "").trim() || (own ? defaultFooter(own) : ""),
      projectNumber: c.project.number ?? "",
      projectName: c.project.name ?? "",
      projectAddress: line(c.project.address)
    }
  };
}

async function voidInspection(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.voider) throw new Refused("NOT_ALLOWED", "Only the project manager voids inspections.");
  const reason = longText(args.reason, REASON_MAX);
  if (reason.length < 3) throw new Refused("REASON_REQUIRED", "Say why the inspection is void.");
  const insp = await loadInspection(db, c, args.inspectionId);
  if (insp.isVoided || insp.status === "void") throw new Refused("VOIDED", `${insp.number} is already void.`);
  const saved = await save(db, c, insp, { status: "void", isVoided: true, voidedAt: new Date().toISOString(), voidedByUserId: me.userId, voidReason: reason }, "voided", { reason });
  await history(db, c, saved, "voided", `${actor(c)} voided ${saved.number}`, { reason, fromStatus: insp.status, toStatus: "void" });
  return detail(db, c, saved);
}

export default async function handler(input, ctx) {
  return handle(input, ctx, "inspections", {
    list: (args, { db, me }) => list(db, me, args),
    get: (args, { db, me }) => get(db, me, args),
    create: (args, { db, me }) => create(db, me, args),
    edit: (args, { db, me }) => edit(db, me, args),
    setLines: (args, { db, me }) => setLines(db, me, args),
    answer: (args, { db, me }) => answer(db, me, args),
    signOff: (args, { db, me }) => signOff(db, me, args),
    reInspect: (args, { db, me }) => reInspect(db, me, args),
    void: (args, { db, me }) => voidInspection(db, me, args),
    removePhoto: (args, { db, me }) => removePhoto(db, me, args),
    letterhead: (args, { db, me }) => letterhead(db, me, args)
  });
}
