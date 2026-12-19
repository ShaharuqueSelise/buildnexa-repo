// Submittals. The register is read two ways:
// - The company's own staff (PMs, superintendents, document controllers) read it straight from the
//   Data Gateway with their own token: the Submittal access rules let staff and company admins read
//   their company's rows, and those project roles see every submittal and the internal notes. The
//   same draft rule as the Function applies (drafts only for the PM and the document controller),
//   and the New submittal form's pickers come from the shared workspace read.
// - Partners (subcontractors, designers, owners) read through the submittals Function, which
//   hides other companies' submittals and the internal notes.
// The detail and every write stay on the Function (functions/submittals). Every change answers with
// the submittal's full detail, which goes straight into the cache, so the screen updates without a
// second call.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { enqueue, outboxEntries, useOutbox } from "../../lib/outbox";
import type { OutboxEntry } from "../../lib/outbox";
import { blocksClient } from "../../lib/blocks/client";
import { FUNCTIONS, callFunction } from "../../lib/blocks/functions";
import { projectCan } from "../../lib/permissions";
import { addDays, addWorkingDays, todayIso } from "../../lib/workdays";
import type { Attachment, FileLinks, NewAttachment, UploadRequest, UploadSlot } from "../files/files";
import { useWorkspace } from "../projects/projectsApi";
import type { ProjectRow, TeamRow } from "../projects/projectsApi";
import { deviceTimeZone } from "../../lib/region";

export type SubmittalStatus = "draft" | "awaitingSubmission" | "inGcReview" | "inDesignReview" | "closed" | "void";
export type SubmittalDecision = "approved" | "approvedAsNoted" | "reviseResubmit" | "rejected";
export type SubmittalType = "shopDrawing" | "productData" | "sample" | "mockup" | "calculation" | "certificate" | "warranty" | "other";

export const SUBMITTAL_TYPES: SubmittalType[] = ["shopDrawing", "productData", "sample", "mockup", "calculation", "certificate", "warranty", "other"];
export const SUBMITTAL_DECISIONS: SubmittalDecision[] = ["approved", "approvedAsNoted", "reviseResubmit", "rejected"];
export const SUBMITTAL_OPEN: SubmittalStatus[] = ["draft", "awaitingSubmission", "inGcReview", "inDesignReview"];

export type SubmittalRow = {
  ItemId: string;
  projectId: string;
  number: string;
  seq?: number;
  version?: number;
  revision: number;
  title: string;
  specSection: string;
  specSectionTitle?: string;
  type: SubmittalType;
  status: SubmittalStatus;
  decision?: SubmittalDecision | "";
  responsibleCompanyId: string;
  responsibleCompanyName?: string;
  responsibleUserId?: string;
  responsibleName?: string;
  gcReviewerUserId?: string;
  gcReviewerName?: string;
  designReviewerUserId?: string;
  designReviewerName?: string;
  requiredOnSiteDate: string;
  submitByDate: string;
  dueDate?: string;
  leadTimeDays: number;
  gcReviewDays: number;
  designReviewDays: number;
  ballInCourtUserId?: string;
  ballInCourtName?: string;
  ballInCourtRole?: "gc" | "sub" | "reviewer" | "none";
  files: Attachment[];
  decisionFiles: Attachment[];
  decisionComment?: string;
  description?: string;
  /** Only for the PM, the superintendent and the document controller. */
  internalNotes?: string;
  createdByUserId: string;
  createdByName?: string;
  createdAt: string;
  sentAt?: string;
  submittedAt?: string;
  forwardedAt?: string;
  decidedAt?: string;
  decidedByName?: string;
  stepStartedAt?: string;
  isVoided?: boolean;
  voidReason?: string;
  // Worked out by the Function:
  overdue: boolean;
  /** Not submitted yet and the submit-by date has passed. */
  submitLate: boolean;
};

export type SubmittalPerson = { userId: string; displayName: string; companyName: string; role: string };
export type SubmittalCompany = { companyId: string; companyName: string; trade: string; people: { userId: string; displayName: string }[] };

