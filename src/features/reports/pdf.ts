// Builds a report PDF in the browser (Block B, part 1): A4, the company's letterhead on page 1, a
// running header on the pages after it, a page footer with the page count, and one table per
// section (a heading row that repeats when the section runs over a page). Photo columns hold
// pictures: the table leaves the cell tall enough and the picture is drawn into it. jsPDF's
// standard fonts cover Latin text (umlauts, €, dashes); other characters print as "?".
import { jsPDF } from "jspdf";
import { autoTable } from "jspdf-autotable";
import type { CellHookData } from "jspdf-autotable";
import type { Letterhead } from "./reportsApi";

export type PdfImage = { dataUrl: string; width: number; height: number };
/** Text in a colour and/or bold (e.g. an inspection's Pass / Fail). */
export type PdfText = { text: string; color?: [number, number, number]; bold?: boolean };
export type PdfCell = string | number | PdfImage | PdfText | null | undefined;
export type PdfRow = Record<string, PdfCell>;
export type PdfColumn = { key: string; header: string; width?: number; align?: "left" | "right" | "center"; image?: boolean };
export type PdfSection = { heading?: string; rows: PdfRow[] };
export type PdfSpec = {
  /** The company's letterhead; `logo` is the picture behind `logoUrl`, loaded by the page (Block B part 3). */
  letterhead: Letterhead & { logo?: PdfImage };
  title: string;
  subtitle: string;
  /** "Built with Buildnexa on 3 Dec 2026 by Mara Keller" */
  builtLine: string;
  pageLabel: (n: number, total: number) => string;
  orientation: "portrait" | "landscape";
  columns: PdfColumn[];
  sections: PdfSection[];
  /** A line under the last table (e.g. why photos were left out). */
  note?: string;
};

const MARGIN = 14;
const PHOTO_CELL_H = 24;
const LOGO_H = 12;
const LOGO_MAX_W = 45;
const FONT = "helvetica";
const INK = [31, 41, 55] as [number, number, number];
const MUTED = [107, 114, 128] as [number, number, number];
const RULE = [229, 231, 235] as [number, number, number];

/** Keeps what the standard fonts can print; anything else becomes "?". */
export function latin(v: unknown): string {
  return String(v ?? "")
    .normalize("NFC")
    .replace(/[^\u0000-ÿ€–—‘’“”…•™]/g, "?");
}

/** PNG, JPEG or WebP from the first bytes; undefined for anything else. */
function sniffImageType(b: Uint8Array): string | undefined {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return undefined;
}

/** A light tint of a colour (for the trade headings), on white. */
const tint = (c: [number, number, number], amount = 0.1): [number, number, number] => [Math.round(255 - (255 - c[0]) * amount), Math.round(255 - (255 - c[1]) * amount), Math.round(255 - (255 - c[2]) * amount)];

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [29, 78, 216];
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Loads a picture for the PDF: the bytes as a data URL and its size. Undefined when it can't be read. */
export async function loadImage(url: string): Promise<PdfImage | undefined> {
  try {
    const res = await fetch(url, { mode: "cors" });
    if (!res.ok) return undefined;
    let blob = await res.blob();
    // A public file comes back as a generic binary from Storage: the bytes say what it is.
    if (!/^image\/(jpeg|png|webp)$/.test(blob.type)) {
      const sniffed = sniffImageType(new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
      if (!sniffed) return undefined;
      blob = new Blob([blob], { type: sniffed });
    }
    const bitmap = await createImageBitmap(blob);
    const { width, height } = bitmap;
    let out = blob;
    // The table draws JPEG and PNG; a WebP preview is redrawn as JPEG.
    if (blob.type === "image/webp") {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
      out = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no image"))), "image/jpeg", 0.8));
    }
    bitmap.close();
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(out);
    });
    return { dataUrl, width, height };
  } catch {
    return undefined;
  }
}

/** Loads up to `limit` pictures at a time; the order of the answer matches the urls. */
export async function loadImages(urls: (string | undefined)[], limit = 6, onProgress?: (done: number) => void): Promise<(PdfImage | undefined)[]> {
  const out: (PdfImage | undefined)[] = new Array(urls.length).fill(undefined);
  let next = 0;
  let done = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= urls.length) return;
      const url = urls[i];
      if (url) out[i] = await loadImage(url);
      done += 1;
      onProgress?.(done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, urls.length) }, worker));
  return out;
}

