// Field app, part 4: the Log tab and one company's crew (FieldPage.tsx is the shell). Today's log
// on the daily-logs Function, with the same rules as the desktop page:
// - the superintendent and the PM start the day, fill in every company's crew, speak the log
//   (the desktop's VoiceLogDialog), remind a subcontractor who hasn't added a crew, and submit;
// - a subcontractor sees the day's header and their own company's crew, and adds it on the day;
// - photos go up through the app's photo queue, linked to the log.
// The rest of the log is shown read-only here (what was said by voice can be checked on the
// phone); editing those cards, other days and PM corrections stay on the full site.
import { AlertTriangle, BellRing, Camera, CheckCircle2, ChevronRight, HardHat, Loader2, Lock, Mic, Minus, Monitor, Plus, Send, Trash2 } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { isWeekend } from "../../lib/workdays";
import { Badge, CompanyChip, Empty, Note, colorFor, cx, fmt } from "../../shared/m/ui";
import { SkCardList } from "../../shared/m/Skeleton";
import { PlacePicker, placeLabel } from "../../shared/m/PlacePicker";
import { placesOfProject } from "../projects/projectsApi";
import { photoRefusal } from "../photos/photosApi";
import { addLogPhotos, refusalText, sendLog, totalsOf, unansweredLines, useLogAction, useLogDay, useLogOutbox, useLogPhotoQueue } from "../dailyLogs/dailyLogsApi";
import { useQueryClient } from "@tanstack/react-query";
import { OutboxNote, SendingMark } from "../../shared/m/OutboxNote";
import type { Crew, CrewCompany, LogDetail, LogView, ManpowerRow, RowSectionKey } from "../dailyLogs/dailyLogsApi";
import { COND_ICON, REMIND_EVERY_MS, rowLine } from "../dailyLogs/DailyLogsPage";
import { VoiceLogDialog } from "../dailyLogs/VoiceLogDialog";
import { ChecklistBlock } from "../punch/Checklist";
import { uiLocale } from "../../lib/region";
import { AppBar, fmtWhen, usePhotoSource } from "./fieldUi";
import type { Ctx, T } from "./fieldUi";

const SECTIONS: { key: RowSectionKey; title: TranslationKey }[] = [
  { key: "equipment", title: "dlog.equipment" },
  { key: "deliveries", title: "dlog.deliveries" },
  { key: "visitors", title: "dlog.visitors" },
  { key: "delays", title: "dlog.delays" },
  { key: "safety", title: "dlog.safetyTitle" }
];

const crewText = (t: T, x: { headcount: number; hours: number }) =>
  fmt(t(x.headcount === 1 ? "fld.crewTotals1" : "fld.crewTotals"), { count: x.headcount, hours: x.hours });

/** The companies with a crew on the day, in the order the GC fills them: own company, then the rest. */
function crewRows(d: LogDetail): { company: CrewCompany; crew?: Crew }[] {
  const out = new Map<string, { company: CrewCompany; crew?: Crew }>();
  for (const c of d.companies) out.set(c.companyId, { company: c });
  for (const crew of d.crews) {
    const had = out.get(crew.companyId);
    out.set(crew.companyId, { company: had?.company ?? { companyId: crew.companyId, companyName: crew.companyName, own: false }, crew });
  }
  return [...out.values()].sort((a, b) => Number(b.company.own) - Number(a.company.own) || a.company.companyName.localeCompare(b.company.companyName));
}

/** The company whose crew the screen edits, as the day knows it. */
function companyOf(d: LogDetail, companyId: string): CrewCompany | undefined {
  const listed = d.companies.find((c) => c.companyId === companyId);
  if (listed) return listed;
  if (companyId === d.ownCompanyId) return { companyId, companyName: d.ownCompanyName ?? "", own: false };
  const crew = d.crews.find((c) => c.companyId === companyId);
  return crew ? { companyId, companyName: crew.companyName, own: false } : undefined;
}

const mayEditCrew = (d: LogDetail, companyId: string) => d.can.editAnyCrew || (d.can.editOwnCrew && companyId === d.ownCompanyId);

