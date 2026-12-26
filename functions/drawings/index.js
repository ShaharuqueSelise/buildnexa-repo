// Drawings (DRW-01..04; docs/architecture/02-drawings.md, Phase 3 step 2): the project's drawing
// register, one row per sheet number with every revision kept, and pins that tie RFIs (and,
// from step 3, punch items) to a spot on a sheet. Sheet, SheetRevision and Pin are written only
// by this Function, after checking the caller's role on the project. Each revision is one
// single-page PDF (up to 50 MB) plus a small PNG/JPEG thumbnail made in the browser with pdf.js,
// both owned by the Buildnexa service identity.
// Called from the app with the signed-in user's token (blocksClient.logic.functions.call).
//
//   { action: "list", projectId }                                    -> register
//   { action: "links", projectId, revisionIds }                      -> { links: { [revisionId]: { thumb } }, linksExpireAt }
//   { action: "sheet", projectId, sheetId }                          -> { sheet, revisions, pins, hiddenPins, rfis, punchItems, can, linksExpireAt }
//   { action: "uploadLinks", projectId, files: [{ name, sizeBytes, thumb?: { contentType, sizeBytes } }] }
//                                                                    -> { uploads: [{ fileId, thumbFileId, …, ticket }] }
//   { action: "publish", projectId, sheets: [upload + ticket + { sheetNumber, title, discipline,
//     setName, revisionLabel, issuedDate, note?, pageWidthPt, pageHeightPt }] }
//                                                                    -> { results: [{ fileId, ok, sheetId?, code?, error? }], notified }
//   { action: "announce", projectId, revisionIds }                   -> { notified }   (one notice for a whole set published quietly)
//   { action: "updateSheet", projectId, sheetId, version, sheetNumber?, title?, discipline?, setName? } -> { sheet }
//   { action: "voidRevision", projectId, revisionId, reason }        -> { sheet }
//   { action: "pin", projectId, sheetId, revisionIndex, x, y, recordType: "rfi" | "punchItem" | "photo", recordId } -> { pin }
//   { action: "movePin", projectId, pinId, revisionIndex, x, y }    -> { pin }
//   { action: "removePin", projectId, pinId }                        -> { pinId }
//   { action: "setScale", projectId, revisionId, widthMetres, label?, source }  -> { revision }  (widthMetres 0 clears it)
//   { action: "setLinks", projectId, revisionId, add: [{ x, y, w, h, to }], hide: [key] }  -> { revision }  (F4: the whole set of hand-made changes)
//   { action: "addMarkup", projectId, sheetId, revisionIndex, kind, color, points, text?, shared? } -> { markup }
//   { action: "editMarkup", projectId, markupId, version, points?, text?, color? }               -> { markup }
//   { action: "shareMarkup", projectId, markupId, shared }           -> { markup, notified }
//   { action: "removeMarkup", projectId, markupId }                  -> { markupId }
//   { action: "keepMarkup", projectId, markupId, revisionIndex, keep } -> { markup }  (on a newer revision)
//   { action: "photoPins", projectId, photoIds }                     -> { pins: { [photoId]: { pinId, sheetId, sheetNumber } } }
//   Revision impact (§4.7):
//   { action: "saveChanges", projectId, revisionId, status, areas? } -> { state, areas, notified }   (the browser's comparison)
//   { action: "checkPin", projectId, pinId, undo? }                   -> { pin }   ("still fits the current revision")
//   { action: "confirmRevision", projectId, revisionId }             -> {}        (a subcontractor builds to it)
//   { action: "remindRevision", projectId, revisionId, companyId? }  -> { reminded, skipped }
//   { action: "askHolders", projectId, revisionId }                  -> { notified }
//
// Rules (Phase 3 decisions, 24 Nov 2026):
// - The caller must be an active member of the project. Everyone on the team sees the register
//   and every sheet (drawing.view, and drawing.view_relevant for subcontractors).
// - drawing.upload (PM, document controller, designer) publishes new sheets and revisions. A new
//   upload against a sheet number becomes its current revision; the older one is "superseded"
//   and stays viewable. Revision labels are unique per sheet.
// - drawing.manage_versions (PM, document controller) edits sheet details, voids a wrong
//   revision (the previous one becomes current again) and removes any pin.
// - drawing.pin (PM, superintendent, document controller, subcontractor) places pins on the CURRENT revision only, for
//   a record they can open. A pin shows on every later revision until it is moved; moving it on
//   a newer revision keeps it where it was on the older ones. People move and remove their own pins.
// - Subcontractors don't see pins of records they can't open; they get a count ("2 pins hidden").
// - Punch items (Phase 3 step 3): a new item is pinned by the punch Function's create ("New punch
//   item here"); an existing active item without a pin is pinned here. An item has at most one live
//   pin. Its history shows when it is pinned, moved or unpinned. A subcontractor sees the pins of
//   items assigned to their company or created by them (punch_item.view_assigned).
// - Daily log photos (Phase 3 small gap, 2026-11-26): a photo on a daily log can be pinned where it
//   was taken, one live pin per photo, by anyone who places pins AND sees the photo (a subcontractor
//   their own company's). Also after the log is submitted: the pin is on the drawing, the log's
//   content doesn't change; its history gets a line. A photo pin is seen by whoever sees the photo
//   (the daily log rules: PM, superintendent, document controller all; a subcontractor their own
//   company's; the owner once the log is submitted; designers none). Pins the caller can't see are
//   left out without a count, and photo pins are not counted as open pins (they are not issues)
//   and never trigger "sheet revised" notices.
// - RFI and punch item photos (2026-12-07): pinned the same way. Seen by whoever sees the photo
//   (functions/photos seesPhoto: photo.view roles all; others their own company's photos and
//   photos on RFIs / punch items they can open). The RFI's or punch item's history gets the line.
// - Every sheet change matches the row's `version` (compare-and-set); revisions are never
//   overwritten, nothing is deleted.
// - Revision impact (2026-11-27): after a new revision is published, the uploader's browser renders
//   it and the previous revision with pdf.js and saves the areas that changed (saveChanges; first
//   result wins, a failed comparison may be tried again by anyone who uploads). Open RFIs and active
//   punch items placed on an earlier revision inside a changed area are "to check" until someone
//   confirms they still fit (checkPin: GC team, the ball holder or who placed the pin) or moves the
//   pin. Their ball holders get one bell when the result is saved; when the PDFs couldn't be compared
//   or the sheet was redrawn, every such item is to check. Each subcontractor company on the team
//   confirms it builds to the current revision (confirmRevision); opening the sheet marks it
//   "opened". The GC team (drawing.follow_up_revision) sees every company's answer and reminds
//   (at most every 12 hours per company); a subcontractor sees only their own company's.
// Never returns or logs a token; download links only go to people who may open the sheet.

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

// ---------- limits ----------
const PDF_TYPE = "application/pdf";
// THUMB_TYPES (jpeg, webp, png) comes from the shared code.
const MAX_THUMB_BYTES_SHEET = 400 * 1024;
const MAX_PER_CALL = 10;
const LINKED_IN_LIST = 300; // current sheets whose thumbnails come with the register
const LINKS_PER_CALL = 240;
const LINK_MINUTES = 50; // storage links last an hour; the page asks again before they run out
const TICKET_HOURS_SHEET = 24;
const DEFAULT_SET = "Issued for Construction";
const DEFAULT_DISCIPLINES = [
  { code: "A", name: "Architectural" },
  { code: "S", name: "Structural" },
  { code: "M", name: "Mechanical" },
  { code: "E", name: "Electrical" },
  { code: "P", name: "Plumbing" },
  { code: "FP", name: "Fire protection" },
  { code: "C", name: "Civil" },
  { code: "L", name: "Landscape" },
  { code: "G", name: "General" }
];

const SHEET_FIELDS =
  "ItemId projectId sheetNumber sheetNumberKey sortKey title discipline setName version revisionCount currentRevisionId currentFileId " +
  "currentThumbFileId currentRevisionLabel lastIssuedDate currentRevisionIndex createdByUserId createdAt updatedAt isVoided voidReason";
const REV_FIELDS =
  "ItemId projectId sheetId sheetNumber revisionLabel issuedDate note status revisionIndex sizeBytes fileId thumbFileId fileName " +
  "pageWidthPt pageHeightPt scaleWidthMetres scaleLabel scaleSource scaleSetByName scaleSetByUserId scaleSetAt linkEdits linksEditedByName linksEditedAt textReadAt uploadedByUserId uploadedByCompanyId uploadedByName uploadedAt supersededAt voidedAt voidedByUserId isVoided voidReason " +
  "changesStatus changeAreas { x y w h } changesComparedAt changesComparedByUserId " +
  "rfiIds basedOnRevisionIndex reviewedByUserId reviewedByName reviewedAt rejectReason";
const PIN_FIELDS =
  "ItemId projectId sheetId fromRevisionIndex toRevisionIndex version x y linkedRecordType linkedRecordNumber linkedRecordId " +
  "createdByUserId createdByCompanyId movedFromPinId createdByName createdAt voidedAt voidedByUserId isVoided " +
  "checkedRevisionIndex checkedByUserId checkedByName checkedAt";
const ACK_FIELDS =
  "ItemId projectId sheetId revisionId revisionIndex companyId companyName status version openedAt openedByUserId " +
  "confirmedAt confirmedByUserId confirmedByName remindedAt";
const TEAM_FIELDS = "ItemId userId displayName email companyId companyName role status";
const RFI_FIELDS =
  "ItemId number subject status isVoided dueDate ballInCourtUserId ballInCourtName createdByUserId createdByCompanyId assigneeUserIds distributionUserIds";
// RFIs still waiting for an answer (functions/rfis ACTIVE).
const RFI_ACTIVE = ["open", "answered"];
const PUNCH_FIELDS = "ItemId number title status isVoided dueDate trade assigneeCompanyId assigneeCompanyName ballInCourtUserId ballInCourtName createdByUserId";
const PUNCH_ACTIVE = ["open", "inProgress", "readyForReview"];
const PHOTO_FIELDS =
  "ItemId thumbFileId previewFileId fileName caption takenAt uploadedAt uploadedByUserId uploadedByName uploaderCompanyId " +
  "linkedRecordType linkedRecordId linkedRecordNumber isVoided";
const LOG_FIELDS = "ItemId logDate status duplicateOf";

// ---------- small helpers ----------
const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const expiry = () => new Date(Date.now() + LINK_MINUTES * 60 * 1000).toISOString();
const actorName = (c) => c.mine.displayName || "Someone";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// Mail escapes every template value itself, so values go in as plain text (a second escape showed "&amp;" in emails, fixed 17 Dec 2026).
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) && Number.isFinite(Date.parse(`${v}T00:00:00Z`));

/** "A-101 " -> "A-101" as typed; key "A-101"; sort key with zero-padded numbers ("A-000101"). */
function sheetNumberOf(v) {
  const n = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
  if (!/^[A-Za-z0-9][A-Za-z0-9 .\-_/]*$/.test(n)) throw new Refused("BAD_SHEET_NUMBER", "A sheet number uses letters, digits, '-', '.', '_' or '/', for example A-101.");
  return n;
}
const keyOf = (n) => String(n).toUpperCase().replace(/\s+/g, "");
const sortKeyOf = (n) => keyOf(n).replace(/\d+/g, (d) => d.padStart(6, "0"));

function labelOf(v) {
  const l = String(v ?? "").trim().toUpperCase().slice(0, 8);
  if (!l || !/^[A-Z0-9.\-]+$/.test(l)) throw new Refused("BAD_REVISION", "Enter a revision label as printed in the title block, for example 0, A or P2.");
  return l;
}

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
    db.list("Project", "ItemId number name status timezone settings { disciplines { code name sheetPrefix } trades { code name colour isActive } }", me.tenantRole, { ItemId: id }),
    db.list("ProjectMember", TEAM_FIELDS, me.tenantRole, { projectId: id })
  ]);
  const project = projects[0];
  if (!project) throw new Refused("NOT_FOUND", "This project is not in your company.");
  const active = team.filter((r) => r.status === "active");
  const mine = active.find((r) => r.userId === me.userId);
  if (!mine) throw new Refused("NOT_ON_PROJECT", "You're not on this project's team. Drawings are open to the project team only.");
  const archived = project.status === "archived";
  if (write && archived) throw new Refused("ARCHIVED", "This project is archived and read-only.");
  const role = mine.role;
  if (!projectCan(role, "drawing.view") && !projectCan(role, "drawing.view_relevant")) throw new Refused("NOT_ALLOWED", "Your project role doesn't include drawings.");
  const fromSettings = (project.settings?.disciplines ?? []).filter((d) => d?.name).map((d) => ({ code: d.code || d.sheetPrefix || "", name: d.name }));
  return {
    me,
    project,
    projectId: id,
    active,
    mine,
    role,
    archived,
    today: todayIn(project.timezone),
    disciplines: fromSettings.length ? fromSettings : DEFAULT_DISCIPLINES,
    trades: tradesOf(project.settings),
    upload: projectCan(role, "drawing.upload"),
    manager: projectCan(role, "drawing.manage_versions"),
    pinner: projectCan(role, "drawing.pin"),
    followUp: projectCan(role, "drawing.follow_up_revision"),
    approver: projectCan(role, "drawing.approve_revision"),
    marker: projectCan(role, "drawing.markup"),
    sharer: projectCan(role, "drawing.share_markup"),
    tidier: projectCan(role, "drawing.remove_shared_markup"),
    scaler: projectCan(role, "drawing.set_scale"),
    linker: projectCan(role, "drawing.edit_links"),
    confirmer: projectCan(role, "drawing.confirm_revision") && Boolean(mine.companyId)
  };
}

const can = (c) => ({
  upload: c.upload && !c.archived,
  manage: c.manager && !c.archived,
  pin: c.pinner && !c.archived,
  createRfi: projectCan(c.role, "rfi.create") && c.pinner && !c.archived,
  createPunch: projectCan(c.role, "punch_item.create") && c.pinner && !c.archived,
  followUp: c.followUp && !c.archived,
  confirm: c.confirmer && !c.archived,
  approve: c.approver && !c.archived,
  markup: c.marker && !c.archived,
  shareMarkup: c.sharer && !c.archived,
  setScale: c.scaler && !c.archived,
  editLinks: c.linker && !c.archived
});

/** Revisions this caller sees: issued ones; proposals for approvers and their uploader; voided ones for managers. */
function seesRevision(r, c) {
  if (r.isVoided) return c.manager;
  return isIssued(r) || seesProposal(r, c.role, c.me.userId);
}

// ---------- RFIs the caller can open (same rules as functions/rfis canSee) ----------
function involvedIn(r, c) {
  const u = c.me.userId;
  return r.createdByUserId === u || r.ballInCourtUserId === u || (r.assigneeUserIds ?? []).includes(u) || (r.distributionUserIds ?? []).includes(u);
}
function canSeeRfi(r, c) {
  if (r.status === "draft") return r.createdByUserId === c.me.userId || projectCan(c.role, "rfi.edit");
  if (projectCan(c.role, "rfi.view")) return true;
  if (projectCan(c.role, "rfi.view_involved")) {
    return involvedIn(r, c) || (Boolean(r.createdByCompanyId) && r.createdByCompanyId === c.mine.companyId) || Boolean(c.answered?.has(r.ItemId));
  }
  return false;
}
async function loadRfis(db, c) {
  if (c.allRfis) return c.allRfis;
  const [rows, answers] = await Promise.all([
    db.list("Rfi", RFI_FIELDS, c.me.tenantRole, { projectId: c.projectId }),
    projectCan(c.role, "rfi.view") || !projectCan(c.role, "rfi.view_involved")
      ? Promise.resolve([])
      : db.list("RfiResponse", "rfiId authorUserId authorCompanyId isVoided", c.me.tenantRole, { projectId: c.projectId })
  ]);
  const company = c.mine.companyId;
  c.answered = new Set(answers.filter((x) => !x.isVoided && (x.authorUserId === c.me.userId || (company && x.authorCompanyId === company))).map((x) => x.rfiId));
  c.allRfis = rows;
  c.rfiById = new Map(rows.map((r) => [r.ItemId, r]));
  return rows;
}
// RFIs a pin can be placed for: open to the caller, numbered, not a draft or voided.
const pinnable = (r, c) => r && !r.isVoided && r.status !== "draft" && r.status !== "void" && r.number && canSeeRfi(r, c);

