// Company admin › People (Phase 1): the company's people, as on the demo app's Company admin page.
// Called from the app with the signed-in user's token (blocksClient.logic.functions.call).
//
//   { action: "list" }                        -> people + IAM account details, companies, projects
//   { action: "invite", email, firstName, lastName, jobTitle?, companyId, defaultRole, projectIds? }
//   { action: "setDefaultRole", memberId, role }
//   { action: "resend", memberId }            -> new invitation email (people not joined yet)
//   { action: "deactivate", memberId }        -> removes this company's access; records stay
//   { action: "reactivate", memberId }        -> gives the access back
//   { action: "setAdmin", memberId, isAdmin, role? } -> make a staff member a company admin, or
//                                                 turn an admin back into staff (role = their
//                                                 default project role from then on)
//   { action: "branding" }                    -> own company's name details, colour, logo, footer
//   { action: "logoUploadLink", contentType, sizeBytes } -> a link to PUT the logo to + ticket
//   { action: "saveBranding", legalName, vatId, brandColor, letterheadFooter, logo? }
//
// Security (docs/architecture/01 §4.2):
// - Company admins only. The Buildnexa service password (Blocks secret) is readable by the role
//   company-admin only, so for anyone else Blocks stops the run before this code starts.
// - The caller's company is taken from THEIR token: the one `co-` role they hold in their current
//   organization. Every read is filtered to it and every write is stamped with it.
// - The only IAM roles this Function grants are `staff`/`external`/`company-admin` plus the
//   caller's own company tag. `company-admin` only ever goes to the company's own staff.
// - Nobody changes or deactivates themselves, and the last company admin can't be removed.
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

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function adminOnly(me) {
  if (!accountCan(me.roles, "company.manage_people")) throw new Refused("NOT_ADMIN", "Only a company admin can manage people.");
  return me;
}

function partnersAdminOnly(me) {
  if (!accountCan(me.roles, "company.manage_partners")) throw new Refused("NOT_ADMIN", "Only a company admin can manage partner companies.");
  return me;
}

const roleNotForPartner = () =>
  new Refused("PARTNER_ROLE", "People from partner companies can be Subcontractor, Designer/Consultant or Owner on a project, not Project Manager, Superintendent or Document Controller.");

// The admin's own name for the activity history.
const nameOf = (members, me) => {
  const m = members.find((x) => x.userId === me.userId);
  return m ? personName(m) : undefined;
};

const MEMBER_FIELDS =
  "ItemId userId email firstName lastName displayName phone jobTitle companyId companyName companyRelation orgRole defaultRole isCompanyAdmin status invitedAt joinedAt";

const strip = ({ tenantRole: _t, ...rest }) => rest;

async function listPeople(ctx, db, me) {
  const [members, companies, projects, projectMembers] = await Promise.all([
    db.list("OrgMember", MEMBER_FIELDS, me.tenantRole),
    db.list("Company", "ItemId name relation brandColor isVoided tradeCodes address { city }", me.tenantRole),
    db.list("Project", "ItemId number name status", me.tenantRole),
    db.list("ProjectMember", "ItemId projectId userId orgMemberId role status", me.tenantRole)
  ]);
  // Account state, last sign-in, phone and language live in IAM.
  const people = await Promise.all(
    members.map(async (m) => {
      let account = { accountState: "Unknown" };
      try {
        const u = await db.iam(`/iam/v4/iam/users/${encodeURIComponent(m.userId)}?organizationId=${encodeURIComponent(me.organizationId)}`);
        const d = u.data ?? u;
        account = {
          accountState: d.accountState,
          // IAM sends year 0001 for "never signed in".
          lastLoggedInTime: d.lastLoggedInTime && !d.lastLoggedInTime.startsWith("0001") ? d.lastLoggedInTime : undefined,
          phoneNumber: d.phoneNumber || undefined,
          language: d.language || undefined
        };
      } catch (error) {
        // keep "Unknown"; the row still shows
        ctx.log.warn("IAM user read failed", { memberId: m.ItemId, message: error.message });
      }
      // Keep the company list in step with IAM: someone who set up their account is "active",
      // so screens that read OrgMember directly (the project Directory) show it too.
      if (account.accountState === "Active" && m.status === "invited") {
        try {
          const joinedAt = new Date().toISOString();
          await db.update("OrgMember", m.ItemId, me.tenantRole, { status: "active", joinedAt });
          Object.assign(m, { status: "active", joinedAt });
        } catch (error) {
          ctx.log.warn("member status update failed", { memberId: m.ItemId, message: error.message });
        }
      }
      return { ...strip(m), ...account, isMe: m.userId === me.userId };
    })
  );
  return {
    ok: true,
    people: people.sort((a, b) => (a.displayName ?? "").localeCompare(b.displayName ?? "")),
    companies: companies.filter((c) => !c.isVoided).map(strip),
    projects: projects.filter((p) => p.status !== "archived").map(strip),
    memberships: projectMembers.filter((pm) => pm.status !== "removed").map(strip)
  };
}

