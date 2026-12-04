// Project settings, Block E Part 1: General (the project's facts, now editable), Working days (the
// weekdays off, public-holiday presets, custom days and shutdowns every due-date rule reads) and
// Places (the Building › Level › Room tree punch items, RFIs and crew rows pick from). Everyone on
// the team may look; the project's own Project Manager saves (projects Function: saveGeneral,
// saveCalendar, savePlaces). The Function decides; the page only hides or explains.
import { useEffect, useMemo, useState } from "react";
import { CalendarOff, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { HOLIDAY_PRESETS, holidaysFor, presetOf, projectYears } from "../../lib/holidays";
import { MAX_PLACES, parsePlaces, placeTree, placesToText } from "../../lib/places";
import type { Place } from "../../lib/places";
import { DEFAULT_WEEKEND, addDays, calendarOf, isWorkingDay, todayIso, workingDaysBetween } from "../../lib/workdays";
import type { HolidayRow } from "../../lib/workdays";
import { ROLE_LABEL, isProjectRole } from "../../lib/roles";
import { Badge, Button, Field, KeyValue, Note, Panel, Select, Toggle, cx, fmt } from "../../shared/m/ui";
import type { ToastTone } from "../../shared/m/ui";
import { stageOf, useSaveCalendar, useSaveGeneral, useSavePlaces } from "../projects/projectsApi";
import type { ProjectCalendarView, ProjectGeneralView, ProjectRow } from "../projects/projectsApi";
import { fmtDate } from "../projects/ProjectsPage";
import { refusalText } from "../punch/punchApi";

type T = (key: TranslationKey) => string;
type Toast = (text: string, tone?: ToastTone) => void;

const STAGES = ["preconstruction", "construction", "closeout"];
const CURRENCIES = ["EUR", "CHF", "USD", "GBP", "PLN", "CZK", "DKK", "SEK", "NOK"];
const COUNTRIES = ["DE", "AT", "CH"];
const LOCALES = ["de-DE", "de-AT", "de-CH", "en-GB", "en-US", "fr-FR", "it-IT"];
const FALLBACK_ZONES = ["Europe/Berlin", "Europe/Vienna", "Europe/Zurich", "Europe/London", "Europe/Paris", "Europe/Rome", "Europe/Madrid", "Europe/Amsterdam", "Europe/Warsaw", "Europe/Prague", "Europe/Copenhagen", "Europe/Stockholm", "Europe/Oslo", "UTC"];
function timeZones(): string[] {
  try {
    const all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone");
    if (all?.length) return all.filter((z) => z.startsWith("Europe/") || z === "UTC");
  } catch { /* older browsers */ }
  return FALLBACK_ZONES;
}
const withCurrent = (list: string[], value: string) => (value && !list.includes(value) ? [value, ...list] : list);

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
          [t("pset.general.currency"), project.currency || "EUR"],
          [t("pset.general.timezone"), project.timezone || "Europe/Berlin"],
          [t("pset.general.locale"), project.locale || "de-DE"],
          [t("pset.general.myRole"), role]
        ]} />
      </Panel>
    );
  }

  const set = <K extends keyof ProjectGeneralView>(k: K, v: ProjectGeneralView[K]) => setForm({ ...form, [k]: v });
  const changed = (Object.keys(form) as (keyof ProjectGeneralView)[]).filter((k) => form[k] !== general[k]);
  const nameOk = form.name.trim().length >= 2;
  const datesOk = Boolean(form.startDate && form.endDate && form.endDate > form.startDate);
  const valid = nameOk && datesOk && form.street.trim().length > 0;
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
          <Button small variant="ghost" icon={<RotateCcw size={13} />} disabled={!changed.length || save.isPending} onClick={() => setForm(general)}>{t("pset.reset")}</Button>
          <Button small disabled={!changed.length || !valid || save.isPending} onClick={submit}>{t("common.save")}</Button>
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
        <Field label={t("pset.general.country")}><Select value={form.country} onChange={(v) => set("country", v)} options={withCurrent(COUNTRIES, form.country)} /></Field>
        <Field label={t("pset.general.stage")}><Select value={form.stage} onChange={(v) => set("stage", v)} options={STAGES.map((s) => ({ value: s, label: t(`prj.stage.${s}` as TranslationKey) }))} /></Field>
        <Field label={t("pset.general.start")}>{input("startDate", { type: "date" })}</Field>
        <Field label={t("pset.general.end")} hint={!datesOk ? <span className="m-settings-bad">{t("pset.general.datesRule")}</span> : undefined}>{input("endDate", { type: "date", min: form.startDate })}</Field>
        <Field label={t("pset.general.currency")} hint={t("pset.general.currencyHint")}><Select value={form.currency} onChange={(v) => set("currency", v)} options={withCurrent(CURRENCIES, form.currency)} /></Field>
        <Field label={t("pset.general.timezone")}><Select value={form.timezone} onChange={(v) => set("timezone", v)} options={withCurrent(zones, form.timezone)} /></Field>
        <Field label={t("pset.general.locale")}><Select value={form.locale} onChange={(v) => set("locale", v)} options={withCurrent(LOCALES, form.locale)} /></Field>
        <Field label={t("pset.general.myRole")}><div style={{ paddingTop: 7 }}>{role}</div></Field>
      </div>
    </Panel>
  );
}

