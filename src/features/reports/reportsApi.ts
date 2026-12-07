// Reports (Block B, part 1): PDF reports built in the browser from a register, kept in Blocks
// Storage through the reports Function, and sent to people on the team. The Function keeps the
// record of each report and decides who may open, receive and send it; the browser builds the
// file (pdf.ts) from what the signed-in person's register already shows them.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FUNCTIONS, FunctionRefused, callFunction } from "../../lib/blocks/functions";
import { projectCan } from "../../lib/permissions";
import { put } from "../files/files";
import type { NewAttachment, UploadSlot } from "../files/files";

export type ReportKind = "punch" | "rfi" | "submittal" | "dailyLog";
export const REPORT_KINDS: ReportKind[] = ["punch", "rfi", "submittal", "dailyLog"];

export type ReportRow = {
  ItemId: string;
  projectId: string;
  kind: ReportKind;
  title: string;
  subtitle: string;
  /** The register's filters as the page had them when the report was built. */
  filters: Record<string, string>;
  /** Set when the report holds one company's items only (its people may receive it). */
  companyId: string;
  companyName: string;
  fileId: string;
  fileName: string;
  sizeBytes: number;
  pages: number;
  rowCount: number;
  createdByUserId: string;
  createdByName: string;
  createdAt: string;
  sentToUserIds: string[];
  sentToNames: string;
  sentAt: string;
};

/** Someone on the team a report may go to. */
export type ReportPerson = {
  userId: string;
  displayName: string;
  role: string;
  companyId: string;
  companyName: string;
  companyRelation: string;
  /** May receive any report (the PM, the owner and the GC's own staff); others only their company's. */
  receivesAll: boolean;
};

export type Letterhead = {
  companyName: string;
  companyAddress: string;
  brandColor: string;
  /** The logo's permanent public link ("" = none) and the footer line on every page (Block B part 3). */
  logoUrl: string;
  footer: string;
  projectNumber: string;
  projectName: string;
  projectAddress: string;
};

export type ReportList = {
  role: string;
  archived: boolean;
  today: string;
  can: { build: boolean; send: boolean; seesAll: boolean };
  people: ReportPerson[];
  letterhead: Letterhead;
  reports: ReportRow[];
};

export type ReportNotified = { bell: number; email: number; failed: string[] };

const listKey = (projectId?: string) => ["reports", projectId ?? ""];
const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.reports, body);

export function useReportList(projectId?: string) {
  return useQuery({
    queryKey: listKey(projectId),
    queryFn: () => call<ReportList>({ action: "list", projectId }),
    enabled: Boolean(projectId && FUNCTIONS.reports)
  });
}

/** The same rule as the Function's mayReceive: who may be sent this report. */
export const mayReceive = (p: ReportPerson, r: Pick<ReportRow, "companyId">) => p.receivesAll || (Boolean(r.companyId) && p.companyId === r.companyId);

/** Whether the signed-in role may open the Reports page and build from its registers. */
export const mayReport = (role?: string) => Boolean(role) && (projectCan(role, "report.view") || projectCan(role, "report.view_relevant"));

export type SaveInput = {
  kind: ReportKind;
  title: string;
  subtitle: string;
  filters: Record<string, string>;
  companyId?: string;
  rowCount: number;
  pages: number;
};

/**
 * Keeps a finished PDF: asks for an upload link, PUTs the bytes to Storage, then saves the record
 * with the signed facts the Function handed out. Answers the saved report.
 */
export async function keepReport(projectId: string, file: Blob, fileName: string, input: SaveInput): Promise<ReportRow> {
  const { upload } = await call<{ upload: UploadSlot }>({ action: "uploadLink", projectId, fileName, sizeBytes: file.size });
  await put(upload.uploadUrl, file, "application/pdf");
  const { uploadUrl: _u, thumbnailUploadUrl: _t, ...facts } = upload;
  const saved = await call<{ report: ReportRow }>({ action: "save", projectId, ...input, companyId: input.companyId ?? "", file: facts as NewAttachment });
  return saved.report;
}

type ActionBody =
  | { action: "send"; reportId: string; userIds: string[]; note?: string }
  | { action: "remove"; reportId: string };

/** Sends or removes a report; the list is read again afterwards. */
export function useReportAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ActionBody) => call<{ report?: ReportRow; notified?: ReportNotified; sentTo?: number }>({ ...body, projectId }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: listKey(projectId) });
    }
  });
}

/** Puts a freshly built report into the cached list, so it shows without a second read. */
export function useAddReport(projectId?: string) {
  const queryClient = useQueryClient();
  return (report: ReportRow) => {
    queryClient.setQueryData<ReportList>(listKey(projectId), (old) => (old ? { ...old, reports: [report, ...old.reports.filter((r) => r.ItemId !== report.ItemId)] } : old));
  };
}

/** A download link that works for the next 50 minutes. */
export async function reportLink(projectId: string, reportId: string): Promise<string> {
  return (await call<{ url: string }>({ action: "link", projectId, reportId })).url;
}

export const refusalText = (error: unknown, fallback: string) => (error instanceof FunctionRefused ? error.message : fallback);

export function fileSizeText(bytes: number) {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
