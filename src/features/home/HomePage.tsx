// Project home (PRJ-02), built from the demo app's HomePage (mock/src/mock/pages/HomePage.tsx):
// the project header, quick actions, "My items" first, then the project's health.
// Real now: the header (project, dates, time elapsed, contract value for cost roles), the role
// notes, "My items" for RFIs, submittals and punch items (ball in court on me), and the RFI,
// submittal and punch numbers, "Today on site" from the day's daily log, and "Recent activity" from the
// project's history (the projects Function's `activity` action, filtered to what the role may read).
import { AlertTriangle, CalendarDays, Camera, CheckCircle2, ClipboardCheck, CloudRain, CloudSun, FileQuestion, FileStack, HardHat, Lock, MapPin, Plus, ShieldAlert, Thermometer, Users, Wind } from "lucide-react";
import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { ROLE_LABEL, isProjectRole } from "../../lib/roles";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { projectCan } from "../../lib/permissions";
import { isWorkingDay, todayIso, workingDaysBetween } from "../../lib/workdays";
import { Badge, Button, Empty, Kpi, Note, Panel, Timeline, cx, fmt } from "../../shared/m/ui";
import { useCurrentUser } from "../profile/useCurrentUser";
import { hueOf, stageOf, timeElapsed, useProjects } from "../projects/projectsApi";
import type { CompanyRow } from "../projects/projectsApi";
import { COND_ICON } from "../dailyLogs/DailyLogsPage";
import { useLogDay } from "../dailyLogs/dailyLogsApi";
import type { LogDetail, LogView } from "../dailyLogs/dailyLogsApi";
import { activityLink, activityTone, useActivity } from "./activityApi";
import type { ActivityEvent } from "./activityApi";
import { fmtDate, fmtShortDate } from "../projects/ProjectsPage";
import { rfisOnMe, useRfiList } from "../rfis/rfisApi";
import type { RfiRow } from "../rfis/rfisApi";
import { DueLabel, StatusPill } from "../rfis/RfisPage";
import { punchOnMe, usePunchList } from "../punch/punchApi";
import type { PunchRow } from "../punch/punchApi";
import { StatusPill as PunchStatusPill } from "../punch/PunchPage";
import { submittalsOnMe, useSubmittalList } from "../submittals/submittalsApi";
import type { SubmittalRow } from "../submittals/submittalsApi";
import { ViewPill } from "../submittals/submittalsUi";
import { mayViewBudget, money as budgetMoney, useBudget } from "../budget/budgetApi";
import { mayViewChangeOrders, useChangeOrderList } from "../changeOrders/changeOrdersApi";
import "./Home.css";
import { NoProjectStart, StartSteps } from "./GetStarted";
import type { StartStep } from "./GetStarted";
import { Sk, SkRows, SkeletonPage } from "../../shared/m/Skeleton";
import { fmtMoney, uiLocale } from "../../lib/region";

// What the person does next on an RFI that waits on them.
function rfiAction(r: RfiRow): "finish" | "review" | "pass" | "respond" {
  if (r.status === "draft") return "finish";
  if (r.ballInCourtRole === "manager") return r.status === "answered" ? "review" : "pass";
  return "respond";
}

// What the person does next on a punch item that waits on them.
function punchAction(p: PunchRow): "verify" | "start" | "fix" {
  if (p.ballInCourtRole === "verifier" || p.status === "readyForReview") return "verify";
  return p.status === "open" ? "start" : "fix";
}

// What the person does next on a submittal that waits on them.
function submittalAction(s: SubmittalRow): "finish" | "upload" | "resubmit" | "checkForward" | "decide" {
  if (s.status === "draft") return "finish";
  if (s.status === "inGcReview") return "checkForward";
  if (s.status === "inDesignReview") return "decide";
  return Number(s.revision) > 0 ? "resubmit" : "upload";
}

type MineRow = { key: string; kind: "rfi" | "submittal" | "punch"; number: string; title: string; status: ReactNode; due?: string; over: boolean; done: boolean; action: string; link: string };

const DAY = 86_400_000;
const daysBetween = (a: number, b: number) => Math.round((b - a) / DAY);
const money = (n: number, currency: string) => fmtMoney(n, currency, { compact: true });
// Recent activity: how many lines are read, and how many show before "more".
const ACTIVITY_ROWS = 15;
const ACTIVITY_SHOWN = 2;

