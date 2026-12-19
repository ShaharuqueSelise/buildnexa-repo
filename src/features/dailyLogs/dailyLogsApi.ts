// Daily logs. Reads come two ways:
// - The company's own staff (PMs, superintendents, document controllers, whose project roles see
//   every section, drafts included) read the month calendar entirely from the Data Gateway with
//   their own token, and a day's log, sections and crews the same way, at once. The daily-logs
//   Function then fills in what only it knows (history, photos with their links, who was reminded
//   when). Where both have the log or a crew, the newer version wins.
// - Subcontractors (the day's header and their own company's crew) and owners (submitted logs
//   only) read through the Function only.
// Every write goes through the Function. Every change answers with the day's full detail, which
// goes straight into the cache, so the screen updates without a second call.
// A day is addressed by its date ("yyyy-MM-dd" in the project's timezone).
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { blocksClient } from "../../lib/blocks/client";
import { FUNCTIONS, FunctionRefused, callFunction } from "../../lib/blocks/functions";
import { projectCan } from "../../lib/permissions";
import { addDays, todayIso } from "../../lib/workdays";
import { enqueuePhotos, usePhotoQueue } from "../photos/photosApi";
import type { QueueItem } from "../photos/photosApi";
import { useWorkspace } from "../projects/projectsApi";
import type { ProjectRow, TeamRow } from "../projects/projectsApi";
import { deviceTimeZone } from "../../lib/region";
import type { ChecklistEntry, ChecklistTemplate } from "../../lib/checklists";
import { enqueue, outboxEntries, useOutbox } from "../../lib/outbox";
import type { OutboxEntry } from "../../lib/outbox";

export type LogStatus = "draft" | "submitted";
export type DayStatus = LogStatus | "pending";

export const SITE_CONDITIONS = ["normal", "wet", "frozen", "flooded", "noAccess"] as const;
export const EQUIPMENT_STATUS = ["working", "idle", "broken"] as const;
export const DELAY_TYPES = ["weather", "material", "labour", "design", "owner", "inspection", "access", "other"] as const;
export const SAFETY_TYPES = ["observation", "nearMiss", "incident", "toolboxTalk", "inspection"] as const;
export const CONDITIONS = ["clear", "partlyCloudy", "cloudy", "fog", "drizzle", "rain", "snow", "thunderstorm"] as const;

export type Weather = {
  source: string;
  place?: string;
  condition?: string;
  summary?: string;
  fetchedAt?: string;
  tempMinC?: number;
  tempMaxC?: number;
  precipitationMm?: number;
  windMaxKph?: number;
};

export type EquipmentRow = { rowId?: string; name: string; quantity?: number; hoursUsed?: number; status: string; notes?: string };
export type DeliveryRow = { rowId?: string; time?: string; supplier: string; material: string; quantity?: string; deliveryNoteNo?: string };
export type VisitorRow = { rowId?: string; name: string; organisation?: string; purpose?: string; timeIn?: string; timeOut?: string };
export type DelayRow = { rowId?: string; type: string; description: string; durationHours?: number };
export type SafetyRow = { rowId?: string; type: string; description: string; actionTaken?: string };
export type ManpowerRow = { rowId?: string; trade?: string; headcount: number; hours?: number; workDone?: string; location?: string; placeCode?: string };

export type RowSectionKey = "equipment" | "deliveries" | "visitors" | "delays" | "safety";
export type SectionKey = RowSectionKey | "notes" | "siteConditions" | "weatherOverride";

export type DayRow = { date: string; status: DayStatus; isWorkingDay: boolean; condition?: string; headcount?: number | null; corrections?: number };

export type LogMonth = {
  month: string;
  today: string;
  role: string;
  place: string;
  days: DayRow[];
  can: { open: boolean; seesCrewTotals: boolean };
};

/** The day's log. A subcontractor gets the header only (no sections, no summary). */
export type LogView = {
  id: string;
  date: string;
  status: LogStatus;
  version: number;
  isWorkingDay: boolean;
  weather: Weather | null;
  siteConditions: string;
  submittedAt: string;
  submittedByName: string;
  correctionCount: number;
  weatherForecast?: Weather | null;
  weatherOverride?: Weather | null;
  equipment?: EquipmentRow[];
  deliveries?: DeliveryRow[];
  visitors?: VisitorRow[];
  delays?: DelayRow[];
  safety?: SafetyRow[];
  notes?: string;
  manpowerSummary?: (ManpowerRow & { companyId: string; companyName: string })[];
  totalHeadcount?: number;
  totalHours?: number;
  /** The day's checklist (everyone who sees the log sees it; only the PM and superintendent answer it). */
  checklist: ChecklistEntry[];
};