export type SubmittalList = {
  role: string;
  archived: boolean;
  today: string;
  can: { create: boolean; seesAllCompanies: boolean; seeInternal: boolean };
  defaults: { gcReviewDays: number; designReviewDays: number };
  /** The pickers of the New submittal form (only for the PM and the document controller). */
  companies: SubmittalCompany[];
  reviewers: SubmittalPerson[];
  gcReviewers: SubmittalPerson[];
  submittals: SubmittalRow[];
};

export type SubmittalCan = {
  edit: boolean;
  send: boolean;
  submit: boolean;
  onBehalf: boolean;
  forward: boolean;
  returnToSub: boolean;
  decide: boolean;
  newRevision: boolean;
  void: boolean;
  comment: boolean;
  distribute: boolean;
  seeInternal: boolean;
};

export type SubmittalStep = {
  ItemId: string;
  revision: number;
  stepOrder: number;
  stepType: "submit" | "gcReview" | "designReview";
  outcome: "submitted" | "forwarded" | "returnedIncomplete" | SubmittalDecision;
  comment: string;
  attachments: Attachment[];
  actorUserId: string;
  actorName: string;
  actorRole: string;
  startedAt?: string;
  completedAt: string;
  dueDate: string;
};

export type SubmittalComment = { /** Still in the outbox (A3): not saved yet, or refused. */ outbox?: "sending" | "failed"; ItemId: string; body: string; attachments: Attachment[]; authorUserId: string; authorName: string; postedAt: string; mentions?: { userId: string; displayName: string }[] };
export type SubmittalHistory = { ItemId: string; action: string; actorName?: string; at: string; summary?: string; reason?: string; fromStatus?: string; toStatus?: string };
export type SubmittalNotified = { bell: number; email: number; failed: string[] };

export type SubmittalDetail = {
  role: string;
  today: string;
  linksExpireAt: string;
  submittal: SubmittalRow;
  can: SubmittalCan;
  steps: SubmittalStep[];
  comments: SubmittalComment[];
  /** The people who can be mentioned in a comment on this submittal. */
  people?: { userId: string; displayName: string; role: string; companyName: string }[];
  history: SubmittalHistory[];
  files: FileLinks;
};

/** What the New submittal form sends. */
export type SubmittalInput = {
  title: string;
  specSection: string;
  specSectionTitle: string;
  type: SubmittalType;
  responsibleCompanyId: string;
  responsibleUserId?: string;
  designReviewerUserId: string;
  gcReviewerUserId?: string;
  requiredOnSiteDate: string;
  leadTimeDays: number;
  gcReviewDays: number;
  designReviewDays: number;
  description?: string;
  internalNotes?: string;
};

const listKey = (projectId?: string) => ["submittals", projectId ?? ""];
const detailKey = (projectId?: string, submittalId?: string) => ["submittal", projectId ?? "", submittalId ?? ""];
const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.submittals, body);

// ---------- the staff path: one gateway read, presented as the Function presents it ----------
const ATT = "{ fileId thumbnailFileId fileName contentType sizeBytes uploadedBy uploadedAt }";
// The Function's SUB_FIELDS without the tag and the request id.
const SUB_FIELDS =
  "ItemId projectId number seq version revision title specSection specSectionTitle type status decision " +
  "responsibleCompanyId responsibleUserId gcReviewerUserId designReviewerUserId responsibleCompanyName responsibleName gcReviewerName designReviewerName " +
  "requiredOnSiteDate submitByDate dueDate leadTimeDays gcReviewDays designReviewDays ballInCourtUserId ballInCourtName ballInCourtRole " +
  `files ${ATT} decisionFiles ${ATT} decisionComment description internalNotes createdByUserId createdByCompanyId createdByName ` +
  "createdAt sentAt submittedAt forwardedAt decidedAt stepStartedAt decidedByUserId decidedByName isVoided voidedAt voidedByUserId voidReason";
const LIST_QUERY = `query submittalList($input: DynamicQueryInput) { getSubmittals(input: $input) { items { ${SUB_FIELDS} } } }`;

