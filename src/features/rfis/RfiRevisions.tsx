// RFI answered with a drawing revision (RFI_ANSWER_WITH_REVISION_PLAN Part 5). The person who
// answers a pinned RFI can upload the next revision of that sheet with the answer: the drawings
// Function publishes it linked to the RFI (a designer's upload waits for approval, a PM's or
// document controller's is issued at once), then the answer is posted with the revision. Approvers
// approve or reject a designer's revision here, on the RFI; a rejection sends the RFI back to the
// designer. The RFI can't be closed while the drawing of its official answer waits.
import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Ban, Check, FileUp, Loader2, X } from "lucide-react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { Badge, Button, Checkbox, Dialog, Field, Note, Select, fmt } from "../../shared/m/ui";
import type { Tone } from "../../shared/m/ui";
import { fetchRegister, nextLabel, publishSheets, readPdf, seedSheet } from "../drawings/drawingsApi";
import type { PdfFacts } from "../drawings/drawingsApi";
import { compareRevision } from "../drawings/compare";
import { fmtDate } from "../projects/ProjectsPage";
import type { RfiDrawing, RfiRevision } from "./rfisApi";

type T = (key: TranslationKey) => string;

/** A revision picked in the answer box. `revisionId` once published (a retry of the post reuses it). */
export type AttachedRevision = { sheetId: string; file?: File; facts?: PdfFacts; label: string; reading?: boolean; error?: string; revisionId?: string };

const LABEL_OK = /^[A-Z0-9.\-]{1,8}$/;

export const revisionReady = (v: AttachedRevision | null) => Boolean(v && (v.revisionId || (v.file && v.facts && !v.error && !v.reading && LABEL_OK.test(v.label))));

