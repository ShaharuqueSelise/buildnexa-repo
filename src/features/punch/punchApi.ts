// Punch list. The list is read two ways:
// - The company's own staff (PMs, superintendents, document controllers, whose project roles see
//   every item) get the rows straight from the Data Gateway with their own token, in well under a
//   second, and the punch Function's list fills in what only it knows (photo counts, thumbnails,
//   the live pin on a drawing, the project's default due date) when it answers. Per item, the newer
//   version wins, so a change that just came back from the Function is never overwritten by an
//   older gateway row.
// - Subcontractors read through the punch Function only (their company's items and the ones they
//   created).
// Every write goes through the Function. Every change on one item answers with the item's full
// detail, which goes straight into the cache, so the screen updates without a second call.
//
// Quick create (≤ 15 s on site): Save closes the form at once. The item is sent in the background
// (a Function call can sit in the Blocks queue for a minute), shown in the list as "Sending…", and
// its photo goes into the app's photo queue (features/photos) once the item has its number. A
// failed send stays in the list with Retry; the same request id means a retry never makes two.
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { blocksClient } from "../../lib/blocks/client";
import { FUNCTIONS, FunctionRefused, callFunction } from "../../lib/blocks/functions";
import { projectCan } from "../../lib/permissions";
import { addWorkingDays, todayIso } from "../../lib/workdays";
import { enqueuePhotos, usePhotoQueue } from "../photos/photosApi";
import { discard, enqueue, newRequestId, outboxEntries, retry, useOutbox } from "../../lib/outbox";
import type { OutboxEntry } from "../../lib/outbox";
import { placesOfProject, tradesOfProject, useWorkspace } from "../projects/projectsApi";
import type { CompanyRow, ProjectRow, TeamRow } from "../projects/projectsApi";
import { tradeCodeOf } from "../../lib/trades";
import type { ChecklistEntry, ChecklistTemplate } from "../../lib/checklists";
import type { TradeCategory } from "../../lib/trades";
import type { Place } from "../../lib/places";
import { deviceTimeZone } from "../../lib/region";

export type PunchStatus = "open" | "inProgress" | "readyForReview" | "closed" | "void";
export type PunchPriority = "low" | "normal" | "high";

export const PUNCH_STATUSES: PunchStatus[] = ["open", "inProgress", "readyForReview", "closed", "void"];
export const PUNCH_ACTIVE: PunchStatus[] = ["open", "inProgress", "readyForReview"];
/** Items per bulk call (the Function's limit); the page sends up to BULK_MAX in several calls. */
export const BULK_PER_CALL = 50;
export const BULK_MAX = 200;

export type PunchRow = {
  ItemId: string;
  projectId: string;
  number: string;
  seq?: number;
  version?: number;
  title: string;
  description?: string;
  status: PunchStatus;
  priority: PunchPriority;
  trade?: string;
  location?: string;
  /** A place code from Project settings › Places (Block E, Part 1); the name is looked up when shown. */
  placeCode?: string;
  dueDate?: string;
  /** The handover checklist (Block A, Part 2); unset or empty = none. */
  checklist?: ChecklistEntry[] | null;
  assigneeCompanyId: string;
  assigneeCompanyName?: string;
  assigneeUserId?: string;
  assigneeName?: string;
  ballInCourtUserId?: string;
  ballInCourtName?: string;
  ballInCourtRole?: "assignee" | "verifier" | "none";
  createdByUserId: string;
  createdByCompanyId?: string;
  createdByName?: string;
  createdAt: string;
  startedAt?: string;
  readyAt?: string;
  closedAt?: string;
  reopenCount: number;
  lastRejectReason?: string;
  /** Made from a failed line of this inspection (Inspections Part 5). */
  inspectionId?: string;
  inspectionNumber?: string;
  photoExpected?: boolean;
  /** Its live pin on a drawing (moved or removed in the sheet viewer), else empty. */
  sheetId?: string;
  pinId?: string;
  sheetNumber?: string;
  isVoided?: boolean;
  voidReason?: string;
  // Worked out by the Function:
  overdue: boolean;
  beforePhotos: number;
  afterPhotos: number;
  /** Saved "with a photo", but the photo never arrived (and there is no pin either). */
  photoMissing: boolean;
  beforeThumbUrl?: string;
  afterThumbUrl?: string;
};

/** `trade` is the company's trade text; `tradeCode` the project trade it maps to ("" when none). */
export type PunchCompany = { companyId: string; companyName: string; trade: string; tradeCode: string; people: { userId: string; displayName: string }[] };

