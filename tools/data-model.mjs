// Source of truth for the Blocks data model: writes blocks/data/schemas/*.json and
// blocks/data/rules.json. Edit this file, run `node tools/data-model.mjs`, then
// `blocks data validate` and `blocks data sync --dry-run`.
//
// Design: docs/architecture/README.md §2-4, 01-projects-and-access.md, 13-cross-cutting.md.
// - One Blocks organization per customer company. Every Entity carries `tenantRole`
//   (= the company's role `co-<slug>`); project-level Entities also carry `projectId`.
// - Every operation is Custom. A rule set for people always starts with
//   `tenantRole In Auth.roles`; the service identity (role `cpm-service`) has its own rule set.
// - Delete is Custom with no rule set: nobody deletes (records are voided).
// - `blocks data rules deploy` matches live policies by schema + policy NAME and never deletes a
//   live policy that is not in rules.json. When a policy is dropped or renamed here, delete the old
//   one by id (`blocks data rules policy get <schema>` → `blocks data rules policy delete <id>`),
//   then deploy again, and compare with `blocks data rules pull` (it overwrites rules.json, so
//   regenerate after). Seen 2026-11-22: old "company-member" reads and the Company admin edit stayed live.
// - Blocks has no Enum or "required" in the schema file: enums are Strings (values listed in the
//   docs, checked in Functions); required fields are enforced by the Functions that write them.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "blocks", "data");
const schemasDir = join(root, "schemas");

// ---------- field helpers ----------
const f = (name, type, isArray = false) => ({ name, type, isArray });
const str = (...names) => names.map((n) => f(n, "String"));
const id = (...names) => names.map((n) => f(n, "ID"));
const date = (...names) => names.map((n) => f(n, "DateTime"));
const bool = (...names) => names.map((n) => f(n, "Boolean"));
const int = (...names) => names.map((n) => f(n, "Int"));

const TENANT = [f("tenantRole", "String")];
const PROJECT = [...TENANT, f("projectId", "ID")];

// ---------- Dtos (embedded, schemaType 2) ----------
const dtos = {
  Address: [...str("street", "postalCode", "city", "region", "country")],
  Discipline: [...str("code", "name", "sheetPrefix")],
  // A trade category for punch items (functions/_shared/trades.js): EL Electrical, #f59e0b, active.
  TradeCategory: [...str("code", "name", "colour"), ...bool("isActive")],
  // One line of a punch item's checklist (Block A, Part 2): who ticked it and when.
  // skipped: the daily log's "Not today" answer (2026-12-13).
  ChecklistEntry: [...str("id", "text"), ...bool("done", "skipped"), ...id("doneByUserId"), ...str("doneByName"), ...date("doneAt")],
  // A checklist template the PM keeps in Project settings; `items` are the line texts. everyDay: a
  // daily log template that goes on every new day's log. In inspection templates a line starting
  // with "#" is a section heading for the lines after it.
  ChecklistTemplate: [...str("id", "name"), f("items", "String", true), ...bool("everyDay")],
  // One line of an inspection (Inspections, Part 1): its section, the answer and who gave it.
  // result: open | pass | fail | na. A failed line needs a note; punchItemId once it became one.
  InspectionLine: [...str("id", "section", "text", "result", "note"), f("photoIds", "ID", true), ...id("punchItemId", "answeredByUserId"), ...str("answeredByName"), ...date("answeredAt")],
  // A place on the site (Block E, Part 1): level 1 a building, 2 a level, 3 a room or zone; parentCode
  // points one level up ("" for a building). Punch items, RFIs and crew rows carry the code.
  Place: [...str("code", "name", "parentCode"), ...int("level", "sortOrder")],
  ProjectSettings: [
    ...int("rfiDefaultDueWorkingDays", "submittalReviewWorkingDays", "punchDefaultDueDays"),
    ...id("rfiManagerUserId"),
    f("drawingDistributionUserIds", "ID", true),
    f("disciplines", "Discipline", true),
    f("trades", "TradeCategory", true), // empty = the default list (trades.js DEFAULT_TRADES)
    f("punchChecklists", "ChecklistTemplate", true), // checklist templates for punch items (none by default)
    f("dailyLogChecklists", "ChecklistTemplate", true), // checklist templates for daily logs (2026-12-13)
    f("inspectionTemplates", "ChecklistTemplate", true), // inspection templates (Inspections, Part 1)
    f("places", "Place", true), // the Building › Level › Room tree (Project settings › Places)
    ...str("changeOrderApprover") // owner-viewer | project-manager
  ],
  // Holiday and WorkingCalendar: unused since 7 Dec 2026 (working days are Monday to Friday, no holidays);
  // kept so rows written before then still load. Nothing reads or writes Project.calendar.
  Holiday: [...date("date"), ...str("name", "source")],
  WorkingCalendar: [
    ...str("country", "region"),
    f("weekendDays", "Int", true),
    f("holidays", "Holiday", true),
    ...date("holidaysLoadedUntil")
  ],
  LastChange: [
    ...str("kind", "nonce", "fromStatus", "toStatus"),
    ...id("previousBallUserId", "actorUserId"),
    ...str("reason", "before", "after")
  ],
  Attachment: [
    ...id("fileId"),
    ...str("fileName", "contentType"),
    ...int("sizeBytes"),
    ...id("thumbnailFileId", "uploadedBy"),
    ...date("uploadedAt")
  ],
  // Revision impact (docs/architecture/02-drawings.md §4.7): one area of a sheet that changed
  // between two revisions, as fractions 0..1 of the page (origin top left, like pins).
  ChangeArea: [f("x", "Float"), f("y", "Float"), f("w", "Float"), f("h", "Float")],
  // One priced line of a change order (08-change-orders.md): the cost code it moves money on.
  // Meetings (docs/R2_MEETINGS_PLAN.md): who was there, and one agreed action. An action becomes a
  // Task when the minutes are issued (taskId, taskNumber); `source` is the sentence it came from.
  MeetingAttendee: [...id("userId"), ...str("name", "companyName")],
  MeetingAction: [...str("id", "title", "details"), ...id("ownerUserId"), ...str("ownerName", "dueDate", "source"), ...id("taskId"), ...str("taskNumber")],
  ChangeOrderLine: [...id("costCodeId"), ...str("costCode", "description"), f("amount", "Float")],
  // One version of a document (newest last). A restored version points at the same file.
  DocVersion: [
    ...int("versionNo"),
    ...id("fileId"),
    ...str("fileName", "contentType"),
    ...int("sizeBytes"),
    ...id("uploadedBy"),
    ...str("uploadedByName", "note"),
    ...date("uploadedAt"),
    ...int("restoredFrom")
  ],
  // Daily logs (docs/architecture/05-daily-logs.md). Rows carry a client-made `rowId`.
  WeatherSnapshot: [
    ...str("source", "place", "condition", "summary"), // source: open-meteo | manual; condition: clear | partlyCloudy | cloudy | fog | drizzle | rain | snow | thunderstorm
    ...date("fetchedAt"),
    f("tempMinC", "Float"),
    f("tempMaxC", "Float"),
    f("precipitationMm", "Float"),
    f("windMaxKph", "Float")
  ],
  ManpowerEntry: [
    ...str("rowId"),
    ...id("companyId"),
    ...str("companyName", "trade"),
    ...int("headcount"),
    f("hours", "Float"),
    ...str("workDone", "location", "placeCode")
  ],
  EquipmentEntry: [...str("rowId", "name"), ...int("quantity"), f("hoursUsed", "Float"), ...str("status", "notes")], // status: working | idle | broken
  DeliveryEntry: [...str("rowId", "time", "supplier", "material", "quantity", "deliveryNoteNo")],
  VisitorEntry: [...str("rowId", "name", "organisation", "purpose", "timeIn", "timeOut")],
  DelayEntry: [...str("rowId", "type", "description"), f("durationHours", "Float")], // type: weather | material | labour | design | owner | inspection | access | other
  SafetyObservation: [...str("rowId", "type", "description", "actionTaken")] // type: observation | nearMiss | incident | toolboxTalk | inspection
};