// ---------- Working days ----------
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const dayName = (d: number) => new Date(Date.UTC(2024, 0, 7 + d, 12)).toLocaleDateString(undefined, { weekday: "short", timeZone: "UTC" });
const sourceKind = (h: HolidayRow) => (h.source?.startsWith("preset:") ? "preset" : h.source === "shutdown" ? "shutdown" : "custom");
const KIND_TONE = { preset: "blue", custom: "amber", shutdown: "gray" } as const;

export function WorkingDaysSection({ t, project, calendar, canEdit, toast }: { t: T; project: ProjectRow; calendar?: ProjectCalendarView; canEdit: boolean; toast: Toast }) {
  const save = useSaveCalendar(project.ItemId);
  const saved = useMemo(() => ({ weekendDays: [...(calendar?.weekendDays ?? DEFAULT_WEEKEND)].sort(), holidays: [...(calendar?.holidays ?? [])].sort((a, b) => a.date.localeCompare(b.date)) }), [calendar]);
  const [weekend, setWeekend] = useState<number[]>(saved.weekendDays);
  const [holidays, setHolidays] = useState<HolidayRow[]>(saved.holidays);
  useEffect(() => { setWeekend(saved.weekendDays); setHolidays(saved.holidays); }, [saved]);
  const currentPreset = holidays.find((h) => h.source?.startsWith("preset:"))?.source?.slice(7) ?? "";
  const [preset, setPreset] = useState(currentPreset);
  useEffect(() => setPreset(currentPreset), [currentPreset]);
  const [showPast, setShowPast] = useState(false);
  const [day, setDay] = useState({ date: "", name: "" });
  const [shutdown, setShutdown] = useState({ from: "", to: "", name: "" });
  const today = todayIso();

  const dirty = JSON.stringify({ weekendDays: [...weekend].sort(), holidays }) !== JSON.stringify(saved);
  const valid = weekend.length < 7 && holidays.length <= 400;
  const cal = useMemo(() => calendarOf({ weekendDays: weekend, holidays }), [weekend, holidays]);
  const start = String(project.startDate ?? "").slice(0, 10);
  const end = String(project.endDate ?? "").slice(0, 10);
  const span = start && end ? workingDaysBetween(start, end, cal) : 0;
  const left = end ? workingDaysBetween(today, end, cal) : 0;

  const toggleDay = (d: number, working: boolean) => setWeekend(working ? weekend.filter((x) => x !== d) : [...weekend, d]);
  const addRows = (rows: HolidayRow[]) => {
    const have = new Set(holidays.map((h) => h.date));
    setHolidays([...holidays, ...rows.filter((r) => !have.has(r.date))].sort((a, b) => a.date.localeCompare(b.date)));
  };
  const applyPreset = () => {
    if (!preset) return;
    const kept = holidays.filter((h) => !h.source?.startsWith("preset:"));
    const have = new Set(kept.map((h) => h.date));
    setHolidays([...kept, ...holidaysFor(preset, projectYears(project.startDate, project.endDate)).filter((r) => !have.has(r.date))].sort((a, b) => a.date.localeCompare(b.date)));
  };
  const addDay = () => {
    if (!day.date) return;
    addRows([{ date: day.date, name: day.name.trim(), source: "custom" }]);
    setDay({ date: "", name: "" });
  };
  const shutdownOk = Boolean(shutdown.from && shutdown.to && shutdown.to >= shutdown.from && workingDaysBetween(addDays(shutdown.from, -1), shutdown.to, { weekend: cal.weekend, holidays: new Set() }) <= 120);
  const addShutdown = () => {
    if (!shutdownOk) return;
    const rows: HolidayRow[] = [];
    for (let d = shutdown.from; d <= shutdown.to; d = addDays(d, 1)) if (!cal.weekend.has(new Date(`${d}T12:00:00Z`).getUTCDay())) rows.push({ date: d, name: shutdown.name.trim(), source: "shutdown" });
    addRows(rows);
    setShutdown({ from: "", to: "", name: "" });
  };
  const submit = () => {
    const p = presetOf(preset);
    save.mutate({ weekendDays: [...weekend].sort(), holidays, ...(p ? { country: p.country, region: preset.includes("-") ? preset.slice(3).toUpperCase() : "" } : {}) }, {
      onSuccess: () => toast(t("pset.cal.saved")),
      onError: (e) => toast(refusalText(e, t("common.error")), "warn")
    });
  };

  const past = holidays.filter((h) => h.date < today);
  const shown = showPast ? holidays : holidays.filter((h) => h.date >= today);

  return (
    <Panel
      title={t("pset.cal.title")}
      actions={canEdit ? (
        <>
          <Button small variant="ghost" icon={<RotateCcw size={13} />} disabled={!dirty || save.isPending} onClick={() => { setWeekend(saved.weekendDays); setHolidays(saved.holidays); }}>{t("pset.reset")}</Button>
          <Button small disabled={!dirty || !valid || save.isPending} onClick={submit}>{t("common.save")}</Button>
        </>
      ) : undefined}
    >
      <p className="m-muted m-small" style={{ marginTop: 0 }}>{t("pset.cal.text")}</p>

      <div className="m-settings-rule">
        <div><b>{t("pset.cal.weekdays")}</b><small>{t("pset.cal.weekdaysHint")}</small></div>
        <div className="m-settings-days">
          {WEEK_ORDER.map((d) => <Toggle key={d} checked={!weekend.includes(d)} disabled={!canEdit} onChange={(v) => toggleDay(d, v)} label={dayName(d)} />)}
        </div>
      </div>
      {weekend.length >= 7 ? <Note tone="warn">{t("pset.cal.keepOne")}</Note> : null}
      {span ? <p className="m-muted m-small">{fmt(t("pset.cal.left"), { days: span, left: Math.max(0, left) })}</p> : null}

      <div className="m-settings-rule">
        <div><b>{t("pset.cal.preset")}</b><small>{t("pset.cal.applyHint")}</small></div>
        <div className="m-row">
          <Select value={preset} onChange={setPreset} placeholder={t("pset.cal.presetPh")} disabled={!canEdit} options={HOLIDAY_PRESETS.map((p) => ({ value: p.code, label: p.name }))} />
          {canEdit ? <Button small variant="ghost" disabled={!preset} onClick={applyPreset}>{t("pset.cal.apply")}</Button> : null}
        </div>
      </div>

      <div className="m-settings-rule" style={{ display: "block" }}>
        <b>{t("pset.cal.holidays")}</b>
        {holidays.length ? (
          <div className="m-table-wrap" style={{ marginTop: 8 }}>
            <table className="m-table m-settings-hol">
              <thead><tr><th>{t("pset.cal.col.date")}</th><th>{t("pset.cal.col.name")}</th><th>{t("pset.cal.col.kind")}</th><th /></tr></thead>
              <tbody>
                {shown.map((h) => {
                  const kind = sourceKind(h);
                  return (
                    <tr key={h.date} className={cx(h.date < today && "m-settings-past")}>
                      <td className="m-mono">{fmtDate(h.date)}</td>
                      <td>{h.name || <span className="m-muted">—</span>}</td>
                      <td><Badge tone={KIND_TONE[kind]}>{t(`pset.cal.kind.${kind}` as TranslationKey)}</Badge></td>
                      <td className="m-right">{canEdit ? <button type="button" className="m-icon-btn" aria-label={t("pset.cal.remove")} onClick={() => setHolidays(holidays.filter((x) => x.date !== h.date))}><Trash2 size={14} /></button> : null}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {past.length ? <button type="button" className="m-link m-small" style={{ marginTop: 6 }} onClick={() => setShowPast(!showPast)}>{showPast ? t("pset.cal.hidePast") : fmt(t("pset.cal.showPast"), { count: past.length })}</button> : null}
          </div>
        ) : <p className="m-muted m-small">{t("pset.cal.none")}</p>}
        {holidays.length > 400 ? <Note tone="warn">{fmt(t("pset.cal.max"), { max: 400 })}</Note> : null}
      </div>

      {canEdit ? (
        <>
          <div className="m-settings-addrow">
            <Field label={t("pset.cal.addDay")}><input className="m-input" type="date" value={day.date} onChange={(e) => setDay({ ...day, date: e.target.value })} /></Field>
            <span />
            <Field label={t("pset.cal.col.name")}><input className="m-input" value={day.name} maxLength={80} placeholder={t("pset.cal.dayNamePh")} onChange={(e) => setDay({ ...day, name: e.target.value })} /></Field>
            <Button small variant="ghost" icon={<Plus size={13} />} disabled={!day.date} onClick={addDay}>{t("pset.cal.add")}</Button>
          </div>
          <div className="m-settings-addrow">
            <Field label={`${t("pset.cal.addShutdown")} · ${t("pset.cal.from")}`}><input className="m-input" type="date" value={shutdown.from} onChange={(e) => setShutdown({ ...shutdown, from: e.target.value })} /></Field>
            <Field label={t("pset.cal.to")} hint={shutdown.from && shutdown.to && shutdown.to < shutdown.from ? <span className="m-settings-bad">{t("pset.cal.rangeRule")}</span> : undefined}><input className="m-input" type="date" value={shutdown.to} min={shutdown.from} onChange={(e) => setShutdown({ ...shutdown, to: e.target.value })} /></Field>
            <Field label={t("pset.cal.col.name")}><input className="m-input" value={shutdown.name} maxLength={80} placeholder={t("pset.cal.shutdownPh")} onChange={(e) => setShutdown({ ...shutdown, name: e.target.value })} /></Field>
            <Button small variant="ghost" icon={<CalendarOff size={13} />} disabled={!shutdownOk} onClick={addShutdown}>{t("pset.cal.add")}</Button>
          </div>
        </>
      ) : null}
    </Panel>
  );
}

// ---------- Places ----------
export function PlacesSection({ t, project, places, canEdit, toast }: { t: T; project: ProjectRow; places: Place[]; canEdit: boolean; toast: Toast }) {
  const save = useSavePlaces(project.ItemId);
  const savedText = useMemo(() => placesToText(places), [places]);
  const [text, setText] = useState(savedText);
  useEffect(() => setText(savedText), [savedText]);
  const parsed = useMemo(() => parsePlaces(text), [text]);
  const dirty = JSON.stringify(parsed.places) !== JSON.stringify(places.map((p, i) => ({ ...p, sortOrder: i })));
  const tooMany = parsed.places.length > MAX_PLACES;
  const counts = { buildings: parsed.places.filter((p) => p.level === 1).length, levels: parsed.places.filter((p) => p.level === 2).length, rooms: parsed.places.filter((p) => p.level === 3).length };
  const submit = () => save.mutate(parsed.places, { onSuccess: () => toast(t("pset.pl.saved")), onError: (e) => toast(refusalText(e, t("common.error")), "warn") });
  const tree = placeTree(parsed.places);

  return (
    <Panel
      title={t("pset.pl.title")}
      actions={canEdit ? (
        <>
          <Button small variant="ghost" icon={<RotateCcw size={13} />} disabled={!dirty || save.isPending} onClick={() => setText(savedText)}>{t("pset.reset")}</Button>
          <Button small disabled={!dirty || parsed.errors.length > 0 || tooMany || save.isPending} onClick={submit}>{t("common.save")}</Button>
        </>
      ) : undefined}
    >
      <p className="m-muted m-small" style={{ marginTop: 0 }}>{t("pset.pl.text")}</p>
      <div className="m-grid m-grid-main m-settings-places">
        <div>
          <textarea className="m-input" value={text} disabled={!canEdit} spellCheck={false} placeholder={t("pset.pl.ph")} onChange={(e) => setText(e.target.value)} />
          <div className="m-row m-row-wrap m-small m-muted" style={{ justifyContent: "space-between", marginTop: 6 }}>
            <span>{fmt(t("pset.pl.count"), counts)}</span>
            {canEdit && !text.trim() ? <button type="button" className="m-link" onClick={() => setText(t("pset.pl.ph"))}>{t("pset.pl.example")}</button> : null}
          </div>
          {parsed.errors.map((e) => <Note key={e.line} tone="warn">{fmt(t(`pset.pl.err.${e.text}` as TranslationKey), { line: e.line })}</Note>)}
          {tooMany ? <Note tone="warn">{fmt(t("pset.pl.max"), { max: MAX_PLACES })}</Note> : null}
        </div>
        <div className="m-settings-places-side">
          {parsed.places.length ? (
            <ul className="m-settings-tree">
              {tree.map((b) => (
                <PlaceNodeRow key={b.code} node={b} depth={0} />
              ))}
            </ul>
          ) : <p className="m-muted m-small">{t("pset.pl.none")}</p>}
          <p className="m-muted m-small" style={{ margin: 0 }}>{t("pset.pl.inUse")}</p>
        </div>
      </div>
    </Panel>
  );
}

function PlaceNodeRow({ node, depth }: { node: Place & { children: (Place & { children: never[] })[] | ReturnType<typeof placeTree> }; depth: number }) {
  return (
    <>
      <li style={{ ["--depth" as string]: depth }}><span className="m-mono m-muted">{node.code}</span>{node.name}</li>
      {node.children.map((c) => <PlaceNodeRow key={c.code} node={c} depth={depth + 1} />)}
    </>
  );
}