export type PunchList = {
  role: string;
  archived: boolean;
  today: string;
  linksExpireAt: string;
  can: { create: boolean; bulk: boolean; void: boolean; seesAllCompanies: boolean };
  defaultDueDate: string;
  /** Working days the form suggests (Project settings > Workflow defaults). */
  defaultDueDays: number;
  /** Companies an item can go to (only for the superintendent and the PM). */
  companies: PunchCompany[];
  /** The project's trade categories (Project settings; the defaults when the project has none). */
  trades: TradeCategory[];
  /** Checklist templates from Project settings (the GC applies one to an item). */
  checklistTemplates: ChecklistTemplate[];
  /** The project's Building › Level › Room tree (Project settings › Places); empty = none. */
  places?: Place[];
  suggestions: { titles: string[]; locations: string[]; lastCompanyId: string };
  items: PunchRow[];
};

export type PunchCan = {
  edit: boolean;
  reassign: boolean;
  /** The GC writes the list; the GC and the assigned company tick it. */
  setChecklist: boolean;
  tickChecklist: boolean;
  /** Lines still open; mark ready and close wait for 0. */
  checklistOpen: number;
  start: boolean;
  markReady: boolean;
  close: boolean;
  sendBack: boolean;
  reopen: boolean;
  void: boolean;
  comment: boolean;
  addBeforePhoto: boolean;
  addAfterPhoto: boolean;
  hasAfterPhoto: boolean;
};

export type PunchPhoto = { ItemId: string; role: "before" | "after"; /** An after photo from before a send-back: shown, but no longer counts. */ earlier?: boolean; caption: string; takenAt?: string; uploadedAt: string; uploadedByName: string; thumbUrl?: string; previewUrl?: string };
/** Someone a comment may mention: a person on the team who can open the item. */
export type PunchPerson = { userId: string; displayName: string; role: string; companyName: string };
export type PunchComment = { ItemId: string; body: string; authorUserId: string; authorName: string; postedAt: string; mentions: { userId: string; displayName: string }[]; /** Still in the outbox (A3): not saved yet, or refused. */ outbox?: "sending" | "failed" };
export type PunchHistory = { ItemId: string; action: string; actorName?: string; at: string; summary?: string; reason?: string; fromStatus?: string; toStatus?: string };

/** Where the item is pinned: the sheet's current thumbnail and the spot on it (0..1). */
export type PunchPin = { pinId: string; sheetId: string; sheetNumber: string; sheetTitle: string; revisionLabel: string; x: number; y: number; thumbUrl?: string };

export type PunchDetail = {
  role: string;
  today: string;
  linksExpireAt: string;
  item: PunchRow;
  can: PunchCan;
  pin?: PunchPin | null;
  photos: PunchPhoto[];
  comments: PunchComment[];
  /** The people who can be mentioned in a comment on this item. */
  people: PunchPerson[];
  history: PunchHistory[];
};

/** What the quick-create form sends. */
export type PunchInput = {
  title: string;
  description?: string;
  priority: PunchPriority;
  location?: string;
  placeCode?: string;
  dueDate?: string;
  /** A trade code from the project's list (PunchList.trades); empty = the company's trade, if it maps. */
  trade?: string;
  assigneeCompanyId: string;
  assigneeUserId?: string;
  /** "New punch item here" in the sheet viewer: the spot on the current revision. */
  pin?: { sheetId: string; revisionIndex: number; x: number; y: number };
};

export type PunchBulkOp = "reassign" | "setDue" | "start" | "markReady" | "close" | "void";

const listKey = (projectId?: string) => ["punch", projectId ?? ""];
const detailKey = (projectId?: string, itemId?: string) => ["punchItem", projectId ?? "", itemId ?? ""];
const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.punch, body);

