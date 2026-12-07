// Project settings (Block A, Part 1), built from the demo app's Settings page (mock/src/mock/pages/
// SettingsPage.tsx): the same left list of sections. Real now: General (the project's facts, the PM
// edits them; Block E), Workflow defaults (the due-date defaults new RFIs, punch items and submittals
// get), Working days (the calendar every due date reads; Block E), Trades (the trade categories punch
// items carry; the pin on a drawing takes the trade's colour), Checklists and Places (the Building ›
// Level › Room tree; Block E, in ProjectSettingsSections.tsx). Roles shows the shared permission
// table. The other sections say when they come.
// Everyone on the team may look; the project's own Project Manager saves (projects Function,
// updateSettings, permission project.update). The Function decides; the page only hides or explains.
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { AlertTriangle, Hash, ListChecks, MapPin, Plug, Plus, RotateCcw, Settings2, ShieldCheck, Tags, Timer, Wrench, X } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { DEFAULT_TRADES, MAX_TRADES, TRADE_CODE, TRADE_COLOUR, TRADE_NAME_MAX } from "../../lib/trades";
import { CHECKLIST_MAX_LINES, TEMPLATES_MAX, TEMPLATE_NAME_MAX, linesOf } from "../../lib/checklists";
import type { ChecklistTemplate } from "../../lib/checklists";
import type { TradeCategory } from "../../lib/trades";
import { ROLE_LABEL, isProjectRole } from "../../lib/roles";
import { Badge, Button, Empty, KeyValue, Note, PageTitle, Panel, Toasts, Toggle, cx, fmt, useToasts } from "../../shared/m/ui";
import type { ToastTone } from "../../shared/m/ui";
import { SkeletonPage } from "../../shared/m/Skeleton";
import { RolesTab } from "../company/RolesTab";
import { stageOf, useProjectSettings, useProjects, useUpdateProjectSettings } from "../projects/projectsApi";
import type { ProjectRow, ProjectSettingsView } from "../projects/projectsApi";
import { fmtDate } from "../projects/ProjectsPage";
import { refusalText } from "../punch/punchApi";
import { GeneralSection, PlacesSection } from "./ProjectSettingsSections";
import { SaveBar, SaveButton, SaveStatus } from "./SaveBar";
import type { SaveState } from "./SaveBar";
import "./Settings.css";

type Nav = { onNavigate: (path: string) => void; params?: string[] };
type T = (key: TranslationKey) => string;
type Section = "general" | "workflow" | "trades" | "checklists" | "numbering" | "costCodes" | "places" | "lists" | "roles" | "integrations" | "danger";

const SECTIONS: { key: Section; labelKey: TranslationKey; icon: ReactNode; later?: TranslationKey }[] = [
  { key: "general", labelKey: "pset.sec.general", icon: <Settings2 size={16} /> },
  { key: "workflow", labelKey: "pset.sec.workflow", icon: <Timer size={16} /> },
  { key: "trades", labelKey: "pset.sec.trades", icon: <Wrench size={16} /> },
  { key: "checklists", labelKey: "pset.sec.checklists", icon: <ListChecks size={16} /> },
  { key: "places", labelKey: "pset.sec.places", icon: <MapPin size={16} /> },
  { key: "numbering", labelKey: "pset.sec.numbering", icon: <Hash size={16} />, later: "coadmin.whenR2" },
  { key: "costCodes", labelKey: "pset.sec.costCodes", icon: <Tags size={16} />, later: "pset.when.budget" },
  { key: "lists", labelKey: "pset.sec.lists", icon: <ListChecks size={16} />, later: "pset.when.next" },
  { key: "roles", labelKey: "pset.sec.roles", icon: <ShieldCheck size={16} /> },
  { key: "integrations", labelKey: "pset.sec.integrations", icon: <Plug size={16} />, later: "coadmin.whenR2" },
  { key: "danger", labelKey: "pset.sec.danger", icon: <AlertTriangle size={16} />, later: "coadmin.whenR2" }
];

