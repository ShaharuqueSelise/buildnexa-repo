// Project settings, Block E Part 1: General (the project's facts, now editable). Places moved to
// PlacesSection.tsx (13 Dec 2026). Everyone on the team may
// look; the project's own Project Manager saves (projects Function: saveGeneral). The
// Function decides; the page only hides or explains. (The Working days section, with its weekend
// toggles and holiday presets, was removed on 7 Dec 2026: working days are Monday to Friday.)
import { useEffect, useMemo, useState } from "react";
import { RotateCcw } from "lucide-react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { ROLE_LABEL, isProjectRole } from "../../lib/roles";
import { Button, Field, KeyValue, Panel, Select } from "../../shared/m/ui";
import type { ToastTone } from "../../shared/m/ui";
import { stageOf, useSaveGeneral } from "../projects/projectsApi";
import type { ProjectGeneralView, ProjectRow } from "../projects/projectsApi";
import { fmtDate } from "../projects/ProjectsPage";
import { refusalText } from "../punch/punchApi";
import { SaveBar, SaveButton, SaveStatus } from "./SaveBar";
import type { SaveState } from "./SaveBar";
import { CURRENCIES, COUNTRIES, LOCALES, countryName, deviceLocale, localeName, timeZones as regionTimeZones, withCurrent } from "../../lib/region";

type T = (key: TranslationKey) => string;
type Toast = (text: string, tone?: ToastTone) => void;

const STAGES = ["preconstruction", "construction", "closeout"];
// Zones, currencies, countries and locales: the US + Germany lists in lib/region.ts.
const timeZones = () => regionTimeZones();