/** Active punch items whose ball is with this person: overdue first, then by due date. */
export function punchOnMe(items: PunchRow[] | undefined, userId: string) {
  const mine = (items ?? []).filter((p) => userId && p.ballInCourtUserId === userId && PUNCH_ACTIVE.includes(p.status) && !p.isVoided);
  return mine.sort((a, b) => Number(b.overdue) - Number(a.overdue) || String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999")));
}

// ---------- the staff path: rows from the gateway, merged with the Function's answer ----------
// Under the list key, so every invalidation of the list refreshes both layers.
const rowsKey = (projectId?: string) => [...listKey(projectId), "rows"];

// The stored fields (functions/punch ITEM_FIELDS without the tag, request id and notice flags).
const ROW_FIELDS =
  "ItemId projectId number seq version title description status priority trade location placeCode dueDate " +
  "assigneeCompanyId assigneeUserId assigneeCompanyName assigneeName ballInCourtUserId ballInCourtName ballInCourtRole " +
  "createdByUserId createdByCompanyId createdByName createdAt startedAt readyAt closedAt " +
  "reopenCount lastRejectReason photoExpected sheetId pinId isVoided voidReason checklist { entryId: id text done doneByUserId doneByName doneAt }";
// `entryId: id`: the Blocks gateway refuses a nested `id` next to other fields since 9 Dec 2026
// (docs/BLOCKS_GATEWAY_NESTED_ID_403.md); loadRows renames it back.
const ROWS_QUERY = `query punchRows($input: DynamicQueryInput) { getPunchItems(input: $input) { items { ${ROW_FIELDS} } } }`;

/** A stored item as the gateway returns it: without what the Function works out. */
type StoredRow = Omit<PunchRow, "overdue" | "beforePhotos" | "afterPhotos" | "photoMissing" | "reopenCount"> & { reopenCount?: number };
type RowsResponse = { data?: { getPunchItems?: { items?: StoredRow[] } }; errors?: { message?: string }[] };

async function loadRows(projectId: string): Promise<StoredRow[]> {
  const res = (await blocksClient.data.graphql({
    operationName: "punchRows",
    query: ROWS_QUERY,
    variables: { input: { pageNo: 1, pageSize: 1000, filter: JSON.stringify({ projectId }) } }
  })) as RowsResponse;
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  return (res.data?.getPunchItems?.items ?? [])
    .filter((r) => r.projectId === projectId)
    .map((r) => (Array.isArray(r.checklist) ? { ...r, checklist: (r.checklist as (ChecklistEntry & { entryId?: string })[]).map(({ entryId, ...e }) => ({ ...e, id: e.id ?? entryId ?? "" })) } : r));
}

/** Today in the project's timezone, as the Function counts it. */
function todayIn(timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || deviceTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return todayIso();
  }
}

/**
 * The subcontractor companies an item can go to: the field users on the team, by company (the Function's
 * companiesOf). A company's trade code: the first of its trade tags (Companies screen) or of its people's
 * trade texts that matches a project trade.
 */
function companiesOf(team: TeamRow[], companies: CompanyRow[], trades: TradeCategory[]): PunchCompany[] {
  const out = new Map<string, PunchCompany>();
  for (const m of team) {
    if (m.role !== "field-user" || !m.companyId) continue;
    if (!out.has(m.companyId)) out.set(m.companyId, { companyId: m.companyId, companyName: m.companyName ?? "", trade: m.trade ?? "", tradeCode: "", people: [] });
    out.get(m.companyId)!.people.push({ userId: m.userId, displayName: m.displayName ?? "" });
  }
  for (const company of out.values()) {
    const texts = [...(companies.find((c) => c.ItemId === company.companyId)?.tradeCodes ?? []), ...team.filter((m) => m.companyId === company.companyId).map((m) => m.trade)];
    company.tradeCode = texts.map((t) => tradeCodeOf(trades, t)).find(Boolean) ?? "";
  }
  return [...out.values()].sort((a, b) => a.companyName.localeCompare(b.companyName));
}

/** What the quick-create form suggests, from the newest items (the Function's suggestionsOf). */
function suggestionsOf(items: PunchRow[], myUserId: string): PunchList["suggestions"] {
  const newest = [...items].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const uniq = (list: (string | undefined)[]) => [...new Set(list.map((x) => String(x ?? "").trim()).filter(Boolean))];
  return {
    titles: uniq([...newest.filter((i) => i.createdByUserId === myUserId).map((i) => i.title), ...newest.map((i) => i.title)]).slice(0, 8),
    locations: uniq(newest.map((i) => i.location)).slice(0, 12),
    lastCompanyId: newest.find((i) => i.createdByUserId === myUserId)?.assigneeCompanyId ?? ""
  };
}

type StaffContext = { role: string; project: ProjectRow; team: TeamRow[]; companies: CompanyRow[]; myUserId: string };

/**
 * The list as the screens read it: the gateway rows, plus per item what the Function's answer
 * knows (photos, thumbnails, pin). Where both have the item, the newer version's fields win.
 */
