// Meetings and tasks (Release 2, E1; docs/R2_MEETINGS_PLAN.md): minutes written as a draft by the
// contractor's team and issued, which turns every action into a task and tells the people (bell and
// email). Everything is read and written through the meetings Function (functions/meetings), which
// decides who sees what: the contractor's team sees everything; everyone else sees issued minutes
// they attended or got an action from, and the tasks that are theirs or their company's.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FUNCTIONS, FunctionRefused, callFunction } from "../../lib/blocks/functions";
import type { Attachment, FileLinks, NewAttachment, UploadRequest, UploadSlot } from "../files/files";

export type MeetingStatus = "draft" | "issued";
export type TaskStatus = "open" | "done" | "void";

export type MeetingAttendee = { userId: string; name: string; companyName: string };
export type MeetingAction = { id: string; title: string; details: string; ownerUserId: string; ownerName: string; dueDate: string; source: string; taskId: string; taskNumber: string };

export type MeetingRow = {
  ItemId: string;
  projectId: string;
  number: string;
  seq?: number;
  version: number;
  title: string;
  heldOn: string;
  location?: string;
  attendees: MeetingAttendee[];
  guests: string;
  summary: string;
  decisions: string[];
  actions: MeetingAction[];
  openQuestions: string[];
  status: MeetingStatus;
  aiDrafted: boolean;
  /** Files of the minutes: uploaded, or attached from Documents. */
  attachments?: Attachment[];
  createdByName?: string;
  createdAt?: string;
  issuedAt?: string;
  issuedByName?: string;
  /** The pasted notes (UTF-8 as base64): the contractor's team only, on the detail. */
  notesB64?: string;
  hasNotes?: boolean;
  can: { edit: boolean; issue: boolean; discard: boolean };
};

export type TaskRow = {
  ItemId: string;
  projectId: string;
  number: string;
  seq?: number;
  version: number;
  title: string;
  details: string;
  assigneeUserId: string;
  assigneeName: string;
  assigneeCompanyName?: string;
  dueDate: string;
  status: TaskStatus;
  meetingId?: string;
  meetingNumber?: string;
  createdByUserId?: string;
  createdByName?: string;
  createdAt?: string;
  doneAt?: string | null;
  doneByName?: string;
  doneNote?: string;
  late: boolean;
  mine: boolean;
  can: { complete: boolean; reopen: boolean; edit: boolean; void: boolean };
};

export type MeetingPerson = { userId: string; displayName: string; role: string; companyId: string; companyName: string };
export type Notified = { bell: number; email: number; failed: string[] };
export type MeetingEvent = { ItemId: string; action: string; actorName?: string; at: string; summary?: string; toStatus?: string };

export type MeetingList = {
  role: string;
  archived: boolean;
  today: string;
  myUserId: string;
  can: { run: boolean; createTask: boolean; seeAllTasks: boolean };
  people: MeetingPerson[];
  meetings: MeetingRow[];
  tasks: TaskRow[];
};
export type MeetingDetail = { meeting: MeetingRow; tasks: TaskRow[]; history: MeetingEvent[]; files?: FileLinks; notified?: Notified; created?: boolean; already?: boolean };
export type TaskAnswer = { task: TaskRow; notified: Notified; created?: boolean };

export type ActionInput = { id?: string; title: string; details?: string; ownerUserId?: string; dueDate?: string; source?: string };
export type MeetingInput = {
  meetingId?: string;
  version?: number;
  clientRequestId?: string;
  title: string;
  heldOn: string;
  location?: string;
  attendeeUserIds: string[];
  guests?: string;
  notesB64?: string;
  summary?: string;
  decisions: string[];
  actions: ActionInput[];
  openQuestions: string[];
  aiDrafted?: boolean;
  /** Files already on the minutes plus new ones (with their signed tickets). */
  attachments?: (Attachment | NewAttachment)[];
};
export type TaskInput = { taskId?: string; version?: number; clientRequestId?: string; title: string; details?: string; assigneeUserId: string; dueDate?: string };

/** The meetings Function exists on this environment (its id is set once it is created). */
export const meetingsReady = Boolean(FUNCTIONS.meetings);

const listKey = (projectId?: string) => ["meetings", projectId ?? ""];
const oneKey = (projectId?: string, id?: string) => ["meeting", projectId ?? "", id ?? ""];
const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.meetings, body);

/** Upload links for files of a draft's minutes. */
export function meetingUploadLinks(projectId: string) {
  return async (files: UploadRequest[]) => (await call<{ uploads: UploadSlot[] }>({ action: "uploadLinks", projectId, files })).uploads;
}

/** Meetings, tasks and the project's people in one read (both pages use it). */
export function useMeetingList(projectId?: string) {
  return useQuery({
    queryKey: listKey(projectId),
    queryFn: () => call<MeetingList>({ action: "list", projectId }),
    enabled: Boolean(projectId && meetingsReady)
  });
}

export function useMeeting(projectId?: string, meetingId?: string) {
  return useQuery({
    queryKey: oneKey(projectId, meetingId),
    queryFn: () => call<MeetingDetail>({ action: "get", projectId, meetingId }),
    enabled: Boolean(projectId && meetingId && meetingsReady)
  });
}

type MeetingBody = ({ action: "save"; issue?: boolean } & MeetingInput) | { action: "issue"; meetingId: string; version: number };

/** Save a draft or issue it; the answer (the fresh detail) goes into the cache. */
export function useMeetingAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: MeetingBody) => call<MeetingDetail>({ ...body, projectId }),
    onSuccess: (detail) => queryClient.setQueryData(oneKey(projectId, detail.meeting.ItemId), detail),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: listKey(projectId) })
  });
}

export function useDiscardMeeting(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { meetingId: string; version: number }) => call<{ meetingId: string }>({ action: "discard", ...body, projectId }),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: listKey(projectId) })
  });
}

type TaskBody =
  | ({ action: "saveTask" } & TaskInput)
  | { action: "completeTask"; taskId: string; version: number; note?: string }
  | { action: "reopenTask" | "voidTask"; taskId: string; version: number };

/** Every task write; the lists (and the meeting a task came from) are read again. */
export function useTaskAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: TaskBody) => call<TaskAnswer>({ ...body, projectId }),
    onSettled: (answer) => {
      void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
      if (answer?.task.meetingId) void queryClient.invalidateQueries({ queryKey: oneKey(projectId, answer.task.meetingId) });
    }
  });
}

export const refusalText = (error: unknown, fallback: string) => (error instanceof FunctionRefused ? error.message : fallback);

// The notes travel and rest as base64 of their UTF-8 bytes: the firewall in front of Blocks drops
// some ordinary text (docs/BLOCKS_GATEWAY_NESTED_ID_403.md).
export function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromBase64(b64?: string): string {
  if (!b64) return "";
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)));
  } catch {
    return "";
  }
}
/** The longest notes the Function keeps (characters). */
export const MAX_NOTES_CHARS = 60_000;
