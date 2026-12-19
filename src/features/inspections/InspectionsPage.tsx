// Inspections (Part 3, desktop): the list with counts by status, a new inspection from a Project
// settings template (or typed lines), and the detail where the PM or superintendent answers each
// line Pass / Fail / N/A (a Fail needs a note), then signs it off. A signed-off inspection with
// failed lines can be re-inspected once: a new inspection with only the failed lines.
// Answers are gathered for a moment and sent as one call, like the checklists (Checklist.tsx).
// Not here yet: photos on a line and Fail → punch item (Part 5), the phone screens (Part 4), PDF (Part 7).
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Ban, Camera, Check, ClipboardCheck, FileDown, ClipboardList, ListChecks, MessageSquarePlus, Minus, Pencil, Plus, RefreshCw, ShieldCheck, X } from "lucide-react";
import type { ReactNode } from "react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { Badge, Button, Dialog, Empty, Field, KeyValue, Kpi, Note, PageTitle, Panel, SearchInput, Select, Timeline, Toasts, cx, fmt, useToasts } from "../../shared/m/ui";
import type { ToastTone, Tone } from "../../shared/m/ui";
import { SkeletonPage } from "../../shared/m/Skeleton";
import { PlacePicker } from "../../shared/m/PlacePicker";
import { useProjects } from "../projects/projectsApi";
import type { ProjectRow } from "../projects/projectsApi";
import { fmtDate, fmtShortDate } from "../projects/ProjectsPage";
import { TradeChip } from "../punch/PunchPage";
import { INSPECTION_MAX_LINES, isHeading } from "../../lib/checklists";
import { uiLocale } from "../../lib/region";
import {
  INSP_NOTE_MAX, INSP_STATUSES, INSP_TITLE_MAX, addLinePhotos, linesToText, mayViewInspections, newRequestId, refusalText, sectionsOf, textToLines,
  inspCreateWhere, sendInspectionEdit, startInspection, useInspection, useInspectionAction, useInspectionCreates, useInspectionList, useInspectionOutbox,
  useLinePhotoQueue, useMakePunch, useOpenStarted
} from "./inspectionsApi";
import { useQueryClient } from "@tanstack/react-query";
import { OutboxNote, PendingCreates, SendingMark } from "../../shared/m/OutboxNote";
import type { Answer, InspCounts, InspDetail, InspLine, InspList, InspPhotos, InspPrevious, InspPunch, InspStatus, InspSummary, Inspection, LineResult } from "./inspectionsApi";
import type { QueueItem } from "../photos/photosApi";
import "./InspectionsPage.css";

type T = (key: TranslationKey, fallback?: string) => string;
type Nav = { onNavigate: (path: string) => void; params?: string[]; search?: string };
type Toast = (text: string, tone?: ToastTone) => void;

/** How long answers are gathered before they go to the server as one call. */
const GATHER_MS = 700;
/** Photos per line (functions/photos INSP_LINE_PHOTOS). */
const INSP_LINE_PHOTOS = 10;