async function findMember(db, me, memberId) {
  const members = await db.list("OrgMember", MEMBER_FIELDS, me.tenantRole);
  const m = members.find((x) => x.ItemId === memberId);
  if (!m) throw new Refused("NOT_FOUND", "This person is not in your company.");
  return m;
}

function notMe(me, m, what) {
  if (m.userId === me.userId) throw new Refused("SELF", `You can't ${what} yourself.`);
}

async function invite(ctx, db, me, args) {
  const email = String(args.email ?? "").trim().toLowerCase();
  const firstName = String(args.firstName ?? "").trim();
  const lastName = String(args.lastName ?? "").trim();
  const jobTitle = String(args.jobTitle ?? "").trim() || undefined;
  const defaultRole = String(args.defaultRole ?? "");
  const projectIds = Array.isArray(args.projectIds) ? [...new Set(args.projectIds.map(String))] : [];
  if (!EMAIL.test(email)) throw new Refused("BAD_EMAIL", "Enter a valid email address.");
  if (!firstName || !lastName) throw new Refused("BAD_NAME", "Enter a first and last name.");
  if (!PROJECT_ROLES.includes(defaultRole)) throw new Refused("BAD_ROLE", "Choose a default role.");

  const [companies, members, projects] = await Promise.all([
    db.list("Company", "ItemId name relation isVoided", me.tenantRole),
    db.list("OrgMember", "ItemId email userId status displayName firstName lastName", me.tenantRole),
    db.list("Project", "ItemId status number name", me.tenantRole)
  ]);
  const company = companies.find((c) => c.ItemId === args.companyId && !c.isVoided);
  if (!company) throw new Refused("BAD_COMPANY", "Choose the company this person works for.");
  if (!mayHoldProjectRole(company.relation, defaultRole)) throw roleNotForPartner();
  const orgRole = company.relation === "self" ? "staff" : "external";
  for (const pid of projectIds) {
    if (!projects.some((p) => p.ItemId === pid && p.status !== "archived")) throw new Refused("BAD_PROJECT", "One of the projects is not in your company.");
  }
  if (members.some((m) => (m.email ?? "").toLowerCase() === email && m.status !== "removed")) {
    throw new Refused("ALREADY_MEMBER", "This person already has an account in your company.");
  }

  const roles = [orgRole, me.tenantRole];
  const exists = await db.iam("/iam/v4/iam/users/exists", { email });
  let userId = exists.userId || exists.data?.userId;
  let invited;
  if (!userId) {
    // New account: IAM emails the invitation (the link opens the Buildnexa "Set up your account" page).
    const created = await db.iam("/iam/v4/iam/users/create", { email, firstName, lastName, organizationId: me.organizationId, roles });
    userId = created.itemId ?? created.data?.itemId ?? created.userId ?? created.data;
    invited = "new-account";
  } else {
    // Existing Blocks account (e.g. in another company): add this organization.
    const orgs = exists.organizationIds ?? exists.data?.organizationIds ?? [];
    if (!orgs.includes(me.organizationId)) {
      await db.iam("/iam/v4/iam/users/access", { userId, organizationId: me.organizationId, roles });
    }
    invited = "existing-account";
  }
  if (typeof userId !== "string") throw new Error("IAM returned no user id");

  const now = new Date().toISOString();
  const displayName = `${firstName} ${lastName}`;
  const memberId = await db.insert("OrgMember", {
    tenantRole: me.tenantRole,
    userId,
    email,
    firstName,
    lastName,
    displayName,
    jobTitle,
    companyId: company.ItemId,
    companyName: company.name,
    companyRelation: company.relation,
    orgRole,
    defaultRole,
    isCompanyAdmin: false,
    canCreateProjects: false,
    status: "invited",
    invitedByUserId: me.userId,
    invitedAt: now
  });
  for (const projectId of projectIds) {
    await db.insert("ProjectMember", {
      tenantRole: me.tenantRole,
      projectId,
      userId,
      orgMemberId: memberId,
      email,
      displayName,
      companyId: company.ItemId,
      companyName: company.name,
      companyRelation: company.relation,
      role: defaultRole,
      status: "active",
      isBallInCourtEligible: true,
      joinedAt: now
    });
  }
  ctx.log.info("person invited", { memberId, orgRole, invited, projects: projectIds.length });
  const who = nameOf(members, me);
  await db.audit(me, { recordType: "person", recordId: userId, action: "invited", actorName: who, after: { company: company.name, defaultRole, projects: projectIds.length }, summary: `${who ?? "A company admin"} invited ${displayName} (${company.name}) as ${defaultRole}` });
  for (const projectId of projectIds) {
    await db.audit(me, { projectId, recordType: "projectMember", recordId: userId, action: "memberAdded", actorName: who, after: { role: defaultRole }, summary: `${who ?? "A company admin"} added ${displayName} as ${defaultRole}` });
  }
  const onProjects = projectIds.map((id) => projects.find((p) => p.ItemId === id)).filter(Boolean);
  const notified = await tellAddedOnInvite(db, me, { userId, email, name: displayName, role: defaultRole, newAccount: invited === "new-account" }, onProjects, who);
  if (onProjects.length) ctx.log.info("invitee told about projects", notified);
  return { ok: true, memberId, invited, notified };
}

