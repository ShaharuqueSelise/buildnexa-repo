// Shared pieces of the Field app: the screen state, the context every tab gets, the app bar and
// the punch row. See FieldPage.tsx for the shell.
import { AlertTriangle, ArrowLeft, Camera, Images, Loader2 } from "lucide-react";
import { OutboxMenu } from "../../app/layout/OutboxMenu";
import { useRef, useState } from "react";
import type { ChangeEvent, ReactNode } from "react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import type { ToastTone } from "../../shared/m/ui";
import { placesOfProject } from "../projects/projectsApi";
import type { ProjectRow } from "../projects/projectsApi";
import { placeName } from "../../lib/places";
import { PUNCH_ACTIVE } from "../punch/punchApi";
import type { PunchRow, usePunchPhotoQueue } from "../punch/punchApi";
import { StatusPill } from "../punch/PunchPage";
import { DueLabel } from "../rfis/RfisPage";
import { uiLocale } from "../../lib/region";

export type T = (key: TranslationKey) => string;
export type Tab = "today" | "punch" | "drawings" | "log" | "more";
export const TAB_KEYS: Tab[] = ["today", "punch", "drawings", "log", "more"];
/** A spot on a sheet's current revision, as fractions of the page; `label` is "A-101 · rev B". */
export type FieldPin = { sheetId: string; revisionIndex: number; x: number; y: number; label: string };
/** A screen over the tabs (no tab bar): a punch item, the 3-tap capture (pinned when started on a
 *  sheet), one company's crew in today's log, or a drawing sheet (opened on a pin). */
export type Screen = null
  | { kind: "item"; id: string }
  | { kind: "capture"; pin?: FieldPin }
  | { kind: "crew"; companyId: string }
  | { kind: "sheet"; id: string; pin?: string }
  | { kind: "inspections" }
  | { kind: "inspNew" }
  | { kind: "insp"; id: string };

export type Ctx = {
  t: T;
  project: ProjectRow;
  myRole?: string;
  myUserId: string;
  myCompanyName?: string;
  today: string;
  isSub: boolean;
  isGc: boolean;
  seesPunch: boolean;
  /** Punch photos still going up or failed, per item (the app's photo queue). */
  photoQueue: ReturnType<typeof usePunchPhotoQueue>;
  setTab: (tab: Tab) => void;
  /** Opens a screen; the phone's back button closes it. */
  open: (screen: Screen) => void;
  /** Swaps the open screen for another, without a new step in the history (a new record opened). */
  replace: (screen: Screen) => void;
  /** Closes the screen (back to the tab it was opened from). */
  back: () => void;
  /** Leaves the screen for another tab without a step back (after saving a new item). */
  leaveTo: (tab: Tab) => void;
  toast: (text: string, tone?: ToastTone) => void;
  onNavigate: (path: string) => void;
};

export function AppBar({ title, sub, right, onBack, backLabel }: { title: ReactNode; sub?: ReactNode; right?: ReactNode; onBack?: () => void; backLabel?: string }) {
  return (
    <header className="fld-appbar">
      {onBack ? <button type="button" className="fld-back" onClick={onBack} aria-label={backLabel}><ArrowLeft size={22} /></button> : null}
      <div className="fld-appbar-title">
        <h1>{title}</h1>
        {sub ? <small>{sub}</small> : null}
      </div>
      <OutboxMenu />
      {right}
    </header>
  );
}

const byDue = (a: PunchRow, b: PunchRow) => Number(b.overdue) - Number(a.overdue) || String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999"));
export const live = (items?: PunchRow[]) => (items ?? []).filter((p) => !p.isVoided && PUNCH_ACTIVE.includes(p.status));

/** The GC's "to verify" list: ready for review, the ones waiting on me first. */
export function toVerify(items: PunchRow[] | undefined, myUserId: string) {
  return live(items)
    .filter((p) => p.status === "readyForReview")
    .sort((a, b) => Number(b.ballInCourtUserId === myUserId) - Number(a.ballInCourtUserId === myUserId) || byDue(a, b));
}

/** The punch items the Today tab and the tab badge are about. A subcontractor: their company's open
 *  and in-progress items (the server sends a subcontractor their company's items only). The GC:
 *  items ready for review. Others (owner, document controller): every active item. */
