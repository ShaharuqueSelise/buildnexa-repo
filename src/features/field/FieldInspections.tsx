// Field app: Inspections (Inspections, Part 4). Three screens over the tabs, opened from the Today
// card and from More: the list, a new inspection from a Project settings template, and one
// inspection, answered line by line with big Pass / Fail / N/A buttons and signed off at the
// bottom. The lines, the answer batching, photos and "Make punch item" are the desktop's
// (InspectionsPage.tsx: LineRow, useAnswerQueue, useLineExtras), so both behave the same. Editing the checks or the details, voiding and typing
// checks without a template stay on the full site.
import { ChevronRight, ClipboardList, FileDown, ListChecks, Monitor, RefreshCw, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Badge, Note, Segmented, Select, cx, fmt } from "../../shared/m/ui";
import { SkCardList } from "../../shared/m/Skeleton";
import { PlacePicker } from "../../shared/m/PlacePicker";
import { INSP_NOTE_MAX, inspCreateWhere, mayViewInspections, newRequestId, refusalText, sectionsOf, startInspection, useInspection, useInspectionAction, useInspectionCreates, useInspectionList, useOpenStarted } from "../inspections/inspectionsApi";
import { useQueryClient } from "@tanstack/react-query";
import { PendingCreates } from "../../shared/m/OutboxNote";
import type { InspStatus, InspSummary } from "../inspections/inspectionsApi";
import { LineRow, Progress, countsOfLines, statusKey, statusTone, useAnswerQueue, useInspectionPdf, useLineExtras } from "../inspections/InspectionsPage";
import { fmtShortDate } from "../projects/ProjectsPage";
import { AppBar } from "./fieldUi";
import type { Ctx } from "./fieldUi";

export const seesInspections = (role?: string) => mayViewInspections(role);

const whereOf = (i: Pick<InspSummary, "placePath" | "location">) => [i.placePath, i.location].filter(Boolean).join(" · ");

/** The Today card: how many inspections are open, and the checks still to answer. */
export function InspectionsCard({ ctx }: { ctx: Ctx }) {
  const { t, project } = ctx;
  const list = useInspectionList(project.ItemId);
  const open = (list.data?.inspections ?? []).filter((i) => i.status === "open");
  const toAnswer = open.reduce((s, i) => s + i.counts.open, 0);
  if (list.data && !list.data.inspections.length && !list.data.can.create) return null;
  return (
    <button type="button" className="fld-card" onClick={() => ctx.open({ kind: "inspections" })}>
      <h4>
        <span><ListChecks size={16} /> {t("insp.title")}</span>
        {list.isLoading ? <span className="m-muted">…</span> : <Badge tone={open.length ? "blue" : "gray"}>{open.length}</Badge>}
      </h4>
      <span className="fld-muted">
        {list.isLoading ? "…" : list.isError ? t("fld.couldNotLoad") : open.length ? fmt(t("insp.kpi.toAnswer"), { count: toAnswer }) : t("insp.fld.noneOpen")}
      </span>
    </button>
  );
}