function mergeList(rows: StoredRow[], c: StaffContext, fn: PunchList | undefined): PunchList {
  const archived = c.project.status === "archived";
  const today = fn?.today ?? todayIn(c.project.timezone);
  const fnById = new Map((fn?.items ?? []).map((i) => [i.ItemId, i]));
  const ids = [...new Set([...rows.map((r) => r.ItemId), ...fnById.keys()])];
  const byId = new Map(rows.map((r) => [r.ItemId, r]));
  const items: PunchRow[] = ids.map((id) => {
    const g = byId.get(id);
    const f = fnById.get(id);
    const base = g && f ? (Number(g.version ?? 0) >= Number(f.version ?? 0) ? g : f) : (g ?? f)!;
    return {
      ...base,
      reopenCount: Number(base.reopenCount ?? 0),
      overdue: PUNCH_ACTIVE.includes(base.status) && Boolean(base.dueDate) && String(base.dueDate) < today,
      // Only the Function sees photos and the live pin; until it answers, the row shows none.
      beforePhotos: f?.beforePhotos ?? 0,
      afterPhotos: f?.afterPhotos ?? 0,
      photoMissing: f?.photoMissing ?? false,
      beforeThumbUrl: f?.beforeThumbUrl,
      afterThumbUrl: f?.afterThumbUrl,
      sheetId: f ? f.sheetId : g?.sheetId ?? "",
      pinId: f ? f.pinId : g?.pinId ?? "",
      sheetNumber: f?.sheetNumber ?? ""
    };
  }).sort((a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0));
  const n = Number(c.project.settings?.punchDefaultDueDays);
  const dueDays = Number.isInteger(n) && n > 0 && n <= 60 ? n : 7;
  const trades = fn?.trades ?? tradesOfProject(c.project);
  return {
    role: c.role,
    archived,
    today,
    linksExpireAt: fn?.linksExpireAt ?? "",
    can: {
      create: !archived && projectCan(c.role, "punch_item.create"),
      bulk: !archived && projectCan(c.role, "punch_item.assign"),
      void: !archived && projectCan(c.role, "punch_item.void"),
      seesAllCompanies: projectCan(c.role, "punch_item.view")
    },
    defaultDueDate: fn?.defaultDueDate ?? addWorkingDays(today, dueDays),
    defaultDueDays: fn?.defaultDueDays ?? dueDays,
    companies: fn?.companies ?? companiesOf(c.team.filter((m) => m.projectId === c.project.ItemId && m.status === "active"), c.companies, trades),
    trades,
    checklistTemplates: fn?.checklistTemplates ?? (c.project.settings?.punchChecklists ?? []).filter((tp) => tp && tp.id && tp.items?.length),
    // The place tree is in the workspace read too, so the staff path has it before the Function answers.
    places: fn?.places ?? placesOfProject(c.project),
    suggestions: suggestionsOf(items, c.myUserId),
    items
  };
}

export function usePunchList(projectId?: string) {
  const queryClient = useQueryClient();
  const { query: ws, roles, myUserId } = useWorkspace();
  const isStaff = roles?.some((r) => r === "staff" || r === "company-admin") ?? false;
  const project = ws.data?.projects.find((p) => p.ItemId === projectId);
  const myRole = ws.data?.team.find((r) => r.projectId === projectId && r.userId === myUserId && r.status === "active")?.role;
  // Straight from the gateway only for roles that see every item; everyone else through the Function.
  const direct = isStaff && Boolean(project) && Boolean(myRole) && projectCan(myRole, "punch_item.view");
  // Staff wait for the workspace read (the fast one) before choosing a path, so the choice is final.
  const ready = Boolean(projectId && FUNCTIONS.punch) && roles !== undefined && (!isStaff || ws.isFetched);
  const fn = useQuery({
    queryKey: listKey(projectId),
    queryFn: () => call<PunchList>({ action: "list", projectId }),
    enabled: ready
  });
  const rows = useQuery({
    queryKey: rowsKey(projectId),
    queryFn: () => loadRows(projectId!),
    enabled: ready && direct
  });
  // Photo links run out after about an hour: read the list again just before.
  const expires = fn.data?.linksExpireAt;
  useEffect(() => {
    if (!expires) return;
    const wait = Math.max(5_000, Date.parse(expires) - Date.now());
    const timer = window.setTimeout(() => void queryClient.invalidateQueries({ queryKey: listKey(projectId) }), wait);
    return () => window.clearTimeout(timer);
  }, [expires, projectId, queryClient]);
  const merged = useMemo(() => {
    if (!direct || !rows.data || !project || !myRole) return fn.data;
    return mergeList(rows.data, { role: myRole, project, team: ws.data?.team ?? [], companies: ws.data?.companies ?? [], myUserId }, fn.data);
  }, [direct, rows.data, fn.data, project, myRole, ws.data?.team, ws.data?.companies, myUserId]);
  // Changes still in the outbox are shown as made (A3).
  const outbox = useOutbox();
  const data = useMemo(() => (merged ? rowsWithPending(merged, outbox) : merged), [merged, outbox]);
  // Staff: the gateway answer is enough to show the list; an error counts only when neither layer answered.
  const error = data ? null : direct ? rows.error ?? fn.error : fn.error;
  return {
    data,
    isLoading: !data && (fn.isLoading || (direct && rows.isLoading)),
    isError: Boolean(error),
    error
  };
}

