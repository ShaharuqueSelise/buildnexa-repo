// Budget (Block D, basic version), built from the demo app's Budget page
// (mock/src/mock/pages/BudgetPage.tsx, the Budget tab and the owner's summary): the cost codes,
// one line per cost code with its original amount, what approved change orders added and what
// pending ones would add, grouped by division; CSV import; the lock after which only change
// orders move the budget. The project manager edits, the owner's representative sees totals by
// division only. Not here (the deeper version): commitments, invoices, forecast to complete,
// snapshots, accounting sync.
import { Fragment, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Download, FileSpreadsheet, ListTree, Lock, Plus, Receipt, Trash2, Unlock, Upload, Wallet } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { parseCsv } from "../../lib/csv";
import { Badge, Button, Checkbox, Dialog, Empty, Field, Kpi, Note, PageTitle, Panel, SearchInput, Segmented, Select, StatusBadge, Toasts, cx, downloadCsv, fmt, useToasts } from "../../shared/m/ui";
import type { ToastTone } from "../../shared/m/ui";
import { SkeletonPage } from "../../shared/m/Skeleton";
import { useProjects } from "../projects/projectsApi";
import type { ProjectRow } from "../projects/projectsApi";
import { fmtDate, fmtShortDate } from "../projects/ProjectsPage";
import { mayViewBudget, money, refusalText, signed, useBudget, useBudgetAction } from "./budgetApi";
import type { BudgetChange, BudgetLineRow, BudgetView, CostCodeRow, ImportRow } from "./budgetApi";
import "./BudgetPage.css";

type T = (key: TranslationKey, fallback?: string) => string;
type Nav = { onNavigate: (path: string) => void; params?: string[] };
type Toast = (text: string, tone?: ToastTone) => void;

const CO_STATUS_LABEL: Record<string, TranslationKey> = { pending: "co.status.pending", approved: "co.status.approved" };
const CO_STATUS_BADGE: Record<string, string> = { pending: "Pending", approved: "Approved" };

export function BudgetPage({ onNavigate, params = [] }: Nav) {
  const { t } = useT();
  const { query, ws, project, myRole } = useProjects();
  if (query.isLoading || !ws) {
    if (query.error) return <Note tone="danger">{t("common.error")}: {(query.error as Error).message}</Note>;
    return <SkeletonPage kind="table" label={t("common.loading")} />;
  }
  if (!project) {
    return (
      <div>
        <PageTitle title={t("bud.title")} />
        <Panel><Empty icon={<Wallet size={26} />} title={t("dir.noProject")}><Button small onClick={() => onNavigate("/projects")}>{t("prj.title")}</Button></Empty></Panel>
      </div>
    );
  }
  if (!mayViewBudget(myRole)) {
    return (
      <div>
        <PageTitle title={t("bud.title")} />
        <Panel><Empty icon={<Wallet size={26} />} title={t("bud.notYourRole")} /></Panel>
      </div>
    );
  }
  return <BudgetBody project={project} onNavigate={onNavigate} params={params} />;
}

function BudgetBody({ project, onNavigate, params }: { project: ProjectRow } & Nav) {
  const { t } = useT();
  const { items: toasts, toast } = useToasts();
  const view = useBudget(project.ItemId);
  if (view.isLoading) return <SkeletonPage kind="table" label={t("common.loading")} />;
  if (view.error || !view.data) {
    return (
      <div>
        <PageTitle title={t("bud.title")} />
        <Note tone="danger">{refusalText(view.error, t("common.error"))}</Note>
      </div>
    );
  }
  const data = view.data;
  return (
    <div>
      {data.summaryOnly ? <OwnerSummary data={data} project={project} onNavigate={onNavigate} toast={toast} /> : <BudgetFull data={data} project={project} onNavigate={onNavigate} params={params} toast={toast} />}
      <Toasts items={toasts} />
    </div>
  );
}

// ---------- the project manager's budget ----------
type ViewFilter = "all" | "changes" | "fromCo";