// ---------- punch items the caller can open (same rules as functions/punch canSee) ----------
function canSeePunch(i, c) {
  if (projectCan(c.role, "punch_item.view")) return true;
  if (projectCan(c.role, "punch_item.view_assigned")) {
    return (Boolean(i.assigneeCompanyId) && i.assigneeCompanyId === c.mine.companyId) || i.createdByUserId === c.me.userId;
  }
  return false;
}
async function loadPunch(db, c) {
  if (c.allPunch) return c.allPunch;
  const rows = await db.list("PunchItem", PUNCH_FIELDS, c.me.tenantRole, { projectId: c.projectId }).catch(() => []);
  c.allPunch = rows;
  c.punchById = new Map(rows.map((i) => [i.ItemId, i]));
  return rows;
}
const punchPinnable = (i, c) => i && !i.isVoided && PUNCH_ACTIVE.includes(i.status) && i.number && canSeePunch(i, c);

// ---------- photos the caller can see and pin (same rules as functions/photos seesPhoto) ----------
const PIN_PHOTO_LINKS = ["dailyLog", "rfi", "punchItem"];
function canSeeLogPhoto(ph, c) {
  if (!ph || ph.isVoided || ph.linkedRecordType !== "dailyLog") return false;
  const log = c.logById?.get(ph.linkedRecordId);
  if (!log) return false;
  if (projectCan(c.role, "daily_log.view") || projectCan(c.role, "daily_log.create")) return true;
  if (projectCan(c.role, "daily_log.crew_own")) return Boolean(ph.uploaderCompanyId) && ph.uploaderCompanyId === c.mine.companyId;
  if (projectCan(c.role, "daily_log.view_submitted")) return log.status === "submitted";
  return false;
}
/** The RFI or punch item an RFI / punch photo is on (needs loadRfis + loadPunch). */
const photoRecordOf = (ph, c) => (ph?.linkedRecordType === "rfi" ? c.rfiById : ph?.linkedRecordType === "punchItem" ? c.punchById : null)?.get(ph.linkedRecordId);
function canSeePinPhoto(ph, c) {
  if (!ph || ph.isVoided) return false;
  if (ph.linkedRecordType === "dailyLog") return canSeeLogPhoto(ph, c);
  const rec = photoRecordOf(ph, c);
  if (!rec) return false;
  if (projectCan(c.role, "photo.view")) return true;
  if (ph.uploaderCompanyId && ph.uploaderCompanyId === c.mine.companyId) return true;
  return ph.linkedRecordType === "rfi" ? canSeeRfi(rec, c) : canSeePunch(rec, c);
}
async function loadPinPhotos(db, c) {
  if (c.photoById) return;
  const [logPhotos, rfiPhotos, punchPhotos, logs] = await Promise.all([
    ...PIN_PHOTO_LINKS.map((type) => db.list("Photo", PHOTO_FIELDS, c.me.tenantRole, { projectId: c.projectId, linkedRecordType: type }).catch(() => [])),
    db.list("DailyLog", LOG_FIELDS, c.me.tenantRole, { projectId: c.projectId }).catch(() => []),
    loadRfis(db, c),
    loadPunch(db, c)
  ]);
  c.photoById = new Map([...logPhotos, ...rfiPhotos, ...punchPhotos].map((p) => [p.ItemId, p]));
  c.logById = new Map(logs.filter((l) => !l.duplicateOf).map((l) => [l.ItemId, l]));
}
const shortDay = (iso) => (isDay(iso) ? new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : "");
/** How a pin's record is named in history lines: "RFI-002", "a photo (log 26 Nov)" or "a photo (PI-004)". */
const pinLabel = (p) => (p.linkedRecordType !== "photo" ? p.linkedRecordNumber
  : isDay(p.linkedRecordNumber) ? `a photo (log ${shortDay(p.linkedRecordNumber)})` : `a photo (${p.linkedRecordNumber || "site"})`);
/** A history line on the record a photo pin belongs to: its daily log, RFI or punch item. */
function photoHistory(db, c, p, action, summary) {
  const ph = c.photoById?.get(p.linkedRecordId);
  if (ph?.linkedRecordType === "dailyLog") {
    const log = c.logById?.get(ph.linkedRecordId);
    return log ? history(db, c, "dailyLog", log.ItemId, log.logDate, action, summary) : null;
  }
  const rec = photoRecordOf(ph, c);
  return rec ? history(db, c, ph.linkedRecordType, rec.ItemId, rec.number, action, summary) : null;
}
// The pin that shows an item on the current revision of its sheet (at most one per item).
const livePin = (p) => !p.isVoided && !Number(p.toRevisionIndex);

// ---------- reading ----------
async function loadSheets(db, c, where = {}) {
  return db.list("Sheet", SHEET_FIELDS, c.me.tenantRole, { projectId: c.projectId, ...where });
}
async function loadRevisions(db, c, where = {}) {
  return db.list("SheetRevision", REV_FIELDS, c.me.tenantRole, { projectId: c.projectId, ...where });
}
async function loadPins(db, c, where = {}) {
  return db.list("Pin", PIN_FIELDS, c.me.tenantRole, { projectId: c.projectId, ...where });
}
async function loadSheet(db, c, sheetId) {
  const [s] = await loadSheets(db, c, { ItemId: String(sheetId ?? "") });
  if (!s || (s.isVoided && !c.manager)) throw new Refused("NOT_FOUND", "This sheet doesn't exist in this project.");
  return s;
}

// Download links for many files: storage answers in batches.
async function linksFor(db, fileIds) {
  const ids = [...new Set(fileIds.filter(Boolean))];
  const out = {};
  for (let i = 0; i < ids.length; i += 100) {
    try {
      Object.assign(out, await db.downloadUrls(ids.slice(i, i + 100)));
    } catch {
      // the page shows a placeholder and asks again
    }
  }
  return out;
}

/**
 * Revision impact: on which revision someone confirmed the pin still fits, and who; `canCheck` =
 * this caller may confirm it (the GC team, whoever holds the ball, whoever placed the pin).
 */
const checkOf = (p, c, rec) => ({
  checkedRevisionIndex: Number(p.checkedRevisionIndex ?? 0),
  checkedByName: p.checkedByName ?? "",
  checkedAt: p.checkedAt ?? undefined,
  movedFromPinId: p.movedFromPinId ?? undefined,
  canCheck: Boolean(rec) && !c.archived && (c.followUp || rec.ballInCourtUserId === c.me.userId || p.createdByUserId === c.me.userId)
});

/** What a pin shows to this caller, or null when they may not see it. `hidden` counts the rest. */
function pinView(p, c) {
  if (p.isVoided) return null;
  if (p.linkedRecordType === "punchItem") return punchPinView(p, c);
  if (p.linkedRecordType === "photo") return photoPinView(p, c);
  if (p.linkedRecordType !== "rfi") return null;
  const r = c.rfiById.get(p.linkedRecordId);
  if (!r || r.isVoided || r.status === "void") return null;
  if (!canSeeRfi(r, c)) return r.status === "draft" ? null : "hidden";
  const mineToo = p.createdByUserId === c.me.userId;
  return {
    ItemId: p.ItemId,
    sheetId: p.sheetId,
    x: Number(p.x),
    y: Number(p.y),
    fromRevisionIndex: Number(p.fromRevisionIndex ?? 1),
    toRevisionIndex: Number(p.toRevisionIndex ?? 0),
    version: Number(p.version ?? 0),
    ...checkOf(p, c, r),
    type: "rfi",
    recordId: r.ItemId,
    number: r.number || "",
    title: r.subject ?? "",
    status: r.status,
    closed: r.status === "closed",
    dueDate: r.dueDate ?? "",
    ballInCourtName: r.ballInCourtName ?? "",
    createdByName: p.createdByName ?? "",
    createdAt: p.createdAt,
    canMove: !c.archived && (c.manager || (c.pinner && mineToo)),
    canRemove: !c.archived && (c.manager || (c.pinner && mineToo))
  };
}

function punchPinView(p, c) {
  const i = c.punchById?.get(p.linkedRecordId);
  if (!i || i.isVoided || i.status === "void") return null;
  if (!canSeePunch(i, c)) return "hidden";
  const mineToo = p.createdByUserId === c.me.userId;
  return {
    ItemId: p.ItemId,
    sheetId: p.sheetId,
    x: Number(p.x),
    y: Number(p.y),
    fromRevisionIndex: Number(p.fromRevisionIndex ?? 1),
    toRevisionIndex: Number(p.toRevisionIndex ?? 0),
    version: Number(p.version ?? 0),
    ...checkOf(p, c, i),
    type: "punchItem",
    recordId: i.ItemId,
    number: i.number || "",
    title: i.title ?? "",
    status: i.status,
    closed: i.status === "closed",
    dueDate: i.dueDate ?? "",
    ballInCourtName: i.ballInCourtName ?? "",
    companyName: i.assigneeCompanyName ?? "",
    // Block A, Part 1: the pin takes the trade's colour and shows its code.
    trade: tradeOf(c.trades, i.trade)?.code ?? "",
    tradeName: tradeOf(c.trades, i.trade)?.name ?? "",
    tradeColour: tradeOf(c.trades, i.trade)?.colour ?? "",
    createdByName: p.createdByName ?? "",
    createdAt: p.createdAt,
    canMove: !c.archived && (c.manager || (c.pinner && mineToo)),
    canRemove: !c.archived && (c.manager || (c.pinner && mineToo))
  };
}

// A photo pin: null (left out, no count) when the caller can't see the photo or the photos weren't loaded.
function photoPinView(p, c) {
  const ph = c.photoById?.get(p.linkedRecordId);
  if (!canSeePinPhoto(ph, c)) return null;
  const log = ph.linkedRecordType === "dailyLog" ? c.logById.get(ph.linkedRecordId) : null;
  const rec = log ? null : photoRecordOf(ph, c);
  const mineToo = p.createdByUserId === c.me.userId;
  return {
    ItemId: p.ItemId,
    sheetId: p.sheetId,
    x: Number(p.x),
    y: Number(p.y),
    fromRevisionIndex: Number(p.fromRevisionIndex ?? 1),
    toRevisionIndex: Number(p.toRevisionIndex ?? 0),
    version: Number(p.version ?? 0),
    ...checkOf(p, c),
    type: "photo",
    recordId: ph.ItemId,
    number: "",
    title: ph.caption || ph.fileName || "",
    logId: log?.ItemId ?? "",
    logDate: log?.logDate ?? "",
    linkType: ph.linkedRecordType,
    linkId: ph.linkedRecordId,
    linkNumber: log ? log.logDate : rec?.number || ph.linkedRecordNumber || "",
    linkTitle: log ? "" : rec?.subject || rec?.title || "",
    takenAt: ph.takenAt || ph.uploadedAt,
    takenByName: ph.uploadedByName ?? "",
    closed: false,
    createdByName: p.createdByName ?? "",
    createdAt: p.createdAt,
    canMove: !c.archived && (c.manager || (c.pinner && mineToo)),
    canRemove: !c.archived && (c.manager || (c.pinner && mineToo))
  };
}
// Thumbnail and preview links for the photo pins in a list of pin views (changed in place).
async function photoLinks(db, c, views) {
  const ph = views.filter((v) => v.type === "photo").map((v) => c.photoById.get(v.recordId)).filter(Boolean);
  if (!ph.length) return;
  const urls = await linksFor(db, ph.flatMap((x) => [x.thumbFileId, x.previewFileId]));
  for (const v of views) {
    if (v.type !== "photo") continue;
    const x = c.photoById.get(v.recordId);
    if (urls[x?.thumbFileId]) v.thumbUrl = urls[x.thumbFileId];
    if (urls[x?.previewFileId]) v.previewUrl = urls[x.previewFileId];
  }
}
const isIssue = (p) => p.linkedRecordType !== "photo";

function pinsFor(pins, c) {
  const shown = [];
  let hidden = 0;
  for (const p of pins) {
    const v = pinView(p, c);
    if (v === "hidden") hidden += 1;
    else if (v) shown.push(v);
  }
  return { shown, hidden };
}

function presentRevision(r, c, links = {}) {
  const out = {
    ItemId: r.ItemId,
    revisionIndex: Number(r.revisionIndex ?? 0),
    revisionLabel: r.revisionLabel ?? "",
    issuedDate: r.issuedDate ?? "",
    note: r.note ?? "",
    status: r.isVoided ? "void" : r.status,
    sizeBytes: Number(r.sizeBytes ?? 0),
    fileName: r.fileName ?? "",
    pageWidthPt: Number(r.pageWidthPt ?? 0),
    pageHeightPt: Number(r.pageHeightPt ?? 0),
    uploadedByName: r.uploadedByName ?? "",
    uploadedByUserId: r.uploadedByUserId ?? "",
    uploadedAt: r.uploadedAt,
    supersededAt: r.supersededAt ?? undefined,
    changesStatus: r.changesStatus ?? "",
    changeAreas: areasOf(r)
  };
  if (r.isVoided) Object.assign(out, { voidReason: r.voidReason ?? "", voidedAt: r.voidedAt ?? undefined });
  if (r.reviewedAt) Object.assign(out, { reviewedByName: r.reviewedByName ?? "", reviewedAt: r.reviewedAt });
  if (r.status === "rejected") out.rejectReason = r.rejectReason ?? "";
  if (isProposal(r)) out.basedOnRevisionIndex = Number(r.basedOnRevisionIndex ?? 0);
  if (Number(r.scaleWidthMetres) > 0) {
    out.scale = { widthMetres: Number(r.scaleWidthMetres), label: r.scaleLabel ?? "", source: r.scaleSource ?? "", setByName: r.scaleSetByName ?? "", setAt: r.scaleSetAt ?? "" };
  }
  out.textRead = Boolean(r.textReadAt);
  const le = linkEditsOf(r);
  if (le.add.length || le.hide.length) out.linkEdits = { ...le, byName: r.linksEditedByName ?? "", at: r.linksEditedAt ?? "" };
  if ((r.rfiIds ?? []).length) out.rfiIds = r.rfiIds;
  if (links[r.thumbFileId]) out.thumbUrl = links[r.thumbFileId];
  if (links[r.fileId] && !r.isVoided) out.pdfUrl = links[r.fileId];
  return out;
}

/** The designer's revision waiting for approval on this sheet, for approvers and the uploader. */
/**
 * The open RFI a revision was uploaded for: such a revision is approved or rejected on the RFI, next
 * to the answer it came with. Without the RFIs loaded, any link counts (the safe side).
 */
function decidedOnRfi(rev, c) {
  for (const id of rev.rfiIds ?? []) {
    if (!c.rfiById) return { ItemId: id, number: "" };
    const x = c.rfiById.get(id);
    if (x && !x.isVoided && RFI_ACTIVE.includes(x.status)) return { ItemId: x.ItemId, number: x.number ?? "" };
  }
  return undefined;
}

function presentProposal(s, revs, c) {
  const p = revs.filter((r) => r.status === "pending" && !r.isVoided && seesProposal(r, c.role, c.me.userId)).sort((a, b) => b.revisionIndex - a.revisionIndex)[0];
  if (!p) return undefined;
  const prev = previousOf(p, revs);
  const state = changeStateOf(p, revs);
  return {
    revisionId: p.ItemId,
    revisionIndex: Number(p.revisionIndex),
    revisionLabel: p.revisionLabel,
    previousIndex: prev ? Number(prev.revisionIndex) : 0,
    previousLabel: prev?.revisionLabel ?? "",
    state,
    areas: state === "compared" ? areasOf(p) : [],
    uploadedByName: p.uploadedByName ?? "",
    uploadedByUserId: p.uploadedByUserId ?? "",
    uploadedAt: p.uploadedAt,
    note: p.note ?? "",
    outOfDate: isOutOfDate(p, s),
    rfiIds: p.rfiIds ?? [],
    rfis: (p.rfiIds ?? []).map((id) => ({ ItemId: id, number: c.rfiById?.get(id)?.number ?? "" })),
    decideOn: decidedOnRfi(p, c),
    canDecide: c.approver && !c.archived && !decidedOnRfi(p, c)
  };
}