export const statusKey = (s: InspStatus): TranslationKey => `insp.status.${s}` as TranslationKey;
export const statusTone = (s: InspStatus): Tone => (s === "open" ? "blue" : s === "signedOff" ? "green" : "gray");
export const resultKey = (r: LineResult): TranslationKey => `insp.result.${r}` as TranslationKey;
const fmtDateTime = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(uiLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const total = (c: InspCounts) => c.pass + c.fail + c.na + c.open;

export function InspectionsPage({ onNavigate, params = [], search }: Nav) {
  const { t } = useT();
  const { query, ws, project, myRole } = useProjects();
  if (query.isLoading || !ws) {
    if (query.error) return <Note tone="danger">{t("common.error")}: {(query.error as Error).message}</Note>;
    return <SkeletonPage kind="table" label={t("common.loading")} />;
  }
  if (!project) {
    return (
      <div>
        <PageTitle title={t("insp.title")} />
        <Panel><Empty icon={<ListChecks size={26} />} title={t("dir.noProject")}><Button small onClick={() => onNavigate("/projects")}>{t("prj.title")}</Button></Empty></Panel>
      </div>
    );
  }
  if (!mayViewInspections(myRole)) {
    return (
      <div>
        <PageTitle title={t("insp.title")} />
        <Panel><Empty icon={<ListChecks size={26} />} title={t("insp.notYourRole")} /></Panel>
      </div>
    );
  }
  const id = params[0];
  return id ? <InspectionDetailPage key={id} project={project} id={id} onNavigate={onNavigate} /> : <InspectionListPage project={project} onNavigate={onNavigate} search={search} />;
}

// ---------- progress bar ----------
export function Progress({ counts, t, wide }: { counts: InspCounts; t: T; wide?: boolean }) {
  const all = total(counts) || 1;
  const answered = counts.pass + counts.fail + counts.na;
  const seg = (n: number, cls: string, key: TranslationKey) => (n ? <i className={cls} style={{ width: `${(n / all) * 100}%` }} title={`${t(key)}: ${n}`} /> : null);
  return (
    <div className={cx("m-insp-progress", wide && "m-insp-progress-wide")}>
      <div className="m-insp-bar" aria-hidden>
        {seg(counts.pass, "m-insp-seg-pass", "insp.result.pass")}
        {seg(counts.fail, "m-insp-seg-fail", "insp.result.fail")}
        {seg(counts.na, "m-insp-seg-na", "insp.result.na")}
      </div>
      <span className="m-small m-muted">{fmt(t("insp.answeredOf"), { done: answered, total: total(counts) })}{counts.fail ? <> · <b className="m-insp-failtext">{fmt(t("insp.failedN"), { count: counts.fail })}</b></> : null}</span>
    </div>
  );
}

// ---------- the list ----------
function InspectionListPage({ project, onNavigate, search }: { project: ProjectRow } & Nav) {
  const { t } = useT();
  const { items: toasts, toast } = useToasts();
  const list = useInspectionList(project.ItemId);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState(() => new URLSearchParams(search).get("status") ?? "");
  const [company, setCompany] = useState("");
  const [showNew, setShowNew] = useState(false);
  // Inspections started a moment ago and still on their way to the server (A3); each opens by itself once it is made.
  const creating = useInspectionCreates(project.ItemId);
  useOpenStarted(project.ItemId, (id, number) => { toast(fmt(t("insp.fld.started"), { number })); onNavigate(`/inspections/${id}`); });

  useEffect(() => {
    if (new URLSearchParams(search).get("new") && list.data?.can.create) setShowNew(true);
  }, [search, list.data?.can.create]);

  if (list.isLoading) return <SkeletonPage kind="table" label={t("common.loading")} />;
  if (list.error || !list.data) return <div><PageTitle title={t("insp.title")} /><Note tone="danger">{refusalText(list.error, t("common.error"))}</Note></div>;
  const data = list.data;
  const all = data.inspections;
  const live = all.filter((i) => i.status !== "void");
  const companies = [...new Map(all.filter((i) => i.companyId).map((i) => [i.companyId, i.companyName])).entries()];
  const rows = all
    .filter((i) => (!status || i.status === status) && (!company || i.companyId === company))
    .filter((i) => !q.trim() || `${i.number} ${i.title} ${i.templateName} ${i.placePath} ${i.location} ${i.companyName}`.toLowerCase().includes(q.trim().toLowerCase()));
  const count = (s: InspStatus) => all.filter((i) => i.status === s).length;
  const toAnswer = live.filter((i) => i.status === "open").reduce((s, i) => s + i.counts.open, 0);
  const failed = live.reduce((s, i) => s + i.counts.fail, 0);
  const viewOnly = !data.can.create;

  return (
    <div>
      <PageTitle
        title={t("insp.title")}
        subtitle={t("insp.subtitle")}
        actions={<>
          {viewOnly ? <Badge tone="gray">{t("insp.badge.view")}</Badge> : null}
          {data.can.create ? <Button icon={<Plus size={15} />} onClick={() => setShowNew(true)}>{t("insp.new")}</Button> : null}
        </>}
      />

      <div className="m-kpis">
        <Kpi label={t("insp.status.open")} value={count("open")} hint={fmt(t("insp.kpi.toAnswer"), { count: toAnswer })} tone="blue" onClick={() => setStatus("open")} />
        <Kpi label={t("insp.status.signedOff")} value={count("signedOff")} hint={t("insp.kpi.signedOffHint")} tone="green" onClick={() => setStatus("signedOff")} />
        <Kpi label={t("insp.kpi.failed")} value={failed} hint={t("insp.kpi.failedHint")} tone={failed ? "red" : undefined} />
        {count("void") ? <Kpi label={t("insp.status.void")} value={count("void")} onClick={() => setStatus("void")} /> : null}
      </div>

      <div className="m-toolbar">
        <SearchInput value={q} onChange={setQ} placeholder={t("insp.search")} />
        <Select value={status} onChange={setStatus} placeholder={t("insp.filter.allStatuses")} options={INSP_STATUSES.filter((s) => s !== "void" || count("void")).map((s) => ({ value: s, label: t(statusKey(s)) }))} />
        {companies.length > 1 ? <Select value={company} onChange={setCompany} placeholder={t("insp.filter.allCompanies")} options={companies.map(([value, label]) => ({ value, label }))} /> : null}
        {status || company || q ? <Button small variant="ghost" icon={<X size={14} />} onClick={() => { setStatus(""); setCompany(""); setQ(""); }}>{t("insp.filter.clear")}</Button> : null}
      </div>

      <PendingCreates entries={creating} sub={inspCreateWhere} />
      {all.length === 0 ? (
        creating.length ? null :
        <Panel>
          <Empty icon={<ListChecks size={28} />} title={t("insp.empty.title")}>
            {data.can.create ? (data.templates.length ? t("insp.empty.text") : t("insp.empty.noTemplates")) : t("insp.empty.viewer")}
          </Empty>
        </Panel>
      ) : rows.length === 0 ? (
        <Panel><Empty title={t("insp.empty.filtered")} /></Panel>
      ) : (
        <div className="m-table-wrap">
          <table className="m-table">
            <thead><tr><th>{t("insp.col.number")}</th><th>{t("insp.col.title")}</th><th>{t("insp.col.company")}</th><th>{t("insp.col.progress")}</th><th>{t("insp.col.status")}</th><th>{t("insp.col.started")}</th><th>{t("insp.col.signedOff")}</th></tr></thead>
            <tbody>
              {rows.map((i) => (
                <tr key={i.id} className={cx("m-clickable", i.status === "void" && "m-insp-void")} onClick={() => onNavigate(`/inspections/${i.id}`)}>
                  <td className="m-mono m-strong">{i.number}</td>
                  <td>
                    <div className="m-strong">{i.title}</div>
                    <div className="m-muted m-small">{[whereOf(i), i.reInspectionOfNumber ? fmt(t("insp.reOf"), { number: i.reInspectionOfNumber }) : ""].filter(Boolean).join(" · ") || "—"}</div>
                  </td>
                  <td>{i.companyName || <span className="m-muted">—</span>}{i.trade ? <> <TradeChip trades={data.trades} value={i.trade} /></> : null}</td>
                  <td style={{ minWidth: 180 }}><Progress counts={i.counts} t={t} /></td>
                  <td>
                    <div className="m-row">
                      <Badge tone={statusTone(i.status)}>{t(statusKey(i.status))}</Badge>
                      {i.reInspectedByNumber ? <Badge tone="purple">{fmt(t("insp.reBy"), { number: i.reInspectedByNumber })}</Badge> : null}
                    </div>
                  </td>
                  <td><div>{fmtShortDate(i.createdAt)}</div><div className="m-muted m-small">{i.createdByName}</div></td>
                  <td>{i.signedOffAt ? <><div>{fmtShortDate(i.signedOffAt)}</div><div className="m-muted m-small">{i.signedOffByName}</div></> : <span className="m-muted">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showNew ? <InspectionDialog project={project} list={data} onClose={() => setShowNew(false)} onDone={() => setShowNew(false)} toast={toast} /> : null}
      <Toasts items={toasts} />
    </div>
  );
}

const whereOf = (i: Pick<InspSummary, "placePath" | "location" | "templateName">) => [i.placePath, i.location].filter(Boolean).join(" · ");

// ---------- new inspection / edit details ----------
function InspectionDialog({ project, list, existing, onClose, onDone }: { project: ProjectRow; list: InspList; existing?: Inspection; onClose: () => void; onDone: () => void; toast: Toast }) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const [requestId] = useState(newRequestId);
  const [templateId, setTemplateId] = useState(() => (existing ? existing.templateId : list.templates[0]?.id ?? ""));
  const [title, setTitle] = useState(existing?.title ?? "");
  const [placeCode, setPlaceCode] = useState(existing?.placeCode ?? "");
  const [location, setLocation] = useState(existing?.location ?? "");
  const [companyId, setCompanyId] = useState(existing?.companyId ?? "");
  const [trade, setTrade] = useState(existing?.trade ?? "");
  const [linesText, setLinesText] = useState("");
  const template = list.templates.find((tp) => tp.id === templateId);
  const typed = linesText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !isHeading(l));

  const err = existing
    ? (title.trim().length < 3 ? t("insp.err.title") : "")
    : !template && !typed.length ? t("insp.err.lines")
    : typed.length > INSPECTION_MAX_LINES ? fmt(t("insp.err.tooMany"), { max: INSPECTION_MAX_LINES })
    : !template && title.trim().length < 3 ? t("insp.err.title")
    : "";

  const pickCompany = (id: string) => {
    setCompanyId(id);
    const co = list.companies.find((c) => c.companyId === id);
    if (co?.tradeCode && !trade) setTrade(co.tradeCode);
  };

  const submit = () => {
    if (err) return;
    if (existing) {
      // Shown at once and sent in the background (A3). Only what changed goes.
      const next = { title: title.trim(), placeCode, location: location.trim(), companyId, trade };
      const changes = Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== (existing[k as keyof typeof next] ?? "")));
      if (Object.keys(changes).length) sendInspectionEdit(queryClient, project.ItemId, existing, changes);
      onDone();
      return;
    }
    // Started in the background (A3): the form closes at once, and the list opens the inspection when the server has made it.
    const company = list.companies.find((c) => c.companyId === companyId)?.companyName;
    startInspection(queryClient, project.ItemId, {
      clientRequestId: requestId,
      ...(template ? { templateId: template.id } : { lines: textToLines(linesText, []) }),
      title: title.trim() || undefined,
      placeCode: placeCode || undefined,
      location: location.trim() || undefined,
      companyId: companyId || undefined,
      trade: trade || undefined
    }, title.trim() || template?.name || t("insp.new"), [location.trim(), company].filter(Boolean).join(" · ") || undefined);
    onDone();
  };

  return (
    <Dialog
      size="lg"
      title={existing ? fmt(t("insp.editTitle"), { number: existing.number }) : t("insp.new")}
      onClose={onClose}
      footer={<>
        <span className="m-muted m-small" style={{ marginRight: "auto" }}>{err || (!existing ? fmt(t("insp.willHave"), { count: template ? template.lines : typed.length }) : "")}</span>
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button icon={existing ? <Check size={14} /> : <ClipboardList size={14} />} onClick={submit} disabled={!!err}>{existing ? t("common.save") : t("insp.start")}</Button>
      </>}
    >
      <div className="m-form">
        {!existing ? (
          <Field label={t("insp.field.template")} wide hint={list.templates.length ? t("insp.templateHint") : t("insp.noTemplatesHint")}>
            <Select value={templateId} onChange={setTemplateId} placeholder={t("insp.blank")} options={[{ value: "", label: t("insp.blank") }, ...list.templates.map((tp) => ({ value: tp.id, label: `${tp.name} · ${fmt(t("insp.linesN"), { count: tp.lines })}` }))]} />
          </Field>
        ) : null}
        <Field label={t("insp.col.title")} wide hint={!existing && template ? t("insp.titleHint") : undefined}>
          <input className="m-input" value={title} maxLength={INSP_TITLE_MAX} onChange={(e) => setTitle(e.target.value)} placeholder={template?.name ?? t("insp.titlePh")} />
        </Field>
        {list.places.length ? (
          <Field label={t("insp.field.place")}><PlacePicker places={list.places} value={placeCode} onChange={setPlaceCode} placeholder={t("common.placePh")} /></Field>
        ) : null}
        <Field label={t("insp.field.location")}><input className="m-input" value={location} maxLength={120} onChange={(e) => setLocation(e.target.value)} placeholder={t("insp.locationPh")} /></Field>
        <Field label={t("insp.col.company")} hint={t("insp.companyHint")}>
          <Select value={companyId} onChange={pickCompany} placeholder={t("insp.noCompany")} options={[{ value: "", label: t("insp.noCompany") }, ...list.companies.map((c) => ({ value: c.companyId, label: c.companyName }))]} />
        </Field>
        <Field label={t("insp.field.trade")}>
          <Select value={trade} onChange={setTrade} placeholder={t("insp.noTrade")} options={[{ value: "", label: t("insp.noTrade") }, ...list.trades.map((tr) => ({ value: tr.code, label: `${tr.code} · ${tr.name}` }))]} />
        </Field>
        {!existing && !template ? (
          <Field label={t("insp.field.lines")} wide hint={t("insp.linesHint")}>
            <textarea className="m-input" rows={10} value={linesText} onChange={(e) => setLinesText(e.target.value)} placeholder={t("pset.in.linesPh")} />
          </Field>
        ) : null}
      </div>
    </Dialog>
  );
}

// ---------- edit lines ----------
function LinesDialog({ project, insp, onClose, toast }: { project: ProjectRow; insp: Inspection; onClose: () => void; toast: Toast }) {
  const { t } = useT();
  const act = useInspectionAction(project.ItemId);
  const [text, setText] = useState(() => linesToText(insp.lines));
  const next = textToLines(text, insp.lines);
  const lost = insp.lines.filter((l) => l.result !== "open" && !next.some((n) => n.id === l.id)).length;
  const err = !next.length ? t("insp.err.lines") : next.length > INSPECTION_MAX_LINES ? fmt(t("insp.err.tooMany"), { max: INSPECTION_MAX_LINES }) : "";
  return (
    <Dialog
      size="lg"
      title={fmt(t("insp.linesTitle"), { number: insp.number })}
      onClose={onClose}
      footer={<>
        <span className="m-muted m-small" style={{ marginRight: "auto" }}>{err || fmt(t("insp.linesN"), { count: next.length })}</span>
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button icon={<Check size={14} />} disabled={!!err} busy={act.isPending} onClick={() => act.mutate({ action: "setLines", inspectionId: insp.id, lines: next }, {
          onSuccess: () => { toast(fmt(t("insp.saved"), { number: insp.number })); onClose(); },
          onError: (e) => toast(refusalText(e, t("common.error")), "warn")
        })}>{t("common.save")}</Button>
      </>}
    >
      <div className="m-stack-v">
        <p className="m-muted m-small" style={{ margin: 0 }}>{t("insp.linesEditHint")}</p>
        {lost ? <Note tone="warn">{fmt(t("insp.linesLost"), { count: lost })}</Note> : null}
        <textarea className="m-input m-insp-lines-text" rows={18} value={text} onChange={(e) => setText(e.target.value)} />
      </div>
    </Dialog>
  );
}

// ---------- one line ----------
/** What a line needs beyond its answer (Part 5): its photos and its punch item. */
export type LineExtras = {
  photos: InspPhotos;
  punch: InspPunch;
  /** Add and take off photos (open inspections, the people who run it). */
  canPhotos: boolean;
  /** Make a punch item from it when it failed. */
  canPunch: boolean;
  /** The photos still going up for this line. */
  queued: QueueItem[];
  onAddPhotos: (files: File[]) => void;
  onRemovePhoto: (photoId: string) => void;
  /** Photos being taken off right now (shown dimmed, × disabled). */
  removing: string[];
  /** Opens the form; the parent shows PunchForm for the line it names. */
  onMakePunch: () => void;
  openPunch: (itemId: string) => void;
  /** The form, when it is open on this line. */
  punchForm?: ReactNode;
  /** On a re-inspection: what this line said when it failed last time. */
  previous?: InspPrevious[string];
};

export function LineRow({ line, can, onAnswer, t, extra }: { line: InspLine; can: boolean; onAnswer: (a: Answer) => void; t: T; extra?: LineExtras }) {
  const [noteOpen, setNoteOpen] = useState(false);
  const [draft, setDraft] = useState(line.note);
  const [failing, setFailing] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!noteOpen) setDraft(line.note); }, [line.note, noteOpen]);

  const choose = (r: LineResult) => {
    if (!can) return;
    if (r === line.result) { onAnswer({ lineId: line.id, result: "open" }); return; }
    if (r === "fail" && !line.note.trim()) { setFailing(true); setNoteOpen(true); return; }
    onAnswer({ lineId: line.id, result: r });
  };
  const saveNote = () => {
    const note = draft.trim();
    if ((failing || line.result === "fail") && !note) return;
    onAnswer({ lineId: line.id, ...(failing ? { result: "fail" as LineResult } : {}), note });
    setFailing(false);
    setNoteOpen(false);
  };
  const cancel = () => { setFailing(false); setNoteOpen(false); setDraft(line.note); };
  const needsNote = (failing || line.result === "fail") && !draft.trim();
  const photoIds = line.photoIds.filter((id) => extra?.photos[id]);
  const queued = extra?.queued ?? [];
  const punch = line.punchItemId ? extra?.punch[line.punchItemId] : undefined;
  const room = INSP_LINE_PHOTOS - line.photoIds.length - queued.length;

  return (
    <li className={cx("m-insp-line", `m-insp-line-${failing ? "fail" : line.result}`)}>
      <div className="m-insp-line-main">
        <div className="m-insp-line-text">
          <span>{line.text}</span>
          {line.answeredByName && line.result !== "open" ? <span className="m-muted m-small">{line.answeredByName} · {fmtDateTime(line.answeredAt)}</span> : null}
          {extra?.previous ? <LastTime prev={extra.previous} punch={extra.punch} openPunch={extra.openPunch} t={t} /> : null}
        </div>
        {can ? (
          <div className={cx("m-insp-choices", extra?.canPhotos && "m-insp-choices-photo")} role="group" aria-label={line.text}>
            {(["pass", "fail", "na"] as LineResult[]).map((r) => (
              <button key={r} type="button" className={cx("m-insp-choice", `m-insp-choice-${r}`, (line.result === r || (failing && r === "fail")) && "m-insp-choice-on")} aria-pressed={line.result === r} onClick={() => choose(r)}>
                {r === "pass" ? <Check size={14} /> : r === "fail" ? <X size={14} /> : <Minus size={14} />}{t(resultKey(r))}
              </button>
            ))}
            <button type="button" className={cx("m-insp-choice", "m-insp-notebtn", (noteOpen || line.note) && "m-insp-notebtn-has")} title={line.note ? t("insp.editNote") : t("insp.addNote")} aria-label={line.note ? t("insp.editNote") : t("insp.addNote")} onClick={() => setNoteOpen(true)}>
              <MessageSquarePlus size={14} />
            </button>
            {extra?.canPhotos ? (
              <button type="button" className={cx("m-insp-choice", "m-insp-notebtn", (photoIds.length > 0 || queued.length > 0) && "m-insp-notebtn-has")} title={t("insp.addPhoto")} aria-label={t("insp.addPhoto")} disabled={room <= 0} onClick={() => fileInput.current?.click()}>
                <Camera size={14} />
              </button>
            ) : null}
          </div>
        ) : (
          <Badge tone={line.result === "pass" ? "green" : line.result === "fail" ? "red" : "gray"}>{t(resultKey(line.result))}</Badge>
        )}
      </div>
      {extra?.canPhotos ? (
        <input ref={fileInput} type="file" accept="image/*" multiple hidden onChange={(e) => {
          const files = [...(e.target.files ?? [])].slice(0, Math.max(0, room));
          e.target.value = "";
          if (files.length) extra.onAddPhotos(files);
        }} />
      ) : null}
      {noteOpen ? (
        <div className="m-insp-note-edit">
          <textarea className="m-input" rows={2} autoFocus maxLength={INSP_NOTE_MAX} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={failing || line.result === "fail" ? t("insp.failNotePh") : t("insp.notePh")}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) saveNote(); if (e.key === "Escape") { e.preventDefault(); cancel(); } }} />
          <div className="m-row">
            <Button small variant={failing ? "danger" : "primary"} disabled={needsNote} onClick={saveNote} title={needsNote ? t("insp.failNeedsNote") : undefined}>{failing ? t("insp.saveFail") : t("insp.saveNote")}</Button>
            <Button small variant="ghost" onClick={cancel}>{t("common.cancel")}</Button>
            {needsNote ? <span className="m-small m-insp-failtext">{t("insp.failNeedsNote")}</span> : null}
          </div>
        </div>
      ) : line.note ? (
        <div className="m-insp-note">
          <span>{line.note}</span>
        </div>
      ) : null}
      {photoIds.length || queued.length ? (
        <div className="m-insp-photos">
          {photoIds.map((id) => (
            <span key={id} className={cx("m-insp-photo", extra?.removing.includes(id) && "m-insp-photo-going")} aria-busy={extra?.removing.includes(id) || undefined}>
              <a href={extra?.photos[id]?.preview || extra?.photos[id]?.thumb} target="_blank" rel="noreferrer" title={t("insp.openPhoto")}>
                <img src={extra?.photos[id]?.thumb || extra?.photos[id]?.preview} alt="" loading="lazy" />
              </a>
              {extra?.canPhotos ? <button type="button" className="m-insp-photo-x" aria-label={t("insp.removePhoto")} title={t("insp.removePhoto")} disabled={extra.removing.includes(id)} onClick={() => extra.onRemovePhoto(id)}><X size={12} /></button> : null}
            </span>
          ))}
          {queued.map((q) => (
            <span key={q.id} className={cx("m-insp-photo", "m-insp-photo-up", q.state === "failed" && "m-insp-photo-failed")} title={q.state === "failed" ? q.error : q.state === "done" ? t("insp.photoSaved") : t("insp.photoUploading")}>
              {q.localUrl ? <img src={q.localUrl} alt="" /> : <Camera size={16} />}
              <i>{q.state === "failed" ? "!" : q.state === "done" ? <Check size={12} /> : `${Math.round(q.progress * 100)}%`}</i>
            </span>
          ))}
        </div>
      ) : null}
      {line.result === "fail" && !failing && extra ? (
        punch ? (
          <button type="button" className="m-insp-punch" onClick={() => extra.openPunch(line.punchItemId)}>
            <ClipboardCheck size={14} /> {fmt(t("insp.punchMade"), { number: punch.number })} <Badge tone={punch.status === "closed" ? "green" : punch.status === "void" ? "gray" : "amber"}>{t(`punch.status.${punch.status}` as TranslationKey, punch.status)}</Badge>
          </button>
        ) : extra.punchForm ? extra.punchForm
          : extra.canPunch && !line.punchItemId ? (
          <button type="button" className="m-link m-small m-insp-makepunch" onClick={extra.onMakePunch}><ClipboardCheck size={14} /> {t("insp.makePunch")}</button>
        ) : null
      ) : null}
    </li>
  );
}