export type Crew = {
  id: string;
  companyId: string;
  companyName: string;
  status: "open" | "locked";
  version: number;
  manpower: ManpowerRow[];
  notes: string;
  headcount: number;
  hours: number;
  lastEditedByName: string;
  lastEditedAt: string;
};

export type CrewCompany = { companyId: string; companyName: string; own: boolean };

export type LogHistory = { id: string; action: string; actorName?: string; at: string; summary?: string; reason?: string; before?: unknown; after?: unknown };

export type LogCan = { open: boolean; editSections: boolean; editAnyCrew: boolean; editOwnCrew: boolean; submit: boolean; correct: boolean; addPhotos: boolean; remind?: boolean;
  /** Write and answer the checklist (PM and superintendent, draft). */
  editChecklist?: boolean;
  /** Lines neither done nor "Not today": submit is refused while any is left. */
  checklistOpen?: number };
/** Who was told about a submit, correction or reminder (bell and email counts; failures in `failed`). */
export type Notified = { bell: number; email: number; failed: string[] };

/** A photo on the log (a subcontractor gets their own company's only). Image links are short-lived. */
export type LogPhoto = { ItemId: string; caption: string; takenAt: string; uploadedByName: string; companyName: string; thumbUrl?: string; previewUrl?: string };

export type LogDetail = {
  date: string;
  today: string;
  role: string;
  archived: boolean;
  place: string;
  log: LogView | null;
  /** The owner asked for a day whose log is still a draft. */
  pending: boolean;
  crews: Crew[];
  ownCompanyId?: string;
  ownCompanyName?: string;
  /** Companies that keep a crew in the log (the PM and the superintendent only). */
  companies: CrewCompany[];
  /** Subcontractor companies on the team that haven't added a crew yet. */
  missingCrews: CrewCompany[];
  /** When each subcontractor was last reminded to add their crew (companyId -> time; GC only). */
  remindedAt?: Record<string, string>;
  history: LogHistory[];
  photos: LogPhoto[];
  can: LogCan;
  /** The project's daily log checklist templates (the PM and the superintendent only). */
  checklistTemplates?: ChecklistTemplate[];
  /** Only in the answer to submit and correct. */
  notified?: Notified;
  /** Only in the answer to applyVoice: companies whose crew could not be added (changed meanwhile). */
  voiceSkipped?: string[];
  /** Only in the answer to remind. */
  reminded?: Notified & { companyName: string; people: number };
};

export const monthKey = (projectId?: string, month?: string) => ["dailyLogMonth", projectId ?? "", month ?? ""];
export const dayKey = (projectId?: string, date?: string) => ["dailyLog", projectId ?? "", date ?? ""];
const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.dailyLogs, body);