// ---------- the list ----------
export function InspListScreen({ ctx }: { ctx: Ctx }) {
  const { t, project } = ctx;
  const list = useInspectionList(project.ItemId);
  // Until the person picks a tab: "Open", or "Signed off" when nothing is open (an owner only ever sees signed-off ones).
  const [picked, setFilter] = useState<InspStatus | null>(null);
  // Inspections started a moment ago and still on their way to the server (A3); each opens by itself once it is made.
  const creating = useInspectionCreates(project.ItemId);
  useOpenStarted(project.ItemId, (id, number) => { ctx.toast(fmt(t("insp.fld.started"), { number })); ctx.open({ kind: "insp", id }); });
  const bar = <AppBar title={t("insp.title")} sub={project.name} onBack={ctx.back} backLabel={t("fld.back")} />;
  if (!list.data) {
    return <>{bar}<div className="fld-body">{list.isError ? <Note tone="warn">{refusalText(list.error, t("fld.couldNotLoad"))}</Note> : <SkCardList count={3} className="fld-card" label={t("shell.loading")} />}</div></>;
  }
  const data = list.data;
  const statuses: InspStatus[] = ["open", "signedOff"];
  const filter: InspStatus = picked ?? (data.inspections.some((i) => i.status === "open") || !data.inspections.some((i) => i.status === "signedOff") ? "open" : "signedOff");
  const rows = data.inspections.filter((i) => i.status === filter);
  return (
    <>
      {bar}
      <div className="fld-body">
        <div className="fld-seg">
          <Segmented<InspStatus> value={filter} onChange={setFilter} options={statuses.map((s) => ({ key: s, label: `${t(statusKey(s))} · ${data.inspections.filter((i) => i.status === s).length}` }))} />
        </div>
        <PendingCreates entries={creating} sub={inspCreateWhere} />
        {rows.length ? (
          <div className="fld-list">
            {rows.map((i) => (
              <button key={i.id} type="button" className="fld-row" onClick={() => ctx.open({ kind: "insp", id: i.id })}>
                <span className="fld-row-main">
                  <b>{i.title}</b>
                  <small>{[i.number, whereOf(i), i.companyName].filter(Boolean).join(" · ")}</small>
                  <small>{i.status === "signedOff" ? fmt(t("insp.fld.signedOn"), { date: fmtShortDate(i.signedOffAt), who: i.signedOffByName }) : fmt(t("insp.answeredOf"), { done: i.counts.pass + i.counts.fail + i.counts.na, total: i.counts.pass + i.counts.fail + i.counts.na + i.counts.open })}{i.counts.fail ? <b className="fld-over fld-inline-b"> · {fmt(t("insp.failedN"), { count: i.counts.fail })}</b> : null}</small>
                </span>
                <ChevronRight size={18} className="fld-chev" />
              </button>
            ))}
          </div>
        ) : (
          <p className="fld-muted fld-center">{filter === "open" ? t("insp.fld.noneOpen") : t("insp.fld.noneSigned")}</p>
        )}
        <div className="fld-actions">
          {data.can.create ? <button type="button" className="fld-big fld-primary" onClick={() => ctx.open({ kind: "inspNew" })}><ClipboardList size={20} /> {t("insp.new")}</button> : null}
        </div>
      </div>
    </>
  );
}

