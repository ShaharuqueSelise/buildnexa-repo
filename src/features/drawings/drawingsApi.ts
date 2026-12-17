// Drawings: every read and write goes through the drawings Function (functions/drawings), which
// checks the person's project role (who uploads, who pins, which pins a subcontractor sees).
//
// Upload: the browser opens each PDF with pdf.js first: it must have exactly one page, and its
// page size and a small thumbnail come from that page. Then upload links (PDF + thumbnail), the
// two PUTs to storage, and one publish call for up to 10 sheets. The dialog stays open while that
// runs (no background queue: drawings are uploaded at a desk, not on site).
import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FUNCTIONS, callFunction } from "../../lib/blocks/functions";
import { MAX_FILE_BYTES, put } from "../files/files";
import { fetchBytes, pdfjs } from "../files/FileViewer";
import { bookmarkGuess, plainText, type PageText } from "./sheetReading";
import type { SheetScale } from "./measure";
import type { LinkEdits } from "./sheetLinks";

export type DrawingCan = {
  upload: boolean; manage: boolean; pin: boolean; createRfi: boolean; createPunch?: boolean;
  /** GC team: sees every company's answer to a new revision and reminds them. */
  followUp?: boolean;
  /** A subcontractor: confirms their company builds to the newest revision. */
  confirm?: boolean;
  /** PM, superintendent, document controller: approves or rejects a designer's revision. */
  approve?: boolean;
  /** Everyone on the team: draws private markups (F2). */
  markup?: boolean;
  /** GC team and designer: shares markups with the team. */
  shareMarkup?: boolean;
  /** GC team and designer: sets a revision's scale for everyone (F3). */
  setScale?: boolean;
  editLinks?: boolean;
};
export type Discipline = { code: string; name: string };

/** pending: a designer's revision waiting for approval; rejected: an approver turned it down. Both
 *  are seen by approvers and the designer who uploaded it only, and never become current by themselves. */
export type RevisionStatus = "current" | "superseded" | "void" | "pending" | "rejected";

export type RevisionSummary = {
  ItemId: string;
  revisionIndex: number;
  revisionLabel: string;
  issuedDate: string;
  status: RevisionStatus;
  uploadedByName: string;
  uploadedAt: string;
  sizeBytes: number;
  note: string;
};

export type Revision = RevisionSummary & {
  /** The revision's scale (F3), when someone set one. */
  scale?: SheetScale;
  /** Hand-made link changes (F4); the links themselves are found in the drawing's text. */
  linkEdits?: LinkEdits & { byName: string; at: string };
  /** Its text has been read for search (F7). */
  textRead?: boolean;
  fileName: string;
  pageWidthPt: number;
  pageHeightPt: number;
  uploadedByUserId: string;
  supersededAt?: string;
  voidReason?: string;
  voidedAt?: string;
  thumbUrl?: string;
  pdfUrl?: string;
  changesStatus?: ChangesState;
  changeAreas?: ChangeArea[];
  /** A designer's revision: who approved or rejected it, and why it was rejected. */
  reviewedByName?: string;
  reviewedAt?: string;
  rejectReason?: string;
  /** Pending or rejected: the revision that was current when it was proposed. */
  basedOnRevisionIndex?: number;
  /** The RFIs this revision was issued for. */
  rfiIds?: string[];
};

/** A designer's revision waiting for approval on a sheet (approvers and the uploader only). */
export type Proposal = {
  revisionId: string;
  revisionIndex: number;
  revisionLabel: string;
  previousIndex: number;
  previousLabel: string;
  state: ChangesState;
  areas: ChangeArea[];
  uploadedByName: string;
  uploadedByUserId: string;
  uploadedAt: string;
  note: string;
  /** A newer revision was issued since: it can only be rejected. */
  outOfDate: boolean;
  rfiIds: string[];
  /** The RFIs it was uploaded for (number blank if the caller can't open them). */
  rfis?: { ItemId: string; number: string }[];
  /** Set while that RFI is open: the revision is approved or rejected there, not here. */
  decideOn?: { ItemId: string; number: string };
  canDecide: boolean;
};

// ---------- revision impact ----------
/** A changed part of the sheet, as fractions of the page (0..1). */
export type ChangeArea = { x: number; y: number; w: number; h: number };
/**
 * first: nothing to compare with. pending: not compared yet. compared: `areas` changed.
 * redrawn / notComparable / failed: every pinned open item is to check.
 */
export type ChangesState = "first" | "pending" | "compared" | "redrawn" | "notComparable" | "failed";
export type CompanyAnswer = {
  companyId: string;
  companyName: string;
  status: "notOpened" | "opened" | "confirmed";
  openedAt?: string;
  confirmedAt?: string;
  confirmedByName?: string;
  remindedAt?: string;
};
export type Impact = {
  revisionId: string;
  revisionIndex: number;
  revisionLabel: string;
  previousLabel: string;
  previousIndex: number;
  state: ChangesState;
  areas: ChangeArea[];
  comparedAt?: string;
  /** Pin ids: open items placed earlier, in a changed area, not checked yet. */
  toCheck: string[];
  checked: string[];
  hiddenToCheck: number;
  confirmed: number;
  total: number;
  /** Every subcontractor company's answer: the GC team only. */
  companies: CompanyAnswer[];
  /** The caller's company (a subcontractor). */
  mine?: CompanyAnswer;
};
export type ImpactSummary = {
  state: ChangesState;
  revisionLabel: string;
  previousLabel: string;
  changes: number;
  toCheck: number;
  confirmed: number;
  total: number;
  mine?: CompanyAnswer["status"];
};

