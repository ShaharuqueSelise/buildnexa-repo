// Inspections (Part 3, desktop screens): a QA or safety walk built from a template in Project
// settings, each line answered Pass / Fail / N/A, signed off when every line is answered. Everything
// is read and written through the inspections Function (functions/inspections), which decides who
// sees what: the PM, superintendent and DC see every inspection, a subcontractor their own company's,
// the owner signed-off ones only. Every change answers the fresh detail, which goes into the cache.
import { useEffect, useMemo, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { enqueue, useOutbox } from "../../lib/outbox";
import type { OutboxEntry } from "../../lib/outbox";
import { FUNCTIONS, FunctionRefused, callFunction } from "../../lib/blocks/functions";
import { projectCan } from "../../lib/permissions";
import type { Place } from "../../lib/places";
import type { TradeCategory } from "../../lib/trades";
import { enqueuePhotos, usePhotoQueue } from "../photos/photosApi";
import type { QueueItem } from "../photos/photosApi";

export type InspStatus = "open" | "signedOff" | "void";
export type LineResult = "open" | "pass" | "fail" | "na";
export const INSP_STATUSES: InspStatus[] = ["open", "signedOff", "void"];
export const LINE_RESULTS: LineResult[] = ["pass", "fail", "na"];
/** The same limits as functions/inspections/index.js. */
export const INSP_NOTE_MAX = 500;
export const INSP_TITLE_MAX = 140;

export type InspCounts = { pass: number; fail: number; na: number; open: number };

export type InspSummary = {
  id: string;
  number: string;
  title: string;
  status: InspStatus;
  templateName: string;
  placeCode: string;
  placePath: string;
  location: string;
  trade: string;
  companyId: string;
  companyName: string;
  counts: InspCounts;
  createdByName: string;
  createdAt: string;
  signedOffAt: string;
  signedOffByName: string;
  reInspectionOfNumber: string;
  reInspectedByNumber: string;
};

export type InspLine = {
  id: string;
  section: string;
  text: string;
  result: LineResult;
  note: string;
  photoIds: string[];
  punchItemId: string;
  answeredByUserId: string;
  answeredByName: string;
  answeredAt: string | null;
};

export type Inspection = InspSummary & {
  version: number;
  templateId: string;
  lines: InspLine[];
  signOffNote: string;
  reInspectionOf: string;
  reInspectedById: string;
  voidedAt: string;
  voidReason: string;
};

export type InspCan = { answer: boolean; editLines: boolean; edit: boolean; signOff: boolean; openLines: number; reInspect: boolean; void: boolean;
  /** Add photos to lines and take them off (open inspections, the people who run it). */
  photos?: boolean;
  /** Make a punch item from a failed line (punch item creators, while not void). */
  punch?: boolean };
export type InspEvent = { id: string; action: string; actorName?: string; at: string; summary?: string; reason?: string };

export type InspList = {
  inspections: InspSummary[];
  role: string;
  can: { create: boolean };
  templates: { id: string; name: string; lines: number }[];
  companies: { companyId: string; companyName: string; tradeCode: string }[];
  trades: TradeCategory[];
  places: Place[];
  today: string;
};

/** Photo links for an hour: photo id -> 320 px and 1600 px copies. */
export type InspPhotos = Record<string, { thumb?: string; preview?: string }>;
/** Punch items made from failed lines: item id -> number and status. */
export type InspPunch = Record<string, { number: string; status: string }>;
/** On a re-inspection: what each line said when it failed last time (line id -> note, punch item, photo count). */
export type InspPrevious = Record<string, { note: string; punchItemId: string; photos: number }>;
export type InspDetail = { inspection: Inspection; can: InspCan; history: InspEvent[]; role: string; photos?: InspPhotos; punch?: InspPunch; previous?: InspPrevious; created?: boolean };

export type NewLine = { id?: string; text: string; section?: string };
export type Answer = { lineId: string; result?: LineResult; note?: string };

export type CreateInput = {
  clientRequestId: string;
  templateId?: string;
  lines?: NewLine[];
  title?: string;
  placeCode?: string;
  location?: string;
  trade?: string;
  companyId?: string;
};
export type EditChanges = Partial<{ title: string; placeCode: string; location: string; trade: string; companyId: string }>;

const listKey = (projectId?: string) => ["inspections", projectId ?? ""];
const oneKey = (projectId?: string, id?: string) => ["inspection", projectId ?? "", id ?? ""];
const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.inspections, body);