// ---------- the staff path: the gateway's rows, presented as the Function presents them ----------
// The same selections as functions/daily-logs (MONTH_FIELDS, LOG_FIELDS, CREW_FIELDS).
const WEATHER_FIELDS = "source place condition summary fetchedAt tempMinC tempMaxC precipitationMm windMaxKph";
const ROW_FIELDS: Record<RowSectionKey | "manpower", string[]> = {
  equipment: ["rowId", "name", "quantity", "hoursUsed", "status", "notes"],
  deliveries: ["rowId", "time", "supplier", "material", "quantity", "deliveryNoteNo"],
  visitors: ["rowId", "name", "organisation", "purpose", "timeIn", "timeOut"],
  delays: ["rowId", "type", "description", "durationHours"],
  safety: ["rowId", "type", "description", "actionTaken"],
  manpower: ["rowId", "trade", "headcount", "hours", "workDone", "location", "placeCode"]
};
const ROW_SECTIONS: RowSectionKey[] = ["equipment", "deliveries", "visitors", "delays", "safety"];
const ROWS = (name: string, fields: string[]) => `${name} { ${fields.join(" ")} }`;
const MONTH_FIELDS = "ItemId CreatedDate projectId logDate status isWorkingDay totalHeadcount correctionCount duplicateOf weather { condition } weatherOverride { source condition }";
const LOG_FIELDS = [
  "ItemId CreatedDate projectId logDate status version isWorkingDay siteConditions notes",
  `weather { ${WEATHER_FIELDS} }`,
  `weatherOverride { ${WEATHER_FIELDS} }`,
  ...ROW_SECTIONS.map((s) => ROWS(s, ROW_FIELDS[s])),
  `manpowerSummary { companyId companyName ${ROW_FIELDS.manpower.join(" ")} }`,
  "totalHeadcount totalHours submittedAt submittedByName correctionCount duplicateOf",
  // Aliased: the Blocks firewall refuses "{ id text" in a request.
  "checklist { entryId: id text done skipped doneByUserId doneByName doneAt }"
].join(" ");
const CREW_FIELDS = `ItemId CreatedDate projectId dailyLogId logDate companyId companyName status version ${ROWS("manpower", ROW_FIELDS.manpower)} notes lastEditedByName lastEditedAt duplicateOf`;
const MONTH_QUERY = `query logMonth($input: DynamicQueryInput) { getDailyLogs(input: $input) { items { ${MONTH_FIELDS} } } }`;
const DAY_QUERY = `query logDay($input: DynamicQueryInput) {
  getDailyLogs(input: $input) { items { ${LOG_FIELDS} } }
  getDailyLogCrews(input: $input) { items { ${CREW_FIELDS} } }
}`;

type StoredLog = {
  ItemId: string;
  CreatedDate?: string;
  projectId: string;
  logDate: string;
  status: LogStatus;
  version?: number;
  isWorkingDay?: boolean | null;
  siteConditions?: string;
  notes?: string;
  weather?: Weather | null;
  weatherOverride?: Weather | null;
  equipment?: EquipmentRow[] | null;
  deliveries?: DeliveryRow[] | null;
  visitors?: VisitorRow[] | null;
  delays?: DelayRow[] | null;
  safety?: SafetyRow[] | null;
  manpowerSummary?: (ManpowerRow & { companyId: string; companyName: string })[] | null;
  totalHeadcount?: number;
  totalHours?: number;
  submittedAt?: string;
  submittedByName?: string;
  correctionCount?: number;
  duplicateOf?: string;
  checklist?: (Partial<ChecklistEntry> & { entryId?: string })[] | null;
};
type StoredCrew = {
  ItemId: string;
  CreatedDate?: string;
  projectId: string;
  dailyLogId: string;
  logDate: string;
  companyId: string;
  companyName?: string;
  status?: string;
  version?: number;
  manpower?: ManpowerRow[] | null;
  notes?: string;
  lastEditedByName?: string;
  lastEditedAt?: string;
  duplicateOf?: string;
};
type GatewayResponse<T> = { data?: T; errors?: { message?: string }[] };

async function gateway<T>(operationName: string, query: string, filter: Record<string, string>): Promise<T> {
  const res = (await blocksClient.data.graphql({ operationName, query, variables: { input: { pageNo: 1, pageSize: 1000, filter: JSON.stringify(filter) } } })) as GatewayResponse<T>;
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  return (res.data ?? {}) as T;
}

/** Today in the project's timezone, as the Function counts it. */
function todayIn(timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || deviceTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return todayIso();
  }
}

// Two copies of one day or one company's crew can exist (the Function's `first`): the earliest wins.
const first = <T extends { CreatedDate?: string; ItemId: string }>(rows: T[]): T | undefined =>
  [...rows].sort((a, b) => String(a.CreatedDate ?? "").localeCompare(String(b.CreatedDate ?? "")) || a.ItemId.localeCompare(b.ItemId))[0];
const rowsOf = <T,>(rows: T[] | null | undefined): T[] => (Array.isArray(rows) ? rows : []);
// `totalsOf` (exported below) sums a crew's headcount and hours, as the Function does.
/** The stored checklist, cleaned as the Function's checklistOf does. */
const checklistOf = (log: StoredLog): ChecklistEntry[] =>
  rowsOf(log.checklist)
    .filter((e) => e && typeof e.text === "string" && e.text.trim())
    .map((e) => ({ id: String(e.id ?? e.entryId ?? ""), text: String(e.text), done: e.done === true, skipped: e.done !== true && e.skipped === true, doneByUserId: e.doneByUserId ?? "", doneByName: e.doneByName ?? "", doneAt: e.doneAt ?? "" }));