/** The answer-box part: a tick, then the sheet (when the RFI is pinned on several), the PDF and its revision label. */
export function RevisionAttach({ t, projectId, drawings, value, onChange, approver, disabled }: {
  t: T; projectId: string; drawings: RfiDrawing[]; value: AttachedRevision | null; onChange: (v: AttachedRevision | null) => void; approver: boolean; disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const start = (sheetId: string): AttachedRevision => ({ sheetId, label: nextLabel(drawings.find((d) => d.sheetId === sheetId)?.currentLabel) });
  const sheet = value ? drawings.find((d) => d.sheetId === value.sheetId) : undefined;
  const locked = Boolean(value?.revisionId);

  async function pick(file?: File) {
    if (!value || !file) return;
    if (!/\.pdf$/i.test(file.name)) { onChange({ ...value, file: undefined, facts: undefined, error: t("drw.up.notPdf") }); return; }
    onChange({ ...value, file, facts: undefined, error: undefined, reading: true });
    try {
      const facts = await readPdf(file);
      onChange({ ...value, file, facts, reading: false, error: facts.pages !== 1 ? fmt(t("drw.up.pages"), { count: facts.pages }) : undefined });
    } catch {
      onChange({ ...value, file, facts: undefined, reading: false, error: t("rfi.rev.unreadable") });
    }
  }

  return (
    <div className="m-rfis-rev-attach">
      <Checkbox checked={Boolean(value)} onChange={(on) => { if (!locked) onChange(on && drawings[0] ? start(drawings[0].sheetId) : null); }} label={t("rfi.rev.attach")} />
      {value ? (
        <div className="m-stack-v" style={{ gap: 8, marginTop: 8 }}>
          {drawings.length > 1 ? (
            <Field label={t("rfi.rev.sheet")}>
              <Select value={value.sheetId} disabled={disabled || locked} onChange={(id) => onChange(start(id))}
                options={drawings.map((d) => ({ value: d.sheetId, label: `${d.sheetNumber}${d.title ? ` · ${d.title}` : ""}` }))} />
            </Field>
          ) : null}
          <div className="m-row m-row-wrap" style={{ gap: 8, alignItems: "flex-end" }}>
            <input ref={input} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
            <Button small variant="secondary" icon={value.reading ? <Loader2 className="spin" size={14} /> : <FileUp size={14} />} disabled={disabled || locked || value.reading} onClick={() => input.current?.click()}>
              {value.file ? t("rfi.rev.otherPdf") : fmt(t("rfi.rev.choosePdf"), { number: sheet?.sheetNumber ?? "" })}
            </Button>
            {value.file ? <span className="m-small m-mono" title={value.file.name}>{value.file.name}</span> : null}
            <label className="m-rfis-rev-label">
              <span className="m-small m-muted">{t("rfi.rev.label")}</span>
              <input className="m-input" value={value.label} maxLength={8} disabled={disabled || locked}
                onChange={(e) => onChange({ ...value, label: e.target.value.toUpperCase().trim() })} aria-invalid={!LABEL_OK.test(value.label)} />
            </label>
          </div>
          {value.error ? <Note tone="warn">{value.error}</Note> : !LABEL_OK.test(value.label) ? <Note tone="warn">{t("drw.up.badLabel")}</Note> : null}
          <span className="m-small m-muted">
            {locked ? fmt(t("rfi.rev.uploaded"), { number: sheet?.sheetNumber ?? "", label: value.label })
              : fmt(t(approver ? "rfi.rev.noteIssued" : "rfi.rev.noteApproval"), { number: sheet?.sheetNumber ?? "", current: sheet?.currentLabel ?? "" })}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** Publishes the picked PDF as the next revision of the sheet, linked to the RFI. Returns its id. */
export function usePublishForRfi(projectId: string, rfiId: string) {
  const queryClient = useQueryClient();
  const { t } = useT();
  return async (v: AttachedRevision): Promise<string> => {
    if (v.revisionId) return v.revisionId;
    if (!v.file || !v.facts) throw new Error(t("rfi.rev.pdfFirst"));
    const reg = await fetchRegister(queryClient, projectId);
    const row = reg.sheets.find((s) => s.ItemId === v.sheetId);
    if (!row) throw new Error(t("rfi.rev.sheetGone"));
    const { results, detail } = await publishSheets(projectId, [{
      key: v.sheetId,
      file: v.file,
      facts: v.facts,
      sheetNumber: row.sheetNumber,
      title: row.title,
      discipline: row.discipline,
      setName: row.setName,
      revisionLabel: v.label,
      issuedDate: "",
      note: "",
      rfiId
    }], () => undefined);
    const res = results[0];
    if (!res?.ok || !res.revisionId || !res.sheetId) throw new Error(res?.error || "The revision wasn't uploaded.");
    if (detail) seedSheet(queryClient, projectId, detail);
    void queryClient.invalidateQueries({ queryKey: ["drawings", projectId, "list"] });
    // Compare with the revision before (red clouds, and who to tell once it's current).
    if (res.previous) void compareRevision({ projectId, sheetId: res.sheetId, revisionId: res.revisionId, newFile: v.file, detail: detail?.sheet.ItemId === res.sheetId ? detail : undefined, queryClient });
    return res.revisionId;
  };
}

const REV_TONE: Record<RfiRevision["status"], Tone> = { pending: "amber", rejected: "red", current: "green", superseded: "gray" };

export function RevisionBadge({ rev, t }: { rev: RfiRevision; t: T }) {
  return <Badge tone={REV_TONE[rev.status] ?? "gray"}>{t(`rfi.rev.status.${rev.status}` as TranslationKey)}</Badge>;
}

/** The revisions uploaded for this RFI, under their sheet in "On the drawing". */
export function RevisionRows({ t, drawing, busy, onOpen, onDecide }: {
  t: T; drawing: RfiDrawing; busy: boolean; onOpen: (rev: RfiRevision) => void; onDecide: (rev: RfiRevision, mode: "approve" | "reject") => void;
}) {
  if (!drawing.revisions?.length) return null;
  return (
    <div className="m-rfis-revs">
      {drawing.revisions.map((rev) => (
        <div key={rev.revisionId} className="m-rfis-rev">
          <div className="m-rfis-rev-text">
            <span className="m-row" style={{ gap: 6 }}>
              <b><span className="m-mono">{drawing.sheetNumber}</span> {fmt(t("rfi.rev.rev"), { label: rev.revisionLabel })}</b>
              <RevisionBadge rev={rev} t={t} />
            </span>
            <span className="m-small m-muted">
              {fmt(t("rfi.rev.by"), { name: rev.uploadedByName || "—", date: fmtDate(rev.uploadedAt) })}
              {rev.status === "rejected" ? ` · ${fmt(t("drw.p.rejectedBy"), { name: rev.reviewedByName || "—", reason: rev.rejectReason || "—" })}` : ""}
              {rev.status === "current" && rev.reviewedByName ? ` · ${fmt(t("drw.p.approvedBy"), { name: rev.reviewedByName })}` : ""}
            </span>
            {rev.status === "pending" && rev.outOfDate ? <span className="m-small" style={{ color: "hsl(var(--m-amber-fg))" }}>{t("drw.p.outOfDate")}</span> : null}
          </div>
          <span className="m-row" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
            <Button small variant="ghost" onClick={() => onOpen(rev)}>{t("rfi.rev.view")}</Button>
            {rev.canDecide ? (
              <>
                <Button small variant="secondary" icon={<Ban size={13} />} disabled={busy} onClick={() => onDecide(rev, "reject")}>{t("drw.p.reject")}</Button>
                <Button small icon={<Check size={13} />} disabled={busy || rev.outOfDate} onClick={() => onDecide(rev, "approve")}>{t("drw.p.approve")}</Button>
              </>
            ) : null}
          </span>
        </div>
      ))}
    </div>
  );
}

/** The chip on a response that came with a revision. */
export function RevisionChips({ t, ids, drawings, onOpen }: { t: T; ids?: string[]; drawings?: RfiDrawing[]; onOpen: (rev: RfiRevision) => void }) {
  if (!ids?.length) return null;
  const all = (drawings ?? []).flatMap((d) => (d.revisions ?? []).map((rev) => ({ rev, number: d.sheetNumber })));
  const found = ids.map((id) => all.find((x) => x.rev.revisionId === id)).filter((x): x is { rev: RfiRevision; number: string } => Boolean(x));
  if (!found.length) return null;
  return (
    <div className="m-row m-row-wrap" style={{ gap: 6, marginTop: 8 }}>
      {found.map(({ rev, number }) => (
        <button key={rev.revisionId} type="button" className="m-rfis-rev-chip" onClick={() => onOpen(rev)}>
          <FileUp size={13} /> <span className="m-mono">{number}</span> {fmt(t("rfi.rev.rev"), { label: rev.revisionLabel })} <RevisionBadge rev={rev} t={t} />
        </button>
      ))}
    </div>
  );
}

/** Why the RFI can't be closed yet, for the people who would close it. */
export function waitingNote(t: T, waitingId: string | undefined, drawings?: RfiDrawing[]) {
  if (!waitingId) return "";
  for (const d of drawings ?? []) {
    const rev = d.revisions?.find((x) => x.revisionId === waitingId);
    if (rev) return fmt(t(rev.status === "rejected" ? "rfi.rev.waitRejected" : "rfi.rev.waitPending"), { number: d.sheetNumber, label: rev.revisionLabel });
  }
  return t("rfi.rev.waitUnknown");
}

export function DecideRevisionDialog({ t, mode, number, rev, currentLabel, busy, onClose, onSave }: {
  t: T; mode: "approve" | "reject"; number: string; rev: RfiRevision; currentLabel: string; busy: boolean; onClose: () => void; onSave: (reason?: string) => void;
}) {
  const [reason, setReason] = useState("");
  const approve = mode === "approve";
  const name = rev.uploadedByName || t("drw.p.aDesigner");
  return (
    <Dialog title={fmt(t(approve ? "drw.p.approveTitle" : "drw.p.rejectTitle"), { number, label: rev.revisionLabel })} onClose={() => { if (!busy) onClose(); }} size="sm"
      footer={<>
        <Button variant="secondary" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
        {approve
          ? <Button onClick={() => onSave()} disabled={busy} icon={busy ? <Loader2 className="spin" size={15} /> : <Check size={15} />}>{t("drw.p.approve")}</Button>
          : <Button variant="danger" onClick={() => onSave(reason.trim())} disabled={!reason.trim() || busy} icon={busy ? <Loader2 className="spin" size={15} /> : <X size={15} />}>{t("drw.p.reject")}</Button>}
      </>}
    >
      <div className="m-stack-v">
        <Note tone={approve ? "info" : "warn"}>
          {approve
            ? fmt(t(currentLabel && currentLabel !== rev.revisionLabel ? "drw.p.approveNote" : "drw.p.approveNoteNew"), { label: rev.revisionLabel, current: currentLabel })
            : fmt(t("rfi.rev.rejectNote"), { name })}
        </Note>
        {approve ? null : <Field label={`${t("drw.p.reason")} *`}><textarea className="m-input" rows={3} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder={t("drw.p.reasonPh")} autoFocus /></Field>}
      </div>
    </Dialog>
  );
}