/** Who may open the Inspections page at all (the server still filters what they see). */
export const mayViewInspections = (role?: string) =>
  Boolean(role) && (projectCan(role, "inspection.view") || projectCan(role, "inspection.view_own") || projectCan(role, "inspection.view_signed_off") || projectCan(role, "inspection.run"));

export function useInspectionList(projectId?: string) {
  return useQuery({
    queryKey: listKey(projectId),
    queryFn: () => call<InspList>({ action: "list", projectId }),
    enabled: Boolean(projectId && FUNCTIONS.inspections)
  });
}

export function useInspection(projectId?: string, inspectionId?: string) {
  const query = useQuery({
    queryKey: oneKey(projectId, inspectionId),
    queryFn: () => call<InspDetail>({ action: "get", projectId, inspectionId }),
    enabled: Boolean(projectId && inspectionId && FUNCTIONS.inspections)
  });
  // A change of the details still in the outbox is shown as made (A3).
  const outbox = useOutbox();
  const data = useMemo(() => (query.data ? inspWithPending(query.data, outbox) : query.data), [query.data, outbox]);
  return { data, isLoading: query.isLoading, isError: query.isError, error: query.error, dataUpdatedAt: query.dataUpdatedAt, refetch: query.refetch };
}

// ---------- instant saves: the app's outbox (R2 · A3, part 5) ----------
// Starting an inspection and changing its details go into the outbox (lib/outbox.ts): the form closes
// at once and the outbox sends the change in the background. A started inspection opens by itself as
// soon as the server has made it, if the person is still on the list. Answers were already sent in the
// background (useAnswerQueue). Changing the checks, sign-off, re-inspection and void wait for the server.

type InspCreateData = { kind: "inspCreate"; projectId: string; where?: string };
type InspEditData = { kind: "inspEdit"; projectId: string; inspectionId: string; changes: EditChanges };
const isInspCreate = (d: unknown): d is InspCreateData => (d as InspCreateData | undefined)?.kind === "inspCreate";
const isInspEdit = (d: unknown): d is InspEditData => (d as InspEditData | undefined)?.kind === "inspEdit";

// The inspection the server made a moment ago, for the list that is on screen to open.
let started: { projectId: string; id: string; number: string; at: number } | null = null;
const startedListeners = new Set<() => void>();

/** Starts an inspection in the background. The request id is the outbox id, so a retry never makes two. */
export function startInspection(queryClient: QueryClient, projectId: string, input: CreateInput, label: string, where?: string) {
  const data: InspCreateData = { kind: "inspCreate", projectId, where };
  return enqueue<InspDetail, InspCreateData>(
    { id: input.clientRequestId, target: `inspCreate:${input.clientRequestId}`, scope: projectId, label, kind: "inspCreate", data },
    {
      send: () => call<InspDetail>({ action: "create", ...input, projectId }),
      onSaved: (detail) => {
        queryClient.setQueryData(oneKey(projectId, detail.inspection.id), detail);
        void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
        started = { projectId, id: detail.inspection.id, number: detail.inspection.number, at: Date.now() };
        for (const l of startedListeners) l();
      }
    }
  );
}

/**
 * For the inspections list (desktop and phone): `open` is called with an inspection this person
 * started a moment ago, once the server has made it, while the list is on screen.
 */
export function useOpenStarted(projectId: string | undefined, open: (id: string, number: string) => void) {
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const take = () => {
      if (!started || started.projectId !== projectId || Date.now() - started.at > 120_000) return;
      const s = started;
      started = null;
      openRef.current(s.id, s.number);
    };
    startedListeners.add(take);
    return () => {
      startedListeners.delete(take);
    };
  }, [projectId]);
}

