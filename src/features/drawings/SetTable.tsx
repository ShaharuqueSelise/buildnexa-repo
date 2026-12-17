// A whole set in the upload dialog (F1, R2_DRAWINGS_PLAN.md): the set's shared fields once, then one
// compact line per page with what was read from the drawing, for the uploader to check before publishing.
import { AlertTriangle, CheckCircle2, FileStack, Loader2, X } from "lucide-react";
import { Badge, Field, ProgressBar, Select, cx, fmt } from "../../shared/m/ui";
import { DatePicker } from "../../shared/m/DatePicker";
import { SuggestInput } from "../../shared/m/SuggestInput";
import { fileSize } from "../files/files";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import type { Discipline, SheetRow } from "./drawingsApi";
import type { SheetGuess } from "./sheetReading";

type T = (key: TranslationKey) => string;

export type SetGroup = {
  key: string;
  file: File;
  pages: number;
  read: number;
  reading: boolean;
  setName: string;
  issuedDate: string;
  note: string;
  /** For new sheets that the number didn't give a discipline. */
  discipline: string;
  /** "" = per sheet (next revision of each, 0 for new ones). */
  revisionLabel: string;
};

export type SetRow = {
  key: string;
  page?: number;
  sheetNumber: string;
  title: string;
  discipline: string;
  revisionLabel: string;
  numberFrom?: SheetGuess["numberFrom"];
  thumbUrl?: string;
  state: "reading" | "ready" | "sending" | "done" | "failed";
  progress: number;
  error?: string;
};