export function usePunchItem(projectId?: string, itemId?: string) {
  const query = useQuery({
    queryKey: detailKey(projectId, itemId),
    queryFn: () => call<PunchDetail>({ action: "get", projectId, itemId }),
    enabled: Boolean(projectId && itemId && FUNCTIONS.punch),
    retry: false,
    refetchInterval: 40 * 60_000 // photo links last an hour
  });
  // Changes still in the outbox are shown as made (A3).
  const outbox = useOutbox();
  const data = useMemo(() => (query.data ? withPending(query.data, outbox) : query.data), [query.data, outbox]);
  return { data, isLoading: query.isLoading, isError: query.isError, error: query.error };
}

/** The item's detail into both caches: its own, and its row in the list. */
function putDetail(queryClient: QueryClient, projectId: string, detail: PunchDetail) {
  queryClient.setQueryData(detailKey(projectId, detail.item.ItemId), detail);
  queryClient.setQueryData<PunchList>(listKey(projectId), (old) => {
    if (!old) return old;
    const at = old.items.findIndex((i) => i.ItemId === detail.item.ItemId);
    // An answer without photo links keeps the links the row had.
    const row = at >= 0 ? { ...detail.item, beforeThumbUrl: detail.item.beforeThumbUrl ?? old.items[at]!.beforeThumbUrl, afterThumbUrl: detail.item.afterThumbUrl ?? old.items[at]!.afterThumbUrl } : detail.item;
    const items = at >= 0 ? old.items.map((i, n) => (n === at ? row : i)) : [row, ...old.items];
    return { ...old, items };
  });
}

type ActionBody =
  | { action: "edit"; itemId: string; version?: number; changes: Partial<Omit<PunchInput, "assigneeCompanyId" | "assigneeUserId">> }
  | { action: "reassign"; itemId: string; assigneeCompanyId: string; assigneeUserId?: string }
  | { action: "start" | "markReady" | "close"; itemId: string }
  | { action: "sendBack" | "reopen" | "void"; itemId: string; reason: string }
  | { action: "comment"; itemId: string; body: string; mentionUserIds?: string[] }
  | { action: "setChecklist"; itemId: string; lines: { id?: string; text: string }[] }
  | { action: "applyTemplate"; itemId: string; templateId: string }
  | { action: "tickChecklist"; itemId: string; answers: { entryId: string; done: boolean }[] };

/** Runs one action on one item; the answer (the item's full detail) replaces the cached copies. */
export function usePunchAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ActionBody) => call<PunchDetail>({ ...body, projectId }),
    onSuccess: (detail) => projectId && putDetail(queryClient, projectId, detail),
    onError: (_error, body) => {
      // Someone else changed it meanwhile (STATE_CHANGED) or it is gone: show the current state.
      void queryClient.invalidateQueries({ queryKey: detailKey(projectId, body.itemId) });
      void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
    }
  });
}

// ---------- the CSV import (Block B, part 2) ----------
export type ImportRow = { line: number; title: string; location: string; company: string; trade?: string; priority?: string; dueDate?: string; description?: string };
export type ImportResult = { items: { line: number; itemId: string; number: string; created: boolean }[]; created: number; skipped: number };
export const IMPORT_PER_CALL = 25;
export const IMPORT_MAX_ROWS = 200;

/**
 * Sends the rows in parts under one batch id. A part the server refuses stops the run with its
 * error ("Row 7: …"); the parts before it are kept, and running the same batch again skips what
 * was made (each row's request id is the batch id plus its line). `onProgress` gets the rows done.
 */