export type SheetRow = {
  ItemId: string;
  sheetNumber: string;
  title: string;
  discipline: string;
  setName: string;
  sortKey: string;
  version: number;
  removed: boolean;
  current?: Revision;
  revisions: RevisionSummary[];
  /** Open pins the person can see on the current revision, all of them, and the ones hidden from them. */
  pins: number;
  pinsTotal: number;
  hiddenPins: number;
  impact?: ImpactSummary;
  proposal?: Proposal;
};

export type SheetPin = {
  ItemId: string;
  sheetId: string;
  x: number;
  y: number;
  fromRevisionIndex: number;
  /** 0 = still shown on the newest revision. */
  toRevisionIndex: number;
  version: number;
  type: "rfi" | "punchItem" | "photo";
  recordId: string;
  number: string;
  title: string;
  status: string;
  closed: boolean;
  dueDate: string;
  ballInCourtName: string;
  /** Punch pins: the company that fixes it. */
  companyName?: string;
  /** Punch pins: the trade's code, name and colour from the project's list ("" when the item has none). */
  trade?: string;
  tradeName?: string;
  tradeColour?: string;
  /** Photo pins (a daily log, RFI or punch item photo): the log or record it is on, when and by whom
   *  it was taken, image links. `logDate` is set for log photos only. */
  logId?: string;
  logDate?: string;
  linkType?: "dailyLog" | "rfi" | "punchItem";
  linkId?: string;
  /** The log's date, or the RFI / punch item number. */
  linkNumber?: string;
  linkTitle?: string;
  takenAt?: string;
  takenByName?: string;
  thumbUrl?: string;
  previewUrl?: string;
  createdByName: string;
  createdAt: string;
  canMove: boolean;
  canRemove: boolean;
  /** Revision impact: someone confirmed the pin still fits this revision. */
  checkedRevisionIndex?: number;
  checkedByName?: string;
  checkedAt?: string;
  /** A pin moved on a newer revision starts as a new pin. */
  movedFromPinId?: string;
  /** The caller may confirm it still fits (GC team, ball holder, whoever placed it). */
  canCheck?: boolean;
  /** Only in the page: saved here, the answer is on its way. */
  saving?: boolean;
};

/** distance, path and area are measurements (F3): their readings come from the revision's scale. */
export type MarkupKind = "cloud" | "box" | "arrow" | "pen" | "text" | "distance" | "path" | "area";
export type MarkupColor = "red" | "blue" | "green" | "amber";

/**
 * A markup drawn on the sheet (F2, R2_DRAWINGS_PLAN.md). points: page fractions in x,y pairs: box, cloud
 * and arrow [x1, y1, x2, y2], pen [x, y, x, y, …], text [x, y]. Private ones reach their author only.
 * Like a pin it shows from fromRevisionIndex until toRevisionIndex (0 = still open); on a newer
 * revision its author says it still fits (checkedRevisionIndex) or ends it there.
 */
export type SheetMarkup = {
  ItemId: string;
  sheetId: string;
  kind: MarkupKind;
  color: MarkupColor;
  text: string;
  shared: boolean;
  points: number[];
  fromRevisionIndex: number;
  toRevisionIndex: number;
  checkedRevisionIndex: number;
  version: number;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  mine: boolean;
  canEdit: boolean;
  canShare: boolean;
  canRemove: boolean;
  /** Only in the page: saved here, the answer is on its way. */
  saving?: boolean;
};

export type PinnableRfi = { ItemId: string; number: string; subject: string; status: string };
/** Active punch items without a pin yet. */
export type PinnablePunch = { ItemId: string; number: string; title: string; status: string; companyName: string };

type Common = { role: string; archived: boolean; can: DrawingCan; today: string; disciplines: Discipline[]; linksExpireAt: string };
export type Register = Common & { sets: string[]; sheets: SheetRow[] };
export type SheetDetail = Common & { sheet: SheetRow; revisions: Revision[]; pins: SheetPin[]; hiddenPins: number; rfis: PinnableRfi[]; punchItems?: PinnablePunch[]; impact?: Impact; markups?: SheetMarkup[] };

const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.drawings, body);
const listKey = (projectId?: string) => ["drawings", projectId ?? "", "list"];
const sheetKey = (projectId?: string, sheetId?: string) => ["drawings", projectId ?? "", "sheet", sheetId ?? ""];

/** Loads again just before the storage links run out (about an hour). */
function useRefreshAt(expires: string | undefined, queryKey: unknown[]) {
  const queryClient = useQueryClient();
  const k = JSON.stringify(queryKey);
  useEffect(() => {
    if (!expires) return;
    const wait = Math.max(5_000, Date.parse(expires) - Date.now());
    const timer = window.setTimeout(() => void queryClient.invalidateQueries({ queryKey }), wait);
    return () => window.clearTimeout(timer);
  }, [expires, k]); // eslint-disable-line react-hooks/exhaustive-deps
}

export function useDrawings(projectId?: string) {
  const query = useQuery({
    queryKey: listKey(projectId),
    queryFn: () => call<Register>({ action: "list", projectId }),
    enabled: Boolean(projectId && FUNCTIONS.drawings)
  });
  useRefreshAt(query.data?.linksExpireAt, listKey(projectId));
  return query;
}

