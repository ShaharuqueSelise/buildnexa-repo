// RFIs. The list is read two ways:
// - The company's own staff (PMs, superintendents, document controllers) read it straight from the
//   Data Gateway with their own token: the Rfi access rules let staff and company admins read their
//   company's rows, and those project roles see every RFI, cost and internal notes, so nothing has
//   to be hidden on the way. It answers in well under a second instead of waiting in the Function
//   queue. The same visibility rule as the Function applies to drafts (creator, or roles that edit).
// - Partners (subcontractors, designers, owners) read through the rfis Function, which hides cost
//   and notes and RFIs they aren't involved in.
// The detail and every write stay on the Function (functions/rfis): it checks project membership,
// hands out file links and records history. Every change answers with the RFI's full detail, which
// goes straight into the cache, so the screen updates without a second call.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { blocksClient } from "../../lib/blocks/client";
import { FUNCTIONS, callFunction } from "../../lib/blocks/functions";
import { projectCan } from "../../lib/permissions";
import { useWorkspace } from "../projects/projectsApi";
import type { Attachment, FileLinks, NewAttachment, UploadRequest, UploadSlot } from "../files/files";

export type RfiStatus = "draft" | "open" | "answered" | "closed" | "void";
export type Impact = "no" | "yes" | "tbd";

export type RfiRow = {
  ItemId: string;
  projectId: string;
  number: string;
  seq?: number;
  version?: number;
  subject: string;
  question?: string;
  suggestedAnswer?: string;
  status: RfiStatus;
  priority?: "low" | "normal" | "high";
  discipline?: string;
  location?: string;
  /** A place code from Project settings › Places (Block E, Part 1). */
  placeCode?: string;
  dueDate?: string;
  managerUserId?: string;
  assigneeUserIds?: string[];
  distributionUserIds?: string[];
  ballInCourtUserId?: string;
  ballInCourtCompanyId?: string;
  ballInCourtName?: string;
  ballInCourtRole?: "creator" | "assignee" | "manager" | "none";
  createdByUserId: string;
  createdByCompanyId?: string;
  createdByName?: string;
  createdAt: string;
  openedDate?: string;
  answeredDate?: string;
  closedDate?: string;
  officialResponseId?: string;
  officialAnswerText?: string;
  responseCount?: number;
  lastResponseAt?: string;
  isVoided?: boolean;
  voidReason?: string;
  /** The drawing revision the official answer waits for (pending or rejected): Close waits too. */
  waitingRevisionId?: string;
  // Only for roles that may see them (the Function leaves them out otherwise).
  costImpact?: Impact;
  scheduleImpact?: Impact;
  costImpactAmount?: number;
  scheduleImpactDays?: number;
  internalNote?: string;
  attachments?: Attachment[];
};

export type RfiResponseRow = {
  ItemId: string;
  body: string;
  authorUserId: string;
  authorCompanyId?: string;
  authorName?: string;
  authorRole?: string;
  postedAt: string;
  isOfficial?: boolean;
  markedOfficialAt?: string;
  attachments?: Attachment[];
  /** The people named with @ in the response (names as on the team today). */
  mentions?: { userId: string; displayName: string }[];
  /** Drawing revisions this answer comes with (see RfiDrawing.revisions for their state). */
  revisionIds?: string[];
};

/** Someone a response may mention: a person on the team who can open the RFI. */
export type RfiPerson = { userId: string; displayName: string; role: string; companyName: string };

export type RfiHistoryRow = {
  ItemId: string;
  action: string;
  actorName?: string;
  at: string;
  summary?: string;
  reason?: string;
  fromStatus?: string;
  toStatus?: string;
};

export type RfiCan = {
  edit: boolean;
  submit: boolean;
  reassign: boolean;
  respond: boolean;
  markOfficial: boolean;
  markOfficialOwn: boolean;
  askAgain: boolean;
  close: boolean;
  reopen: boolean;
  void: boolean;
};

/** `files`: download links for the RFI's and its responses' files (they run out after an hour). */
/** Where a pinned RFI sits on a drawing (one per sheet): the pin on the sheet's current revision,
 *  else its newest one (`onCurrent` false). Empty for an unpinned RFI. */