export function ProjectSettingsPage({ onNavigate, params = [] }: Nav) {
  const { t } = useT();
  const { query, ws, project, myRole } = useProjects();
  const { items: toasts, toast } = useToasts();
  const [section, setSection] = useState<Section>(() => (SECTIONS.some((s) => s.key === params[0]) ? (params[0] as Section) : "general"));
  const settings = useProjectSettings(project?.ItemId);

  if (query.isLoading || !ws) {
    if (query.error) return <Note tone="danger">{t("common.error")}: {(query.error as Error).message}</Note>;
    return <SkeletonPage kind="detail" label={t("common.loading")} kpis={false} />;
  }
  if (!project) {
    return (
      <div>
        <PageTitle title={t("pset.title")} />
        <Panel><Empty icon={<Settings2 size={26} />} title={t("dir.noProject")}><Button small onClick={() => onNavigate("/projects")}>{t("prj.title")}</Button></Empty></Panel>
      </div>
    );
  }

  const canEdit = settings.data?.canEdit ?? false;
  const archived = project.status === "archived";
  const stage = stageOf(project);
  const current = SECTIONS.find((s) => s.key === section) ?? SECTIONS[0]!;

  return (
    <div>
      <PageTitle
        title={t("pset.title")}
        subtitle={fmt(t("pset.subtitle"), { number: project.number, name: project.name })}
        actions={archived ? <Badge tone="gray">{t("pset.archivedTag")}</Badge> : <Badge tone="green">{t(`prj.stage.${stage}` as TranslationKey)}</Badge>}
      />
      {settings.error ? <div style={{ marginBottom: 12 }}><Note tone="danger">{refusalText(settings.error, t("common.error"))}</Note></div> : null}
      {settings.data && !canEdit ? <div style={{ marginBottom: 12 }}><Note tone="info">{t(archived ? "pset.archived" : "pset.readOnly")}</Note></div> : null}
      <div className="m-settings-layout">
        <nav className="m-settings-nav">
          {SECTIONS.map((s) => (
            <button key={s.key} type="button" className={cx(section === s.key && "m-settings-on", s.key === "danger" && "m-settings-danger")} onClick={() => setSection(s.key)}>
              {s.icon}{t(s.labelKey)}
            </button>
          ))}
        </nav>
        <div>
          {current.later ? <Note>{fmt(t("coadmin.notBuilt"), { when: t(current.later) })}</Note> : null}
          {section === "general" ? <GeneralSection t={t} project={project} general={settings.data?.general} canEdit={canEdit} myRole={myRole} toast={toast} /> : null}
          {section === "places" ? (settings.data ? <PlacesSection t={t} project={project} places={settings.data.settings.places ?? []} canEdit={canEdit} toast={toast} /> : settings.error ? null : <SkeletonPage kind="detail" label={t("common.loading")} kpis={false} />) : null}
          {section === "workflow" || section === "trades" || section === "checklists" ? (
            settings.data ? (
              section === "workflow"
                ? <Workflow t={t} projectId={project.ItemId} settings={settings.data.settings} canEdit={canEdit} toast={toast} />
                : section === "trades"
                  ? <Trades t={t} projectId={project.ItemId} settings={settings.data.settings} canEdit={canEdit} toast={toast} />
                  : <Checklists t={t} projectId={project.ItemId} settings={settings.data.settings} canEdit={canEdit} toast={toast} />
            ) : settings.error ? null : <SkeletonPage kind="detail" label={t("common.loading")} kpis={false} />
          ) : null}
          {section === "roles" ? <RolesTab /> : null}
        </div>
      </div>
      <Toasts items={toasts} />
    </div>
  );
}

// ---------- Workflow defaults: the due-date defaults ----------
type DayKey = "rfiDefaultDueWorkingDays" | "punchDefaultDueDays" | "submittalReviewWorkingDays";
const DAY_ROWS: { key: DayKey; labelKey: TranslationKey; hintKey: TranslationKey }[] = [
  { key: "rfiDefaultDueWorkingDays", labelKey: "pset.wf.rfi", hintKey: "pset.wf.rfiHint" },
  { key: "punchDefaultDueDays", labelKey: "pset.wf.punch", hintKey: "pset.wf.punchHint" },
  { key: "submittalReviewWorkingDays", labelKey: "pset.wf.sub", hintKey: "pset.wf.subHint" }
];