type StoredRow = Omit<SubmittalRow, "overdue" | "submitLate" | "revision" | "files" | "decisionFiles"> & { revision?: number; files?: Attachment[]; decisionFiles?: Attachment[] };
type ListResponse = { data?: { getSubmittals?: { items?: StoredRow[] } }; errors?: { message?: string }[] };

const ACTIVE_STEP: SubmittalStatus[] = ["awaitingSubmission", "inGcReview", "inDesignReview"];
const DEFAULT_GC_DAYS = 3;
const DEFAULT_DESIGN_DAYS = 10;
const MAX_REVIEW_DAYS = 60;

/** Today in the project's timezone, as the Function counts it. */
function todayIn(timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || deviceTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return todayIso();
  }
}

const personRow = (m: TeamRow): SubmittalPerson => ({ userId: m.userId, displayName: m.displayName ?? "", companyName: m.companyName ?? "", role: m.role });
// Designers review; the PM also holds submittal.review but manages the register.
const isDesigner = (m: TeamRow) => projectCan(m.role, "submittal.review") && !projectCan(m.role, "submittal.manage");

/** The companies a submittal can go to: every company with a field user on the team (the Function's companiesOf). */
function companiesOf(team: TeamRow[]): SubmittalCompany[] {
  const out = new Map<string, SubmittalCompany>();
  for (const m of team) {
    if (!projectCan(m.role, "submittal.upload_own") || !m.companyId) continue;
    if (!out.has(m.companyId)) out.set(m.companyId, { companyId: m.companyId, companyName: m.companyName ?? "", trade: m.trade ?? "", people: [] });
    out.get(m.companyId)!.people.push({ userId: m.userId, displayName: m.displayName ?? "" });
  }
  return [...out.values()].sort((a, b) => a.companyName.localeCompare(b.companyName));
}

type StaffContext = { role: string; project: ProjectRow; team: TeamRow[] };

async function loadListDirect(projectId: string, c: StaffContext): Promise<SubmittalList> {
  const res = (await blocksClient.data.graphql({
    operationName: "submittalList",
    query: LIST_QUERY,
    variables: { input: { pageNo: 1, pageSize: 1000, filter: JSON.stringify({ projectId }) } }
  })) as ListResponse;
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  const archived = c.project.status === "archived";
  const today = todayIn(c.project.timezone);
  const manager = projectCan(c.role, "submittal.manage");
  const n = Number(c.project.settings?.submittalReviewWorkingDays);
  const team = c.team.filter((m) => m.projectId === projectId && m.status === "active");
  const rows = (res.data?.getSubmittals?.items ?? []).filter((r) => r.projectId === projectId);
  return {
    role: c.role,
    archived,
    today,
    can: { create: !archived && manager, seesAllCompanies: projectCan(c.role, "submittal.view"), seeInternal: projectCan(c.role, "submittal.see_internal") },
    defaults: { gcReviewDays: DEFAULT_GC_DAYS, designReviewDays: Number.isInteger(n) && n > 0 && n <= MAX_REVIEW_DAYS ? n : DEFAULT_DESIGN_DAYS },
    companies: manager ? companiesOf(team) : [],
    reviewers: manager ? team.filter(isDesigner).map(personRow) : [],
    gcReviewers: manager ? team.filter((m) => projectCan(m.role, "submittal.manage")).map(personRow) : [],
    submittals: rows
      // Drafts: only the register managers see them (the Function's memberSees).
      .filter((s) => s.status !== "draft" || manager)
      .sort((a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0))
      .map((s) => ({
        ...s,
        revision: Number(s.revision ?? 0),
        files: s.files ?? [],
        decisionFiles: s.decisionFiles ?? [],
        overdue: ACTIVE_STEP.includes(s.status) && Boolean(s.dueDate) && String(s.dueDate) < today,
        submitLate: (s.status === "draft" || s.status === "awaitingSubmission") && Boolean(s.submitByDate) && s.submitByDate < today
      }))
  };
}