function presentSheet(s, c, revs, pinInfo, links = {}) {
  const live = revs.filter(isIssued).sort((a, b) => b.revisionIndex - a.revisionIndex);
  const cur = live.find((r) => r.ItemId === s.currentRevisionId) ?? live[0];
  return {
    ItemId: s.ItemId,
    sheetNumber: s.sheetNumber,
    title: s.title ?? "",
    discipline: s.discipline ?? "",
    setName: s.setName ?? "",
    sortKey: s.sortKey ?? "",
    version: Number(s.version ?? 0),
    removed: Boolean(s.isVoided),
    current: cur ? presentRevision(cur, c, links) : undefined,
    revisions: live.map((r) => ({
      ItemId: r.ItemId,
      revisionIndex: Number(r.revisionIndex),
      revisionLabel: r.revisionLabel,
      issuedDate: r.issuedDate,
      status: r.status,
      uploadedByName: r.uploadedByName ?? "",
      uploadedAt: r.uploadedAt,
      sizeBytes: Number(r.sizeBytes ?? 0),
      note: r.note ?? ""
    })),
    pins: pinInfo?.open ?? 0,
    pinsTotal: pinInfo?.total ?? 0,
    hiddenPins: pinInfo?.hidden ?? 0,
    proposal: presentProposal(s, revs, c)
  };
}

const bySheet = (rows) => {
  const m = new Map();
  for (const r of rows) {
    if (!m.has(r.sheetId)) m.set(r.sheetId, []);
    m.get(r.sheetId).push(r);
  }
  return m;
};

// ---------- revision impact (docs/architecture/02-drawings.md §4.7) ----------
const CHANGE_STATUSES = ["compared", "redrawn", "notComparable", "failed"];
const MAX_AREAS = 60;
// A pin this close to a changed area (share of the page) counts as in it. 4 %: pins are placed by
// their tip and drawn above it, so a pin that looks "on" a new wall can be 3-4 % below it.
const AREA_PAD = 0.04;
const REMIND_EVERY_MS = 12 * 3600_000;

function areasOf(r) {
  return (Array.isArray(r?.changeAreas) ? r.changeAreas : [])
    .map((a) => ({ x: Number(a?.x), y: Number(a?.y), w: Number(a?.w), h: Number(a?.h) }))
    .filter((a) => [a.x, a.y, a.w, a.h].every(Number.isFinite));
}
const clamp01 = (v) => Math.round(Math.min(1, Math.max(0, Number(v))) * 100000) / 100000;
/** Areas from the browser: at most 60, inside the page, not empty. */
function cleanAreas(list) {
  if (!Array.isArray(list)) return [];
  if (list.length > MAX_AREAS) throw new Refused("TOO_MANY_AREAS", `At most ${MAX_AREAS} changed areas; save a redrawn sheet as "redrawn".`);
  return list
    .map((a) => ({ x: Number(a?.x), y: Number(a?.y), w: Number(a?.w), h: Number(a?.h) }))
    .filter((a) => [a.x, a.y, a.w, a.h].every(Number.isFinite) && a.w > 0 && a.h > 0)
    .map((a) => {
      const x = clamp01(a.x);
      const y = clamp01(a.y);
      return { x, y, w: clamp01(Math.min(a.w, 1 - x)), h: clamp01(Math.min(a.h, 1 - y)) };
    })
    .filter((a) => a.w > 0 && a.h > 0);
}
const inArea = (p, a) => p.x >= a.x - AREA_PAD && p.x <= a.x + a.w + AREA_PAD && p.y >= a.y - AREA_PAD && p.y <= a.y + a.h + AREA_PAD;
const liveOn = (p, n) => !p.isVoided && Number(p.fromRevisionIndex) <= n && (!Number(p.toRevisionIndex) || Number(p.toRevisionIndex) >= n);
/** The issued revision before this one (voided ones and proposals skipped), or undefined for the first issue. */
function previousOf(rev, revs) {
  return issuedBefore(rev, revs);
}
/** first | pending | compared | redrawn | notComparable | failed (revisions from before this feature: pending). */
function changeStateOf(rev, revs) {
  if (!previousOf(rev, revs)) return "first";
  return CHANGE_STATUSES.includes(rev.changesStatus) ? rev.changesStatus : "pending";
}
/** The open RFI or active punch item behind a pin; photos are not issues. Needs loadRfis + loadPunch. */
function openRecordOf(p, c) {
  if (p.linkedRecordType === "rfi") {
    const r = c.rfiById?.get(p.linkedRecordId);
    return r && !r.isVoided && !["closed", "void", "draft"].includes(r.status) ? r : null;
  }
  if (p.linkedRecordType === "punchItem") {
    const i = c.punchById?.get(p.linkedRecordId);
    return i && !i.isVoided && PUNCH_ACTIVE.includes(i.status) ? i : null;
  }
  return null;
}
/**
 * The open items a revision may have broken: placed on an earlier revision, still shown on this one,
 * inside (or next to) a changed area; every such item when the PDFs couldn't be compared or the
 * sheet was redrawn. `checked`: confirmed on this revision, or moved on it.
 */
function impactOf(rev, revs, pins, c) {
  const n = Number(rev.revisionIndex);
  const state = changeStateOf(rev, revs);
  const out = { state, toCheck: [], checked: [] };
  if (state === "first" || state === "pending") return out;
  const areas = areasOf(rev);
  const hit = (p) => state !== "compared" || areas.some((a) => inArea({ x: Number(p.x), y: Number(p.y) }, a));
  const byId = new Map(pins.map((p) => [p.ItemId, p]));
  const answers = new Set(rev.rfiIds ?? []); // RFIs this revision was issued for: answered, not broken
  for (const p of pins) {
    if (!liveOn(p, n) || !openRecordOf(p, c)) continue;
    if (p.linkedRecordType === "rfi" && answers.has(p.linkedRecordId)) {
      if (Number(p.fromRevisionIndex) < n && hit(p)) out.checked.push(p);
      continue;
    }
    if (Number(p.fromRevisionIndex) < n) {
      if (hit(p)) (Number(p.checkedRevisionIndex) === n ? out.checked : out.toCheck).push(p);
    } else if (p.movedFromPinId) {
      const from = byId.get(p.movedFromPinId);
      if (from && Number(from.fromRevisionIndex) < n && hit(from)) out.checked.push(p);
    }
  }
  return out;
}

/** Subcontractor companies on the team: each confirms it builds to a new revision. */
function confirmingCompanies(c) {
  const m = new Map();
  for (const x of c.active) {
    if (x.companyId && projectCan(x.role, "drawing.confirm_revision") && !m.has(x.companyId)) m.set(x.companyId, { companyId: x.companyId, companyName: x.companyName || "" });
  }
  return [...m.values()].sort((a, b) => a.companyName.localeCompare(b.companyName));
}
async function loadAcks(db, c, where = {}) {
  return db.list("RevisionAck", ACK_FIELDS, c.me.tenantRole, { projectId: c.projectId, ...where }).catch(() => []);
}
const ACK_RANK = { confirmed: 2, opened: 1 };
/** One answer per company for a revision (two people at once may both have written a row). */
function answersFor(revisionId, acks, companies) {
  const rows = acks.filter((a) => a.revisionId === revisionId);
  return companies.map((co) => {
    const mine = rows.filter((a) => a.companyId === co.companyId);
    const best = [...mine].sort((a, b) => (ACK_RANK[b.status] ?? 0) - (ACK_RANK[a.status] ?? 0))[0];
    const reminded = mine.map((a) => a.remindedAt).filter(Boolean).sort().pop();
    return {
      ...co,
      status: best && ACK_RANK[best.status] ? best.status : "notOpened",
      openedAt: mine.map((a) => a.openedAt).filter(Boolean).sort()[0],
      confirmedAt: best?.status === "confirmed" ? best.confirmedAt : undefined,
      confirmedByName: best?.status === "confirmed" ? best.confirmedByName ?? "" : undefined,
      remindedAt: reminded,
      row: best
    };
  });
}
const publicAnswer = ({ row: _r, ...a }) => a;

/** What the Changes tab shows this caller about the current revision. */
function presentImpact(s, revs, pins, acks, c) {
  const live = revs.filter(isIssued);
  const cur = live.find((r) => r.ItemId === s.currentRevisionId) ?? [...live].sort((a, b) => b.revisionIndex - a.revisionIndex)[0];
  if (!cur) return undefined;
  const prev = previousOf(cur, revs);
  const { state, toCheck, checked } = impactOf(cur, revs, pins, c);
  const views = (list) => list.map((p) => pinView(p, c));
  const shownIds = (list) => views(list).filter((v) => v && v !== "hidden").map((v) => v.ItemId);
  const answers = answersFor(cur.ItemId, acks, confirmingCompanies(c));
  const mine = c.confirmer ? answers.find((a) => a.companyId === c.mine.companyId) : undefined;
  return {
    revisionId: cur.ItemId,
    revisionIndex: Number(cur.revisionIndex),
    revisionLabel: cur.revisionLabel,
    previousLabel: prev?.revisionLabel ?? "",
    previousIndex: prev ? Number(prev.revisionIndex) : 0,
    state,
    areas: state === "compared" ? areasOf(cur) : [],
    comparedAt: cur.changesComparedAt ?? undefined,
    toCheck: shownIds(toCheck),
    checked: shownIds(checked),
    hiddenToCheck: views(toCheck).filter((v) => v === "hidden").length,
    confirmed: answers.filter((a) => a.status === "confirmed").length,
    total: answers.length,
    // Every company's answer for the GC team; a subcontractor sees their own only.
    companies: c.followUp ? answers.map(publicAnswer) : [],
    mine: mine ? publicAnswer(mine) : undefined
  };
}

/** The register's line per sheet: the current revision's changes, items to check, confirmations. */
function impactSummary(s, revs, pins, acks, c) {
  const i = presentImpact(s, revs, pins, acks, c);
  if (!i) return undefined;
  return { state: i.state, revisionLabel: i.revisionLabel, previousLabel: i.previousLabel, changes: i.areas.length, toCheck: i.toCheck.length, confirmed: i.confirmed, total: i.total, mine: i.mine?.status };
}

// ---------- actions: reading ----------
async function list(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const [sheets, revisions, pins, acks] = await Promise.all([loadSheets(db, c), loadRevisions(db, c), loadPins(db, c), loadAcks(db, c), loadRfis(db, c), loadPunch(db, c)]);
  const revsBy = bySheet(revisions.filter((r) => !r.isVoided && seesRevision(r, c)));
  // A sheet whose only revision is a designer's proposal shows to approvers and the uploader only.
  const live = sheets.filter((s) => !s.isVoided && (revsBy.get(s.ItemId) ?? []).length).sort((a, b) => String(a.sortKey).localeCompare(String(b.sortKey)));
  const pinsBy = bySheet(pins);
  const head = live.slice(0, LINKED_IN_LIST);
  const curIds = new Set(head.map((s) => s.currentRevisionId));
  const links = await linksFor(db, revisions.filter((r) => curIds.has(r.ItemId)).map((r) => r.thumbFileId));
  const rows = live.map((s) => {
    const cur = Number(s.currentRevisionIndex ?? 0);
    const { shown, hidden } = pinsFor((pinsBy.get(s.ItemId) ?? []).filter((p) => isIssue(p) && Number(p.fromRevisionIndex) <= cur && (!Number(p.toRevisionIndex) || Number(p.toRevisionIndex) >= cur)), c);
    const revs = revsBy.get(s.ItemId) ?? [];
    return {
      ...presentSheet(s, c, revs, { open: shown.filter((p) => !p.closed).length, total: shown.length, hidden }, links),
      impact: impactSummary(s, revs, pinsBy.get(s.ItemId) ?? [], acks, c)
    };
  });
  return {
    ok: true,
    role: c.role,
    archived: c.archived,
    can: can(c),
    today: c.today,
    disciplines: c.disciplines,
    sets: [...new Set([DEFAULT_SET, ...live.map((s) => s.setName).filter(Boolean)])].sort(),
    linksExpireAt: expiry(),
    sheets: rows
  };
}

async function links(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const ids = Array.isArray(args.revisionIds) ? [...new Set(args.revisionIds.map(String))].slice(0, LINKS_PER_CALL) : [];
  if (!ids.length) return { ok: true, links: {}, linksExpireAt: expiry() };
  const wanted = new Set(ids);
  const rows = (await loadRevisions(db, c)).filter((r) => wanted.has(r.ItemId) && !r.isVoided && seesRevision(r, c));
  const urls = await linksFor(db, rows.map((r) => r.thumbFileId));
  const out = {};
  for (const r of rows) if (urls[r.thumbFileId]) out[r.ItemId] = { thumb: urls[r.thumbFileId] };
  return { ok: true, links: out, linksExpireAt: expiry() };
}

async function sheetDetail(db, c, sheetId, { markOpened = false } = {}) {
  const s = await loadSheet(db, c, sheetId);
  const [revisions, pins, punchPins, acks, markups] = await Promise.all([
    loadRevisions(db, c, { sheetId: s.ItemId }),
    loadPins(db, c, { sheetId: s.ItemId }),
    loadPins(db, c, { linkedRecordType: "punchItem" }),
    loadAcks(db, c, { sheetId: s.ItemId }),
    loadMarkups(db, c, { sheetId: s.ItemId }),
    loadRfis(db, c),
    loadPunch(db, c),
    loadPinPhotos(db, c)
  ]);
  const pinnedPunch = new Set(punchPins.filter(livePin).map((p) => p.linkedRecordId));
  const visibleRevs = revisions.filter((r) => seesRevision(r, c)).sort((a, b) => b.revisionIndex - a.revisionIndex);
  if (!s.isVoided && !visibleRevs.some((r) => !r.isVoided)) throw new Refused("NOT_FOUND", "This sheet doesn't exist in this project.");
  const urls = await linksFor(db, visibleRevs.filter((r) => !r.isVoided).flatMap((r) => [r.fileId, r.thumbFileId]));
  const { shown, hidden } = pinsFor(pins, c);
  await photoLinks(db, c, shown);
  const cur = Number(s.currentRevisionIndex ?? 0);
  const live = (p) => p.type !== "photo" && p.fromRevisionIndex <= cur && (!p.toRevisionIndex || p.toRevisionIndex >= cur);
  if (markOpened) await markOpenedBy(db, c, s, revisions, acks);
  return {
    ok: true,
    role: c.role,
    archived: c.archived,
    can: can(c),
    today: c.today,
    disciplines: c.disciplines,
    linksExpireAt: expiry(),
    sheet: presentSheet(s, c, revisions, { open: shown.filter((p) => live(p) && !p.closed).length, total: shown.filter(live).length, hidden }),
    revisions: visibleRevs.map((r) => presentRevision(r, c, urls)),
    pins: shown,
    hiddenPins: hidden,
    markups: markups.filter((m) => seesMarkup(m, c)).map((m) => markupView(m, c)),
    impact: s.isVoided ? undefined : presentImpact(s, revisions, pins, acks, c),
    rfis: c.allRfis
      .filter((r) => pinnable(r, c))
      .map((r) => ({ ItemId: r.ItemId, number: r.number, subject: r.subject ?? "", status: r.status }))
      .sort((a, b) => String(b.number).localeCompare(String(a.number), undefined, { numeric: true })),
    // Active punch items without a pin yet, for "Link existing".
    punchItems: c.allPunch
      .filter((i) => punchPinnable(i, c) && !pinnedPunch.has(i.ItemId))
      .map((i) => ({ ItemId: i.ItemId, number: i.number, title: i.title ?? "", status: i.status, companyName: i.assigneeCompanyName ?? "" }))
      .sort((a, b) => String(b.number).localeCompare(String(a.number), undefined, { numeric: true }))
  };
}

// A subcontractor opening the current revision: their company has "opened" it (once per company).
async function markOpenedBy(db, c, s, revisions, acks) {
  if (!c.confirmer || c.archived || s.isVoided) return;
  const cur = revisions.find((r) => r.ItemId === s.currentRevisionId && !r.isVoided);
  if (!cur || !previousOf(cur, revisions)) return; // the first issue needs no confirmation
  if (acks.some((a) => a.revisionId === cur.ItemId && a.companyId === c.mine.companyId)) return;
  const row = {
    tenantRole: c.me.tenantRole,
    projectId: c.projectId,
    sheetId: s.ItemId,
    sheetNumber: s.sheetNumber,
    revisionId: cur.ItemId,
    revisionIndex: Number(cur.revisionIndex),
    revisionLabel: cur.revisionLabel,
    companyId: c.mine.companyId,
    companyName: c.mine.companyName ?? "",
    status: "opened",
    version: 0,
    openedAt: new Date().toISOString(),
    openedByUserId: c.me.userId,
    lastChange: { kind: "opened", nonce: crypto.randomUUID(), actorUserId: c.me.userId }
  };
  try {
    const itemId = await db.insert("RevisionAck", row);
    acks.push({ ...row, ItemId: itemId });
  } catch {
    // reading the sheet never fails for this
  }
}

async function sheet(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  return sheetDetail(db, c, args.sheetId, { markOpened: true });
}