// ---------- a new inspection ----------
export function InspNewScreen({ ctx }: { ctx: Ctx }) {
  const { t, project } = ctx;
  const list = useInspectionList(project.ItemId);
  const queryClient = useQueryClient();
  const [requestId] = useState(newRequestId);
  const [templateId, setTemplateId] = useState("");
  const [placeCode, setPlaceCode] = useState("");
  const [location, setLocation] = useState("");
  const [companyId, setCompanyId] = useState("");
  const bar = <AppBar title={t("insp.new")} onBack={ctx.back} backLabel={t("common.cancel")} />;
  if (!list.data) {
    return <>{bar}<div className="fld-body">{list.isError ? <Note tone="warn">{refusalText(list.error, t("fld.couldNotLoad"))}</Note> : <SkCardList count={3} className="fld-card" label={t("shell.loading")} />}</div></>;
  }
  const data = list.data;
  if (!data.can.create) return <>{bar}<div className="fld-body"><Note tone="warn">{t("insp.fld.whoRuns")}</Note></div></>;
  if (!data.templates.length) {
    return <>{bar}<div className="fld-body"><Note tone="info">{t("insp.fld.noTemplates")}</Note>
      <div className="fld-actions"><button type="button" className="fld-big fld-secondary" onClick={() => ctx.onNavigate("/inspections?new=1")}><Monitor size={20} /> {t("insp.fld.typeOnSite")}</button></div></div></>;
  }
  const template = data.templates.find((tp) => tp.id === templateId);
  const start = () => {
    if (!template) return;
    // Started in the background (A3): back to the list at once, which opens the inspection when the server has made it.
    const company = data.companies.find((c) => c.companyId === companyId)?.companyName;
    startInspection(queryClient, project.ItemId,
      { clientRequestId: requestId, templateId: template.id, placeCode: placeCode || undefined, location: location.trim() || undefined, companyId: companyId || undefined },
      template.name, [location.trim(), company].filter(Boolean).join(" · ") || undefined);
    ctx.replace({ kind: "inspections" });
  };
  return (
    <>
      {bar}
      <div className="fld-body">
        <div className="fld-step">
          <h3>{t("insp.fld.which")}</h3>
          <div className="fld-chips">
            {data.templates.map((tp) => (
              <button key={tp.id} type="button" className={cx("fld-chip", "fld-chip-co", templateId === tp.id && "fld-chip-on")} aria-pressed={templateId === tp.id} onClick={() => setTemplateId(tp.id)}>
                {tp.name}<span>{fmt(t("insp.linesN"), { count: tp.lines })}</span>
              </button>
            ))}
          </div>
        </div>
        {template ? (
          <div className="fld-step">
            <h3>{t("insp.fld.where")}</h3>
            {data.places.length ? <PlacePicker places={data.places} value={placeCode} onChange={setPlaceCode} placeholder={t("common.placePh")} className="fld-input" /> : null}
            <input className="m-input fld-input" value={location} maxLength={120} onChange={(e) => setLocation(e.target.value)} placeholder={t("insp.locationPh")} />
            {data.companies.length ? (
              <Select className="fld-input" value={companyId} onChange={setCompanyId} placeholder={t("insp.noCompany")} options={[{ value: "", label: t("insp.noCompany") }, ...data.companies.map((c) => ({ value: c.companyId, label: c.companyName }))]} />
            ) : null}
            <div className="fld-actions">
              <button type="button" className="fld-big fld-primary" onClick={start}><ClipboardList size={20} /> {t("insp.start")}</button>
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}

// ---------- one inspection ----------
export function InspScreen({ ctx, id }: { ctx: Ctx; id: string }) {
  const { t, project } = ctx;
  const detail = useInspection(project.ItemId, id);
  const act = useInspectionAction(project.ItemId);
  const { queue, shown, busy } = useAnswerQueue(project.ItemId, id, detail.data?.inspection.lines, (text) => ctx.toast(text, "warn"), t("common.error"));
  const list = useInspectionList(project.ItemId);
  const extrasFor = useLineExtras({ projectId: project.ItemId, d: detail.data, updatedAt: detail.dataUpdatedAt, companies: list.data?.companies ?? [], toast: ctx.toast, t, openPunch: (itemId) => ctx.open({ kind: "item", id: itemId }) });
  const pdf = useInspectionPdf(project.ItemId, detail, ctx.toast, t);
  const [note, setNote] = useState("");
  if (!detail.data) {
    const bar = <AppBar title={t("insp.title")} onBack={ctx.back} backLabel={t("fld.back")} />;
    return <>{bar}<div className="fld-body">{detail.isError ? <Note tone="warn">{refusalText(detail.error, t("insp.notFound"))}</Note> : <SkCardList count={4} className="fld-card" label={t("shell.loading")} />}</div></>;
  }
  const { inspection: insp, can } = detail.data;
  const counts = countsOfLines(shown);
  const signOff = () => act.mutate({ action: "signOff", inspectionId: insp.id, note: note.trim() }, {
    onSuccess: (x) => { ctx.toast(fmt(t("insp.signedToast"), { number: x.inspection.number })); setNote(""); },
    onError: (e) => ctx.toast(refusalText(e, t("common.error")), "warn")
  });
  const reInspect = () => act.mutate({ action: "reInspect", inspectionId: insp.id, clientRequestId: newRequestId() }, {
    onSuccess: (x) => { ctx.toast(fmt(t("insp.reStarted"), { number: x.inspection.number })); ctx.replace({ kind: "insp", id: x.inspection.id }); },
    onError: (e) => ctx.toast(refusalText(e, t("common.error")), "warn")
  });

  return (
    <>
      <AppBar title={insp.number} sub={insp.title} onBack={ctx.back} backLabel={t("fld.back")}
        right={<Badge tone={statusTone(insp.status)}>{t(statusKey(insp.status))}</Badge>} />
      <div className="fld-body fld-insp">
        {[whereOf(insp), insp.companyName].some(Boolean) ? <p className="fld-muted fld-insp-where">{[whereOf(insp), insp.companyName].filter(Boolean).join(" · ")}</p> : null}
        <div className="fld-insp-progress">
          <Progress counts={counts} t={t} />
          {busy ? <span className="fld-muted">{t("insp.saving")}</span> : null}
        </div>
        {insp.reInspectionOf ? (
          <button type="button" className="fld-link" onClick={() => ctx.replace({ kind: "insp", id: insp.reInspectionOf })}>{fmt(t("insp.fld.reOf"), { number: insp.reInspectionOfNumber })} <ChevronRight size={14} /></button>
        ) : null}
        {insp.status === "void" ? <Note tone="warn"><b>{t("insp.voided")}</b>{insp.voidReason ? `: ${insp.voidReason}` : ""}</Note> : null}

        {sectionsOf(shown).map((s, i) => (
          <section key={`${s.section}-${i}`} className="fld-insp-section">
            {s.section ? <h3>{s.section} <small>{fmt(t("insp.answeredOf"), { done: s.lines.filter((l) => l.result !== "open").length, total: s.lines.length })}</small></h3> : null}
            <ol className="m-insp-lines fld-list">
              {s.lines.map((l) => <LineRow key={l.id} line={l} can={can.answer} onAnswer={queue} t={t} extra={extrasFor(l)} />)}
            </ol>
          </section>
        ))}

        {insp.status === "signedOff" ? (
          <Note tone={insp.counts.fail ? "warn" : "good"}>
            {fmt(t("insp.signedOffBy"), { who: insp.signedOffByName, date: fmtShortDate(insp.signedOffAt) })} {insp.counts.fail ? fmt(t("insp.outcomeFail"), { count: insp.counts.fail }) : t("insp.outcomePass")}
            {insp.signOffNote ? <><br />“{insp.signOffNote}”</> : null}
          </Note>
        ) : null}
        {insp.reInspectedById ? <button type="button" className="fld-link" onClick={() => ctx.replace({ kind: "insp", id: insp.reInspectedById })}>{fmt(t("insp.reBy"), { number: insp.reInspectedByNumber })} <ChevronRight size={14} /></button> : null}

        <div className="fld-actions">
          {can.answer ? (
            counts.open ? <p className="fld-muted fld-center">{fmt(t("insp.stillOpen"), { count: counts.open })}</p> : (
              <>
                <textarea className="m-input fld-input" rows={2} maxLength={INSP_NOTE_MAX} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("insp.signNotePh")} aria-label={t("insp.signNote")} />
                <button type="button" className="fld-big fld-success" disabled={busy || act.isPending} onClick={signOff}><ShieldCheck size={20} /> {t("insp.signOffBtn")}</button>
                <p className="fld-muted fld-center">{counts.fail ? fmt(t("insp.outcomeFail"), { count: counts.fail }) : t("insp.readyPass")} {t("insp.signLocks")}</p>
              </>
            )
          ) : null}
          {can.reInspect ? <button type="button" className="fld-big fld-secondary" disabled={act.isPending} onClick={reInspect}><RefreshCw size={20} /> {fmt(t("insp.reInspect"), { count: insp.counts.fail })}</button> : null}
          <button type="button" className="fld-big fld-ghost" disabled={Boolean(pdf.busy)} onClick={() => void pdf.run()}><FileDown size={18} /> {pdf.busy ?? t("insp.pdf.button")}</button>
          {can.edit ? <button type="button" className="fld-big fld-ghost" onClick={() => ctx.onNavigate(`/inspections/${insp.id}`)}><Monitor size={18} /> {t("insp.fld.editOnSite")}</button> : null}
        </div>
      </div>
    </>
  );
}