export function SetTable({ group, rows, existingOf, problem, disciplines, sets, today, busy, designerOnly, onRow, onGroup, onRemoveRow, onRemove, t }: {
  group: SetGroup;
  rows: SetRow[];
  existingOf: (sheetNumber: string) => SheetRow | undefined;
  problem: (r: SetRow) => string | undefined;
  disciplines: Discipline[];
  sets: string[];
  today: string;
  busy: boolean;
  designerOnly: boolean;
  onRow: (key: string, patch: Partial<SetRow>) => void;
  onGroup: (patch: Partial<SetGroup>) => void;
  onRemoveRow: (key: string) => void;
  onRemove: () => void;
  t: T;
}) {
  const open = rows.filter((r) => r.state !== "done");
  const revised = open.filter((r) => existingOf(r.sheetNumber)).length;
  const check = open.filter((r) => problem(r) || r.numberFrom === "titleBlock" || !r.numberFrom).length;
  const done = rows.filter((r) => r.state === "done").length;
  const sending = rows.some((r) => r.state === "sending");
  const locked = busy || sending;

  return (
    <section className="m-drw-set">
      <div className="m-row m-row-wrap" style={{ justifyContent: "space-between" }}>
        <span className="m-row">
          <FileStack size={16} />
          <b className="m-small">{group.file.name}</b>
          <span className="m-muted m-small">{fileSize(group.file.size)} · {fmt(t("drw.set.sheets"), { count: group.pages })}</span>
          {!locked ? <button type="button" className="m-link m-small" onClick={onRemove} aria-label={t("drw.set.remove")} title={t("drw.set.remove")}><X size={14} /></button> : null}
        </span>
        {group.reading ? (
          <span className="m-muted m-small m-row"><Loader2 className="spin" size={12} /> {fmt(t("drw.set.reading"), { n: Math.min(group.read + 1, group.pages), count: group.pages })}</span>
        ) : done === rows.length && rows.length ? (
          <Badge tone="green"><CheckCircle2 size={12} /> {t("drw.up.published")}</Badge>
        ) : (
          <span className="m-small m-muted">{fmt(t("drw.set.summary"), { fresh: open.length - revised, revised, check })}</span>
        )}
      </div>
      {group.reading ? <ProgressBar value={(group.read / Math.max(1, group.pages)) * 100} /> : null}

      <div className="m-drw-set-fields">
        <Field label={t("drw.set.setFor")}><SuggestInput value={group.setName} maxLength={60} suggestions={sets} disabled={locked} onChange={(v) => onGroup({ setName: v })} /></Field>
        <Field label={t("drw.f.issued")}><DatePicker value={group.issuedDate} max={today} disabled={locked} onChange={(iso) => onGroup({ issuedDate: iso })} /></Field>
        <Field label={t("drw.set.discFor")}><Select value={group.discipline} onChange={(v) => onGroup({ discipline: v })} options={disciplines.map((d) => d.name)} placeholder={t("drw.f.choose")} disabled={locked} /></Field>
        <Field label={t("drw.set.revAll")}><input className="m-input" value={group.revisionLabel} maxLength={8} placeholder={t("drw.set.revAllPh")} disabled={locked} onChange={(e) => onGroup({ revisionLabel: e.target.value.toUpperCase().replace(/\s+/g, "") })} /></Field>
        <Field label={t("drw.f.note")}><input className="m-input" value={group.note} maxLength={300} disabled={locked} onChange={(e) => onGroup({ note: e.target.value })} placeholder={t("drw.f.notePh")} /></Field>
      </div>

      {rows.length ? (
        <div className="m-drw-set-scroll">
          <table className="m-drw-set-table">
            <thead>
              <tr>
                <th>{t("drw.set.page")}</th>
                <th aria-label={t("drw.set.preview")} />
                <th>{t("drw.f.number")}</th>
                <th>{t("drw.f.title")}</th>
                <th>{t("drw.f.discipline")}</th>
                <th>{t("drw.f.rev")}</th>
                <th />
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const existing = r.sheetNumber ? existingOf(r.sheetNumber) : undefined;
                const cur = existing?.revisions.find((x) => x.status === "current");
                const err = r.error ?? problem(r);
                // A page with no number (a cover, an index, a scan) isn't wrong yet: it asks for a number or to be left out.
                const blank = !r.error && !r.sheetNumber.trim();
                const rowLocked = locked || r.state === "done";
                const infoLocked = rowLocked || Boolean(existing && designerOnly);
                const unsure = !r.numberFrom || r.numberFrom === "titleBlock";
                return (
                  <tr key={r.key} className={cx(r.state === "done" && "is-done", err && !blank && r.state !== "done" && "is-bad")}>
                    <td className="m-muted">{(r.page ?? 0) + 1}</td>
                    <td>{r.thumbUrl ? <img className="m-drw-set-thumb" src={r.thumbUrl} alt="" /> : <span className="m-drw-set-thumb" />}</td>
                    <td>
                      <input
                        className={cx("m-input", unsure && r.state !== "done" && "m-drw-set-unsure")}
                        value={r.sheetNumber}
                        placeholder="A-101"
                        maxLength={30}
                        disabled={rowLocked}
                        title={!r.sheetNumber ? t("drw.set.notFound") : unsure ? t("drw.set.unsure") : undefined}
                        onChange={(e) => onRow(r.key, { sheetNumber: e.target.value.toUpperCase(), numberFrom: "label" })}
                      />
                    </td>
                    <td><input className="m-input" value={r.title} maxLength={120} disabled={infoLocked} onChange={(e) => onRow(r.key, { title: e.target.value })} /></td>
                    <td><Select value={r.discipline} onChange={(v) => onRow(r.key, { discipline: v })} options={disciplines.map((d) => d.name)} placeholder={t("drw.f.choose")} disabled={infoLocked} /></td>
                    <td><input className="m-input m-drw-set-rev" value={r.revisionLabel} maxLength={8} disabled={rowLocked} onChange={(e) => onRow(r.key, { revisionLabel: e.target.value.toUpperCase().replace(/\s+/g, "") })} /></td>
                    <td className="m-drw-set-state">
                      {r.state === "done" ? <Badge tone="green"><CheckCircle2 size={12} /> {t("drw.up.published")}</Badge>
                        : r.state === "sending" ? <span className="m-small m-muted m-row"><Loader2 className="spin" size={12} /> {Math.round(r.progress * 100)}%</span>
                        : blank ? <span className="m-small m-muted">{t("drw.set.noNumber")}</span>
                        : err ? <span className="m-small m-drw-set-err"><AlertTriangle size={12} /> {err}</span>
                        : existing ? <Badge tone="amber">{fmt(t("drw.set.isRev"), { label: r.revisionLabel || "?", prev: cur?.revisionLabel ?? "?" })}</Badge>
                        : r.sheetNumber ? <Badge tone="green">{t("drw.up.newSheet")}</Badge> : null}
                    </td>
                    <td className="m-drw-set-x">
                      {!rowLocked ? <button type="button" className="m-link m-small" onClick={() => onRemoveRow(r.key)} aria-label={t("drw.set.removePage")} title={t("drw.set.removePage")}><X size={14} /></button> : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