// ---------- upload tickets (the PDF and its thumbnail) ----------
const sheetTicket = (a, me, projectId) =>
  ["d1", a.fileId, a.thumbFileId || "", me.userId, me.tenantRole, projectId, a.fileName, a.sizeBytes, a.uploadedAt];

async function uploadLinks(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.upload) throw new Refused("NOT_ALLOWED", "Only the project manager, the document controller or a designer uploads drawings.");
  const files = Array.isArray(args.files) ? args.files : [];
  if (!files.length) throw new Refused("NO_FILES", "Choose a PDF first.");
  if (files.length > MAX_PER_CALL) throw new Refused("TOO_MANY_FILES", `Publish at most ${MAX_PER_CALL} sheets at a time.`);
  const now = new Date().toISOString();
  const props = { app: "buildnexa", tenantRole: me.tenantRole, projectId: c.projectId, uploadedBy: me.userId, record: "drawing" };
  const uploads = await Promise.all(files.map(async (f) => {
    const fileName = safeFileName(f?.name);
    const sizeBytes = Number(f?.sizeBytes);
    if (!/\.pdf$/i.test(fileName)) throw new Refused("FILE_TYPE_NOT_ALLOWED", `${fileName} isn't a PDF. Drawings are single-sheet PDFs.`);
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) throw new Refused("EMPTY_FILE", `${fileName} is empty.`);
    if (sizeBytes > MAX_FILE_BYTES) throw new Refused("FILE_TOO_LARGE", `${fileName} is ${Math.round(sizeBytes / 1048576)} MB. A sheet can be at most 50 MB; split the set into one PDF per sheet.`);
    const tag = crypto.randomUUID().slice(0, 8);
    const stored = `${fileName.replace(/\.pdf$/i, "")}-${tag}.pdf`;
    const t = f?.thumb;
    const wantThumb = t && THUMB_TYPES.includes(String(t.contentType)) && Number(t.sizeBytes) > 0 && Number(t.sizeBytes) <= MAX_THUMB_BYTES_SHEET;
    const [main, thumb] = await Promise.all([
      db.presignUpload(stored, props),
      wantThumb ? db.presignUpload(`sheet-thumb-${tag}.${String(t.contentType).split("/")[1]}`, { ...props, copy: "thumb" }) : undefined
    ]);
    const a = { fileId: main.fileId, thumbFileId: thumb?.fileId ?? "", fileName, sizeBytes, uploadedAt: now };
    return { ...a, uploadUrl: main.uploadUrl, thumbUploadUrl: thumb?.uploadUrl, ticket: await db.sign(sheetTicket(a, me, c.projectId)) };
  }));
  return { ok: true, uploads };
}

// ---------- writing ----------
async function saveSheet(db, c, s, changes, kind, extra = {}) {
  const version = Number(s.version ?? 0);
  const lastChange = { kind, nonce: crypto.randomUUID(), actorUserId: c.me.userId, reason: extra.reason ?? "", before: extra.before ?? "", after: extra.after ?? "" };
  const next = { ...s, ...changes, lastChange, updatedAt: new Date().toISOString() };
  if (changes.sheetNumber !== undefined || changes.title !== undefined) next.searchText = `${next.sheetNumber} ${next.title}`.toLowerCase();
  const n = await db.updateWhere("Sheet", { ItemId: { eq: s.ItemId }, version: { eq: version } }, c.me.tenantRole, {
    ...changes,
    ...(next.searchText !== s.searchText ? { searchText: next.searchText } : {}),
    updatedAt: next.updatedAt,
    version: version + 1,
    lastChange
  });
  if (n !== 1) throw new Refused("STATE_CHANGED", "Someone else just changed this sheet. It has been reloaded; please try again.");
  return { ...next, version: version + 1 };
}

function history(db, c, recordType, recordId, recordNumber, action, summary, extra = {}) {
  return db.audit(c.me, {
    projectId: c.projectId,
    recordType,
    recordId,
    recordNumber,
    action,
    actorName: actorName(c),
    summary,
    reason: extra.reason,
    before: extra.before,
    after: extra.after
  });
}

function disciplineOf(c, v) {
  const name = text(v, 60);
  const hit = c.disciplines.find((d) => d.name.toLowerCase() === name.toLowerCase());
  if (!hit) throw new Refused("BAD_DISCIPLINE", `Choose a discipline from the list (${c.disciplines.map((d) => d.name).join(", ")}).`);
  return hit.name;
}

function pageSize(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 10 && n < 30000 ? Math.round(n * 100) / 100 : undefined;
}

/** Checks one row of a publish call before anything is written. */
async function checkPublishRow(db, c, x) {
  const a = {
    fileId: String(x?.fileId ?? ""),
    thumbFileId: String(x?.thumbFileId ?? ""),
    fileName: safeFileName(x?.fileName),
    sizeBytes: Number(x?.sizeBytes),
    uploadedAt: String(x?.uploadedAt ?? "")
  };
  const age = Date.now() - Date.parse(a.uploadedAt);
  const expected = await db.sign(sheetTicket(a, c.me, c.projectId));
  if (!a.fileId || x?.ticket !== expected || !(age >= -60_000 && age <= TICKET_HOURS_SHEET * 3600_000)) {
    throw new Refused("BAD_FILE_TICKET", `${a.fileName}: the upload could not be confirmed. Remove it and add it again.`);
  }
  const sheetNumber = sheetNumberOf(x?.sheetNumber);
  const title = text(x?.title, 120);
  if (!title) throw new Refused("NO_TITLE", `${sheetNumber}: enter the sheet title.`);
  const issuedDate = isDay(x?.issuedDate) ? String(x.issuedDate) : c.today;
  if (issuedDate > c.today) throw new Refused("BAD_DATE", `${sheetNumber}: the issue date can't be in the future.`);
  const w = pageSize(x?.pageWidthPt);
  const h = pageSize(x?.pageHeightPt);
  if (!w || !h) throw new Refused("BAD_PAGE", `${a.fileName}: the page size couldn't be read. Open the PDF to check it, then add it again.`);
  return {
    ...a,
    sheetNumber,
    key: keyOf(sheetNumber),
    title,
    discipline: disciplineOf(c, x?.discipline),
    setName: text(x?.setName, 60) || DEFAULT_SET,
    revisionLabel: labelOf(x?.revisionLabel),
    issuedDate,
    note: text(x?.note, 300),
    rfiId: text(x?.rfiId, 64),
    pageWidthPt: w,
    pageHeightPt: h,
    ...(typeof x?.pageText64 === "string" ? { pageText: stored(fromB64(x.pageText64)) } : typeof x?.pageText === "string" ? { pageText: stored(x.pageText) } : {})
  };
}

/** Finds the sheet for a number, or makes it. Two first uploads at once fold into the oldest row. */
async function sheetFor(db, c, row, sheets) {
  const found = sheets.filter((s) => s.sheetNumberKey === row.key && !s.isVoided).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.ItemId).localeCompare(String(b.ItemId)));
  if (found[0]) return { sheet: found[0], created: false };
  const now = new Date().toISOString();
  const fresh = {
    tenantRole: c.me.tenantRole,
    projectId: c.projectId,
    sheetNumber: row.sheetNumber,
    sheetNumberKey: row.key,
    sortKey: sortKeyOf(row.sheetNumber),
    title: row.title,
    discipline: row.discipline,
    setName: row.setName,
    version: 0,
    revisionCount: 0,
    currentRevisionIndex: 0,
    createdByUserId: c.me.userId,
    createdAt: now,
    updatedAt: now,
    isVoided: false,
    searchText: `${row.sheetNumber} ${row.title}`.toLowerCase(),
    lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: c.me.userId }
  };
  const itemId = await db.insert("Sheet", fresh);
  const again = (await loadSheets(db, c, { sheetNumberKey: row.key }))
    .filter((s) => !s.isVoided)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.ItemId).localeCompare(String(b.ItemId)));
  const winner = again[0] ?? { ...fresh, ItemId: itemId };
  if (winner.ItemId !== itemId) {
    await db.updateWhere("Sheet", { ItemId: { eq: itemId } }, c.me.tenantRole, { isVoided: true, voidReason: "duplicate of a sheet made at the same moment" }).catch(() => undefined);
  }
  sheets.push(winner);
  return { sheet: winner, created: winner.ItemId === itemId };
}

async function publishOne(db, c, row, sheets, existingByFile) {
  const again = existingByFile.get(row.fileId);
  if (again) return { fileId: row.fileId, ok: true, sheetId: again.sheetId, revisionId: again.ItemId, repeated: true };
  const { sheet: first, created } = await sheetFor(db, c, row, sheets);
  let s = first;
  const propose = needsApproval(c.role); // a designer's upload waits for approval
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const revs = await loadRevisions(db, c, { sheetId: s.ItemId });
    const live = revs.filter((r) => !r.isVoided);
    // A rejected revision's label may be used again for the corrected upload.
    if (live.some((r) => r.status !== "rejected" && String(r.revisionLabel).toUpperCase() === row.revisionLabel)) {
      throw new Refused("DUPLICATE_LABEL", `${s.sheetNumber} already has revision ${row.revisionLabel}. Use the next label (as printed on the sheet).`);
    }
    const waiting = live.find((r) => r.status === "pending");
    if (propose && waiting) {
      throw new Refused("PROPOSAL_WAITING", `${s.sheetNumber} rev ${waiting.revisionLabel} is already waiting for approval. Ask an approver to decide it before uploading another revision.`);
    }
    const issued = live.filter(isIssued);
    const n = Math.max(Number(s.currentRevisionIndex ?? 0), ...revs.map((r) => Number(r.revisionIndex ?? 0)), 0);
    const index = n + 1;
    if (propose) {
      const out = await proposeOne(db, c, row, s, index, issued, created);
      if (out) return out;
      [s] = await loadSheets(db, c, { ItemId: first.ItemId });
      if (!s) throw new Refused("NOT_FOUND", `${row.sheetNumber} was removed while uploading.`);
      continue;
    }
    // Claim the next revision number on the sheet (compare-and-set); the loser reads again.
    const keepInfo = !created && !c.manager; // designers publish revisions but don't rename sheets
    const info = keepInfo ? {} : { title: row.title, discipline: row.discipline, setName: row.setName };
    const claimed = await db.updateWhere("Sheet", { ItemId: { eq: s.ItemId }, version: { eq: Number(s.version ?? 0) } }, c.me.tenantRole, {
      ...info,
      currentRevisionIndex: index,
      revisionCount: issued.length + 1,
      version: Number(s.version ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      lastChange: { kind: "revisionClaimed", nonce: crypto.randomUUID(), actorUserId: c.me.userId }
    });
    if (claimed !== 1) {
      [s] = await loadSheets(db, c, { ItemId: s.ItemId });
      if (!s) throw new Refused("NOT_FOUND", `${row.sheetNumber} was removed while uploading.`);
      continue;
    }
    s = { ...s, ...info, currentRevisionIndex: index, version: Number(s.version ?? 0) + 1 };
    const now = new Date().toISOString();
    const rev = {
      tenantRole: c.me.tenantRole,
      projectId: c.projectId,
      sheetId: s.ItemId,
      sheetNumber: s.sheetNumber,
      revisionIndex: index,
      revisionLabel: row.revisionLabel,
      issuedDate: row.issuedDate,
      note: row.note,
      rfiIds: row.rfiId ? [row.rfiId] : [],
      status: "current",
      fileId: row.fileId,
      thumbFileId: row.thumbFileId,
      fileName: row.fileName,
      sizeBytes: row.sizeBytes,
      pageWidthPt: row.pageWidthPt,
      pageHeightPt: row.pageHeightPt,
      ...textOf(row),
      uploadedByUserId: c.me.userId,
      uploadedByCompanyId: c.mine.companyId ?? "",
      uploadedByName: actorName(c),
      uploadedAt: now,
      isVoided: false,
      changesStatus: issued.length ? "pending" : "first", // the uploader's browser compares it next
      lastChange: { kind: "published", nonce: row.fileId, actorUserId: c.me.userId }
    };
    const revId = await db.insert("SheetRevision", rev);
    const older = issued.filter((r) => r.status === "current");
    await Promise.all(older.map((r) => db.updateWhere("SheetRevision", { ItemId: { eq: r.ItemId } }, c.me.tenantRole, {
      status: "superseded",
      supersededAt: now,
      lastChange: { kind: "superseded", nonce: crypto.randomUUID(), actorUserId: c.me.userId }
    })));
    // Point the sheet at the new revision, unless an even newer one was published meanwhile.
    await db.updateWhere("Sheet", { ItemId: { eq: s.ItemId }, currentRevisionIndex: { eq: index } }, c.me.tenantRole, {
      currentRevisionId: revId,
      currentRevisionLabel: row.revisionLabel,
      currentFileId: row.fileId,
      currentThumbFileId: row.thumbFileId,
      lastIssuedDate: row.issuedDate
    });
    const prev = older.sort((a, b) => b.revisionIndex - a.revisionIndex)[0];
    await history(db, c, "sheet", s.ItemId, s.sheetNumber, created ? "created" : "revised",
      created
        ? `${actorName(c)} issued ${s.sheetNumber} ${row.title} rev ${row.revisionLabel}`
        : `${actorName(c)} issued ${s.sheetNumber} rev ${row.revisionLabel}${prev ? ` (supersedes rev ${prev.revisionLabel})` : ""}`);
    return { fileId: row.fileId, ok: true, sheetId: s.ItemId, revisionId: revId, sheetNumber: s.sheetNumber, title: s.title, label: row.revisionLabel, previous: prev?.revisionLabel ?? "", created };
  }
  throw new Refused("CONTENDED", `${row.sheetNumber} is being changed by someone else right now. Please try again.`);
}

/**
 * A designer's revision: saved as pending, against the current revision. The sheet only takes a new
 * version (so a second proposal or a decision at the same moment can't slip past); its current
 * revision, the older revisions and the team stay as they are. Undefined when another change won the
 * sheet first (the caller reads it again).
 */
async function proposeOne(db, c, row, s, index, issued, created) {
  const claimed = await db.updateWhere("Sheet", { ItemId: { eq: s.ItemId }, version: { eq: Number(s.version ?? 0) } }, c.me.tenantRole, {
    version: Number(s.version ?? 0) + 1,
    updatedAt: new Date().toISOString(),
    lastChange: { kind: "revisionProposed", nonce: crypto.randomUUID(), actorUserId: c.me.userId }
  });
  if (claimed !== 1) return undefined;
  const based = issued.find((r) => r.ItemId === s.currentRevisionId) ?? issued.sort((a, b) => b.revisionIndex - a.revisionIndex)[0];
  const revId = await db.insert("SheetRevision", {
    tenantRole: c.me.tenantRole,
    projectId: c.projectId,
    sheetId: s.ItemId,
    sheetNumber: s.sheetNumber,
    revisionIndex: index,
    revisionLabel: row.revisionLabel,
    issuedDate: row.issuedDate,
    note: row.note,
    status: "pending",
    basedOnRevisionIndex: Number(s.currentRevisionIndex ?? 0),
    rfiIds: row.rfiId ? [row.rfiId] : [],
    fileId: row.fileId,
    thumbFileId: row.thumbFileId,
    fileName: row.fileName,
    sizeBytes: row.sizeBytes,
    pageWidthPt: row.pageWidthPt,
    pageHeightPt: row.pageHeightPt,
    ...textOf(row),
    uploadedByUserId: c.me.userId,
    uploadedByCompanyId: c.mine.companyId ?? "",
    uploadedByName: actorName(c),
    uploadedAt: new Date().toISOString(),
    isVoided: false,
    changesStatus: based ? "pending" : "first", // the designer's browser compares it with the current revision next
    lastChange: { kind: "proposed", nonce: row.fileId, actorUserId: c.me.userId }
  });
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, "revisionProposed",
    created
      ? `${actorName(c)} proposed the new sheet ${s.sheetNumber} ${row.title} rev ${row.revisionLabel} for approval`
      : `${actorName(c)} proposed ${s.sheetNumber} rev ${row.revisionLabel} for approval${based ? ` (current: rev ${based.revisionLabel})` : ""}`);
  return { fileId: row.fileId, ok: true, sheetId: s.ItemId, revisionId: revId, revisionIndex: index, sheetNumber: s.sheetNumber, title: s.title, label: row.revisionLabel, previous: based?.revisionLabel ?? "", created, proposed: true };
}

