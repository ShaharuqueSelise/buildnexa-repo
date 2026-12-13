// The inspection PDF (Inspections, Part 7): one inspection on the company's letterhead, built in the
// browser with the reports' builder (src/features/reports/pdf.ts) and downloaded. A table per
// section: the check (who answered, when), the result in colour, the note (and, on a
// re-inspection, what failed last time), the punch item made from it, and the line's first photo.
// Status, place, company and counts go under the title; the sign-off note under the last table.
// Anyone who may open the inspection may download it; an open one says it is not signed off yet.
// Loaded only when someone asks for it, so jsPDF stays out of the inspection pages.
import { FUNCTIONS, callFunction } from "../../lib/blocks/functions";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { uiLocale } from "../../lib/region";
import { fmt } from "../../shared/m/ui";
import { buildPdf, loadImage, loadImages } from "../reports/pdf";
import type { PdfCell, PdfColumn, PdfRow, PdfSection } from "../reports/pdf";
import type { Letterhead } from "../reports/reportsApi";
import { resultKey, statusKey } from "./InspectionsPage";
import { sectionsOf } from "./inspectionsApi";
import type { InspDetail, LineResult } from "./inspectionsApi";

type T = (key: TranslationKey, fallback?: string) => string;

const RESULT_COLOR: Record<LineResult, [number, number, number]> = {
  pass: [21, 128, 61],
  fail: [185, 28, 28],
  na: [107, 114, 128],
  open: [180, 83, 9]
};

const day = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString(uiLocale(), { day: "numeric", month: "short", year: "numeric" }) : "");
const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(uiLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
/** "INS-003 Before drywall.pdf", without characters a file name can't hold. */
const fileNameOf = (number: string, title: string) => `${`${number} ${title}`.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120)}.pdf`;

/** Builds the PDF for what the detail shows and downloads it; `progress` gets a short status text. */
export async function downloadInspectionPdf({ projectId, d, t, progress }: { projectId: string; d: InspDetail; t: T; progress?: (text: string) => void }) {
  const insp = d.inspection;
  progress?.(t("insp.pdf.preparing"));
  const { letterhead, builtBy } = await callFunction<{ letterhead: Letterhead; builtBy: string }>(FUNCTIONS.inspections, { action: "letterhead", projectId, inspectionId: insp.id });

  // The first photo of each line (the small copy is sharp enough for a 28 mm cell).
  const want = insp.lines.flatMap((l) => {
    const id = l.photoIds.find((x) => d.photos?.[x]);
    const url = id ? d.photos?.[id]?.thumb || d.photos?.[id]?.preview : undefined;
    return url ? [{ lineId: l.id, url }] : [];
  });
  if (want.length) progress?.(fmt(t("insp.pdf.photos"), { done: 0, n: want.length }));
  const [logo, images] = await Promise.all([
    letterhead.logoUrl ? loadImage(letterhead.logoUrl) : Promise.resolve(undefined),
    loadImages(want.map((x) => x.url), 6, (done) => progress?.(fmt(t("insp.pdf.photos"), { done, n: want.length })))
  ]);
  const imageOf = new Map(want.map((x, i) => [x.lineId, images[i]]));

  const columns: PdfColumn[] = [
    { key: "no", header: "#", width: 8, align: "right" },
    { key: "check", header: t("insp.pdf.check") },
    { key: "result", header: t("insp.pdf.result"), width: 20 },
    { key: "note", header: t("insp.pdf.note"), width: 52 },
    { key: "punch", header: t("insp.pdf.punch"), width: 24 },
    { key: "photo", header: t("insp.pdf.photo"), width: 30, image: true }
  ];
  let n = 0;
  const sections: PdfSection[] = sectionsOf(insp.lines).map((s) => ({
    heading: s.section || undefined,
    rows: s.lines.map((l): PdfRow => {
      n += 1;
      const prev = d.previous?.[l.id];
      const prevItem = prev?.punchItemId ? d.punch?.[prev.punchItemId] : undefined;
      const more = l.photoIds.filter((id) => d.photos?.[id]).length - 1;
      const noteLines = [
        l.note,
        prev ? `${t("insp.lastTime")} ${[prev.note ? `"${prev.note}"` : "", prevItem ? `${prevItem.number} (${t(`punch.status.${prevItem.status}` as TranslationKey, prevItem.status)})` : ""].filter(Boolean).join(" · ")}` : "",
        more > 0 ? fmt(t("insp.pdf.morePhotos"), { n: more }) : ""
      ].filter(Boolean);
      const item = l.punchItemId ? d.punch?.[l.punchItemId] : undefined;
      const result: PdfCell = { text: t(resultKey(l.result)), color: RESULT_COLOR[l.result], bold: l.result !== "na" };
      return {
        no: n,
        check: [l.text, l.answeredByName && l.result !== "open" ? `${l.answeredByName} · ${when(l.answeredAt)}` : ""].filter(Boolean).join("\n"),
        result,
        note: noteLines.join("\n"),
        punch: item ? `${item.number}\n${t(`punch.status.${item.status}` as TranslationKey, item.status)}` : "",
        photo: imageOf.get(l.id) ?? (l.photoIds.length ? "" : "—")
      };
    })
  }));

  const c = insp.counts;
  const statusText = insp.status === "signedOff"
    ? fmt(t("insp.pdf.signedOff"), { date: day(insp.signedOffAt), name: insp.signedOffByName })
    : insp.status === "void"
      ? `${t(statusKey("void"))}${insp.voidReason ? `: ${insp.voidReason}` : ""}`
      : fmt(t("insp.pdf.notSignedOff"), { n: c.open });
  const subtitle = [
    statusText,
    insp.placePath || insp.location,
    insp.companyName,
    insp.reInspectionOfNumber ? fmt(t("insp.reOf"), { number: insp.reInspectionOfNumber }) : "",
    insp.templateName ? fmt(t("insp.pdf.template"), { name: insp.templateName }) : "",
    fmt(t("insp.pdf.counts"), { pass: c.pass, fail: c.fail, na: c.na })
  ].filter(Boolean).join(" · ");
  const note = [insp.signOffNote ? `${t("insp.pdf.signOffNote")} ${insp.signOffNote}` : "", insp.reInspectedByNumber ? fmt(t("insp.pdf.reInspectedIn"), { number: insp.reInspectedByNumber }) : ""].filter(Boolean).join("   ·   ");

  progress?.(t("insp.pdf.building"));
  const { blob } = buildPdf({
    letterhead: { ...letterhead, logo },
    title: `${insp.number} ${insp.title}`,
    subtitle,
    builtLine: fmt(t("rep.pdf.builtBy"), { date: day(new Date().toISOString()), name: builtBy }),
    pageLabel: (page, total) => fmt(t("rep.pdf.page"), { n: page, total }),
    orientation: "portrait",
    columns,
    sections,
    note: note || undefined
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileNameOf(insp.number, insp.title);
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { fileName: a.download, photos: images.filter(Boolean).length };
}