function BudgetFull({ data, project, onNavigate, params = [], toast }: { data: BudgetView; project: ProjectRow; toast: Toast } & Nav) {
  const { t } = useT();
  const act = useBudgetAction(project.ItemId);
  const [q, setQ] = useState("");
  const [view, setView] = useState<ViewFilter>("all");
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [dialog, setDialog] = useState<"lock" | "unlock" | "add" | "import" | "codes" | null>(params[0] === "codes" ? "codes" : null);

  const budget = data.budget;
  const lines = data.lines ?? [];
  const costCodes = data.costCodes ?? [];
  const changes = data.changes ?? [];
  const currency = budget?.currency || project.currency || "EUR";
  const locked = budget?.status === "locked";
  const canManage = data.can.manage;
  const lockReason = !canManage ? (locked ? t("bud.lockedHint") : data.archived ? t("bud.archived") : t("bud.pmOnly")) : undefined;

  const changesByCode = useMemo(() => {
    const m = new Map<string, BudgetChange[]>();
    for (const c of changes) {
      const arr = m.get(c.costCodeId) ?? [];
      arr.push(c);
      m.set(c.costCodeId, arr);
    }
    return m;
  }, [changes]);

  const filtered = lines.filter((l) => {
    const s = q.trim().toLowerCase();
    if (s && !`${l.costCode} ${l.description} ${l.costCodeName} ${l.division}`.toLowerCase().includes(s)) return false;
    if (view === "changes") return l.approvedChanges !== 0 || l.pendingChanges !== 0;
    if (view === "fromCo") return l.createdByChangeOrder;
    return true;
  });
  const groups = groupByDivision(filtered);
  const total = sum(lines);
  const ft = sum(filtered);

  const saveOriginal = (line: BudgetLineRow) => {
    const raw = editValue.trim();
    setEditing(null);
    if (!raw) return;
    const v = Number(raw.replace(/[^\d.,-]/g, "").replace(",", "."));
    if (!Number.isFinite(v) || v < 0) { toast(t("bud.badAmount"), "warn"); return; }
    if (Math.round(v * 100) === Math.round(line.originalAmount * 100)) return;
    act.mutate({ action: "saveLine", costCodeId: line.costCodeId, originalAmount: raw.replace(/[^\d.,-]/g, "").replace(",", ".") }, {
      onSuccess: () => toast(fmt(t("bud.originalSet"), { code: line.costCode, amount: money(v, currency) })),
      onError: (e) => toast(refusalText(e, t("common.error")), "warn")
    });
  };

  const removeLine = (line: BudgetLineRow) => {
    act.mutate({ action: "removeLine", lineId: line.ItemId }, {
      onSuccess: () => toast(fmt(t("bud.lineRemoved"), { code: line.costCode })),
      onError: (e) => toast(refusalText(e, t("common.error")), "warn")
    });
  };

  const exportCsv = () => {
    downloadCsv(`${project.number}_budget_${data.today}.csv`, lines.map((l) => ({
      [t("bud.col.code")]: l.costCode, [t("bud.col.division")]: l.division, [t("bud.col.description")]: l.description, [t("bud.col.original")]: l.originalAmount,
      [t("bud.col.approved")]: l.approvedChanges, [t("bud.col.revised")]: l.revisedAmount, [t("bud.col.pending")]: l.pendingChanges, [t("bud.col.projected")]: l.projectedAmount
    })));
    toast(fmt(t("bud.csvDone"), { count: lines.length }));
  };

  return (
    <>
      <PageTitle
        title={t("bud.title")}
        subtitle={<>{project.name} · {fmt(t("bud.subtitle"), { currency })}</>}
        actions={<Badge tone={canManage || locked ? "blue" : "gray"}>{data.can.codes ? t("bud.badge.pm") : t("bud.badge.view")}</Badge>}
      />

      <div className="m-kpis">
        <Kpi label={t("bud.kpi.original")} value={money(total.original, currency, true)} hint={fmt(t("bud.kpi.originalHint"), { count: lines.length })} />
        <Kpi label={t("bud.kpi.approved")} value={signed(total.approved, currency, true)} hint={fmt(t("bud.kpi.approvedHint"), { count: data.counts?.approved ?? 0 })} tone="blue" onClick={() => onNavigate("/change-orders?status=approved")} />
        <Kpi label={t("bud.kpi.revised")} value={money(total.revised, currency, true)} hint={t("bud.kpi.revisedHint")} />
        <Kpi label={t("bud.kpi.pending")} value={signed(total.pending, currency, true)} hint={fmt(t("bud.kpi.pendingHint"), { count: data.counts?.pending ?? 0 })} tone={total.pending ? "amber" : undefined} onClick={() => onNavigate("/change-orders?status=pending")} />
        <Kpi label={t("bud.kpi.projected")} value={money(total.projected, currency, true)} hint={t("bud.kpi.projectedHint")} />
      </div>

      <div className={cx("m-budget-lock", locked ? "m-budget-lock-on" : "m-budget-lock-off")}>
        <div className="m-budget-lock-text">
          {locked ? <Lock size={20} /> : <Unlock size={20} />}
          <div>
            <b>{locked ? fmt(t("bud.lock.onTitle"), { date: fmtDate(budget?.lockedAt), who: budget?.lockedByName ?? "" }) : t("bud.lock.offTitle")}</b>
            <span>{locked ? t("bud.lock.onText") : t("bud.lock.offText")}</span>
          </div>
        </div>
        <div className="m-actions">
          {!locked ? (
            <Button icon={<Lock size={15} />} onClick={() => setDialog("lock")} disabled={!data.can.lock} title={!data.can.codes ? t("bud.pmOnly") : lines.length === 0 ? t("bud.lock.needLines") : undefined}>{t("bud.lock.button")}</Button>
          ) : (
            <>
              <Button variant="secondary" icon={<Receipt size={15} />} onClick={() => onNavigate("/change-orders?new=1")} disabled={!data.can.codes} title={!data.can.codes ? t("bud.pmOnly") : undefined}>{t("bud.newCo")}</Button>
              {data.can.unlock ? <Button variant="ghost" icon={<Unlock size={15} />} onClick={() => setDialog("unlock")}>{t("bud.unlock.button")}</Button> : null}
            </>
          )}
        </div>
      </div>

      <div className="m-toolbar">
        <SearchInput value={q} onChange={setQ} placeholder={t("bud.search")} />
        <Segmented<ViewFilter> value={view} onChange={setView} options={[{ key: "all", label: t("bud.view.all") }, { key: "changes", label: t("bud.view.changes") }, { key: "fromCo", label: t("bud.view.fromCo") }]} />
        <div className="m-top-spacer" />
        {data.can.codes ? <Button variant="secondary" small icon={<ListTree size={14} />} onClick={() => setDialog("codes")}>{fmt(t("bud.codes.button"), { count: costCodes.length })}</Button> : null}
        <Button variant="secondary" small icon={<Upload size={14} />} onClick={() => setDialog("import")} disabled={!!lockReason} title={lockReason}>{t("bud.import.button")}</Button>
        <Button variant="secondary" small icon={<Plus size={14} />} onClick={() => setDialog("add")} disabled={!!lockReason || costCodes.length === 0} title={lockReason ?? (costCodes.length === 0 ? t("bud.codes.none") : undefined)}>{t("bud.addLine")}</Button>
        <Button variant="secondary" small icon={<Download size={14} />} onClick={exportCsv} disabled={lines.length === 0}>{t("bud.exportCsv")}</Button>
      </div>
      <p className="m-muted m-small" style={{ margin: "-4px 0 10px" }}>{lockReason ?? t("bud.editHint")}</p>

      {costCodes.length === 0 && data.can.codes ? (
        <Note tone="info">
          <div className="m-budget-seed">
            <span>{t("bud.codes.seedText")}</span>
            <Button small onClick={() => act.mutate({ action: "seedCostCodes" }, { onSuccess: (r) => toast(fmt(t("bud.codes.seeded"), { count: r.added ?? 0 })), onError: (e) => toast(refusalText(e, t("common.error")), "warn") })} busy={act.isPending}>{t("bud.codes.seedButton")}</Button>
            <Button small variant="secondary" onClick={() => setDialog("codes")}>{t("bud.codes.own")}</Button>
          </div>
        </Note>
      ) : null}

      {lines.length === 0 ? (
        <Panel><Empty icon={<FileSpreadsheet size={28} />} title={t("bud.empty.title")}>{t("bud.empty.text")}</Empty></Panel>
      ) : filtered.length === 0 ? (
        <Panel><Empty title={t("bud.empty.filtered")} /></Panel>
      ) : (
        <div className="m-table-wrap" style={{ marginBottom: 16 }}>
          <table className="m-table m-budget-table">
            <thead>
              <tr>
                <th>{t("bud.col.code")}</th><th>{t("bud.col.description")}</th><th className="m-num">{t("bud.col.original")}</th><th className="m-num">{t("bud.col.approved")}</th>
                <th className="m-num">{t("bud.col.revised")}</th><th className="m-num">{t("bud.col.pending")}</th><th className="m-num">{t("bud.col.projected")}</th>{canManage ? <th style={{ width: 36 }} /> : null}
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => {
                const gt = sum(g.lines);
                return (
                  <Fragment key={g.division}>
                    <tr className="m-group-row">
                      <td colSpan={2}>{g.division || t("bud.noDivision")}</td>
                      <td className="m-num">{money(gt.original, currency)}</td><td className="m-num">{signed(gt.approved, currency)}</td>
                      <td className="m-num">{money(gt.revised, currency)}</td><td className="m-num">{signed(gt.pending, currency)}</td><td className="m-num">{money(gt.projected, currency)}</td>{canManage ? <td /> : null}
                    </tr>
                    {g.lines.map((l) => {
                      const cos = changesByCode.get(l.costCodeId) ?? [];
                      const isOpen = !!open[l.ItemId];
                      return (
                        <Fragment key={l.ItemId}>
                          <tr>
                            <td className="m-budget-code">
                              <button className="m-budget-expand" onClick={() => setOpen((o) => ({ ...o, [l.ItemId]: !isOpen }))} disabled={cos.length === 0} aria-label={t("bud.showChanges")} title={cos.length ? fmt(t("bud.changesOnLine"), { count: cos.length }) : t("bud.noChangesOnLine")}>
                                {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              </button>
                              <span className="m-mono">{l.costCode}</span>{" "}
                              {cos.length ? <Badge tone="gray">{cos.length}</Badge> : null}
                              {l.createdByChangeOrder ? <Badge tone="teal" title={t("bud.fromCoHint")}>{t("bud.fromCo")}</Badge> : null}
                            </td>
                            <td className="m-budget-desc">{l.description}{l.description !== l.costCodeName ? <span className="m-muted m-small"> · {l.costCodeName}</span> : null}</td>
                            <td className="m-num">
                              {editing === l.ItemId ? (
                                <input className="m-input m-budget-edit" autoFocus value={editValue} onChange={(e) => setEditValue(e.target.value)} onBlur={() => saveOriginal(l)} onKeyDown={(e) => { if (e.key === "Enter") saveOriginal(l); if (e.key === "Escape") setEditing(null); }} />
                              ) : (
                                <button className="m-budget-editbtn" disabled={!!lockReason} title={lockReason ?? t("bud.clickToEdit")} onClick={() => { setEditing(l.ItemId); setEditValue(String(l.originalAmount)); }}>{money(l.originalAmount, currency)}</button>
                              )}
                            </td>
                            <td className="m-num">{l.approvedChanges ? <span className={l.approvedChanges > 0 ? "m-budget-pos" : "m-budget-neg"}>{signed(l.approvedChanges, currency)}</span> : <span className="m-muted">—</span>}</td>
                            <td className="m-num m-strong">{money(l.revisedAmount, currency)}</td>
                            <td className="m-num">{l.pendingChanges ? <span className="m-budget-pending">{signed(l.pendingChanges, currency)}</span> : <span className="m-muted">—</span>}</td>
                            <td className="m-num">{money(l.projectedAmount, currency)}</td>
                            {canManage ? <td><button className="m-icon-btn" aria-label={t("bud.removeLine")} title={cos.length ? t("bud.removeInUse") : t("bud.removeLine")} disabled={cos.length > 0 || act.isPending} onClick={() => removeLine(l)}><Trash2 size={14} /></button></td> : null}
                          </tr>
                          {isOpen ? (
                            <tr className="m-budget-detail">
                              <td colSpan={canManage ? 8 : 7}>
                                <div className="m-budget-colist">
                                  <span className="m-small m-muted">{fmt(t("bud.changesTitle"), { code: l.costCode })}</span>
                                  {cos.map((c, i) => (
                                    <div key={`${c.changeOrderId}-${i}`} className="m-budget-colist-row">
                                      <button className="m-link m-mono" onClick={() => onNavigate(`/change-orders/${c.changeOrderId}`)}>{c.number}</button>
                                      <span>{c.title} <span className="m-muted m-small">· {t(c.type === "owner" ? "co.type.owner" : "co.type.internal")}{c.decidedAt ? ` · ${fmtShortDate(c.decidedAt)}` : ""}</span></span>
                                      <StatusBadge status={CO_STATUS_BADGE[c.status] ?? c.status} label={t(CO_STATUS_LABEL[c.status] ?? "co.status.pending")} />
                                      <span className="m-num m-strong">{signed(c.amount, currency)}</span>
                                    </div>
                                  ))}
                                  <span className="m-small m-muted">{t("bud.changesNote")}</span>
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </Fragment>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={2}>{t("bud.grandTotal")} {filtered.length !== lines.length ? <span className="m-muted m-small">({fmt(t("bud.filteredCount"), { count: filtered.length })})</span> : null}</td>
                <td className="m-num">{money(ft.original, currency)}</td><td className="m-num">{signed(ft.approved, currency)}</td>
                <td className="m-num">{money(ft.revised, currency)}</td><td className="m-num">{signed(ft.pending, currency)}</td><td className="m-num">{money(ft.projected, currency)}</td>{canManage ? <td /> : null}
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {dialog === "lock" ? (
        <Dialog title={t("bud.lock.button")} size="sm" onClose={() => setDialog(null)} footer={<><Button variant="secondary" onClick={() => setDialog(null)}>{t("common.cancel")}</Button><Button icon={<Lock size={15} />} busy={act.isPending} onClick={() => act.mutate({ action: "lock" }, { onSuccess: () => { toast(t("bud.lock.done")); setDialog(null); }, onError: (e) => toast(refusalText(e, t("common.error")), "warn") })}>{t("bud.lock.confirm")}</Button></>}>
          <div className="m-stack-v">
            <p style={{ margin: 0 }}>{fmt(t("bud.lock.question"), { amount: money(total.original, currency), count: lines.length })}</p>
            <Note tone="warn">{t("bud.lock.warning")}</Note>
          </div>
        </Dialog>
      ) : null}
      {dialog === "unlock" ? <UnlockDialog onClose={() => setDialog(null)} onSave={(reason, done) => act.mutate({ action: "unlock", reason }, { onSuccess: () => { toast(t("bud.unlock.done")); done(); }, onError: (e) => toast(refusalText(e, t("common.error")), "warn") })} busy={act.isPending} /> : null}
      {dialog === "add" ? <AddLineDialog costCodes={costCodes} lines={lines} currency={currency} onClose={() => setDialog(null)} onSave={(costCodeId, originalAmount, description, done) => act.mutate({ action: "saveLine", costCodeId, originalAmount, description }, { onSuccess: (r) => { toast(fmt(t("bud.lineAdded"), { code: r.lines?.find((l) => l.costCodeId === costCodeId)?.costCode ?? "" })); done(); }, onError: (e) => toast(refusalText(e, t("common.error")), "warn") })} busy={act.isPending} /> : null}
      {dialog === "import" ? <ImportDialog lines={lines} costCodes={costCodes} currency={currency} onClose={() => setDialog(null)} onImport={(rows, mode, done) => act.mutate({ action: "importLines", rows, mode }, { onSuccess: (r) => { toast(fmt(t("bud.import.done"), { added: r.added ?? 0, updated: r.updated ?? 0, unchanged: r.unchanged ?? 0 })); if (r.kept?.length) toast(fmt(t("bud.import.kept"), { codes: r.kept.join(", ") }), "warn"); done(); }, onError: (e) => toast(refusalText(e, t("common.error")), "warn") })} busy={act.isPending} /> : null}
      {dialog === "codes" && data.can.codes ? <CostCodesDialog costCodes={costCodes} onClose={() => setDialog(null)} act={act} toast={toast} /> : null}
    </>
  );
}

// ---------- the owner's summary ----------
function OwnerSummary({ data, project, onNavigate, toast }: { data: BudgetView; project: ProjectRow; toast: Toast } & Nav) {
  const { t } = useT();
  const b = data.budget;
  const currency = b?.currency || project.currency || "EUR";
  const divisions = data.divisions;
  const tot = divisions.reduce((s, g) => ({ original: s.original + g.originalAmount, approved: s.approved + g.approvedChanges, revised: s.revised + g.revisedAmount }), { original: 0, approved: 0, revised: 0 });
  const orders = data.ownerOrders ?? [];
  const awaiting = orders.filter((o) => o.status === "pending");
  return (
    <>
      <PageTitle
        title={t("bud.owner.title")}
        subtitle={<>{project.name} · {fmt(t("bud.owner.subtitle"), { currency })}</>}
        actions={<>
          <Badge tone="purple">{t("bud.owner.badge")}</Badge>
          <Button variant="secondary" small icon={<Download size={14} />} disabled={divisions.length === 0} onClick={() => { downloadCsv(`${project.number}_budget_summary.csv`, divisions.map((g) => ({ [t("bud.col.division")]: g.division, [t("bud.col.original")]: g.originalAmount, [t("bud.col.approved")]: g.approvedChanges, [t("bud.col.revised")]: g.revisedAmount }))); toast(fmt(t("bud.csvDone"), { count: divisions.length })); }}>{t("bud.exportCsv")}</Button>
        </>}
      />
      <div className="m-kpis">
        <Kpi label={t("bud.kpi.original")} value={money(tot.original, currency, true)} hint={b?.status === "locked" ? fmt(t("bud.owner.lockedOn"), { date: fmtDate(b.lockedAt) }) : t("bud.owner.notLocked")} />
        <Kpi label={t("bud.kpi.approved")} value={signed(tot.approved, currency, true)} tone="blue" hint={t("bud.owner.approvedHint")} />
        <Kpi label={t("bud.kpi.revised")} value={money(tot.revised, currency, true)} hint={t("bud.kpi.revisedHint")} />
        <Kpi label={t("bud.owner.awaiting")} value={awaiting.length} tone={awaiting.length ? "amber" : undefined} hint={awaiting.length ? signed(awaiting.reduce((s, o) => s + o.total, 0), currency) : t("bud.owner.nothingPending")} onClick={() => onNavigate("/change-orders")} />
      </div>
      <Note tone="info">{t("bud.owner.note")}</Note>
      <div className="m-grid m-grid-main" style={{ marginTop: 16 }}>
        <div className="m-table-wrap" style={{ alignSelf: "start" }}>
          {divisions.length === 0 ? <Panel><Empty icon={<Wallet size={26} />} title={t("bud.owner.empty")} /></Panel> : (
            <table className="m-table">
              <thead><tr><th>{t("bud.col.division")}</th><th className="m-num">{t("bud.col.original")}</th><th className="m-num">{t("bud.col.approved")}</th><th className="m-num">{t("bud.col.revised")}</th></tr></thead>
              <tbody>
                {divisions.map((g) => (
                  <tr key={g.division}><td>{g.division || t("bud.noDivision")}</td><td className="m-num">{money(g.originalAmount, currency)}</td><td className="m-num">{g.approvedChanges ? signed(g.approvedChanges, currency) : <span className="m-muted">—</span>}</td><td className="m-num m-strong">{money(g.revisedAmount, currency)}</td></tr>
                ))}
              </tbody>
              <tfoot><tr><td>{t("bud.grandTotal")}</td><td className="m-num">{money(tot.original, currency)}</td><td className="m-num">{signed(tot.approved, currency)}</td><td className="m-num">{money(tot.revised, currency)}</td></tr></tfoot>
            </table>
          )}
        </div>
        <Panel title={t("bud.owner.orders")} actions={<Button small variant="ghost" onClick={() => onNavigate("/change-orders")}>{t("bud.owner.openLog")}</Button>}>
          <div className="m-stack-v">
            {orders.length === 0 ? <span className="m-muted">{t("bud.owner.noOrders")}</span> : null}
            {orders.slice(0, 8).map((o) => (
              <button key={o.ItemId} className="m-link m-budget-ownerco" onClick={() => onNavigate(`/change-orders/${o.ItemId}`)}>
                <span><span className="m-mono">{o.number}</span> {o.title}</span>
                <span className="m-row"><span className="m-num">{signed(o.total, currency)}</span><StatusBadge status={coBadge(o.status)} label={t(coStatusKey(o.status))} /></span>
              </button>
            ))}
          </div>
        </Panel>
      </div>
    </>
  );
}

// ---------- dialogs ----------
function UnlockDialog({ onClose, onSave, busy }: { onClose: () => void; onSave: (reason: string, done: () => void) => void; busy: boolean }) {
  const { t } = useT();
  const [reason, setReason] = useState("");
  return (
    <Dialog title={t("bud.unlock.title")} size="sm" onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button><Button variant="danger" icon={<Unlock size={14} />} disabled={!reason.trim()} busy={busy} onClick={() => onSave(reason.trim(), onClose)}>{t("bud.unlock.button")}</Button></>}>
      <div className="m-stack-v">
        <Note tone="warn">{t("bud.unlock.warning")}</Note>
        <Field label={t("bud.unlock.reason")} wide><textarea className="m-input" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}

function AddLineDialog({ costCodes, lines, currency, onClose, onSave, busy }: { costCodes: CostCodeRow[]; lines: BudgetLineRow[]; currency: string; onClose: () => void; onSave: (costCodeId: string, originalAmount: string, description: string, done: () => void) => void; busy: boolean }) {
  const { t } = useT();
  const unused = costCodes.filter((c) => c.isActive && !lines.some((l) => l.costCodeId === c.ItemId));
  const [codeId, setCodeId] = useState(unused[0]?.ItemId ?? "");
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const code = costCodes.find((c) => c.ItemId === codeId);
  const n = Number(amount.replace(",", "."));
  const err = !codeId ? t("bud.add.chooseCode") : !amount.trim() || !Number.isFinite(n) || n < 0 ? t("bud.badAmount") : "";
  return (
    <Dialog title={t("bud.add.title")} onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button><Button disabled={!!err} busy={busy} onClick={() => onSave(codeId, amount.replace(",", "."), description.trim() || code?.name || "", onClose)}>{t("bud.addLine")}</Button></>}>
      <div className="m-form">
        <Field label={t("bud.col.code")} wide>
          <Select value={codeId} onChange={setCodeId} placeholder={unused.length ? t("bud.add.chooseCode") : t("bud.add.allUsed")} options={unused.map((c) => ({ value: c.ItemId, label: `${c.code} · ${c.name}${c.division ? ` (${c.division})` : ""}` }))} />
        </Field>
        <Field label={t("bud.col.description")} wide hint={t("bud.add.descriptionHint")}><input className="m-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder={code?.name ?? ""} /></Field>
        <Field label={fmt(t("bud.add.amount"), { currency })} wide><input className="m-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="250000" /></Field>
      </div>
      {err && amount ? <div style={{ marginTop: 12 }}><Note tone="warn">{err}</Note></div> : null}
    </Dialog>
  );
}

// Cost codes of the project: the standard list, the company's own, renames, retiring a code.
function CostCodesDialog({ costCodes, onClose, act, toast }: { costCodes: CostCodeRow[]; onClose: () => void; act: ReturnType<typeof useBudgetAction>; toast: Toast }) {
  const { t } = useT();
  const [editing, setEditing] = useState<CostCodeRow | null>(null);
  const [form, setForm] = useState({ code: "", name: "", division: "" });
  const [showInactive, setShowInactive] = useState(false);
  const start = (c?: CostCodeRow) => { setEditing(c ?? null); setForm({ code: c?.code ?? "", name: c?.name ?? "", division: c?.division ?? "" }); };
  const [adding, setAdding] = useState(false);
  const save = () => {
    act.mutate({ action: "saveCostCode", costCodeId: editing?.ItemId, code: form.code.trim(), name: form.name.trim(), division: form.division.trim() }, {
      onSuccess: () => { toast(fmt(t(editing ? "bud.codes.edited" : "bud.codes.added"), { code: form.code.trim() })); setAdding(false); setEditing(null); },
      onError: (e) => toast(refusalText(e, t("common.error")), "warn")
    });
  };
  const toggle = (c: CostCodeRow) => act.mutate({ action: "saveCostCode", costCodeId: c.ItemId, code: c.code, name: c.name, division: c.division, isActive: !c.isActive }, { onError: (e) => toast(refusalText(e, t("common.error")), "warn") });
  const shown = costCodes.filter((c) => showInactive || c.isActive);
  const formOpen = adding || editing !== null;
  return (
    <Dialog title={t("bud.codes.title")} size="lg" onClose={onClose} footer={<><Checkbox checked={showInactive} onChange={setShowInactive} label={t("bud.codes.showInactive")} /><span className="m-top-spacer" /><Button variant="secondary" onClick={onClose}>{t("common.close")}</Button></>}>
      <div className="m-stack-v">
        <p className="m-muted m-small" style={{ margin: 0 }}>{t("bud.codes.text")}</p>
        <div className="m-row">
          <Button small icon={<Plus size={13} />} onClick={() => { setAdding(true); start(); }} disabled={formOpen}>{t("bud.codes.add")}</Button>
          {costCodes.length === 0 ? <Button small variant="secondary" busy={act.isPending} onClick={() => act.mutate({ action: "seedCostCodes" }, { onSuccess: (r) => toast(fmt(t("bud.codes.seeded"), { count: r.added ?? 0 })), onError: (e) => toast(refusalText(e, t("common.error")), "warn") })}>{t("bud.codes.seedButton")}</Button> : null}
        </div>
        {formOpen ? (
          <div className="m-budget-codeform">
            <Field label={t("bud.col.code")}><input className="m-input m-mono" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="26 41 00" /></Field>
            <Field label={t("bud.codes.name")}><input className="m-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label={t("bud.col.division")}><input className="m-input" value={form.division} onChange={(e) => setForm({ ...form, division: e.target.value })} placeholder="26 Electrical" /></Field>
            <div className="m-row" style={{ alignSelf: "end" }}>
              <Button small onClick={save} disabled={!form.code.trim() || !form.name.trim()} busy={act.isPending}>{t("common.save")}</Button>
              <Button small variant="ghost" onClick={() => { setAdding(false); setEditing(null); }}>{t("common.cancel")}</Button>
            </div>
          </div>
        ) : null}
        <div className="m-table-wrap m-budget-codes">
          <table className="m-table">
            <thead><tr><th>{t("bud.col.code")}</th><th>{t("bud.codes.name")}</th><th>{t("bud.col.division")}</th><th>{t("bud.codes.active")}</th><th /></tr></thead>
            <tbody>
              {shown.length === 0 ? <tr><td colSpan={5} className="m-muted">{t("bud.codes.none")}</td></tr> : null}
              {shown.map((c) => (
                <tr key={c.ItemId} className={cx(!c.isActive && "m-budget-code-off")}>
                  <td className="m-mono">{c.code}</td><td>{c.name}</td><td className="m-muted">{c.division || "—"}</td>
                  <td><Checkbox checked={c.isActive} onChange={() => toggle(c)} /></td>
                  <td><Button small variant="ghost" onClick={() => { setAdding(false); start(c); }}>{t("common.edit")}</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Dialog>
  );
}

// ---------- CSV import ----------
type Mapping = { code: number; name: number; division: number; amount: number };
type RowCheck = { row: number; code: string; name: string; division: string; amount: string; errors: string[]; isNew: boolean };

const SAMPLE_CSV = "Code;Name;Division;Amount\n03 30 00;Cast-in-place concrete;03 Concrete;3100000\n05 12 00;Structural steel framing;05 Metals;1650000\n26 05 00;Power distribution;26 Electrical;1200000";

function guessMapping(header: string[], body: string[][]): Mapping {
  const low = header.map((h) => h.trim().toLowerCase());
  const find = (words: string[]) => low.findIndex((h) => words.some((w) => h.includes(w)));
  const looksLikeCode = (i: number) => body.slice(0, 5).filter((r) => /^[0-9]{2}[ .]?[0-9]{2}/.test((r[i] ?? "").trim())).length >= Math.min(2, body.length);
  const looksLikeNumber = (i: number) => body.slice(0, 5).filter((r) => /^[\d\s.,€-]+$/.test((r[i] ?? "").trim()) && /\d/.test(r[i] ?? "")).length >= Math.min(2, body.length);
  const cols = header.map((_, i) => i);
  let code = find(["code", "kostenstelle", "kst", "cost code", "nr"]);
  if (code < 0) code = cols.find(looksLikeCode) ?? 0;
  let amount = find(["amount", "budget", "betrag", "summe", "original", "eur", "total"]);
  if (amount < 0) amount = [...cols].reverse().find((i) => i !== code && looksLikeNumber(i)) ?? Math.min(cols.length - 1, 2);
  let name = find(["name", "item", "description", "beschreibung", "bezeichnung", "position", "title"]);
  if (name < 0) name = cols.find((i) => i !== code && i !== amount) ?? -1;
  let division = find(["division", "group", "gruppe", "gewerk", "section"]);
  if (division === code || division === amount || division === name) division = -1;
  return { code, name, division, amount };
}

function ImportDialog({ lines, costCodes, currency, onClose, onImport, busy }: { lines: BudgetLineRow[]; costCodes: CostCodeRow[]; currency: string; onClose: () => void; onImport: (rows: ImportRow[], mode: "merge" | "replace", done: () => void) => void; busy: boolean }) {
  const { t } = useT();
  const fileInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [hasHeader, setHasHeader] = useState(true);
  const [mode, setMode] = useState<"merge" | "replace">("merge");
  const [mapping, setMapping] = useState<Mapping | null>(null);

  const rows = useMemo(() => parseCsv(text, 600).filter((r) => r.some((c) => c.trim())), [text]);
  const header = hasHeader ? rows[0] ?? [] : (rows[0] ?? []).map((_, i) => `${t("bud.import.column")} ${i + 1}`);
  const body = hasHeader ? rows.slice(1) : rows;
  const map = mapping ?? (rows.length ? guessMapping(header, body) : { code: 0, name: 1, division: -1, amount: 2 });
  const colOpts = [{ value: "-1", label: "—" }, ...header.map((h, i) => ({ value: String(i), label: `${String.fromCharCode(65 + (i % 26))} · ${h || `(${t("bud.import.blank")})`}` }))];

  const checks: RowCheck[] = body.map((r, i) => {
    const code = (r[map.code] ?? "").trim().toUpperCase();
    const name = map.name >= 0 ? (r[map.name] ?? "").trim() : "";
    const division = map.division >= 0 ? (r[map.division] ?? "").trim() : "";
    const amount = (r[map.amount] ?? "").replace(/[€\s]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".");
    const errors: string[] = [];
    const known = costCodes.find((c) => c.code.toUpperCase() === code);
    if (!code || !/^[0-9A-Z][0-9A-Z .\-/]{0,19}$/.test(code)) errors.push(t("bud.import.badCode"));
    if (!known && !name) errors.push(t("bud.import.newNeedsName"));
    if (!amount) errors.push(t("bud.import.noAmount"));
    else if (!/^-?\d+(\.\d{1,2})?$/.test(amount) || Number(amount) < 0) errors.push(fmt(t("bud.import.badAmount"), { value: r[map.amount] ?? "" }));
    if (code && body.findIndex((o) => (o[map.code] ?? "").trim().toUpperCase() === code) !== i) errors.push(t("bud.import.duplicate"));
    return { row: i + (hasHeader ? 2 : 1), code, name, division, amount, errors, isNew: !known };
  });
  const bad = checks.filter((c) => c.errors.length > 0);
  const good = checks.filter((c) => c.errors.length === 0);
  const newLines = good.filter((g) => !lines.some((l) => l.costCode.toUpperCase() === g.code)).length;
  const newCodes = good.filter((g) => g.isNew).length;
  const unlisted = mode === "replace" ? lines.filter((l) => !good.some((g) => g.code === l.costCode.toUpperCase())).length : 0;

  const onFile = (f: File | undefined) => {
    if (!f) return;
    setFileName(f.name);
    setMapping(null);
    void f.text().then(setText);
  };

  return (
    <Dialog
      title={t("bud.import.title")}
      size="xl"
      onClose={onClose}
      footer={<>
        <span className="m-muted m-small" style={{ marginRight: "auto" }}>{rows.length ? fmt(t("bud.import.summary"), { good: good.length, bad: bad.length, newLines, newCodes }) : t("bud.import.hint")}{unlisted ? ` · ${fmt(t("bud.import.willRemove"), { count: unlisted })}` : ""}</span>
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button icon={<Upload size={14} />} disabled={good.length === 0} busy={busy} onClick={() => onImport(good.map((g) => ({ code: g.code, name: g.name || undefined, division: g.division || undefined, amount: g.amount })), mode, onClose)}>{fmt(t("bud.import.go"), { count: good.length })}</Button>
      </>}
    >
      <div className="m-stack-v" style={{ gap: 14 }}>
        <div className="m-budget-drop">
          <div>
            <b>{fileName || t("bud.import.noFile")}</b>
            <div className="m-muted m-small">{t("bud.import.formats")}</div>
          </div>
          <div className="m-row">
            <input ref={fileInput} type="file" accept=".csv,.txt,text/csv,text/plain" style={{ display: "none" }} onChange={(e) => onFile(e.target.files?.[0])} />
            <Button small variant="secondary" icon={<FileSpreadsheet size={13} />} onClick={() => fileInput.current?.click()}>{t("bud.import.chooseFile")}</Button>
            <Button small variant="ghost" onClick={() => { setText(SAMPLE_CSV); setFileName("sample.csv"); setMapping(null); }}>{t("bud.import.sample")}</Button>
          </div>
        </div>
        <Field label={t("bud.import.paste")} wide>
          <textarea className="m-input m-mono" rows={5} value={text} onChange={(e) => { setText(e.target.value); setMapping(null); }} placeholder={"03 30 00;Cast-in-place concrete;03 Concrete;3100000"} />
        </Field>
        {rows.length ? (
          <>
            <div className="m-budget-map">
              {(["code", "name", "division", "amount"] as (keyof Mapping)[]).map((k) => (
                <Field key={k} label={t(`bud.import.map.${k}` as TranslationKey)}>
                  <Select value={String(map[k])} onChange={(v) => setMapping({ ...map, [k]: Number(v) })} options={k === "division" || k === "name" ? colOpts : colOpts.slice(1)} />
                </Field>
              ))}
            </div>
            <div className="m-row m-row-wrap">
              <Checkbox checked={hasHeader} onChange={(v) => { setHasHeader(v); setMapping(null); }} label={t("bud.import.firstRowHeader")} />
              <Segmented<"merge" | "replace"> value={mode} onChange={setMode} options={[{ key: "merge", label: t("bud.import.merge") }, { key: "replace", label: t("bud.import.replace") }]} />
            </div>
            {mode === "replace" ? <Note tone="warn">{t("bud.import.replaceNote")}</Note> : null}
            <div className="m-table-wrap" style={{ maxHeight: 300, overflow: "auto" }}>
              <table className="m-table">
                <thead><tr><th>#</th><th>{t("bud.col.code")}</th><th>{t("bud.codes.name")}</th><th>{t("bud.col.division")}</th><th className="m-num">{fmt(t("bud.add.amount"), { currency })}</th><th>{t("bud.import.check")}</th></tr></thead>
                <tbody>
                  {checks.map((c) => (
                    <tr key={c.row} className={cx(c.errors.length > 0 && "m-budget-row-bad")}>
                      <td className="m-muted">{c.row}</td><td className="m-mono">{c.code}</td><td>{c.name || (c.isNew ? "" : <span className="m-muted">{costCodes.find((x) => x.code.toUpperCase() === c.code)?.name}</span>)}</td><td className="m-muted">{c.division}</td>
                      <td className="m-num">{c.amount}</td>
                      <td>{c.errors.length ? <span className="m-budget-neg m-small">{c.errors.join("; ")}</span> : <Badge tone={c.isNew ? "teal" : lines.some((l) => l.costCode.toUpperCase() === c.code) ? "blue" : "green"}>{c.isNew ? t("bud.import.newCode") : lines.some((l) => l.costCode.toUpperCase() === c.code) ? t("bud.import.updates") : t("bud.import.adds")}</Badge>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {bad.length ? <Note tone="warn">{fmt(t("bud.import.badNote"), { count: bad.length })}</Note> : null}
          </>
        ) : null}
      </div>
    </Dialog>
  );
}

// ---------- maths (one place so every view reconciles) ----------
type Totals = { original: number; approved: number; revised: number; pending: number; projected: number };
function sum(lines: BudgetLineRow[]): Totals {
  const z = { original: 0, approved: 0, revised: 0, pending: 0, projected: 0 };
  for (const l of lines) {
    z.original += l.originalAmount; z.approved += l.approvedChanges; z.revised += l.revisedAmount; z.pending += l.pendingChanges; z.projected += l.projectedAmount;
  }
  return Object.fromEntries(Object.entries(z).map(([k, v]) => [k, Math.round(v * 100) / 100])) as Totals;
}
function groupByDivision(lines: BudgetLineRow[]): { division: string; lines: BudgetLineRow[] }[] {
  const map = new Map<string, BudgetLineRow[]>();
  for (const l of lines) {
    const arr = map.get(l.division) ?? [];
    arr.push(l);
    map.set(l.division, arr);
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })).map(([division, ls]) => ({ division, lines: ls }));
}

/** Change order status → the shared badge's tone word and its label key (also used by the log). */
export const coBadge = (status: string) => ({ draft: "Draft", pending: "Pending", approved: "Approved", rejected: "Rejected", void: "Void" }[status] ?? status);
export const coStatusKey = (status: string): TranslationKey => (({ draft: "co.status.draft", pending: "co.status.pending", approved: "co.status.approved", rejected: "co.status.rejected", void: "co.status.void" } as Record<string, TranslationKey>)[status] ?? "co.status.draft");
