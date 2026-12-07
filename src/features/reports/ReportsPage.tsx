// Reports & exports (Block B, part 1), built from the demo app's Reports page
// (mock/src/mock/pages/ReportsPage.tsx): PDF reports on the company's letterhead (punch list by
// trade with photos, RFI log, submittal register, daily log summary), the same registers as CSV,
// and the list of reports built or received, with Open, Send and Remove. The PDF is built in the
// browser (pdf.ts) from what the signed-in person's registers already show them, kept in Storage
// through the reports Function, and sent with a bell and an email. Not here: scheduled email
// reports (they wait for the Blocks scheduler) and the whole-project export (an external service).
import { useEffect, useMemo, useRef, useState } from "react";
import { Download, ExternalLink, FileSpreadsheet, FileText, LineChart, Send, Trash2 } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { tradeOf } from "../../lib/trades";
import type { TradeCategory } from "../../lib/trades";
import { todayIso } from "../../lib/workdays";
import { Badge, Button, Checkbox, Dialog, Empty, Field, Note, PageTitle, Panel, Select, Toasts, cx, downloadCsv, fmt, useToasts } from "../../shared/m/ui";
import { SkeletonPage } from "../../shared/m/Skeleton";
import { useProjects } from "../projects/projectsApi";
import type { ProjectRow } from "../projects/projectsApi";
import { fmtDate, fmtShortDate } from "../projects/ProjectsPage";
import { PUNCH_ACTIVE, usePunchList } from "../punch/punchApi";
import type { PunchRow } from "../punch/punchApi";
import { useRfiList } from "../rfis/rfisApi";
import type { RfiRow } from "../rfis/rfisApi";
import { SUBMITTAL_OPEN, useSubmittalList, viewOf } from "../submittals/submittalsApi";
import type { SubmittalRow } from "../submittals/submittalsApi";
import { useLogMonth } from "../dailyLogs/dailyLogsApi";
import type { DayRow } from "../dailyLogs/dailyLogsApi";
import { buildPdf, loadImage, loadImages } from "./pdf";
import type { PdfColumn, PdfImage, PdfRow, PdfSection, PdfSpec } from "./pdf";
import { fileSizeText, keepReport, mayReceive, mayReport, refusalText, reportLink, useAddReport, useReportAction, useReportList } from "./reportsApi";
import type { Letterhead, ReportKind, ReportRow, SaveInput } from "./reportsApi";
import { FUNCTIONS } from "../../lib/blocks/functions";
import "./ReportsPage.css";
import { uiLocale } from "../../lib/region";

type T = (key: TranslationKey, fallback?: string) => string;
// `search` is the router's query string, so a bell or email link to ?open=<id> works while the page is already open.
type Nav = { onNavigate: (path: string) => void; search?: string };

/** Above this many punch items the PDF leaves the photos out (size and build time). */
const PHOTO_CAP = 150;

type PunchStatusFilter = "active" | "closed" | "all";
type RfiStatusFilter = "open" | "answered" | "closed" | "all";
type SubViewFilter = "open" | "closed" | "all";

/** What one register gives the builder: the rows for the PDF and the CSV, and what to call it. */
type Made = { spec: Omit<PdfSpec, "letterhead" | "builtLine" | "pageLabel">; input: Omit<SaveInput, "pages">; fileName: string; csv: Record<string, unknown>[] };

const monthOf = (iso: string) => iso.slice(0, 7);
const monthLabel = (ym: string) => new Date(`${ym}-01T12:00:00Z`).toLocaleDateString(uiLocale(), { month: "long", year: "numeric", timeZone: "UTC" });
const lines = (...parts: (string | undefined)[]) => parts.map((p) => String(p ?? "").trim()).filter(Boolean).join("\n");