// Projects picked in the invite form: the person hears about each one, the same bell and email the
// projects Function sends when someone is added from a project's Directory (tellAdded there), so both
// ways of putting a person on a team behave alike. A brand-new account can't open the project before
// setting a password, so their text points at the invitation email first. A failure here never fails
// the invite: it comes back as `notified.failed` for support.
const ROLE_WORDS = {
  "project-manager": "Project Manager",
  superintendent: "Superintendent",
  "document-controller": "Document Controller",
  "field-user": "Subcontractor",
  "design-reviewer": "Designer / Consultant",
  "owner-viewer": "Owner"
};
const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

async function tellAddedOnInvite(db, me, person, projects, actorName) {
  const result = { bell: 0, email: 0, failed: [] };
  if (!projects.length || person.userId === me.userId) return result;
  const roleWord = ROLE_WORDS[person.role] ?? person.role;
  const who = actorName || "Your company admin";
  // An existing account may have switched emails off; a new account has no settings yet.
  let emailOn = true;
  if (!person.newAccount) {
    const prefs = await db.list("NotificationPreference", "ItemId userId emailEnabled", me.tenantRole).catch(() => []);
    const mine = prefs.filter((p) => p.userId === person.userId).sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)))[0];
    emailOn = mine ? mine.emailEnabled !== false : true;
  }
  const tasks = projects.map(async (project) => {
    const link = `/?project=${project.ItemId}`;
    const title = `You're on ${project.number} ${project.name} as ${roleWord}`;
    const body = person.newAccount
      ? `${who} added you to the project team. First set up your account with the invitation email we sent you, then open the project to see what's yours.`
      : `${who} added you to the project team. Open the project to see what's yours.`;
    await db.notify([person.userId], { title, body, link, projectId: project.ItemId, kind: "project.added" });
    result.bell += 1;
    if (!person.email || !emailOn) return;
    await db.mail(person.email, `[${project.number}] ${title}`, {
      DisplayName: esc(person.name || ""),
      Heading: esc(title),
      Text: esc(body),
      ProjectName: esc(project.name || ""),
      ButtonLabel: "Open the project",
      ButtonUrl: `${db.appUrl}${link}`,
      SettingsUrl: `${db.appUrl}/inbox?tab=settings`
    });
    result.email += 1;
  });
  for (const r of await Promise.allSettled(tasks)) if (r.status === "rejected") result.failed.push(String(r.reason?.message ?? r.reason).slice(0, 200));
  return result;
}