/** A change of the details (title, place, company, trade), shown at once and sent in the background. */
export function sendInspectionEdit(queryClient: QueryClient, projectId: string, insp: Pick<Inspection, "id" | "number" | "title">, changes: EditChanges) {
  const data: InspEditData = { kind: "inspEdit", projectId, inspectionId: insp.id, changes };
  return enqueue<InspDetail, InspEditData>(
    { target: `inspection:${insp.id}`, scope: projectId, label: `${insp.number} · ${insp.title}`, kind: "edit", data },
    {
      send: () => call<InspDetail>({ action: "edit", inspectionId: insp.id, changes, projectId }),
      onSaved: (detail) => {
        queryClient.setQueryData(oneKey(projectId, detail.inspection.id), detail);
        void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
      },
      onFailed: () => void queryClient.invalidateQueries({ queryKey: oneKey(projectId, insp.id) })
    }
  );
}

/** The inspection with the person's unsaved detail changes laid over it (the place's path and the company's name follow with the server's answer). */
function inspWithPending(detail: InspDetail, entries: OutboxEntry[]): InspDetail {
  const mine = entries.filter((e) => isInspEdit(e.data) && e.data.inspectionId === detail.inspection.id && e.state !== "failed");
  if (!mine.length) return detail;
  return { ...detail, inspection: mine.reduce((i, e) => ({ ...i, ...(e.data as InspEditData).changes }), detail.inspection) };
}

/** One inspection's changes in the outbox (for "Sending…" and the Retry / Discard note). */
export function useInspectionOutbox(projectId?: string, inspectionId?: string): OutboxEntry[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter((e) => isInspEdit(e.data) && e.data.projectId === projectId && e.data.inspectionId === inspectionId), [entries, projectId, inspectionId]);
}

/** Inspections of this project being started, newest first. */
export function useInspectionCreates(projectId?: string): OutboxEntry[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter((e) => isInspCreate(e.data) && e.data.projectId === projectId).reverse(), [entries, projectId]);
}
/** Where an inspection being started will be (for its row above the list). */
export const inspCreateWhere = (e: OutboxEntry) => (isInspCreate(e.data) ? e.data.where : undefined);

type ActionBody =
  | ({ action: "create" } & CreateInput)
  | { action: "edit"; inspectionId: string; changes: EditChanges }
  | { action: "setLines"; inspectionId: string; lines: NewLine[] }
  | { action: "answer"; inspectionId: string; answers: Answer[] }
  | { action: "signOff"; inspectionId: string; note?: string }
  | { action: "reInspect"; inspectionId: string; clientRequestId: string }
  | { action: "void"; inspectionId: string; reason: string }
  | { action: "removePhoto"; inspectionId: string; lineId: string; photoId: string };

/** Every write; the answer (the fresh detail) goes into the cache and the list is read again. */
export function useInspectionAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ActionBody) => call<InspDetail>({ ...body, projectId }),
    onSuccess: (detail, body) => {
      queryClient.setQueryData(oneKey(projectId, detail.inspection.id), detail);
      // A re-inspection also changed its parent (the "re-inspected in" link).
      if (body.action === "reInspect") void queryClient.invalidateQueries({ queryKey: oneKey(projectId, body.inspectionId) });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
    }
  });
}

export const refusalText = (error: unknown, fallback: string) => (error instanceof FunctionRefused ? error.message : fallback);

/** The lines grouped under their section headings, in order ("" = no heading). */
export function sectionsOf<L extends { section: string }>(lines: L[]): { section: string; lines: L[] }[] {
  const out: { section: string; lines: L[] }[] = [];
  for (const l of lines) {
    const last = out[out.length - 1];
    if (last && last.section === l.section) last.lines.push(l);
    else out.push({ section: l.section, lines: [l] });
  }
  return out;
}

/** The lines as the textarea shows them: "# Section" before each new section. */
export function linesToText(lines: { section: string; text: string }[]): string {
  const out: string[] = [];
  let section = "";
  for (const l of lines) {
    if (l.section !== section) {
      if (l.section) out.push(`# ${l.section}`);
      section = l.section;
    }
    out.push(l.text);
  }
  return out.join("\n");
}

/**
 * The textarea back into lines; a line that is unchanged keeps its id (and so its answer). Lines
 * are matched by section and text, in order, so a repeated line under two headings keeps both.
 */