export type RfiDrawing = {
  pinId: string;
  sheetId: string;
  sheetNumber: string;
  title: string;
  x: number;
  y: number;
  placedOnIndex: number;
  placedOnLabel: string;
  currentLabel: string;
  onCurrent: boolean;
  /** Revisions of this sheet uploaded for this RFI, newest first. Pending and rejected ones only
   *  for approvers and the person who uploaded them. */
  revisions?: RfiRevision[];
};
export type RfiRevisionStatus = "pending" | "rejected" | "current" | "superseded";
export type RfiRevision = {
  revisionId: string;
  sheetId: string;
  revisionIndex: number;
  revisionLabel: string;
  status: RfiRevisionStatus;
  uploadedByName: string;
  uploadedAt: string;
  reviewedByName: string;
  reviewedAt: string | null;
  rejectReason: string;
  /** A newer revision was issued since it was proposed: it can only be rejected. */
  outOfDate: boolean;
  canDecide: boolean;
};
export type RfiDetail = { rfi: RfiRow; can: RfiCan; responses: RfiResponseRow[]; people?: RfiPerson[]; history: RfiHistoryRow[]; files?: FileLinks; drawings?: RfiDrawing[] };
/** Who was told about a change (the Function sends the bell and emails itself). */
export type RfiNotified = { bell: number; email: number; failed: string[] };
export type RfiList = { role: string; canCreate: boolean; seesCost: boolean; seesInternal: boolean; rfis: RfiRow[] };

/** The fields a person fills in on the New RFI and Edit forms. */
export type RfiInput = {
  subject: string;
  question: string;
  suggestedAnswer: string;
  priority: "low" | "normal" | "high";
  discipline: string;
  location: string;
  placeCode?: string;
  dueDate: string;
  assigneeUserIds: string[];
  distributionUserIds: string[];
  costImpact?: Impact;
  scheduleImpact?: Impact;
  costImpactAmount?: number | "";
  scheduleImpactDays?: number | "";
  internalNote?: string;
  /** Files already on the RFI plus new uploads (with their signed tickets). */
  attachments?: (Attachment | NewAttachment)[];
};

const listKey = (projectId?: string) => ["rfis", projectId ?? ""];
const detailKey = (projectId?: string, rfiId?: string) => ["rfi", projectId ?? "", rfiId ?? ""];

const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.rfis, body);

// The same fields the Function's list returns (functions/rfis RFI_FIELDS, without the tag and the
// request id), so both paths give the screens the same rows.
const RFI_LIST_FIELDS =
  "ItemId projectId number seq version subject question suggestedAnswer status priority discipline location placeCode dueDate " +
  "managerUserId assigneeUserIds distributionUserIds ballInCourtUserId ballInCourtCompanyId ballInCourtName ballInCourtRole " +
  "createdByUserId createdByCompanyId createdByName createdAt openedDate answeredDate closedDate closedByUserId " +
  "officialResponseId officialAnswerText costImpact scheduleImpact costImpactAmount scheduleImpactDays internalNote " +
  "responseCount lastResponseAt isVoided voidReason attachments { fileId thumbnailFileId fileName contentType sizeBytes uploadedBy uploadedAt }";
const LIST_QUERY = `query rfiList($input: DynamicQueryInput) { getRfis(input: $input) { items { ${RFI_LIST_FIELDS} } } }`;

type ListResponse = { data?: { getRfis?: { items?: RfiRow[] } }; errors?: { message?: string }[] };

/** Staff path: one gateway read of the project's RFIs with the signed-in person's token. */
async function loadRfisDirect(projectId: string, role: string, myUserId: string, archived: boolean): Promise<RfiList> {
  const res = (await blocksClient.data.graphql({
    operationName: "rfiList",
    query: LIST_QUERY,
    variables: { input: { pageNo: 1, pageSize: 1000, filter: JSON.stringify({ projectId }) } }
  })) as ListResponse;
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  const rows = (res.data?.getRfis?.items ?? []).filter((r) => r.projectId === projectId);
  // Drafts: only their creator and the roles that edit RFIs see them (the Function's canSee).
  const canEdit = projectCan(role, "rfi.edit");
  return {
    role,
    canCreate: !archived && projectCan(role, "rfi.create"),
    seesCost: true,
    seesInternal: true,
    rfis: rows.filter((r) => r.status !== "draft" || r.createdByUserId === myUserId || canEdit)
  };
}

export function useRfiList(projectId?: string) {
  const { query: ws, roles, myUserId } = useWorkspace();
  const isStaff = roles?.some((r) => r === "staff" || r === "company-admin") ?? false;
  const project = ws.data?.projects.find((p) => p.ItemId === projectId);
  const myRole = ws.data?.team.find((r) => r.projectId === projectId && r.userId === myUserId && r.status === "active")?.role;
  // Straight from the gateway only for roles that see everything (cost and notes included), so
  // nothing has to be hidden client-side; everyone else goes through the Function as before.
  const direct = isStaff && Boolean(myRole) && projectCan(myRole, "rfi.view") && projectCan(myRole, "rfi.see_cost") && projectCan(myRole, "rfi.see_internal");
  // Staff wait for the workspace read (the fast one) before choosing a path, so the choice is final.
  const ready = Boolean(projectId && FUNCTIONS.rfis) && roles !== undefined && (!isStaff || ws.isFetched);
  return useQuery({
    queryKey: listKey(projectId),
    queryFn: () =>
      direct && projectId && myRole
        ? loadRfisDirect(projectId, myRole, myUserId, project?.status === "archived")
        : call<RfiList>({ action: "list", projectId }),
    enabled: ready
  });
}