/** Lines neither done nor "Not today". */
export const unansweredLines = (list: readonly ChecklistEntry[] | undefined) => (list ?? []).filter((e) => !e.done && !e.skipped);
const effectiveWeather = (log: StoredLog): Weather | null => (log.weatherOverride?.source === "manual" ? log.weatherOverride : log.weather?.source ? log.weather : null);

type StaffContext = { role: string; project: ProjectRow; team: TeamRow[]; myUserId: string };

/** The companies that keep a crew in the log: the GC's own company and every company with a field user (the Function's crewCompanies). */
function crewCompanies(team: TeamRow[]): CrewCompany[] {
  const out = new Map<string, CrewCompany>();
  for (const m of team) {
    if (!m.companyId || out.has(m.companyId)) continue;
    const own = m.companyRelation === "self";
    if (own || m.role === "field-user") out.set(m.companyId, { companyId: m.companyId, companyName: m.companyName || "", own });
  }
  return [...out.values()].sort((a, b) => Number(b.own) - Number(a.own) || a.companyName.localeCompare(b.companyName));
}

/** The Function's presentLog for a role that sees everything. */
function presentLog(log: StoredLog): LogView {
  return {
    id: log.ItemId,
    date: log.logDate,
    status: log.status,
    version: Number(log.version ?? 0),
    isWorkingDay: log.isWorkingDay !== false,
    weather: effectiveWeather(log),
    siteConditions: log.siteConditions || "",
    submittedAt: log.submittedAt || "",
    submittedByName: log.submittedByName || "",
    correctionCount: Number(log.correctionCount ?? 0),
    weatherForecast: log.weather?.source ? log.weather : null,
    weatherOverride: log.weatherOverride?.source === "manual" ? log.weatherOverride : null,
    equipment: rowsOf(log.equipment),
    deliveries: rowsOf(log.deliveries),
    visitors: rowsOf(log.visitors),
    delays: rowsOf(log.delays),
    safety: rowsOf(log.safety),
    notes: log.notes || "",
    manpowerSummary: rowsOf(log.manpowerSummary),
    totalHeadcount: Number(log.totalHeadcount ?? 0),
    totalHours: Number(log.totalHours ?? 0),
    checklist: checklistOf(log)
  };
}

function presentCrew(r: StoredCrew): Crew {
  const manpower = rowsOf(r.manpower);
  return {
    id: r.ItemId,
    companyId: r.companyId,
    companyName: r.companyName || "",
    status: r.status === "locked" ? "locked" : "open",
    version: Number(r.version ?? 0),
    manpower,
    notes: r.notes || "",
    ...totalsOf(manpower),
    lastEditedByName: r.lastEditedByName || "",
    lastEditedAt: r.lastEditedAt || ""
  };
}

/** What the staff member may do with the day (the Function's abilities, for the roles on this path). */
function abilities(c: StaffContext, today: string, log: LogView | null, date: string): LogCan {
  const open = c.project.status !== "archived";
  const draft = Boolean(log) && log?.status === "draft";
  const writer = projectCan(c.role, "daily_log.create");
  const corrector = projectCan(c.role, "daily_log.correct");
  return {
    open: open && !log && writer && date <= addDays(today, 1),
    editSections: open && draft && writer,
    editAnyCrew: open && draft && writer,
    editOwnCrew: open && draft && writer,
    submit: open && draft && writer,
    addPhotos: open && draft && writer,
    correct: open && log?.status === "submitted" && corrector,
    remind: open && draft && writer,
    editChecklist: open && draft && writer,
    checklistOpen: unansweredLines(log?.checklist).length
  };
}