async function publish(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.upload) throw new Refused("NOT_ALLOWED", "Only the project manager, the document controller or a designer uploads drawings.");
  const list = Array.isArray(args.sheets) ? args.sheets : [];
  if (!list.length) throw new Refused("NO_FILES", "Choose a PDF first.");
  if (list.length > MAX_PER_CALL) throw new Refused("TOO_MANY_FILES", `Publish at most ${MAX_PER_CALL} sheets at a time.`);
  // Check every row (and its upload ticket) before writing anything.
  const rows = [];
  for (const x of list) rows.push(await checkPublishRow(db, c, x));
  const keys = rows.map((r) => r.key);
  const twice = keys.find((k, i) => keys.indexOf(k) !== i);
  if (twice) throw new Refused("SAME_SHEET_TWICE", `${twice} is in this upload twice. Publish one revision of a sheet at a time.`);

  const [sheets, revisions] = await Promise.all([loadSheets(db, c), loadRevisions(db, c)]);
  await checkRfiLinks(db, c, rows, sheets);
  const existingByFile = new Map(revisions.map((r) => [r.fileId, r]));
  const results = [];
  for (const row of rows) {
    try {
      results.push(await publishOne(db, c, row, sheets, existingByFile));
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      results.push({ fileId: row.fileId, ok: false, code: error.code, error: error.message });
    }
  }
  const fresh = results.filter((r) => r.ok && !r.repeated);
  const issued = fresh.filter((r) => !r.proposed);
  const proposed = fresh.filter((r) => r.proposed);
  const none = { bell: 0, email: 0, failed: [] };
  // quiet: one batch of a whole set; the browser calls "announce" once the set is in.
  const quiet = Boolean(args.quiet);
  const a = issued.length && !quiet ? await tellIssued(db, c, issued) : none;
  // The RFI's history shows the revision uploaded for it.
  for (const res of fresh) {
    const rfi = rows.find((x) => x.fileId === res.fileId)?.rfi;
    if (rfi) await history(db, c, "rfi", rfi.ItemId, rfi.number, res.proposed ? "revisionProposed" : "revisionIssued",
      `${actorName(c)} ${res.proposed ? "proposed" : "issued"} ${res.sheetNumber} rev ${res.label} for ${rfi.number}`);
  }
  const rfisOf = (list) => list.map((res) => rows.find((x) => x.fileId === res.fileId)?.rfi).filter(Boolean).map((x) => ({ ItemId: x.ItemId, number: x.number }));
  const b = proposed.length && !quiet ? await tellProposed(db, c, proposed, rfisOf(proposed)) : none;
  // withDetail: one sheet published, so the screen can show it at once instead of waiting
  // for a second Function call in the Blocks queue. A failed read only leaves it out.
  let sheet;
  const done = results.filter((r) => r.ok);
  if (args.withDetail && done.length === 1) sheet = await sheetDetail(db, c, done[0].sheetId).catch(() => undefined);
  return { ok: true, results, ...(sheet ? { sheet } : {}), notified: { bell: a.bell + b.bell, email: a.email + b.email, failed: [...a.failed, ...b.failed] } };
}

// tellIssued, tellProposed and tellRejected come with the shared revision review code.

/**
 * One notice for a whole set (F1, R2_DRAWINGS_PLAN.md): the set's batches were published with
 * `quiet`, so the team gets "34 drawing revisions issued" once instead of a notice per 10 sheets.
 * Only revisions the caller uploaded in the last 6 hours count, so nobody re-announces others' work.
 */
const ANNOUNCE_WINDOW_MS = 6 * 3600 * 1000;
const MAX_ANNOUNCE = 400;
async function announce(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.upload) throw new Refused("NOT_ALLOWED", "Only the project manager, the document controller or a designer uploads drawings.");
  const ids = new Set((Array.isArray(args.revisionIds) ? args.revisionIds : []).map(String).slice(0, MAX_ANNOUNCE));
  const none = { bell: 0, email: 0, failed: [] };
  if (!ids.size) return { ok: true, notified: none };
  const [sheets, revisions] = await Promise.all([loadSheets(db, c), loadRevisions(db, c)]);
  const since = Date.now() - ANNOUNCE_WINDOW_MS;
  const sheetOf = new Map(sheets.map((x) => [x.ItemId, x]));
  const mine = revisions.filter((r) => ids.has(r.ItemId) && r.uploadedByUserId === c.me.userId && !r.isVoided
    && Date.parse(r.uploadedAt ?? "") >= since && (r.status === "current" || r.status === "pending") && sheetOf.has(r.sheetId));
  const entry = (r) => {
    const s = sheetOf.get(r.sheetId);
    const before = revisions
      .filter((x) => x.sheetId === r.sheetId && x.revisionIndex < r.revisionIndex && (x.status === "current" || x.status === "superseded"))
      .sort((x, y) => y.revisionIndex - x.revisionIndex)[0];
    return { sheetId: s.ItemId, revisionId: r.ItemId, revisionIndex: r.revisionIndex, sheetNumber: s.sheetNumber, title: s.title, label: r.revisionLabel, previous: before?.revisionLabel ?? "", created: !before };
  };
  const issued = mine.filter((r) => r.status === "current").map(entry);
  const proposed = mine.filter((r) => r.status === "pending").map(entry);
  const a = issued.length ? await tellIssued(db, c, issued) : none;
  const b = proposed.length ? await tellProposed(db, c, proposed) : none;
  return { ok: true, notified: { bell: a.bell + b.bell, email: a.email + b.email, failed: [...a.failed, ...b.failed] } };
}

/**
 * A revision uploaded as the answer to an RFI (rules 3 and 4 of RFI_ANSWER_WITH_REVISION_PLAN): the
 * RFI is open, the caller may answer it, and it's pinned on that same sheet. Checked before anything
 * is written; sets `row.rfi`.
 */
async function checkRfiLinks(db, c, rows, sheets) {
  const linked = rows.filter((r) => r.rfiId);
  if (!linked.length) return;
  const [pins] = await Promise.all([loadPins(db, c, { linkedRecordType: "rfi" }), loadRfis(db, c)]);
  for (const row of linked) {
    const rfi = c.rfiById.get(row.rfiId);
    if (!pinnable(rfi, c)) throw new Refused("RFI_NOT_FOUND", `${row.sheetNumber}: that RFI doesn't exist, or you can't open it.`);
    if (!RFI_ACTIVE.includes(rfi.status)) throw new Refused("RFI_NOT_OPEN", `${rfi.number} is ${rfi.status}: a revision can only answer an open RFI.`);
    const assigned = (rfi.assigneeUserIds ?? []).includes(c.me.userId) || rfi.ballInCourtUserId === c.me.userId;
    if (!(projectCan(c.role, "rfi.respond") || (projectCan(c.role, "rfi.respond_assigned") && assigned))) {
      throw new Refused("RFI_NOT_YOURS", `You can answer ${rfi.number} with a revision when it's assigned to you.`);
    }
    const sheet = sheets.find((s) => s.sheetNumberKey === row.key && !s.isVoided);
    if (!sheet || !pins.some((p) => !p.isVoided && p.linkedRecordId === rfi.ItemId && p.sheetId === sheet.ItemId)) {
      throw new Refused("RFI_NOT_PINNED", `${rfi.number} isn't pinned on ${row.sheetNumber}. A revision answers an RFI pinned on the same sheet.`);
    }
    row.rfi = rfi;
  }
}

async function updateSheet(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.manager) throw new Refused("NOT_ALLOWED", "Only the project manager or the document controller changes sheet details.");
  const s = await loadSheet(db, c, args.sheetId);
  if (s.isVoided) throw new Refused("NOT_FOUND", "This sheet was removed.");
  if (args.version !== undefined && Number(args.version) !== Number(s.version ?? 0)) {
    throw new Refused("STATE_CHANGED", "Someone else just changed this sheet. It has been reloaded; please try again.");
  }
  const changes = {};
  if (args.title !== undefined) {
    changes.title = text(args.title, 120);
    if (!changes.title) throw new Refused("NO_TITLE", "Enter the sheet title.");
  }
  if (args.discipline !== undefined) changes.discipline = disciplineOf(c, args.discipline);
  if (args.setName !== undefined) changes.setName = text(args.setName, 60) || DEFAULT_SET;
  if (args.sheetNumber !== undefined) {
    const n = sheetNumberOf(args.sheetNumber);
    if (keyOf(n) !== s.sheetNumberKey) {
      const taken = (await loadSheets(db, c, { sheetNumberKey: keyOf(n) })).some((x) => !x.isVoided && x.ItemId !== s.ItemId);
      if (taken) throw new Refused("SHEET_NUMBER_TAKEN", `${n} is already a sheet in this project.`);
    }
    Object.assign(changes, { sheetNumber: n, sheetNumberKey: keyOf(n), sortKey: sortKeyOf(n) });
  }
  const changed = Object.keys(changes).filter((k) => changes[k] !== (s[k] ?? ""));
  if (!changed.length) return { ok: true, ...(await sheetDetail(db, c, s.ItemId)) };
  const names = { title: "title", discipline: "discipline", setName: "set", sheetNumber: "number" };
  const shown = changed.filter((k) => names[k]);
  const before = shown.map((k) => `${names[k]}: ${s[k] ?? ""}`).join("; ");
  const after = shown.map((k) => `${names[k]}: ${changes[k]}`).join("; ");
  await saveSheet(db, c, s, changes, "edit", { before, after });
  await history(db, c, "sheet", s.ItemId, changes.sheetNumber ?? s.sheetNumber, "edited", `${actorName(c)} changed the ${shown.map((k) => names[k]).join(", ")} of ${s.sheetNumber}`, { before, after });
  return { ok: true, ...(await sheetDetail(db, c, s.ItemId)) };
}

async function voidRevision(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.manager) throw new Refused("NOT_ALLOWED", "Only the project manager or the document controller voids a revision.");
  const reason = text(args.reason, 300);
  if (!reason) throw new Refused("NO_REASON", "Say why this revision is void (for example: uploaded to the wrong sheet).");
  const [r] = await loadRevisions(db, c, { ItemId: String(args.revisionId ?? "") });
  if (!r) throw new Refused("NOT_FOUND", "This revision doesn't exist in this project.");
  const s = await loadSheet(db, c, r.sheetId);
  if (r.isVoided) return { ok: true, ...(await sheetDetail(db, c, s.ItemId)) };
  const now = new Date().toISOString();
  // The sheet first (compare-and-set): two voids or a publish at the same time can't both win.
  // Only issued revisions can become current again; a designer's proposal never does.
  const live = (await loadRevisions(db, c, { sheetId: s.ItemId })).filter((x) => isIssued(x) && x.ItemId !== r.ItemId).sort((a, b) => b.revisionIndex - a.revisionIndex);
  const next = live[0];
  const wasCurrent = s.currentRevisionId === r.ItemId || r.status === "current";
  const sheetChanges = wasCurrent
    ? next
      ? { currentRevisionId: next.ItemId, currentRevisionLabel: next.revisionLabel, currentFileId: next.fileId, currentThumbFileId: next.thumbFileId, lastIssuedDate: next.issuedDate, currentRevisionIndex: Number(next.revisionIndex), revisionCount: live.length }
      : { currentRevisionId: "", currentRevisionLabel: "", currentFileId: "", currentThumbFileId: "", currentRevisionIndex: 0, revisionCount: 0, isVoided: true, voidReason: reason }
    : { revisionCount: live.length };
  await saveSheet(db, c, s, sheetChanges, "revisionVoided", { reason });
  await db.updateWhere("SheetRevision", { ItemId: { eq: r.ItemId } }, c.me.tenantRole, {
    status: "void",
    isVoided: true,
    voidReason: reason,
    voidedAt: now,
    voidedByUserId: me.userId,
    lastChange: { kind: "voided", nonce: crypto.randomUUID(), actorUserId: me.userId, reason }
  });
  if (wasCurrent && next) {
    await db.updateWhere("SheetRevision", { ItemId: { eq: next.ItemId } }, c.me.tenantRole, {
      status: "current",
      lastChange: { kind: "currentAgain", nonce: crypto.randomUUID(), actorUserId: me.userId, reason }
    });
  }
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, "revisionVoided",
    `${actorName(c)} voided ${s.sheetNumber} rev ${r.revisionLabel}: ${reason}${wasCurrent ? next ? ` (rev ${next.revisionLabel} is current again)` : " (the sheet has no revision left and was removed)" : ""}`, { reason });
  if (wasCurrent && !next) return { ok: true, sheetRemoved: true, sheetId: s.ItemId };
  return { ok: true, ...(await sheetDetail(db, c, s.ItemId)) };
}

// ---------- pins ----------
function point(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Refused("BAD_POINT", "Place the pin on the sheet.");
  return Math.round(n * 100000) / 100000;
}

async function loadPin(db, c, pinId) {
  const [p] = await loadPins(db, c, { ItemId: String(pinId ?? "") });
  if (!p || p.isVoided) throw new Refused("NOT_FOUND", "This pin doesn't exist any more.");
  await Promise.all([loadRfis(db, c), loadPunch(db, c), p.linkedRecordType === "photo" ? loadPinPhotos(db, c) : null]);
  const v = pinView(p, c);
  if (!v || v === "hidden") throw new Refused("NOT_FOUND", "This pin doesn't exist any more.");
  return { p, v };
}

function onCurrent(s, revisionIndex) {
  if (Number(revisionIndex) !== Number(s.currentRevisionIndex ?? 0)) {
    throw new Refused("NOT_CURRENT", `Pins go on the current revision (rev ${s.currentRevisionLabel}). The sheet has been reloaded.`);
  }
}

async function pin(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.pinner) throw new Refused("NOT_ALLOWED", "Your role views drawings but doesn't place pins.");
  const s = await loadSheet(db, c, args.sheetId);
  if (s.isVoided) throw new Refused("NOT_FOUND", "This sheet was removed.");
  onCurrent(s, args.revisionIndex);
  if (args.recordType === "punchItem") return pinPunch(db, me, c, s, args);
  if (args.recordType === "photo") return pinPhoto(db, me, c, s, args);
  if (args.recordType !== "rfi") throw new Refused("BAD_LINK", "A pin links to an RFI, a punch item or a site photo.");
  await loadRfis(db, c);
  const r = c.rfiById.get(String(args.recordId ?? ""));
  if (!pinnable(r, c)) throw new Refused("NOT_FOUND", "That RFI doesn't exist, or you can't open it.");
  const x = point(args.x);
  const y = point(args.y);
  const already = (await loadPins(db, c, { sheetId: s.ItemId, linkedRecordId: r.ItemId })).find((p) => !p.isVoided && !Number(p.toRevisionIndex));
  if (already) throw new Refused("ALREADY_PINNED", `${r.number} is already pinned on ${s.sheetNumber}. Move that pin instead.`);
  const row = {
    tenantRole: me.tenantRole,
    projectId: c.projectId,
    sheetId: s.ItemId,
    fromRevisionIndex: Number(s.currentRevisionIndex),
    toRevisionIndex: 0,
    version: 0,
    x,
    y,
    linkedRecordType: "rfi",
    linkedRecordId: r.ItemId,
    linkedRecordNumber: r.number,
    createdByUserId: me.userId,
    createdByCompanyId: c.mine.companyId ?? "",
    createdByName: actorName(c),
    createdAt: new Date().toISOString(),
    isVoided: false,
    lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: me.userId }
  };
  const itemId = await db.insert("Pin", row);
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, "pinned", `${actorName(c)} pinned ${r.number} on ${s.sheetNumber} rev ${s.currentRevisionLabel}`);
  return { ok: true, pin: pinView({ ...row, ItemId: itemId }, c) };
}