// Stories 3.1 and 3.2: more than one company admin.
async function setAdmin(db, me, args) {
  const makeAdmin = args.isAdmin === true;
  const members = await db.list("OrgMember", MEMBER_FIELDS, me.tenantRole);
  const m = members.find((x) => x.ItemId === args.memberId);
  if (!m) throw new Refused("NOT_FOUND", "This person is not in your company.");
  notMe(me, m, makeAdmin ? "make an admin of" : "remove admin rights from");
  if (m.status === "deactivated" || m.status === "removed") throw new Refused("NOT_ACTIVE", "Reactivate this person first.");

  if (makeAdmin) {
    if (m.isCompanyAdmin) return { ok: true };
    // An outside company (subcontractor, designer, owner) must never run this company's account.
    if (m.orgRole === "external" || (m.companyRelation && m.companyRelation !== "self")) {
      throw new Refused("NOT_STAFF", "Only your own staff can be company admins, not people from partner companies.");
    }
    await db.iam("/iam/v4/iam/users/access", { userId: m.userId, organizationId: me.organizationId, roles: ["company-admin", me.tenantRole] });
    await db.update("OrgMember", m.ItemId, me.tenantRole, { isCompanyAdmin: true, canCreateProjects: true });
    await db.audit(me, { recordType: "person", recordId: m.userId, action: "madeAdmin", actorName: nameOf(members, me), summary: `${nameOf(members, me) ?? "A company admin"} made ${personName(m)} a company admin` });
    return { ok: true };
  }

  if (!m.isCompanyAdmin) return { ok: true };
  const admins = members.filter((x) => x.isCompanyAdmin && x.status !== "deactivated" && x.status !== "removed");
  if (admins.length <= 1) throw new Refused("LAST_ADMIN", "A company needs at least one company admin.");
  const role = PROJECT_ROLES.includes(String(args.role)) ? String(args.role) : m.defaultRole;
  await db.iam("/iam/v4/iam/users/access", { userId: m.userId, organizationId: me.organizationId, roles: ["staff", me.tenantRole] });
  await db.update("OrgMember", m.ItemId, me.tenantRole, { isCompanyAdmin: false, orgRole: "staff", ...(role ? { defaultRole: role } : {}) });
  await db.audit(me, { recordType: "person", recordId: m.userId, action: "adminRemoved", actorName: nameOf(members, me), summary: `${nameOf(members, me) ?? "A company admin"} removed company admin rights from ${personName(m)}` });
  return { ok: true };
}