// ---------- the tab ----------

export function LogTab({ ctx }: { ctx: Ctx }) {
  const { t, project, today } = ctx;
  const day = useLogDay(project.ItemId, today);
  const action = useLogAction(project.ItemId, today);
  // Crews saved a moment ago and still on their way to the server (A3).
  const pending = useLogOutbox(project.ItemId, today);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const d = day.data;
  const log = d?.log;
  const status = log ? (log.status === "submitted" ? <Badge tone="green">{t("fld.logSubmitted")}</Badge> : <Badge tone="amber">{t("dlog.draft")}</Badge>) : null;
  const bar = <AppBar title={t("fld.todaysLog")} sub={`${project.number} · ${project.name}`} right={status} />;

  if (!d) {
    return <>{bar}<div className="fld-body">{day.isError ? <Note tone="warn">{refusalText(day.error, t("fld.couldNotLoad"))}</Note> : <SkCardList count={3} className="fld-card" label={t("shell.loading")} />}</div></>;
  }
  if (d.pending || !log) return <>{bar}<div className="fld-body"><NoLog ctx={ctx} d={d} /></div></>;

  const draft = log.status === "draft";
  const busy = action.isPending;
  const run = (body: Parameters<typeof action.mutate>[0], done: string, after?: () => void) =>
    action.mutate(body, {
      onSuccess: () => { if (done) ctx.toast(done); after?.(); },
      onError: (e) => ctx.toast(refusalText(e, t("common.error")), "warn")
    });
  const runOk = (body: Parameters<typeof action.mutate>[0]) => new Promise<boolean>((resolve) => action.mutate(body, {
    onSuccess: () => { ctx.toast(t("dlog.cl.saved")); resolve(true); },
    onError: (e) => { ctx.toast(refusalText(e, t("common.error")), "warn"); resolve(false); }
  }));
  const openLines = unansweredLines(log.checklist);

  return (
    <>
      {bar}
      <div className="fld-body">
        {pending.length ? <div className="fld-outbox"><SendingMark entries={pending} /><OutboxNote entries={pending} /></div> : null}
        <WeatherCard t={t} log={log} />

        {draft && d.can.editSections ? (
          <div className="fld-actions fld-voice">
            <button type="button" className="fld-big fld-primary" disabled={busy} onClick={() => setVoiceOpen(true)}><Mic size={20} /> {t("dlog.voice")}</button>
            <span className="fld-muted">{t("fld.voiceHint")}</span>
          </div>
        ) : null}

        {log.checklist.length || d.can.editChecklist ? (
          <div className="fld-card">
            <ChecklistBlock
              t={t}
              daily
              big
              entries={log.checklist}
              canSet={Boolean(d.can.editChecklist)}
              canTick={Boolean(d.can.editChecklist)}
              templates={d.checklistTemplates ?? []}
              busy={busy}
              fmtWhen={fmtWhen}
              onAnswer={(answers) => action.mutateAsync({ action: "tickChecklist", answers }).then(() => true, (e) => { ctx.toast(refusalText(e, t("common.error")), "warn"); return false; })}
              onSetLines={(lines) => runOk({ action: "setChecklist", lines })}
              onApplyTemplate={(templateId) => runOk({ action: "applyTemplate", templateId })}
            />
          </div>
        ) : null}

        <Crews ctx={ctx} d={d} />
        <Photos ctx={ctx} d={d} log={log} />
        {/* A subcontractor gets the header only, without the sections. */}
        {log.equipment !== undefined ? <Sections ctx={ctx} log={log} /> : null}

        {d.can.submit ? (
          confirming ? (
            <div className="fld-card fld-confirm">
              <h4><span><Lock size={16} /> {t("fld.submitTitle")}</span></h4>
              {openLines.length ? <Note tone="warn">{fmt(t("dlog.cl.blocksSubmit"), { count: openLines.length, names: openLines.slice(0, 3).map((e) => e.text).join(", ") + (openLines.length > 3 ? "…" : "") })}</Note> : null}
              {d.missingCrews.length
                ? <Note tone="warn">{fmt(t(d.missingCrews.length === 1 ? "dlog.missingCrews1" : "dlog.missingCrews"), { count: d.missingCrews.length, names: d.missingCrews.map((c) => c.companyName).join(", ") })}</Note>
                : <Note tone="good">{t("dlog.allCrews")}</Note>}
              {!log.weather ? <Note tone="warn">{t("dlog.noWeatherYet")}</Note> : null}
              <span className="fld-muted">{t("dlog.submitNote")}</span>
              <div className="fld-two">
                <button type="button" className="fld-big fld-secondary fld-big-sm" disabled={busy} onClick={() => setConfirming(false)}>{t("common.cancel")}</button>
                <button type="button" className="fld-big fld-primary fld-big-sm" disabled={busy || pending.length > 0 || openLines.length > 0}
                  onClick={() => run({ action: "submit" }, fmt(t("dlog.submitted"), { date: fmtDay(today) }), () => setConfirming(false))}>
                  {busy ? <Loader2 size={18} className="spin" /> : <Lock size={18} />} {t("dlog.submitLock")}
                </button>
              </div>
            </div>
          ) : (
            <div className="fld-actions">
              <button type="button" className="fld-big fld-secondary" disabled={busy || pending.length > 0 || log.date > d.today} title={pending.length ? t("dlog.submitAfterSending") : undefined} onClick={() => setConfirming(true)}><Send size={20} /> {t("dlog.submit")}</button>
            </div>
          )
        ) : null}

        <div className="fld-actions">
          <button type="button" className="fld-big fld-ghost" onClick={() => ctx.onNavigate(`/daily-logs/${today}`)}><Monitor size={18} /> {t("fld.logOnFullSite")}</button>
        </div>
      </div>

      {voiceOpen ? (
        <VoiceLogDialog t={t} date={log.date} companies={d.companies} places={placesOfProject(project)} busy={busy}
          renderRow={(section, row) => rowLine(t, section, row)} onClose={() => setVoiceOpen(false)}
          onApply={({ add, crews, count }) => action.mutate({ action: "applyVoice", add, crews }, {
            onSuccess: (answer) => {
              ctx.toast(fmt(t("dlog.voiceAdded"), { count }));
              if (answer.voiceSkipped?.length) ctx.toast(fmt(t("dlog.voiceSkipped"), { companies: answer.voiceSkipped.join(", ") }), "warn");
              setVoiceOpen(false);
            },
            onError: (e) => ctx.toast(refusalText(e, t("common.error")), "warn")
          })} />
      ) : null}
    </>
  );
}

