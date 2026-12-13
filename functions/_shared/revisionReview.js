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
const rrHtml = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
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
          DisplayName: rrHtml(m.displayName || ""),
          Heading: rrHtml(subject),
          Text: rrHtml(text),
          ProjectName: rrHtml(c.project?.name || ""),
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