async function setDefaultRole(db, me, args) {
  const role = String(args.role ?? "");
  if (!PROJECT_ROLES.includes(role)) throw new Refused("BAD_ROLE", "Choose a default role.");
  const members = await db.list("OrgMember", MEMBER_FIELDS, me.tenantRole);
  const m = members.find((x) => x.ItemId === args.memberId);
  if (!m) throw new Refused("NOT_FOUND", "This person is not in your company.");
  notMe(me, m, "change the role of");
  if (!mayHoldProjectRole(m.companyRelation, role)) throw roleNotForPartner();
  if (m.defaultRole === role) return { ok: true };
  await db.update("OrgMember", m.ItemId, me.tenantRole, { defaultRole: role });
  await db.audit(me, { recordType: "person", recordId: m.userId, action: "defaultRoleChanged", actorName: nameOf(members, me), changedFields: ["defaultRole"], before: { defaultRole: m.defaultRole }, after: { defaultRole: role }, summary: `${nameOf(members, me) ?? "A company admin"} changed ${personName(m)}'s default role to ${role}` });
  return { ok: true };
}

async function resend(ctx, db, me, args) {
  const m = await findMember(db, me, args.memberId);
  const u = await db.iam(`/iam/v4/iam/users/${encodeURIComponent(m.userId)}?organizationId=${encodeURIComponent(me.organizationId)}`);
  if ((u.data ?? u).accountState === "Active") throw new Refused("ALREADY_JOINED", "This person has already set up their account.");
  try {
    await db.iam("/iam/v4/auth/resend-activation", { userId: m.userId, email: m.email });
  } catch (error) {
    // Open issue (20 Nov 2026): Blocks answers 403 to the service identity here.
    ctx.log.warn("resend refused", { memberId: m.ItemId, message: error.message });
    throw new Refused("RESEND_UNAVAILABLE", "Blocks didn't resend the invitation. This is a known open issue; the first invitation email still works for 24 hours.");
  }
  return { ok: true };
}

async function setActive(db, me, args, active) {
  const members = await db.list("OrgMember", MEMBER_FIELDS, me.tenantRole);
  const m = members.find((x) => x.ItemId === args.memberId);
  if (!m) throw new Refused("NOT_FOUND", "This person is not in your company.");
  notMe(me, m, active ? "reactivate" : "deactivate");
  if (active) {
    const roles = m.isCompanyAdmin ? ["company-admin", me.tenantRole] : [m.orgRole === "external" ? "external" : "staff", me.tenantRole];
    await db.iam("/iam/v4/iam/users/access", { userId: m.userId, organizationId: me.organizationId, roles });
    await db.update("OrgMember", m.ItemId, me.tenantRole, { status: "active" });
  } else {
    // Removes this company's access only; the person's account and other companies are untouched.
    await db.iam("/iam/v4/iam/users/revoke-access", { userId: m.userId, organizationId: me.organizationId });
    await db.update("OrgMember", m.ItemId, me.tenantRole, { status: "deactivated", removedAt: new Date().toISOString(), removedReason: "deactivated by company admin" });
  }
  const who = nameOf(members, me);
  await db.audit(me, { recordType: "person", recordId: m.userId, action: active ? "reactivated" : "deactivated", actorName: who, summary: `${who ?? "A company admin"} ${active ? "reactivated" : "deactivated"} ${personName(m)}` });
  return { ok: true };
}

// ---------- partner companies (spec: Company Admin invites or registers external companies) ----------
const PARTNER_RELATIONS = ["sub", "design", "owner", "supplier"];
const COMPANY_NAME = (v) => String(v ?? "").trim().replace(/\s+/g, " ");

function companyInput(args) {
  const name = COMPANY_NAME(args.name);
  if (name.length < 2 || name.length > 120) throw new Refused("BAD_NAME", "Enter the company name (2 to 120 characters).");
  const tradeCodes = Array.isArray(args.tradeCodes) ? [...new Set(args.tradeCodes.map((t) => String(t).trim()).filter(Boolean))].slice(0, 20) : [];
  const city = String(args.city ?? "").trim().slice(0, 80) || undefined;
  return { name, tradeCodes, city };
}