export function textToLines(text: string, before: { id: string; section: string; text: string }[]): NewLine[] {
  const pool = [...before];
  const out: NewLine[] = [];
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim();
    if (!line) continue;
    if (line.startsWith("#")) { section = line.replace(/^#+\s*/, ""); continue; }
    const i = pool.findIndex((b) => b.section === section && b.text === line);
    const id = i >= 0 ? pool.splice(i, 1)[0]?.id : undefined;
    out.push({ ...(id ? { id } : {}), text: line, section });
  }
  return out;
}

export const newRequestId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

// ---------- Part 5: photos on a line, punch items from failed lines ----------
/** Photos for one line go through the app's photo queue (functions/photos add, linked to the line). */
export function addLinePhotos(projectId: string, inspectionId: string, lineId: string, files: File[], location?: string) {
  enqueuePhotos(projectId, files, { tags: ["inspection"], locationLabel: location || undefined, link: { type: "inspection", id: inspectionId, lineId } });
}

/**
 * The queue's photos for this inspection that are not on the line yet (per line), and a fresh read
 * of the inspection each time one of them has been saved or has failed. A saved photo stays in the list until a
 * read of the inspection newer than its save has come back (`updatedAt`), so the line never looks
 * empty while Blocks answers.
 */
export function useLinePhotoQueue(projectId: string, inspectionId: string, updatedAt = 0) {
  const queryClient = useQueryClient();
  const { items } = usePhotoQueue();
  const mine = items.filter((x) => x.projectId === projectId && x.options.link?.type === "inspection" && x.options.link.id === inspectionId);
  // A failed save may still have gone through ("Blocks lost track of this request's result"), so a
  // failure re-reads the inspection too: the photo shows up if it was saved.
  const doneCount = mine.filter((x) => x.state === "done" || x.state === "failed").length;
  const seen = useRef(doneCount);
  const savedAt = useRef(new Map<string, number>());
  useEffect(() => {
    if (doneCount > seen.current) void queryClient.invalidateQueries({ queryKey: oneKey(projectId, inspectionId) });
    seen.current = doneCount;
  }, [doneCount, projectId, inspectionId, queryClient]);
  const byLine = new Map<string, QueueItem[]>();
  for (const x of mine) {
    if (x.options.link?.type !== "inspection") continue;
    if (x.state === "done") {
      if (!savedAt.current.has(x.id)) savedAt.current.set(x.id, Date.now());
      if (updatedAt > (savedAt.current.get(x.id) ?? 0)) continue;
    }
    const id = x.options.link.lineId;
    byLine.set(id, [...(byLine.get(id) ?? []), x]);
  }
  return byLine;
}

export type MakePunchInput = { lineId: string; title?: string; assigneeCompanyId?: string; location?: string };

/** A punch item from a failed line (functions/punch create with inspection: { inspectionId, lineId }). */
export function useMakePunch(projectId: string, inspectionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: MakePunchInput & { clientRequestId: string }) =>
      callFunction<{ item: { ItemId: string; number: string; status: string; assigneeCompanyName?: string } }>(FUNCTIONS.punch, {
        action: "create",
        projectId,
        clientRequestId: input.clientRequestId,
        inspection: { inspectionId, lineId: input.lineId },
        ...(input.title ? { title: input.title } : {}),
        ...(input.assigneeCompanyId ? { assigneeCompanyId: input.assigneeCompanyId } : {}),
        ...(input.location ? { location: input.location } : {})
      }),
    // The line points to the new item at once (the server wrote the same), so the form turns into
    // the item's number in one step instead of showing "Make punch item" again until the re-read.
    onSuccess: (r, input) => {
      queryClient.setQueryData<InspDetail>(oneKey(projectId, inspectionId), (d) => d && {
        ...d,
        inspection: { ...d.inspection, lines: d.inspection.lines.map((l) => (l.id === input.lineId ? { ...l, punchItemId: r.item.ItemId } : l)) },
        punch: { ...(d.punch ?? {}), [r.item.ItemId]: { number: r.item.number, status: r.item.status || "open" } }
      });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: oneKey(projectId, inspectionId) });
      void queryClient.invalidateQueries({ queryKey: ["punch", projectId] });
      void queryClient.invalidateQueries({ queryKey: ["photos", projectId] });
    }
  });
}