export function HomePage({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { t } = useT();
  const me = useCurrentUser();
  const { project, myRole, isAdmin, seesCost, ws, query, myUserId, canEditTeam } = useProjects();
  const rfiList = useRfiList(myRole ? project?.ItemId : undefined);
  const seesPunch = Boolean(myRole) && myRole !== "design-reviewer";
  const punchList = usePunchList(seesPunch ? project?.ItemId : undefined);
  // Every project role sees submittals (a subcontractor only their company's).
  const subList = useSubmittalList(myRole ? project?.ItemId : undefined);
  // Blocks C/D (basic): the PM sees the budget, the owner its totals; change orders for every role that reads them.
  const budgetView = useBudget(mayViewBudget(myRole) ? project?.ItemId : undefined);
  const coList = useChangeOrderList(mayViewChangeOrders(myRole) ? project?.ItemId : undefined);
  // Today on site: the day's log, for every role that reads logs, once construction has started.
  const today = todayIso();
  const seesLog = projectCan(myRole, "daily_log.view") || projectCan(myRole, "daily_log.view_submitted") || projectCan(myRole, "daily_log.crew_own");
  const logDay = useLogDay(seesLog && project && stageOf(project) !== "preconstruction" ? project.ItemId : undefined, today);
  // Recent activity: the newest history lines this role may read.
  const activity = useActivity(myRole ? project?.ItemId : undefined, ACTIVITY_ROWS);
  const [showAllMine, setShowAllMine] = useState(false);
  const [showAllActivity, setShowAllActivity] = useState(false);
  // Where the opened-out activity list is scrolled to: fades at the top once scrolled, none at the end.
  const [actScroll, setActScroll] = useState({ top: false, end: false });

  if (query.isLoading) return <SkeletonPage kind="home" label={t("shell.loading")} />;
  if (!project) return <NoProjectStart onNavigate={onNavigate} />;

  const isOwner = myRole === "owner-viewer";
  const isSub = myRole === "field-user";
  const cost = seesCost && !isSub;
  const roleLabel = isProjectRole(myRole) ? t(ROLE_LABEL[myRole].label) : isAdmin ? t("role.coadmin") : "";
  const firstName = (me.data?.data as { firstName?: string } | undefined)?.firstName ?? "";
  const team = (ws?.team ?? []).filter((r) => r.projectId === project.ItemId && r.status === "active");
  const stage = stageOf(project);
  const hue = hueOf(project);
  const todayLog = logDay.data?.log ?? null;
  const offDay = !isWorkingDay(today);
  const openToday = () => onNavigate(`/daily-logs/${today}`);

  const now = Date.now();
  const start = project.startDate ? Date.parse(project.startDate) : NaN;
  const end = project.endDate ? Date.parse(project.endDate) : NaN;
  const totalDays = Number.isFinite(start) && Number.isFinite(end) ? Math.max(1, daysBetween(start, end)) : 0;
  const schedule = !totalDays
    ? "—"
    : now < start
      ? fmt(t("home.startsIn"), { days: daysBetween(now, start), total: totalDays })
      : daysBetween(now, end) >= 0
        ? fmt(t("home.workingDaysLeft"), { day: Math.min(daysBetween(start, now), totalDays), total: totalDays, left: workingDaysBetween(todayIso(), String(project.endDate).slice(0, 10)) })
        : fmt(t("home.pastEnd"), { day: Math.min(daysBetween(start, now), totalDays), total: totalDays, left: Math.abs(daysBetween(now, end)) });
  const elapsed = timeElapsed(project);
  const greeting = new Date().getHours() < 12 ? t("home.morning") : t("home.hello");

  const canCreateRfi = ["project-manager", "superintendent", "document-controller", "field-user"].includes(myRole ?? "");
  const canCreatePunch = myRole === "project-manager" || myRole === "superintendent";

  // RFIs: what waits on me, and the project's numbers (only the RFIs my role may see).
  const rfis = rfiList.data?.rfis ?? [];
  const rfisLoading = rfiList.isLoading && Boolean(myRole);
  const punch = punchList.data?.items ?? [];
  const punchLoading = punchList.isLoading && seesPunch;
  const subs = subList.data?.submittals ?? [];
  // A project with nothing in it yet: the steps this person can take to get it going.
  const startSteps: StartStep[] = [
    ...(canEditTeam ? [{ title: t("start.p1.title"), text: t("start.p1.text"), done: team.length > 1, action: { label: t("dir.invite"), icon: <Users size={14} />, onClick: () => onNavigate("/directory") } }] : []),
    ...(projectCan(myRole, "drawing.upload") ? [{ title: t("start.p2.title"), text: t("start.p2.text"), action: { label: t("nav.drawings"), icon: <FileStack size={14} />, onClick: () => onNavigate("/drawings") } }] : []),
    ...(canCreateRfi ? [{ title: t("start.p3.title"), text: t("start.p3.text"), action: { label: t("home.newRfi"), icon: <Plus size={14} />, onClick: () => onNavigate("/rfis") } }] : [])
  ];
  const subsLoading = subList.isLoading && Boolean(myRole);
  const mine: MineRow[] = [
    ...rfisOnMe(rfis, myUserId, today).map((r): MineRow => ({
      key: r.ItemId, kind: "rfi", number: r.number || t("rfi.status.draft"), title: r.subject, status: <StatusPill status={r.status} t={t} />,
      due: r.dueDate, over: r.status === "open" && Boolean(r.dueDate) && String(r.dueDate) < today, done: r.status !== "open" && r.status !== "draft",
      action: t(`home.action.${rfiAction(r)}`), link: `/rfis/${r.ItemId}`
    })),
    ...submittalsOnMe(subs, myUserId).map((x): MineRow => ({
      key: x.ItemId, kind: "submittal", number: `${x.number} rev ${Number(x.revision ?? 0)}`, title: x.title, status: <ViewPill s={x} t={t} />,
      due: x.dueDate, over: x.overdue, done: false, action: t(`home.action.${submittalAction(x)}`), link: `/submittals/${x.ItemId}`
    })),
    ...punchOnMe(punch, myUserId).map((p): MineRow => ({
      key: p.ItemId, kind: "punch", number: p.number, title: p.location ? `${p.title} · ${p.location}` : p.title, status: <PunchStatusPill status={p.status} t={t} />,
      due: p.dueDate, over: p.overdue, done: false, action: t(`home.action.${punchAction(p)}`), link: `/punch/${p.ItemId}`
    }))
  ].sort((a, b) => Number(b.over) - Number(a.over) || String(a.due || "9999").localeCompare(String(b.due || "9999")));
  const shownMine = showAllMine ? mine : mine.slice(0, 8);
  const overdueMine = mine.filter((r) => r.over).length;
  const openPunch = punch.filter((p) => p.status === "open" || p.status === "inProgress" || p.status === "readyForReview");
  const readyPunch = openPunch.filter((p) => p.status === "readyForReview").length;
  const overduePunch = openPunch.filter((p) => p.overdue).length;
  const mineLoading = rfisLoading || punchLoading || subsLoading;
  // Submittals in review or not yet submitted (drafts and decided ones aside), and the overdue ones.
  const openSubs = subs.filter((x) => x.status === "awaitingSubmission" || x.status === "inGcReview" || x.status === "inDesignReview");
  const overdueSubs = openSubs.filter((x) => x.overdue).length;
  const openRfis = rfis.filter((r) => r.status === "open" || r.status === "answered");
  const answeredRfis = rfis.filter((r) => r.status === "answered").length;
  const overdueRfis = openRfis.filter((r) => r.status === "open" && r.dueDate && r.dueDate < today);
  const rfiValue = (n: number) => (rfisLoading ? <Sk w={40} h={24} /> : rfiList.isError ? "—" : n);

  return (
    <div className="m-home">
      <div className="m-home-hero" style={{ "--hue": hue } as CSSProperties}>
        <div className="m-home-hero-main">
          <div className="m-row m-row-wrap" style={{ gap: 6 }}>
            <span className="m-home-chip">{project.number}</span>
            <span className="m-home-chip">{t(`prj.stage.${stage}`)}</span>
            {project.projectType ? <span className="m-home-chip">{project.projectType}</span> : null}
            {isOwner ? <span className="m-home-chip"><Lock size={11} /> {t("home.readOnly")}</span> : null}
          </div>
          <h1>{project.name}</h1>
          <p className="m-row m-row-wrap">
            <MapPin size={14} /> {[project.address?.street, project.address?.city].filter(Boolean).join(", ")}
            {project.clientName ? ` · ${fmt(t("home.client"), { client: project.clientName })}` : ""}
          </p>
          <p className="m-home-hero-greet">
            {[`${greeting}${firstName ? `, ${firstName}` : ""}`, roleLabel, fmtDate(new Date().toISOString())].filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="m-home-hero-side">
          <div className="m-home-hero-stat"><span>{t("home.schedule")}</span><strong>{fmtShortDate(project.startDate)} → {fmtShortDate(project.endDate)}</strong><small>{schedule}</small></div>
          <div className="m-home-hero-stat" title={t("prj.progressTitle")}><span>{t("prj.col.progress")}</span><strong>{elapsed} %</strong><div className="m-home-hero-bar"><i style={{ width: `${elapsed}%` }} /></div></div>
          {cost && project.contractValue !== undefined && project.contractValue !== null ? (
            <div className="m-home-hero-stat"><span>{t("prj.contract")}</span><strong>{money(project.contractValue, project.currency ?? "")}</strong><small>{project.currency ?? ""} · {project.timezone ?? "UTC"}</small></div>
          ) : null}
        </div>
      </div>

      {isOwner ? <Note>{t("home.ownerNote")}</Note> : null}
      {isSub ? <Note>{t("home.subNote")}</Note> : null}

      {!isOwner ? (
        <div className="m-home-quick">
          {canCreateRfi ? <Button icon={<Plus size={15} />} onClick={() => onNavigate("/rfis")}>{t("home.newRfi")}</Button> : null}
          {canCreatePunch ? <Button variant="secondary" icon={<ClipboardCheck size={15} />} onClick={() => onNavigate("/punch?new=1")}>{t("home.newPunch")}</Button> : null}
          {seesLog ? <Button variant="secondary" icon={<CalendarDays size={15} />} onClick={openToday}>{t("home.todaysLog")}</Button> : null}
          <Button variant="secondary" icon={<Camera size={15} />} onClick={() => onNavigate("/photos")}>{t("nav.photos")}</Button>
          <Button variant="ghost" icon={<Users size={15} />} onClick={() => onNavigate("/directory")}>{fmt(t("home.team"), { count: team.length })}</Button>
        </div>
      ) : null}

      {!mineLoading && !rfiList.isError && rfis.length === 0 && punch.length === 0 && subs.length === 0 ? (
        startSteps.length ? (
          <Panel title={t("home.emptyTitle")}>
            <p className="m-muted" style={{ margin: "-8px 0 8px" }}>{t("home.emptyText")}</p>
            <StartSteps steps={startSteps} />
          </Panel>
        ) : (
          <Panel>
            <Empty icon={<HardHat size={28} />} title={t("home.emptyTitle")}>{t("home.emptyText")}</Empty>
          </Panel>
        )
      ) : null}

      <div className="m-grid m-grid-main">
        <div>
          <Panel
            className="m-panel-flush"
            title={<>{t("home.myItems")} <Badge tone={mine.length ? "blue" : "green"}>{mineLoading ? "…" : mine.length}</Badge></>}
            actions={<span className="m-muted m-small m-hide-mobile">{t("home.myItemsHint")}</span>}
          >
            {mineLoading ? (
              <SkRows rows={3} label={t("shell.loading")} />
            ) : rfiList.isError && !mine.length ? (
              <div className="m-empty m-small">{t("home.myItemsError")}</div>
            ) : mine.length === 0 ? (
              <Empty icon={<CheckCircle2 size={26} />} title={t("home.nothingTitle")}>{t("home.nothingText")}</Empty>
            ) : (
              <div className="m-home-mine">
                {shownMine.map((r) => (
                  <button key={`${r.kind}-${r.key}`} className={cx("m-home-mine-row", r.over && "m-home-mine-over")} onClick={() => onNavigate(r.link)}>
                    <span className="m-home-mine-icon">{r.kind === "punch" ? <ClipboardCheck size={16} /> : r.kind === "submittal" ? <FileStack size={16} /> : <FileQuestion size={16} />}</span>
                    <span className="m-home-mine-text">
                      <span className="m-row" style={{ gap: 6 }}><b className="m-mono">{r.number}</b><span className="m-muted m-small">{r.kind === "punch" ? t("home.kindPunch") : r.kind === "submittal" ? t("home.kindSubmittal") : "RFI"}</span></span>
                      <span className="m-home-mine-title">{r.title}</span>
                      <span className="m-small m-muted">{r.action}</span>
                    </span>
                    <span className="m-home-mine-meta">
                      {r.status}
                      <DueLabel due={r.due} done={r.done} today={today} t={t} />
                    </span>
                  </button>
                ))}
                {mine.length > 8 ? (
                  <button className="m-home-mine-more m-link m-small" onClick={() => setShowAllMine(!showAllMine)}>
                    {showAllMine ? t("home.showFewer") : fmt(t("home.showAll"), { count: mine.length, overdue: overdueMine })}
                  </button>
                ) : null}
              </div>
            )}
          </Panel>

          <div className="m-kpis">
            <Kpi label={t("home.kpi.openRfis")} value={rfiValue(openRfis.length)} hint={fmt(t("home.kpi.openRfisHint"), { count: answeredRfis })} tone="blue" onClick={() => onNavigate("/rfis")} />
            <Kpi
              label={t("home.kpi.overdueRfis")}
              value={rfiValue(overdueRfis.length)}
              hint={openRfis.length ? fmt(t("home.kpi.overdueRfisHint"), { pct: Math.round((overdueRfis.length / openRfis.length) * 100), days: overdueRfis.length ? Math.max(...overdueRfis.map((r) => workingDaysBetween(String(r.dueDate), today))) : 0 }) : t("home.kpi.noneOpen")}
              tone={overdueRfis.length ? "red" : "green"}
              onClick={() => onNavigate("/rfis")}
            />
            <Kpi
              label={t("home.kpi.overdueSubmittals")}
              value={subsLoading ? <Sk w={40} h={24} /> : subList.isError ? "—" : overdueSubs}
              hint={fmt(t("home.kpi.overdueSubmittalsHint"), { count: openSubs.length })}
              tone={overdueSubs ? "red" : "green"}
              onClick={() => onNavigate("/submittals")}
            />
            {seesPunch ? (
              <Kpi
                label={isSub ? t("home.kpi.myPunch") : t("home.kpi.openPunch")}
                value={punchLoading ? <Sk w={40} h={24} /> : punchList.isError ? "—" : openPunch.length}
                hint={fmt(t("home.kpi.openPunchHint"), { ready: readyPunch, overdue: overduePunch })}
                tone={overduePunch ? "red" : readyPunch ? "amber" : undefined}
                onClick={() => onNavigate("/punch")}
              />
            ) : null}
            {seesLog ? (
              <Kpi
                label={t("home.kpi.todaysLog")}
                value={logDay.isLoading ? <Sk w={60} h={24} /> : todayLog ? (todayLog.status === "submitted" ? t("home.log.submitted") : t("dlog.draft")) : "—"}
                hint={
                  todayLog
                    ? (todayLog.totalHeadcount === undefined ? t("home.todaysLog") : fmt(t("home.log.kpiHint"), { count: todayLog.totalHeadcount }))
                    : stage === "preconstruction" ? t("home.noLogPrecon") : offDay ? t("home.log.offDay") : logDay.data?.pending ? t("dlog.pendingTitle") : t("home.noLog")
                }
                tone={todayLog ? (todayLog.status === "submitted" ? "green" : "amber") : undefined}
                onClick={openToday}
              />
            ) : null}
            {mayViewBudget(myRole) ? (
              <Kpi
                label={t("home.kpi.budget")}
                value={budgetView.isLoading ? <Sk w={60} h={24} /> : budgetView.data?.budget ? budgetMoney(budgetView.data.budget.revisedAmount, budgetView.data.budget.currency, true) : "—"}
                hint={budgetView.data?.budget ? fmt(t(budgetView.data.budget.status === "locked" ? "home.kpi.budgetLocked" : "home.kpi.budgetDraft"), { approved: budgetMoney(budgetView.data.budget.approvedChanges, budgetView.data.budget.currency, true) }) : t("home.kpi.budgetNone")}
                onClick={() => onNavigate("/budget")}
              />
            ) : null}
            {mayViewChangeOrders(myRole) ? (
              <Kpi
                label={t("home.kpi.pendingCos")}
                value={coList.isLoading ? <Sk w={40} h={24} /> : coList.isError ? "—" : (coList.data?.changeOrders ?? []).filter((c) => c.status === "pending").length}
                hint={fmt(t("home.kpi.pendingCosHint"), { mine: (coList.data?.changeOrders ?? []).filter((c) => c.can.decide).length })}
                tone={(coList.data?.changeOrders ?? []).some((c) => c.can.decide) ? "amber" : undefined}
                onClick={() => onNavigate("/change-orders?status=pending")}
              />
            ) : null}
            {/* Who is on the project: fills the eighth cell for the roles that see all tiles. */}
            <Kpi
              label={t("home.kpi.team")}
              value={team.length}
              hint={fmt(t("home.kpi.teamHint"), { companies: new Set(team.map((r) => r.companyId ?? r.companyName ?? "")).size })}
              onClick={() => onNavigate("/directory")}
            />
          </div>
        </div>

        <div>
          {seesLog ? (
            <Panel title={t("home.todayOnSite")} actions={todayLog ? <button className="m-link m-small" onClick={openToday}>{t("home.todaysLog")}</button> : null}>
              {stage === "preconstruction" ? (
                <Empty title={t("home.noLog")}>{t("home.noLogPrecon")}</Empty>
              ) : logDay.isLoading ? (
                <SkRows rows={3} tag={false} label={t("shell.loading")} />
              ) : logDay.isError && !logDay.data ? (
                <Note tone="danger">{t("common.error")}: {(logDay.error as Error).message}</Note>
              ) : todayLog && logDay.data ? (
                <TodayLog detail={logDay.data} log={todayLog} companies={ws?.companies ?? []} />
              ) : logDay.data?.pending ? (
                <Empty icon={<Lock size={28} />} title={t("dlog.pendingTitle")}>{t("dlog.pendingBody")}</Empty>
              ) : (
                <Empty icon={<CalendarDays size={28} />} title={t("home.noLog")}>
                  {offDay ? t("home.log.offDay") : t("home.log.none")}
                  {!offDay && logDay.data?.can.open ? <div style={{ marginTop: 10 }}><Button small variant="secondary" onClick={openToday}>{t("dlog.openToday")}</Button></div> : null}
                </Empty>
              )}
            </Panel>
          ) : null}
          <Panel title={t("home.activity")}>
            {activity.isLoading ? (
              <SkRows rows={4} tag={false} label={t("shell.loading")} />
            ) : activity.isError ? (
              <Note tone="danger">{t("common.error")}: {(activity.error as Error).message}</Note>
            ) : !activity.data?.events.length ? (
              <Empty title={t("home.noActivity")}>{t("home.activityEmpty")}</Empty>
            ) : (
              <>
                {/* Opened out, the list scrolls inside the panel instead of pushing the page down. */}
                <div
                  className={cx("m-home-act-list", showAllActivity && "m-home-act-list-open", actScroll.top && "m-home-act-list-scrolled", actScroll.end && "m-home-act-list-end")}
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    const top = el.scrollTop > 4;
                    const end = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
                    if (top !== actScroll.top || end !== actScroll.end) setActScroll({ top, end });
                  }}
                >
                  <ActivityList events={showAllActivity ? activity.data.events : activity.data.events.slice(0, ACTIVITY_SHOWN)} onNavigate={onNavigate} />
                </div>
                {activity.data.events.length > ACTIVITY_SHOWN ? (
                  <button className="m-link m-small m-home-act-more" onClick={() => setShowAllActivity((v) => !v)}>
                    {showAllActivity ? t("home.activityLess") : fmt(t("home.activityMore"), { count: activity.data.events.length - ACTIVITY_SHOWN })}
                  </button>
                ) : null}
              </>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}

// ---------- Today on site ----------
// The day's log as a glance (after the demo app's panel): weather, who is on site, delays and safety,
// missing crews, and whether the log is submitted. A subcontractor gets the header only (no crew totals).
function TodayLog({ detail, log, companies }: { detail: LogDetail; log: LogView; companies: CompanyRow[] }) {
  const { t } = useT();
  const w = log.weatherOverride ?? log.weather ?? log.weatherForecast ?? null;
  const Icon = (w?.condition && COND_ICON[w.condition]) || CloudSun;
  const crews = new Map<string, { name: string; headcount: number }>();
  for (const row of log.manpowerSummary ?? []) {
    const c = crews.get(row.companyId) ?? { name: row.companyName, headcount: 0 };
    c.headcount += row.headcount ?? 0;
    crews.set(row.companyId, c);
  }
  const colour = (companyId: string) => companies.find((c) => c.ItemId === companyId)?.brandColor ?? "hsl(var(--ink-3))";
  const delays = log.delays ?? [];
  const hoursLost = delays.reduce((n, d) => n + (d.durationHours ?? 0), 0);
  const safety = log.safety ?? [];
  const submitted = log.status === "submitted";
  return (
    <div className="m-stack-v">
      {w ? (
        <>
          <div className="m-home-weather">
            <span className="m-home-weather-icon"><Icon size={22} /></span>
            <div>
              <strong>{w.condition ? t(`dlog.cond.${w.condition}` as TranslationKey) : w.summary || "—"}</strong>
              <div className="m-muted m-small">{w.source === "manual" ? t("dlog.wxManual") : fmt(t("dlog.wxAuto"), { place: w.place ?? detail.place })}</div>
            </div>
          </div>
          {w.tempMinC !== undefined || w.precipitationMm !== undefined || w.windMaxKph !== undefined ? (
            <div className="m-home-weather-stats">
              {w.tempMinC !== undefined || w.tempMaxC !== undefined ? <span><Thermometer size={14} /> {w.tempMinC ?? "–"}° / {w.tempMaxC ?? "–"}°C</span> : null}
              {w.precipitationMm !== undefined ? <span><CloudRain size={14} /> {w.precipitationMm} mm</span> : null}
              {w.windMaxKph !== undefined ? <span><Wind size={14} /> {w.windMaxKph} km/h</span> : null}
            </div>
          ) : null}
        </>
      ) : null}
      {log.manpowerSummary ? (
        <>
          <div className="m-home-crew">
            <Users size={18} />
            <div>
              <strong>{fmt(t("home.log.workers"), { count: log.totalHeadcount ?? 0 })}</strong> {fmt(t("home.log.fromCompanies"), { count: crews.size })}
              <div className="m-muted m-small">{fmt(t("dlog.hoursN"), { count: log.totalHours ?? 0 })}</div>
            </div>
          </div>
          {crews.size ? (
            <div className="m-home-crew-dots">
              {[...crews].map(([id, c]) => <span key={id} className="m-home-crew-dot" title={`${c.name}: ${c.headcount}`} style={{ background: colour(id) }}>{c.headcount}</span>)}
            </div>
          ) : null}
        </>
      ) : null}
      {delays.length || safety.length ? (
        <div className="m-home-weather-stats">
          {delays.length ? <span><AlertTriangle size={14} /> {fmt(t("home.log.delays"), { count: delays.length, hours: hoursLost })}</span> : null}
          {safety.length ? <span><ShieldAlert size={14} /> {fmt(t("home.log.safety"), { count: safety.length })}</span> : null}
        </div>
      ) : null}
      {!submitted && detail.missingCrews.length ? <Note tone="warn">{fmt(t("home.log.missing"), { names: detail.missingCrews.map((c) => c.companyName).join(", ") })}</Note> : null}
      <div className="m-row" style={{ justifyContent: "space-between" }}>
        <Badge tone={submitted ? "green" : "amber"}>{submitted ? t("home.log.submitted") : t("dlog.draft")}</Badge>
        <span className="m-muted m-small">{submitted ? fmt(t("dlog.submittedBy"), { name: log.submittedByName, when: fmtWhen(log.submittedAt) }) : t("home.log.notSubmitted")}</span>
      </div>
    </div>
  );
}

// ---------- Recent activity ----------
const fmtWhen = (iso?: string) => (iso ? new Date(iso).toLocaleString(uiLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");

function ActivityList({ events, onNavigate }: { events: ActivityEvent[]; onNavigate: (path: string) => void }) {
  const { t } = useT();
  const ago = (iso: string) => {
    const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
    if (!Number.isFinite(mins) || mins < 1) return t("home.ago.now");
    if (mins < 60) return fmt(t("home.ago.min"), { count: mins });
    const hours = Math.round(mins / 60);
    if (hours < 24) return fmt(t("home.ago.hours"), { count: hours });
    if (hours < 48) return t("home.ago.yesterday");
    return fmtShortDate(iso);
  };
  return (
    <Timeline
      items={events.map((e) => {
        const text = e.summary || [e.actorName, e.action, e.recordNumber].filter(Boolean).join(" · ");
        const link = activityLink(e);
        return {
          when: ago(e.at),
          tone: activityTone(e),
          title: link ? <button className="m-link m-home-act" onClick={() => onNavigate(link)} title={fmtWhen(e.at)}>{text}</button> : <span title={fmtWhen(e.at)}>{text}</span>,
          body: e.reason ? <span className="m-muted">{e.reason}</span> : undefined
        };
      })}
    />
  );
}