/** The register when it's needed once (uploading for an RFI): from the cache if read in the last minute. */
export function fetchRegister(queryClient: ReturnType<typeof useQueryClient>, projectId: string) {
  return queryClient.fetchQuery({ queryKey: listKey(projectId), queryFn: () => call<Register>({ action: "list", projectId }), staleTime: 60_000 });
}

export function useSheet(projectId?: string, sheetId?: string) {
  const query = useQuery({
    queryKey: sheetKey(projectId, sheetId),
    queryFn: () => call<SheetDetail>({ action: "sheet", projectId, sheetId }),
    enabled: Boolean(projectId && sheetId && FUNCTIONS.drawings)
  });
  useRefreshAt(query.data?.linksExpireAt, sheetKey(projectId, sheetId));
  return query;
}

export function revisionLinks(projectId: string, revisionIds: string[]) {
  return call<{ links: Record<string, { thumb?: string }> }>({ action: "links", projectId, revisionIds });
}

type SheetAction =
  | { action: "updateSheet"; sheetId: string; version: number; sheetNumber?: string; title?: string; discipline?: string; setName?: string }
  | { action: "voidRevision"; sheetId: string; revisionId: string; reason: string }
  | { action: "pin"; sheetId: string; revisionIndex: number; x: number; y: number; recordType: "rfi" | "punchItem" | "photo"; recordId: string; temp: SheetPin }
  | { action: "movePin"; sheetId: string; pinId: string; revisionIndex: number; x: number; y: number }
  | { action: "removePin"; sheetId: string; pinId: string }
  | { action: "checkPin"; sheetId: string; pinId: string; undo?: boolean; revisionIndex: number; byName: string }
  | { action: "confirmRevision"; sheetId: string; revisionId: string; byName: string }
  | { action: "remindRevision"; sheetId: string; revisionId: string; companyId?: string }
  | { action: "askHolders"; sheetId: string; revisionId: string }
  | { action: "reviewRevision"; sheetId: string; revisionId: string; decision: "approve" | "reject"; reason?: string };

const IMPACT_ACTIONS = new Set(["checkPin", "confirmRevision", "remindRevision", "askHolders", "reviewRevision"]);

type ActionAnswer = Partial<SheetDetail> & { pin?: SheetPin; replacedPinId?: string; pinId?: string; sheetRemoved?: boolean; already?: boolean; reminded?: string[]; skipped?: number; notified?: number };

/**
 * Changes on one sheet. Pins move, appear and disappear at once on screen (a call can wait up to
 * a minute in the Blocks queue); a refusal puts the sheet back as it was and loads it again.
 */
export function useDrawingAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ temp: _t, byName: _b, ...body }: SheetAction & { temp?: SheetPin; byName?: string }) =>
      call<ActionAnswer>(body.action === "checkPin" ? { action: "checkPin", pinId: body.pinId, undo: body.undo, projectId } : { ...body, projectId }),
    onMutate: async (body) => {
      const k = sheetKey(projectId, body.sheetId);
      await queryClient.cancelQueries({ queryKey: k });
      const before = queryClient.getQueryData<SheetDetail>(k);
      queryClient.setQueryData<SheetDetail>(k, (old) => {
        if (!old) return old;
        if (body.action === "pin") return { ...old, pins: [...old.pins, { ...body.temp, saving: true }] };
        if (body.action === "movePin") {
          return {
            ...old,
            pins: old.pins.flatMap((p) => {
              if (p.ItemId !== body.pinId) return [p];
              // Placed on an older revision: it stays there, and a copy starts on this one.
              if (p.fromRevisionIndex < body.revisionIndex) {
                return [{ ...p, toRevisionIndex: body.revisionIndex - 1 }, { ...p, ItemId: `moving-${p.ItemId}`, fromRevisionIndex: body.revisionIndex, toRevisionIndex: 0, x: body.x, y: body.y, saving: true }];
              }
              return [{ ...p, x: body.x, y: body.y, saving: true }];
            })
          };
        }
        if (body.action === "removePin") return { ...old, pins: old.pins.filter((p) => p.ItemId !== body.pinId) };
        if (body.action === "checkPin" && old.impact) {
          const i = old.impact;
          const toCheck = body.undo ? [...i.toCheck, body.pinId] : i.toCheck.filter((id) => id !== body.pinId);
          const checked = body.undo ? i.checked.filter((id) => id !== body.pinId) : [...i.checked, body.pinId];
          return {
            ...old,
            impact: { ...i, toCheck, checked },
            pins: old.pins.map((p) => (p.ItemId === body.pinId ? { ...p, checkedRevisionIndex: body.undo ? 0 : body.revisionIndex, checkedByName: body.undo ? "" : body.byName, saving: true } : p))
          };
        }
        if (body.action === "confirmRevision" && old.impact?.mine) {
          const i = old.impact;
          const mine = i.mine!;
          const counted = mine.status === "confirmed" ? 0 : 1;
          return { ...old, impact: { ...i, confirmed: i.confirmed + counted, mine: { ...mine, status: "confirmed", confirmedAt: new Date().toISOString(), confirmedByName: body.byName } } };
        }
        return old;
      });
      return { before };
    },
    onSuccess: (answer, body) => {
      const k = sheetKey(projectId, body.sheetId);
      if (answer.sheet && answer.revisions) {
        queryClient.setQueryData<SheetDetail>(k, (old) => (old ? { ...old, ...answer } as SheetDetail : old));
      } else if (answer.pin) {
        const saved = answer.pin;
        queryClient.setQueryData<SheetDetail>(k, (old) => {
          if (!old) return old;
          const tempId = body.action === "pin" ? body.temp.ItemId : body.action === "movePin" ? `moving-${body.pinId}` : "";
          const rest = old.pins.filter((p) => p.ItemId !== tempId && p.ItemId !== saved.ItemId);
          return { ...old, pins: [...rest, saved] };
        });
      }
      if (body.action !== "pin" && body.action !== "movePin" && body.action !== "removePin") void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
    },
    onError: (_error, body, context) => {
      const k = sheetKey(projectId, body.sheetId);
      if (context?.before) queryClient.setQueryData(k, context.before);
      void queryClient.invalidateQueries({ queryKey: k });
    },
    onSettled: (_a, _e, body) => {
      if (IMPACT_ACTIONS.has(body.action)) {
        void queryClient.invalidateQueries({ queryKey: sheetKey(projectId, body.sheetId) });
        void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
      }
      if (body.action === "pin" || body.action === "movePin" || body.action === "removePin") {
        void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
        // A punch item shows where it is pinned, and the sheet offers only unpinned items to link.
        void queryClient.invalidateQueries({ queryKey: ["punch", projectId ?? ""] });
        void queryClient.invalidateQueries({ queryKey: ["punchItem", projectId ?? ""] });
        // A log photo shows "Pinned on A-101".
        void queryClient.invalidateQueries({ queryKey: photoPinsKey(projectId) });
        if (body.action !== "movePin") void queryClient.invalidateQueries({ queryKey: sheetKey(projectId, body.sheetId) });
      }
    }
  });
}