export async function runImport(queryClient: QueryClient, projectId: string, batchId: string, source: string, rows: ImportRow[], onProgress?: (done: number) => void): Promise<ImportResult> {
  const out: ImportResult = { items: [], created: 0, skipped: 0 };
  try {
    for (let i = 0; i < rows.length; i += IMPORT_PER_CALL) {
      const r = await call<ImportResult>({ action: "importItems", projectId, batchId, source, rows: rows.slice(i, i + IMPORT_PER_CALL) });
      out.items.push(...r.items);
      out.created += r.created;
      out.skipped += r.skipped;
      onProgress?.(Math.min(rows.length, i + IMPORT_PER_CALL));
    }
  } finally {
    if (out.items.length) void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
  }
  return out;
}

export type BulkResult = { updated: string[]; rejected: { itemId: string; number: string; code: string; error: string }[] };

/** One change on many items, BULK_PER_CALL per call. Items another call refused are listed, not lost. */
export async function runBulk(queryClient: QueryClient, projectId: string, op: PunchBulkOp, itemIds: string[], extra: { assigneeCompanyId?: string; assigneeUserId?: string; dueDate?: string; reason?: string }): Promise<BulkResult> {
  const out: BulkResult = { updated: [], rejected: [] };
  try {
    for (let i = 0; i < itemIds.length; i += BULK_PER_CALL) {
      const r = await call<BulkResult>({ action: "bulk", projectId, op, itemIds: itemIds.slice(i, i + BULK_PER_CALL), ...extra });
      out.updated.push(...r.updated);
      out.rejected.push(...r.rejected);
    }
  } finally {
    await queryClient.invalidateQueries({ queryKey: listKey(projectId) });
    for (const id of itemIds) queryClient.removeQueries({ queryKey: detailKey(projectId, id) });
  }
  return out;
}

// ---------- instant saves: the app's outbox (R2 · A3, 17 Dec 2026) ----------
// New items and everyday changes (edit, reassign, start, mark ready, comment) go into the outbox
// (lib/outbox.ts): the screens show them at once and the outbox sends them in the background, in
// order per item. Close, send back, reopen and void are decisions: they still wait for the server.

/** A new item on its way (shown as a row with "Sending…", or Retry / Discard when it failed). */
export type PendingCreate = {
  clientRequestId: string;
  projectId: string;
  input: PunchInput;
  companyName: string;
  file?: File;
  /** Local picture of the photo, for the row while it is sending. */
  localUrl?: string;
  state: "sending" | "failed";
  error?: string;
  startedAt: number;
};

type CreateData = { kind: "punchCreate"; projectId: string; input: PunchInput; companyName: string; file?: File; localUrl?: string };

/** The everyday changes that are shown at once. */
export type InstantBody =
  | { action: "edit"; itemId: string; version?: number; changes: Partial<Omit<PunchInput, "assigneeCompanyId" | "assigneeUserId">> }
  | { action: "reassign"; itemId: string; assigneeCompanyId: string; assigneeUserId?: string }
  | { action: "start" | "markReady"; itemId: string }
  | { action: "comment"; itemId: string; body: string; mentionUserIds?: string[] };

/** What the screen shows meanwhile: who wrote a comment, the names of a new assignee. */
export type InstantShow = {
  author?: { userId: string; name: string };
  mentions?: { userId: string; displayName: string }[];
  assigneeCompanyName?: string;
  assigneeName?: string;
};

type ActionData = { kind: "punchAction"; projectId: string; itemId: string; body: InstantBody; show: InstantShow; chained: boolean };

const isCreate = (d: unknown): d is CreateData => (d as CreateData | undefined)?.kind === "punchCreate";
const isAction = (d: unknown): d is ActionData => (d as ActionData | undefined)?.kind === "punchAction";

export function usePendingCreates(projectId?: string): PendingCreate[] {
  const entries = useOutbox();
  return useMemo(
    () => entries
      .filter((e) => isCreate(e.data) && e.scope === projectId)
      .map((e) => {
        const d = e.data as CreateData;
        return { clientRequestId: e.id, projectId: d.projectId, input: d.input, companyName: d.companyName, file: d.file, localUrl: d.localUrl, state: e.state === "failed" ? "failed" as const : "sending" as const, error: e.error, startedAt: e.createdAt };
      })
      .reverse(),
    [entries, projectId]
  );
}

