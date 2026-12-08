// How a Project settings section tells the person where their edit stands. A Blocks Function run
// takes 5 to 30 seconds, and Save sits at the top of a panel while the edit is often far below it,
// so a plain greyed-out button read as "Save doesn't work" (7 Dec 2026). Each section now shows:
//   - in its header: a short status (Unsaved changes / Can't save yet: why / Saving… / Saved) and
//     a Save button that turns into a spinner with "Saving…" while the Function runs;
//   - at the bottom of the window, while there are unsaved changes or a save is running: a bar with
//     the same status, Reset and Save, so Save is in reach wherever the person scrolled to.
import { Check, Loader2 } from "lucide-react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { Button, cx, fmt } from "../../shared/m/ui";

type T = (key: TranslationKey) => string;

/** dirty: there are unsaved edits; blocked: why they can't be saved yet (shown, Save stays off); saved: the last save went through and nothing changed since. */
export type SaveState = { dirty: boolean; pending: boolean; saved: boolean; blocked?: string };

type Status = { text: string; tone: "busy" | "bad" | "dirty" | "good" };
function statusOf(t: T, s: SaveState): Status | null {
  if (s.pending) return { text: t("pset.save.saving"), tone: "busy" };
  if (s.dirty && s.blocked) return { text: fmt(t("pset.save.blocked"), { reason: s.blocked }), tone: "bad" };
  if (s.dirty) return { text: t("pset.save.unsaved"), tone: "dirty" };
  if (s.saved) return { text: t("pset.save.saved"), tone: "good" };
  return null;
}

export function SaveStatus({ t, state }: { t: T; state: SaveState }) {
  const s = statusOf(t, state);
  if (!s) return null;
  return (
    <span className={cx("m-settings-status", `m-settings-status-${s.tone}`)} role="status" aria-live="polite" title={s.text}>
      {s.tone === "good" ? <Check size={13} /> : null}
      <span>{s.text}</span>
    </span>
  );
}

export function SaveButton({ t, state, onSave }: { t: T; state: SaveState; onSave: () => void }) {
  return (
    <Button small disabled={!state.dirty || Boolean(state.blocked) || state.pending} onClick={onSave} icon={state.pending ? <Loader2 className="spin" size={13} /> : undefined}>
      {state.pending ? t("pset.save.savingBtn") : t("common.save")}
    </Button>
  );
}

/** The bar at the bottom of the window; only there while something is unsaved or saving. */
export function SaveBar({ t, state, onSave, onReset }: { t: T; state: SaveState; onSave: () => void; onReset?: () => void }) {
  if (!state.dirty && !state.pending) return null;
  return (
    <div className="m-settings-savebar">
      <SaveStatus t={t} state={state} />
      <span className="m-actions">
        {onReset ? <Button small variant="ghost" disabled={state.pending} onClick={onReset}>{t("pset.reset")}</Button> : null}
        <SaveButton t={t} state={state} onSave={onSave} />
      </span>
    </div>
  );
}