/** The month calendar from the gateway (the Function's month()), for roles that see every log. */
async function loadMonthDirect(projectId: string, month: string, c: StaffContext): Promise<LogMonth> {
  const data = await gateway<{ getDailyLogs?: { items?: StoredLog[] } }>("logMonth", MONTH_QUERY, { projectId });
  const rows = (data.getDailyLogs?.items ?? []).filter((r) => r.projectId === projectId && !r.duplicateOf && String(r.logDate ?? "").startsWith(month));
  const byDate = new Map<string, StoredLog>();
  for (const r of rows) {
    const held = byDate.get(r.logDate);
    if (!held || first([held, r]) === r) byDate.set(r.logDate, r);
  }
  const days: DayRow[] = [...byDate.values()]
    .sort((a, b) => a.logDate.localeCompare(b.logDate))
    .map((r) => ({
      date: r.logDate,
      status: r.status,
      isWorkingDay: r.isWorkingDay !== false,
      condition: (r.weatherOverride?.source === "manual" ? r.weatherOverride.condition : r.weather?.condition) || "",
      headcount: r.status === "submitted" ? Number(r.totalHeadcount ?? 0) : null,
      corrections: Number(r.correctionCount ?? 0)
    }));
  const writer = projectCan(c.role, "daily_log.create");
  return { month, today: todayIn(c.project.timezone), role: c.role, place: c.project.address?.city || "", days, can: { open: c.project.status !== "archived" && writer, seesCrewTotals: true } };
}

type DayRows = { log: StoredLog | null; crews: StoredCrew[] };

/** One day's log and crews from the gateway, for roles that see every log. */
async function loadDayDirect(projectId: string, date: string): Promise<DayRows> {
  const data = await gateway<{ getDailyLogs?: { items?: StoredLog[] }; getDailyLogCrews?: { items?: StoredCrew[] } }>("logDay", DAY_QUERY, { projectId, logDate: date });
  const logs = (data.getDailyLogs?.items ?? []).filter((r) => r.projectId === projectId && r.logDate === date && !r.duplicateOf);
  const log = first(logs) ?? null;
  const per = new Map<string, StoredCrew>();
  for (const r of (data.getDailyLogCrews?.items ?? []).filter((x) => x.projectId === projectId && x.logDate === date && !x.duplicateOf && (!log || x.dailyLogId === log.ItemId))) {
    const best = per.get(r.companyId);
    if (!best || first([best, r]) === r) per.set(r.companyId, r);
  }
  return { log, crews: [...per.values()] };
}

/**
 * The day as the screens read it: the gateway's log and crews, plus what the Function's answer
 * knows (history, photos, reminders). Where both have the log or a crew, the newer version wins.
 */
function mergeDay(rows: DayRows, c: StaffContext, date: string, fn: LogDetail | undefined): LogDetail {
  const today = fn?.today ?? todayIn(c.project.timezone);
  const gLog = rows.log ? presentLog(rows.log) : null;
  const fLog = fn?.log ?? null;
  const log = gLog && fLog ? (fLog.version >= gLog.version ? fLog : gLog) : (fLog ?? gLog);
  const crewsById = new Map<string, Crew>();
  for (const x of rows.crews.map(presentCrew)) crewsById.set(x.companyId, x);
  for (const x of fn?.crews ?? []) {
    const held = crewsById.get(x.companyId);
    if (!held || x.version >= held.version) crewsById.set(x.companyId, x);
  }
  const crews = [...crewsById.values()];
  const mine = c.team.find((m) => m.projectId === c.project.ItemId && m.userId === c.myUserId && m.status === "active");
  const writer = projectCan(c.role, "daily_log.create");
  const companies = writer ? crewCompanies(c.team.filter((m) => m.projectId === c.project.ItemId && m.status === "active")) : [];
  const withRows = new Set(crews.filter((x) => x.manpower.length).map((x) => x.companyId));
  return {
    date,
    today,
    role: c.role,
    archived: c.project.status === "archived",
    place: c.project.address?.city || "",
    log,
    pending: false,
    crews: log ? crews : [],
    ownCompanyId: mine?.companyId || "",
    ownCompanyName: mine?.companyName || "",
    companies: log ? companies : [],
    missingCrews: log && writer ? companies.filter((x) => !x.own && !withRows.has(x.companyId)) : [],
    // Only the Function sees the history, the photos and who was reminded.
    remindedAt: fn?.remindedAt ?? {},
    history: fn?.history ?? [],
    photos: fn?.photos ?? [],
    checklistTemplates: fn?.checklistTemplates ?? [],
    can: abilities(c, today, log, date)
  };
}