/** Sets (or with widthMetres 0 clears) a revision's scale for everyone; the sheet shows it at once. */
export function useScaleAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sheetId: _s, ...body }: { sheetId: string; revisionId: string; widthMetres: number; label?: string; source?: string }) =>
      call<{ revision: Revision }>({ action: "setScale", ...body, projectId }),
    onSuccess: (answer, body) => {
      queryClient.setQueryData<SheetDetail>(sheetKey(projectId, body.sheetId), (old) =>
        old ? { ...old, revisions: old.revisions.map((r) => (r.ItemId === answer.revision.ItemId ? { ...r, scale: answer.revision.scale } : r)) } : old);
    }
  });
}

type MarkupAction =
  | { action: "addMarkup"; sheetId: string; revisionIndex: number; kind: MarkupKind; color: MarkupColor; points: number[]; text?: string; shared?: boolean; temp: SheetMarkup }
  | { action: "editMarkup"; sheetId: string; markupId: string; version?: number; points?: number[]; text?: string; color?: MarkupColor }
  | { action: "shareMarkup"; sheetId: string; markupId: string; shared: boolean }
  | { action: "removeMarkup"; sheetId: string; markupId: string }
  | { action: "keepMarkup"; sheetId: string; markupId: string; revisionIndex: number; keep: boolean };

/**
 * Markups change on screen at once (a call can wait in the Blocks queue); the saved markup replaces
 * the one shown. A refusal puts the sheet back as it was and loads it again.
 */
// ---------- search inside drawings (F7) ----------
/**
 * UTF-8 base64: the gateway's firewall refuses requests that carry ordinary drawing text (title blocks,
 * "Client: …"), so drawing text and search words travel encoded.
 */
export function toB64(s: string) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
export type TextHit = { sheetId: string; revisionId: string; count: number; snippet: string };
export type SearchAnswer = { hits: TextHit[]; more: number; unread: number };

/** Sheets whose current revision has the words (3+ characters typed). */
export function useDrawingSearch(projectId: string | undefined, q: string) {
  return useQuery({
    queryKey: ["drawings", projectId ?? "", "search", q],
    queryFn: () => call<SearchAnswer>({ action: "search", projectId, q64: toB64(q) }),
    enabled: Boolean(projectId && FUNCTIONS.drawings && q.length >= 3),
    staleTime: 30_000
  });
}

/** Keeps the text the browser read (up to 20 revisions a call). */
export function saveText(projectId: string, items: { revisionId: string; text: string }[]) {
  return call<{ saved: number }>({ action: "saveText", projectId, items: items.map((i) => ({ revisionId: i.revisionId, text64: toB64(i.text) })) });
}

/**
 * Makes the sheets uploaded before search searchable: reads each current revision's PDF in this browser
 * and keeps its text, 10 at a time. A PDF that can't be fetched stays for next time.
 */
export async function makeSearchable(projectId: string, onProgress: (done: number, total: number) => void, stopped: () => boolean) {
  const { todo } = await call<{ todo: { revisionId: string; sheetNumber: string; pdfUrl: string }[] }>({ action: "textTodo", projectId });
  const lib = await pdfjs();
  let batch: { revisionId: string; text: string }[] = [];
  let done = 0;
  onProgress(0, todo.length);
  for (const item of todo) {
    if (stopped()) break;
    try {
      const doc = await lib.getDocument({ data: await fetchBytes(item.pdfUrl, () => undefined), isEvalSupported: false }).promise;
      try {
        batch.push({ revisionId: item.revisionId, text: plainText(await pageText(lib, await doc.getPage(1))) });
      } finally {
        void doc.destroy();
      }
    } catch {
      // left unread: the next run tries it again
    }
    done += 1;
    onProgress(done, todo.length);
    if (batch.length >= 10) { await saveText(projectId, batch); batch = []; }
  }
  if (batch.length) await saveText(projectId, batch);
  return todo.length;
}

