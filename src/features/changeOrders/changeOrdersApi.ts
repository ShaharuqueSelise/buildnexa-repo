// Change orders (Block C, basic version): a priced change per cost code, sent to one approver,
// approved or rejected with a comment; approval moves the budget in the same step. Everything is
// read and written through the change-orders Function (functions/change-orders), which decides who
// sees what: the contractor's roles see every order, the owner's representative sees owner orders
// once submitted. Every change answers the order's fresh detail, which goes straight into the cache.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { enqueue, useOutbox } from "../../lib/outbox";
import type { OutboxEntry } from "../../lib/outbox";
import { FUNCTIONS, FunctionRefused, callFunction } from "../../lib/blocks/functions";
import { projectCan } from "../../lib/permissions";
import type { Attachment, FileLinks, NewAttachment, UploadRequest, UploadSlot } from "../files/files";

export type CoType = "owner" | "internal";
export type CoStatus = "draft" | "pending" | "approved" | "rejected" | "void";
export type CoOrigin = "rfi" | "owner" | "design" | "site" | "other";
export const CO_TYPES: CoType[] = ["owner", "internal"];
export const CO_STATUSES: CoStatus[] = ["draft", "pending", "approved", "rejected", "void"];
export const CO_ORIGINS: CoOrigin[] = ["rfi", "owner", "design", "site", "other"];

export type CoLine = { costCodeId: string; costCode: string; description: string; amount: number };

export type CoCan = { edit: boolean; submit: boolean; withdraw: boolean; decide: boolean; revise: boolean; void: boolean; retryApply: boolean };

export type ChangeOrderRow = {
  ItemId: string;
  projectId: string;
  number: string;
  seq?: number;
  version: number;
  revision: number;
  title: string;
  description?: string;
  reason?: string;
  type: CoType;
  status: CoStatus;
  origin?: CoOrigin;
  rfiId?: string;
  rfiNumber?: string;
  lines: CoLine[];
  total: number;
  scheduleImpactDays: number;
  approverUserId?: string;
  approverName?: string;
  dueDate?: string;
  createdByUserId?: string;
  createdByName?: string;
  createdAt?: string;
  submittedAt?: string;
  decidedAt?: string;
  decidedByName?: string;
  decisionComment?: string;
  ownerVisible: boolean;
  attachments: Attachment[];
  /** Only the contractor's own staff get it. */
  internalNote?: string;
  budgetState: "not_applied" | "applied" | "reversed" | "failed";
  budgetError?: string;
  voidReason?: string;
  can: CoCan;
};

export type CoPerson = { userId: string; displayName: string; role: string; companyName: string };
export type CoCostCode = { ItemId: string; code: string; name: string; division: string };

export type CoList = {
  role: string;
  archived: boolean;
  today: string;
  myUserId: string;
  ownerOnly: boolean;
  approverSetting: "owner-viewer" | "project-manager";
  can: { create: boolean };
  approvers: { owner: CoPerson[]; internal: CoPerson[] };
  costCodes: CoCostCode[];
  budget?: { status: "draft" | "locked"; currency: string; lineCount: number };
  changeOrders: ChangeOrderRow[];
};

export type CoEvent = { ItemId: string; action: string; actorUserId?: string; actorName?: string; at: string; summary?: string; reason?: string; fromStatus?: string; toStatus?: string };
export type CoImpact = { costCodeId: string; costCode: string; costCodeName: string; amount: number; before: number; after: number; pending: number; onBudget: boolean };
export type CoNotified = { bell: number; email: number; failed: string[] };

export type CoDetail = {
  changeOrder: ChangeOrderRow;
  history: CoEvent[];
  impact: CoImpact[];
  budget?: { status: "draft" | "locked"; currency: string };
  files: FileLinks;
  notified?: CoNotified;
  created?: boolean;
};

export type SaveInput = {
  changeOrderId?: string;
  clientRequestId?: string;
  title: string;
  type: CoType;
  origin: CoOrigin;
  rfiId?: string;
  reason?: string;
  description?: string;
  lines: { costCodeId: string; description?: string; amount: string | number }[];
  scheduleImpactDays: number;
  approverUserId?: string;
  attachments?: (Attachment | NewAttachment)[];
  internalNote?: string;
  submit?: boolean;
};

const listKey = (projectId?: string) => ["change-orders", projectId ?? ""];
const oneKey = (projectId?: string, id?: string) => ["change-order", projectId ?? "", id ?? ""];
const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.changeOrders, body);

export const mayViewChangeOrders = (role?: string) => Boolean(role) && projectCan(role, "change_order.view");

export function useChangeOrderList(projectId?: string) {
  return useQuery({
    queryKey: listKey(projectId),
    queryFn: () => call<CoList>({ action: "list", projectId }),
    enabled: Boolean(projectId && FUNCTIONS.changeOrders)
  });
}