/** Saves a new item in the background; resolves with its detail (or rejects; the row then shows Retry). */
export function createPunch(queryClient: QueryClient, projectId: string, input: PunchInput, companyName: string, file?: File) {
  const clientRequestId = newRequestId();
  const localUrl = file && /^image\/(jpeg|png|webp)$/.test(file.type) ? URL.createObjectURL(file) : undefined;
  const data: CreateData = { kind: "punchCreate", projectId, input, companyName, file, localUrl };
  return enqueue<PunchDetail & { created: boolean }, CreateData>(
    // Each new item is its own record: several go side by side. The request id is the outbox id,
    // so a retry never makes two.
    { id: clientRequestId, target: `punchCreate:${clientRequestId}`, scope: projectId, label: input.title, kind: "create", data },
    {
      send: () => call<PunchDetail & { created: boolean }>({ action: "create", projectId, clientRequestId, withPhoto: Boolean(file), ...input }),
      onSaved: (detail) => {
        putDetail(queryClient, projectId, detail);
        // The photo follows through the photo queue, linked as the item's before photo.
        if (file && detail.created !== false && detail.item.beforePhotos === 0) {
          enqueuePhotos(projectId, [file], { locationLabel: input.location || undefined, tags: ["punch"], link: { type: "punchItem", id: detail.item.ItemId, role: "before" } });
        }
        if (localUrl) URL.revokeObjectURL(localUrl);
      },
      onDiscarded: () => {
        if (localUrl) URL.revokeObjectURL(localUrl);
      }
    }
  ).done;
}

export function retryCreate(_queryClient: QueryClient, clientRequestId: string) {
  return retry<PunchDetail & { created: boolean }>(clientRequestId);
}

export function dropCreate(clientRequestId: string) {
  discard(clientRequestId);
}

/** The version to send with an edit: what the person saw, or, behind their own earlier changes, the version those saved. */
function versionToSend(queryClient: QueryClient, projectId: string, d: ActionData): number | undefined {
  if (d.body.action !== "edit") return undefined;
  if (!d.chained) return d.body.version;
  const detail = queryClient.getQueryData<PunchDetail>(detailKey(projectId, d.itemId));
  const row = queryClient.getQueryData<PunchList>(listKey(projectId))?.items.find((i) => i.ItemId === d.itemId);
  return detail?.item.version ?? row?.version ?? d.body.version;
}

/**
 * An everyday change on an item, shown at once and sent in the background (after any earlier
 * change on the same item). `done` settles when the server has answered.
 */
export function sendPunch(queryClient: QueryClient, projectId: string, item: Pick<PunchRow, "ItemId" | "number" | "title">, body: InstantBody, show: InstantShow = {}) {
  const target = `punch:${item.ItemId}`;
  const chained = outboxEntries().some((e) => e.target === target);
  const data: ActionData = { kind: "punchAction", projectId, itemId: item.ItemId, body, show, chained };
  return enqueue<PunchDetail, ActionData>(
    { target, scope: projectId, label: `${item.number} · ${item.title}`, kind: body.action, data },
    {
      send: () => {
        const version = versionToSend(queryClient, projectId, data);
        return call<PunchDetail>({ ...body, ...(version !== undefined ? { version } : {}), projectId });
      },
      onSaved: (detail) => putDetail(queryClient, projectId, detail),
      onFailed: () => {
        // Someone else changed it meanwhile, or it is gone: show the current state under the failed change.
        void queryClient.invalidateQueries({ queryKey: detailKey(projectId, item.ItemId) });
        void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
      }
    }
  );
}

/** One change laid over an item (not for comments; they are added to the thread). */
function applyChange(item: PunchRow, d: ActionData): PunchRow {
  const b = d.body;
  switch (b.action) {
    case "edit":
      return { ...item, ...b.changes };
    case "reassign":
      return { ...item, assigneeCompanyId: b.assigneeCompanyId, assigneeUserId: b.assigneeUserId, assigneeCompanyName: d.show.assigneeCompanyName ?? item.assigneeCompanyName, assigneeName: d.show.assigneeName };
    case "start":
      return { ...item, status: "inProgress" };
    case "markReady":
      return { ...item, status: "readyForReview" };
    default:
      return item;
  }
}

/** The item as the person expects it: the server's copy with their changes not saved yet laid over it. */
function withPending(detail: PunchDetail, entries: OutboxEntry[]): PunchDetail {
  const mine = entries.filter((e) => isAction(e.data) && e.data.itemId === detail.item.ItemId);
  if (!mine.length) return detail;
  let item = detail.item;
  let can = detail.can;
  const comments = [...detail.comments];
  for (const e of mine) {
    const d = e.data as ActionData;
    if (d.body.action === "comment") {
      comments.push({ ItemId: e.id, body: d.body.body, authorUserId: d.show.author?.userId ?? "", authorName: d.show.author?.name ?? "", postedAt: new Date(e.createdAt).toISOString(), mentions: d.show.mentions ?? [], outbox: e.state === "failed" ? "failed" : "sending" });
      continue;
    }
    // A change the server refused is not shown as done; the item's outbox note offers Retry / Discard.
    if (e.state === "failed") continue;
    item = applyChange(item, d);
    // While the status is on its way, the next step waits for the server's answer.
    if (d.body.action === "start" || d.body.action === "markReady") can = { ...can, start: false, markReady: false, close: false, sendBack: false, reopen: false, void: false };
  }
  return { ...detail, item, can, comments };
}