export function useSubmittalList(projectId?: string) {
  const { query: ws, roles, myUserId } = useWorkspace();
  const isStaff = roles?.some((r) => r === "staff" || r === "company-admin") ?? false;
  const project = ws.data?.projects.find((p) => p.ItemId === projectId);
  const myRole = ws.data?.team.find((r) => r.projectId === projectId && r.userId === myUserId && r.status === "active")?.role;
  // Straight from the gateway only for roles that see everything (internal notes included).
  const direct = isStaff && Boolean(project) && Boolean(myRole) && projectCan(myRole, "submittal.view") && projectCan(myRole, "submittal.see_internal");
  // Staff wait for the workspace read (the fast one) before choosing a path, so the choice is final.
  const ready = Boolean(projectId && FUNCTIONS.submittals) && roles !== undefined && (!isStaff || ws.isFetched);
  const query = useQuery({
    queryKey: listKey(projectId),
    queryFn: () =>
      direct && projectId && project && myRole
        ? loadListDirect(projectId, { role: myRole, project, team: ws.data?.team ?? [] })
        : call<SubmittalList>({ action: "list", projectId }),
    enabled: ready
  });
  // Edits still in the outbox are shown as made (A3).
  const outbox = useOutbox();
  const data = useMemo(() => (query.data ? listWithPending(query.data, outbox) : query.data), [query.data, outbox]);
  return { data, isLoading: query.isLoading, isError: query.isError, error: query.error };
}

export function useSubmittal(projectId?: string, submittalId?: string) {
  const query = useQuery({
    queryKey: detailKey(projectId, submittalId),
    queryFn: () => call<SubmittalDetail>({ action: "get", projectId, submittalId }),
    enabled: Boolean(projectId && submittalId && FUNCTIONS.submittals),
    retry: false,
    // File links last about an hour: read the submittal again before they run out.
    refetchInterval: 40 * 60_000
  });
  // Changes still in the outbox are shown as made (A3).
  const outbox = useOutbox();
  const data = useMemo(() => (query.data ? detailWithPending(query.data, outbox) : query.data), [query.data, outbox]);
  return { data, isLoading: query.isLoading, isError: query.isError, error: query.error };
}

/** The submittal's detail into both caches: its own, and its row at the top of the register. */
function putDetail(queryClient: QueryClient, projectId: string | undefined, detail: SubmittalDetail) {
  queryClient.setQueryData(detailKey(projectId, detail.submittal.ItemId), detail);
  queryClient.setQueryData<SubmittalList>(listKey(projectId), (old) => {
    if (!old) return old;
    const others = old.submittals.filter((s) => s.ItemId !== detail.submittal.ItemId);
    return { ...old, submittals: [detail.submittal, ...others] };
  });
}

type ActionBody =
  | ({ action: "create"; clientRequestId: string; send: boolean } & SubmittalInput)
  | { action: "edit"; submittalId: string; version?: number; changes: Partial<SubmittalInput> }
  | { action: "send"; submittalId: string; version?: number }
  | { action: "submit"; submittalId: string; version?: number; attachments: (Attachment | NewAttachment | { fileId: string })[]; comment?: string }
  | { action: "forward"; submittalId: string; version?: number; comment?: string }
  | { action: "returnToSub"; submittalId: string; version?: number; comment: string }
  | { action: "decide"; submittalId: string; version?: number; decision: SubmittalDecision; comment?: string; attachments?: NewAttachment[] }
  | { action: "newRevision" | "void"; submittalId: string; version?: number; reason: string }
  | { action: "comment"; submittalId: string; body: string; attachments?: NewAttachment[]; mentionUserIds?: string[] }
  | { action: "distribute"; submittalId: string; userIds: string[]; note?: string };

/** Runs one submittal action; the answer (the submittal's full detail) replaces the cached copy. */
export function useSubmittalAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ActionBody) => call<SubmittalDetail & { created?: boolean; notified?: SubmittalNotified; sentTo?: number }>({ ...body, projectId }),
    onSuccess: (detail) => putDetail(queryClient, projectId, detail),
    onError: (_error, body) => {
      // Someone else changed it meanwhile (STATE_CHANGED) or it is gone: show the current state.
      if ("submittalId" in body) void queryClient.invalidateQueries({ queryKey: detailKey(projectId, body.submittalId) });
      void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
    }
  });
}