const isImage = (v: PdfCell): v is PdfImage => v !== null && v !== undefined && typeof v === "object" && "dataUrl" in v;
const isText = (v: PdfCell): v is PdfText => v !== null && v !== undefined && typeof v === "object" && "text" in v;

/** Builds the PDF; answers the file and its page count. */
export function buildPdf(spec: PdfSpec): { blob: Blob; pages: number } {
  const doc = new jsPDF({ orientation: spec.orientation, unit: "mm", format: "a4", compress: true });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const brand = hexToRgb(spec.letterhead.brandColor);
  const textW = pageW - MARGIN * 2;

  // ---------- the letterhead (page 1) ----------
  let y = MARGIN;
  // The logo, 12 mm high at most and 45 mm wide at most, with the name and address to its right.
  let textX = MARGIN;
  const logo = spec.letterhead.logo;
  if (logo && logo.width > 0 && logo.height > 0) {
    const scale = Math.min(LOGO_H / logo.height, LOGO_MAX_W / logo.width);
    const w = logo.width * scale;
    const h = logo.height * scale;
    doc.addImage(logo.dataUrl, logo.dataUrl.startsWith("data:image/png") ? "PNG" : "JPEG", MARGIN, y + 1 + (LOGO_H - h) / 2, w, h);
    textX = MARGIN + w + 4;
  }
  doc.setFont(FONT, "bold").setFontSize(12).setTextColor(...INK);
  doc.text(latin(spec.letterhead.companyName || "Buildnexa"), textX, y + 4);
  doc.setFont(FONT, "normal").setFontSize(8).setTextColor(...MUTED);
  if (spec.letterhead.companyAddress) doc.text(latin(spec.letterhead.companyAddress), textX, y + 9);
  doc.setFont(FONT, "bold").setFontSize(9).setTextColor(...INK);
  doc.text(latin(spec.letterhead.projectNumber), pageW - MARGIN, y + 4, { align: "right" });
  doc.setFont(FONT, "normal").setFontSize(8).setTextColor(...MUTED);
  doc.text(latin(spec.letterhead.projectName), pageW - MARGIN, y + 9, { align: "right" });
  if (spec.letterhead.projectAddress) doc.text(latin(spec.letterhead.projectAddress), pageW - MARGIN, y + 13, { align: "right" });
  y += 16;
  doc.setDrawColor(...brand).setLineWidth(0.8);
  doc.line(MARGIN, y, pageW - MARGIN, y);
  y += 8;
  doc.setFont(FONT, "bold").setFontSize(15).setTextColor(...INK);
  doc.text(latin(spec.title), MARGIN, y);
  y += 5.5;
  doc.setFont(FONT, "normal").setFontSize(9).setTextColor(...MUTED);
  const subtitleLines = doc.splitTextToSize(latin(spec.subtitle), textW) as string[];
  doc.text(subtitleLines, MARGIN, y);
  y += subtitleLines.length * 4 + 4;

  // ---------- the tables ----------
  const hasImages = spec.columns.some((c) => c.image);
  const columnStyles: Record<string, { cellWidth?: number; halign?: "left" | "right" | "center" }> = {};
  spec.columns.forEach((c, i) => {
    columnStyles[String(i)] = { cellWidth: c.width, halign: c.align };
  });
  const headRow = spec.columns.map((c) => latin(c.header));
  const topMargin = 22; // room for the running header on the pages after the first
  let first = true;
  for (const section of spec.sections) {
    if (!section.rows.length) continue;
    const images = new Map<string, PdfImage>();
    const styled = new Map<string, PdfText>();
    const body = section.rows.map((row, r) =>
      spec.columns.map((c, i) => {
        const v = row[c.key];
        if (isImage(v)) {
          images.set(`${r}:${i}`, v);
          return "";
        }
        if (isText(v)) {
          styled.set(`${r}:${i}`, v);
          return latin(v.text);
        }
        return latin(v ?? "");
      })
    );
    const head: (string | { content: string; colSpan: number; styles: Record<string, unknown> })[][] = [];
    if (section.heading) head.push([{ content: latin(section.heading), colSpan: spec.columns.length, styles: { fillColor: tint(brand), textColor: INK, fontStyle: "bold", fontSize: 9, halign: "left" } }]);
    head.push(headRow);
    autoTable(doc, {
      startY: first ? y : undefined,
      margin: { left: MARGIN, right: MARGIN, top: topMargin, bottom: MARGIN + 4 },
      head,
      body,
      theme: "grid",
      rowPageBreak: "avoid",
      styles: { font: FONT, fontSize: 8, cellPadding: 1.6, textColor: INK, lineColor: RULE, lineWidth: 0.2, overflow: "linebreak", valign: "top" },
      headStyles: { fillColor: [249, 250, 251], textColor: [55, 65, 81], fontStyle: "bold", fontSize: 7.5, lineColor: RULE, lineWidth: 0.2 },
      alternateRowStyles: { fillColor: [255, 255, 255] },
      columnStyles,
      didParseCell: (data: CellHookData) => {
        const st = data.section === "body" ? styled.get(`${data.row.index}:${data.column.index}`) : undefined;
        if (st?.color) data.cell.styles.textColor = st.color;
        if (st?.bold) data.cell.styles.fontStyle = "bold";
        if (data.section === "body" && hasImages && images.has(`${data.row.index}:${data.column.index}`)) data.cell.styles.minCellHeight = PHOTO_CELL_H;
        if (data.section === "body" && hasImages && spec.columns[data.column.index]?.image && !images.has(`${data.row.index}:${data.column.index}`)) {
          data.cell.styles.textColor = MUTED;
          data.cell.styles.halign = "center";
        }
      },
      didDrawCell: (data: CellHookData) => {
        if (data.section !== "body") return;
        const img = images.get(`${data.row.index}:${data.column.index}`);
        if (!img) return;
        const pad = 1;
        const boxW = data.cell.width - pad * 2;
        const boxH = data.cell.height - pad * 2;
        const scale = Math.min(boxW / img.width, boxH / img.height);
        const w = img.width * scale;
        const h = img.height * scale;
        doc.addImage(img.dataUrl, img.dataUrl.startsWith("data:image/png") ? "PNG" : "JPEG", data.cell.x + pad + (boxW - w) / 2, data.cell.y + pad + (boxH - h) / 2, w, h);
      }
    });
    first = false;
    y = ((doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY ?? y) + 5;
  }
  if (first) {
    doc.setFont(FONT, "normal").setFontSize(9).setTextColor(...MUTED);
    doc.text(latin(spec.note || "Nothing to show."), MARGIN, y + 2);
  } else if (spec.note) {
    if (y > pageH - MARGIN - 10) {
      doc.addPage();
      y = topMargin;
    }
    doc.setFont(FONT, "normal").setFontSize(8).setTextColor(...MUTED);
    doc.text(latin(spec.note), MARGIN, y);
  }

  // ---------- running header and footer on every page ----------
  const total = doc.getNumberOfPages();
  for (let n = 1; n <= total; n += 1) {
    doc.setPage(n);
    if (n > 1) {
      doc.setFont(FONT, "normal").setFontSize(8).setTextColor(...MUTED);
      doc.text(latin(`${spec.letterhead.projectNumber} · ${spec.title}`), MARGIN, 12);
      doc.text(latin(spec.letterhead.companyName), pageW - MARGIN, 12, { align: "right" });
      doc.setDrawColor(...RULE).setLineWidth(0.2);
      doc.line(MARGIN, 15, pageW - MARGIN, 15);
    }
    doc.setFont(FONT, "normal").setFontSize(7.5).setTextColor(...MUTED);
    // The company's footer line above the built line, one line at most.
    if (spec.letterhead.footer) {
      const [footerLine] = doc.splitTextToSize(latin(spec.letterhead.footer), textW) as string[];
      doc.setDrawColor(...RULE).setLineWidth(0.2);
      doc.line(MARGIN, pageH - 14.5, pageW - MARGIN, pageH - 14.5);
      doc.text(footerLine ?? "", MARGIN, pageH - 11.5);
    }
    doc.text(latin(spec.builtLine), MARGIN, pageH - 8);
    doc.text(latin(spec.pageLabel(n, total)), pageW - MARGIN, pageH - 8, { align: "right" });
  }
  return { blob: doc.output("blob"), pages: total };
}