// ---------- Entities (schemaType 1) ----------
const entities = {
  // The customer itself (relation = self, exactly one) and its partner companies.
  Company: [
    ...TENANT,
    ...str("name", "legalName", "vatId", "relation"), // relation: self | sub | design | owner | supplier
    f("tradeCodes", "String", true),
    f("address", "Address"),
    ...str("defaultLanguage", "brandColor", "status"), // status: active | inactive
    ...id("logoFileId"),
    // Branding (Block B part 3): the logo's public link (a Public Storage file, so emails can show
    // it) and the footer line on reports and emails ("" = built from legal name, address, VAT id).
    ...str("logoUrl", "letterheadFooter"),
    ...bool("isVoided")
  ],
  // One row per person in the company organization (staff and outside parties).
  OrgMember: [
    ...TENANT,
    ...id("userId"),
    ...str("email", "firstName", "lastName", "displayName", "phone", "jobTitle"),
    ...id("companyId"),
    ...str("companyName", "companyRelation", "orgRole"), // orgRole: staff | external
    ...str("defaultRole"), // project role slug used when the person is added to a project
    ...bool("isCompanyAdmin", "canCreateProjects"),
    ...str("status"), // invited | active | deactivated | removed
    ...id("invitedByUserId"),
    ...date("invitedAt", "inviteExpiresAt"),
    ...str("signupLinkId"),
    ...date("joinedAt", "removedAt"),
    ...str("removedReason")
  ],
  Project: [
    ...TENANT,
    ...str("number", "name", "description"),
    f("address", "Address"),
    f("location", "GeoJson"),
    ...str("status"), // active | onHold | completed | archived
    ...date("startDate", "endDate"),
    ...str("currency", "timezone", "locale", "defaultLanguage", "clientName"),
    ...str("stage", "projectType"), // stage: preconstruction | construction | closeout (as on the demo app)
    f("contractValue", "Float"),
    f("settings", "ProjectSettings"),
    f("calendar", "WorkingCalendar"), // unused since 7 Dec 2026, see WorkingCalendar above
    ...str("lastDailyLogDate"),
    ...id("createdByUserId", "logoFileId"),
    ...date("retentionUntil")
  ],
  ProjectMember: [
    ...PROJECT,
    ...id("userId", "orgMemberId"),
    ...str("email", "displayName"),
    ...id("companyId"),
    ...str("companyName", "companyRelation", "trade"),
    ...str("role", "status"), // role: project role slug; status: active | removed
    ...bool("isBallInCourtEligible"),
    ...date("joinedAt", "removedAt"),
    ...str("removedReason", "roleBeforeArchive")
  ],
  Sequence: [
    ...PROJECT,
    ...str("key", "prefix"), // key: rfi | submittal | punchItem | changeEvent | changeOrder
    ...int("padWidth"),
    ...str("targetSchema"),
    ...int("lastValue"),
    ...str("claimRef"),
    ...date("claimedAt")
  ],
  ActivityEvent: [
    ...PROJECT,
    ...str("recordType"),
    ...id("recordId"),
    ...str("recordNumber", "action"),
    ...id("actorUserId"),
    ...str("actorName"),
    ...date("at"),
    ...str("fromStatus", "toStatus"),
    f("changedFields", "String", true),
    ...str("beforeJson", "afterJson", "summary", "reason", "source", "correlationId")
  ],
  // RFIs (docs/architecture/03-rfis.md, part 1). Written only by the rfis Function, so the
  // creator is stored in createdByUserId (Blocks' own CreatedBy is the service identity).
  // Dates without a time (dueDate) are "yyyy-MM-dd" strings in the project's timezone.
  Rfi: [
    ...PROJECT,
    ...str("number"), // RFI-007; empty while a draft (numbered on submit)
    ...int("seq", "version"), // version: +1 on every update, the compare-and-set guard
    ...str("clientRequestId", "subject", "question", "suggestedAnswer"),
    ...str("status", "priority"), // status: draft | open | answered | closed | void; priority: low | normal | high
    ...str("discipline", "location", "placeCode", "dueDate"), // placeCode: Project settings › Places
    ...id("managerUserId"),
    f("assigneeUserIds", "ID", true),
    f("distributionUserIds", "ID", true),
    ...id("ballInCourtUserId", "ballInCourtCompanyId"),
    ...str("ballInCourtName", "ballInCourtRole"), // role: creator | manager | assignee | none
    ...id("createdByUserId", "createdByCompanyId"),
    ...str("createdByName"),
    ...date("createdAt", "openedDate", "answeredDate", "closedDate"),
    ...id("closedByUserId", "officialResponseId"),
    ...str("officialAnswerText"),
    ...str("costImpact", "scheduleImpact"), // no | yes | tbd
    f("costImpactAmount", "Float"),
    ...int("scheduleImpactDays", "responseCount"),
    ...str("internalNote"),
    ...date("lastResponseAt"),
    f("attachments", "Attachment", true), // files of the question (Part 3); kept once submitted
    // Reminders (Part 4): the due date the "due soon" reminder was sent for, and the project-local
    // day ("yyyy-MM-dd") of the last overdue reminder. Written only by the reminder run.
    ...str("dueSoonNotifiedFor", "overdueNoticeLastDate"),
    f("lastChange", "LastChange"),
    ...bool("isVoided"),
    ...str("voidReason", "searchText"),
    // An architect's answer that comes with a new drawing revision (docs/RFI_ANSWER_WITH_REVISION_PLAN.md):
    // the revision waiting for approval, or rejected, while it is set. Blocks Close.
    ...id("waitingRevisionId")
  ],
  RfiResponse: [
    ...PROJECT,
    ...id("rfiId"),
    ...str("rfiNumber", "body"),
    ...id("authorUserId", "authorCompanyId"),
    ...str("authorName", "authorRole"),
    ...date("postedAt"),
    ...bool("isOfficial"),
    ...id("markedOfficialByUserId"),
    ...date("markedOfficialAt"),
    ...str("source"), // app | email (R3)
    f("attachments", "Attachment", true),
    f("mentionUserIds", "ID", true), // people named with @ in the response (Block A, part 3)
    f("revisionIds", "ID", true), // drawing revisions this response comes with (RFI_ANSWER_WITH_REVISION_PLAN)
    ...bool("isVoided"),
    ...str("voidReason")
  ],
  // A person's notification settings in one company (docs/architecture/10 §2, simplified for the
  // MVP: email on or off; the bell is always on). Written and read only by the Functions.
  NotificationPreference: [
    ...TENANT,
    ...id("userId"),
    ...bool("emailEnabled"),
    ...bool("reminderEmails"), // due-soon and overdue reminders by email (only while emailEnabled); unset = on
    ...date("updatedAt")
  ],
  // Documents (docs/architecture/09-photos-and-documents.md, changed: files belong to the service
  // identity, so folders, versions and trash are records here, written only by the documents
  // Function). A project gets the seven standard folders on first open.
  DocFolder: [
    ...PROJECT,
    ...str("key", "name"), // key: contracts | specifications | … for the standard folders, "" for new ones
    ...int("sortOrder", "version"),
    f("viewRoles", "String", true), // project roles that see it (PM and DC always do)
    f("uploadRoles", "String", true), // project roles that upload, version, move and rename in it
    ...id("createdByUserId"),
    ...date("createdAt"),
    f("lastChange", "LastChange"),
    ...bool("isVoided")
  ],
  Document: [
    ...PROJECT,
    ...id("folderId"),
    ...str("name", "nameKey", "ext", "contentType"), // nameKey: lower-case name, one live file per name per folder
    ...int("currentVersion", "sizeBytes", "version"), // version: compare-and-set guard
    f("versions", "DocVersion", true),
    ...id("createdByUserId", "createdByCompanyId", "updatedByUserId"),
    ...str("createdByName", "updatedByName"),
    ...date("createdAt", "updatedAt"),
    ...bool("trashed"), // never deleted: trash keeps it restorable
    ...date("trashedAt"),
    ...id("trashedByUserId", "trashedFromFolderId"),
    ...str("trashedByName"),
    f("lastChange", "LastChange"),
    ...str("searchText")
  ],
  // Photos (docs/architecture/09 §2, DOC-01): one record per photo, written only by the photos
  // Function. Three files: the original as taken (EXIF kept), a 1600 px copy for viewing and a
  // 320 px copy for the grid, both made in the browser (a type the browser can't draw, such as
  // HEIC on most desktops, has only the original). Sheet pins come with the Drawings step.
  // Drawings (docs/architecture/02-drawings.md, changed like the other modules: files belong to
  // the service identity and every record is written only by the drawings Function).
  // One register row per sheet number; its revisions are never overwritten.
  Sheet: [
    ...PROJECT,
    ...str("sheetNumber", "sheetNumberKey", "sortKey", "title", "discipline", "setName"), // key: upper case, no spaces
    ...int("version", "revisionCount"), // version: compare-and-set guard (every publish and edit)
    ...id("currentRevisionId", "currentFileId", "currentThumbFileId"),
    ...str("currentRevisionLabel", "lastIssuedDate"), // lastIssuedDate: yyyy-MM-dd
    ...int("currentRevisionIndex"),
    ...id("createdByUserId"),
    ...date("createdAt", "updatedAt"),
    f("lastChange", "LastChange"),
    ...bool("isVoided"),
    ...str("voidReason", "searchText")
  ],
  SheetRevision: [
    ...PROJECT,
    ...id("sheetId"),
    ...str("sheetNumber", "revisionLabel", "issuedDate", "note", "status"), // status: current | superseded | void | pending | rejected
    ...int("revisionIndex", "sizeBytes"), // revisionIndex: 1..n in order of issue
    ...id("fileId", "thumbFileId"),
    ...str("fileName"),
    f("pageWidthPt", "Float"), // page size after rotation, from pdf.js in the browser
    f("pageHeightPt", "Float"),
    // Scale (F3, docs/R2_DRAWINGS_PLAN.md): the real width in metres the whole page covers, so a length
    // on the sheet in page fractions becomes metres. scaleSource: paper (a 1:n scale on a true-size PDF,
    // scaleLabel "1:100") | calibrated (two points and a known length). 0 = no scale yet.
    f("scaleWidthMetres", "Float"),
    ...str("scaleLabel", "scaleSource", "scaleSetByName"),
    ...id("scaleSetByUserId"),
    ...date("scaleSetAt"),
    // Sheet links (F4): sheet numbers in the drawing's text are found in the browser each time; only the
    // hand-made changes are kept here, as JSON { add: [{ x, y, w, h, to }], hide: ["A101@512,388"] }.
    ...str("linkEdits", "linksEditedByName"),
    ...date("linksEditedAt"),
    // Search (F7): the drawing's text, read in the browser (pdf.js) at upload or later, one line per
    // line of text, up to 20 000 characters, kept BASE64 (UTF-8): the gateway's firewall refuses plain
    // drawing text. textReadAt set = read (pageText "" = a scan, nothing to read).
    ...str("pageText"),
    ...date("textReadAt"),
    ...id("uploadedByUserId", "uploadedByCompanyId"),
    ...str("uploadedByName"),
    ...date("uploadedAt", "supersededAt", "voidedAt"),
    ...id("voidedByUserId"),
    f("lastChange", "LastChange"),
    ...bool("isVoided"),
    ...str("voidReason"),
    // Revision impact: the browser compares this revision with the previous one and saves where
    // the drawing changed. changesStatus: first | pending | compared | redrawn | notComparable | failed
    ...str("changesStatus"),
    f("changeAreas", "ChangeArea", true),
    ...date("changesComparedAt"),
    ...id("changesComparedByUserId"),
    // Approval of a designer's revision (docs/RFI_ANSWER_WITH_REVISION_PLAN.md): a designer's upload is
    // `pending` until the PM, superintendent or document controller approves (-> current) or rejects it
    // (-> rejected, with the reason). basedOnRevisionIndex: the current revision when it was proposed.
    // rfiIds: the RFIs this revision was issued for.
    f("rfiIds", "ID", true),
    ...int("basedOnRevisionIndex"),
    ...id("reviewedByUserId"),
    ...str("reviewedByName", "rejectReason"),
    ...date("reviewedAt")
  ],
  // A pin belongs to the sheet and shows on every revision from fromRevisionIndex up to
  // toRevisionIndex (0 = still open). Moving a pin on a newer revision closes the old row.
  Pin: [
    ...PROJECT,
    ...id("sheetId"),
    ...int("fromRevisionIndex", "toRevisionIndex", "version"),
    f("x", "Float"), // 0..1 of the rotated page, origin top left
    f("y", "Float"),
    ...str("linkedRecordType", "linkedRecordNumber"), // rfi | punchItem
    ...id("linkedRecordId", "createdByUserId", "createdByCompanyId", "movedFromPinId"),
    ...str("createdByName"),
    ...date("createdAt", "voidedAt"),
    ...id("voidedByUserId"),
    f("lastChange", "LastChange"),
    ...bool("isVoided"),
    // Revision impact: someone checked that the pin still fits the revision with this index.
    ...int("checkedRevisionIndex"),
    ...id("checkedByUserId"),
    ...str("checkedByName"),
    ...date("checkedAt")
  ],
  // A markup drawn on a sheet (F2, docs/R2_DRAWINGS_PLAN.md): cloud, box, arrow, pen or text, private to
  // the person who drew it until they share it with the team. Like a pin it belongs to the sheet and
  // shows from fromRevisionIndex up to toRevisionIndex (0 = still open); on a newer revision its author
  // says it still fits (checkedRevisionIndex) or ends it there (toRevisionIndex).
  // points: page fractions (0..1 of the rotated page, origin top left), x,y pairs: box/cloud/arrow
  // [x1, y1, x2, y2], pen [x, y, x, y, …], text [x, y]. kind: cloud | box | arrow | pen | text | distance | path | area (F3 measurements: lengths from the revision scale);
  // color: red | blue | green | amber; visibility: private | shared.
  DrawingMarkup: [
    ...PROJECT,
    ...id("sheetId"),
    ...int("fromRevisionIndex", "toRevisionIndex", "checkedRevisionIndex", "version"),
    ...str("kind", "color", "text", "visibility"),
    f("points", "Float", true),
    ...id("createdByUserId", "createdByCompanyId", "sharedByUserId", "voidedByUserId", "checkedByUserId"),
    ...str("createdByName"),
    ...date("createdAt", "updatedAt", "sharedAt", "voidedAt", "checkedAt"),
    f("lastChange", "LastChange"),
    ...bool("isVoided")
  ],
  // Revision impact: one row per subcontractor company and revision. "opened" when someone of the
  // company first opens the revision, "confirmed" when they confirm they build to it.
  RevisionAck: [
    ...PROJECT,
    ...id("sheetId", "revisionId", "companyId"),
    ...int("revisionIndex", "version"),
    ...str("sheetNumber", "revisionLabel", "companyName", "status"), // status: opened | confirmed
    ...date("openedAt", "confirmedAt", "remindedAt"),
    ...id("openedByUserId", "confirmedByUserId"),
    ...str("confirmedByName"),
    f("lastChange", "LastChange")
  ],
  Photo: [
    ...PROJECT,
    ...id("fileId", "previewFileId", "thumbFileId"),
    ...str("fileName", "contentType"),
    ...int("sizeBytes", "width", "height", "version"), // version: compare-and-set guard
    ...date("takenAt", "uploadedAt"), // takenAt: EXIF date when the photo has one, else the file date
    ...str("yearMonth", "caption", "locationLabel"),
    f("tags", "String", true), // lower case
    ...str("linkedRecordType", "linkedRecordNumber", "linkedRecordLabel", "linkRole"), // type: rfi | punchItem | dailyLog | none; role: general | before | after
    ...id("linkedRecordId", "uploadedByUserId", "uploaderCompanyId"),
    ...str("uploadedByName", "clientRequestId"), // clientRequestId: on the server already, unused
    ...bool("isVoided"), // removed photos stay restorable by the PM and document controller
    ...date("voidedAt"),
    ...id("voidedByUserId"),
    f("lastChange", "LastChange"),
    ...str("searchText")
  ],
  // Punch list (docs/architecture/06-punch-list.md, changed like the other modules: written and
  // read only by the punch Function, which checks the caller's company itself, so no
  // assigneeCompanyUserIds copy and no PunchNotifyMarker). Before and after photos are Photo
  // records linked with linkRole before | after (the photos Function); the item stores none.
  PunchItem: [
    ...PROJECT,
    ...str("number"), // PI-014
    ...int("seq", "version"), // version: +1 on every update, the compare-and-set guard
    ...str("clientRequestId", "title", "description"),
    ...str("status", "priority"), // status: open | inProgress | readyForReview | closed | void; priority: low | normal | high
    ...str("trade", "location", "placeCode", "dueDate"), // placeCode: Project settings › Places; dueDate: yyyy-MM-dd in the project's timezone
    ...id("assigneeCompanyId", "assigneeUserId"),
    ...str("assigneeCompanyName", "assigneeName"),
    ...id("ballInCourtUserId"),
    ...str("ballInCourtName", "ballInCourtRole"), // role: assignee | verifier | none
    ...id("createdByUserId", "createdByCompanyId"),
    ...str("createdByName"),
    ...date("createdAt", "startedAt", "readyAt", "closedAt"),
    ...id("readyByUserId", "closedByUserId"),
    ...int("reopenCount"),
    ...str("lastRejectReason"),
    // After photos count only from this moment on: sending an item back asks for a new one.
    ...date("afterPhotoSince"),
    // Created with a photo still uploading: the item says "photo missing" until one arrives.
    ...bool("photoExpected"),
    ...id("sheetId", "pinId"),
    // The handover checklist (Block A, Part 2): the GC writes it, the GC and the assigned company tick;
    // the item can't be marked ready or closed while a line is open.
    f("checklist", "ChecklistEntry", true),
    // Made from a failed inspection line (Inspections): the inspection and the line.
    ...id("inspectionId", "inspectionLineId"),
    ...str("inspectionNumber"),
    // Batched "assigned to your company" notice (every 15 minutes, Part 4).
    ...bool("notifyPending"),
    ...date("notifyPendingSince"),
    ...str("overdueNoticeLastDate"),
    f("lastChange", "LastChange"),
    ...bool("isVoided"),
    ...date("voidedAt"),
    ...id("voidedByUserId"),
    ...str("voidReason", "searchText")
  ],
  // Submittals (docs/architecture/04-submittals.md, changed like the other modules: written and
  // read only by the submittals Function, which checks the caller's role and company itself, so no
  // responsibleCompanyUserIds copy). One row per number; the current revision's package and the last
  // decision's markups live on the row, every finished step is a SubmittalReview row.
  Submittal: [
    ...PROJECT,
    ...str("number"), // SUB-014
    ...int("seq", "version", "revision"), // version: compare-and-set guard; revision: 0, then +1 per resubmission
    ...str("clientRequestId", "title", "specSection", "specSectionTitle", "type"), // type: shopDrawing | productData | sample | mockup | calculation | certificate | warranty | other
    ...str("status", "decision"), // status: draft | awaitingSubmission | inGcReview | inDesignReview | closed | void; decision: approved | approvedAsNoted | reviseResubmit | rejected
    ...id("responsibleCompanyId", "responsibleUserId", "gcReviewerUserId", "designReviewerUserId"),
    ...str("responsibleCompanyName", "responsibleName", "gcReviewerName", "designReviewerName"),
    ...str("requiredOnSiteDate", "submitByDate", "dueDate"), // yyyy-MM-dd in the project's timezone; dueDate: the current step's
    ...int("leadTimeDays", "gcReviewDays", "designReviewDays"), // lead time in calendar days, review in working days
    ...id("ballInCourtUserId"),
    ...str("ballInCourtName", "ballInCourtRole"), // role: gc | sub | reviewer | none
    f("files", "Attachment", true), // the current revision's package, from the submit step
    f("decisionFiles", "Attachment", true), // the last decision's marked-up files
    f("specFiles", "Attachment", true), // the spec it is checked against, attached from Documents by the PM or DC
    ...str("decisionComment", "description", "internalNotes"),
    ...id("createdByUserId", "createdByCompanyId"),
    ...str("createdByName"),
    ...date("createdAt", "sentAt", "submittedAt", "forwardedAt", "decidedAt", "stepStartedAt"),
    ...id("decidedByUserId"),
    ...str("decidedByName"),
    ...str("dueSoonNotifiedFor", "overdueNoticeLastDate", "submitByNotifiedFor"), // reminder markers (Part 4)
    f("lastChange", "LastChange"),
    ...bool("isVoided"),
    ...date("voidedAt"),
    ...id("voidedByUserId"),
    ...str("voidReason", "searchText")
  ],
  // One finished step of one revision: the submission, the GC check or the design review.
  SubmittalReview: [
    ...PROJECT,
    ...id("submittalId"),
    ...str("submittalNumber"),
    ...int("revision", "stepOrder"), // 1 submit, 2 GC check, 3 design review
    ...str("stepType", "outcome"), // stepType: submit | gcReview | designReview; outcome: submitted | forwarded | returnedIncomplete | approved | approvedAsNoted | reviseResubmit | rejected
    ...str("comment"),
    f("attachments", "Attachment", true),
    ...id("actorUserId", "actorCompanyId"),
    ...str("actorName", "actorRole"),
    ...date("startedAt", "completedAt"),
    ...str("dueDate"),
    ...bool("isVoided")
  ],
  // Comments on a record (punch items first). Written by the module's Function, so the author is
  // stored here (Blocks' own CreatedBy is the service identity).
  Comment: [
    ...PROJECT,
    ...str("recordType"),
    ...id("recordId"),
    ...str("recordNumber", "body"),
    f("attachments", "Attachment", true),
    ...id("authorUserId", "authorCompanyId"),
    ...str("authorName"),
    ...date("postedAt"),
    ...str("visibility"), // all | gcOnly
    f("mentionUserIds", "ID", true),
    ...bool("isVoided"),
    ...str("voidReason")
  ],
  // The site diary: one per project per day (05-daily-logs.md). The general contractor's sections
  // live here; each company's crew lives in its own DailyLogCrew, so companies never overwrite each
  // other. Blocks has no unique index: when two people open an empty day at once, the log saved
  // first (CreatedDate, then ItemId) is the day's log and the other gets `duplicateOf`.
  // A PDF report built in the browser (Block B, part 1): which register, with which filters, the
  // file in Storage, who built it and who it was sent to. Read and written only through the
  // reports Function (a report is seen by its builder, its recipients and the PM).
  Report: [
    ...PROJECT,
    ...str("kind"), // punch | rfi | submittal | dailyLog
    ...str("title", "subtitle", "filtersJson"),
    ...id("companyId"), // set when the report is filtered to one company (its people may receive it)
    ...str("companyName"),
    ...id("fileId"),
    ...str("fileName"),
    ...int("sizeBytes", "pages", "rowCount"),
    ...id("createdByUserId"),
    ...str("createdByName"),
    ...date("createdAt"),
    f("sentToUserIds", "ID", true),
    ...str("sentToNames"),
    ...date("sentAt"),
    ...bool("isVoided")
  ],
  // ---------- Budget and change orders (Blocks C/D, basic version; 07-budget.md, 08-change-orders.md) ----------
  // Every row below is written only by the budget and change-orders Functions. Money is a Float in
  // whole currency units (the Functions compute in integer cents and round once).
  // A cost code of one project: "03 30 00 Cast-in-place concrete" in division "03 Concrete".
  CostCode: [
    ...PROJECT,
    ...str("code", "name", "division"),
    ...bool("isActive"),
    ...int("sortOrder")
  ],
  // The project's one budget: draft while the PM fills it in, locked once approved. After the
  // lock only approved change orders move it. `rev` +1 on every change (compare-and-set).
  Budget: [
    ...PROJECT,
    ...str("status", "currency"), // status: draft | locked
    ...int("rev", "lineCount"),
    f("originalAmount", "Float"),
    f("approvedChanges", "Float"),
    f("pendingChanges", "Float"),
    ...date("lockedAt", "unlockedAt"),
    ...id("lockedByUserId"),
    ...str("lockedByName")
  ],
  // One line per cost code: the original amount, what approved change orders added (from the
  // ledger), and what pending ones would add.
  BudgetLine: [
    ...PROJECT,
    ...id("budgetId", "costCodeId"),
    ...str("costCode", "costCodeName", "division", "description"),
    f("originalAmount", "Float"),
    f("approvedChanges", "Float"),
    f("pendingChanges", "Float"),
    ...int("sortOrder"),
    ...bool("createdByChangeOrder", "isVoided")
  ],
  // The ledger: one row per change order line applied to (or reversed from) a budget line. `key`
  // = "<changeOrderId>:<costCodeId>:apply|reversal", so applying twice writes nothing twice.
  BudgetLineChange: [
    ...PROJECT,
    ...str("key", "kind"), // kind: apply | reversal
    ...id("budgetLineId", "costCodeId", "changeOrderId"),
    ...str("changeOrderNumber"),
    f("amount", "Float"),
    ...date("appliedAt")
  ],
  // Meeting minutes (docs/R2_MEETINGS_PLAN.md): a draft the contractor's team writes (by hand or from
  // an AI draft of pasted notes), then issues. Issued minutes are a record and aren't edited.
  // notesB64: the pasted notes or transcript, UTF-8 as base64 (the firewall drops some plain text).
  Meeting: [
    ...PROJECT,
    ...str("number"), // MTG-004
    ...int("seq", "version"),
    ...str("clientRequestId", "title", "heldOn", "location"), // heldOn: yyyy-MM-dd
    f("attendees", "MeetingAttendee", true),
    ...str("guests", "notesB64", "summary"),
    f("decisions", "String", true),
    f("actions", "MeetingAction", true),
    f("openQuestions", "String", true),
    ...str("status"), // draft | issued | void
    ...bool("aiDrafted"),
    f("attachments", "Attachment", true), // files of the minutes: uploaded, or attached from Documents
    ...id("createdByUserId", "issuedByUserId"),
    ...str("createdByName", "issuedByName"),
    ...date("createdAt", "issuedAt"),
    f("lastChange", "LastChange")
  ],
  // A task: one thing one person owes by a date, from a meeting or on its own.
  Task: [
    ...PROJECT,
    ...str("number"), // TSK-012
    ...int("seq", "version"),
    ...str("clientRequestId", "title", "details"),
    ...id("assigneeUserId", "assigneeCompanyId"),
    ...str("assigneeName", "assigneeCompanyName", "dueDate"), // dueDate: yyyy-MM-dd or empty
    ...str("status"), // open | done | void
    ...id("meetingId"),
    ...str("meetingNumber"),
    ...id("createdByUserId", "doneByUserId"),
    ...str("createdByName", "doneByName", "doneNote"),
    ...date("createdAt", "doneAt"),
    f("lastChange", "LastChange")
  ],
  // A change order: priced lines per cost code, sent to one approver (the owner for an owner
  // change, the PM for an internal one), approved or rejected with a comment. The change event of
  // the full design is folded in as `origin` + `rfiId` for this basic version.
  ChangeOrder: [
    ...PROJECT,
    ...str("number"), // CO-004; empty while a draft (numbered on first save, like punch items)
    ...int("seq", "version", "revision"),
    ...str("clientRequestId", "title", "description", "reason"),
    ...str("type", "status"), // type: owner | internal; status: draft | pending | approved | rejected | void
    ...str("origin"), // rfi | owner | design | site | other
    ...id("rfiId"),
    ...str("rfiNumber"),
    f("lines", "ChangeOrderLine", true),
    f("total", "Float"),
    ...int("scheduleImpactDays"),
    ...id("approverUserId"),
    ...str("approverName"),
    ...str("dueDate"), // yyyy-MM-dd, five working days after submit
    ...id("createdByUserId"),
    ...str("createdByName"),
    ...date("createdAt", "submittedAt", "decidedAt"),
    ...id("submittedByUserId", "decidedByUserId"),
    ...str("decidedByName", "decisionComment"),
    ...bool("ownerVisible"),
    f("attachments", "Attachment", true),
    ...str("internalNote"),
    // Has the approved amount reached the budget? not_applied | applied | reversed | failed.
    ...str("budgetState", "budgetError"),
    ...date("budgetAppliedAt"),
    ...str("voidReason", "searchText"),
    f("lastChange", "LastChange")
  ],
  DailyLog: [
    ...PROJECT,
    ...str("logDate", "status"), // logDate: yyyy-MM-dd in the project's timezone; status: draft | submitted
    ...int("version"), // +1 on every update, the compare-and-set guard
    ...bool("isWorkingDay"),
    f("weather", "WeatherSnapshot"),
    f("weatherOverride", "WeatherSnapshot"),
    ...str("siteConditions"), // normal | wet | frozen | flooded | noAccess
    f("equipment", "EquipmentEntry", true),
    f("deliveries", "DeliveryEntry", true),
    f("visitors", "VisitorEntry", true),
    f("delays", "DelayEntry", true),
    f("safety", "SafetyObservation", true),
    ...str("notes"),
    f("checklist", "ChecklistEntry", true), // the day's checklist: each line done or "Not today" (2026-12-13)
    f("manpowerSummary", "ManpowerEntry", true), // every company's crew, frozen at submit
    ...int("totalHeadcount"),
    f("totalHours", "Float"),
    ...date("createdAt", "submittedAt"),
    ...id("createdByUserId", "submittedByUserId"),
    ...str("submittedByName"),
    ...int("correctionCount"),
    ...id("duplicateOf"),
    f("lastChange", "LastChange")
  ],
  // Inspections (Part 1, 2026-12-13): a QA or safety walk, run from a template by the PM or the
  // superintendent; every line pass, fail or N/A; signed off and locked. A re-inspection copies
  // the failed lines into a new one. Written only by the inspections Function.
  Inspection: [
    ...PROJECT,
    ...str("number"), // INS-004
    ...int("seq", "version"), // version: +1 on every update, the compare-and-set guard
    ...str("clientRequestId", "title", "status"), // status: open | signedOff | void
    ...id("templateId"),
    ...str("templateName", "placeCode", "location", "trade"),
    ...id("companyId"), // the company whose work is inspected ("" for a general walk)
    ...str("companyName"),
    ...id("sheetId", "pinId"),
    f("lines", "InspectionLine", true),
    ...int("passCount", "failCount", "naCount", "openCount"),
    ...id("createdByUserId"),
    ...str("createdByName"),
    ...date("createdAt", "signedOffAt"),
    ...id("signedOffByUserId"),
    ...str("signedOffByName", "signOffNote"),
    ...id("reInspectionOf", "reInspectedById"),
    ...str("reInspectionOfNumber", "reInspectedByNumber"),
    f("lastChange", "LastChange"),
    ...bool("isVoided"),
    ...date("voidedAt"),
    ...id("voidedByUserId"),
    ...str("voidReason", "searchText")
  ],
  // One company's crew and notes for one log (05 §2, option C).
  DailyLogCrew: [
    ...PROJECT,
    ...id("dailyLogId"),
    ...str("logDate"),
    ...id("companyId"),
    ...str("companyName", "status"), // status: open | locked (at submit)
    ...int("version"),
    f("manpower", "ManpowerEntry", true),
    ...str("notes"),
    ...id("lastEditedByUserId"),
    ...str("lastEditedByName"),
    ...date("lastEditedAt"),
    ...id("duplicateOf")
  ]
};