/** Saves a revision's hand-made link changes (F4) as a whole; the sheet shows them at once. */
export function useLinksAction(projectId?: string) {
  const queryClient = useQueryClient();
  const show = (sheetId: string, revisionId: string, linkEdits: Revision["linkEdits"]) =>
    queryClient.setQueryData<SheetDetail>(sheetKey(projectId, sheetId), (old) =>
      old ? { ...old, revisions: old.revisions.map((r) => (r.ItemId === revisionId ? { ...r, linkEdits } : r)) } : old);
  return useMutation({
    mutationFn: ({ sheetId: _s, ...body }: { sheetId: string; revisionId: string; add: LinkEdits["add"]; hide: string[] }) =>
      call<{ revision: Revision }>({ action: "setLinks", ...body, projectId }),
    onMutate: (body) => {
      const old = queryClient.getQueryData<SheetDetail>(sheetKey(projectId, body.sheetId))?.revisions.find((r) => r.ItemId === body.revisionId)?.linkEdits;
      show(body.sheetId, body.revisionId, { ...(old ?? { byName: "", at: "" }), add: body.add, hide: body.hide });
      return { old };
    },
    onError: (_e, body, ctx) => show(body.sheetId, body.revisionId, ctx?.old),
    onSuccess: (answer, body) => show(body.sheetId, body.revisionId, answer.revision.linkEdits)
  });
}

export function useMarkupAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ temp: _t, ...body }: MarkupAction & { temp?: SheetMarkup }) =>
      call<{ markup?: SheetMarkup; markupId?: string; notified?: number }>({ ...body, projectId }),
    onMutate: async (body) => {
      const k = sheetKey(projectId, body.sheetId);
      await queryClient.cancelQueries({ queryKey: k });
      const before = queryClient.getQueryData<SheetDetail>(k);
      queryClient.setQueryData<SheetDetail>(k, (old) => {
        if (!old) return old;
        const list = old.markups ?? [];
        const patch = (id: string, p: Partial<SheetMarkup>) => list.map((m) => (m.ItemId === id ? { ...m, ...p, saving: true } : m));
        switch (body.action) {
          case "addMarkup": return { ...old, markups: [...list, { ...body.temp, saving: true }] };
          case "editMarkup": return { ...old, markups: patch(body.markupId, { ...(body.points ? { points: body.points } : {}), ...(body.text !== undefined ? { text: body.text } : {}), ...(body.color ? { color: body.color } : {}) }) };
          case "shareMarkup": return { ...old, markups: patch(body.markupId, { shared: body.shared }) };
          case "removeMarkup": return { ...old, markups: list.filter((m) => m.ItemId !== body.markupId) };
          case "keepMarkup": return { ...old, markups: patch(body.markupId, body.keep ? { checkedRevisionIndex: body.revisionIndex } : { toRevisionIndex: body.revisionIndex - 1 }) };
        }
        return old;
      });
      return { before };
    },
    onSuccess: (answer, body) => {
      const saved = answer.markup;
      if (!saved) return;
      queryClient.setQueryData<SheetDetail>(sheetKey(projectId, body.sheetId), (old) => {
        if (!old) return old;
        const replaces = body.action === "addMarkup" ? body.temp.ItemId : saved.ItemId;
        const list = old.markups ?? [];
        return { ...old, markups: list.some((m) => m.ItemId === replaces) ? list.map((m) => (m.ItemId === replaces ? saved : m)) : [...list, saved] };
      });
    },
    onError: (_error, body, context) => {
      const k = sheetKey(projectId, body.sheetId);
      if (context?.before) queryClient.setQueryData(k, context.before);
      void queryClient.invalidateQueries({ queryKey: k });
    }
  });
}

/** After "New RFI here": shows the new pin at once; the sheet then loads again with the real one. */
export function addPendingPin(queryClient: ReturnType<typeof useQueryClient>, projectId: string, pin: SheetPin) {
  queryClient.setQueryData<SheetDetail>(sheetKey(projectId, pin.sheetId), (old) => (old ? { ...old, pins: [...old.pins, { ...pin, saving: true }] } : old));
  void queryClient.invalidateQueries({ queryKey: sheetKey(projectId, pin.sheetId) });
  void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
}

/** A pin whose record is still being saved (New punch item here): shown at once, replaced on the next read. */
export function showSavingPin(queryClient: ReturnType<typeof useQueryClient>, projectId: string, pin: SheetPin) {
  queryClient.setQueryData<SheetDetail>(sheetKey(projectId, pin.sheetId), (old) => (old ? { ...old, pins: [...old.pins, { ...pin, saving: true }] } : old));
}

/** Where a daily log photo is pinned now: the sheet and the pin, for the "Pinned on A-101" chip. */
export type PhotoPinPlace = { pinId: string; sheetId: string; sheetNumber: string };
const photoPinsKey = (projectId?: string, ids?: string[]) => ["drawings", projectId ?? "", "photoPins", ...(ids ? [ids.join(",")] : [])];