const fmtDay = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString(uiLocale(), { day: "numeric", month: "short", timeZone: "UTC" });

function NoLog({ ctx, d }: { ctx: Ctx; d: LogDetail }) {
  const { t, project, today } = ctx;
  const action = useLogAction(project.ItemId, today);
  if (d.pending) return <Empty icon={<Lock size={28} />} title={t("dlog.pendingTitle")}>{t("dlog.pendingBody")}</Empty>;
  const working = !isWeekend(today);
  return (
    <>
      <Empty icon={<HardHat size={28} />} title={working ? t("dlog.missingTitle") : t("dlog.noLogTitle")}>
        {d.can.open ? t("fld.startHint") : d.archived ? t("dlog.archived") : d.role === "field-user" ? t("fld.subWaits") : t("dlog.onlySupt")}
      </Empty>
      {d.can.open ? (
        <div className="fld-actions">
          <button type="button" className="fld-big fld-primary" disabled={action.isPending}
            onClick={() => action.mutate({ action: "open" }, {
              onSuccess: () => ctx.toast(fmt(t("dlog.opened"), { date: fmtDay(today) })),
              onError: (e) => ctx.toast(refusalText(e, t("common.error")), "warn")
            })}>
            {action.isPending ? <Loader2 size={20} className="spin" /> : <Plus size={20} />} {t("dlog.openToday")}
          </button>
        </div>
      ) : null}
    </>
  );
}

