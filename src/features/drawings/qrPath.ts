// Pure helpers for QR labels (F5): no imports, so tools/test-qr.mjs can load this file directly.

/** The in-app path a label points to: the sheet, and the revision the paper was printed from. */
export function scanPath(projectId: string, sheetId: string, revisionId: string) {
  return `/drawings/${encodeURIComponent(sheetId)}?project=${encodeURIComponent(projectId)}&scan=${encodeURIComponent(revisionId)}`;
}

type QrMaker = (typeNumber: 0, level: "L" | "M" | "Q" | "H") => {
  addData(data: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, col: number): boolean;
};

/** One SVG path for the dark modules (runs of dark cells in a row become one rectangle). */
export function qrPath(make: QrMaker, text: string): { size: number; d: string } {
  const qr = make(0, "M");
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!qr.isDark(r, c)) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && qr.isDark(r, c)) c++;
      d += `M${start} ${r}h${c - start}v1h${start - c}z`;
    }
  }
  return { size, d };
}

export type ScanRevision = { ItemId: string; status: string; revisionIndex: number; revisionLabel: string; issuedDate: string };

export type ScanState =
  | { kind: "current"; printed: ScanRevision }
  | { kind: "old"; printed: ScanRevision; current: ScanRevision }
  | { kind: "void"; printed: ScanRevision; current?: ScanRevision }
  | { kind: "unknown"; current?: ScanRevision };

/** What a scanned label means today: the print is current, out of date, withdrawn, or not known. */
export function scanState(revisions: ScanRevision[], scannedId: string): ScanState {
  const current = revisions.find((r) => r.status === "current");
  const printed = revisions.find((r) => r.ItemId === scannedId);
  // Labels are printed for issued revisions only; a proposal (pending / rejected) was never on site.
  if (!printed || !["current", "superseded", "void"].includes(printed.status)) return { kind: "unknown", current };
  if (printed.status === "void") return { kind: "void", printed, current };
  if (printed.status === "current") return { kind: "current", printed };
  if (!current) return { kind: "unknown" };
  return { kind: "old", printed, current };
}
