// Change orders (Block C, basic version), built from the demo app's Change orders page
// (mock/src/mock/pages/ChangeOrdersPage.tsx: the log, the editor and the detail): the log with
// totals by status and type, a new order priced line by line per cost code with one approver, the
// detail with the stepper, the budget impact, the approval box and the history. Approving moves
// the budget in the same step. Not here (the deeper version): separate change events, markup,
// the PDF with signature boxes, subcontract change orders.
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Ban, Check, CheckCircle2, Download, Plus, Receipt, RefreshCw, Send, Trash2, Undo2, X, XCircle } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { Badge, Button, Dialog, Empty, Field, KeyValue, Kpi, Note, PageTitle, Panel, PersonChip, SearchInput, Select, StatusBadge, Timeline, Toasts, cx, downloadCsv, fmt, useToasts } from "../../shared/m/ui";
import type { ToastTone, Tone } from "../../shared/m/ui";
import { SkeletonPage } from "../../shared/m/Skeleton";
import { AttachmentList, AttachmentPicker } from "../files/Attachments";
import type { PickedFile } from "../files/Attachments";
import { useProjects } from "../projects/projectsApi";
import type { ProjectRow } from "../projects/projectsApi";
import { fmtDate, fmtShortDate } from "../projects/ProjectsPage";
import { useRfiList } from "../rfis/rfisApi";
import { coBadge, coStatusKey } from "../budget/BudgetPage";
import { money, signed } from "../budget/budgetApi";
import { CO_ORIGINS, CO_STATUSES, coTotal, coUploadLinks, mayViewChangeOrders, refusalText, saveCoDraft, useChangeOrder, useChangeOrderAction, useChangeOrderList, useCoCreates, useCoOutbox } from "./changeOrdersApi";
import { useQueryClient } from "@tanstack/react-query";
import { OutboxNote, PendingCreates, SendingMark } from "../../shared/m/OutboxNote";
import type { ChangeOrderRow, CoDetail, CoList, CoOrigin, CoStatus, CoType, SaveInput } from "./changeOrdersApi";
import "./ChangeOrdersPage.css";
import { uiLocale } from "../../lib/region";

type T = (key: TranslationKey, fallback?: string) => string;
type Nav = { onNavigate: (path: string) => void; params?: string[]; search?: string };
type Toast = (text: string, tone?: ToastTone) => void;