function Workflow({ t, projectId, settings, canEdit, toast }: { t: T; projectId: string; settings: ProjectSettingsView; canEdit: boolean; toast: (text: string, tone?: ToastTone) => void }) {
  const save = useUpdateProjectSettings(projectId);
  const saved = useMemo(() => ({ rfiDefaultDueWorkingDays: settings.rfiDefaultDueWorkingDays, punchDefaultDueDays: settings.punchDefaultDueDays, submittalReviewWorkingDays: settings.submittalReviewWorkingDays }), [settings]);
  const [days, setDays] = useState<Record<DayKey, number>>(saved);
  useEffect(() => setDays(saved), [saved]);
  const dirty = DAY_ROWS.some((r) => days[r.key] !== saved[r.key]);
  const valid = DAY_ROWS.every((r) => Number.isInteger(days[r.key]) && days[r.key] >= 1 && days[r.key] <= 60);
  const state: SaveState = { dirty, pending: save.isPending, saved: save.isSuccess && !dirty, blocked: valid ? undefined : t("pset.wf.range") };

  const submit = () => {
    const changes = Object.fromEntries(DAY_ROWS.filter((r) => days[r.key] !== saved[r.key]).map((r) => [r.key, days[r.key]]));
    save.mutate(changes, {
      onSuccess: () => toast(t("pset.wf.saved")),
      onError: (e) => toast(refusalText(e, t("common.error")), "warn")
    });
  };

  return (
    <Panel
      title={t("pset.wf.title")}
      actions={canEdit ? (
        <>
          <SaveStatus t={t} state={state} />
          <Button small variant="ghost" icon={<RotateCcw size={13} />} disabled={!dirty || save.isPending} onClick={() => setDays(saved)}>{t("pset.reset")}</Button>
          <SaveButton t={t} state={state} onSave={submit} />
        </>
      ) : undefined}
    >
      {DAY_ROWS.map((r) => (
        <div key={r.key} className="m-settings-rule">
          <div><b>{t(r.labelKey)}</b><small>{t(r.hintKey)}</small></div>
          <div className="m-row">
            <input
              className="m-input m-settings-num"
              type="number"
              min={1}
              max={60}
              value={days[r.key]}
              disabled={!canEdit}
              onChange={(e) => setDays({ ...days, [r.key]: Number(e.target.value) })}
              aria-label={t(r.labelKey)}
            />
            <span className="m-muted m-small">{t("pset.wf.workingDays")}</span>
          </div>
        </div>
      ))}
      {!valid ? <Note tone="warn">{t("pset.wf.range")}</Note> : null}
      <p className="m-muted m-small" style={{ marginBottom: 0, marginTop: 12 }}>{t("pset.wf.note")}</p>
      {canEdit ? <SaveBar t={t} state={state} onSave={submit} onReset={() => setDays(saved)} /> : null}
    </Panel>
  );
}

// ---------- Trades: the trade categories punch items carry ----------
type Row = TradeCategory & { id: number };
const PALETTE = ["#f59e0b", "#2563eb", "#0891b2", "#a16207", "#db2777", "#7c3aed", "#6b7280", "#b91c1c", "#475569", "#ca8a04", "#0d9488", "#16a34a", "#ea580c", "#64748b", "#1d4ed8"];
let nextId = 1;
const rowsOf = (list: readonly TradeCategory[]): Row[] => list.map((tr) => ({ ...tr, id: nextId++ }));
const plain = (rows: readonly Row[]): TradeCategory[] => rows.map(({ id: _id, ...tr }) => ({ ...tr, code: tr.code.toUpperCase(), name: tr.name.trim(), colour: tr.colour.toLowerCase() }));