/** Whether this person reads daily logs straight from the gateway, and what the reads need. */
function useStaffPath(projectId?: string) {
  const { query: ws, roles, myUserId } = useWorkspace();
  const isStaff = roles?.some((r) => r === "staff" || r === "company-admin") ?? false;
  const project = ws.data?.projects.find((p) => p.ItemId === projectId);
  const myRole = ws.data?.team.find((r) => r.projectId === projectId && r.userId === myUserId && r.status === "active")?.role;
  const direct = isStaff && Boolean(project) && Boolean(myRole) && projectCan(myRole, "daily_log.view");
  // Staff wait for the workspace read (the fast one) before choosing a path, so the choice is final.
  const ready = roles !== undefined && (!isStaff || ws.isFetched);
  const context: StaffContext | undefined = direct && project && myRole ? { role: myRole, project, team: ws.data?.team ?? [], myUserId } : undefined;
  return { direct, ready, context };
}

export function useLogMonth(projectId?: string, month?: string) {
  const { ready, context } = useStaffPath(projectId);
  return useQuery({
    queryKey: monthKey(projectId, month),
    queryFn: () => (context && projectId && month ? loadMonthDirect(projectId, month, context) : call<LogMonth>({ action: "month", projectId, month })),
    enabled: Boolean(projectId && month && FUNCTIONS.dailyLogs) && ready,
    placeholderData: (previous) => previous
  });
}

// Under the day key, so every invalidation of the day refreshes both layers.
const dayRowsKey = (projectId?: string, date?: string) => [...dayKey(projectId, date), "rows"];

export function useLogDay(projectId?: string, date?: string) {
  const { direct, ready, context } = useStaffPath(projectId);
  const enabled = Boolean(projectId && date && FUNCTIONS.dailyLogs) && ready;
  const fn = useQuery({
    queryKey: dayKey(projectId, date),
    queryFn: () => call<LogDetail>({ action: "get", projectId, date }),
    enabled,
    retry: false
  });
  const rows = useQuery({
    queryKey: dayRowsKey(projectId, date),
    queryFn: () => loadDayDirect(projectId!, date!),
    enabled: enabled && direct,
    retry: false
  });
  const merged = useMemo(() => {
    if (!direct || !context || !rows.data || !date) return fn.data;
    return mergeDay(rows.data, context, date, fn.data);
  }, [direct, context, rows.data, fn.data, date]);
  // Changes still in the outbox are shown as made (A3).
  const outbox = useOutbox();
  const data = useMemo(() => (merged && projectId ? dayWithPending(merged, projectId, outbox) : merged), [merged, projectId, outbox]);
  // Staff: the gateway answer is enough to show the day; an error counts only when neither layer answered.
  const error = data ? null : direct ? rows.error ?? fn.error : fn.error;
  return {
    data,
    isLoading: !data && (fn.isLoading || (direct && rows.isLoading)),
    isError: Boolean(error),
    error
  };
}

/** The day's detail into its cache; the month is read again (status, headcount, weather). */
function putDetail(queryClient: QueryClient, projectId: string, detail: LogDetail) {
  queryClient.setQueryData(dayKey(projectId, detail.date), detail);
  void queryClient.invalidateQueries({ queryKey: monthKey(projectId, detail.date.slice(0, 7)) });
}

export type LogAction =
  | { action: "open" }
  | { action: "saveSection"; section: SectionKey; value: unknown; base?: unknown }
  | { action: "saveCrew"; companyId?: string; manpower: ManpowerRow[]; notes: string; version?: number }
  | { action: "applyVoice"; add: Record<string, unknown>; crews: { companyId: string; manpower: ManpowerRow[] }[] }
  | { action: "submit" }
  | { action: "refreshWeather" }
  | { action: "correct"; reason: string; section?: SectionKey; value?: unknown; crewCompanyId?: string; manpower?: ManpowerRow[]; notes?: string; notify?: boolean }
  | { action: "remind"; companyId: string }
  | { action: "setChecklist"; lines: { id?: string; text: string }[] }
  | { action: "applyTemplate"; templateId: string }
  | { action: "tickChecklist"; answers: { entryId: string; state: "done" | "skipped" | "open" }[] };