export function usePhotoPins(projectId: string | undefined, photoIds: string[]) {
  const ids = [...new Set(photoIds)].sort();
  return useQuery({
    queryKey: photoPinsKey(projectId, ids),
    queryFn: () => call<{ pins: Record<string, PhotoPinPlace> }>({ action: "photoPins", projectId, photoIds: ids }).then((r) => r.pins ?? {}),
    enabled: Boolean(projectId && ids.length && FUNCTIONS.drawings),
    staleTime: 60_000
  });
}

/** Puts a sheet the Function just returned into the cache, so the viewer shows it without reloading. */
export function seedSheet(queryClient: ReturnType<typeof useQueryClient>, projectId: string, detail: SheetDetail) {
  queryClient.setQueryData<SheetDetail>(sheetKey(projectId, detail.sheet.ItemId), detail);
}

/** Reload the register unless a reload is already running (on Blocks one can take 5-30 s). */
export function refreshDrawingsIfIdle(queryClient: ReturnType<typeof useQueryClient>, projectId: string) {
  if (!queryClient.isFetching({ queryKey: listKey(projectId) })) void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
}

export function refreshDrawings(queryClient: ReturnType<typeof useQueryClient>, projectId: string, sheetIds: string[] = []) {
  void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
  for (const id of sheetIds) void queryClient.invalidateQueries({ queryKey: sheetKey(projectId, id) });
}

// ---------- reading a PDF in the browser ----------
/** text: the page's words for search (F7), one line per line; "" for a scan. */
export type PdfFacts = { pages: number; widthPt: number; heightPt: number; thumb?: Blob; text?: string };

const THUMB_WIDTH = 400;
const MAX_THUMB_BYTES = 400 * 1024;

type PdfPage = Awaited<ReturnType<Awaited<ReturnType<Awaited<ReturnType<typeof pdfjs>>["getDocument"]>["promise"]>["getPage"]>>;

/** A 400 px JPEG of the page, or nothing (the register shows a placeholder). */
async function thumbOf(page: PdfPage, widthPt: number): Promise<Blob | undefined> {
  try {
    const vp = page.getViewport({ scale: THUMB_WIDTH / widthPt });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    const g = canvas.getContext("2d");
    if (!g) return undefined;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: g, viewport: vp }).promise;
    const thumb = await new Promise<Blob | undefined>((resolve) => canvas.toBlob((b) => resolve(b ?? undefined), "image/jpeg", 0.82));
    canvas.width = 0; // drop the bitmap now, not at the next GC (300-page sets)
    return thumb && thumb.size <= MAX_THUMB_BYTES ? thumb : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Page count, page size (after rotation) and a 400 px thumbnail of page 1. A set (2+ pages) skips the
 * thumbnail (readSet draws each page) and says whether it's password-protected (`locked`).
 */
export async function readPdf(file: File): Promise<PdfFacts & { locked?: boolean }> {
  const lib = await pdfjs();
  const doc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
  try {
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    if (doc.numPages > 1) {
      const meta = await doc.getMetadata().catch(() => undefined);
      const locked = Boolean((meta?.info as { EncryptFilterName?: string } | undefined)?.EncryptFilterName);
      return { pages: doc.numPages, widthPt: base.width, heightPt: base.height, locked };
    }
    return { pages: 1, widthPt: base.width, heightPt: base.height, thumb: await thumbOf(page, base.width), text: plainText(await pageText(lib, page)) };
  } finally {
    void doc.destroy();
  }
}

// ---------- a whole set (F1, R2_DRAWINGS_PLAN.md) ----------
export const MAX_SET_BYTES = 500 * 1024 * 1024;
export const MAX_SET_PAGES = 300;

/** One page of a set as read in the browser: its size and thumbnail, its text with positions, its bookmark. */
export type SetPage = { index: number; facts: PdfFacts; text: PageText[]; bookmark?: string };

type OutlineDoc = { getOutline: () => Promise<unknown>; getDestination: (id: string) => Promise<unknown>; getPageIndex: (ref: never) => Promise<number> };

/** The PDF outline's title per page (0-based), preferring one that names a sheet over a folder like "Architecture". */
async function bookmarksOf(doc: OutlineDoc) {
  const out = new Map<number, string>();
  type Node = { title?: string; dest?: unknown; items?: Node[] };
  const outline = (await doc.getOutline().catch(() => null)) as Node[] | null;
  let seen = 0;
  const walk = async (nodes: Node[] | undefined) => {
    for (const n of nodes ?? []) {
      if ((seen += 1) > 3000) return;
      try {
        const dest = typeof n.dest === "string" ? await doc.getDestination(n.dest) : n.dest;
        const ref = Array.isArray(dest) ? dest[0] : undefined;
        const index = typeof ref === "number" ? ref : ref ? await doc.getPageIndex(ref as never) : -1;
        const title = String(n.title ?? "").trim();
        if (index >= 0 && title && (!out.has(index) || (!bookmarkGuess(out.get(index)!).sheetNumber && bookmarkGuess(title).sheetNumber))) out.set(index, title);
      } catch {
        // a broken outline entry: skip it
      }
      await walk(n.items);
    }
  };
  await walk(outline ?? []);
  return out;
}

/**
 * Reads a set one page at a time: `onPage` gets each page's facts, text and bookmark as soon as it's read,
 * so the review table fills while the rest is read. `stopped()` ends it early (the dialog closed).
 */