/** Why a row can't be saved yet (a translation key), or "". */
function rowProblem(r: Row, all: Row[], t: T): string {
  const code = r.code.toUpperCase();
  if (!TRADE_CODE.test(code)) return t("pset.tr.codeRule");
  if (all.some((o) => o.id !== r.id && o.code.toUpperCase() === code)) return t("pset.tr.dupCode");
  if (r.name.trim().length < 2 || r.name.trim().length > TRADE_NAME_MAX) return fmt(t("pset.tr.nameRule"), { max: TRADE_NAME_MAX });
  if (!TRADE_COLOUR.test(r.colour)) return t("pset.tr.colourRule");
  return "";
}

function Trades({ t, projectId, settings, canEdit, toast }: { t: T; projectId: string; settings: ProjectSettingsView; canEdit: boolean; toast: (text: string, tone?: ToastTone) => void }) {
  const save = useUpdateProjectSettings(projectId);
  const [rows, setRows] = useState<Row[]>(() => rowsOf(settings.trades));
  useEffect(() => setRows(rowsOf(settings.trades)), [settings.trades]);
  const dirty = JSON.stringify(plain(rows)) !== JSON.stringify(settings.trades);
  const problems = rows.map((r) => rowProblem(r, rows, t));
  const noneOn = rows.length > 0 && !rows.some((r) => r.isActive);
  const valid = problems.every((p) => !p) && rows.length > 0 && !noneOn;
  // Why Save is off, in words: the first row with a problem (numbered as on screen), or the list rule.
  const firstBad = problems.findIndex(Boolean);
  const blocked = firstBad >= 0
    ? fmt(t("pset.tr.rowProblem"), { row: firstBad + 1, code: rows[firstBad]?.code || t("pset.tr.newRow"), problem: problems[firstBad] ?? "" })
    : !rows.length ? t("pset.tr.none") : noneOn ? t("pset.tr.keepOne") : undefined;
  const state: SaveState = { dirty, pending: save.isPending, saved: save.isSuccess && !dirty, blocked };

  const set = (id: number, change: Partial<TradeCategory>) => setRows(rows.map((r) => (r.id === id ? { ...r, ...change } : r)));
  const add = () => setRows([...rows, { id: nextId++, code: "", name: "", colour: PALETTE[rows.length % PALETTE.length]!, isActive: true }]);
  const submit = () => {
    save.mutate({ trades: plain(rows) }, {
      onSuccess: () => toast(t("pset.tr.saved")),
      onError: (e) => toast(refusalText(e, t("common.error")), "warn")
    });
  };

  return (
    <Panel
      title={t("pset.tr.title")}
      actions={canEdit ? (
        <>
          <SaveStatus t={t} state={state} />
          <Button small variant="ghost" icon={<RotateCcw size={13} />} disabled={save.isPending} onClick={() => setRows(rowsOf(DEFAULT_TRADES))} title={t("pset.tr.restoreHint")}>{t("pset.tr.restore")}</Button>
          <Button small variant="secondary" icon={<Plus size={13} />} disabled={rows.length >= MAX_TRADES || save.isPending} onClick={add}>{t("pset.tr.add")}</Button>
          <SaveButton t={t} state={state} onSave={submit} />
        </>
      ) : undefined}
    >
      <p className="m-muted m-small" style={{ marginTop: 0 }}>{t("pset.tr.text")}</p>
      {settings.tradesAreDefault ? <div style={{ marginBottom: 12 }}><Note tone="info">{t("pset.tr.default")}</Note></div> : null}
      <div className="m-table-wrap m-settings-trades">
        <table className="m-table">
          <thead>
            <tr>
              <th style={{ width: 60 }}>{t("pset.tr.col.colour")}</th>
              <th style={{ width: 90 }}>{t("pset.tr.col.code")}</th>
              <th>{t("pset.tr.col.name")}</th>
              <th className="m-hide-mobile">{t("pset.tr.col.preview")}</th>
              <th style={{ width: 110 }}>{t("pset.tr.col.on")}</th>
              {canEdit ? <th style={{ width: 44 }} /> : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.id} className={cx(!r.isActive && "m-settings-off")}>
                <td><input className="m-settings-colour" type="color" value={TRADE_COLOUR.test(r.colour) ? r.colour : "#6b7280"} disabled={!canEdit} onChange={(e) => set(r.id, { colour: e.target.value })} aria-label={t("pset.tr.col.colour")} /></td>
                <td>
                  <input className={cx("m-input m-settings-code", problems[i] && (problems[i] === t("pset.tr.codeRule") || problems[i] === t("pset.tr.dupCode")) && "m-settings-bad")} value={r.code} maxLength={3} disabled={!canEdit} placeholder={t("pset.tr.codePh")} onChange={(e) => set(r.id, { code: e.target.value.toUpperCase().replace(/[^A-Z]/g, "") })} aria-label={t("pset.tr.col.code")} />
                </td>
                <td>
                  <input className={cx("m-input", problems[i] && problems[i] !== t("pset.tr.codeRule") && problems[i] !== t("pset.tr.dupCode") && problems[i] !== t("pset.tr.colourRule") && "m-settings-bad")} value={r.name} maxLength={TRADE_NAME_MAX} disabled={!canEdit} placeholder={t("pset.tr.namePh")} onChange={(e) => set(r.id, { name: e.target.value })} aria-label={t("pset.tr.col.name")} />
                  {problems[i] ? <div className="m-small m-settings-bad m-settings-rowerr">{problems[i]}</div> : null}
                </td>
                <td className="m-hide-mobile">
                  <span className="m-settings-preview"><span className="m-dot" style={{ background: TRADE_COLOUR.test(r.colour) ? r.colour : "#6b7280" }} />{r.code.toUpperCase() || "··"}<span className="m-muted"> · {r.name.trim() || "…"}</span></span>
                </td>
                <td><Toggle checked={r.isActive} disabled={!canEdit} onChange={(v) => set(r.id, { isActive: v })} label={<span className="m-small">{t(r.isActive ? "pset.tr.on" : "pset.tr.off")}</span>} /></td>
                {canEdit ? <td><button type="button" className="m-icon-btn" title={t("pset.tr.remove")} aria-label={t("pset.tr.remove")} onClick={() => setRows(rows.filter((x) => x.id !== r.id))}><X size={15} /></button></td> : null}
              </tr>
            ))}
            {!rows.length ? <tr><td colSpan={canEdit ? 6 : 5} className="m-muted m-small">{t("pset.tr.none")}</td></tr> : null}
          </tbody>
        </table>
      </div>
      {noneOn ? <div style={{ marginTop: 12 }}><Note tone="warn">{t("pset.tr.keepOne")}</Note></div> : null}
      <p className="m-muted m-small" style={{ marginBottom: 0, marginTop: 12 }}>{t("pset.tr.offHint")} {t("pset.tr.removeHint")} {fmt(t("pset.tr.max"), { max: MAX_TRADES })}</p>
      {canEdit ? <SaveBar t={t} state={state} onSave={submit} onReset={() => setRows(rowsOf(settings.trades))} /> : null}
    </Panel>
  );
}

