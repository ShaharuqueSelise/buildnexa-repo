// The handover checklist on a punch item (Block A, Part 2), shown in the item panel and in the
// field app. The general contractor writes the list (lines typed one per line, or a template from
// Project settings) and removes lines; the GC and the assigned company tick. The buttons follow the
// punch Function's `can` answers; the Function refuses mark ready and close while a line is open.
// The daily log uses the same block with `daily` (decided 2026-12-13): each line is Done or
// "Not today", and the daily-logs Function refuses submit while a line is neither.
// Ticks show at once and are saved together: taps within a moment of each other go up in one call
// (each Function call waits in the Blocks queue for seconds), and a failed save puts the lines back.
import { useEffect, useRef, useState } from "react";
import { ListChecks, Plus, X } from "lucide-react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { CHECKLIST_MAX_LINES, linesOf } from "../../lib/checklists";
import type { ChecklistEntry, ChecklistTemplate } from "../../lib/checklists";
import { Button, Select, cx, fmt } from "../../shared/m/ui";
import "./Checklist.css";

type T = (key: TranslationKey) => string;

export type LineState = "done" | "skipped" | "open";
export type LineAnswer = { entryId: string; state: LineState };
/** How long the block waits for more taps before it saves them. */
const GATHER_MS = 700;
const stateOf = (e: ChecklistEntry): LineState => (e.done ? "done" : e.skipped ? "skipped" : "open");

export function ChecklistBlock({ t, entries, canSet, canTick, templates, busy, big, daily, fmtWhen, onAnswer, onSetLines, onApplyTemplate }: {
  t: T;
  entries: readonly ChecklistEntry[];
  canSet: boolean;
  canTick: boolean;
  templates: readonly ChecklistTemplate[];
  busy: boolean;
  /** The field app: bigger tap targets. */
  big?: boolean;
  /** The daily log: a "Not today" answer per line, and the daily log's words. */
  daily?: boolean;
  fmtWhen: (iso?: string) => string;
  /** Saves several answers in one call; true when saved (the new list then arrives through `entries`). */
  onAnswer: (answers: LineAnswer[]) => Promise<boolean>;
  onSetLines: (lines: { id?: string; text: string }[]) => Promise<boolean>;
  onApplyTemplate: (templateId: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [template, setTemplate] = useState("");
  const [adding, setAdding] = useState(false);

  // Answers shown but not confirmed by the server yet, and those not sent yet.
  const [pending, setPending] = useState<Record<string, LineState>>({});
  const queued = useRef<Record<string, LineState>>({});
  const sending = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const save = useRef(onAnswer);
  save.current = onAnswer;
  const flush = async () => {
    window.clearTimeout(timer.current);
    const batch = queued.current;
    if (sending.current || !Object.keys(batch).length) return;
    queued.current = {};
    sending.current = true;
    await save.current(Object.entries(batch).map(([entryId, state]) => ({ entryId, state }))).catch(() => false);
    sending.current = false;
    // Saved: `entries` has them now. Failed: dropping them puts the lines back as the server has them.
    setPending((now) => {
      const next = { ...now };
      for (const [id, state] of Object.entries(batch)) if (next[id] === state && !(id in queued.current)) delete next[id];
      return next;
    });
    if (Object.keys(queued.current).length) void flush();
  };
  // Leaving the item or the day sends what is still waiting.
  useEffect(() => () => { void flush(); }, []);
  const answer = (e: ChecklistEntry, state: LineState) => {
    setPending((now) => ({ ...now, [e.id]: state }));
    queued.current = { ...queued.current, [e.id]: state };
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), GATHER_MS);
  };
  const shown: ChecklistEntry[] = entries.map((e) => {
    const s = pending[e.id];
    return s === undefined || s === stateOf(e) ? e : { ...e, done: s === "done", skipped: s === "skipped", doneByName: "", doneAt: "" };
  });
  const saving = Object.keys(pending).length > 0;

  // Answered: done, or (daily log) "Not today".
  const done = shown.filter((e) => e.done || (daily && e.skipped)).length;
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
        <h4><ListChecks size={big ? 18 : 13} /> {t(daily ? "dlog.cl.title" : "punch.checklist")}</h4>
        {entries.length ? (
          <span className={cx("m-small", saving ? "m-muted" : done === entries.length ? "m-checklist-complete" : daily ? "m-checklist-open" : "m-muted")}>
            {saving ? <>{t("dlog.saving")} · </> : null}
            {daily
              ? fmt(t(done === entries.length ? "dlog.cl.allAnswered" : "dlog.cl.count"), { done, total: entries.length, open: entries.length - done })
              : fmt(t(done === entries.length ? "punch.checklistDone" : "punch.checklistCount"), { done, total: entries.length })}
          </span>
        ) : null}
      </div>
      {entries.length ? (
        <ul className="m-checklist-lines">
          {shown.map((e) => (
            <li key={e.id} className={cx(e.done && "m-checklist-ticked", daily && e.skipped && "m-checklist-skipped")}>
              <label className="m-check">
                <input type="checkbox" checked={e.done} disabled={!canTick} onChange={(ev) => answer(e, ev.target.checked ? "done" : "open")} />
                <span className="m-checklist-text">
                  {e.text}
                  {daily && e.skipped ? <small className="m-muted"> · {t("dlog.cl.notToday")}</small> : null}
                  {(e.done || (daily && e.skipped)) && e.doneByName ? <small className="m-muted"> · {e.doneByName} · {fmtWhen(e.doneAt)}</small> : null}
                </span>
              </label>
              {daily && canTick && !e.done ? (
                <span className="m-checklist-skip">
                  <Button small variant={e.skipped ? "secondary" : "ghost"} title={t(e.skipped ? "dlog.cl.undoHint" : "dlog.cl.notTodayHint")} onClick={() => answer(e, e.skipped ? "open" : "skipped")}>
                    {t(e.skipped ? "dlog.cl.undo" : "dlog.cl.notToday")}
                  </Button>
                </span>
              ) : null}
              {canSet ? <button type="button" className="m-icon-btn" title={t("punch.checklistRemove")} aria-label={t("punch.checklistRemove")} disabled={busy} onClick={() => removeLine(e)}><X size={14} /></button> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-small m-muted" style={{ margin: "0 0 8px" }}>{t(daily ? "dlog.cl.none" : "punch.checklistNoneGc")}</p>
      )}
      {canSet ? (
        <div className="m-checklist-edit">
          {adding || !entries.length ? (
            <>
              <textarea className="m-input" value={text} onChange={(e) => setText(e.target.value)} placeholder={t(daily ? "dlog.cl.addPh" : "punch.checklistAddPh")} rows={3} maxLength={CHECKLIST_MAX_LINES * 130} disabled={busy || room <= 0} />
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
