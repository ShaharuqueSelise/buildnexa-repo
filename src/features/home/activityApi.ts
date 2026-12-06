// Recent activity on the project home (PRJ-02 §6): the newest history lines the caller may read,
// from the projects Function's `activity` action. Every module writes its history to ActivityEvent
// (the audit trail); only the service reads that entity, so the Function filters the lines to the
// records the caller could open and the app just shows them.
import { useQuery } from "@tanstack/react-query";
import { FUNCTIONS, callFunction } from "../../lib/blocks/functions";

export type ActivityEvent = {
  ItemId: string;
  recordType: string;
  recordId: string;
  recordNumber?: string;
  action: string;
  actorUserId?: string;
  actorName?: string;
  at: string;
  summary?: string;
  reason?: string;
  fromStatus?: string;
  toStatus?: string;
};

export const activityKey = (projectId?: string) => ["activity", projectId ?? ""];

export function useActivity(projectId?: string, limit = 20) {
  return useQuery({
    queryKey: [...activityKey(projectId), limit],
    queryFn: () => callFunction<{ role: string; events: ActivityEvent[] }>(FUNCTIONS.projects, { action: "activity", projectId, limit }),
    enabled: Boolean(projectId && FUNCTIONS.projects),
    // Other modules' saves don't know this feed: a fresh read whenever the home page is opened.
    staleTime: 15_000
  });
}

/** Where a line opens: the record itself when the app has a page for it, else its module. */
export function activityLink(e: ActivityEvent): string | undefined {
  switch (e.recordType) {
    case "rfi": return `/rfis/${e.recordId}`;
    case "submittal": return `/submittals/${e.recordId}`;
    case "punchItem": return `/punch/${e.recordId}`;
    case "dailyLog": return e.recordNumber ? `/daily-logs/${e.recordNumber}` : "/daily-logs";
    case "photo": return `/photos/${e.recordId}`;
    case "sheet": return `/drawings/${e.recordId}`;
    case "document": return "/documents";
    case "changeOrder": return `/change-orders/${e.recordId}`;
    case "budget": return "/budget";
    case "report": return "/reports";
    case "projectMember": return "/directory";
    case "project": return "/settings";
    default: return undefined;
  }
}

/** The dot's colour: good news green, bad news red, something new blue, the rest grey. */
export function activityTone(e: ActivityEvent): "green" | "red" | "blue" | "gray" {
  const a = e.action.toLowerCase();
  if (/closed|approved|submitted|verified|answered|official|locked|confirmed|restored/.test(a)) return "green";
  if (/void|reject|sentback|sendback|removed|askedagain|reopened|trash/.test(a)) return "red";
  if (/created|raised|added|invited|uploaded|built|pinned/.test(a)) return "blue";
  return "gray";
}