function rowsWithPending(list: PunchList, entries: OutboxEntry[]): PunchList {
  const changes = entries.filter((e) => isAction(e.data) && e.state !== "failed" && e.data.body.action !== "comment");
  if (!changes.length) return list;
  return { ...list, items: list.items.map((row) => changes.reduce((r, e) => ((e.data as ActionData).itemId === r.ItemId ? applyChange(r, e.data as ActionData) : r), row)) };
}

/** Per item, its changes in the outbox (for the list's "Sending…" / "Not saved" marks). */
export function usePunchOutboxByItem(projectId?: string): Map<string, OutboxEntry[]> {
  const entries = usePunchOutbox(projectId);
  return useMemo(() => {
    const map = new Map<string, OutboxEntry[]>();
    for (const e of entries) {
      const id = (e.data as ActionData).itemId;
      map.set(id, [...(map.get(id) ?? []), e]);
    }
    return map;
  }, [entries]);
}

/** The item's changes in the outbox (for "Sending…" and the Retry / Discard note). */
export function usePunchOutbox(projectId?: string, itemId?: string): OutboxEntry[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter((e) => isAction(e.data) && e.scope === projectId && (!itemId || e.data.itemId === itemId)), [entries, projectId, itemId]);
}

/** A before or after photo for an item that already exists (the detail panel). */
export function addPunchPhoto(projectId: string, itemId: string, role: "before" | "after", files: File[], locationLabel?: string) {
  enqueuePhotos(projectId, files, { locationLabel: locationLabel || undefined, tags: ["punch", role], link: { type: "punchItem", id: itemId, role } });
}

/**
 * Punch photos in the app's photo queue: per item, whether one is still going up or failed. When
 * one is saved, the item and the list are read again so its thumbnail and "after photo" show.
 */
export function usePunchPhotoQueue(projectId?: string) {
  const queryClient = useQueryClient();
  const { items } = usePhotoQueue();
  const seen = useRef(new Set<string>());
  // Uploads that finished but whose item hasn't been re-read yet. Until the re-read lands, the
  // row and the panel still say "no photo", so these count as "uploading" to avoid a false
  // "photo missing" flash.
  const [settling, setSettling] = useState<ReadonlySet<string>>(new Set());
  const mine = items.filter((x) => x.projectId === projectId && x.options.link?.type === "punchItem");
  useEffect(() => {
    if (!projectId) return;
    for (const x of mine) {
      if (x.state !== "done" || seen.current.has(x.id) || !x.options.link) continue;
      seen.current.add(x.id);
      const id = x.id;
      setSettling((s) => new Set(s).add(id));
      void Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: detailKey(projectId, x.options.link.id) }),
        queryClient.invalidateQueries({ queryKey: listKey(projectId) }),
      ]).then(() =>
        setSettling((s) => {
          const next = new Set(s);
          next.delete(id);
          return next;
        }),
      );
    }
  }, [mine, projectId, queryClient]);
  // previews: the photo on this device while it travels (the server copy shows after the re-read),
  // so an after photo isn't an empty "uploading" box for the ~60 s a queued Function run takes.
  const byItem = new Map<string, { uploading: number; failed: string[]; before: number; after: number; previews: { before: string[]; after: string[] } }>();
  for (const x of mine) {
    if (x.state === "done" && !settling.has(x.id)) continue;
    const id = x.options.link!.id;
    const link = x.options.link!;
    const role = link.type === "punchItem" ? link.role : "before";
    const s = byItem.get(id) ?? { uploading: 0, failed: [], before: 0, after: 0, previews: { before: [], after: [] } };
    if (x.state === "failed") s.failed.push(x.id);
    else {
      s.uploading += 1;
      if (x.localUrl) s.previews[role].push(x.localUrl);
    }
    s[role] += 1;
    byItem.set(id, s);
  }
  return byItem;
}

export const refusalText = (error: unknown, fallback: string) => (error instanceof FunctionRefused ? error.message : fallback);