async function addCompany(db, me, args) {
  const relation = String(args.relation ?? "");
  if (!PARTNER_RELATIONS.includes(relation)) throw new Refused("BAD_RELATION", "Choose what the company is: subcontractor, design firm, owner or supplier.");
  const input = companyInput(args);
  const [companies, members] = await Promise.all([
    db.list("Company", "ItemId name isVoided", me.tenantRole),
    db.list("OrgMember", "ItemId userId displayName firstName lastName email", me.tenantRole)
  ]);
  if (companies.some((c) => !c.isVoided && c.name.toLowerCase() === input.name.toLowerCase())) {
    throw new Refused("COMPANY_EXISTS", "A company with this name is already in your list.");
  }
  const companyId = await db.insert("Company", {
    tenantRole: me.tenantRole,
    name: input.name,
    relation,
    tradeCodes: input.tradeCodes,
    address: input.city ? { city: input.city } : undefined,
    status: "active",
    isVoided: false
  });
  const who = nameOf(members, me);
  await db.audit(me, { recordType: "company", recordId: companyId, action: "companyAdded", actorName: who, after: { name: input.name, relation }, summary: `${who ?? "A company admin"} added ${input.name} (${relation})` });
  return { ok: true, companyId };
}

// Name, trades and city. What a company IS (sub, design, owner) stays: its people's roles depend on it.
async function updateCompany(db, me, args) {
  const input = companyInput(args);
  const [companies, members] = await Promise.all([
    db.list("Company", "ItemId name relation isVoided tradeCodes address { city }", me.tenantRole),
    db.list("OrgMember", "ItemId userId displayName firstName lastName email companyId", me.tenantRole)
  ]);
  const c = companies.find((x) => x.ItemId === args.companyId && !x.isVoided);
  if (!c) throw new Refused("NOT_FOUND", "This company is not in your list.");
  if (c.relation === "self") throw new Refused("OWN_COMPANY", "Your own company's details are changed under Branding (coming later).");
  if (companies.some((x) => x.ItemId !== c.ItemId && !x.isVoided && x.name.toLowerCase() === input.name.toLowerCase())) {
    throw new Refused("COMPANY_EXISTS", "A company with this name is already in your list.");
  }
  await db.update("Company", c.ItemId, me.tenantRole, { name: input.name, tradeCodes: input.tradeCodes, address: input.city ? { city: input.city } : null });
  // People and team rows carry the company name for lists; keep them in step.
  if (c.name !== input.name) {
    await db.updateWhere("OrgMember", { companyId: { eq: c.ItemId } }, me.tenantRole, { companyName: input.name });
    await db.updateWhere("ProjectMember", { companyId: { eq: c.ItemId } }, me.tenantRole, { companyName: input.name });
  }
  const who = nameOf(members, me);
  await db.audit(me, { recordType: "company", recordId: c.ItemId, action: "companyChanged", actorName: who, before: { name: c.name, tradeCodes: c.tradeCodes, city: c.address?.city }, after: input, summary: `${who ?? "A company admin"} changed ${input.name}` });
  return { ok: true };
}

// Removing a partner company keeps its history; it is refused while people still work for it.
async function removeCompany(db, me, args) {
  const [companies, members] = await Promise.all([
    db.list("Company", "ItemId name relation isVoided", me.tenantRole),
    db.list("OrgMember", "ItemId userId displayName firstName lastName email companyId status", me.tenantRole)
  ]);
  const c = companies.find((x) => x.ItemId === args.companyId && !x.isVoided);
  if (!c) throw new Refused("NOT_FOUND", "This company is not in your list.");
  if (c.relation === "self") throw new Refused("OWN_COMPANY", "You can't remove your own company.");
  const people = members.filter((m) => m.companyId === c.ItemId && m.status !== "deactivated" && m.status !== "removed");
  if (people.length) throw new Refused("HAS_PEOPLE", `${people.length} ${people.length === 1 ? "person still works" : "people still work"} for this company. Deactivate them first.`);
  await db.update("Company", c.ItemId, me.tenantRole, { isVoided: true, status: "inactive" });
  const who = nameOf(members, me);
  await db.audit(me, { recordType: "company", recordId: c.ItemId, action: "companyRemoved", actorName: who, summary: `${who ?? "A company admin"} removed ${c.name}` });
  return { ok: true };
}

