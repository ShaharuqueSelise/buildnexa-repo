// Projects and teams. Company staff and admins read them straight from the Data Gateway (the
// rules allow the company's own staff only); people from partner companies get only their own
// projects, teams and the companies on them from the projects Function (`workspace`), as the
// permission spec requires (docs/permissions/PERMISSIONS.md). Writes go through the Function.
//
// Who sees which project: company admins see every project (the list and teams, not their
// content); everyone else only projects where they have an active ProjectMember row.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { blocksClient } from "../../lib/blocks/client";
import { FUNCTIONS, callFunction } from "../../lib/blocks/functions";
import { useCurrentUser, useMyRoles } from "../profile/useCurrentUser";
import { accountCan, projectCan } from "../../lib/permissions";
import { tradesOf } from "../../lib/trades";
import { calendarOf } from "../../lib/workdays";
import type { HolidayRow, WorkingCalendarRow } from "../../lib/workdays";
import { placesOf } from "../../lib/places";
import type { Place } from "../../lib/places";
import type { TradeCategory } from "../../lib/trades";
import type { ChecklistTemplate } from "../../lib/checklists";

export type Stage = "preconstruction" | "construction" | "closeout" | "archived";

export type ProjectRow = {
  ItemId: string;
  number: string;
  name: string;
  clientName?: string;
  projectType?: string;
  address?: { street?: string; city?: string };
  status?: string; // active | onHold | completed | archived
  stage?: string;
  startDate?: string;
  endDate?: string;
  timezone?: string;
  currency?: string;
  locale?: string;
  contractValue?: number;
  createdByUserId?: string;
  settings?: ProjectSettingsRow;
  /** Working days (Project settings › Working days): off weekdays and holidays; missing = Mon-Fri. */
  calendar?: WorkingCalendarRow | null;
};

/** Project.settings as the gateway returns it (the Function fills in defaults; see ProjectSettingsView). */
export type ProjectSettingsRow = {
  rfiDefaultDueWorkingDays?: number;
  submittalReviewWorkingDays?: number;
  punchDefaultDueDays?: number;
  /** Empty or missing = the default list (lib/trades DEFAULT_TRADES). */
  trades?: TradeCategory[];
  /** Checklist templates for punch items (Project settings > Checklists); none by default. */
  punchChecklists?: ChecklistTemplate[];
  /** The Building › Level › Room tree (Project settings › Places); none by default. */
  places?: Place[];
};

/** The project's places, cleaned (empty when the project has no tree). */
export const placesOfProject = (p?: Pick<ProjectRow, "settings"> | null) => placesOf(p?.settings?.places);
/** The project's working calendar (Mon-Fri, no holidays, when none is set). */
export const calendarOfProject = (p?: Pick<ProjectRow, "calendar"> | null) => calendarOf(p?.calendar);

/** The project's trade categories: its own list, else the defaults. */
export const tradesOfProject = (p?: Pick<ProjectRow, "settings"> | null) => tradesOf(p?.settings);

export type TeamRow = {
  ItemId: string;
  projectId: string;
  userId: string;
  orgMemberId?: string;
  email?: string;
  displayName?: string;
  companyId?: string;
  companyName?: string;
  companyRelation?: string;
  trade?: string;
  role: string;
  status?: string;
  joinedAt?: string;
};

export type OrgMemberRow = {
  ItemId: string;
  userId: string;
  email: string;
  displayName?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  jobTitle?: string;
  companyId?: string;
  companyName?: string;
  companyRelation?: string;
  orgRole?: string;
  defaultRole?: string;
  isCompanyAdmin?: boolean;
  canCreateProjects?: boolean;
  status?: string; // invited | active | deactivated | removed
  invitedAt?: string;
  joinedAt?: string;
};

export type CompanyRow = { ItemId: string; name: string; relation: string; brandColor?: string; isVoided?: boolean; address?: { city?: string }; tradeCodes?: string[] };

type Workspace = { projects: ProjectRow[]; team: TeamRow[]; people: OrgMemberRow[]; companies: CompanyRow[] };