/** On a re-inspection: "Failed last time: <note> · PI-012 Ready for review". */
function LastTime({ prev, punch, openPunch, t }: { prev: InspPrevious[string]; punch: InspPunch; openPunch: (itemId: string) => void; t: T }) {
  const item = prev.punchItemId ? punch[prev.punchItemId] : undefined;
  return (
    <span className="m-insp-last m-small">
      <b>{t("insp.lastTime")}</b> {prev.note ? <span>“{prev.note}”</span> : null}
      {item ? (
        <button type="button" className="m-insp-last-pi" onClick={() => openPunch(prev.punchItemId)}>
          <ClipboardCheck size={12} /> {item.number} <Badge tone={item.status === "closed" ? "green" : item.status === "readyForReview" ? "blue" : item.status === "void" ? "gray" : "amber"}>{t(`punch.status.${item.status}` as TranslationKey, item.status)}</Badge>
        </button>
      ) : <span className="m-muted"> · {t("insp.lastTimeNoPunch")}</span>}
    </span>
  );
}

/**
 * The PDF (Part 7), desktop and phone alike: built in the browser on the company's letterhead and
 * downloaded. `busy` is the progress text while it is made. Photo links last an hour, so an older
 * read of the inspection is read again first.
 */
export function useInspectionPdf(projectId: string, detail: { data?: InspDetail; dataUpdatedAt: number; refetch: () => Promise<{ data?: InspDetail }> }, toast: (text: string, tone?: ToastTone) => void, t: T) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async () => {
    if (busy || !detail.data) return;
    setBusy(t("insp.pdf.preparing"));
    try {
      const d = Date.now() - detail.dataUpdatedAt > 50 * 60_000 ? (await detail.refetch()).data ?? detail.data : detail.data;
      const { downloadInspectionPdf } = await import("./inspectionPdf");
      const r = await downloadInspectionPdf({ projectId, d, t, progress: setBusy });
      toast(fmt(t("insp.pdf.done"), { file: r.fileName }));
    } catch (e) {
      toast(refusalText(e, t("insp.pdf.failed")), "warn");
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}

/** The short form under a failed line: what's wrong, for which company, where (when the inspection doesn't say). */
export function PunchForm({ line, companies, defaultCompanyId, needsLocation, busy, onCancel, onSave, t }: {
  line: InspLine; companies: { companyId: string; companyName: string }[]; defaultCompanyId: string; needsLocation: boolean; busy: boolean;
  onCancel: () => void; onSave: (v: { title: string; assigneeCompanyId: string; location: string }) => void; t: T;
}) {
  const [title, setTitle] = useState(line.text.slice(0, 140));
  const [company, setCompany] = useState(defaultCompanyId || companies[0]?.companyId || "");
  const [location, setLocation] = useState("");
  const err = title.trim().length < 3 ? t("insp.punchTitleShort") : !company ? t("insp.punchNeedsCompany") : needsLocation && !location.trim() ? t("insp.punchNeedsWhere") : "";
  return (
    <div className="m-insp-punchform">
      <b className="m-small">{t("insp.makePunch")}</b>
      <input className="m-input" value={title} maxLength={140} onChange={(e) => setTitle(e.target.value)} aria-label={t("insp.punchTitle")} placeholder={t("insp.punchTitle")} />
      {companies.length ? (
        <Select value={company} onChange={setCompany} placeholder={t("insp.punchCompany")} options={companies.map((c) => ({ value: c.companyId, label: c.companyName }))} />
      ) : <Note tone="warn">{t("insp.punchNoCompanies")}</Note>}
      {needsLocation ? <input className="m-input" value={location} maxLength={120} onChange={(e) => setLocation(e.target.value)} placeholder={t("insp.punchWherePh")} aria-label={t("insp.field.location")} /> : null}
      <p className="m-muted m-small" style={{ margin: 0 }}>{line.photoIds.length ? t("insp.punchPhotosMove") : t("insp.punchNoPhotos")}</p>
      <div className="m-row">
        <Button small icon={<ClipboardCheck size={14} />} disabled={!!err} busy={busy} title={err || undefined} onClick={() => onSave({ title: title.trim(), assigneeCompanyId: company, location: location.trim() })}>{busy ? t("insp.punchSaving") : t("insp.punchCreate")}</Button>
        <Button small variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
        {err ? <span className="m-small m-muted">{err}</span> : null}
      </div>
    </div>
  );
}

/**
 * Everything a detail screen needs for Part 5 (desktop and phone alike): the photo queue for this
 * inspection, taking a photo off, and the punch form, open on one line at a time.
 */
export function useLineExtras({ projectId, d, updatedAt, companies, toast, t, openPunch }: {
  projectId: string; d?: InspDetail; updatedAt: number; companies: { companyId: string; companyName: string }[]; toast: (text: string, tone?: ToastTone) => void; t: T; openPunch: (itemId: string) => void;
}) {
  const inspectionId = d?.inspection.id ?? "";
  const queue = useLinePhotoQueue(projectId, inspectionId, updatedAt);
  const act = useInspectionAction(projectId);
  const make = useMakePunch(projectId, inspectionId);
  const [formFor, setFormFor] = useState<string | null>(null);
  const [requestId, setRequestId] = useState(newRequestId);
  const [removing, setRemoving] = useState<string[]>([]);
  return (line: InspLine): LineExtras | undefined => {
    if (!d) return undefined;
    const insp = d.inspection;
    return {
      photos: d.photos ?? {},
      punch: d.punch ?? {},
      previous: d.previous?.[line.id],
      canPhotos: Boolean(d.can.photos),
      // Only once the server has the Fail: the answer is still on its way for a few seconds, and
      // punch create refuses a line that isn't failed yet.
      canPunch: Boolean(d.can.punch) && insp.lines.some((l) => l.id === line.id && l.result === "fail"),
      queued: queue.get(line.id) ?? [],
      onAddPhotos: (files) => addLinePhotos(projectId, insp.id, line.id, files, insp.placePath || insp.location),
      removing,
      onRemovePhoto: (photoId) => {
        setRemoving((r) => [...r, photoId]);
        // mutateAsync: mutate's own callbacks only run for the latest call, and two can overlap.
        act.mutateAsync({ action: "removePhoto", inspectionId: insp.id, lineId: line.id, photoId })
          .catch((e: unknown) => toast(refusalText(e, t("common.error")), "warn"))
          .finally(() => setRemoving((r) => r.filter((x) => x !== photoId)));
      },
      onMakePunch: () => setFormFor(line.id),
      openPunch,
      punchForm: formFor === line.id ? (
        <PunchForm line={line} companies={companies} defaultCompanyId={insp.companyId} needsLocation={!insp.placeCode && !insp.location} busy={make.isPending} t={t}
          onCancel={() => setFormFor(null)}
          onSave={(v) => make.mutate({ clientRequestId: requestId, lineId: line.id, ...v }, {
            onSuccess: (r) => { toast(fmt(t("insp.punchDone"), { number: r.item.number, company: r.item.assigneeCompanyName ?? "" })); setFormFor(null); setRequestId(newRequestId()); },
            onError: (e) => toast(refusalText(e, t("common.error")), "warn")
          })} />
      ) : undefined
    };
  };
}
/**
 * Answers gathered for GATHER_MS, then sent as one call (as Checklist.tsx does). `shown` is the
 * lines with the answers not saved yet laid over them; `busy` is true while any are waiting or going.
 * Whatever is still waiting goes out when the screen closes.
 */
export function useAnswerQueue(projectId: string, inspectionId: string, lines: InspLine[] | undefined, warn: (text: string) => void, fallback: string) {
  const answerAct = useInspectionAction(projectId);
  const [pending, setPending] = useState<Record<string, Answer>>({});
  const queued = useRef<Record<string, Answer>>({});
  const sending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushRef = useRef<() => void>(() => undefined);
  flushRef.current = () => {
    clearTimeout(timer.current);
    if (sending.current) return;
    const batch = queued.current;
    const answers = Object.values(batch);
    if (!answers.length) return;
    queued.current = {};
    sending.current = true;
    answerAct.mutateAsync({ action: "answer", inspectionId, answers })
      .catch((e) => warn(refusalText(e, fallback)))
      .finally(() => {
        sending.current = false;
        setPending((p) => {
          const next = { ...p };
          for (const a of answers) if (next[a.lineId] === batch[a.lineId] && !queued.current[a.lineId]) delete next[a.lineId];
          return next;
        });
        if (Object.keys(queued.current).length) flushRef.current();
      });
  };
  useEffect(() => () => flushRef.current(), []);
  const queue = (a: Answer) => {
    const merged = { ...(queued.current[a.lineId] ?? {}), ...a };
    queued.current = { ...queued.current, [a.lineId]: merged };
    setPending((p) => ({ ...p, [a.lineId]: merged }));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => flushRef.current(), GATHER_MS);
  };
  const shown = useMemo(() => (lines ?? []).map((l) => {
    const p = pending[l.id];
    return p ? { ...l, ...(p.result !== undefined ? { result: p.result } : {}), ...(p.note !== undefined ? { note: p.note } : {}) } : l;
  }), [lines, pending]);
  return { queue, shown, busy: Object.keys(pending).length > 0 || answerAct.isPending };
}