// ---------- branding (Block B part 3): the company's logo, colour and footer line ----------
// Used by every email (the shared mail helper) and by the PDF reports. Company admins only
// (company.settings). The logo is a Public Storage file: its link is permanent and needs no
// sign-in, so mail clients can show it; the file is owned by the service identity and attached
// with a signed ticket like any other upload, so nobody attaches a file they did not upload.
const LOGO_TYPES = { "image/png": "png", "image/jpeg": "jpg" };
const MAX_LOGO_BYTES = 1024 * 1024;
const BRANDING_FIELDS = "ItemId name legalName vatId address { street postalCode city } brandColor logoFileId logoUrl letterheadFooter isVoided";

function settingsAdminOnly(me) {
  if (!accountCan(me.roles, "company.settings")) throw new Refused("NOT_ADMIN", "Only a company admin can change the branding.");
  return me;
}

async function ownCompany(db, me) {
  const rows = await db.list("Company", BRANDING_FIELDS, me.tenantRole, { relation: "self" });
  const c = rows.find((r) => !r.isVoided);
  if (!c) throw new Refused("NO_COMPANY", "Your own company record is missing.");
  return c;
}

const presentBranding = (c) => ({
  ok: true,
  company: {
    ItemId: c.ItemId,
    name: c.name ?? "",
    legalName: c.legalName ?? "",
    vatId: c.vatId ?? "",
    address: c.address ?? null,
    brandColor: BRAND_COLOR.test(String(c.brandColor ?? "").trim()) ? String(c.brandColor).trim().toLowerCase() : "",
    logoFileId: c.logoFileId ?? "",
    logoUrl: c.logoUrl ?? "",
    letterheadFooter: c.letterheadFooter ?? ""
  },
  defaultFooter: defaultFooter(c),
  limits: { logoBytes: MAX_LOGO_BYTES, logoTypes: Object.keys(LOGO_TYPES) }
});

async function branding(db, me) {
  return presentBranding(await ownCompany(db, me));
}

const logoTicketParts = (me, fileId, contentType, sizeBytes) => ["logo-v1", fileId, me.tenantRole, contentType, sizeBytes];

// A link to PUT the logo to (PNG or JPEG, 1 MB at most), and the signed ticket saveBranding wants back.
async function logoUploadLink(db, me, args) {
  const contentType = String(args.contentType ?? "").toLowerCase();
  const sizeBytes = Number(args.sizeBytes);
  if (!LOGO_TYPES[contentType]) throw new Refused("LOGO_TYPE", "The logo must be a PNG or JPEG picture.");
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) throw new Refused("EMPTY_FILE", "The logo file is empty.");
  if (sizeBytes > MAX_LOGO_BYTES) throw new Refused("LOGO_TOO_LARGE", `The logo is ${Math.round(sizeBytes / 1024)} KB. The limit is 1 MB.`);
  const c = await ownCompany(db, me);
  const stored = `logo-${c.ItemId.slice(0, 8)}-${crypto.randomUUID().slice(0, 8)}.${LOGO_TYPES[contentType]}`;
  const { fileId, uploadUrl } = await db.presignUpload(stored, { app: "buildnexa", tenantRole: me.tenantRole, uploadedBy: me.userId, record: "branding" }, "Public");
  return { ok: true, fileId, uploadUrl, contentType, sizeBytes, ticket: await db.sign(logoTicketParts(me, fileId, contentType, sizeBytes)) };
}