const QUERY = `query workspace($input: DynamicQueryInput) {
  getProjects(input: $input) { items { ItemId number name clientName projectType address { street city } status stage startDate endDate timezone currency locale contractValue createdByUserId settings { rfiDefaultDueWorkingDays punchDefaultDueDays submittalReviewWorkingDays trades { code name colour isActive } punchChecklists { id name items } places { code name level parentCode sortOrder } } calendar { country region weekendDays holidays { date name source } } } }
  getProjectMembers(input: $input) { items { ItemId projectId userId orgMemberId email displayName companyId companyName companyRelation trade role status joinedAt } }
  getOrgMembers(input: $input) { items { ItemId userId email displayName firstName lastName phone jobTitle companyId companyName companyRelation orgRole defaultRole isCompanyAdmin canCreateProjects status invitedAt joinedAt } }
  getCompanys(input: $input) { items { ItemId name relation brandColor isVoided address { city } tradeCodes } }
}`;

type GqlResponse = {
  data?: {
    getProjects?: { items?: ProjectRow[] };
    getProjectMembers?: { items?: TeamRow[] };
    getOrgMembers?: { items?: OrgMemberRow[] };
    getCompanys?: { items?: CompanyRow[] };
  };
  errors?: { message?: string }[];
};

async function loadWorkspace(partner: boolean): Promise<Workspace> {
  if (partner) {
    const ws = await callFunction<Workspace>(FUNCTIONS.projects, { action: "workspace" });
    return { projects: ws.projects ?? [], team: ws.team ?? [], people: ws.people ?? [], companies: (ws.companies ?? []).filter((c) => !c.isVoided) };
  }
  const res = (await blocksClient.data.graphql({ operationName: "workspace", query: QUERY, variables: { input: { pageNo: 1, pageSize: 1000 } } })) as GqlResponse;
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  return {
    projects: res.data?.getProjects?.items ?? [],
    team: res.data?.getProjectMembers?.items ?? [],
    people: res.data?.getOrgMembers?.items ?? [],
    companies: (res.data?.getCompanys?.items ?? []).filter((c) => !c.isVoided)
  };
}

/** The company read shared by the Projects, Directory and Company admin screens (one cache entry). */
export const WORKSPACE_KEY = ["workspace"] as const;
const KEY = WORKSPACE_KEY;

/** The demo app's stage for a project (archived wins over the stored stage). */
export function stageOf(p: ProjectRow): Stage {
  if (p.status === "archived") return "archived";
  return p.stage === "construction" || p.stage === "closeout" ? p.stage : "preconstruction";
}

/** Share of the planned time already gone, 0-100 (the project's real progress comes with daily logs). */
export function timeElapsed(p: ProjectRow, now = Date.now()): number {
  const start = p.startDate ? Date.parse(p.startDate) : NaN;
  const end = p.endDate ? Date.parse(p.endDate) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  return Math.max(0, Math.min(100, Math.round(((now - start) / (end - start)) * 100)));
}