// ---------- access rules ----------
// Codes read from portal-made rules (README §2): source 0 Auth / 1 record / 2 static;
// operator 0 equals / 8 in; logicalOperator 0 all / 1 any; operation 0 view .. 3 delete.
const OP = { view: 0, create: 1, edit: 2, delete: 3 };
const inTenant = { leftSource: 1, leftOperand: "tenantRole", operator: 8, rightSource: 0, rightOperand: "roles", rightOperands: ["roles"], staticValue: null, description: null };
const hasRole = (role) => ({ leftSource: 0, leftOperand: "roles", operator: 8, rightSource: 2, rightOperand: "", rightOperands: [], staticValue: role, description: null });

const policy = (schemaName, operation, policyName, rules) => ({
  schemaName,
  policyName,
  policyDescription: "Generated by tools/data-model.mjs",
  policyType: 0,
  operation,
  fieldNames: [],
  ruleGroup: { logicalOperator: 0, rules, nestedGroups: [] },
  priority: 1,
  isAllowPolicy: true
});

// Rule sets per schema and operation (docs/permissions/PERMISSIONS.md).
// - The company's own staff and admins read the company's projects, teams, people and partner
//   companies directly. Partners (role `external`) do NOT: they see only their own projects,
//   through the projects Function's `workspace` action (spec: subcontractors never see unrelated
//   project information).
// - Project content (activity history, comments, and every module after them) is read through
//   Functions that check the person's role on that project, so nobody reads it directly.
// - Every write goes through a Function (the service identity). Company admins have no direct edit
//   on Company: the rule only looked at the stored row, so it let them rewrite the company tag
//   (isolation finding F1).
const SERVICE = ["service", [hasRole("cpm-service")]];
const STAFF = ["company-staff", [inTenant, hasRole("staff")]];
const ADMIN = ["company-admin", [inTenant, hasRole("company-admin")]];