function WeatherCard({ t, log }: { t: T; log: LogView }) {
  const w = log.weather;
  const Icon = w?.condition ? COND_ICON[w.condition] : null;
  return (
    <div className="fld-card">
      <h4><span>{Icon ? <Icon size={16} /> : <HardHat size={16} />} {t("fld.weather")}</span></h4>
      {w && (w.condition || w.tempMaxC != null) ? (
        <span className="fld-weather">
          {w.condition ? t(`dlog.cond.${w.condition}` as TranslationKey) : null}
          {w.tempMaxC != null ? <> · {Math.round(w.tempMaxC)}° / {Math.round(w.tempMinC ?? w.tempMaxC)}°</> : null}
          {w.windMaxKph != null ? <> · {fmt(t("fld.wind"), { kph: Math.round(w.windMaxKph) })}</> : null}
        </span>
      ) : <span className="fld-muted">{t("dlog.noWeatherYet")}</span>}
      {w?.summary ? <span className="fld-muted">{w.summary}</span> : null}
      {log.siteConditions ? <span className="fld-muted">{t("dlog.siteConditions")}: <b>{t(`dlog.site.${log.siteConditions}` as TranslationKey)}</b></span> : null}
    </div>
  );
}

// ---------- crews ----------

function Crews({ ctx, d }: { ctx: Ctx; d: LogDetail }) {
  const { t, project, today } = ctx;
  const action = useLogAction(project.ItemId, today);
  const [sending, setSending] = useState("");
  const draft = d.log?.status === "draft";
  // The GC sees every company that keeps a crew; anyone else the crews the day sends them.
  const rows = d.can.editAnyCrew || d.companies.length ? crewRows(d) : d.crews.map((crew) => ({ company: { companyId: crew.companyId, companyName: crew.companyName, own: false }, crew }));
  const own = d.ownCompanyId && !rows.some((r) => r.company.companyId === d.ownCompanyId) && d.can.editOwnCrew
    ? { companyId: d.ownCompanyId, companyName: d.ownCompanyName ?? "", own: false } : null;
  const total = totalsOf(d.crews.flatMap((c) => c.manpower));
  const remind = (c: CrewCompany) => {
    setSending(c.companyId);
    action.mutate({ action: "remind", companyId: c.companyId }, {
      onSuccess: (a) => ctx.toast(fmt(t(a.reminded?.people === 1 ? "dlog.reminded1" : "dlog.reminded"), { company: c.companyName, count: a.reminded?.people ?? 0 })),
      onError: (e) => ctx.toast(refusalText(e, t("common.error")), "warn"),
      onSettled: () => setSending("")
    });
  };

  return (
    <>
      <div className="fld-section-head">
        <h3><HardHat size={16} /> {t("fld.crews")}</h3>
        {total.headcount ? <span className="fld-muted">{crewText(t, total)}</span> : null}
      </div>
      {d.role === "field-user" ? <p className="fld-muted fld-note">{draft ? t("fld.subCrewHint") : t("fld.subCrewLocked")}</p> : null}
      {rows.length || own ? (
        <div className="fld-list">
          {rows.map(({ company, crew }) => {
            const has = Boolean(crew?.manpower.length);
            const editable = draft && mayEditCrew(d, company.companyId);
            const at = d.remindedAt?.[company.companyId];
            const recent = Boolean(at) && Date.now() - Date.parse(at!) < REMIND_EVERY_MS;
            const missing = !has && !company.own && d.missingCrews.some((m) => m.companyId === company.companyId);
            return (
              <div key={company.companyId} className="fld-crew-row">
                <button type="button" className="fld-row" disabled={!editable} onClick={() => ctx.open({ kind: "crew", companyId: company.companyId })}>
                  <span className="fld-row-main">
                    <CompanyChip name={company.companyName} color={colorFor(company.companyId)} />
                    {has && crew ? <small className="fld-good">{crewText(t, crew)}</small> : <small>{t("dlog.notAdded")}</small>}
                    {crew?.lastEditedByName && crew.lastEditedAt ? <small>{fmt(t("dlog.changedBy"), { name: crew.lastEditedByName, when: fmtWhen(crew.lastEditedAt) })}</small> : null}
                  </span>
                  {editable ? (has ? <ChevronRight size={18} className="fld-chev" /> : <Plus size={18} className="fld-chev" />) : <Lock size={14} className="fld-chev" />}
                </button>
                {missing && draft && d.can.remind ? (
                  recent
                    ? <span className="fld-reminded"><BellRing size={12} /> {fmt(t("dlog.remindedAt"), { time: new Date(at!).toTimeString().slice(0, 5) })}</span>
                    : <button type="button" className="fld-link fld-remind" disabled={Boolean(sending)} onClick={() => remind(company)}>
                      {sending === company.companyId ? <Loader2 size={14} className="spin" /> : <BellRing size={14} />} {t("dlog.remind")}
                    </button>
                ) : null}
              </div>
            );
          })}
          {own ? (
            <button type="button" className="fld-row" onClick={() => ctx.open({ kind: "crew", companyId: own.companyId })}>
              <span className="fld-row-main"><CompanyChip name={own.companyName} color={colorFor(own.companyId)} /><small>{t("dlog.notAdded")}</small></span>
              <Plus size={18} className="fld-chev" />
            </button>
          ) : null}
        </div>
      ) : <p className="fld-muted fld-center">{t("fld.noCrews")}</p>}
    </>
  );
}