export function ReportsPage({ onNavigate, search }: Nav) {
  const { t } = useT();
  const { query, ws, project, myUserId, myRole } = useProjects();
  const myName = ws?.team.find((m) => m.userId === myUserId && m.displayName)?.displayName ?? ws?.people.find((m) => m.userId === myUserId)?.displayName ?? "";
  if (query.isLoading || !ws) {
    if (query.error) return <Note tone="danger">{t("common.error")}: {(query.error as Error).message}</Note>;
    return <SkeletonPage kind="list" label={t("common.loading")} />;
  }
  if (!project) {
    return (
      <div>
        <PageTitle title={t("rep.title")} />
        <Panel><Empty icon={<LineChart size={26} />} title={t("dir.noProject")}><Button small onClick={() => onNavigate("/projects")}>{t("prj.title")}</Button></Empty></Panel>
      </div>
    );
  }
  if (!mayReport(myRole)) {
    return (
      <div>
        <PageTitle title={t("rep.title")} />
        <Panel><Empty icon={<LineChart size={26} />} title={t("rep.notYourRole")} /></Panel>
      </div>
    );
  }
  if (!FUNCTIONS.reports) {
    return (
      <div>
        <PageTitle title={t("rep.title")} />
        <Note tone="warn">{t("rep.noFunction")}</Note>
      </div>
    );
  }
  return <Reports project={project} myUserId={myUserId} myName={myName} onNavigate={onNavigate} search={search} />;
}