const typeKey = (type: CoType): TranslationKey => (type === "owner" ? "co.type.owner" : "co.type.internal");
const originKey = (o: CoOrigin): TranslationKey => `co.origin.${o}` as TranslationKey;
const fmtDateTime = (iso?: string) => (iso ? new Date(iso).toLocaleString(uiLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");

export function ChangeOrdersPage({ onNavigate, params = [], search }: Nav) {
  const { t } = useT();
  const { query, ws, project, myRole } = useProjects();
  if (query.isLoading || !ws) {
    if (query.error) return <Note tone="danger">{t("common.error")}: {(query.error as Error).message}</Note>;
    return <SkeletonPage kind="table" label={t("common.loading")} />;
  }
  if (!project) {
    return (
      <div>
        <PageTitle title={t("co.title")} />
        <Panel><Empty icon={<Receipt size={26} />} title={t("dir.noProject")}><Button small onClick={() => onNavigate("/projects")}>{t("prj.title")}</Button></Empty></Panel>
      </div>
    );
  }
  if (!mayViewChangeOrders(myRole)) {
    return (
      <div>
        <PageTitle title={t("co.title")} />
        <Panel><Empty icon={<Receipt size={26} />} title={t("co.notYourRole")} /></Panel>
      </div>
    );
  }
  const id = params[0];
  return id ? <CoDetailPage project={project} id={id} onNavigate={onNavigate} /> : <CoLogPage project={project} onNavigate={onNavigate} search={search} />;
}

// ---------- the log ----------
function CoLogPage({ project, onNavigate, search }: { project: ProjectRow } & Nav) {
  const { t } = useT();
  const { items: toasts, toast } = useToasts();
  const list = useChangeOrderList(project.ItemId);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState(() => new URLSearchParams(search).get("status") ?? "");
  const [type, setType] = useState("");
  const [showNew, setShowNew] = useState(false);
  // New drafts saved a moment ago and still on their way to the server (A3).
  const creating = useCoCreates(project.ItemId);

  // Deep link from the budget page: /change-orders?new=1
  useEffect(() => {
    if (new URLSearchParams(search).get("new") && list.data?.can.create) setShowNew(true);
  }, [search, list.data?.can.create]);

  if (list.isLoading) return <SkeletonPage kind="table" label={t("common.loading")} />;
  if (list.error || !list.data) return <div><PageTitle title={t("co.title")} /><Note tone="danger">{refusalText(list.error, t("common.error"))}</Note></div>;
  const data = list.data;
  const currency = data.budget?.currency || project.currency || "EUR";
  const cos = data.changeOrders;
  const isOwner = data.ownerOnly;
  const statuses = CO_STATUSES.filter((s) => !isOwner || s !== "draft");
  const types: CoType[] = isOwner ? ["owner"] : ["owner", "internal"];

  const sumBy = (st: CoStatus) => coTotal(cos.filter((c) => c.status === st));
  const countBy = (st: CoStatus) => cos.filter((c) => c.status === st).length;
  const daysAdded = cos.filter((c) => c.status === "approved").reduce((s, c) => s + c.scheduleImpactDays, 0);
  const rows = cos
    .filter((c) => (!status || c.status === status) && (!type || c.type === type))
    .filter((c) => !q.trim() || `${c.number} ${c.title} ${c.reason ?? ""} ${c.rfiNumber ?? ""}`.toLowerCase().includes(q.trim().toLowerCase()));

  const exportCsv = () => {
    downloadCsv(`${project.number}_change_orders_${data.today}.csv`, rows.map((c) => ({
      [t("co.col.number")]: c.number, [t("co.col.title")]: c.title, [t("co.col.type")]: t(typeKey(c.type)), [t("co.col.status")]: t(coStatusKey(c.status)), [t("co.col.amount")]: c.total,
      [t("co.col.days")]: c.scheduleImpactDays, [t("co.field.reason")]: c.reason ?? "", [t("co.col.approver")]: c.approverName ?? "", [t("co.field.rfi")]: c.rfiNumber ?? "",
      [t("co.col.created")]: c.createdAt ?? "", [t("co.col.submitted")]: c.submittedAt ?? "", [t("co.col.decided")]: c.decidedAt ?? "", [t("bud.col.code")]: c.lines.map((l) => l.costCode).join(" | ")
    })));
    toast(fmt(t("bud.csvDone"), { count: rows.length }));
  };

  return (
    <div>
      <PageTitle
        title={t("co.title")}
        subtitle={isOwner ? t("co.subtitle.owner") : fmt(t("co.subtitle"), { currency })}
        actions={<>
          {isOwner ? <Badge tone="purple">{t("co.badge.owner")}</Badge> : !data.can.create ? <Badge tone="gray">{t("co.badge.view")}</Badge> : null}
          {!isOwner ? <Button icon={<Plus size={15} />} onClick={() => setShowNew(true)} disabled={!data.can.create} title={!data.can.create ? (data.archived ? t("bud.archived") : t("co.pmOnly")) : undefined}>{t("co.new")}</Button> : null}
        </>}
      />

      <div className="m-kpis">
        <Kpi label={t("co.kpi.approved")} value={signed(sumBy("approved"), currency, true)} hint={fmt(t("co.kpi.approvedHint"), { count: countBy("approved") })} tone="green" onClick={() => setStatus("approved")} />
        <Kpi label={t("co.kpi.pending")} value={signed(sumBy("pending"), currency, true)} hint={fmt(t("co.kpi.pendingHint"), { count: countBy("pending") })} tone="blue" onClick={() => setStatus("pending")} />
        {!isOwner ? <Kpi label={t("co.status.draft")} value={countBy("draft")} hint={money(sumBy("draft"), currency)} tone="amber" onClick={() => setStatus("draft")} /> : null}
        <Kpi label={t("co.status.rejected")} value={countBy("rejected")} hint={fmt(t("co.kpi.rejectedHint"), { amount: money(sumBy("rejected"), currency) })} tone="red" onClick={() => setStatus("rejected")} />
        <Kpi label={t("co.kpi.days")} value={`+${daysAdded} d`} hint={t("co.kpi.daysHint")} />
      </div>

      {!isOwner && cos.length ? (
        <Panel title={t("co.matrix.title")} className="m-panel-flush">
          <div style={{ overflowX: "auto" }}>
            <table className="m-table m-co-matrix">
              <thead><tr><th>{t("co.col.type")}</th>{statuses.map((s) => <th key={s} className="m-num">{t(coStatusKey(s))}</th>)}<th className="m-num">{t("bud.grandTotal")}</th></tr></thead>
              <tbody>
                {types.map((ty) => {
                  const of = cos.filter((c) => c.type === ty);
                  return (
                    <tr key={ty}>
                      <td className="m-strong">{t(typeKey(ty))}</td>
                      {statuses.map((s) => {
                        const sub = of.filter((c) => c.status === s);
                        return <td key={s} className="m-num">{sub.length ? <>{money(coTotal(sub), currency)} <span className="m-muted m-small">({sub.length})</span></> : <span className="m-muted">—</span>}</td>;
                      })}
                      <td className="m-num m-strong">{money(coTotal(of), currency)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : null}

      <div className="m-toolbar">
        <SearchInput value={q} onChange={setQ} placeholder={t("co.search")} />
        <Select value={status} onChange={setStatus} placeholder={t("co.filter.allStatuses")} options={statuses.map((s) => ({ value: s, label: t(coStatusKey(s)) }))} />
        {!isOwner ? <Select value={type} onChange={setType} placeholder={t("co.filter.allTypes")} options={types.map((ty) => ({ value: ty, label: t(typeKey(ty)) }))} /> : null}
        {status || type || q ? <Button small variant="ghost" icon={<X size={14} />} onClick={() => { setStatus(""); setType(""); setQ(""); }}>{t("co.filter.clear")}</Button> : null}
        <div className="m-top-spacer" />
        <Button small variant="secondary" icon={<Download size={14} />} onClick={exportCsv} disabled={rows.length === 0}>{t("bud.exportCsv")}</Button>
      </div>

      <PendingCreates entries={creating} />
      {cos.length === 0 ? (
        creating.length ? null :
        <Panel><Empty icon={<Receipt size={28} />} title={t("co.empty.title")}>{isOwner ? t("co.empty.owner") : t("co.empty.text")}</Empty></Panel>
      ) : rows.length === 0 ? (
        <Panel><Empty title={t("co.empty.filtered")} /></Panel>
      ) : (
        <div className="m-table-wrap">
          <table className="m-table">
            <thead><tr><th>{t("co.col.number")}</th><th>{t("co.col.title")}</th><th>{t("co.col.type")}</th><th>{t("co.col.status")}</th><th className="m-num">{t("co.col.amount")}</th><th className="m-num">{t("co.col.days")}</th><th>{t("co.col.approver")}</th><th>{t("co.col.submitted")}</th><th>{t("co.col.decided")}</th></tr></thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.ItemId} className={cx("m-clickable", c.status === "void" && "m-co-void")} onClick={() => onNavigate(`/change-orders/${c.ItemId}`)}>
                  <td className="m-mono m-strong">{c.number}{c.revision ? <span className="m-muted m-small"> R{c.revision}</span> : null}</td>
                  <td>
                    <div className="m-strong">{c.title}</div>
                    <div className="m-muted m-small">{fmt(t(c.lines.length === 1 ? "co.lineCount1" : "co.lineCount"), { count: c.lines.length })}{c.reason ? ` · ${c.reason}` : ""}{c.rfiNumber ? ` · ${c.rfiNumber}` : ""}</div>
                  </td>
                  <td><Badge tone={c.type === "owner" ? "purple" : "teal"}>{t(typeKey(c.type))}</Badge></td>
                  <td><div className="m-row"><StatusBadge status={coBadge(c.status)} label={t(coStatusKey(c.status))} />{c.can.decide ? <Badge tone="amber">{t("co.yourAction")}</Badge> : null}{c.budgetState === "failed" ? <Badge tone="red">{t("co.budgetFailed")}</Badge> : null}</div></td>
                  <td className="m-num m-strong">{signed(c.total, currency)}</td>
                  <td className="m-num">{c.scheduleImpactDays ? `+${c.scheduleImpactDays}` : "—"}</td>
                  <td><PersonChip name={c.approverName || undefined} /></td>
                  <td>{fmtShortDate(c.submittedAt)}</td>
                  <td>{fmtShortDate(c.decidedAt)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr><td colSpan={4}>{t("bud.grandTotal")} ({rows.length})</td><td className="m-num">{signed(coTotal(rows), currency)}</td><td className="m-num">+{rows.reduce((s, c) => s + c.scheduleImpactDays, 0)}</td><td colSpan={3} /></tr>
            </tfoot>
          </table>
        </div>
      )}

      {showNew ? <CoDialog project={project} list={data} onClose={() => setShowNew(false)} onDone={(id) => { setShowNew(false); if (id) onNavigate(`/change-orders/${id}`); }} toast={toast} /> : null}
      <Toasts items={toasts} />
    </div>
  );
}

// ---------- the editor (new order, edit draft) ----------
type LineDraft = { key: number; costCodeId: string; description: string; amount: string };

function CoDialog({ project, list, existing, onClose, onDone, toast }: { project: ProjectRow; list: CoList; existing?: ChangeOrderRow; onClose: () => void; onDone: (id?: string) => void; toast: Toast }) {
  const { t } = useT();
  const act = useChangeOrderAction(project.ItemId);
  const queryClient = useQueryClient();
  const rfis = useRfiList(project.ItemId);
  const currency = list.budget?.currency || project.currency || "EUR";
  const codes = list.costCodes;
  const [title, setTitle] = useState(existing?.title ?? "");
  const [type, setType] = useState<CoType>(existing?.type ?? "owner");
  const [origin, setOrigin] = useState<CoOrigin>(existing?.origin ?? "other");
  const [rfiId, setRfiId] = useState(existing?.rfiId ?? "");
  const [reason, setReason] = useState(existing?.reason ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [internalNote, setInternalNote] = useState(existing?.internalNote ?? "");
  const [days, setDays] = useState(String(existing?.scheduleImpactDays ?? 0));
  const [lines, setLines] = useState<LineDraft[]>(() => existing?.lines.length ? existing.lines.map((l, i) => ({ key: i, costCodeId: l.costCodeId, description: l.description, amount: String(l.amount) })) : [{ key: 0, costCodeId: "", description: "", amount: "" }]);
  const approverOpts = type === "owner" ? list.approvers.owner : list.approvers.internal;
  const [approver, setApprover] = useState(existing?.approverUserId ?? "");
  const [files, setFiles] = useState<PickedFile[]>(existing?.attachments ?? []);
  const [uploading, setUploading] = useState(false);
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const requestLinks = useMemo(() => coUploadLinks(project.ItemId), [project.ItemId]);

  useEffect(() => {
    if (approver && !approverOpts.some((p) => p.userId === approver)) setApprover("");
    if (!approver && approverOpts.length === 1) setApprover(approverOpts[0]!.userId);
  }, [type, approverOpts, approver]);

  // An RFI with a cost impact pre-fills the title and the first line's amount.
  const rfiRows = (rfis.data?.rfis ?? []).filter((r) => r.status !== "void" && r.status !== "draft");
  const pickRfi = (id: string) => {
    setRfiId(id);
    const r = rfiRows.find((x) => x.ItemId === id);
    if (!r) return;
    if (!title.trim()) setTitle(r.subject);
    if (origin === "other") setOrigin("rfi");
    if (!reason.trim()) setReason(fmt(t("co.reasonFromRfi"), { number: r.number }));
    const amt = (r as { costImpactAmount?: number }).costImpactAmount;
    if (amt && lines.length === 1 && !lines[0]!.amount) setLines([{ ...lines[0]!, amount: String(amt) }]);
  };

  const parsed = lines.map((l) => ({ costCodeId: l.costCodeId, description: l.description.trim(), amount: Number(l.amount.replace(/\s/g, "").replace(",", ".")) }));
  const total = Math.round(parsed.reduce((s, l) => s + (Number.isFinite(l.amount) ? l.amount : 0), 0) * 100) / 100;
  const lineErr = parsed.some((l) => !l.costCodeId) ? t("co.err.lineCode") : parsed.some((l) => !Number.isFinite(l.amount) || l.amount === 0) ? t("co.err.lineAmount") : "";
  const err = !title.trim() ? t("co.err.title") : lines.length === 0 ? t("co.err.noLines") : lineErr;
  const submitErr = err || (!approver ? t("co.err.approver") : "");
  const number = existing?.number;

  const save = (submit: boolean) => {
    if (submit ? submitErr : err) return;
    const body: SaveInput = {
      changeOrderId: existing?.ItemId,
      clientRequestId: existing ? undefined : clientRequestId,
      title: title.trim(), type, origin, rfiId, reason: reason.trim(), description: description.trim(), internalNote,
      lines: parsed.map((l) => ({ costCodeId: l.costCodeId, description: l.description || undefined, amount: String(l.amount) })),
      scheduleImpactDays: Math.max(0, Math.round(Number(days) || 0)),
      approverUserId: approver,
      attachments: files,
      submit
    };
    // A draft is saved in the background and the form closes at once (A3). Sending it for approval waits for the server.
    if (!submit) {
      saveCoDraft(queryClient, project.ItemId, body,
        { lines: parsed.map((l) => ({ costCodeId: l.costCodeId, costCode: codes.find((c) => c.ItemId === l.costCodeId)?.code ?? "", description: l.description, amount: l.amount })), total, approverName: approverOpts.find((p) => p.userId === approver)?.displayName },
        existing ? `${existing.number} · ${body.title}` : body.title,
        (d) => toast(fmt(t("co.savedDraft"), { number: d.changeOrder.number })));
      onDone(existing?.ItemId);
      return;
    }
    act.mutate({ action: "save", ...body }, {
      onSuccess: (d) => {
        toast(submit ? fmt(t("co.submitted"), { number: d.changeOrder.number, who: d.changeOrder.approverName ?? "" }) : fmt(t("co.savedDraft"), { number: d.changeOrder.number }));
        onDone(d.changeOrder.ItemId);
      },
      onError: (e) => toast(refusalText(e, t("common.error")), "warn")
    });
  };
  const setLine = (key: number, patch: Partial<LineDraft>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const codeName = (id: string) => codes.find((c) => c.ItemId === id)?.name ?? "";

  return (
    <Dialog
      size="lg"
      title={<>{existing ? fmt(t("co.editTitle"), { number: number ?? "" }) : t("co.new")} <Badge tone="amber">{t("co.status.draft")}</Badge></>}
      onClose={onClose}
      footer={<>
        <span className="m-muted m-small" style={{ marginRight: "auto" }}>{err || fmt(t("co.totalLine"), { total: signed(total, currency) })}</span>
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="secondary" onClick={() => save(false)} disabled={!!err || uploading || act.isPending} busy={act.isPending && !(act.variables?.action === "save" && act.variables.submit)}>{t("co.saveDraft")}</Button>
        <Button icon={<Send size={14} />} onClick={() => save(true)} disabled={!!submitErr || uploading || act.isPending} busy={act.isPending && act.variables?.action === "save" && !!act.variables.submit} title={submitErr || undefined}>{t("co.submit")}</Button>
      </>}
    >
      <div className="m-stack-v" style={{ gap: 16 }}>
        {codes.length === 0 ? <Note tone="warn">{t("co.noCostCodes")}</Note> : null}
        <div className="m-form">
          <Field label={t("co.col.title")} wide><input className="m-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("co.titlePlaceholder")} /></Field>
          <Field label={t("co.col.type")} hint={type === "owner" ? (list.approverSetting === "project-manager" ? t("co.typeHint.ownerPm") : t("co.typeHint.owner")) : t("co.typeHint.internal")}>
            <Select value={type} onChange={(v) => setType(v as CoType)} options={[{ value: "owner", label: t("co.type.owner") }, { value: "internal", label: t("co.type.internal") }]} />
          </Field>
          <Field label={t("co.field.origin")}>
            <Select value={origin} onChange={(v) => setOrigin(v as CoOrigin)} options={CO_ORIGINS.map((o) => ({ value: o, label: t(originKey(o)) }))} />
          </Field>
          <Field label={t("co.field.rfi")} wide hint={t("co.rfiHint")}>
            <Select value={rfiId} onChange={pickRfi} placeholder={t("co.noRfi")} options={rfiRows.map((r) => ({ value: r.ItemId, label: `${r.number} · ${r.subject}${(r as { costImpact?: string }).costImpact === "yes" ? ` · ${t("co.rfiCost")}` : ""}` }))} />
          </Field>
          <Field label={t("co.field.reason")} wide><textarea className="m-input" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t("co.reasonPlaceholder")} /></Field>
          <Field label={t("co.field.description")} wide><textarea className="m-input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("co.descriptionPlaceholder")} /></Field>
        </div>

        <div>
          <div className="m-row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
            <b>{t("co.lines.title")}</b>
            <Button small variant="secondary" icon={<Plus size={13} />} onClick={() => setLines((ls) => [...ls, { key: Date.now(), costCodeId: "", description: "", amount: "" }])} disabled={lines.length >= 100}>{t("co.lines.add")}</Button>
          </div>
          <div className="m-table-wrap">
            <table className="m-table m-co-lines">
              <thead><tr><th style={{ width: "34%" }}>{t("bud.col.code")}</th><th>{t("bud.col.description")}</th><th className="m-num" style={{ width: 150 }}>{fmt(t("bud.add.amount"), { currency })}</th><th style={{ width: 40 }} /></tr></thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.key}>
                    <td><Select value={l.costCodeId} onChange={(v) => setLine(l.key, { costCodeId: v, description: l.description || codeName(v) })} placeholder={t("co.lines.choose")} options={codes.map((c) => ({ value: c.ItemId, label: `${c.code} · ${c.name}` }))} /></td>
                    <td><input className="m-input" value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })} placeholder={codeName(l.costCodeId)} /></td>
                    <td><input className="m-input m-co-amount" inputMode="decimal" value={l.amount} onChange={(e) => setLine(l.key, { amount: e.target.value })} placeholder="0" /></td>
                    <td><button className="m-icon-btn" aria-label={t("co.lines.remove")} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} disabled={lines.length === 1}><Trash2 size={15} /></button></td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr><td colSpan={2}>{t("co.lines.total")}</td><td className="m-num">{signed(total, currency)}</td><td /></tr></tfoot>
            </table>
          </div>
          <p className="m-muted m-small" style={{ margin: "6px 0 0" }}>{t("co.lines.hint")}</p>
        </div>

        <div className="m-form">
          <Field label={t("co.field.days")}><input className="m-input" type="number" min={0} value={days} onChange={(e) => setDays(e.target.value)} /></Field>
          <Field label={t("co.col.approver")} hint={type === "owner" && list.approverSetting === "owner-viewer" ? t("co.approverHint.owner") : t("co.approverHint.pm")}>
            <Select value={approver} onChange={setApprover} placeholder={approverOpts.length ? t("co.chooseApprover") : t("co.noApprover")} options={approverOpts.map((p) => ({ value: p.userId, label: `${p.displayName}${p.companyName ? ` · ${p.companyName}` : ""}` }))} />
          </Field>
          <Field label={t("co.field.files")} wide hint={t("co.filesHint")}>
            <AttachmentPicker value={files} onChange={setFiles} requestLinks={requestLinks} onBusyChange={setUploading} toast={toast} compact />
          </Field>
          <Field label={t("co.field.internalNote")} wide hint={t("co.internalNoteHint")}><textarea className="m-input" rows={2} value={internalNote} onChange={(e) => setInternalNote(e.target.value)} /></Field>
        </div>
        {type === "owner" && approver ? <Note tone="info">{fmt(t("co.submitNote"), { who: approverOpts.find((p) => p.userId === approver)?.displayName ?? "" })}</Note> : null}
      </div>
    </Dialog>
  );
}

// ---------- the detail ----------
function Stepper({ status }: { status: CoStatus }) {
  const { t } = useT();
  const final: CoStatus = status === "rejected" ? "rejected" : status === "void" ? "void" : "approved";
  const steps: CoStatus[] = ["draft", "pending", final];
  const idx = status === "void" ? 2 : steps.indexOf(status);
  return (
    <div className="m-co-stepper">
      {steps.map((s, i) => {
        const done = i < idx || (i === idx && s === "approved");
        const current = i === idx && !done;
        return (
          <div key={s} className={cx("m-co-step", done && "m-co-step-done", current && "m-co-step-current", i === 2 && s === "rejected" && "m-co-step-bad", i === 2 && s === "void" && "m-co-step-void")}>
            <i>{s === "rejected" ? <X size={14} /> : s === "void" ? <Ban size={13} /> : done ? <Check size={14} /> : i + 1}</i>
            {s === "approved" ? t("co.step.decided") : t(coStatusKey(s))}
          </div>
        );
      })}
    </div>
  );
}

function CoDetailPage({ project, id, onNavigate }: { project: ProjectRow; id: string } & Nav) {
  const { t } = useT();
  const { items: toasts, toast } = useToasts();
  const detail = useChangeOrder(project.ItemId, id);
  const list = useChangeOrderList(project.ItemId);
  const act = useChangeOrderAction(project.ItemId);
  // This draft's changes still on their way to the server (A3); sending it for approval waits for them.
  const pendingHere = useCoOutbox(project.ItemId, id);
  const sendingHere = pendingHere.some((e) => e.state !== "failed");
  const [comment, setComment] = useState("");
  const [edit, setEdit] = useState(false);
  const [confirm, setConfirm] = useState<"void" | null>(null);
  const [voidReason, setVoidReason] = useState("");

  if (detail.isLoading) return <SkeletonPage kind="detail" label={t("common.loading")} />;
  if (detail.error || !detail.data) {
    return (
      <div>
        <button className="m-co-back" onClick={() => onNavigate("/change-orders")}><ArrowLeft size={14} /> {t("co.title")}</button>
        <Panel><Empty title={refusalText(detail.error, t("co.notFound"))}><Button variant="secondary" onClick={() => onNavigate("/change-orders")}>{t("co.backToLog")}</Button></Empty></Panel>
      </div>
    );
  }
  const d: CoDetail = detail.data;
  const co = d.changeOrder;
  const currency = d.budget?.currency || project.currency || "EUR";
  const can = co.can;
  const going = (action: string) => act.isPending && act.variables?.action === action;
  const run = (body: Parameters<typeof act.mutate>[0], done?: (d: CoDetail) => void) =>
    act.mutate(body, { onSuccess: (x) => done?.(x), onError: (e) => toast(refusalText(e, t("common.error")), "warn") });

  const timeline = d.history.map((h) => ({
    who: h.actorName || undefined,
    when: fmtDateTime(h.at),
    title: h.summary || h.action,
    body: h.reason ? `“${h.reason}”` : undefined,
    tone: (h.toStatus === "approved" ? "green" : h.toStatus === "rejected" ? "red" : h.toStatus === "pending" ? "blue" : h.toStatus === "void" ? "gray" : "amber") as Tone
  }));

  return (
    <div>
      <div className="m-co-head">
        <div>
          <button className="m-co-back" onClick={() => onNavigate("/change-orders")}><ArrowLeft size={14} /> {t("co.title")}</button>
          <h1><span className="m-mono" style={{ fontSize: 20 }}>{co.number}</span>{co.revision ? <Badge tone="gray">R{co.revision}</Badge> : null} {co.title} <StatusBadge status={coBadge(co.status)} label={t(coStatusKey(co.status))} /> <SendingMark entries={pendingHere} /> <Badge tone={co.type === "owner" ? "purple" : "teal"}>{t(typeKey(co.type))}</Badge></h1>
          <div className="m-muted">{signed(co.total, currency)} · {fmt(t(co.lines.length === 1 ? "co.lineCount1" : "co.lineCount"), { count: co.lines.length })} · {co.scheduleImpactDays ? fmt(t("co.daysPlus"), { days: co.scheduleImpactDays }) : t("co.noSchedule")}</div>
        </div>
        <div className="m-actions">
          {can.edit ? <Button variant="secondary" onClick={() => setEdit(true)}>{t("co.editDraft")}</Button> : null}
          {can.submit ? <Button icon={<Send size={15} />} disabled={act.isPending || sendingHere} busy={going("submit")} onClick={() => run({ action: "submit", changeOrderId: co.ItemId }, (x) => toast(fmt(t("co.submitted"), { number: x.changeOrder.number, who: x.changeOrder.approverName ?? "" })))}>{t("co.submit")}</Button> : null}
          {can.withdraw ? <Button variant="secondary" icon={<Undo2 size={15} />} disabled={act.isPending} busy={going("withdraw")} onClick={() => run({ action: "withdraw", changeOrderId: co.ItemId }, () => toast(fmt(t("co.withdrawn"), { number: co.number })))}>{t("co.withdraw")}</Button> : null}
          {can.revise ? <Button icon={<RefreshCw size={15} />} disabled={act.isPending} busy={going("revise")} onClick={() => run({ action: "revise", changeOrderId: co.ItemId }, (x) => toast(fmt(t("co.revised"), { number: x.changeOrder.number, rev: x.changeOrder.revision })))}>{t("co.revise")}</Button> : null}
          {can.retryApply ? <Button variant="danger" icon={<RefreshCw size={15} />} disabled={act.isPending} busy={going("retryApply")} onClick={() => run({ action: "retryApply", changeOrderId: co.ItemId }, (x) => toast(x.changeOrder.budgetState === "applied" ? t("co.budgetApplied") : t("co.budgetStillFailed"), x.changeOrder.budgetState === "applied" ? undefined : "warn"))}>{t("co.retryApply")}</Button> : null}
          {can.void ? <Button variant="ghost" icon={<Ban size={15} />} disabled={sendingHere} onClick={() => setConfirm("void")} title={t("co.voidHint")}>{t("co.void")}</Button> : null}
        </div>
      </div>
      <OutboxNote entries={pendingHere} />

      <Stepper status={co.status} />
      {co.budgetState === "failed" ? <Note tone="danger">{fmt(t("co.budgetFailedNote"), { error: co.budgetError ?? "" })}</Note> : null}

      <div className="m-grid m-grid-main">
        <div>
          <Panel title={t("co.details")}>
            <KeyValue items={[
              [t("co.col.type"), co.type === "owner" ? t("co.typeLong.owner") : t("co.typeLong.internal")],
              [t("co.field.origin"), t(originKey(co.origin ?? "other"))],
              [t("co.field.reason"), co.reason || "—"],
              [t("co.col.created"), <span key="c">{fmtDate(co.createdAt)} · {co.createdByName}</span>],
              [t("co.col.submitted"), co.submittedAt ? <span key="s">{fmtDate(co.submittedAt)}{co.dueDate ? <span className="m-muted"> · {fmt(t("co.dueBy"), { date: fmtDate(co.dueDate) })}</span> : null}</span> : "—"],
              [t("co.col.approver"), <PersonChip key="a" name={co.approverName || undefined} sub={co.type === "owner" ? t("co.approverHint.owner") : t("co.approverHint.pm")} />],
              [t("co.col.decided"), co.decidedAt ? <span key="d">{fmtDate(co.decidedAt)} · {co.decidedByName}</span> : "—"],
              [t("co.field.rfi"), co.rfiId ? <button key="r" className="m-link" onClick={() => onNavigate(`/rfis/${co.rfiId}`)}>{co.rfiNumber}</button> : "—"],
              [t("co.field.days"), co.scheduleImpactDays ? fmt(t("co.daysPlus"), { days: co.scheduleImpactDays }) : t("co.none")]
            ]} />
            {co.description ? <p className="m-co-description">{co.description}</p> : null}
            {co.decisionComment ? <div style={{ marginTop: 12 }}><Note tone={co.status === "rejected" ? "danger" : "good"}><b>{t("co.decisionComment")}:</b> {co.decisionComment}</Note></div> : null}
            {co.voidReason ? <div style={{ marginTop: 12 }}><Note tone="warn"><b>{t("co.voidReason")}:</b> {co.voidReason}</Note></div> : null}
            {co.internalNote !== undefined ? <><hr className="m-sep" /><div className="m-field-label" style={{ marginBottom: 6 }}>{t("co.field.internalNote")}</div><p className="m-muted" style={{ margin: 0 }}>{co.internalNote || "—"}</p></> : null}
            <hr className="m-sep" />
            <div className="m-field-label" style={{ marginBottom: 6 }}>{t("co.field.files")}</div>
            {co.attachments.length ? <AttachmentList items={co.attachments} links={d.files} /> : <span className="m-muted">{t("co.none")}</span>}
          </Panel>

          <Panel title={t("co.lines.title")} className="m-panel-flush">
            <div style={{ overflowX: "auto" }}>
              <table className="m-table">
                <thead><tr><th>{t("bud.col.code")}</th><th>{t("bud.col.description")}</th><th className="m-num">{t("co.col.amount")}</th></tr></thead>
                <tbody>{co.lines.map((l, i) => <tr key={i}><td className="m-mono">{l.costCode}</td><td>{l.description}</td><td className="m-num">{signed(l.amount, currency)}</td></tr>)}</tbody>
                <tfoot><tr><td colSpan={2}>{t("co.lines.total")}</td><td className="m-num">{signed(co.total, currency)}</td></tr></tfoot>
              </table>
            </div>
          </Panel>

          <Panel title={t("co.impact.title")} className="m-panel-flush">
            <div style={{ padding: "12px 16px 0" }}>
              {co.status === "approved" && co.budgetState === "applied" ? <Note tone="good">{fmt(t("co.impact.applied"), { date: fmtDate(co.decidedAt) })}</Note>
                : co.status === "void" && co.budgetState === "reversed" ? <Note tone="warn">{t("co.impact.reversed")}</Note>
                : co.status === "rejected" || co.status === "void" ? <Note tone="warn">{t("co.impact.never")}</Note>
                : <Note tone="info">{t("co.impact.preview")}</Note>}
            </div>
            <div style={{ overflowX: "auto", marginTop: 12 }}>
              <table className="m-table">
                <thead><tr><th>{t("bud.col.code")}</th><th className="m-num">{t("co.impact.before")}</th><th className="m-num">{t("co.impact.change")}</th><th className="m-num">{t("co.impact.after")}</th></tr></thead>
                <tbody>
                  {d.impact.map((r) => (
                    <tr key={r.costCodeId}>
                      <td><span className="m-mono">{r.costCode}</span> <span className="m-muted m-small">{r.costCodeName}</span>{!r.onBudget ? <Badge tone="gray">{t("co.impact.notOnBudget")}</Badge> : null}</td>
                      <td className="m-num">{money(r.before, currency)}</td>
                      <td className={cx("m-num", r.amount > 0 ? "m-co-up" : "m-co-down")}>{signed(r.amount, currency)}</td>
                      <td className="m-num m-strong">{money(r.after, currency)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr><td>{t("bud.grandTotal")}</td><td className="m-num">{money(d.impact.reduce((s, r) => s + r.before, 0), currency)}</td><td className="m-num">{signed(co.total, currency)}</td><td className="m-num">{money(d.impact.reduce((s, r) => s + r.after, 0), currency)}</td></tr></tfoot>
              </table>
            </div>
            {!list.data?.ownerOnly ? <div style={{ padding: "8px 16px 14px" }}><button className="m-link m-small" onClick={() => onNavigate("/budget")}>{t("co.openBudget")}</button></div> : <div style={{ height: 8 }} />}
          </Panel>
        </div>

        <div>
          <Panel title={t("co.approval.title")}>
            {can.decide ? (
              <div className="m-stack-v">
                <Note tone="warn">{fmt(t("co.approval.waiting"), { total: signed(co.total, currency) })}{co.scheduleImpactDays ? ` ${fmt(t("co.approval.andDays"), { days: co.scheduleImpactDays })}` : ""}</Note>
                <Field label={t("co.approval.comment")}><textarea className="m-input" rows={3} value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t("co.approval.commentPlaceholder")} /></Field>
                <div className="m-row">
                  <Button variant="success" icon={<CheckCircle2 size={15} />} disabled={act.isPending} busy={going("approve")} onClick={() => run({ action: "approve", changeOrderId: co.ItemId, comment: comment.trim() }, (x) => { toast(fmt(t("co.approved"), { number: x.changeOrder.number, total: signed(x.changeOrder.total, currency) })); setComment(""); })}>{t("co.approve")}</Button>
                  <Button variant="danger" icon={<XCircle size={15} />} disabled={!comment.trim() || act.isPending} busy={going("reject")} title={!comment.trim() ? t("co.approval.needComment") : undefined} onClick={() => run({ action: "reject", changeOrderId: co.ItemId, comment: comment.trim() }, (x) => { toast(fmt(t("co.rejected"), { number: x.changeOrder.number }), "warn"); setComment(""); })}>{t("co.reject")}</Button>
                </div>
              </div>
            ) : (
              <div className="m-stack-v">
                <div className="m-row"><span className="m-muted m-small">{t("co.col.approver")}</span><PersonChip name={co.approverName || undefined} /></div>
                <p className="m-muted m-small" style={{ margin: 0 }}>
                  {co.status === "pending" ? fmt(t("co.approval.with"), { who: co.approverName ?? "", date: fmtDate(co.dueDate) })
                    : co.status === "draft" ? t("co.approval.draft")
                    : co.status === "approved" ? fmt(t("co.approval.done"), { who: co.decidedByName ?? "", date: fmtDate(co.decidedAt) })
                    : co.status === "rejected" ? fmt(t("co.approval.rejected"), { who: co.decidedByName ?? "", date: fmtDate(co.decidedAt) })
                    : t("co.approval.void")}
                </p>
                {co.decisionComment && co.status !== "pending" ? <Note tone={co.status === "rejected" ? "danger" : "good"}>{co.decisionComment}</Note> : null}
              </div>
            )}
          </Panel>
          <Panel title={t("co.history")}>
            {timeline.length ? <Timeline items={timeline} /> : <span className="m-muted">{t("co.none")}</span>}
          </Panel>
        </div>
      </div>

      {edit && list.data ? <CoDialog project={project} list={list.data} existing={co} onClose={() => setEdit(false)} onDone={() => setEdit(false)} toast={toast} /> : null}
      {confirm === "void" ? (
        <Dialog title={fmt(t("co.voidTitle"), { number: co.number })} size="sm" onClose={() => setConfirm(null)} footer={<><Button variant="secondary" onClick={() => setConfirm(null)}>{t("common.cancel")}</Button><Button variant="danger" icon={<Ban size={14} />} disabled={act.isPending || (co.status === "approved" && !voidReason.trim())} busy={going("void")} onClick={() => run({ action: "void", changeOrderId: co.ItemId, reason: voidReason.trim() }, () => { toast(fmt(t("co.voided"), { number: co.number }), "warn"); setConfirm(null); })}>{t("co.void")}</Button></>}>
          <div className="m-stack-v">
            <p style={{ margin: 0 }}>{t("co.voidText")}</p>
            {co.status === "approved" ? <Note tone="warn">{fmt(t("co.voidApproved"), { total: signed(-co.total, currency) })}</Note> : co.status === "pending" ? <Note tone="info">{fmt(t("co.voidPending"), { total: signed(co.total, currency) })}</Note> : <Note tone="info">{t("co.voidDraft")}</Note>}
            <Field label={co.status === "approved" ? t("co.voidReasonRequired") : t("co.voidReasonOptional")} wide><textarea className="m-input" rows={2} value={voidReason} onChange={(e) => setVoidReason(e.target.value)} /></Field>
          </div>
        </Dialog>
      ) : null}
      <Toasts items={toasts} />
    </div>
  );
}