/** A stable cover hue per project, as the demo app's `hue`. */
export function hueOf(p: Pick<ProjectRow, "ItemId" | "number">): number {
  let h = 0;
  for (const ch of `${p.number}${p.ItemId}`) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

export function personName(m: Pick<OrgMemberRow, "displayName" | "firstName" | "lastName" | "email">): string {
  return m.displayName || [m.firstName, m.lastName].filter(Boolean).join(" ") || m.email;
}

// ---------- current project (the switcher), kept per browser ----------
const CURRENT_KEY = "buildnexa:current-project";
const listeners = new Set<() => void>();
function readCurrent(): string | null {
  try {
    return localStorage.getItem(CURRENT_KEY);
  } catch {
    return null;
  }
}
export function setCurrentProject(id: string) {
  try {
    localStorage.setItem(CURRENT_KEY, id);
  } catch {
    // private window: the choice lasts until reload
  }
  memoryCurrent = id;
  listeners.forEach((l) => l());
}
let memoryCurrent: string | null = readCurrent();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The company-level roles; anyone holding one belongs to a customer company. */
const COMPANY_ROLES = ["company-admin", "staff", "external"];

/**
 * The company read itself: projects, teams, people and companies, one query shared by every screen
 * that needs them (Projects, Directory, the switcher, Company admin). Staff and admins read it
 * straight from the Data Gateway; partners through the projects Function.
 */
export function useWorkspace() {
  const roles = useMyRoles();
  const me = useCurrentUser();
  const myUserId = String((me.data?.data as { itemId?: string } | undefined)?.itemId ?? "");
  // A platform admin who belongs to no company has no projects; skip the company reads.
  const isPlatformAdmin = roles?.includes("platform-admin") ?? false;
  const inCompany = roles?.some((r) => COMPANY_ROLES.includes(r)) ?? false;
  const platformOnly = isPlatformAdmin && !inCompany;
  // A person from a partner company (subcontractor, design firm, owner): their projects only.
  const isPartner = Boolean(roles?.includes("external")) && !roles?.some((r) => r === "staff" || r === "company-admin");
  const query = useQuery({ queryKey: KEY, queryFn: () => loadWorkspace(isPartner), enabled: Boolean(roles && myUserId) && !platformOnly });
  return { query, roles, myUserId, isPlatformAdmin, platformOnly, isPartner };
}

/**
 * Everything the project screens need: the projects I can see, the current project, my role in
 * it and whether I may create projects or change its team.
 */
export function useProjects() {
  const { query, roles, myUserId, isPlatformAdmin, platformOnly, isPartner } = useWorkspace();
  const current = useSyncExternalStore(subscribe, () => memoryCurrent);

  const isAdmin = roles?.includes("company-admin") ?? false;
  const isStaff = isAdmin || (roles?.includes("staff") ?? false);
  const ws = query.data;
  const myRows = (ws?.team ?? []).filter((r) => r.userId === myUserId && r.status === "active");
  const projects = (ws?.projects ?? [])
    .filter((p) => accountCan(roles, "project.list_all") || myRows.some((r) => r.projectId === p.ItemId))
    .sort((a, b) => a.number.localeCompare(b.number));
  const project = projects.find((p) => p.ItemId === current) ?? projects.find((p) => stageOf(p) !== "archived") ?? projects[0];
  const myMember = ws?.people.find((m) => m.userId === myUserId);
  const myRole = project ? myRows.find((r) => r.projectId === project.ItemId)?.role : undefined;

  return {
    query,
    ws,
    roles,
    myUserId,
    isAdmin,
    isPlatformAdmin,
    platformOnly,
    isStaff,
    isPartner,
    projects,
    project,
    myRole,
    /** The company I work for (partners: their own company), shown instead of the hidden tag. */
    myCompanyName: myMember?.companyName ?? ws?.companies.find((c) => c.relation === "self")?.name,
    // Company admins, and staff their admin allowed, create projects; a project's team is changed by
    // a company admin or that project's PM. The projects Function checks the same rules on the server.
    canCreate: accountCan(roles, "project.create") || (accountCan(roles, "project.create_when_allowed") && Boolean(myMember?.canCreateProjects)),
    canEditTeam: accountCan(roles, "project.manage_members_any") || projectCan(myRole, "project.manage_members"),
    seesCost: isStaff
  };
}

// ---------- writes (projects Function) ----------
export type NewProject = {
  number: string;
  name: string;
  clientName?: string;
  projectType?: string;
  street: string;
  city: string;
  startDate: string;
  endDate: string;
  timezone: string;
  stage: "preconstruction" | "construction";
  contractValue?: number;
  team: { orgMemberId: string; role: string }[];
};

function useAction<I, O = Record<string, unknown>>(action: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: I) => callFunction<O>(FUNCTIONS.projects, { action, ...input }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY })
  });
}

export const useCreateProject = () => useAction<NewProject, { projectId: string; added: number }>("create");
export const useAddMembers = () => useAction<{ projectId: string; team: { orgMemberId: string; role: string }[] }>("addMembers");
export const useSetProjectRole = () => useAction<{ projectId: string; projectMemberId: string; role: string }>("setRole");
export const useRemoveMember = () => useAction<{ projectId: string; projectMemberId: string }>("removeMember");