export async function readSet(file: File, onPage: (p: SetPage) => void, stopped: () => boolean): Promise<void> {
  const lib = await pdfjs();
  const doc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
  try {
    const marks = await bookmarksOf(doc as unknown as OutlineDoc);
    for (let i = 0; i < doc.numPages; i += 1) {
      if (stopped()) return;
      const page = await doc.getPage(i + 1);
      const base = page.getViewport({ scale: 1 });
      const text = await pageText(lib, page); // no text layer: the uploader types the number
      const thumb = await thumbOf(page, base.width);
      page.cleanup();
      onPage({ index: i, facts: { pages: 1, widthPt: base.width, heightPt: base.height, thumb, text: plainText(text) }, text, bookmark: marks.get(i) });
    }
  } finally {
    void doc.destroy();
  }
}

/**
 * A page's text with positions as fractions of the page (y from the top), the way sheetReading and
 * sheetLinks read it. A scanned page has none: [].
 */
export async function pageText(lib: Awaited<ReturnType<typeof pdfjs>>, page: import("pdfjs-dist").PDFPageProxy): Promise<PageText[]> {
  const base = page.getViewport({ scale: 1 });
  const text: PageText[] = [];
  try {
    const content = await page.getTextContent();
    for (const it of content.items) {
      if (!("str" in it) || !it.str.trim()) continue;
      const m = lib.Util.transform(base.transform, it.transform) as number[];
      const h = Math.hypot(m[2] ?? 0, m[3] ?? 0);
      if (!h) continue;
      text.push({ str: it.str, x: (m[4] ?? 0) / base.width, y: ((m[5] ?? 0) - h) / base.height, w: (it.width || it.str.length * h * 0.5) / base.width, h: h / base.height });
    }
  } catch {
    // no text layer
  }
  return text;
}

/** The set's PDF is password-protected: it opens, but its pages can't be copied out. */
export class LockedSetError extends Error {}

/**
 * Cuts single pages out of a set when they are uploaded, not all at once (a 500 MB set would be held
 * twice). The set is parsed once, on the first page asked for.
 */
export function pageCutter(file: File) {
  let source: Promise<import("pdf-lib").PDFDocument> | undefined;
  return async (index: number, name: string): Promise<File> => {
    const { PDFDocument } = await import("pdf-lib");
    source ??= file.arrayBuffer().then((bytes) => PDFDocument.load(bytes, { updateMetadata: false })).catch((error: unknown) => {
      source = undefined;
      throw /encrypt/i.test(String((error as Error)?.message ?? error)) ? new LockedSetError("locked") : error;
    });
    const src = await source;
    const out = await PDFDocument.create();
    const [page] = await out.copyPages(src, [index]);
    out.addPage(page!);
    const bytes = await out.save({ useObjectStreams: true });
    return new File([bytes as Uint8Array<ArrayBuffer>], name, { type: "application/pdf" });
  };
}

/** "A-101.pdf" from the sheet number, safe for a file name. */
export const sheetFileName = (sheetNumber: string) => `${sheetNumber.trim().replace(/[^A-Za-z0-9._-]+/g, "_") || "sheet"}.pdf`;

/** Guesses from a file name like "A-101_RevB_Ground_floor_plan.pdf". */
export function guessFromName(fileName: string) {
  const stem = fileName.replace(/\.[^.]+$/, "");
  const num = /(?:^|[^A-Za-z0-9])([A-Za-z]{1,3})[-_ .]?(\d{1,4}(?:\.\d{1,2})?)(?=$|[^0-9])/.exec(` ${stem}`);
  const rev = /(?:^|[^A-Za-z])rev(?:ision)?[ _.-]?([A-Za-z0-9]{1,3})(?=$|[^A-Za-z0-9])/i.exec(stem);
  const letters = num?.[1] ?? "";
  const digits = num?.[2] ?? "";
  const sheetNumber = num ? `${letters.toUpperCase()}-${digits}` : "";
  let title = stem;
  if (num) title = title.replace(new RegExp(`${letters}[-_ .]?${digits.replace(".", "\\.")}`, "i"), " ");
  if (rev) title = title.replace(rev[0], " ");
  title = title.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return { sheetNumber, revisionLabel: (rev?.[1] ?? "").toUpperCase(), title: title ? title.charAt(0).toUpperCase() + title.slice(1) : "" };
}

export const sheetKeyOf = (n: string) => n.toUpperCase().replace(/\s+/g, "");

/** The discipline whose code starts the sheet number (FP-101 -> Fire protection before F…). */
export function disciplineFor(sheetNumber: string, disciplines: Discipline[]) {
  const prefix = (/^[A-Za-z]+/.exec(sheetNumber.trim())?.[0] ?? "").toUpperCase();
  const hit = [...disciplines].filter((d) => d.code).sort((a, b) => b.code.length - a.code.length).find((d) => prefix === d.code.toUpperCase());
  return hit?.name ?? "";
}

/** The label after "0" / "A" / "P2" / "03": a guess the uploader can change. */
export function nextLabel(label?: string) {
  if (!label) return "0";
  if (label === "0") return "A";
  const m = /^([A-Z]*)(\d+)$/.exec(label);
  if (m) return `${m[1] ?? ""}${String(Number(m[2]) + 1).padStart((m[2] ?? "").length, "0")}`;
  if (/^[A-Y]$/.test(label)) return String.fromCharCode(label.charCodeAt(0) + 1);
  return "";
}