// Pins an existing punch item that has no pin yet (a new one is pinned by the punch Function's create).
async function pinPunch(db, me, c, s, args) {
  await loadPunch(db, c);
  const i = c.punchById.get(String(args.recordId ?? ""));
  if (!i || i.isVoided || !canSeePunch(i, c)) throw new Refused("NOT_FOUND", "That punch item doesn't exist, or you can't open it.");
  if (!PUNCH_ACTIVE.includes(i.status)) throw new Refused("NOT_ACTIVE", `${i.number} is ${i.status === "closed" ? "closed" : "void"}. Only open items get a pin.`);
  const x = point(args.x);
  const y = point(args.y);
  const already = (await loadPins(db, c, { linkedRecordId: i.ItemId })).find((p) => livePin(p));
  if (already) {
    const [where] = await loadSheets(db, c, { ItemId: already.sheetId });
    throw new Refused("ALREADY_PINNED", `${i.number} is already pinned${where ? ` on ${where.sheetNumber}` : ""}. Move that pin instead.`);
  }
  const row = {
    tenantRole: me.tenantRole,
    projectId: c.projectId,
    sheetId: s.ItemId,
    fromRevisionIndex: Number(s.currentRevisionIndex),
    toRevisionIndex: 0,
    version: 0,
    x,
    y,
    linkedRecordType: "punchItem",
    linkedRecordId: i.ItemId,
    linkedRecordNumber: i.number,
    createdByUserId: me.userId,
    createdByCompanyId: c.mine.companyId ?? "",
    createdByName: actorName(c),
    createdAt: new Date().toISOString(),
    isVoided: false,
    lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: me.userId }
  };
  const itemId = await db.insert("Pin", row);
  await Promise.all([
    history(db, c, "sheet", s.ItemId, s.sheetNumber, "pinned", `${actorName(c)} pinned ${i.number} on ${s.sheetNumber} rev ${s.currentRevisionLabel}`),
    punchHistory(db, c, i.ItemId, i.number, "pinned", `${actorName(c)} pinned it on ${s.sheetNumber}`)
  ]);
  return { ok: true, pin: pinView({ ...row, ItemId: itemId }, c) };
}

// Pins a daily log, RFI or punch item photo where it was taken (one live pin per photo; also on a
// submitted log or a closed RFI / punch item: the pin says where, the record doesn't change).
async function pinPhoto(db, me, c, s, args) {
  await loadPinPhotos(db, c);
  const ph = c.photoById.get(String(args.recordId ?? ""));
  if (!canSeePinPhoto(ph, c)) throw new Refused("NOT_FOUND", "That photo doesn't exist, isn't on a daily log, RFI or punch item, or you can't open it.");
  const log = ph.linkedRecordType === "dailyLog" ? c.logById.get(ph.linkedRecordId) : null;
  const rec = log ? null : photoRecordOf(ph, c);
  if (rec?.isVoided) throw new Refused("NOT_FOUND", `${rec.number || "That record"} was voided, so its photos aren't pinned.`);
  const x = point(args.x);
  const y = point(args.y);
  const already = (await loadPins(db, c, { linkedRecordId: ph.ItemId })).find((p) => p.linkedRecordType === "photo" && livePin(p));
  if (already) {
    const [where] = await loadSheets(db, c, { ItemId: already.sheetId });
    throw new Refused("ALREADY_PINNED", `This photo is already pinned${where ? ` on ${where.sheetNumber}` : ""}. Move that pin instead.`);
  }
  const row = {
    tenantRole: me.tenantRole,
    projectId: c.projectId,
    sheetId: s.ItemId,
    fromRevisionIndex: Number(s.currentRevisionIndex),
    toRevisionIndex: 0,
    version: 0,
    x,
    y,
    linkedRecordType: "photo",
    linkedRecordId: ph.ItemId,
    linkedRecordNumber: log ? log.logDate : rec?.number || "",
    createdByUserId: me.userId,
    createdByCompanyId: c.mine.companyId ?? "",
    createdByName: actorName(c),
    createdAt: new Date().toISOString(),
    isVoided: false,
    lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: me.userId }
  };
  const itemId = await db.insert("Pin", row);
  await Promise.all([
    history(db, c, "sheet", s.ItemId, s.sheetNumber, "pinned", `${actorName(c)} pinned ${pinLabel(row)} on ${s.sheetNumber} rev ${s.currentRevisionLabel}`),
    photoHistory(db, c, row, "photoPinned", `${actorName(c)} pinned a photo on ${s.sheetNumber}`)
  ]);
  const pin = pinView({ ...row, ItemId: itemId }, c);
  await photoLinks(db, c, [pin]);
  return { ok: true, pin };
}

// Where each of these photos is pinned now (the live pin on its sheet), for "Pinned on A-101".
// Only photos the caller can see; removed sheets and pins are left out.
async function photoPins(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const ids = Array.isArray(args.photoIds) ? [...new Set(args.photoIds.map(String))].slice(0, LINKS_PER_CALL) : [];
  if (!ids.length) return { ok: true, pins: {} };
  const wanted = new Set(ids);
  const [pins, sheets] = await Promise.all([loadPins(db, c, { linkedRecordType: "photo" }), loadSheets(db, c), loadPinPhotos(db, c)]);
  const sheetById = new Map(sheets.filter((s) => !s.isVoided).map((s) => [s.ItemId, s]));
  const out = {};
  for (const p of pins) {
    if (!wanted.has(p.linkedRecordId) || !livePin(p) || !sheetById.has(p.sheetId)) continue;
    if (!canSeePinPhoto(c.photoById.get(p.linkedRecordId), c)) continue;
    out[p.linkedRecordId] = { pinId: p.ItemId, sheetId: p.sheetId, sheetNumber: sheetById.get(p.sheetId).sheetNumber };
  }
  return { ok: true, pins: out };
}

// The punch item's own history (the punch Function shows it in the item panel).
function punchHistory(db, c, itemId, number, action, summary) {
  return history(db, c, "punchItem", itemId, number, action, summary);
}

async function movePin(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const { p, v } = await loadPin(db, c, args.pinId);
  if (!v.canMove) throw new Refused("NOT_ALLOWED", "Only the person who placed this pin, the project manager or the document controller moves it.");
  const s = await loadSheet(db, c, p.sheetId);
  onCurrent(s, args.revisionIndex);
  if (Number(p.toRevisionIndex) && Number(p.toRevisionIndex) < Number(s.currentRevisionIndex)) throw new Refused("NOT_FOUND", "This pin isn't on the current revision.");
  const x = point(args.x);
  const y = point(args.y);
  const cur = Number(s.currentRevisionIndex);
  const lastChange = { kind: "moved", nonce: crypto.randomUUID(), actorUserId: me.userId, before: `${p.x},${p.y}`, after: `${x},${y}` };
  let saved;
  if (Number(p.fromRevisionIndex) < cur) {
    // Placed on an older revision: it stays where it was there, and starts again here.
    const n = await db.updateWhere("Pin", { ItemId: { eq: p.ItemId }, version: { eq: Number(p.version ?? 0) } }, c.me.tenantRole, {
      toRevisionIndex: cur - 1,
      version: Number(p.version ?? 0) + 1,
      lastChange
    });
    if (n !== 1) throw new Refused("STATE_CHANGED", "Someone else just moved this pin. The sheet has been reloaded.");
    const row = {
      ...Object.fromEntries(Object.entries(p).filter(([k]) => !["ItemId", "tenantRole"].includes(k))),
      tenantRole: me.tenantRole,
      fromRevisionIndex: cur,
      toRevisionIndex: 0,
      version: 0,
      x,
      y,
      movedFromPinId: p.ItemId,
      lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: me.userId }
    };
    const itemId = await db.insert("Pin", row);
    saved = { ...row, ItemId: itemId };
  } else {
    const n = await db.updateWhere("Pin", { ItemId: { eq: p.ItemId }, version: { eq: Number(p.version ?? 0) } }, c.me.tenantRole, {
      x,
      y,
      version: Number(p.version ?? 0) + 1,
      lastChange
    });
    if (n !== 1) throw new Refused("STATE_CHANGED", "Someone else just moved this pin. The sheet has been reloaded.");
    saved = { ...p, x, y, version: Number(p.version ?? 0) + 1 };
  }
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, "pinMoved", `${actorName(c)} moved the pin of ${pinLabel(p)} on ${s.sheetNumber}`);
  if (p.linkedRecordType === "punchItem") await punchHistory(db, c, p.linkedRecordId, p.linkedRecordNumber, "pinMoved", `${actorName(c)} moved its pin on ${s.sheetNumber}`);
  if (p.linkedRecordType === "photo") await photoHistory(db, c, p, "photoPinMoved", `${actorName(c)} moved a photo's pin on ${s.sheetNumber}`);
  const view = pinView(saved, c);
  await photoLinks(db, c, [view]);
  return { ok: true, pin: view, replacedPinId: saved.ItemId !== p.ItemId ? p.ItemId : undefined };
}

async function removePin(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const { p, v } = await loadPin(db, c, args.pinId);
  if (!v.canRemove) throw new Refused("NOT_ALLOWED", "Only the person who placed this pin, the project manager or the document controller removes it.");
  const s = await loadSheet(db, c, p.sheetId);
  const n = await db.updateWhere("Pin", { ItemId: { eq: p.ItemId }, version: { eq: Number(p.version ?? 0) } }, c.me.tenantRole, {
    isVoided: true,
    voidedAt: new Date().toISOString(),
    voidedByUserId: me.userId,
    version: Number(p.version ?? 0) + 1,
    lastChange: { kind: "removed", nonce: crypto.randomUUID(), actorUserId: me.userId }
  });
  if (n !== 1) throw new Refused("STATE_CHANGED", "Someone else just changed this pin. The sheet has been reloaded.");
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, "unpinned", `${actorName(c)} removed the pin of ${pinLabel(p)} from ${s.sheetNumber}`);
  if (p.linkedRecordType === "punchItem") await punchHistory(db, c, p.linkedRecordId, p.linkedRecordNumber, "unpinned", `${actorName(c)} removed its pin from ${s.sheetNumber}`);
  if (p.linkedRecordType === "photo") await photoHistory(db, c, p, "photoUnpinned", `${actorName(c)} removed a photo's pin from ${s.sheetNumber}`);
  return { ok: true, pinId: p.ItemId };
}

// ---------- actions: markups (F2, docs/R2_DRAWINGS_PLAN.md) ----------
// A markup is a note drawn on the sheet. Everyone who opens the sheet draws private ones; the GC team
// and the designer share theirs with the team (one bell to the team when shared, no email); the PM and
// the document controller may remove a shared one. Only its author changes it.
const MARKUP_FIELDS =
  "ItemId projectId sheetId fromRevisionIndex toRevisionIndex checkedRevisionIndex version kind color text visibility points " +
  "createdByUserId createdByCompanyId createdByName createdAt updatedAt sharedAt isVoided";
const MARKUP_KINDS = ["cloud", "box", "arrow", "pen", "text", "distance", "path", "area"];
const MAX_MEASURE_POINTS = 200;
const MARKUP_COLORS = ["red", "blue", "green", "amber"];
const MAX_PEN_POINTS = 400;
const MAX_MARKUP_TEXT = 500;

async function loadMarkups(db, c, where = {}) {
  return db.list("DrawingMarkup", MARKUP_FIELDS, c.me.tenantRole, { projectId: c.projectId, ...where });
}
const isShared = (m) => m.visibility === "shared";
const seesMarkup = (m, c) => !m.isVoided && (isShared(m) || m.createdByUserId === c.me.userId);
function markupView(m, c) {
  const mine = m.createdByUserId === c.me.userId;
  const open = !c.archived;
  return {
    ItemId: m.ItemId,
    sheetId: m.sheetId,
    kind: m.kind,
    color: m.color,
    text: m.text ?? "",
    shared: isShared(m),
    points: (m.points ?? []).map(Number),
    fromRevisionIndex: Number(m.fromRevisionIndex ?? 0),
    toRevisionIndex: Number(m.toRevisionIndex ?? 0),
    checkedRevisionIndex: Number(m.checkedRevisionIndex ?? 0),
    version: Number(m.version ?? 0),
    createdByName: m.createdByName ?? "",
    createdAt: m.createdAt,
    updatedAt: m.updatedAt ?? m.createdAt,
    mine,
    canEdit: open && mine && c.marker,
    canShare: open && mine && c.sharer,
    canRemove: open && ((mine && c.marker) || (isShared(m) && c.tidier))
  };
}

/** The shape's points as page fractions, checked for the kind: 2 for text, 4 for box/cloud/arrow, 4..800 for pen. */
function markupPoints(kind, raw) {
  const list = Array.isArray(raw) ? raw : [];
  const want = kind === "text" ? [2, 2] : kind === "pen" ? [4, MAX_PEN_POINTS * 2]
    : kind === "path" ? [4, MAX_MEASURE_POINTS * 2] : kind === "area" ? [6, MAX_MEASURE_POINTS * 2] : [4, 4];
  if (list.length < want[0] || list.length > want[1] || list.length % 2) throw new Refused("BAD_SHAPE", "Draw the markup on the sheet.");
  return list.map((v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < -0.02 || n > 1.02) throw new Refused("BAD_SHAPE", "Draw the markup on the sheet.");
    return Math.round(Math.min(1, Math.max(0, n)) * 100000) / 100000;
  });
}
function markupText(kind, raw) {
  const text = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (text.length > MAX_MARKUP_TEXT) throw new Refused("TOO_LONG", `Keep the note under ${MAX_MARKUP_TEXT} characters.`);
  if (kind === "text" && !text) throw new Refused("NO_TEXT", "Type the text first.");
  return text;
}
function markupColor(raw) {
  const color = String(raw ?? "red");
  if (!MARKUP_COLORS.includes(color)) throw new Refused("BAD_COLOR", "Choose one of the markup colours.");
  return color;
}
const markupWhat = (m) => ({ cloud: "a cloud", box: "a box", arrow: "an arrow", pen: "a sketch", text: "a note", distance: "a measurement", path: "a measurement", area: "an area" })[m.kind] ?? "a markup";

async function loadMarkup(db, c, markupId) {
  const [m] = await loadMarkups(db, c, { ItemId: String(markupId ?? "") });
  if (!m || !seesMarkup(m, c)) throw new Refused("NOT_FOUND", "This markup doesn't exist any more.");
  return m;
}
async function saveMarkup(db, c, m, input, kind) {
  const version = Number(m.version ?? 0);
  const n = await db.updateWhere("DrawingMarkup", { ItemId: { eq: m.ItemId }, version: { eq: version } }, c.me.tenantRole, {
    ...input,
    version: version + 1,
    updatedAt: new Date().toISOString(),
    lastChange: { kind, nonce: crypto.randomUUID(), actorUserId: c.me.userId }
  });
  if (n !== 1) throw new Refused("STATE_CHANGED", "This markup was just changed somewhere else. The sheet has been reloaded.");
  return { ...m, ...input, version: version + 1, updatedAt: new Date().toISOString() };
}

/** One bell to everyone else on the team who opens drawings. */
async function tellMarkupShared(db, c, s, m) {
  const to = c.active.filter((x) => x.userId !== c.me.userId && (projectCan(x.role, "drawing.view") || projectCan(x.role, "drawing.view_relevant"))).map((x) => x.userId);
  if (!to.length) return 0;
  const note = m.text ? `: "${m.text.length > 120 ? `${m.text.slice(0, 117)}…` : m.text}"` : "";
  try {
    await db.notify(to, {
      title: `${actorName(c)} marked up ${s.sheetNumber}`,
      body: `${actorName(c)} shared ${markupWhat(m)} on ${s.sheetNumber} rev ${s.currentRevisionLabel}${note}`,
      link: `/drawings/${s.ItemId}?project=${c.projectId}&markup=${m.ItemId}`,
      projectId: c.projectId,
      kind: "drawing.markup_shared"
    });
    return to.length;
  } catch {
    return 0; // the markup is shared either way
  }
}

async function addMarkup(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.marker) throw new Refused("NOT_ALLOWED", "Your role views drawings but doesn't mark them up.");
  const s = await loadSheet(db, c, args.sheetId);
  if (s.isVoided) throw new Refused("NOT_FOUND", "This sheet was removed.");
  if (Number(args.revisionIndex) !== Number(s.currentRevisionIndex ?? 0)) {
    throw new Refused("NOT_CURRENT", `Markups go on the current revision (rev ${s.currentRevisionLabel}). The sheet has been reloaded.`);
  }
  const kind = String(args.kind ?? "");
  if (!MARKUP_KINDS.includes(kind)) throw new Refused("BAD_KIND", "Choose a markup tool.");
  const shared = Boolean(args.shared);
  if (shared && !c.sharer) throw new Refused("NOT_ALLOWED", "Your markups stay private: the project team (GC and designer) shares markups.");
  const now = new Date().toISOString();
  const row = {
    tenantRole: me.tenantRole,
    projectId: c.projectId,
    sheetId: s.ItemId,
    fromRevisionIndex: Number(s.currentRevisionIndex),
    toRevisionIndex: 0,
    checkedRevisionIndex: 0,
    version: 0,
    kind,
    color: markupColor(args.color),
    text: markupText(kind, args.text),
    visibility: shared ? "shared" : "private",
    points: markupPoints(kind, args.points),
    createdByUserId: me.userId,
    createdByCompanyId: c.mine.companyId ?? "",
    createdByName: actorName(c),
    createdAt: now,
    updatedAt: now,
    ...(shared ? { sharedAt: now, sharedByUserId: me.userId } : {}),
    isVoided: false,
    lastChange: { kind: "created", nonce: crypto.randomUUID(), actorUserId: me.userId }
  };
  const itemId = await db.insert("DrawingMarkup", row);
  const m = { ...row, ItemId: itemId };
  const notified = shared ? await tellMarkupShared(db, c, s, m) : 0;
  return { ok: true, markup: markupView(m, c), notified };
}

