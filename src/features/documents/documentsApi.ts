// Documents: every read and write goes through the documents Function (functions/documents),
// because only the Function can check the person's project role against each folder's rules.
// Every change answers with the fresh listing, which replaces the cached one.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { enqueue, useOutbox } from "../../lib/outbox";
import type { OutboxEntry } from "../../lib/outbox";
import { FUNCTIONS, callFunction } from "../../lib/blocks/functions";
import { MAX_FILE_BYTES, put } from "../files/files";
import type { NewAttachment, UploadSlot } from "../files/files";

export type DocVersion = {
  versionNo: number;
  fileId: string;
  fileName: string;
  contentType?: string;
  sizeBytes?: number;
  uploadedBy?: string;
  uploadedByName?: string;
  note?: string;
  uploadedAt: string;
  restoredFrom?: number;
};

export type DocRow = {
  ItemId: string;
  projectId: string;
  folderId: string;
  name: string;
  ext: string;
  contentType?: string;
  currentVersion: number;
  sizeBytes?: number;
  /** Newest first. */
  versions: DocVersion[];
  createdByUserId: string;
  createdByName?: string;
  createdAt: string;
  updatedByUserId?: string;
  updatedByName?: string;
  updatedAt: string;
  trashed?: boolean;
  trashedAt?: string;
  trashedByName?: string;
  /** Link to the current version, valid until the listing's linksExpireAt. */
  url?: string;
};

export type DocFolder = { /** A new folder still in the outbox (A3): shown, but nothing can go into it yet. */ sending?: boolean; ItemId: string; key: string; name: string; viewRoles: string[]; uploadRoles: string[]; canUpload: boolean };

export type DocListing = {
  role: string;
  archived: boolean;
  can: { manage: boolean; folderAccess: boolean };
  folders: DocFolder[];
  /** Folders of the project that aren't shared with the person's role. */
  hiddenFolders: number;
  /** Until when the documents' `url` links can be used. */
  linksExpireAt?: string;
  documents: DocRow[];
};

// Same list as the Function (functions/documents ALLOWED_EXT).
export const DOC_EXTENSIONS = ["pdf", "docx", "doc", "xlsx", "xls", "csv", "pptx", "dwg", "jpg", "jpeg", "png", "zip", "msg", "eml", "txt"];
export const extOf = (name: string) => (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] ?? "").toLowerCase();

/** Why a file can't go into Documents, or undefined when it can. */
export function docRefusal(file: File): "type" | "size" | "empty" | undefined {
  if (!DOC_EXTENSIONS.includes(extOf(file.name))) return "type";
  if (file.size === 0) return "empty";
  if (file.size > MAX_FILE_BYTES) return "size";
  return undefined;
}

const key = (projectId?: string) => ["documents", projectId ?? ""];
const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.documents, body);

export function useDocuments(projectId?: string) {
  const query = useQuery({
    queryKey: key(projectId),
    queryFn: () => call<DocListing>({ action: "list", projectId }),
    enabled: Boolean(projectId && FUNCTIONS.documents)
  });
  // Renames, moves and new folders still in the outbox are shown as made (A3).
  const outbox = useOutbox();
  const data = useMemo(() => (query.data ? listingWithPending(query.data, projectId, outbox) : query.data), [query.data, projectId, outbox]);
  return { data, isLoading: query.isLoading, isError: query.isError, error: query.error };
}

// ---------- instant saves: the app's outbox (R2 · A3, part 5) ----------
// A rename, a move and a new folder go into the outbox (lib/outbox.ts): the listing shows them at
// once and the outbox sends them in the background, in order per project. Uploads, versions, the
// trash and who sees a folder wait for the server.

export type InstantDocBody =
  | { action: "rename"; documentId: string; name: string }
  | { action: "move"; documentId: string; folderId: string }
  | { action: "createFolder"; name: string; viewRoles: string[]; uploadRoles: string[] };
type DocData = { kind: "docAction"; projectId: string; body: InstantDocBody };
const isDoc = (d: unknown): d is DocData => (d as DocData | undefined)?.kind === "docAction";