/** Runs one action on the day; the answer (the day's full detail) replaces the cached copy. */
export function useLogAction(projectId?: string, date?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: LogAction) => call<LogDetail>({ ...body, projectId, date }),
    onSuccess: (detail) => projectId && putDetail(queryClient, projectId, detail),
    onError: () => {
      // Someone else changed it meanwhile (CONFLICT, STATE_CHANGED): show the current state.
      void queryClient.invalidateQueries({ queryKey: dayKey(projectId, date) });
    }
  });
}

// ---------- instant saves: the app's outbox (R2 · A3, part 3) ----------
// Filling in the day (a card of the log, a company's crew) goes into the outbox (lib/outbox.ts): the
// screen shows it at once and the outbox sends it in the background, one change after another per
// day. Opening the log, submitting it, corrections, reminders and voice still wait for the server.

/** The everyday changes that are shown at once. */
export type InstantLogBody =
  | { action: "saveSection"; section: SectionKey; value: unknown; base?: unknown }
  | { action: "saveCrew"; companyId?: string; manpower: ManpowerRow[]; notes: string; version?: number };

type LogData = { kind: "logAction"; projectId: string; date: string; body: InstantLogBody; companyName?: string; /** An earlier change of the same card or crew was still on its way. */ chained: boolean };
const isLogData = (d: unknown): d is LogData => (d as LogData | undefined)?.kind === "logAction";
const partOf = (b: InstantLogBody) => (b.action === "saveSection" ? `section:${b.section}` : `crew:${b.companyId ?? ""}`);

/** What the server has now for the part this change touches (after the person's own earlier changes were saved). */
function freshBody(queryClient: QueryClient, d: LogData): InstantLogBody {
  if (!d.chained) return d.body;
  const held = queryClient.getQueryData<LogDetail>(dayKey(d.projectId, d.date));
  if (!held?.log) return d.body;
  if (d.body.action === "saveSection") {
    const now = d.body.section === "weatherOverride" ? held.log.weatherOverride ?? null : (held.log as unknown as Record<string, unknown>)[d.body.section];
    return now === undefined ? d.body : { ...d.body, base: now };
  }
  const companyId = d.body.companyId ?? held.ownCompanyId;
  const crew = held.crews.find((c) => c.companyId === companyId);
  return { ...d.body, version: crew?.version ?? d.body.version };
}

/**
 * A change to the day's log, shown at once and sent in the background (after any earlier change on
 * the same day). `label` names the day in the outbox panel.
 */
export function sendLog(queryClient: QueryClient, projectId: string, date: string, label: string, body: InstantLogBody, companyName?: string) {
  const target = `dailyLog:${projectId}:${date}`;
  const part = partOf(body);
  const chained = outboxEntries().some((e) => e.target === target && isLogData(e.data) && partOf(e.data.body) === part);
  const data: LogData = { kind: "logAction", projectId, date, body, companyName, chained };
  return enqueue<LogDetail, LogData>(
    { target, scope: projectId, label, kind: body.action === "saveCrew" ? "logCrew" : "logSection", data },
    {
      send: () => call<LogDetail>({ ...freshBody(queryClient, data), projectId, date }),
      onSaved: (detail) => putDetail(queryClient, projectId, detail),
      // Someone else changed it meanwhile, or the log was submitted: show the current state under the failed change.
      onFailed: () => void queryClient.invalidateQueries({ queryKey: dayKey(projectId, date) })
    }
  );
}

/** One change laid over the day. */
function applyLogChange(detail: LogDetail, d: LogData): LogDetail {
  const log = detail.log;
  if (!log) return detail;
  const b = d.body;
  if (b.action === "saveSection") {
    if (b.section === "weatherOverride") {
      const manual = b.value ? ({ ...(b.value as Partial<Weather>), source: "manual" } as Weather) : null;
      return { ...detail, log: { ...log, weatherOverride: manual, weather: manual ?? log.weatherForecast ?? null } };
    }
    return { ...detail, log: { ...log, [b.section]: b.value } };
  }
  const companyId = b.companyId ?? detail.ownCompanyId ?? "";
  const held = detail.crews.find((c) => c.companyId === companyId);
  const crew: Crew = {
    id: held?.id ?? `pending-${companyId}`,
    companyId,
    companyName: held?.companyName ?? d.companyName ?? detail.ownCompanyName ?? "",
    status: held?.status ?? "open",
    version: held?.version ?? 0,
    manpower: b.manpower,
    notes: b.notes,
    ...totalsOf(b.manpower),
    lastEditedByName: held?.lastEditedByName ?? "",
    lastEditedAt: held?.lastEditedAt ?? ""
  };
  const crews = held ? detail.crews.map((c) => (c.companyId === companyId ? crew : c)) : [...detail.crews, crew];
  return { ...detail, crews, missingCrews: b.manpower.length ? detail.missingCrews.filter((c) => c.companyId !== companyId) : detail.missingCrews };
}

