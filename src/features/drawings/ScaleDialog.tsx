// Setting a revision's scale (F3, docs/R2_DRAWINGS_PLAN.md): a 1:n scale written on the sheet (read
// from the PDF's text), a common 1:n, or "measure a known length" (two points on the sheet, then the
// length). The GC team and the designer save it for everyone; the others keep it in their browser.
import { useEffect, useState } from "react";
import { Ruler, ScanText } from "lucide-react";
import { Button, Dialog, Note, cx, fmt } from "../../shared/m/ui";
import { fetchBytes, pdfjs } from "../files/FileViewer";
import { fmtDate } from "../projects/ProjectsPage";
import type { Revision } from "./drawingsApi";
import { COMMON_SCALES, paperScaleWidth, scalesInText } from "./measure";
import type { SheetScale } from "./measure";
import type { T } from "./DrawingsPage";

/** The 1:n scales written on the revision's first page, most often first ([] when none or unreadable). */
async function scalesOnSheet(pdfUrl: string) {
  const lib = await pdfjs();
  const data = await fetchBytes(pdfUrl, () => undefined);
  const doc = await lib.getDocument({ data }).promise;
  try {
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    return scalesInText(content.items.map((it) => ("str" in it ? it.str : "")).join(" "));
  } finally {
    void doc.destroy();
  }
}

export function ScaleDialog({ revision, scale, forEveryone, busy, onSave, onClear, onCalibrate, onClose, t }: {
  revision: Revision;
  /** The scale in use: the team's, or one set just for this person. */
  scale?: SheetScale;
  forEveryone: boolean;
  busy?: boolean;
  onSave: (scale: SheetScale) => void;
  onClear: () => void;
  onCalibrate: () => void;
  onClose: () => void;
  t: T;
}) {
  const [found, setFound] = useState<number[] | null>(null);
  const [ratio, setRatio] = useState<number | null>(() => {
    const m = /^1:(\d+)$/.exec(scale?.source === "paper" ? scale.label : "");
    return m ? Number(m[1]) : null;
  });
  const pageWidth = revision.pageWidthPt;

  useEffect(() => {
    let live = true;
    if (!revision.pdfUrl) { setFound([]); return; }
    scalesOnSheet(revision.pdfUrl).then((list) => {
      if (!live) return;
      setFound(list);
      setRatio((r) => r ?? list[0] ?? null);
    }, () => live && setFound([]));
    return () => { live = false; };
  }, [revision.pdfUrl]);

  const save = () => {
    if (!ratio) return;
    onSave({ widthMetres: paperScaleWidth(ratio, pageWidth), label: `1:${ratio}`, source: "paper" });
  };
  const chips = [...new Set([...(found ?? []), ...COMMON_SCALES])];

  return (
    <Dialog
      title={<span className="m-row"><Ruler size={17} /> {fmt(t("drw.sc.title"), { label: revision.revisionLabel })}</span>}
      onClose={onClose}
      size="sm"
      footer={(
        <>
          {scale ? <Button variant="ghost" onClick={onClear} disabled={busy}>{t("drw.sc.clear")}</Button> : null}
          <span className="m-drw-spacer" />
          <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
          <Button onClick={save} disabled={!ratio || !pageWidth} busy={busy}>{ratio ? fmt(t("drw.sc.use"), { label: `1:${ratio}` }) : t("drw.sc.pick")}</Button>
        </>
      )}
    >
      <div className="m-stack-v">
        <span className="m-small">
          {scale
            ? scale.local
              ? fmt(t("drw.sc.nowLocal"), { label: scale.label || t("drw.sc.calibrated") })
              : fmt(t("drw.sc.now"), { label: scale.label || t("drw.sc.calibrated"), name: scale.setByName || "—", date: scale.setAt ? fmtDate(scale.setAt.slice(0, 10)) : "" })
            : t("drw.sc.none")}
        </span>
        {found === null ? <span className="m-small m-muted"><ScanText size={13} style={{ display: "inline", verticalAlign: -2 }} /> {t("drw.sc.reading")}</span>
          : found.length ? <span className="m-small">{fmt(t(found.length === 1 ? "drw.sc.foundOne" : "drw.sc.found"), { list: found.map((n) => `1:${n}`).join(", ") })}</span>
          : <span className="m-small m-muted">{t("drw.sc.notFound")}</span>}
        {pageWidth ? (
          <div className="m-sc-chips" role="radiogroup" aria-label={t("drw.sc.pick")}>
            {chips.map((n) => (
              <button key={n} type="button" role="radio" aria-checked={ratio === n} className={cx("m-sc-chip", ratio === n && "is-on", found?.includes(n) && "is-found")} onClick={() => setRatio(n)}>1:{n}</button>
            ))}
          </div>
        ) : <Note tone="warn">{t("drw.sc.noPageSize")}</Note>}
        <span className="m-small m-muted">{t("drw.sc.trueSize")}</span>
        <div className="m-drw-pop-confirm">
          <span className="m-small">{t("drw.sc.knownHint")}</span>
          <div className="m-row" style={{ justifyContent: "flex-end" }}>
            <Button variant="secondary" small icon={<Ruler size={13} />} onClick={onCalibrate}>{t("drw.sc.known")}</Button>
          </div>
        </div>
        <Note tone="info">{t(forEveryone ? "drw.sc.everyone" : "drw.sc.justYou")}</Note>
      </div>
    </Dialog>
  );
}