function Reports({ project, myUserId, myName, search: searchString }: { project: ProjectRow; myUserId: string; myName: string } & Nav) {
  const { t } = useT();
  const { items: toasts, toast } = useToasts();
  const pid = project.ItemId;
  const search = useMemo(() => new URLSearchParams(searchString ?? window.location.search), [searchString]);
  const today = todayIso();
  // "3 items" / "1 item": the One key when there is exactly one.
  const countText = (key: "rep.pdf.items" | "rep.pdf.rfis" | "rep.pdf.submittals" | "rep.pdf.days", n: number) => (n === 1 ? t(`${key}One` as TranslationKey) : fmt(t(key), { n }));

  const list = useReportList(pid);
  const punch = usePunchList(pid);
  const rfis = useRfiList(pid);
  const subs = useSubmittalList(pid);
  const [month, setMonth] = useState(() => search.get("month") || monthOf(today));
  const logs = useLogMonth(pid, month);
  const addReport = useAddReport(pid);
  const action = useReportAction(pid);

  // Filters, prefilled from a register's "PDF" button (?kind=punch&company=…&status=…).
  const [punchCompany, setPunchCompany] = useState(() => search.get("kind") === "punch" ? search.get("company") ?? "" : "");
  const [punchStatus, setPunchStatus] = useState<PunchStatusFilter>(() => {
    const s = search.get("status");
    return s === "closed" || s === "all" ? s : "active";
  });
  const [rfiStatus, setRfiStatus] = useState<RfiStatusFilter>("open");
  const [subView, setSubView] = useState<SubViewFilter>("open");
  const [subCompany, setSubCompany] = useState("");

  const [busy, setBusy] = useState<{ kind: ReportKind; text: string } | undefined>();
  const [sendFor, setSendFor] = useState<ReportRow | undefined>();
  const [removing, setRemoving] = useState("");
  const [opening, setOpening] = useState("");
  const focusKind = search.get("kind");
  const openId = search.get("open") ?? "";
  const highlighted = useRef<HTMLTableRowElement | null>(null);
  useEffect(() => {
    if (openId && highlighted.current) highlighted.current.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [openId, list.data]);

  const data = list.data;
  const letterhead: Letterhead = data?.letterhead ?? { companyName: "", companyAddress: "", brandColor: "", logoUrl: "", footer: "", projectNumber: project.number, projectName: project.name, projectAddress: "" };
  // The logo, read once per link (a public file; "" when the company has none or it can't be read).
  const logoCache = useRef<{ url: string; image: Promise<PdfImage | undefined> } | undefined>(undefined);
  const logoFor = (url: string) => {
    if (!url) return Promise.resolve(undefined);
    if (!logoCache.current || logoCache.current.url !== url) logoCache.current = { url, image: loadImage(url) };
    return logoCache.current.image;
  };
  const canBuild = data?.can.build ?? false;
  const builtLine = fmt(t("rep.pdf.builtBy"), { date: fmtDate(today), name: myName });

  // ---------- punch list by trade ----------
  const punchItems = punch.data?.items ?? [];
  const trades = punch.data?.trades ?? [];
  const punchCompanies = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of punchItems) if (p.assigneeCompanyId) m.set(p.assigneeCompanyId, p.assigneeCompanyName ?? "");
    return [...m.entries()].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  }, [punchItems]);
  const punchRows = useMemo(() => punchItems
    .filter((p) => p.status !== "void" && (punchStatus === "all" || (punchStatus === "active" ? PUNCH_ACTIVE.includes(p.status) : p.status === "closed")) && (!punchCompany || p.assigneeCompanyId === punchCompany))
    .sort((a, b) => tradeKey(trades, a).localeCompare(tradeKey(trades, b)) || Number(a.seq ?? 0) - Number(b.seq ?? 0)), [punchItems, punchStatus, punchCompany, trades]);
  const punchPhotosReady = punch.data ? punch.data.linksExpireAt !== "" || punchRows.every((p) => !p.beforePhotos && !p.afterPhotos) : false;

  async function makePunch(progress: (text: string) => void): Promise<Made | undefined> {
    if (!punchRows.length) return undefined;
    const withPhotos = punchRows.length <= PHOTO_CAP;
    let images: (PdfImage | undefined)[] = [];
    if (withPhotos) {
      const urls = punchRows.flatMap((p) => [p.beforeThumbUrl, p.afterThumbUrl]);
      const n = urls.filter(Boolean).length;
      if (n) progress(fmt(t("rep.photos"), { done: 0, n }));
      images = await loadImages(urls, 6, (done) => progress(fmt(t("rep.photos"), { done: Math.min(done, n), n })));
    }
    const sections: PdfSection[] = [];
    let current: PdfSection | undefined;
    let key = "";
    punchRows.forEach((p, i) => {
      const k = tradeKey(trades, p);
      if (!current || k !== key) {
        const tr = tradeOf(trades, p.trade);
        current = { heading: tr ? `${tr.code} · ${tr.name}` : (p.trade || t("rep.pdf.noTrade")), rows: [] };
        sections.push(current);
        key = k;
      }
      const photo = (which: 0 | 1, count: number) => (withPhotos ? images[i * 2 + which] : undefined) ?? (count ? "…" : "—");
      current.rows.push({
        number: p.number,
        item: lines(p.title, p.location),
        status: `${t(`punch.status.${p.status}` as TranslationKey)}${p.overdue ? ` · ${t("rfi.overdue")}` : ""}`,
        due: p.dueDate ? fmtShortDate(p.dueDate) : "—",
        who: lines(p.assigneeCompanyName, p.assigneeName),
        before: photo(0, p.beforePhotos),
        after: photo(1, p.afterPhotos)
      });
    });
    const company = punchCompanies.find((c) => c.value === punchCompany);
    const statusLabel = t(`rep.status.${punchStatus}` as TranslationKey);
    const subtitle = [countText("rep.pdf.items", punchRows.length), statusLabel, company ? fmt(t("rep.pdf.filteredTo"), { company: company.label }) : "", fmtDate(today)].filter(Boolean).join(" · ");
    const columns: PdfColumn[] = [
      { key: "number", header: t("rfi.col.number"), width: 18 },
      { key: "item", header: t("rep.pdf.item") },
      { key: "status", header: t("rfi.col.status"), width: 26 },
      { key: "due", header: t("punch.due"), width: 18 },
      { key: "who", header: t("rep.pdf.who"), width: 38 },
      { key: "before", header: t("rep.pdf.before"), width: 30, image: true },
      { key: "after", header: t("rep.pdf.after"), width: 30, image: true }
    ];
    return {
      spec: { title: t("rep.kind.punch"), subtitle, orientation: "landscape", columns, sections, note: withPhotos ? undefined : fmt(t("rep.noPhotosOver"), { n: PHOTO_CAP }) },
      input: { kind: "punch", title: company ? `${t("rep.kind.punch")}: ${company.label}` : t("rep.kind.punch"), subtitle, filters: { status: punchStatus, company: punchCompany }, companyId: punchCompany || undefined, rowCount: punchRows.length },
      fileName: `${project.number}-punch-list-${today}.pdf`,
      csv: punchRows.map((p) => ({
        number: p.number, title: p.title, location: p.location ?? "", trade: tradeOf(trades, p.trade)?.name ?? p.trade ?? "", status: t(`punch.status.${p.status}` as TranslationKey),
        priority: t(`punch.priority.${p.priority}` as TranslationKey), company: p.assigneeCompanyName ?? "", assignee: p.assigneeName ?? "", due: p.dueDate ?? "", overdue: p.overdue ? "yes" : "",
        created: String(p.createdAt ?? "").slice(0, 10), createdBy: p.createdByName ?? "", beforePhotos: p.beforePhotos, afterPhotos: p.afterPhotos
      }))
    };
  }

  // ---------- RFI log ----------
  const rfiRows = useMemo(() => (rfis.data?.rfis ?? [])
    .filter((r) => r.status !== "draft" && r.status !== "void" && !r.isVoided && (rfiStatus === "all" || r.status === rfiStatus))
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0)), [rfis.data, rfiStatus]);

  function makeRfi(): Made | undefined {
    if (!rfiRows.length) return undefined;
    const rows: PdfRow[] = rfiRows.map((r) => ({
      number: r.number,
      subject: r.subject,
      status: `${t(`rfi.status.${r.status}` as TranslationKey)}${isRfiOverdue(r, today) ? ` · ${t("rfi.overdue")}` : ""}`,
      ball: r.status === "open" || r.status === "answered" ? r.ballInCourtName ?? "" : "—",
      due: r.dueDate ? fmtShortDate(r.dueDate) : "—",
      where: lines(r.discipline, r.location),
      created: lines(fmtShortDate(r.createdAt), r.createdByName)
    }));
    const subtitle = [countText("rep.pdf.rfis", rfiRows.length), t(`rep.rfiStatus.${rfiStatus}` as TranslationKey), fmtDate(today)].join(" · ");
    const columns: PdfColumn[] = [
      { key: "number", header: t("rfi.col.number"), width: 18 },
      { key: "subject", header: t("rfi.col.subject") },
      { key: "status", header: t("rfi.col.status"), width: 24 },
      { key: "ball", header: t("rfi.ballInCourt"), width: 30 },
      { key: "due", header: t("rfi.col.due"), width: 17 },
      { key: "where", header: `${t("rfi.discipline")} · ${t("rfi.location")}`, width: 30 },
      { key: "created", header: t("rfi.created"), width: 26 }
    ];
    return {
      spec: { title: t("rep.kind.rfi"), subtitle, orientation: "portrait", columns, sections: [{ rows }] },
      input: { kind: "rfi", title: t("rep.kind.rfi"), subtitle, filters: { status: rfiStatus }, rowCount: rfiRows.length },
      fileName: `${project.number}-rfi-log-${today}.pdf`,
      csv: rfiRows.map((r) => ({
        number: r.number, subject: r.subject, status: t(`rfi.status.${r.status}` as TranslationKey), ballInCourt: r.ballInCourtName ?? "", due: r.dueDate ?? "", overdue: isRfiOverdue(r, today) ? "yes" : "",
        discipline: r.discipline ?? "", location: r.location ?? "", created: String(r.createdAt ?? "").slice(0, 10), createdBy: r.createdByName ?? "", answered: r.answeredDate ?? "", closed: r.closedDate ?? "", replies: r.responseCount ?? 0
      }))
    };
  }

  // ---------- submittal register ----------
  const subItems = subs.data?.submittals ?? [];
  const subCompanies = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of subItems) if (s.responsibleCompanyId) m.set(s.responsibleCompanyId, s.responsibleCompanyName ?? "");
    return [...m.entries()].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  }, [subItems]);
  const subRows = useMemo(() => subItems
    .filter((s) => s.status !== "void" && !s.isVoided && (subView === "all" || (subView === "open" ? SUBMITTAL_OPEN.includes(s.status) : s.status === "closed")) && (!subCompany || s.responsibleCompanyId === subCompany))
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0)), [subItems, subView, subCompany]);

  function makeSubmittals(): Made | undefined {
    if (!subRows.length) return undefined;
    const view = (s: SubmittalRow) => t(`sub.view.${viewOf(s)}` as TranslationKey);
    const rows: PdfRow[] = subRows.map((s) => ({
      number: s.revision > 0 ? `${s.number}\nrev ${s.revision}` : s.number,
      title: lines(s.title, s.specSectionTitle),
      spec: s.specSection,
      type: t(`sub.type.${s.type}` as TranslationKey),
      company: lines(s.responsibleCompanyName, s.responsibleName),
      status: `${view(s)}${s.overdue ? ` · ${t("rfi.overdue")}` : ""}`,
      ball: SUBMITTAL_OPEN.includes(s.status) ? s.ballInCourtName ?? "" : "—",
      submitBy: s.submitByDate ? fmtShortDate(s.submitByDate) : "—",
      due: s.dueDate ? fmtShortDate(s.dueDate) : "—"
    }));
    const company = subCompanies.find((c) => c.value === subCompany);
    const subtitle = [countText("rep.pdf.submittals", subRows.length), t(`rep.subView.${subView}` as TranslationKey), company ? fmt(t("rep.pdf.filteredTo"), { company: company.label }) : "", fmtDate(today)].filter(Boolean).join(" · ");
    const columns: PdfColumn[] = [
      { key: "number", header: t("sub.col.number"), width: 20 },
      { key: "title", header: t("sub.col.title") },
      { key: "spec", header: t("sub.col.spec"), width: 20 },
      { key: "type", header: t("sub.col.type"), width: 24 },
      { key: "company", header: t("sub.col.company"), width: 34 },
      { key: "status", header: t("sub.col.status"), width: 30 },
      { key: "ball", header: t("rfi.ballInCourt"), width: 28 },
      { key: "submitBy", header: t("sub.col.submitBy"), width: 18 },
      { key: "due", header: t("sub.col.due"), width: 18 }
    ];
    return {
      spec: { title: t("rep.kind.submittal"), subtitle, orientation: "landscape", columns, sections: [{ rows }] },
      input: { kind: "submittal", title: company ? `${t("rep.kind.submittal")}: ${company.label}` : t("rep.kind.submittal"), subtitle, filters: { view: subView, company: subCompany }, companyId: subCompany || undefined, rowCount: subRows.length },
      fileName: `${project.number}-submittal-register-${today}.pdf`,
      csv: subRows.map((s) => ({
        number: s.number, revision: s.revision, title: s.title, specSection: s.specSection, specTitle: s.specSectionTitle ?? "", type: t(`sub.type.${s.type}` as TranslationKey), company: s.responsibleCompanyName ?? "",
        contact: s.responsibleName ?? "", status: view(s), ballInCourt: s.ballInCourtName ?? "", requiredOnSite: s.requiredOnSiteDate, submitBy: s.submitByDate, due: s.dueDate ?? "", overdue: s.overdue ? "yes" : "", decided: s.decidedAt ?? ""
      }))
    };
  }

  // ---------- daily log summary ----------
  const logDays = useMemo(() => (logs.data?.days ?? []).filter((d) => d.date <= today && (d.isWorkingDay || d.status !== "pending")), [logs.data, today]);

  function makeLogs(): Made | undefined {
    if (!logDays.length) return undefined;
    const state = (d: DayRow) => (d.status !== "pending" ? t(`dlog.day.${d.status}` as TranslationKey) : d.isWorkingDay ? t("dlog.day.missing") : t("dlog.day.off"));
    const weather = (d: DayRow) => (d.condition ? t(`dlog.cond.${d.condition}` as TranslationKey, d.condition) : "—");
    const rows: PdfRow[] = logDays.map((d) => ({
      date: `${fmtShortDate(d.date)} · ${new Date(`${d.date}T12:00:00Z`).toLocaleDateString(uiLocale(), { weekday: "short", timeZone: "UTC" })}`,
      status: state(d),
      weather: weather(d),
      workers: d.headcount == null ? "—" : String(d.headcount),
      corrections: d.corrections ? String(d.corrections) : "—"
    }));
    const subtitle = [countText("rep.pdf.days", logDays.length), monthLabel(month), fmtDate(today)].join(" · ");
    const columns: PdfColumn[] = [
      { key: "date", header: t("rep.pdf.date"), width: 40 },
      { key: "status", header: t("rfi.col.status"), width: 36 },
      { key: "weather", header: t("dlog.weather") },
      { key: "workers", header: t("dlog.workers"), width: 24, align: "right" },
      { key: "corrections", header: t("dlog.corrections"), width: 30, align: "right" }
    ];
    return {
      spec: { title: `${t("rep.kind.dailyLog")}: ${monthLabel(month)}`, subtitle, orientation: "portrait", columns, sections: [{ rows }] },
      input: { kind: "dailyLog", title: `${t("rep.kind.dailyLog")}: ${monthLabel(month)}`, subtitle, filters: { month }, rowCount: logDays.length },
      fileName: `${project.number}-daily-logs-${month}.pdf`,
      csv: logDays.map((d) => ({ date: d.date, status: state(d), workingDay: d.isWorkingDay ? "yes" : "no", weather: d.condition ? weather(d) : "", workers: d.headcount ?? "", corrections: d.corrections ?? 0 }))
    };
  }

  const makers: Record<ReportKind, (progress: (text: string) => void) => Promise<Made | undefined> | Made | undefined> = { punch: makePunch, rfi: makeRfi, submittal: makeSubmittals, dailyLog: makeLogs };

  async function build(kind: ReportKind) {
    if (busy) return;
    setBusy({ kind, text: t("rep.building") });
    try {
      const made = await makers[kind]((text) => setBusy({ kind, text }));
      if (!made) {
        toast(t("rep.nothing"), "warn");
        return;
      }
      setBusy({ kind, text: t("rep.building") });
      const logo = await logoFor(letterhead.logoUrl);
      const { blob, pages } = buildPdf({ ...made.spec, letterhead: { ...letterhead, logo }, builtLine, pageLabel: (n, total) => fmt(t("rep.pdf.page"), { n, total }) });
      setBusy({ kind, text: t("rep.uploading") });
      const report = await keepReport(pid, blob, made.fileName, { ...made.input, pages });
      addReport(report);
      toast(pages === 1 ? fmt(t("rep.builtOne"), { title: report.title }) : fmt(t("rep.built"), { title: report.title, pages }));
    } catch (error) {
      toast(refusalText(error, t("common.error")), "warn");
    } finally {
      setBusy(undefined);
    }
  }

  function exportCsv(kind: ReportKind) {
    void Promise.resolve(makers[kind](() => undefined)).then((made) => {
      if (!made || !made.csv.length) {
        toast(t("rep.nothing"), "warn");
        return;
      }
      downloadCsv(made.fileName.replace(/\.pdf$/, ".csv"), made.csv);
      toast(fmt(t("rep.csvDone"), { count: made.csv.length }));
    });
  }

  async function open(r: ReportRow) {
    if (opening) return;
    setOpening(r.ItemId);
    // The tab opens on the click itself (popup blockers), then gets the link.
    const tab = window.open("", "_blank");
    try {
      const url = await reportLink(pid, r.ItemId);
      if (tab) tab.location.href = url;
      else window.location.assign(url);
    } catch (error) {
      tab?.close();
      toast(refusalText(error, t("common.error")), "warn");
    } finally {
      setOpening("");
    }
  }

  function remove(r: ReportRow) {
    if (removing !== r.ItemId) {
      setRemoving(r.ItemId);
      return;
    }
    setRemoving("");
    action.mutate({ action: "remove", reportId: r.ItemId }, {
      onSuccess: () => toast(t("rep.removed")),
      onError: (error) => toast(refusalText(error, t("common.error")), "warn")
    });
  }

  const ready: Record<ReportKind, boolean> = {
    punch: Boolean(punch.data) && punchPhotosReady,
    rfi: Boolean(rfis.data),
    submittal: Boolean(subs.data),
    dailyLog: Boolean(logs.data) && logs.data?.month === month
  };
  const counts: Record<ReportKind, number> = { punch: punchRows.length, rfi: rfiRows.length, submittal: subRows.length, dailyLog: logDays.length };
  const whyNot = (kind: ReportKind) => (!data ? t("rep.loading") : !canBuild ? t("rep.buildArchived") : !ready[kind] ? (kind === "punch" && punch.data ? t("rep.photosWait") : t("rep.loading")) : counts[kind] === 0 ? t("rep.nothing") : undefined);

  const opened = openId ? data?.reports.find((r) => r.ItemId === openId) : undefined;
  const kinds: { kind: ReportKind; controls: React.ReactNode }[] = [
    {
      kind: "punch",
      controls: (
        <>
          <Select value={punchStatus} onChange={(v) => setPunchStatus(v as PunchStatusFilter)} options={(["active", "closed", "all"] as PunchStatusFilter[]).map((k) => ({ value: k, label: t(`rep.status.${k}` as TranslationKey) }))} />
          <Select value={punchCompany} onChange={setPunchCompany} placeholder={t("rep.filters.company")} options={punchCompanies} />
        </>
      )
    },
    {
      kind: "rfi",
      controls: <Select value={rfiStatus} onChange={(v) => setRfiStatus(v as RfiStatusFilter)} options={(["open", "answered", "closed", "all"] as RfiStatusFilter[]).map((k) => ({ value: k, label: t(`rep.rfiStatus.${k}` as TranslationKey) }))} />
    },
    {
      kind: "submittal",
      controls: (
        <>
          <Select value={subView} onChange={(v) => setSubView(v as SubViewFilter)} options={(["open", "closed", "all"] as SubViewFilter[]).map((k) => ({ value: k, label: t(`rep.subView.${k}` as TranslationKey) }))} />
          <Select value={subCompany} onChange={setSubCompany} placeholder={t("rep.filters.company")} options={subCompanies} />
        </>
      )
    },
    { kind: "dailyLog", controls: <input className="m-input" type="month" value={month} max={monthOf(today)} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label={t("rep.month")} /> }
  ];

  return (
    <div>
      <PageTitle title={t("rep.title")} subtitle={t("rep.subtitle")} />
      {list.error ? <div style={{ marginBottom: 12 }}><Note tone="danger">{refusalText(list.error, t("common.error"))}</Note></div> : null}
      {opened ? (
        <div style={{ marginBottom: 12 }}>
          <Note tone="good">
            <span className="m-reports-notice">
              <span>{fmt(t("rep.openedNotice"), { name: opened.createdByName, title: opened.title })} · {opened.subtitle}</span>
              <Button small icon={<ExternalLink size={13} />} onClick={() => open(opened)} disabled={Boolean(opening)}>{t("rep.open")}</Button>
            </span>
          </Note>
        </div>
      ) : null}

      <Panel title={<span className="m-row"><FileText size={16} /> {t("rep.pdfPanel")}</span>} actions={<span className="m-small m-muted">{t("rep.pdfHint")}</span>}>
        <div className="m-reports-list">
          {kinds.map(({ kind, controls }) => (
            <div key={kind} className={cx("m-reports-item", focusKind === kind && "m-reports-focus")}>
              <span className="m-reports-icon m-tone-red"><FileText size={18} /></span>
              <div className="m-reports-text">
                <b>{t(`rep.kind.${kind}` as TranslationKey)} {ready[kind] ? <Badge tone="gray">{counts[kind]}</Badge> : null}</b>
                <span className="m-small m-muted">{busy?.kind === kind ? <span className="m-reports-busy">{busy.text}</span> : t(`rep.kind.${kind}.desc` as TranslationKey)}</span>
              </div>
              <div className="m-reports-act">
                {controls}
                <Button small variant="secondary" icon={<FileSpreadsheet size={13} />} onClick={() => exportCsv(kind)} disabled={!ready[kind] || counts[kind] === 0} title={t("rep.csvHint")}>{t("coadmin.exportCsv")}</Button>
                <Button small icon={<FileText size={13} />} onClick={() => void build(kind)} disabled={Boolean(busy) || !canBuild || !ready[kind] || counts[kind] === 0} title={whyNot(kind)}>{busy?.kind === kind ? t("rep.building") : t("rep.build")}</Button>
              </div>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title={<span className="m-row"><Download size={16} /> {t("rep.list")}</span>} actions={<span className="m-small m-muted">{t("rep.listHint")}</span>} className="m-panel-flush">
        {!data ? (
          <div style={{ padding: 16 }} className="m-small m-muted">{t("common.loading")}…</div>
        ) : data.reports.length === 0 ? (
          <div style={{ padding: 16 }}><Empty icon={<FileText size={24} />} title={t("rep.listEmpty")}>{t("rep.listEmptyHint")}</Empty></div>
        ) : (
          <div className="m-table-wrap" style={{ border: 0, borderRadius: 0 }}>
            <table className="m-table m-reports-table">
              <thead><tr><th>{t("rep.col.report")}</th><th>{t("rep.col.built")}</th><th>{t("rep.col.size")}</th><th>{t("rep.col.sentTo")}</th><th /></tr></thead>
              <tbody>
                {data.reports.map((r) => (
                  <tr key={r.ItemId} ref={r.ItemId === openId ? highlighted : undefined} className={cx(r.ItemId === openId && "m-reports-row-hl")}>
                    <td><div className="m-reports-name"><b>{r.title}</b><span>{r.subtitle}</span></div></td>
                    <td className="m-small">{fmtDateTime(r.createdAt)}<br /><span className="m-muted">{r.createdByUserId === myUserId ? t("rep.you") : r.createdByName}</span></td>
                    <td className="m-small m-num">{fmt(t("rep.pagesSize"), { pages: r.pages, size: fileSizeText(r.sizeBytes) })}</td>
                    <td><div className="m-reports-sentto">{r.sentToNames || "—"}</div></td>
                    <td className="m-right">
                      <span className="m-reports-act">
                        <Button small variant="secondary" icon={<ExternalLink size={13} />} onClick={() => void open(r)} disabled={Boolean(opening)}>{opening === r.ItemId ? t("rep.opening") : t("rep.open")}</Button>
                        {data.can.send ? <Button small icon={<Send size={13} />} onClick={() => setSendFor(r)}>{t("rep.send")}</Button> : null}
                        {r.createdByUserId === myUserId || data.can.seesAll ? (
                          <Button small variant={removing === r.ItemId ? "danger" : "ghost"} icon={<Trash2 size={13} />} onClick={() => remove(r)} disabled={action.isPending}>{removing === r.ItemId ? t("rep.removeSure") : t("rep.remove")}</Button>
                        ) : null}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {sendFor && data ? (
        <SendDialog
          t={t}
          report={sendFor}
          people={data.people.filter((p) => mayReceive(p, sendFor))}
          busy={action.isPending}
          onClose={() => setSendFor(undefined)}
          onSend={(userIds, note) =>
            action.mutate({ action: "send", reportId: sendFor.ItemId, userIds, note: note || undefined }, {
              onSuccess: (res) => {
                toast(fmt(t("rep.sent"), { n: res.sentTo ?? userIds.length, emails: res.notified?.email ?? 0 }));
                setSendFor(undefined);
              },
              onError: (error) => toast(refusalText(error, t("common.error")), "warn")
            })}
        />
      ) : null}
      <Toasts items={toasts} />
    </div>
  );
}

function SendDialog({ t, report, people, busy, onClose, onSend }: { t: T; report: ReportRow; people: { userId: string; displayName: string; role: string; companyName: string }[]; busy: boolean; onClose: () => void; onSend: (userIds: string[], note: string) => void }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [note, setNote] = useState("");
  const toggle = (id: string, on: boolean) => setPicked((prev) => {
    const next = new Set(prev);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });
  const already = new Set(report.sentToUserIds);
  return (
    <Dialog
      title={fmt(t("rep.sendTitle"), { title: report.title })}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
          <Button icon={<Send size={14} />} disabled={picked.size === 0 || busy} onClick={() => onSend([...picked], note.trim())}>{fmt(t("rep.sendBtn"), { n: picked.size })}</Button>
        </>
      }
    >
      <div className="m-stack-v">
        <p className="m-small m-muted" style={{ margin: 0 }}>{report.subtitle}</p>
        {people.length === 0 ? <Note tone="warn">{t("rep.sendNobody")}</Note> : (
          <Field label={t("rep.sendWho")} hint={t("rep.sendRule")}>
            <div className="m-reports-people">
              {people.map((p) => (
                <span key={p.userId} className="m-reports-person">
                  <Checkbox checked={picked.has(p.userId)} onChange={(v) => toggle(p.userId, v)} label={<>{p.displayName} <small>· {p.companyName}{already.has(p.userId) ? ` · ${t("rep.sentBefore")}` : ""}</small></>} />
                </span>
              ))}
            </div>
          </Field>
        )}
        <Field label={t("rep.sendNote")}>
          <textarea className="m-input" rows={2} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder={t("rep.sendNotePh")} />
        </Field>
      </div>
    </Dialog>
  );
}

// ---------- helpers ----------
const tradeKey = (trades: readonly TradeCategory[], p: Pick<PunchRow, "trade">) => tradeOf(trades, p.trade)?.code ?? (p.trade ? `~${p.trade}` : "~~");
const isRfiOverdue = (r: RfiRow, today: string) => (r.status === "open" || r.status === "answered") && Boolean(r.dueDate) && String(r.dueDate) < today;
const fmtDateTime = (iso: string) => (iso ? new Date(iso).toLocaleString(uiLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