// ---------- instant saves: the app's outbox (R2 · A3, part 4) ----------
// A new submittal (draft or sent), an edit and a comment go into the outbox (lib/outbox.ts): the
// screens show them at once and the outbox sends them in the background, in order per submittal.
// The steps of the review chain (send, submit the package, forward, return, decide, new revision,
// void, distribute) move the ball or lock a decision: they still wait for the server.

type SubCreateData = { kind: "subCreate"; projectId: string; input: Record<string, unknown>; send: boolean; companyName?: string };
/** The everyday changes that are shown at once. */
export type InstantSubBody =
  | { action: "edit"; submittalId: string; version?: number; changes: Partial<SubmittalInput> }
  | { action: "comment"; submittalId: string; body: string; attachments?: NewAttachment[]; mentionUserIds?: string[] };
export type InstantSubShow = { author?: { userId: string; name: string }; mentions?: { userId: string; displayName: string }[] };
type SubActionData = { kind: "subAction"; projectId: string; submittalId: string; body: InstantSubBody; show: InstantSubShow; chained: boolean };
const isSubCreate = (d: unknown): d is SubCreateData => (d as SubCreateData | undefined)?.kind === "subCreate";
const isSubAction = (d: unknown): d is SubActionData => (d as SubActionData | undefined)?.kind === "subAction";

type CreatedSub = SubmittalDetail & { created?: boolean; notified?: SubmittalNotified };

/** Saves a new submittal in the background. The request id is the outbox id, so a retry never makes two. */
export function createSubmittal(queryClient: QueryClient, projectId: string, clientRequestId: string, input: Record<string, unknown> & { title: string }, send: boolean, companyName: string | undefined, onSaved?: (detail: CreatedSub) => void) {
  const data: SubCreateData = { kind: "subCreate", projectId, input, send, companyName };
  return enqueue<CreatedSub, SubCreateData>(
    { id: clientRequestId, target: `subCreate:${clientRequestId}`, scope: projectId, label: input.title, kind: send ? "subCreate" : "subDraft", data },
    {
      send: () => call<CreatedSub>({ action: "create", projectId, clientRequestId, send, ...input }),
      onSaved: (detail) => {
        putDetail(queryClient, projectId, detail);
        onSaved?.(detail);
      }
    }
  );
}

/** An edit or a comment, shown at once and sent in the background (after any earlier change on the same submittal). */
export function sendSubmittal(queryClient: QueryClient, projectId: string, s: Pick<SubmittalRow, "ItemId" | "number" | "title">, body: InstantSubBody, show: InstantSubShow = {}) {
  const target = `submittal:${s.ItemId}`;
  const chained = outboxEntries().some((e) => e.target === target);
  const data: SubActionData = { kind: "subAction", projectId, submittalId: s.ItemId, body, show, chained };
  return enqueue<SubmittalDetail, SubActionData>(
    { target, scope: projectId, label: `${s.number} · ${s.title}`, kind: body.action === "comment" ? "comment" : "edit", data },
    {
      send: () => {
        // Behind the person's own earlier changes, an edit goes with the version those saved.
        const held = chained && body.action === "edit" ? queryClient.getQueryData<SubmittalDetail>(detailKey(projectId, s.ItemId))?.submittal.version : undefined;
        return call<SubmittalDetail>({ ...body, ...(held !== undefined ? { version: held } : {}), projectId });
      },
      onSaved: (detail) => putDetail(queryClient, projectId, detail),
      onFailed: () => {
        // Someone else changed it meanwhile, or it moved on: show the current state under the failed change.
        void queryClient.invalidateQueries({ queryKey: detailKey(projectId, s.ItemId) });
        void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
      }
    }
  );
}

/** An edit laid over the row: its own words and dates. Companies, people and derived dates follow with the server's answer. */
function applySubEdit<T extends SubmittalRow>(row: T, changes: Partial<SubmittalInput>): T {
  const shown = Object.fromEntries(Object.entries(changes).filter(([k]) => !/(UserId|CompanyId|Days)$/.test(k)));
  return { ...row, ...shown };
}