const access = {
  Company: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  OrgMember: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  Project: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  ProjectMember: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  Sequence: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  ActivityEvent: { view: [SERVICE], create: [SERVICE] },
  Comment: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // RFIs: the company's own staff (PMs, superintendents, document controllers) read the list
  // straight from the gateway; their project roles all see every RFI, cost and internal notes
  // (permissions.js). Project-to-project separation inside a company stays app-level, as decided
  // for the tenancy (architecture README §2). Partners (external) read through the rfis Function,
  // which hides cost, notes and RFIs they aren't involved in. Responses stay Function-only.
  Rfi: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  RfiResponse: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Documents: only through the documents Function (folder rules per project role).
  DocFolder: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  Document: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Drawings: only through the drawings Function (subcontractors see only the pins they can open).
  Sheet: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  SheetRevision: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  RevisionAck: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  Pin: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Markups: only through the drawings Function (private ones are their author's alone).
  DrawingMarkup: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Photos: only through the photos Function (subcontractors see their company's photos and
  // photos on records they can open).
  Photo: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Punch list: the company's own staff read the rows straight from the gateway (their project roles
  // see every item); subcontractors read through the punch Function (their company's items only).
  PunchItem: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Submittals: the company's own staff read the register straight from the gateway (their project
  // roles see every submittal and the internal notes); subcontractors read through the submittals
  // Function (their company's only). Review steps stay Function-only.
  Submittal: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  SubmittalReview: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Daily logs: the company's own staff read the calendar, the day's log and every crew straight
  // from the gateway (their project roles see every section, drafts included); subcontractors (own
  // crew only) and owners (submitted logs only) read through the daily-logs Function. Photos and
  // history stay Function-only.
  DailyLog: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  DailyLogCrew: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Inspections: the company's own staff may read them straight from the gateway; subcontractors
  // (their company's) and owners (signed off only) read through the inspections Function.
  Inspection: { view: [STAFF, ADMIN, SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Own settings, read and saved through the projects Function (the caller's id from their token).
  NotificationPreference: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Reports: only through the reports Function (builder, recipients and the PM).
  Report: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Budget and change orders: only through the budget and change-orders Functions (the PM edits,
  // the superintendent reads, the owner sees division totals and owner change orders only).
  CostCode: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  Budget: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  BudgetLine: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  BudgetLineChange: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  ChangeOrder: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  // Meetings and tasks: only through the meetings Function (who sees which minutes and tasks is
  // decided per record there).
  Meeting: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] },
  Task: { view: [SERVICE], create: [SERVICE], edit: [SERVICE] }
};

const security = [];
const policies = [];
for (const [schemaName, ops] of Object.entries(access)) {
  for (const [opName, operation] of Object.entries(OP)) {
    // Every operation Custom; an operation with no rule set allows nobody.
    security.push({ schemaName, operation, policyType: 0, accessLevel: 3, fieldNames: [] });
    for (const [policyName, rules] of ops[opName] ?? []) policies.push(policy(schemaName, operation, policyName, rules));
  }
}

// ---------- write ----------
mkdirSync(schemasDir, { recursive: true });
for (const file of readdirSync(schemasDir)) if (file.endsWith(".json")) rmSync(join(schemasDir, file));
const write = (name, schemaType, fields) =>
  writeFileSync(
    join(schemasDir, `${name}.json`),
    JSON.stringify({ schemaName: name, collectionName: `${name}s`, schemaType, fields }, null, 2) + "\n"
  );
// The CLI pushes schema files alphabetically, and a schema can only use a Dto that already
// exists on the server (Project < ProjectSettings; ProjectSettings < TradeCategory). On a fresh
// environment run `node tools/data-model.mjs --dtos-only` + `blocks data schema push` first, then
// the full run. A NEW Dto that sorts after the schema using it goes first on its own:
// `node tools/data-model.mjs --only TradeCategory` + push, then the full run + push.
const dtosOnly = process.argv.includes("--dtos-only");
const onlyAt = process.argv.indexOf("--only");
const only = onlyAt >= 0 ? new Set((process.argv[onlyAt + 1] ?? "").split(",").filter(Boolean)) : undefined;
if (only) for (const name of only) if (!dtos[name] && !entities[name]) throw new Error(`--only: unknown schema ${name}`);
const wanted = (name) => !only || only.has(name);
for (const [name, fields] of Object.entries(dtos)) if (wanted(name)) write(name, 2, fields);
if (!dtosOnly) for (const [name, fields] of Object.entries(entities)) if (wanted(name)) write(name, 1, fields);
writeFileSync(join(root, "rules.json"), JSON.stringify({ security, policies }, null, 2) + "\n");

console.log(`schemas: ${Object.keys(dtos).length} Dto + ${Object.keys(entities).length} Entity; security ${security.length}; policies ${policies.length}`);