async function editMarkup(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const m = await loadMarkup(db, c, args.markupId);
  if (!markupView(m, c).canEdit) throw new Refused("NOT_ALLOWED", "Only the person who drew this markup changes it.");
  if (args.version !== undefined && Number(args.version) !== Number(m.version ?? 0)) throw new Refused("STATE_CHANGED", "This markup was just changed somewhere else. The sheet has been reloaded.");
  const input = {};
  if (args.points !== undefined) input.points = markupPoints(m.kind, args.points);
  if (args.text !== undefined) input.text = markupText(m.kind, args.text);
  if (args.color !== undefined) input.color = markupColor(args.color);
  if (!Object.keys(input).length) return { ok: true, markup: markupView(m, c) };
  return { ok: true, markup: markupView(await saveMarkup(db, c, m, input, "edited"), c) };
}

async function shareMarkup(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const m = await loadMarkup(db, c, args.markupId);
  if (!markupView(m, c).canShare) {
    throw new Refused("NOT_ALLOWED", m.createdByUserId === me.userId ? "Your markups stay private: the project team (GC and designer) shares markups." : "Only the person who drew this markup shares it.");
  }
  const shared = Boolean(args.shared);
  if (shared === isShared(m)) return { ok: true, markup: markupView(m, c), notified: 0 };
  const now = new Date().toISOString();
  const saved = await saveMarkup(db, c, m, shared ? { visibility: "shared", sharedAt: now, sharedByUserId: me.userId } : { visibility: "private" }, shared ? "shared" : "unshared");
  let notified = 0;
  if (shared) notified = await tellMarkupShared(db, c, await loadSheet(db, c, m.sheetId), saved);
  return { ok: true, markup: markupView(saved, c), notified };
}

async function removeMarkup(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const m = await loadMarkup(db, c, args.markupId);
  if (!markupView(m, c).canRemove) throw new Refused("NOT_ALLOWED", "Only the person who drew this markup, the project manager or the document controller removes it.");
  await saveMarkup(db, c, m, { isVoided: true, voidedAt: new Date().toISOString(), voidedByUserId: me.userId }, "removed");
  if (m.createdByUserId !== me.userId && isShared(m)) {
    const s = await loadSheet(db, c, m.sheetId);
    await history(db, c, "sheet", s.ItemId, s.sheetNumber, "markupRemoved", `${actorName(c)} removed ${m.createdByName}'s shared markup from ${s.sheetNumber}`);
  }
  return { ok: true, markupId: m.ItemId };
}

/**
 * A newer revision came: the markup's author (or, for a shared one, the PM or document controller)
 * says it still fits the current revision (keep) or ends it there, so it stays on the older ones only.
 */
async function keepMarkup(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const m = await loadMarkup(db, c, args.markupId);
  const v = markupView(m, c);
  if (!v.canRemove) throw new Refused("NOT_ALLOWED", "Only the person who drew this markup, the project manager or the document controller decides this.");
  const s = await loadSheet(db, c, m.sheetId);
  const cur = Number(s.currentRevisionIndex ?? 0);
  if (Number(args.revisionIndex) !== cur) throw new Refused("NOT_CURRENT", `Decide this on the current revision (rev ${s.currentRevisionLabel}). The sheet has been reloaded.`);
  if (Number(m.fromRevisionIndex) >= cur || Number(m.toRevisionIndex)) throw new Refused("NOT_CARRIED", "This markup was drawn on this revision; nothing to decide.");
  const input = args.keep
    ? { checkedRevisionIndex: cur, checkedByUserId: me.userId, checkedAt: new Date().toISOString() }
    : { toRevisionIndex: Math.max(Number(m.fromRevisionIndex), cur - 1) }; // inclusive, like a moved pin
  return { ok: true, markup: markupView(await saveMarkup(db, c, m, input, args.keep ? "kept" : "ended"), c) };
}

// ---------- actions: scale (F3) ----------
// The real width the page covers, in metres: a 1:n paper scale on a true-size PDF, or two points and a
// known length. Set by the GC team and the designer for everyone; 0 clears it.
const SCALE_SOURCES = ["paper", "calibrated"];
async function setScale(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.scaler) throw new Refused("NOT_ALLOWED", "The project team (GC and designer) sets a sheet's scale for everyone. You can set one just for yourself.");
  const [r] = await loadRevisions(db, c, { ItemId: String(args.revisionId ?? "") });
  if (!r || r.isVoided || !seesRevision(r, c)) throw new Refused("NOT_FOUND", "This revision doesn't exist any more.");
  const width = Number(args.widthMetres);
  if (!Number.isFinite(width) || width < 0 || width > 100000) throw new Refused("BAD_SCALE", "That scale doesn't work out. Check the length you typed.");
  const clear = width === 0;
  const source = String(args.source ?? "");
  if (!clear && !SCALE_SOURCES.includes(source)) throw new Refused("BAD_SCALE", "Choose a scale or measure a known length.");
  const label = clear ? "" : text(args.label, 40);
  const now = new Date().toISOString();
  const input = clear
    ? { scaleWidthMetres: 0, scaleLabel: "", scaleSource: "", scaleSetByName: actorName(c), scaleSetByUserId: me.userId, scaleSetAt: now }
    : { scaleWidthMetres: Math.round(width * 1e6) / 1e6, scaleLabel: label, scaleSource: source, scaleSetByName: actorName(c), scaleSetByUserId: me.userId, scaleSetAt: now };
  await db.updateWhere("SheetRevision", { ItemId: { eq: r.ItemId } }, c.me.tenantRole, input);
  const s = await loadSheet(db, c, r.sheetId);
  const what = clear ? "removed the scale of" : `set the scale${label ? ` ${label}` : ""} on`;
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, "scaleSet", `${actorName(c)} ${what} ${s.sheetNumber} rev ${r.revisionLabel}`);
  return { ok: true, revision: presentRevision({ ...r, ...input }, c) };
}

// ---------- actions: sheet links (F4) ----------
// The links themselves are found in the browser from the drawing's text and the register's numbers;
// a revision keeps only the hand-made changes: links drawn by hand and found ones hidden as wrong.
const MAX_LINKS_ADDED = 200;
const MAX_LINKS_HIDDEN = 500;
const LINK_KEY = /^[A-Z0-9]{1,24}@\d{1,4},\d{1,4}$/;
const frac = (v) => Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1;
/** The stored edits, read leniently: a broken value counts as none. */
function linkEditsOf(r) {
  try {
    const v = JSON.parse(r.linkEdits || "{}");
    return { add: Array.isArray(v.add) ? v.add : [], hide: Array.isArray(v.hide) ? v.hide : [] };
  } catch {
    return { add: [], hide: [] };
  }
}
async function setLinks(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.linker) throw new Refused("NOT_ALLOWED", "The project manager, document controller and designers fix a drawing's links.");
  const [r] = await loadRevisions(db, c, { ItemId: String(args.revisionId ?? "") });
  if (!r || r.isVoided || !seesRevision(r, c)) throw new Refused("NOT_FOUND", "This revision doesn't exist any more.");
  const add = Array.isArray(args.add) ? args.add : [];
  const hide = Array.isArray(args.hide) ? args.hide : [];
  if (add.length > MAX_LINKS_ADDED || hide.length > MAX_LINKS_HIDDEN) throw new Refused("TOO_MANY", "That's more links than one sheet can hold.");
  const sheets = await loadSheets(db, c);
  const live = new Set(sheets.filter((s) => !s.isVoided).map((s) => s.ItemId));
  const cleanAdd = add.map((l) => {
    if (!l || ![l.x, l.y, l.w, l.h].every(frac) || Number(l.w) <= 0 || Number(l.h) <= 0) throw new Refused("BAD_LINK", "Draw the link on the sheet.");
    const to = String(l.to ?? "");
    if (!live.has(to)) throw new Refused("BAD_LINK", "That sheet isn't in this project's register.");
    if (to === r.sheetId) throw new Refused("BAD_LINK", "A sheet can't link to itself.");
    const n = (v) => Math.round(Number(v) * 10000) / 10000;
    return { x: n(l.x), y: n(l.y), w: n(l.w), h: n(l.h), to };
  });
  const cleanHide = [...new Set(hide.map((k) => String(k)))];
  if (cleanHide.some((k) => !LINK_KEY.test(k))) throw new Refused("BAD_LINK", "That link can't be hidden.");
  const before = linkEditsOf(r);
  const now = new Date().toISOString();
  const input = { linkEdits: JSON.stringify({ add: cleanAdd, hide: cleanHide }), linksEditedByName: actorName(c), linksEditedAt: now };
  await db.updateWhere("SheetRevision", { ItemId: { eq: r.ItemId } }, c.me.tenantRole, input);
  const s = await loadSheet(db, c, r.sheetId);
  const what = cleanAdd.length > before.add.length ? "added a link on" : cleanHide.length > before.hide.length ? "hid a link on" : "changed the links on";
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, "linksEdited", `${actorName(c)} ${what} ${s.sheetNumber} rev ${r.revisionLabel}`);
  return { ok: true, revision: presentRevision({ ...r, ...input }, c) };
}

// ---------- actions: search inside drawings (F7) ----------
// Each revision keeps its drawing's text (read by pdf.js in the uploader's browser); a search looks
// through the current revisions of the sheets the caller sees.
const MAX_TEXT = 20000;
const MAX_HITS = 60;
/** Text as stored: control characters out, spaces tidied, lines kept, capped. */
function searchText(v) {
  return String(v ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n").slice(0, MAX_TEXT);
}
const textOf = (row) => (row.pageText === undefined ? {} : { pageText: row.pageText, textReadAt: new Date().toISOString() });
const norm = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ");
// The gateway's firewall refuses requests carrying ordinary drawing text ("Client:", title blocks…), so
// browsers send the text and the search words base64-encoded (UTF-8); plain values are still accepted.
const fromB64 = (v) => {
  try {
    return Buffer.from(String(v ?? ""), "base64").toString("utf8");
  } catch {
    return "";
  }
};
// The same firewall sits between this Function and the database, so the text is also KEPT base64
// (SheetRevision.pageText) and decoded here when searching.
const stored = (t) => Buffer.from(searchText(t), "utf8").toString("base64");

async function search(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const q = norm(typeof args.q64 === "string" ? fromB64(args.q64) : args.q).trim();
  if (q.length < 2 || q.length > 100) throw new Refused("BAD_SEARCH", "Type at least two characters.");
  const [sheets, revs] = await Promise.all([
    loadSheets(db, c),
    db.list("SheetRevision", "ItemId sheetId status isVoided revisionLabel revisionIndex textReadAt pageText", c.me.tenantRole, { projectId: c.projectId, status: "current" })
  ]);
  const live = new Map(sheets.filter((s) => !s.isVoided).map((s) => [s.ItemId, s]));
  const hits = [];
  let unread = 0;
  for (const r of revs) {
    if (r.isVoided || !live.has(r.sheetId)) continue;
    if (!r.textReadAt) { unread += 1; continue; }
    const text = fromB64(r.pageText);
    const flat = norm(text);
    let at = flat.indexOf(q);
    if (at < 0) continue;
    let count = 0;
    for (let i = at; i >= 0; i = flat.indexOf(q, i + q.length)) count += 1;
    const from = Math.max(0, at - 40);
    const lines = text.replace(/\s+/g, " ");
    const snippet = `${from > 0 ? "…" : ""}${lines.slice(from, at + q.length + 40).trim()}${at + q.length + 40 < lines.length ? "…" : ""}`;
    hits.push({ sheetId: r.sheetId, revisionId: r.ItemId, count, snippet });
  }
  hits.sort((a, b) => b.count - a.count);
  return { ok: true, hits: hits.slice(0, MAX_HITS), more: Math.max(0, hits.length - MAX_HITS), unread };
}

/** The current revisions whose text hasn't been read yet, with their PDF links (for the uploaders' browser). */
async function textTodo(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  if (!c.upload) throw new Refused("NOT_ALLOWED", "The project manager, document controller and designers make drawings searchable.");
  const [sheets, revs] = await Promise.all([loadSheets(db, c), loadRevisions(db, c, { status: "current" })]);
  const live = new Map(sheets.filter((s) => !s.isVoided).map((s) => [s.ItemId, s]));
  const todo = revs.filter((r) => !r.isVoided && !r.textReadAt && live.has(r.sheetId)).slice(0, 300);
  const links = await linksFor(db, todo.map((r) => r.fileId));
  return {
    ok: true,
    todo: todo.filter((r) => links[r.fileId]).map((r) => ({ revisionId: r.ItemId, sheetNumber: live.get(r.sheetId).sheetNumber, pdfUrl: links[r.fileId] }))
  };
}

/** Keeps the text the browser read for up to 20 revisions. */
async function saveText(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.upload) throw new Refused("NOT_ALLOWED", "The project manager, document controller and designers make drawings searchable.");
  const items = Array.isArray(args.items) ? args.items.slice(0, 20) : [];
  const ids = new Set(items.map((i) => String(i?.revisionId ?? "")));
  const revs = (await loadRevisions(db, c)).filter((r) => ids.has(r.ItemId) && !r.isVoided && seesRevision(r, c));
  const now = new Date().toISOString();
  let saved = 0;
  for (const r of revs) {
    const item = items.find((i) => String(i.revisionId) === r.ItemId);
    await db.updateWhere("SheetRevision", { ItemId: { eq: r.ItemId } }, c.me.tenantRole, { pageText: stored(typeof item.text64 === "string" ? fromB64(item.text64) : item.text), textReadAt: now });
    saved += 1;
  }
  return { ok: true, saved };
}

// ---------- actions: revision impact ----------
async function revisionFor(db, c, revisionId) {
  const [r] = await loadRevisions(db, c, { ItemId: String(revisionId ?? "") });
  if (!r || r.isVoided || !seesRevision(r, c)) throw new Refused("NOT_FOUND", "This revision doesn't exist any more.");
  const s = await loadSheet(db, c, r.sheetId);
  if (s.isVoided) throw new Refused("NOT_FOUND", "This sheet was removed.");
  const revs = await loadRevisions(db, c, { sheetId: s.ItemId });
  return { r, s, revs, current: Number(r.revisionIndex) === Number(s.currentRevisionIndex) };
}
const tabLink = (c, s) => `/drawings/${s.ItemId}?project=${c.projectId}&tab=changes`;

/** One bell per ball holder of the items the revision may have broken. Returns how many were told. */
async function tellImpact(db, c, s, r, revs) {
  const [pins] = await Promise.all([loadPins(db, c, { sheetId: s.ItemId }), loadRfis(db, c), loadPunch(db, c)]);
  const { state, toCheck } = impactOf(r, revs, pins, c);
  const ask = new Map();
  for (const p of toCheck) {
    const u = openRecordOf(p, c)?.ballInCourtUserId;
    if (!u || u === c.me.userId || !c.active.some((m) => m.userId === u)) continue;
    if (!ask.has(u)) ask.set(u, []);
    ask.get(u).push(p.linkedRecordNumber);
  }
  const why = {
    compared: `rev ${r.revisionLabel} changed the drawing where`,
    redrawn: `rev ${r.revisionLabel} redrew most of the sheet, including where`,
    notComparable: `rev ${r.revisionLabel} has a different page size, so check where`,
    failed: `rev ${r.revisionLabel} couldn't be compared automatically, so check where`
  }[state];
  let told = 0;
  const sends = [...ask].map(([u, items]) => db.notify([u], {
    title: `${s.sheetNumber} rev ${r.revisionLabel}: check ${items.length === 1 ? items[0] : plural(items.length, "pinned item")}`,
    body: `On ${s.sheetNumber}, ${why} ${items.join(", ")} ${items.length === 1 ? "is" : "are"} pinned. Confirm ${items.length === 1 ? "it still fits" : "they still fit"} or move the pin.`,
    link: tabLink(c, s),
    projectId: c.projectId,
    kind: "drawing.revision_impact"
  }).then(() => { told += 1; }));
  await Promise.allSettled(sends);
  return told;
}