// ---------- project settings (Block A, Part 1; projects Function `settings` / `updateSettings`) ----------
/** The settings as the Function presents them: every number filled in, the trade list cleaned. */
export type ProjectSettingsView = {
  rfiDefaultDueWorkingDays: number;
  submittalReviewWorkingDays: number;
  punchDefaultDueDays: number;
  rfiManagerUserId: string;
  drawingDistributionUserIds: string[];
  disciplines: { code?: string; name?: string; sheetPrefix?: string }[];
  trades: TradeCategory[];
  /** True while the project has no list of its own and shows the defaults. */
  tradesAreDefault: boolean;
  punchChecklists: ChecklistTemplate[];
  places: Place[];
  changeOrderApprover: string;
};
/** The project's facts as Project settings › General edits them (dates yyyy-MM-dd; the number stays). */
export type ProjectGeneralView = {
  number: string; name: string; clientName: string; projectType: string; street: string; postalCode: string; city: string; country: string;
  startDate: string; endDate: string; stage: string; currency: string; timezone: string; locale: string;
};
/** Project settings › Working days: off weekdays (0 = Sunday … 6 = Saturday) and the holiday rows. */
export type ProjectCalendarView = { country: string; region: string; weekendDays: number[]; holidays: HolidayRow[] };
export type ProjectSettingsInput = Partial<Pick<ProjectSettingsView, "rfiDefaultDueWorkingDays" | "submittalReviewWorkingDays" | "punchDefaultDueDays" | "trades" | "punchChecklists">>;
type SettingsAnswer = { settings: ProjectSettingsView; canEdit: boolean; general?: ProjectGeneralView; calendar?: ProjectCalendarView };

const settingsKey = (projectId?: string) => ["projectSettings", projectId ?? ""] as const;

export function useProjectSettings(projectId?: string) {
  return useQuery({
    queryKey: settingsKey(projectId),
    queryFn: () => callFunction<SettingsAnswer>(FUNCTIONS.projects, { action: "settings", projectId }),
    enabled: Boolean(projectId)
  });
}

export function useUpdateProjectSettings(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settings: ProjectSettingsInput) => callFunction<{ settings: ProjectSettingsView; changed: string[] }>(FUNCTIONS.projects, { action: "updateSettings", projectId, settings }),
    onSuccess: (r) => {
      queryClient.setQueryData<SettingsAnswer>(settingsKey(projectId), (old) => ({ ...old, canEdit: old?.canEdit ?? true, settings: r.settings }));
      // Project rows carry the settings too (punch due dates, trade colours), so the company read is refreshed.
      void queryClient.invalidateQueries({ queryKey: KEY });
      void queryClient.invalidateQueries({ queryKey: ["punch", projectId ?? ""] });
    }
  });
}

/** Project settings › General (Block E, Part 1): the project's facts, PM only. */
export function useSaveGeneral(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (general: Partial<ProjectGeneralView>) => callFunction<{ general: ProjectGeneralView; changed: string[] }>(FUNCTIONS.projects, { action: "saveGeneral", projectId, general }),
    onSuccess: (r) => {
      queryClient.setQueryData<SettingsAnswer>(settingsKey(projectId), (old) => (old ? { ...old, general: r.general } : old));
      void queryClient.invalidateQueries({ queryKey: KEY });
    }
  });
}

/** Project settings › Working days: every due-date rule and the home page's day count read it. */
export function useSaveCalendar(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (calendar: Partial<ProjectCalendarView>) => callFunction<{ calendar: ProjectCalendarView; changed: string[] }>(FUNCTIONS.projects, { action: "saveCalendar", projectId, calendar }),
    onSuccess: (r) => {
      queryClient.setQueryData<SettingsAnswer>(settingsKey(projectId), (old) => (old ? { ...old, calendar: r.calendar } : old));
      void queryClient.invalidateQueries({ queryKey: KEY });
    }
  });
}

/** Project settings › Places: the Building › Level › Room tree punch items, RFIs and crew rows pick from. */
export function useSavePlaces(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (places: Place[]) => callFunction<{ places: Place[]; changed: boolean }>(FUNCTIONS.projects, { action: "savePlaces", projectId, places }),
    onSuccess: (r) => {
      queryClient.setQueryData<SettingsAnswer>(settingsKey(projectId), (old) => (old ? { ...old, settings: { ...old.settings, places: r.places } } : old));
      void queryClient.invalidateQueries({ queryKey: KEY });
      void queryClient.invalidateQueries({ queryKey: ["punch", projectId ?? ""] });
    }
  });
}