// ---------- photos ----------

function Photos({ ctx, d, log }: { ctx: Ctx; d: LogDetail; log: LogView }) {
  const { t, project, today } = ctx;
  const source = usePhotoSource(t, { multiple: true });
  const queue = useLogPhotoQueue(project.ItemId, log.id, today, d.photos.map((p) => p.ItemId));
  const waiting = [...queue.busy, ...queue.settling];
  const add = (files: FileList | null) => {
    const list = [...(files ?? [])];
    const good = list.filter((f) => !photoRefusal(f));
    if (good.length < list.length) ctx.toast(t("dlog.notAPhoto"), "warn");
    if (!good.length) return;
    addLogPhotos(project.ItemId, log.id, good);
    ctx.toast(fmt(t(good.length === 1 ? "dlog.photoUploading1" : "dlog.photosUploading"), { count: good.length }));
  };
  const count = d.photos.length + waiting.length;
  if (!count && !d.can.addPhotos) return null;
  return (
    <>
      <div className="fld-section-head">
        <h3><Camera size={16} /> {t("dlog.photos")} {count ? <Badge tone="gray">{count}</Badge> : null}</h3>
        {d.can.addPhotos ? <button type="button" className="fld-link" onClick={source.choose}><Camera size={14} /> {t("dlog.addPhotos")}</button> : null}
      </div>
      {source.render(add)}
      {count ? (
        <div className="fld-strip">
          {waiting.map((x) => (
            <span key={x.id} className="fld-strip-item fld-strip-busy">
              {x.localUrl ? <img src={x.localUrl} alt="" /> : <Camera size={18} />}
              <Loader2 size={14} className="spin" />
            </span>
          ))}
          {d.photos.map((p) => (
            <a key={p.ItemId} className="fld-strip-item" href={p.previewUrl ?? p.thumbUrl} target="_blank" rel="noreferrer" title={`${p.uploadedByName}${p.caption ? ` · ${p.caption}` : ""}`}>
              {p.thumbUrl ? <img src={p.thumbUrl} alt={p.caption} loading="lazy" /> : <Camera size={18} />}
            </a>
          ))}
          {queue.failed.length ? <span className="fld-strip-item fld-strip-failed" title={t("fld.photoFailedShort")}><AlertTriangle size={18} /></span> : null}
        </div>
      ) : (
        <button type="button" className="fld-card fld-add-photo" onClick={source.choose}>
          <span className="fld-muted"><Camera size={16} /> {t("fld.photosHint")}</span>
        </button>
      )}
    </>
  );
}

// ---------- the rest of the log (read-only) ----------