// ---------- publishing ----------
export type PublishRow = {
  key: string;
  file: File;
  facts: PdfFacts;
  sheetNumber: string;
  title: string;
  discipline: string;
  setName: string;
  revisionLabel: string;
  issuedDate: string;
  note: string;
  /** Uploaded as the answer to this RFI (pinned on the sheet); a designer's upload is decided on the RFI. */
  rfiId?: string;
  /** A page of a set: cut out of the set's PDF just before it's uploaded. `file` is then the whole set. */
  cut?: () => Promise<File>;
};

/** `revisionId` + `previous`: a new revision of an existing sheet, to compare with the one before. */
/** `proposed`: a designer's revision, waiting for approval. */
export type PublishResult = { key: string; ok: boolean; sheetId?: string; revisionId?: string; previous?: string; proposed?: boolean; error?: string };

type Upload = { fileId: string; thumbFileId: string; fileName: string; sizeBytes: number; uploadedAt: string; uploadUrl: string; thumbUploadUrl?: string; ticket: string };
type PublishAnswer = { sheet?: SheetDetail; results: { fileId: string; ok: boolean; sheetId?: string; revisionId?: string; previous?: string; repeated?: boolean; proposed?: boolean; code?: string; error?: string }[] };

export const MAX_SHEET_BYTES = MAX_FILE_BYTES;
const BATCH = 10;

/**
 * Uploads and publishes the rows, 10 per publish call; `onProgress(key, 0..1)` per row, `onResult` as each
 * batch lands. With a single row the answer also carries the sheet as it now is (`detail`), saving the
 * reload a second Function call would cost. More than one batch (a set): the batches publish quietly and
 * the team gets one notice for all of it at the end ("announce", not awaited), also when a later batch failed.
 */
export async function publishSheets(
  projectId: string,
  rows: PublishRow[],
  onProgress: (key: string, done: number) => void,
  onResult?: (r: PublishResult) => void
): Promise<{ results: PublishResult[]; detail?: SheetDetail }> {
  const out: PublishResult[] = [];
  const quiet = rows.length > BATCH;
  const toAnnounce: string[] = [];
  const settle = (r: PublishResult) => {
    out.push(r);
    onResult?.(r);
  };
  let detail: SheetDetail | undefined;
  try {
    for (let i = 0; i < rows.length; i += BATCH) {
      // A set's pages are cut now, one batch at a time; a page still over 50 MB fails on its own.
      const batch: PublishRow[] = [];
      for (const r of rows.slice(i, i + BATCH)) {
        try {
          const file = r.cut ? await r.cut() : r.file;
          if (file.size > MAX_SHEET_BYTES) settle({ key: r.key, ok: false, error: `This page is ${Math.ceil(file.size / 1048576)} MB on its own. The limit is 50 MB per sheet.` });
          else batch.push({ ...r, file });
        } catch (error) {
          if (error instanceof LockedSetError) throw error;
          settle({ key: r.key, ok: false, error: "This page couldn't be cut out of the set." });
        }
      }
      if (!batch.length) continue;
      const { uploads } = await call<{ uploads: Upload[] }>({
        action: "uploadLinks",
        projectId,
        files: batch.map((r) => ({ name: r.file.name, sizeBytes: r.file.size, ...(r.facts.thumb ? { thumb: { contentType: r.facts.thumb.type, sizeBytes: r.facts.thumb.size } } : {}) }))
      });
      const slot = (j: number) => {
        const u = uploads[j];
        if (!u) throw new Error("The upload could not be prepared. Please try again.");
        return u;
      };
      await Promise.all(batch.map(async (r, j) => {
        const u = slot(j);
        await put(u.uploadUrl, r.file, "application/pdf", (d) => onProgress(r.key, d * 0.9));
        if (u.thumbUploadUrl && r.facts.thumb) await put(u.thumbUploadUrl, r.facts.thumb, r.facts.thumb.type).catch(() => undefined);
        onProgress(r.key, 0.92);
      }));
      const answer = await call<PublishAnswer>({
        action: "publish",
        projectId,
        ...(rows.length === 1 ? { withDetail: true } : {}),
        ...(quiet ? { quiet: true } : {}),
        sheets: batch.map((r, j) => {
          const { uploadUrl: _u, thumbUploadUrl: _t, ...u } = slot(j);
          return {
            ...u,
            sheetNumber: r.sheetNumber,
            title: r.title,
            discipline: r.discipline,
            setName: r.setName,
            revisionLabel: r.revisionLabel,
            issuedDate: r.issuedDate,
            note: r.note,
            ...(r.rfiId ? { rfiId: r.rfiId } : {}),
            pageWidthPt: r.facts.widthPt,
            pageHeightPt: r.facts.heightPt,
            ...(typeof r.facts.text === "string" ? { pageText64: toB64(r.facts.text) } : {})
          };
        })
      });
      batch.forEach((r, j) => {
        const res = answer.results.find((x) => x.fileId === slot(j).fileId);
        onProgress(r.key, 1);
        if (res?.ok && !res.repeated && res.revisionId) toAnnounce.push(res.revisionId);
        settle({ key: r.key, ok: Boolean(res?.ok), sheetId: res?.sheetId, revisionId: res?.revisionId, previous: res?.previous, proposed: Boolean(res?.proposed), error: res?.ok ? undefined : res?.error ?? "Not published." });
      });
      if (answer.sheet) detail = answer.sheet;
    }
  } finally {
    if (quiet && toAnnounce.length) void call({ action: "announce", projectId, revisionIds: toAnnounce }).catch(() => undefined);
  }
  return { results: out, detail };
}