/** The day as the person expects it: the server's copy with their changes not saved yet laid over it. */
function dayWithPending(detail: LogDetail, projectId: string, entries: OutboxEntry[]): LogDetail {
  // A change the server refused is not shown as done; the day's outbox note offers Retry / Discard.
  const mine = entries.filter((e) => isLogData(e.data) && e.data.projectId === projectId && e.data.date === detail.date && e.state !== "failed");
  return mine.reduce((d, e) => applyLogChange(d, e.data as LogData), detail);
}

/** The day's changes in the outbox (for "Sending…" and the Retry / Discard note). */
export function useLogOutbox(projectId?: string, date?: string): OutboxEntry[] {
  const entries = useOutbox();
  return useMemo(() => entries.filter((e) => isLogData(e.data) && e.data.projectId === projectId && e.data.date === date), [entries, projectId, date]);
}

/** Photos for the day's log go through the app's photo queue (functions/photos `add`, linked to the log). */
export function addLogPhotos(projectId: string, logId: string, files: File[]) {
  enqueuePhotos(projectId, files, { tags: ["daily-log"], link: { type: "dailyLog", id: logId } });
}

/**
 * This log's photos in the queue: still going up, or failed. When one is saved the day is read
 * again, so its thumbnail shows in the card. The read right after the save can come back without
 * the new photos (seen 7 Dec 2026: three photos uploaded, the card went empty until a reload), so
 * a saved photo the day does not list yet (`listed`) stays on the card as `settling`, with its
 * local picture, and the day is read again a few times until it is there.
 */
export function useLogPhotoQueue(projectId: string | undefined, logId: string | undefined, date: string, listed: string[] = []) {
  const queryClient = useQueryClient();
  const { items } = usePhotoQueue();
  const seen = useRef(new Set<string>());
  const mine: QueueItem[] = items.filter((x) => x.projectId === projectId && x.options.link?.type === "dailyLog" && x.options.link.id === logId);
  useEffect(() => {
    const done = mine.filter((x) => x.state === "done" && !seen.current.has(x.id));
    if (!done.length || !projectId) return;
    for (const x of done) seen.current.add(x.id);
    void queryClient.invalidateQueries({ queryKey: dayKey(projectId, date) });
  }, [mine, projectId, date, queryClient]);
  const onDay = new Set(listed);
  const settling = mine.filter((x) => x.state === "done" && x.photo?.ItemId && !onDay.has(x.photo.ItemId));
  const settlingKey = settling.map((x) => x.id).join(",");
  const rereads = useRef(0);
  useEffect(() => {
    if (!settlingKey || !projectId) { rereads.current = 0; return; }
    if (rereads.current >= 4) return;
    const timer = window.setTimeout(() => {
      rereads.current += 1;
      void queryClient.invalidateQueries({ queryKey: dayKey(projectId, date) });
    }, 6000);
    return () => window.clearTimeout(timer);
    // `listed` changes with every read of the day, which starts the next wait.
  }, [settlingKey, listed.join(","), projectId, date, queryClient]);
  return { busy: mine.filter((x) => x.state !== "done" && x.state !== "failed"), settling, failed: mine.filter((x) => x.state === "failed") };
}

export const refusalText = (error: unknown, fallback: string) => (error instanceof FunctionRefused ? error.message : fallback);

export const totalsOf = (rows: ManpowerRow[]) => ({
  headcount: rows.reduce((s, r) => s + (Number(r.headcount) || 0), 0),
  hours: Math.round(rows.reduce((s, r) => s + (Number(r.hours) || 0), 0) * 100) / 100
});