function Sections({ ctx, log }: { ctx: Ctx; log: LogView }) {
  const { t } = ctx;
  const filled = SECTIONS.filter((s) => (log[s.key] ?? []).length);
  return (
    <>
      <div className="fld-section-head"><h3><CheckCircle2 size={16} /> {t("fld.restOfLog")}</h3></div>
      {filled.length || log.notes ? (
        <div className="fld-card fld-sections">
          {filled.map((s) => (
            <div key={s.key} className="fld-sec">
              <small>{t(s.title)}</small>
              {(log[s.key] as Record<string, unknown>[]).map((r, i) => <div key={String(r.rowId ?? i)} className="fld-sec-row">{rowLine(t, s.key, r)}</div>)}
            </div>
          ))}
          {log.notes ? <div className="fld-sec"><small>{t("dlog.notes")}</small><p>{log.notes}</p></div> : null}
        </div>
      ) : <p className="fld-muted fld-note">{t("fld.restEmpty")}</p>}
    </>
  );
}

// ---------- one company's crew ----------

type RowDraft = { rowId?: string; trade: string; headcount: number; hours: string; workDone: string; location: string; placeCode: string };
const toDraft = (r: ManpowerRow): RowDraft => ({ rowId: r.rowId, trade: r.trade ?? "", headcount: Number(r.headcount) || 0, hours: r.hours === undefined || r.hours === null ? "" : String(r.hours), workDone: r.workDone ?? "", location: r.location ?? "", placeCode: r.placeCode ?? "" });
const fromDraft = (d: RowDraft): ManpowerRow => ({ rowId: d.rowId, trade: d.trade.trim(), headcount: Math.max(0, Math.round(d.headcount)), hours: d.hours.trim() === "" ? undefined : Math.max(0, Number(d.hours) || 0), workDone: d.workDone.trim(), location: d.location.trim(), placeCode: d.placeCode || undefined });
const blankRow = (): RowDraft => ({ trade: "", headcount: 1, hours: "8", workDone: "", location: "", placeCode: "" });

export function CrewScreen({ ctx, companyId }: { ctx: Ctx; companyId: string }) {
  const { t, project, today } = ctx;
  const day = useLogDay(project.ItemId, today);
  const d = day.data;
  const company = d ? companyOf(d, companyId) : undefined;
  const bar = (title: ReactNode) => <AppBar title={title} sub={fmtDay(today)} onBack={ctx.back} backLabel={t("fld.back")} />;
  if (!d) return <>{bar(t("fld.crews"))}<div className="fld-body">{day.isError ? <Note tone="warn">{refusalText(day.error, t("fld.couldNotLoad"))}</Note> : <SkCardList count={2} className="fld-card" label={t("shell.loading")} />}</div></>;
  if (!company || !d.log) return <>{bar(t("fld.crews"))}<div className="fld-body"><Note tone="warn">{t("fld.crewGone")}</Note></div></>;
  return <CrewForm ctx={ctx} d={d} company={company} crew={d.crews.find((c) => c.companyId === companyId)} bar={bar} />;
}

