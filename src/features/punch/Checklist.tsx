// The handover checklist on a punch item (Block A, Part 2), shown in the item panel and in the
// field app. The general contractor writes the list (lines typed one per line, or a template from
// Project settings) and removes lines; the GC and the assigned company tick. The buttons follow the
// punch Function's `can` answers; the Function refuses mark ready and close while a line is open.
import { useState } from "react";
import { ListChecks, Plus, X } from "lucide-react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { CHECKLIST_MAX_LINES, linesOf } from "../../lib/checklists";
import type { ChecklistEntry, ChecklistTemplate } from "../../lib/checklists";
import { Button, Select, cx, fmt } from "../../shared/m/ui";

type T = (key: TranslationKey) => string;

export function ChecklistBlock({ t, entries, canSet, canTick, templates, busy, big, fmtWhen, onTick, onSetLines, onApplyTemplate }: {
  t: T;
  entries: readonly ChecklistEntry[];
  canSet: boolean;
  canTick: boolean;
  templates: readonly ChecklistTemplate[];
  busy: boolean;
  /** The field app: bigger tap targets. */
  big?: boolean;
  fmtWhen: (iso?: string) => string;
  onTick: (entry: ChecklistEntry, done: boolean) => void;
  onSetLines: (lines: { id?: string; text: string }[]) => Promise<boolean>;
  onApplyTemplate: (templateId: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [template, setTemplate] = useState("");
  const [adding, setAdding] = useState(false);
  const done = entries.filter((e) => e.done).length;
  const room = CHECKLIST_MAX_LINES - entries.length;
  const newLines = linesOf(text).filter((l) => !entries.some((e) => e.text.toLowerCase() === l.toLowerCase()));

  if (!entries.length && !canSet) return null;

  const addLines = async () => {
    if (!newLines.length) return;
    const ok = await onSetLines([...entries.map((e) => ({ id: e.id, text: e.text })), ...newLines.slice(0, Math.max(room, 0)).map((text) => ({ text }))]);
    if (ok) { setText(""); setAdding(false); }
  };
  const removeLine = (entry: ChecklistEntry) => void onSetLines(entries.filter((e) => e.id !== entry.id).map((e) => ({ id: e.id, text: e.text })));
  const apply = async () => {
    if (!template) return;
    const ok = await onApplyTemplate(template);
    if (ok) setTemplate("");
  };

  return (
    <div className={cx("m-checklist", big && "m-checklist-big")}>
      <div className="m-checklist-head">
        <h4><ListChecks size={big ? 18 : 13} /> {t("punch.checklist")}</h4>
        {entries.length ? (
          <span className={cx("m-small", done === entries.length ? "m-checklist-complete" : "m-muted")}>
            {fmt(t(done === entries.length ? "punch.checklistDone" : "punch.checklistCount"), { done, total: entries.length })}
          </span>
        ) : null}
      </div>
      {entries.length ? (
        <ul className="m-checklist-lines">
          {entries.map((e) => (
            <li key={e.id} className={cx(e.done && "m-checklist-ticked")}>
              <label className="m-check">
                <input type="checkbox" checked={e.done} disabled={!canTick || busy} onChange={(ev) => onTick(e, ev.target.checked)} />
                <span className="m-checklist-text">
                  {e.text}
                  {e.done && e.doneByName ? <small className="m-muted"> · {e.doneByName} · {fmtWhen(e.doneAt)}</small> : null}
                </span>
              </label>
              {canSet ? <button type="button" className="m-icon-btn" title={t("punch.checklistRemove")} aria-label={t("punch.checklistRemove")} disabled={busy} onClick={() => removeLine(e)}><X size={14} /></button> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-small m-muted" style={{ margin: "0 0 8px" }}>{t("punch.checklistNoneGc")}</p>
      )}
      {canSet ? (
        <div className="m-checklist-edit">
          {adding || !entries.length ? (
            <>
              <textarea className="m-input" value={text} onChange={(e) => setText(e.target.value)} placeholder={t("punch.checklistAddPh")} rows={3} maxLength={CHECKLIST_MAX_LINES * 130} disabled={busy || room <= 0} />
              <div className="m-row m-row-wrap">
                <Button small icon={<Plus size={13} />} disabled={busy || !newLines.length || room <= 0} onClick={() => void addLines()}>
                  {newLines.length > 1 ? fmt(t("punch.checklistAddN"), { count: Math.min(newLines.length, Math.max(room, 0)) }) : t("punch.checklistAdd")}
                </Button>
                {entries.length ? <Button small variant="ghost" disabled={busy} onClick={() => { setAdding(false); setText(""); }}>{t("common.cancel")}</Button> : null}
                {templates.length ? (
                  <>
                    <Select className="m-checklist-template" value={template} onChange={setTemplate} disabled={busy} placeholder={t("punch.checklistTemplate")} options={templates.map((tp) => ({ value: tp.id, label: `${tp.name} · ${fmt(t("punch.checklistLines"), { count: tp.items.length })}` }))} />
                    <Button small variant="secondary" disabled={busy || !template} onClick={() => void apply()}>{t("punch.checklistApply")}</Button>
                  </>
                ) : null}
              </div>
              {room <= 0 ? <p className="m-small m-muted" style={{ margin: "6px 0 0" }}>{fmt(t("punch.checklistFull"), { max: CHECKLIST_MAX_LINES })}</p> : null}
            </>
          ) : (
            <Button small variant="secondary" icon={<Plus size={13} />} disabled={busy || room <= 0} onClick={() => setAdding(true)}>{t("punch.checklistAdd")}</Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** "3/5" for a list row; nothing when the item has no checklist. */
export function ChecklistChip({ entries, t }: { entries?: readonly ChecklistEntry[] | null; t: T }) {
  const all = entries ?? [];
  if (!all.length) return null;
  const done = all.filter((e) => e.done).length;
  return (
    <span className={cx("m-checklist-chip", done === all.length && "m-checklist-complete")} title={fmt(t("punch.checklistCount"), { done, total: all.length })}>
      <ListChecks size={12} /> {done}/{all.length}
    </span>
  );
}