export function useChangeOrder(projectId?: string, changeOrderId?: string) {
  const query = useQuery({
    queryKey: oneKey(projectId, changeOrderId),
    queryFn: () => call<CoDetail>({ action: "get", projectId, changeOrderId }),
    enabled: Boolean(projectId && changeOrderId && FUNCTIONS.changeOrders)
  });
  // A draft's changes still in the outbox are shown as made (A3).
  const outbox = useOutbox();
  const data = useMemo(() => (query.data ? coWithPending(query.data, outbox) : query.data), [query.data, outbox]);
  return { data, isLoading: query.isLoading, isError: query.isError, error: query.error };
}

// ---------- instant saves: the app's outbox (R2 · A3, part 5) ----------
// Saving a draft (a new one, or changes to one) goes into the outbox (lib/outbox.ts): the form
// closes at once and the outbox sends it in the background. Everything that moves money or asks
// someone to decide (submit for approval, withdraw, approve, reject, revise, void) waits for the server.

/** What the screens show of a draft before the server answers (the form has the cost codes' names). */
export type CoDraftShow = { lines: CoLine[]; total: number; approverName?: string };
type CoDraftData = { kind: "coDraft"; projectId: string; changeOrderId?: string; input: SaveInput; show: CoDraftShow };
const isCoDraft = (d: unknown): d is CoDraftData => (d as CoDraftData | undefined)?.kind === "coDraft";

/** Saves a draft in the background. A new draft's request id is its outbox id, so a retry never makes two. */
export function saveCoDraft(queryClient: QueryClient, projectId: string, input: SaveInput, show: CoDraftShow, label: string, onSaved?: (detail: CoDetail) => void) {
  const data: CoDraftData = { kind: "coDraft", projectId, changeOrderId: input.changeOrderId, input, show };
  return enqueue<CoDetail, CoDraftData>(
    { ...(input.changeOrderId ? {} : { id: input.clientRequestId }), target: input.changeOrderId ? `changeOrder:${input.changeOrderId}` : `coCreate:${input.clientRequestId}`, scope: projectId, label, kind: "coDraft", data },
    {
      send: () => call<CoDetail>({ action: "save", ...input, submit: false, projectId }),
      onSaved: (detail) => {
        queryClient.setQueryData(oneKey(projectId, detail.changeOrder.ItemId), detail);
        void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
        onSaved?.(detail);
      },
      onFailed: () => {
        if (input.changeOrderId) void queryClient.invalidateQueries({ queryKey: oneKey(projectId, input.changeOrderId) });
      }
    }
  );
}

function coWithPending(detail: CoDetail, entries: OutboxEntry[]): CoDetail {
  const mine = entries.filter((e) => isCoDraft(e.data) && e.data.changeOrderId === detail.changeOrder.ItemId && e.state !== "failed");
  if (!mine.length) return detail;
  let co = detail.changeOrder;
  for (const e of mine) {
    const { input: i, show } = e.data as CoDraftData;
    co = { ...co, title: i.title, type: i.type, origin: i.origin, rfiId: i.rfiId, reason: i.reason, description: i.description, internalNote: i.internalNote ?? co.internalNote,
      scheduleImpactDays: i.scheduleImpactDays, approverUserId: i.approverUserId, approverName: show.approverName ?? co.approverName, lines: show.lines, total: show.total };
  }
  return { ...detail, changeOrder: co };
}

/** One draft's changes in the outbox (for "Sending…" and the Retry / Discard note). */
export function useCoOutbox(projectId?: string, changeOrderId?: string): OutboxEntry[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter((e) => isCoDraft(e.data) && e.data.projectId === projectId && e.data.changeOrderId === changeOrderId), [entries, projectId, changeOrderId]);
}

/** New drafts of this project still on their way, newest first. */
export function useCoCreates(projectId?: string): OutboxEntry[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter((e) => isCoDraft(e.data) && e.data.projectId === projectId && !e.data.changeOrderId).reverse(), [entries, projectId]);
}

type ActionBody =
  | ({ action: "save" } & SaveInput)
  | { action: "submit" | "withdraw" | "revise" | "retryApply"; changeOrderId: string }
  | { action: "approve"; changeOrderId: string; comment?: string }
  | { action: "reject"; changeOrderId: string; comment: string }
  | { action: "void"; changeOrderId: string; reason?: string };

/** Every write; the answer (the fresh detail) goes into the cache and the log is read again. */
export function useChangeOrderAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ActionBody) => call<CoDetail>({ ...body, projectId }),
    onSuccess: (detail) => {
      queryClient.setQueryData(oneKey(projectId, detail.changeOrder.ItemId), detail);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
      void queryClient.invalidateQueries({ queryKey: ["budget", projectId ?? ""] });
    }
  });
}

/** Upload links for files on a change order (the PM only). */
export function coUploadLinks(projectId: string) {
  return async (files: UploadRequest[]) => (await call<{ uploads: UploadSlot[] }>({ action: "uploadLinks", projectId, files })).uploads;
}

export const refusalText = (error: unknown, fallback: string) => (error instanceof FunctionRefused ? error.message : fallback);

/** The sum of change orders' totals (or of lines' amounts), rounded to cents. */
export const coTotal = (items: ({ total: number } | { amount: number })[]) => Math.round(items.reduce((s, x) => s + ("total" in x ? x.total : x.amount), 0) * 100) / 100;