export function myPunch(items: PunchRow[] | undefined, c: { isSub: boolean; isGc: boolean; myUserId: string }) {
  const scope = live(items);
  if (c.isSub) return { mine: scope.filter((p) => p.status === "open" || p.status === "inProgress").sort(byDue), scope };
  if (c.isGc) return { mine: toVerify(items, c.myUserId), scope };
  return { mine: [...scope].sort(byDue), scope };
}

export const fmtWhen = (iso?: string) =>
  iso ? new Date(iso).toLocaleString(uiLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—";

export const sortByDue = (rows: PunchRow[]) => [...rows].sort(byDue);

export function PunchLine({ p, ctx }: { p: PunchRow; ctx: Ctx }) {
  const { t, today } = ctx;
  const q = ctx.photoQueue.get(p.ItemId);
  const done = !PUNCH_ACTIVE.includes(p.status);
  return (
    <button type="button" className="fld-row" onClick={() => ctx.open({ kind: "item", id: p.ItemId })}>
      <span className="fld-thumb">{p.beforeThumbUrl ? <img src={p.beforeThumbUrl} alt="" loading="lazy" /> : <Camera size={18} />}</span>
      <span className="fld-row-main">
        <b>{p.title}</b>
        {/* The room (not the whole path: the row is narrow), then the free-text location. */}
        <small>{p.number}{[placeName(p.placeCode, placesOfProject(ctx.project)) || p.placeCode, p.location].filter(Boolean).map((x) => ` · ${x}`).join("")}{ctx.isSub || !p.assigneeCompanyName ? "" : ` · ${p.assigneeCompanyName}`}</small>
        {q?.failed.length ? <small className="fld-over"><AlertTriangle size={11} /> {t("fld.photoFailed")}</small>
          : q?.uploading ? <small><Loader2 size={11} className="spin" /> {t("punch.photoUploading")}</small>
          : <small><DueLabel due={p.dueDate} done={done} today={today} t={t} /></small>}
      </span>
      <StatusPill status={p.status} t={t} />
    </button>
  );
}

/** Where a photo comes from: the phone's camera, or photos and files already on the phone. `choose`
 *  opens a bottom sheet offering both; `camera` and `library` open one straight away. `render(onFiles)`
 *  puts the two hidden inputs (and the sheet while it's open) on the screen. Each input is clicked
 *  inside the tap itself, because phones only open the camera or the picker from a user's tap. */
export function usePhotoSource(t: T, { multiple = false }: { multiple?: boolean } = {}) {
  const cameraInput = useRef<HTMLInputElement>(null);
  const libraryInput = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const camera = () => cameraInput.current?.click();
  const library = () => libraryInput.current?.click();
  const render = (onFiles: (files: FileList | null) => void) => {
    const change = (e: ChangeEvent<HTMLInputElement>) => { onFiles(e.target.files); e.target.value = ""; };
    return (
      <>
        <input ref={cameraInput} type="file" accept="image/*" capture="environment" hidden onChange={change} />
        <input ref={libraryInput} type="file" accept="image/*" multiple={multiple} hidden onChange={change} />
        {open ? (
          <div className="fld-picker" role="dialog" aria-modal="true" aria-label={t("fld.photoFrom")} onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }}>
            <button type="button" className="fld-picker-scrim" aria-label={t("common.cancel")} onClick={() => setOpen(false)} />
            <div className="fld-picker-panel">
              <i className="fld-picker-grab" aria-hidden="true" />
              <h3>{t("fld.photoFrom")}</h3>
              <button type="button" className="fld-picker-opt" autoFocus onClick={() => { camera(); setOpen(false); }}>
                <span className="fld-picker-ico fld-picker-cam"><Camera size={22} /></span>
                <span><b>{t("fld.takePhoto")}</b><small>{t("fld.takePhotoSub")}</small></span>
              </button>
              <button type="button" className="fld-picker-opt" onClick={() => { library(); setOpen(false); }}>
                <span className="fld-picker-ico"><Images size={22} /></span>
                <span><b>{t("fld.uploadPhoto")}</b><small>{t(multiple ? "fld.uploadPhotosSub" : "fld.uploadPhotoSub")}</small></span>
              </button>
              <button type="button" className="fld-big fld-ghost" onClick={() => setOpen(false)}>{t("common.cancel")}</button>
            </div>
          </div>
        ) : null}
      </>
    );
  };
  return { choose: () => setOpen(true), camera, library, render };
}
