// QR codes for printed sheets (R2 drawings F5, docs/R2_DRAWINGS_PLAN.md).
// A label carries a link to the sheet AND the revision it was printed for. Any phone camera opens it;
// the sheet viewer then says whether that print is still the current revision.
import { useEffect } from "react";
import { createPortal } from "react-dom";
import qrcode from "qrcode-generator";
import { qrPath, scanPath } from "./qrPath";

export type LabelData = {
  projectId: string;
  sheetId: string;
  revisionId: string;
  number: string;
  title: string;
  revLabel: string;
  issued: string; // already formatted
  project: string;
};

export type LabelWords = { rev: string; scan: string; printed: string };

/** The full link a label's QR code holds (this site's own address). */
export function scanUrl(l: Pick<LabelData, "projectId" | "sheetId" | "revisionId">) {
  return `${window.location.origin}${scanPath(l.projectId, l.sheetId, l.revisionId)}`;
}

/** An SVG QR code; the quiet zone is part of the picture. */
export function QrCode({ text, className }: { text: string; className?: string }) {
  const { size, d } = qrPath(qrcode, text);
  return (
    <svg className={className} viewBox={`-4 -4 ${size + 8} ${size + 8}`} role="img" aria-label="QR code" shapeRendering="crispEdges">
      <rect x={-4} y={-4} width={size + 8} height={size + 8} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

/** One label: QR on the left, sheet number, title, revision and project on the right. */
export function QrLabel({ label, words, printedOn }: { label: LabelData; words: LabelWords; printedOn: string }) {
  return (
    <div className="m-qr-label">
      <QrCode className="m-qr-code" text={scanUrl(label)} />
      <div className="m-qr-text">
        <div className="m-qr-number">{label.number}</div>
        <div className="m-qr-title">{label.title}</div>
        <div className="m-qr-rev">{words.rev.replace("{label}", label.revLabel).replace("{date}", label.issued)}</div>
        <div className="m-qr-project">{label.project}</div>
        <div className="m-qr-scan">{words.scan}</div>
        <div className="m-qr-printed">{words.printed.replace("{date}", printedOn)}</div>
      </div>
    </div>
  );
}

/**
 * Prints the labels on A4 (two across, five down), hiding the app while the print dialog is open.
 * Mount it to print; it calls onDone when the dialog closes.
 */
export function PrintLabels({ labels, words, printedOn, onDone }: { labels: LabelData[]; words: LabelWords; printedOn: string; onDone: () => void }) {
  useEffect(() => {
    document.body.classList.add("m-printing-qr");
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      document.body.classList.remove("m-printing-qr");
      onDone();
    };
    window.addEventListener("afterprint", finish);
    // Let the labels render first; print() blocks until the dialog closes in most browsers.
    const timer = window.setTimeout(() => {
      window.print();
      window.setTimeout(finish, 500);
    }, 50);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("afterprint", finish);
      document.body.classList.remove("m-printing-qr");
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return createPortal(
    <div className="m-qr-print" aria-hidden="true">
      <div className="m-qr-sheet">
        {labels.map((l) => <QrLabel key={l.revisionId} label={l} words={words} printedOn={printedOn} />)}
      </div>
    </div>,
    document.body
  );
}