function detailWithPending(detail: SubmittalDetail, entries: OutboxEntry[]): SubmittalDetail {
  const mine = entries.filter((e) => isSubAction(e.data) && e.data.submittalId === detail.submittal.ItemId);
  if (!mine.length) return detail;
  let submittal = detail.submittal;
  const comments = [...detail.comments];
  for (const e of mine) {
    const d = e.data as SubActionData;
    if (d.body.action === "comment") {
      comments.push({ ItemId: e.id, body: d.body.body, attachments: [], authorUserId: d.show.author?.userId ?? "", authorName: d.show.author?.name ?? "", postedAt: new Date(e.createdAt).toISOString(), mentions: d.show.mentions ?? [], outbox: e.state === "failed" ? "failed" : "sending" });
      continue;
    }
    // A change the server refused is not shown as done; the submittal's outbox note offers Retry / Discard.
    if (e.state !== "failed") submittal = applySubEdit(submittal, d.body.changes);
  }
  return { ...detail, submittal, comments };
}

function listWithPending(list: SubmittalList, entries: OutboxEntry[]): SubmittalList {
  const edits = entries.filter((e) => isSubAction(e.data) && e.state !== "failed" && e.data.body.action === "edit");
  if (!edits.length) return list;
  return { ...list, submittals: list.submittals.map((row) => edits.reduce((r, e) => { const d = e.data as SubActionData; return d.submittalId === r.ItemId && d.body.action === "edit" ? applySubEdit(r, d.body.changes) : r; }, row)) };
}

/** One submittal's changes in the outbox (for "Sending…" and the Retry / Discard note). */
export function useSubmittalOutbox(projectId?: string, submittalId?: string): OutboxEntry[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter((e) => isSubAction(e.data) && e.data.projectId === projectId && e.data.submittalId === submittalId), [entries, projectId, submittalId]);
}

/** New submittals of this project still on their way, newest first. */
export function useSubmittalCreates(projectId?: string): OutboxEntry[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter((e) => isSubCreate(e.data) && e.data.projectId === projectId).reverse(), [entries, projectId]);
}
/** The company a new submittal on its way goes to (for its row above the register). */
export const subCreateCompany = (e: OutboxEntry) => (isSubCreate(e.data) ? e.data.companyName : undefined);

/** Upload links for the package, the markups or a comment's files on one submittal. */
export function submittalUploadLinks(projectId: string, submittalId: string) {
  return async (files: UploadRequest[]) => (await call<{ uploads: UploadSlot[] }>({ action: "uploadLinks", projectId, submittalId, files })).uploads;
}

/**
 * Submit by = required on site − lead time (calendar days) − GC check − design review (working
 * days). The same rule as the Function (which has the last word).
 */
export function submitByOf(requiredOnSiteDate: string, leadTimeDays: number, gcReviewDays: number, designReviewDays: number) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requiredOnSiteDate)) return "";
  return addWorkingDays(addDays(requiredOnSiteDate, -Math.max(0, leadTimeDays)), -Math.max(0, gcReviewDays + designReviewDays));
}

/**
 * How a submittal reads in the register: the server's status plus the decision and revision, so the
 * people on site see "Revise and resubmit" or "Approved as noted" instead of "closed".
 */
export type SubmittalView = "draft" | "notSubmitted" | "resubmit" | "withGc" | "withReviewer" | SubmittalDecision | "void";

export function viewOf(s: Pick<SubmittalRow, "status" | "decision" | "revision">): SubmittalView {
  switch (s.status) {
    case "draft":
      return "draft";
    case "awaitingSubmission":
      return Number(s.revision) > 0 ? "resubmit" : "notSubmitted";
    case "inGcReview":
      return "withGc";
    case "inDesignReview":
      return "withReviewer";
    case "closed":
      return s.decision && s.decision !== "reviseResubmit" ? s.decision : "approved";
    default:
      return "void";
  }
}

/** Open submittals whose ball is with this person: overdue first, then by due date. */
export function submittalsOnMe(rows: SubmittalRow[] | undefined, userId: string) {
  return (rows ?? [])
    .filter((s) => userId && s.ballInCourtUserId === userId && SUBMITTAL_OPEN.includes(s.status))
    .sort((a, b) => Number(b.overdue) - Number(a.overdue) || String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999")));
}