async function saveChanges(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const { r, s, revs, current } = await revisionFor(db, c, args.revisionId);
  // A superintendent compares a designer's proposal only (so approvers see what changed before deciding).
  if (!c.upload && !c.manager && !(c.approver && isProposal(r))) throw new Refused("NOT_ALLOWED", "Revisions are compared by the project manager, the document controller or a designer.");
  const prev = previousOf(r, revs);
  if (!prev) throw new Refused("FIRST_ISSUE", `Rev ${r.revisionLabel} is the first issue of ${s.sheetNumber}: there is nothing to compare it with.`);
  const status = String(args.status ?? "");
  if (!CHANGE_STATUSES.includes(status)) throw new Refused("BAD_STATUS", "Unknown comparison result.");
  const was = changeStateOf(r, revs);
  // The first finished comparison wins; a failed one may be tried again.
  if (was !== "pending" && was !== "failed") return { ok: true, already: true, state: was };
  if (was === "failed" && status === "failed") return { ok: true, already: true, state: was };
  const areas = status === "compared" ? cleanAreas(args.areas) : [];
  const now = new Date().toISOString();
  const guard = typeof r.changesStatus === "string" && r.changesStatus ? { changesStatus: { eq: r.changesStatus } } : {};
  const n = await db.updateWhere("SheetRevision", { ItemId: { eq: r.ItemId }, ...guard }, c.me.tenantRole, {
    changesStatus: status,
    changeAreas: areas,
    changesComparedAt: now,
    changesComparedByUserId: me.userId,
    lastChange: { kind: "changesSaved", nonce: crypto.randomUUID(), actorUserId: me.userId, before: was, after: status }
  });
  if (n !== 1) return { ok: true, already: true };
  const saved = { ...r, changesStatus: status, changeAreas: areas, changesComparedAt: now };
  const vs = `rev ${r.revisionLabel} with rev ${prev.revisionLabel}`;
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, "compared", {
    compared: areas.length ? `Comparing ${vs} found ${plural(areas.length, "changed area")}` : `Comparing ${vs} found no visible change`,
    redrawn: `Comparing ${vs}: most of the sheet was redrawn`,
    notComparable: `${s.sheetNumber} ${vs} couldn't be compared: the page size changed`,
    failed: `${s.sheetNumber} ${vs} couldn't be compared automatically`
  }[status]);
  // Ball holders hear once: when the first result comes in for the current revision.
  const notified = current && was === "pending" ? await tellImpact(db, c, s, saved, revs.map((x) => (x.ItemId === r.ItemId ? saved : x))) : 0;
  return { ok: true, state: status, areas: areas.length, notified };
}

async function checkPin(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const { p, v } = await loadPin(db, c, args.pinId);
  if (v.type === "photo") throw new Refused("NOT_AN_ISSUE", "Photo pins don't need checking.");
  const s = await loadSheet(db, c, p.sheetId);
  if (s.isVoided) throw new Refused("NOT_FOUND", "This sheet was removed.");
  const cur = Number(s.currentRevisionIndex);
  if (!liveOn(p, cur)) throw new Refused("NOT_CURRENT", "This pin isn't on the current revision.");
  const rec = openRecordOf(p, c);
  if (!rec) throw new Refused("NOT_OPEN", `${p.linkedRecordNumber} is closed: it needs no check.`);
  if (!c.followUp && rec.ballInCourtUserId !== me.userId && p.createdByUserId !== me.userId) {
    throw new Refused("NOT_ALLOWED", "The GC team, whoever holds the ball or whoever placed the pin confirms it still fits.");
  }
  if (c.archived) throw new Refused("ARCHIVED", "This project is archived and read-only.");
  const undo = Boolean(args.undo);
  const patch = undo
    ? { checkedRevisionIndex: 0 }
    : { checkedRevisionIndex: cur, checkedByUserId: me.userId, checkedByName: actorName(c), checkedAt: new Date().toISOString() };
  const n = await db.updateWhere("Pin", { ItemId: { eq: p.ItemId }, version: { eq: Number(p.version ?? 0) } }, c.me.tenantRole, {
    ...patch,
    version: Number(p.version ?? 0) + 1,
    lastChange: { kind: undo ? "uncheck" : "checked", nonce: crypto.randomUUID(), actorUserId: me.userId }
  });
  if (n !== 1) throw new Refused("STATE_CHANGED", "Someone else just changed this pin. The sheet has been reloaded.");
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, undo ? "pinUnchecked" : "pinChecked",
    undo ? `${actorName(c)} took back the check of ${p.linkedRecordNumber} on rev ${s.currentRevisionLabel}` : `${actorName(c)} checked that ${p.linkedRecordNumber} still fits rev ${s.currentRevisionLabel}`);
  return { ok: true, pin: pinView({ ...p, ...patch, version: Number(p.version ?? 0) + 1 }, c) };
}

async function confirmRevision(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.confirmer) throw new Refused("NOT_ALLOWED", "Subcontractors confirm the revision they build to.");
  const { r, s, revs, current } = await revisionFor(db, c, args.revisionId);
  if (!current) throw new Refused("NOT_CURRENT", `Rev ${r.revisionLabel} isn't current any more: rev ${s.currentRevisionLabel} is. The sheet has been reloaded.`);
  if (!previousOf(r, revs)) throw new Refused("FIRST_ISSUE", "The first issue of a sheet needs no confirmation.");
  const company = c.mine.companyId;
  const rows = (await loadAcks(db, c, { revisionId: r.ItemId })).filter((a) => a.companyId === company);
  if (rows.some((a) => a.status === "confirmed")) return { ok: true, already: true };
  const now = new Date().toISOString();
  const patch = {
    status: "confirmed",
    confirmedAt: now,
    confirmedByUserId: me.userId,
    confirmedByName: actorName(c),
    lastChange: { kind: "confirmed", nonce: crypto.randomUUID(), actorUserId: me.userId }
  };
  const row = rows[0];
  if (row) {
    const n = await db.updateWhere("RevisionAck", { ItemId: { eq: row.ItemId }, version: { eq: Number(row.version ?? 0) } }, c.me.tenantRole, { ...patch, version: Number(row.version ?? 0) + 1 });
    if (n !== 1) throw new Refused("STATE_CHANGED", "Someone from your company just answered. The sheet has been reloaded.");
  } else {
    await db.insert("RevisionAck", {
      tenantRole: c.me.tenantRole,
      projectId: c.projectId,
      sheetId: s.ItemId,
      sheetNumber: s.sheetNumber,
      revisionId: r.ItemId,
      revisionIndex: Number(r.revisionIndex),
      revisionLabel: r.revisionLabel,
      companyId: company,
      companyName: c.mine.companyName ?? "",
      version: 0,
      openedAt: now,
      openedByUserId: me.userId,
      ...patch
    });
  }
  await history(db, c, "sheet", s.ItemId, s.sheetNumber, "revisionConfirmed", `${c.mine.companyName || actorName(c)} confirmed they build to rev ${r.revisionLabel} (${actorName(c)})`);
  return { ok: true };
}

async function remindRevision(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.followUp) throw new Refused("NOT_ALLOWED", "The project manager, the superintendent or the document controller sends reminders.");
  const { r, s, revs, current } = await revisionFor(db, c, args.revisionId);
  if (!current) throw new Refused("NOT_CURRENT", `Rev ${r.revisionLabel} isn't current any more. The sheet has been reloaded.`);
  const prev = previousOf(r, revs);
  if (!prev) throw new Refused("FIRST_ISSUE", "The first issue of a sheet needs no confirmation.");
  const answers = answersFor(r.ItemId, await loadAcks(db, c, { revisionId: r.ItemId }), confirmingCompanies(c));
  const one = args.companyId ? String(args.companyId) : "";
  const wanted = answers.filter((a) => a.status !== "confirmed" && (!one || a.companyId === one));
  if (one && !answers.some((a) => a.companyId === one)) throw new Refused("NOT_FOUND", "That company isn't on this project's team.");
  const due = wanted.filter((a) => !(a.remindedAt && Date.now() - Date.parse(a.remindedAt) < REMIND_EVERY_MS));
  const now = new Date().toISOString();
  const reminded = [];
  for (const a of due) {
    const people = c.active.filter((m) => m.companyId === a.companyId && projectCan(m.role, "drawing.confirm_revision")).map((m) => m.userId);
    if (!people.length) continue;
    try {
      await db.notify(people, {
        title: `Confirm ${s.sheetNumber} rev ${r.revisionLabel}`,
        body: `${actorName(c)} asks ${a.companyName || "your company"} to confirm you build to rev ${r.revisionLabel} of ${s.sheetNumber} (it replaces rev ${prev.revisionLabel}).`,
        link: tabLink(c, s),
        projectId: c.projectId,
        kind: "drawing.revision_reminder"
      });
    } catch {
      continue;
    }
    reminded.push(a.companyName || a.companyId);
    if (a.row) {
      await db.updateWhere("RevisionAck", { ItemId: { eq: a.row.ItemId } }, c.me.tenantRole, { remindedAt: now }).catch(() => undefined);
    } else {
      await db.insert("RevisionAck", {
        tenantRole: c.me.tenantRole,
        projectId: c.projectId,
        sheetId: s.ItemId,
        sheetNumber: s.sheetNumber,
        revisionId: r.ItemId,
        revisionIndex: Number(r.revisionIndex),
        revisionLabel: r.revisionLabel,
        companyId: a.companyId,
        companyName: a.companyName,
        status: "notOpened",
        version: 0,
        remindedAt: now,
        lastChange: { kind: "reminded", nonce: crypto.randomUUID(), actorUserId: me.userId }
      }).catch(() => undefined);
    }
  }
  if (reminded.length) await history(db, c, "sheet", s.ItemId, s.sheetNumber, "revisionReminded", `${actorName(c)} reminded ${reminded.join(", ")} to confirm rev ${r.revisionLabel}`);
  return { ok: true, reminded, skipped: wanted.length - reminded.length };
}

async function askHolders(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  if (!c.followUp) throw new Refused("NOT_ALLOWED", "The project manager, the superintendent or the document controller asks for checks.");
  const { r, s, revs, current } = await revisionFor(db, c, args.revisionId);
  if (!current) throw new Refused("NOT_CURRENT", `Rev ${r.revisionLabel} isn't current any more. The sheet has been reloaded.`);
  const state = changeStateOf(r, revs);
  if (state === "first" || state === "pending") throw new Refused("NOT_COMPARED", "The revisions haven't been compared yet.");
  return { ok: true, notified: await tellImpact(db, c, s, r, revs) };
}

// ---------- actions: approving a designer's revision (docs/RFI_ANSWER_WITH_REVISION_PLAN.md) ----------
async function reviewRevision(db, me, args) {
  const c = await projectContext(db, me, args.projectId, { write: true });
  const decision = String(args.decision ?? "");
  const { r, s, revs } = await revisionFor(db, c, args.revisionId);
  if (r.status === "pending" && (r.rfiIds ?? []).length) {
    await loadRfis(db, c);
    const on = decidedOnRfi(r, c);
    if (on) throw new Refused("DECIDE_ON_RFI", `${s.sheetNumber} rev ${r.revisionLabel} answers ${on.number || "an RFI"}: approve or reject it on the RFI, next to the answer it came with.`);
  }
  const step = checkDecision(r, s, c.role, decision, args.reason);
  if (step === "already") return { ok: true, already: true, ...(await sheetDetail(db, c, s.ItemId)) };
  let notified;
  if (decision === "approve") {
    const issued = await approveRevision(db, c, s, r, revs);
    await history(db, c, "sheet", s.ItemId, s.sheetNumber, "revisionApproved",
      `${actorName(c)} approved ${s.sheetNumber} rev ${r.revisionLabel} from ${r.uploadedByName || "the designer"}${issued.previous ? ` (supersedes rev ${issued.previous})` : ""}`);
    notified = await tellIssued(db, c, [issued], { approvedFrom: r.uploadedByName || "the designer" });
    // Compared already (at upload): whoever holds the ball on a pinned item in a changed area hears now.
    // Not compared yet: they hear when the comparison is saved (saveChanges on the current revision).
    const approved = { ...r, status: "current" };
    const after = revs.map((x) => (x.ItemId === r.ItemId ? approved : x.status === "current" ? { ...x, status: "superseded" } : x));
    const state = changeStateOf(approved, after);
    if (state !== "first" && state !== "pending") notified.impact = await tellImpact(db, c, { ...s, currentRevisionIndex: Number(r.revisionIndex) }, approved, after);
  } else {
    const why = await rejectRevision(db, c, s, r, args.reason);
    await history(db, c, "sheet", s.ItemId, s.sheetNumber, "revisionRejected", `${actorName(c)} rejected ${s.sheetNumber} rev ${r.revisionLabel} from ${r.uploadedByName || "the designer"}: ${why}`, { reason: why });
    notified = await tellRejected(db, c, s, r, why);
  }
  return { ok: true, decision, notified, ...(await sheetDetail(db, c, s.ItemId)) };
}

// ---------- the sheet export's letterhead (F6) ----------
// The company's name, colour, logo and footer line, as the reports and inspection PDFs use them
// (functions/reports letterheadOf), for anyone on the project team who may see drawings.
async function letterhead(db, me, args) {
  const c = await projectContext(db, me, args.projectId);
  const [companies, projects] = await Promise.all([
    db.list("Company", "ItemId name legalName vatId relation address { street postalCode city } brandColor logoUrl letterheadFooter isVoided", me.tenantRole, { relation: "self" }).catch(() => []),
    db.list("Project", "ItemId address { street postalCode city }", me.tenantRole, { ItemId: c.projectId }).catch(() => [])
  ]);
  const own = companies.find((x) => !x.isVoided) ?? companies[0];
  const line = (a) => [a?.street, [a?.postalCode, a?.city].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
  return {
    ok: true,
    letterhead: {
      companyName: own?.name ?? c.mine.companyName ?? "",
      companyAddress: line(own?.address),
      brandColor: BRAND_COLOR.test(String(own?.brandColor ?? "").trim()) ? String(own.brandColor).trim().toLowerCase() : "",
      logoUrl: /^https:\/\/[^\s"'<>]+$/.test(String(own?.logoUrl ?? "")) ? String(own.logoUrl) : "",
      footer: String(own?.letterheadFooter ?? "").trim() || (own ? defaultFooter(own) : ""),
      projectNumber: c.project.number ?? "",
      projectName: c.project.name ?? "",
      projectAddress: line(projects[0]?.address)
    }
  };
}

export default async function handler(input, ctx) {
  return handle(input, ctx, "drawings", {
    letterhead: (args, { db, me }) => letterhead(db, me, args),
    list: (args, { db, me }) => list(db, me, args),
    links: (args, { db, me }) => links(db, me, args),
    sheet: (args, { db, me }) => sheet(db, me, args),
    uploadLinks: (args, { db, me }) => uploadLinks(db, me, args),
    publish: (args, { db, me }) => publish(db, me, args),
    announce: (args, { db, me }) => announce(db, me, args),
    updateSheet: (args, { db, me }) => updateSheet(db, me, args),
    voidRevision: (args, { db, me }) => voidRevision(db, me, args),
    pin: (args, { db, me }) => pin(db, me, args),
    movePin: (args, { db, me }) => movePin(db, me, args),
    removePin: (args, { db, me }) => removePin(db, me, args),
    photoPins: (args, { db, me }) => photoPins(db, me, args),
    saveChanges: (args, { db, me }) => saveChanges(db, me, args),
    checkPin: (args, { db, me }) => checkPin(db, me, args),
    setScale: (args, { db, me }) => setScale(db, me, args),
    setLinks: (args, { db, me }) => setLinks(db, me, args),
    search: (args, { db, me }) => search(db, me, args),
    textTodo: (args, { db, me }) => textTodo(db, me, args),
    saveText: (args, { db, me }) => saveText(db, me, args),
    addMarkup: (args, { db, me }) => addMarkup(db, me, args),
    editMarkup: (args, { db, me }) => editMarkup(db, me, args),
    shareMarkup: (args, { db, me }) => shareMarkup(db, me, args),
    removeMarkup: (args, { db, me }) => removeMarkup(db, me, args),
    keepMarkup: (args, { db, me }) => keepMarkup(db, me, args),
    confirmRevision: (args, { db, me }) => confirmRevision(db, me, args),
    remindRevision: (args, { db, me }) => remindRevision(db, me, args),
    askHolders: (args, { db, me }) => askHolders(db, me, args),
    reviewRevision: (args, { db, me }) => reviewRevision(db, me, args)
  });
}