// ---------- checklist templates (Block A, Part 2) ----------
type TplRow = { key: number; id?: string; name: string; text: string };
let nextTpl = 1;
const tplRows = (list: ChecklistTemplate[]): TplRow[] => list.map((tp) => ({ key: nextTpl++, id: tp.id, name: tp.name, text: tp.items.join("\n") }));
const tplPlain = (rows: TplRow[]): ChecklistTemplate[] => rows.map((r) => ({ id: r.id ?? "", name: r.name.replace(/\s+/g, " ").trim(), items: linesOf(r.text) }));
const tplStored = (list: ChecklistTemplate[]) => list.map((tp) => ({ id: tp.id, name: tp.name, items: tp.items }));

function tplProblem(r: TplRow, all: TplRow[], t: T): string {
  const name = r.name.replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > TEMPLATE_NAME_MAX) return fmt(t("pset.cl.nameRule"), { max: TEMPLATE_NAME_MAX });
  if (all.some((o) => o.key !== r.key && o.name.replace(/\s+/g, " ").trim().toLowerCase() === name.toLowerCase())) return t("pset.cl.dupName");
  if (!linesOf(r.text).length) return t("pset.cl.linesRule");
  return "";
}

function Checklists({ t, projectId, settings, canEdit, toast }: { t: T; projectId: string; settings: ProjectSettingsView; canEdit: boolean; toast: (text: string, tone?: ToastTone) => void }) {
  const save = useUpdateProjectSettings(projectId);
  const [rows, setRows] = useState<TplRow[]>(() => tplRows(settings.punchChecklists));
  useEffect(() => setRows(tplRows(settings.punchChecklists)), [settings.punchChecklists]);
  const dirty = JSON.stringify(tplPlain(rows)) !== JSON.stringify(tplStored(settings.punchChecklists));
  const problems = rows.map((r) => tplProblem(r, rows, t));
  const valid = problems.every((p) => !p);
  const firstBad = problems.findIndex(Boolean);
  const state: SaveState = { dirty, pending: save.isPending, saved: save.isSuccess && !dirty, blocked: firstBad >= 0 ? fmt(t("pset.cl.rowProblem"), { row: firstBad + 1, problem: problems[firstBad] ?? "" }) : undefined };
  const set = (key: number, change: Partial<TplRow>) => setRows(rows.map((r) => (r.key === key ? { ...r, ...change } : r)));
  const submit = () => {
    save.mutate({ punchChecklists: tplPlain(rows) }, {
      onSuccess: () => toast(t("pset.cl.saved")),
      onError: (e) => toast(refusalText(e, t("common.error")), "warn")
    });
  };
  return (
    <Panel
      title={t("pset.cl.title")}
      actions={canEdit ? (
        <>
          <SaveStatus t={t} state={state} />
          <Button small variant="secondary" icon={<Plus size={13} />} disabled={rows.length >= TEMPLATES_MAX || save.isPending} onClick={() => setRows([...rows, { key: nextTpl++, name: "", text: "" }])}>{t("pset.cl.add")}</Button>
          <SaveButton t={t} state={state} onSave={submit} />
        </>
      ) : undefined}
    >
      <p className="m-muted m-small" style={{ marginTop: 0 }}>{t("pset.cl.text")}</p>
      {!rows.length ? <Note tone="info">{t("pset.cl.none")}</Note> : null}
      <div className="m-settings-templates">
        {rows.map((r, i) => (
          <div key={r.key} className="m-settings-template">
            <div className="m-settings-template-head">
              <input className={cx("m-input", problems[i] && problems[i] !== t("pset.cl.linesRule") && "m-settings-bad")} value={r.name} maxLength={TEMPLATE_NAME_MAX} disabled={!canEdit} placeholder={t("pset.cl.namePh")} aria-label={t("pset.cl.name")} onChange={(e) => set(r.key, { name: e.target.value })} />
              <span className="m-small m-muted">{fmt(t("pset.cl.count"), { count: linesOf(r.text).length })}</span>
              {canEdit ? <button type="button" className="m-icon-btn" title={t("pset.cl.remove")} aria-label={t("pset.cl.remove")} onClick={() => setRows(rows.filter((x) => x.key !== r.key))}><X size={15} /></button> : null}
            </div>
            <textarea className="m-input" value={r.text} rows={Math.min(Math.max(linesOf(r.text).length + 1, 3), 12)} disabled={!canEdit} placeholder={t("pset.cl.linesPh")} aria-label={t("pset.cl.lines")} onChange={(e) => set(r.key, { text: e.target.value })} />
            {problems[i] ? <div className="m-small m-settings-bad">{problems[i]}</div> : null}
          </div>
        ))}
      </div>
      <p className="m-muted m-small" style={{ marginBottom: 0, marginTop: 12 }}>{fmt(t("pset.cl.max"), { max: TEMPLATES_MAX, lines: CHECKLIST_MAX_LINES })}</p>
      {canEdit ? <SaveBar t={t} state={state} onSave={submit} onReset={() => setRows(tplRows(settings.punchChecklists))} /> : null}
    </Panel>
  );
}