function CrewForm({ ctx, d, company, crew, bar }: { ctx: Ctx; d: LogDetail; company: CrewCompany; crew?: Crew; bar: (title: ReactNode) => ReactNode }) {
  const { t, project, today } = ctx;
  const queryClient = useQueryClient();
  const places = placesOfProject(project);
  // The version the screen opened with: if someone saved in between, the Function refuses and says so.
  const [version] = useState(crew?.version);
  const [rows, setRows] = useState<RowDraft[]>(() => (crew?.manpower.length ? crew.manpower.map(toDraft) : [blankRow()]));
  const [notes, setNotes] = useState(crew?.notes ?? "");
  const editable = d.log?.status === "draft" && mayEditCrew(d, company.companyId);
  const put = (i: number, patch: Partial<RowDraft>) => setRows(rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  const total = totalsOf(rows.map(fromDraft));
  const save = () => {
    const manpower = rows.map(fromDraft).filter((r) => r.headcount > 0 || r.trade || r.workDone);
    // Shown at once on the Log tab and sent in the background (A3); a refusal shows there with Retry / Discard.
    sendLog(queryClient, project.ItemId, today, `${t("dlog.title")} · ${fmtDay(today)}`, { action: "saveCrew", companyId: company.companyId, manpower, notes: notes.trim(), version }, company.companyName);
    ctx.back();
  };

  return (
    <>
      {bar(company.companyName)}
      <div className="fld-body">
        {!editable ? <Note tone="info">{t("fld.crewReadOnly")}</Note> : <p className="fld-muted fld-note">{t("dlog.crewHint")}</p>}
        {crew?.lastEditedByName && crew.lastEditedAt ? <p className="fld-muted fld-note">{fmt(t("dlog.changedBy"), { name: crew.lastEditedByName, when: fmtWhen(crew.lastEditedAt) })}</p> : null}
        {rows.map((r, i) => (
          <div key={r.rowId ?? `new-${i}`} className="fld-card fld-crew-card">
            <div className="fld-crew-top">
              <input className="m-input fld-input" value={r.trade} disabled={!editable} maxLength={60} placeholder={t("fld.tradePh")} aria-label={t("dlog.trade")} onChange={(e) => put(i, { trade: e.target.value })} />
              {editable && rows.length > 1 ? <button type="button" className="fld-icon-btn" aria-label={t("dlog.removeRow")} onClick={() => setRows(rows.filter((_, n) => n !== i))}><Trash2 size={18} /></button> : null}
            </div>
            <div className="fld-two">
              <Stepper label={t("dlog.workers")} value={r.headcount} disabled={!editable} min={0} max={500} step={1} onChange={(v) => put(i, { headcount: v })} />
              <Stepper label={t("dlog.hoursTotal")} value={r.hours === "" ? 0 : Number(r.hours) || 0} disabled={!editable} min={0} max={5000} step={1} onChange={(v) => put(i, { hours: String(v) })} />
            </div>
            <textarea className="m-input fld-input" value={r.workDone} disabled={!editable} maxLength={1000} placeholder={t("fld.workDonePh")} aria-label={t("dlog.workDone")} onChange={(e) => put(i, { workDone: e.target.value })} />
            {places.length ? (
              editable
                ? <PlacePicker places={places} value={r.placeCode} onChange={(code) => put(i, { placeCode: code })} placeholder={t("common.placePh")} className="fld-input" />
                : <span className="fld-muted">{placeLabel(r.placeCode, r.location, places) || "—"}</span>
            ) : (
              <input className="m-input fld-input" value={r.location} disabled={!editable} maxLength={120} placeholder={t("dlog.location")} onChange={(e) => put(i, { location: e.target.value })} />
            )}
          </div>
        ))}
        {editable ? <button type="button" className="fld-link" onClick={() => setRows([...rows, blankRow()])}><Plus size={14} /> {t("dlog.addRow")}</button> : null}
        <textarea className="m-input fld-input fld-crew-notes" value={notes} disabled={!editable} maxLength={4000} placeholder={t("dlog.crewNotesHint")} aria-label={t("dlog.crewNotes")} onChange={(e) => setNotes(e.target.value)} />
        {editable ? (
          <div className="fld-actions">
            <span className="fld-muted fld-center">{crewText(t, total)}</span>
            <button type="button" className="fld-big fld-primary" onClick={save}>
              <CheckCircle2 size={20} /> {t("fld.saveCrew")}
            </button>
          </div>
        ) : null}
      </div>
    </>
  );
}

function Stepper({ label, value, min, max, step, disabled, onChange }: { label: string; value: number; min: number; max: number; step: number; disabled?: boolean; onChange: (v: number) => void }) {
  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  return (
    <div className={cx("fld-stepper", disabled && "fld-stepper-off")}>
      <small>{label}</small>
      <div>
        <button type="button" aria-label={`${label} −`} disabled={disabled || value <= min} onClick={() => onChange(clamp(value - step))}><Minus size={18} /></button>
        <input type="number" inputMode="decimal" value={value} min={min} max={max} disabled={disabled} aria-label={label}
          onChange={(e) => onChange(clamp(Number(e.target.value) || 0))} />
        <button type="button" aria-label={`${label} +`} disabled={disabled || value >= max} onClick={() => onChange(clamp(value + step))}><Plus size={18} /></button>
      </div>
    </div>
  );
}