/** A rename, a move or a new folder: shown at once, sent in the background. `label` is the file's or folder's name. */
export function sendDoc(queryClient: QueryClient, projectId: string, label: string, body: InstantDocBody, onSaved?: (r: ActionResult) => void) {
  const data: DocData = { kind: "docAction", projectId, body };
  return enqueue<ActionResult, DocData>(
    { target: `documents:${projectId}`, scope: projectId, label, kind: body.action === "createFolder" ? "docFolder" : body.action === "move" ? "docMove" : "docRename", data },
    {
      send: () => call<ActionResult>({ ...body, projectId }),
      onSaved: (listing) => {
        queryClient.setQueryData(key(projectId), listing);
        onSaved?.(listing);
      },
      // Someone else changed it meanwhile, or it is gone: show the current state under the failed change.
      onFailed: () => void queryClient.invalidateQueries({ queryKey: key(projectId) })
    }
  );
}

const withEnding = (name: string, old: string) => {
  const ext = extOf(old);
  return !ext || name.toLowerCase().endsWith(`.${ext}`) ? name : `${name}.${ext}`;
};

function listingWithPending(listing: DocListing, projectId: string | undefined, entries: OutboxEntry[]): DocListing {
  const mine = entries.filter((e) => isDoc(e.data) && e.data.projectId === projectId && e.state !== "failed");
  if (!mine.length) return listing;
  let { folders, documents } = listing;
  for (const e of mine) {
    const b = (e.data as DocData).body;
    // The file's ending is kept (the Function adds it back when the new name comes without it).
    if (b.action === "rename") documents = documents.map((d) => (d.ItemId === b.documentId ? { ...d, name: withEnding(b.name, d.name) } : d));
    else if (b.action === "move") documents = documents.map((d) => (d.ItemId === b.documentId ? { ...d, folderId: b.folderId } : d));
    else if (!folders.some((f) => f.name === b.name)) folders = [...folders, { ItemId: e.id, key: "", name: b.name, viewRoles: b.viewRoles, uploadRoles: b.uploadRoles, canUpload: false, sending: true }];
  }
  return { ...listing, folders, documents };
}

/** This project's document changes in the outbox (for "Sending…" and the Retry / Discard note). */
export function useDocOutbox(projectId?: string): OutboxEntry[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter((e) => isDoc(e.data) && e.data.projectId === projectId), [entries, projectId]);
}

type ActionBody =
  | { action: "addFiles"; folderId: string; files: NewAttachment[]; note?: string }
  | { action: "newVersion"; documentId: string; file: NewAttachment; note?: string }
  | { action: "restoreVersion"; documentId: string; versionNo: number }
  | { action: "rename"; documentId: string; name: string }
  | { action: "move"; documentId: string; folderId: string }
  | { action: "trash" | "restore"; documentId: string }
  | { action: "createFolder"; name: string; viewRoles: string[]; uploadRoles: string[] }
  | { action: "setFolderAccess"; folderId: string; viewRoles: string[]; uploadRoles: string[] };

export type ActionResult = DocListing & { added?: { name: string; documentId: string; versionNo: number }[]; folderId?: string };

/** Runs one documents action; the answer (the fresh listing) replaces the cached one. */
export function useDocAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ActionBody) => call<ActionResult>({ ...body, projectId }),
    onSuccess: (listing) => queryClient.setQueryData(key(projectId), listing),
    // Someone else changed it meanwhile (STATE_CHANGED), or it is gone: show the current state.
    onError: () => void queryClient.invalidateQueries({ queryKey: key(projectId) })
  });
}

/**
 * Uploads files into a folder: asks the Function for links (one call for up to 10 files), PUTs
 * each file, and answers the uploads to attach in order; a file whose upload failed comes back as
 * an Error in its place. Documents are sent as they are (no photo shrinking: a site photo filed
 * as a document keeps its full size).
 */
export async function uploadDocs(projectId: string, folderId: string, files: File[], onProgress?: (index: number, done: number) => void) {
  const { uploads } = await call<{ uploads: UploadSlot[] }>({
    action: "uploadLinks",
    projectId,
    folderId,
    files: files.map((f) => ({ name: f.name, contentType: f.type || "application/octet-stream", sizeBytes: f.size }))
  });
  return Promise.all(
    files.map(async (file, i): Promise<NewAttachment | Error> => {
      const slot = uploads[i];
      if (!slot) return new Error("no upload link");
      try {
        await put(slot.uploadUrl, file, slot.contentType || "application/octet-stream", (d) => onProgress?.(i, d));
        const { uploadUrl: _u, thumbnailUploadUrl: _t, ...attachment } = slot;
        return attachment;
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
    })
  );
}

/** A download link for one version (the current one when versionNo is left out); valid about an hour. */
export function docLink(projectId: string, documentId: string, versionNo?: number) {
  return call<{ url: string; fileName: string; contentType: string }>({ action: "downloadLink", projectId, documentId, versionNo });
}