// ---------- General ----------
export function GeneralSection({ t, project, general, canEdit, myRole, toast }: { t: T; project: ProjectRow; general?: ProjectGeneralView; canEdit: boolean; myRole?: string; toast: Toast }) {
  const save = useSaveGeneral(project.ItemId);
  const [form, setForm] = useState<ProjectGeneralView | undefined>(general);
  useEffect(() => setForm(general), [general]);
  const zones = useMemo(timeZones, []);
  const role = isProjectRole(myRole) ? t(ROLE_LABEL[myRole].label) : <span className="m-muted">—</span>;

  if (!general || !form || !canEdit) {
    return (
      <Panel title={t("pset.general.title")}>
        <KeyValue items={[
          [t("pset.general.number"), <span key="n" className="m-mono m-strong">{project.number}</span>],
          [t("pset.general.name"), project.name],
          [t("pset.general.client"), project.clientName || <span className="m-muted">—</span>],
          [t("pset.general.type"), project.projectType || <span className="m-muted">—</span>],
          [t("pset.general.address"), [project.address?.street, project.address?.city].filter(Boolean).join(", ") || <span className="m-muted">—</span>],
          [t("pset.general.dates"), `${fmtDate(project.startDate)} → ${fmtDate(project.endDate)}`],
          [t("pset.general.stage"), t(`prj.stage.${stageOf(project)}` as TranslationKey)],
          [t("pset.general.currency"), project.currency || <span className="m-muted">—</span>],
          [t("pset.general.timezone"), project.timezone || "UTC"],
          [t("pset.general.locale"), project.locale || deviceLocale()],
          [t("pset.general.myRole"), role]
        ]} />
      </Panel>
    );
  }

  const set = <K extends keyof ProjectGeneralView>(k: K, v: ProjectGeneralView[K]) => setForm({ ...form, [k]: v });
  const changed = (Object.keys(form) as (keyof ProjectGeneralView)[]).filter((k) => form[k] !== general[k]);
  const nameOk = form.name.trim().length >= 2;
  const datesOk = Boolean(form.startDate && form.endDate && form.endDate > form.startDate);
  const streetOk = form.street.trim().length > 0;
  const valid = nameOk && datesOk && streetOk;
  const dirty = changed.length > 0;
  const state: SaveState = { dirty, pending: save.isPending, saved: save.isSuccess && !dirty, blocked: !nameOk ? t("pset.general.nameRule") : !streetOk ? t("pset.general.streetRule") : !datesOk ? t("pset.general.datesRule") : undefined };
  const submit = () => {
    const patch = Object.fromEntries(changed.map((k) => [k, form[k]]));
    save.mutate(patch, { onSuccess: () => toast(t("pset.general.saved")), onError: (e) => toast(refusalText(e, t("common.error")), "warn") });
  };
  const input = (k: keyof ProjectGeneralView, extra: Partial<React.InputHTMLAttributes<HTMLInputElement>> = {}) => (
    <input className="m-input" value={form[k]} onChange={(e) => set(k, e.target.value)} {...extra} />
  );

  return (
    <Panel
      title={t("pset.general.title")}
      actions={(
        <>
          <SaveStatus t={t} state={state} />
          <Button small variant="ghost" icon={<RotateCcw size={13} />} disabled={!changed.length || save.isPending} onClick={() => setForm(general)}>{t("pset.reset")}</Button>
          <SaveButton t={t} state={state} onSave={submit} />
        </>
      )}
    >
      <p className="m-muted m-small" style={{ marginTop: 0 }}>{t("pset.general.edit")}</p>
      <div className="m-form">
        <Field label={t("pset.general.number")}><input className="m-input m-mono" value={general.number} disabled /></Field>
        <Field label={t("pset.general.name")} hint={!nameOk ? <span className="m-settings-bad">{t("pset.general.nameRule")}</span> : undefined}>{input("name", { maxLength: 120 })}</Field>
        <Field label={t("pset.general.client")}>{input("clientName", { maxLength: 200 })}</Field>
        <Field label={t("pset.general.type")}>{input("projectType", { maxLength: 200 })}</Field>
        <Field label={t("pset.general.street")} wide>{input("street", { maxLength: 200 })}</Field>
        <Field label={t("pset.general.postal")}>{input("postalCode", { maxLength: 20 })}</Field>
        <Field label={t("pset.general.city")}>{input("city", { maxLength: 200 })}</Field>
        <Field label={t("pset.general.country")}><Select value={form.country} onChange={(v) => set("country", v)} options={withCurrent(COUNTRIES, form.country).map((c) => ({ value: c, label: countryName(c) }))} /></Field>
        <Field label={t("pset.general.stage")}><Select value={form.stage} onChange={(v) => set("stage", v)} options={STAGES.map((s) => ({ value: s, label: t(`prj.stage.${s}` as TranslationKey) }))} /></Field>
        <Field label={t("pset.general.start")}>{input("startDate", { type: "date" })}</Field>
        <Field label={t("pset.general.end")} hint={!datesOk ? <span className="m-settings-bad">{t("pset.general.datesRule")}</span> : undefined}>{input("endDate", { type: "date", min: form.startDate })}</Field>
        <Field label={t("pset.general.currency")} hint={t("pset.general.currencyHint")}><Select value={form.currency} onChange={(v) => set("currency", v)} options={withCurrent(CURRENCIES, form.currency)} /></Field>
        <Field label={t("pset.general.timezone")}><Select value={form.timezone} onChange={(v) => set("timezone", v)} options={withCurrent(zones, form.timezone)} /></Field>
        <Field label={t("pset.general.locale")}><Select value={form.locale} onChange={(v) => set("locale", v)} options={withCurrent(LOCALES, form.locale).map((l) => ({ value: l, label: `${localeName(l)} · ${new Date(2001, 11, 31).toLocaleDateString(l)}` }))} /></Field>
        <Field label={t("pset.general.myRole")}><div style={{ paddingTop: 7 }}>{role}</div></Field>
      </div>
      <SaveBar t={t} state={state} onSave={submit} onReset={() => setForm(general)} />
    </Panel>
  );
}