// Only the fields the call names are written; a field left out keeps its value.
function brandingInput(args) {
  const text = (v, max) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
  const out = {};
  if ("brandColor" in args) {
    out.brandColor = text(args.brandColor, 7).toLowerCase();
    if (out.brandColor && !BRAND_COLOR.test(out.brandColor)) throw new Refused("BAD_COLOR", "Choose the brand colour as #rrggbb.");
  }
  if ("legalName" in args) out.legalName = text(args.legalName, 160);
  if ("vatId" in args) out.vatId = text(args.vatId, 40);
  if ("letterheadFooter" in args) out.letterheadFooter = text(args.letterheadFooter, 240);
  return out;
}

// Saves name details, colour and footer; `logo` = { fileId, ticket, contentType, sizeBytes } for a
// new logo, null to remove the logo, left out to keep it.
async function saveBranding(db, me, args) {
  const input = brandingInput(args);
  const c = await ownCompany(db, me);
  const patch = { ...input };
  if (args.logo === null) {
    patch.logoFileId = "";
    patch.logoUrl = "";
  } else if (args.logo && typeof args.logo === "object") {
    const l = args.logo;
    const fileId = String(l.fileId ?? "");
    const contentType = String(l.contentType ?? "").toLowerCase();
    const sizeBytes = Number(l.sizeBytes);
    const ticket = await db.sign(logoTicketParts(me, fileId, contentType, sizeBytes));
    if (!fileId || String(l.ticket ?? "") !== ticket) throw new Refused("BAD_LOGO", "The logo could not be attached. Upload it again.");
    const links = await db.downloadUrls([fileId]);
    const url = String(links[fileId] ?? "").split("?")[0];
    if (!url) throw new Refused("BAD_LOGO", "The logo was not uploaded. Upload it again.");
    patch.logoFileId = fileId;
    patch.logoUrl = url;
  }
  await db.update("Company", c.ItemId, me.tenantRole, patch);
  const members = await db.list("OrgMember", "ItemId userId displayName firstName lastName email", me.tenantRole).catch(() => []);
  const who = nameOf(members, me);
  await db.audit(me, {
    recordType: "company", recordId: c.ItemId, action: "brandingChanged", actorName: who,
    before: { legalName: c.legalName, vatId: c.vatId, brandColor: c.brandColor, letterheadFooter: c.letterheadFooter, logoFileId: c.logoFileId },
    after: { ...input, logoFileId: patch.logoFileId ?? c.logoFileId },
    summary: `${who ?? "A company admin"} changed the branding of ${c.name}`
  });
  return presentBranding({ ...c, ...patch });
}

export default async function handler(input, ctx) {
  return handle(input, ctx, "company-people", {
    branding: (args, { db, me }) => branding(db, settingsAdminOnly(me)),
    logoUploadLink: (args, { db, me }) => logoUploadLink(db, settingsAdminOnly(me), args),
    saveBranding: (args, { db, me }) => saveBranding(db, settingsAdminOnly(me), args),
    list: (args, { ctx, db, me }) => listPeople(ctx, db, adminOnly(me)),
    invite: (args, { ctx, db, me }) => invite(ctx, db, adminOnly(me), args),
    setDefaultRole: (args, { db, me }) => setDefaultRole(db, adminOnly(me), args),
    resend: (args, { ctx, db, me }) => resend(ctx, db, adminOnly(me), args),
    deactivate: (args, { db, me }) => setActive(db, adminOnly(me), args, false),
    reactivate: (args, { db, me }) => setActive(db, adminOnly(me), args, true),
    setAdmin: (args, { db, me }) => setAdmin(db, adminOnly(me), args),
    addCompany: (args, { db, me }) => addCompany(db, partnersAdminOnly(me), args),
    updateCompany: (args, { db, me }) => updateCompany(db, partnersAdminOnly(me), args),
    removeCompany: (args, { db, me }) => removeCompany(db, partnersAdminOnly(me), args)
  });
}