export function useRfi(projectId?: string, rfiId?: string) {
  return useQuery({
    queryKey: detailKey(projectId, rfiId),
    queryFn: () => call<RfiDetail>({ action: "get", projectId, rfiId }),
    enabled: Boolean(projectId && rfiId && FUNCTIONS.rfis),
    retry: false,
    // File links last an hour (storage download expiry): read the RFI again before they run out.
    refetchInterval: 40 * 60_000
  });
}

type ActionBody =
  | ({ action: "create"; clientRequestId: string; submit: boolean; pin?: RfiPin } & RfiInput)
  | { action: "edit"; rfiId: string; changes: Partial<RfiInput> }
  | { action: "submit"; rfiId: string }
  | { action: "reassign"; rfiId: string; toUserId: string; note?: string }
  | { action: "respond"; rfiId: string; body: string; asOfficial?: boolean; attachments?: NewAttachment[]; mentionUserIds?: string[]; revisionIds?: string[] }
  | { action: "reviewRevision"; rfiId: string; revisionId: string; decision: "approve" | "reject"; reason?: string }
  | { action: "markOfficial"; rfiId: string; responseId: string }
  | { action: "askAgain"; rfiId: string; reason: string }
  | { action: "close"; rfiId: string }
  | { action: "reopen"; rfiId: string; reason: string }
  | { action: "void"; rfiId: string; reason: string };

/** Runs one RFI action; the answer (the RFI's full detail) replaces the cached copy. */
/** "New RFI here" on a drawing: the pin is saved with the RFI, on the sheet's current revision. */
export type RfiPin = { sheetId: string; revisionIndex: number; x: number; y: number };

export function useRfiAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ActionBody) => call<RfiDetail & { created?: boolean; notified?: RfiNotified; impactRevisionId?: string }>({ ...body, projectId }),
    onSuccess: (detail, body) => {
      // A revision was decided or answered with: the drawings screens read it again.
      if (body.action === "reviewRevision" || (body.action === "respond" && body.revisionIds?.length)) {
        void queryClient.invalidateQueries({ queryKey: ["drawings", projectId ?? ""] });
      }
      // Approved after it was compared: the drawings Function tells whoever holds the ball on other
      // items pinned in the changed areas (the impact rules live there). Best effort: the Changes tab
      // lists them anyway, and an approver can ask from there.
      if (detail.impactRevisionId && FUNCTIONS.drawings) {
        void callFunction(FUNCTIONS.drawings, { action: "askHolders", projectId, revisionId: detail.impactRevisionId }).catch(() => undefined);
      }
      queryClient.setQueryData(detailKey(projectId, detail.rfi.ItemId), detail);
      queryClient.setQueryData<RfiList>(listKey(projectId), (old) => {
        if (!old) return old;
        const others = old.rfis.filter((r) => r.ItemId !== detail.rfi.ItemId);
        return { ...old, rfis: [detail.rfi, ...others] };
      });
    },
    onError: (_error, body) => {
      // Someone else changed it meanwhile (STATE_CHANGED) or it is gone: show the current state.
      if ("rfiId" in body) void queryClient.invalidateQueries({ queryKey: detailKey(projectId, body.rfiId) });
      void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
    }
  });
}

/** Upload links for files on a new RFI (no rfiId) or on an RFI the person may edit or answer. */
export function rfiUploadLinks(projectId: string, rfiId?: string) {
  return async (files: UploadRequest[]) => (await call<{ uploads: UploadSlot[] }>({ action: "uploadLinks", projectId, rfiId, files })).uploads;
}

const LIVE_STATUSES: RfiStatus[] = ["draft", "open", "answered"];

/**
 * "My items" for RFIs: the ones where the ball is on me (a draft is on its creator), overdue first,
 * then by due date. `today` is YYYY-MM-DD.
 */
export function rfisOnMe(rfis: RfiRow[] | undefined, userId: string, today: string) {
  const mine = (rfis ?? []).filter((r) => userId && r.ballInCourtUserId === userId && LIVE_STATUSES.includes(r.status));
  const overdue = (r: RfiRow) => r.status === "open" && Boolean(r.dueDate) && String(r.dueDate) < today;
  return mine.sort((a, b) => Number(overdue(b)) - Number(overdue(a)) || String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999")));
}