/** Counts of the lines as shown (with answers not saved yet). */
export const countsOfLines = (lines: InspLine[]): InspCounts => ({
  pass: lines.filter((l) => l.result === "pass").length,
  fail: lines.filter((l) => l.result === "fail").length,
  na: lines.filter((l) => l.result === "na").length,
  open: lines.filter((l) => l.result === "open").length
});

// ---------- the detail ----------
function InspectionDetailPage({ project, id, onNavigate }: { project: ProjectRow; id: string } & Nav) {
  const { t } = useT();
  const { items: toasts, toast } = useToasts();
  const detail = useInspection(project.ItemId, id);
  const list = useInspectionList(project.ItemId);
  const act = useInspectionAction(project.ItemId);
  // A change of the details still on its way to the server (A3).
  const pendingHere = useInspectionOutbox(project.ItemId, id);
  const [dialog, setDialog] = useState<"edit" | "lines" | "void" | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [signNote, setSignNote] = useState("");

  const extrasFor = useLineExtras({ projectId: project.ItemId, d: detail.data, updatedAt: detail.dataUpdatedAt, companies: list.data?.companies ?? [], toast, t, openPunch: (itemId) => onNavigate(`/punch/${itemId}`) });
  const pdf = useInspectionPdf(project.ItemId, detail, toast, t);
  const { queue, shown, busy: answering } = useAnswerQueue(project.ItemId, id, detail.data?.inspection.lines, (text) => toast(text, "warn"), t("common.error"));

  if (detail.isLoading) return <SkeletonPage kind="detail" label={t("common.loading")} />;
  if (detail.error || !detail.data) {
    return (
      <div>
        <button className="m-co-back" onClick={() => onNavigate("/inspections")}><ArrowLeft size={14} /> {t("insp.title")}</button>
        <Panel><Empty title={refusalText(detail.error, t("insp.notFound"))}><Button variant="secondary" onClick={() => onNavigate("/inspections")}>{t("insp.backToList")}</Button></Empty></Panel>
      </div>
    );
  }
  const d: InspDetail = detail.data;
  const insp = d.inspection;
  const can = d.can;
  const busy = answering;
  const counts = countsOfLines(shown);
  const going = (action: string) => act.isPending && act.variables?.action === action;
  const run = (body: Parameters<typeof act.mutate>[0], done?: (x: InspDetail) => void) =>
    act.mutate(body, { onSuccess: (x) => done?.(x), onError: (e) => toast(refusalText(e, t("common.error")), "warn") });
  const answerAll = (r: LineResult, lines: InspLine[]) => { for (const l of lines) if (l.result === "open") queue({ lineId: l.id, result: r }); };

  const timeline = d.history.map((h) => ({
    who: h.actorName || undefined,
    when: fmtDateTime(h.at),
    title: h.summary || h.action,
    body: h.reason ? `“${h.reason}”` : undefined,
    tone: (h.action === "signedOff" ? "green" : h.action === "voided" ? "gray" : h.action === "created" ? "blue" : h.action === "reInspected" ? "purple" : "amber") as Tone
  }));
  const where = whereOf(insp);

  return (
    <div>
      <div className="m-co-head">
        <div>
          <button className="m-co-back" onClick={() => onNavigate("/inspections")}><ArrowLeft size={14} /> {t("insp.title")}</button>
          <h1><span className="m-mono" style={{ fontSize: 20 }}>{insp.number}</span> {insp.title} <Badge tone={statusTone(insp.status)}>{t(statusKey(insp.status))}</Badge> <SendingMark entries={pendingHere} /></h1>
          <div className="m-muted">
            {[insp.templateName ? fmt(t("insp.fromTemplate"), { name: insp.templateName }) : t("insp.typedLines"), where, insp.companyName].filter(Boolean).join(" · ")}
          </div>
        </div>
        <div className="m-actions">
          <Button variant="secondary" icon={<FileDown size={14} />} disabled={Boolean(pdf.busy)} onClick={() => void pdf.run()} title={t("insp.pdf.hint")}>{pdf.busy ?? t("insp.pdf.button")}</Button>
          {can.edit ? <Button variant="secondary" icon={<Pencil size={14} />} onClick={() => setDialog("edit")} disabled={!list.data}>{t("insp.editDetails")}</Button> : null}
          {can.editLines ? <Button variant="secondary" icon={<ListChecks size={14} />} onClick={() => setDialog("lines")} disabled={busy}>{t("insp.editLines")}</Button> : null}
          {can.reInspect ? <Button icon={<RefreshCw size={15} />} disabled={act.isPending} busy={going("reInspect")} onClick={() => run({ action: "reInspect", inspectionId: insp.id, clientRequestId: newRequestId() }, (x) => { toast(fmt(t("insp.reStarted"), { number: x.inspection.number })); onNavigate(`/inspections/${x.inspection.id}`); })}>{fmt(t("insp.reInspect"), { count: insp.counts.fail })}</Button> : null}
          {can.void ? <Button variant="ghost" icon={<Ban size={15} />} onClick={() => setDialog("void")}>{t("insp.void")}</Button> : null}
        </div>
      </div>

      {insp.reInspectionOf ? <Note tone="info">{t("insp.isReOf")} <button className="m-link" onClick={() => onNavigate(`/inspections/${insp.reInspectionOf}`)}>{insp.reInspectionOfNumber}</button></Note> : null}
      {insp.reInspectedById ? <Note tone="info">{t("insp.wasReIn")} <button className="m-link" onClick={() => onNavigate(`/inspections/${insp.reInspectedById}`)}>{insp.reInspectedByNumber}</button></Note> : null}
      {insp.status === "void" ? <Note tone="warn"><b>{t("insp.voided")}</b>{insp.voidReason ? `: ${insp.voidReason}` : ""}</Note> : null}
      <OutboxNote entries={pendingHere} />

      <div className="m-grid m-grid-main">
        <div>
          <Panel
            title={<span className="m-row">{t("insp.lines")} <span className="m-muted m-small">{busy ? t("insp.saving") : ""}</span></span>}
            actions={<Progress counts={counts} t={t} wide />}
            className="m-panel-flush"
          >
            {can.answer && counts.open ? <p className="m-muted m-small m-insp-tip">{t("insp.answerTip")}</p> : null}
            {sectionsOf(shown).map((s, i) => (
              <section key={`${s.section}-${i}`} className="m-insp-section">
                {s.section || can.answer ? (
                  <header>
                    <h3>{s.section || t("insp.noSection")}</h3>
                    <span className="m-muted m-small">{fmt(t("insp.answeredOf"), { done: s.lines.filter((l) => l.result !== "open").length, total: s.lines.length })}</span>
                    {can.answer && s.lines.some((l) => l.result === "open") ? (
                      <span className="m-insp-all">
                        <button type="button" className="m-link m-small" onClick={() => answerAll("pass", s.lines)}>{t("insp.allPass")}</button>
                        <button type="button" className="m-link m-small" onClick={() => answerAll("na", s.lines)}>{t("insp.allNa")}</button>
                      </span>
                    ) : null}
                  </header>
                ) : null}
                <ol className="m-insp-lines">
                  {s.lines.map((l) => <LineRow key={l.id} line={l} can={can.answer} onAnswer={queue} t={t} extra={extrasFor(l)} />)}
                </ol>
              </section>
            ))}
          </Panel>
        </div>

        <div>
          <Panel title={t("insp.signOff")}>
            {insp.status === "signedOff" ? (
              <div className="m-stack-v">
                <Note tone={insp.counts.fail ? "warn" : "good"}>
                  {fmt(t("insp.signedOffBy"), { who: insp.signedOffByName, date: fmtDate(insp.signedOffAt) })} {insp.counts.fail ? fmt(t("insp.outcomeFail"), { count: insp.counts.fail }) : t("insp.outcomePass")}
                </Note>
                {insp.signOffNote ? <p className="m-insp-signnote">{insp.signOffNote}</p> : null}
                {insp.counts.fail && !insp.reInspectedById && !can.reInspect ? <p className="m-muted m-small" style={{ margin: 0 }}>{t("insp.reWaiting")}</p> : null}
              </div>
            ) : insp.status === "void" ? (
              <p className="m-muted m-small" style={{ margin: 0 }}>{t("insp.voidNoSign")}</p>
            ) : can.answer ? (
              <div className="m-stack-v">
                {counts.open ? <Note tone="info">{fmt(t("insp.stillOpen"), { count: counts.open })}</Note> : <Note tone={counts.fail ? "warn" : "good"}>{counts.fail ? fmt(t("insp.readyFail"), { count: counts.fail }) : t("insp.readyPass")}</Note>}
                <Field label={t("insp.signNote")}><textarea className="m-input" rows={3} maxLength={INSP_NOTE_MAX} value={signNote} onChange={(e) => setSignNote(e.target.value)} placeholder={t("insp.signNotePh")} /></Field>
                <Button variant="success" icon={<ShieldCheck size={15} />} disabled={counts.open > 0 || busy || act.isPending} busy={going("signOff")} title={counts.open ? fmt(t("insp.stillOpen"), { count: counts.open }) : undefined}
                  onClick={() => run({ action: "signOff", inspectionId: insp.id, note: signNote.trim() }, (x) => { toast(fmt(t("insp.signedToast"), { number: x.inspection.number })); setSignNote(""); })}>{t("insp.signOffBtn")}</Button>
                <p className="m-muted m-small" style={{ margin: 0 }}>{t("insp.signLocks")}</p>
              </div>
            ) : (
              <p className="m-muted m-small" style={{ margin: 0 }}>{t("insp.notSignedYet")}</p>
            )}
          </Panel>

          <Panel title={t("insp.details")}>
            <KeyValue items={[
              [t("insp.field.template"), insp.templateName || t("insp.typedLines")],
              [t("insp.field.place"), insp.placePath || "—"],
              [t("insp.field.location"), insp.location || "—"],
              [t("insp.col.company"), insp.companyName || "—"],
              [t("insp.field.trade"), insp.trade ? <TradeChip key="tr" trades={list.data?.trades ?? []} value={insp.trade} withName /> : "—"],
              [t("insp.col.started"), <span key="c">{fmtDate(insp.createdAt)} · {insp.createdByName}</span>]
            ]} />
          </Panel>

          {timeline.length ? <Panel title={t("insp.history")}><Timeline items={timeline} /></Panel> : null}
        </div>
      </div>

      {dialog === "edit" && list.data ? <InspectionDialog project={project} list={list.data} existing={insp} onClose={() => setDialog(null)} onDone={() => setDialog(null)} toast={toast} /> : null}
      {dialog === "lines" ? <LinesDialog project={project} insp={insp} onClose={() => setDialog(null)} toast={toast} /> : null}
      {dialog === "void" ? (
        <Dialog title={fmt(t("insp.voidTitle"), { number: insp.number })} size="sm" onClose={() => setDialog(null)} footer={<>
          <Button variant="secondary" onClick={() => setDialog(null)}>{t("common.cancel")}</Button>
          <Button variant="danger" icon={<Ban size={14} />} disabled={act.isPending || voidReason.trim().length < 3} busy={going("void")} onClick={() => run({ action: "void", inspectionId: insp.id, reason: voidReason.trim() }, () => { toast(fmt(t("insp.voidedToast"), { number: insp.number }), "warn"); setDialog(null); })}>{t("insp.void")}</Button>
        </>}>
          <div className="m-stack-v">
            <p style={{ margin: 0 }}>{t("insp.voidText")}</p>
            <Field label={t("insp.voidReason")} wide><textarea className="m-input" rows={2} autoFocus maxLength={500} value={voidReason} onChange={(e) => setVoidReason(e.target.value)} /></Field>
          </div>
        </Dialog>
      ) : null}
      <Toasts items={toasts} />
    </div>
  );
}
