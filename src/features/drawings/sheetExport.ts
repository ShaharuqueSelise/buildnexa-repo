// Export a sheet as a PDF with its pins, markups and a footer (R2 drawings F6, docs/R2_DRAWINGS_PLAN.md).
// The original drawing stays vector: its page is embedded as-is, the pins and markups go on top as one
// picture (drawn exactly like the viewer draws them), and a footer band is added BELOW the drawing so it
// never covers the title block. A second page lists the pins and the markup notes.
// No value imports from sibling modules: tools/test-sheet-export.mjs loads this file directly.
import type * as PdfLib from "pdf-lib";

type Lib = typeof PdfLib;

/** How the embedded page is placed so it reads like the viewer shows it (the page's /Rotate applied). */
export function placement(angle: number, w: number, h: number, footer: number) {
  const a = ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
  if (a === 90) return { x: 0, y: footer + w, rotate: -90, width: h, height: w };
  if (a === 180) return { x: w, y: footer + h, rotate: 180, width: w, height: h };
  if (a === 270) return { x: h, y: footer, rotate: 90, width: h, height: w };
  return { x: 0, y: footer, rotate: 0, width: w, height: h };
}

export type ExportRow = { mark: string; colour: string; kind: string; title: string; status: string };

export type ExportInput = {
  source: Uint8Array;
  /** The pins and markups as a PNG the size of the page as shown (top left = top left), or none. */
  overlay?: Uint8Array;
  qr?: { size: number; d: string };
  sheet: { number: string; title: string };
  /** "Rev 3 · issued 17 Dec 2026" */
  revLine: string;
  /** "Current revision", or the warning that a newer one exists. */
  state: { text: string; warn: boolean };
  /** "PRJ-001 · Lindenhof … · Exported 18 Dec 2026, 14:05 by Ines Vogel" */
  byLine: string;
  /** "6 pins · 4 markups" */
  contents: string;
  scanHint: string;
  /** The second page: its heading, column names and rows (none = no second page). */
  list?: { heading: string; columns: [string, string, string, string]; pins: ExportRow[]; notesHeading: string; notes: ExportRow[] };
  title: string;
  author: string;
  /** The company's letterhead (Company admin › Branding); none = the plain Buildnexa look. */
  brand?: ExportBrand;
};

export type ExportBrand = {
  name: string;
  /** "#1d4ed8"; "" = ink. */
  color: string;
  /** The legal line (legal name, address, VAT), printed at the foot of the list pages. */
  footer: string;
  /** The logo as PNG or JPEG bytes. */
  logo?: { bytes: Uint8Array; type: "png" | "jpg" };
};

/** What kind of picture the bytes are (the logo comes from Storage as a generic file). */
export function imageKind(b: Uint8Array): "png" | "jpg" | undefined {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b[0] === 0xff && b[1] === 0xd8) return "jpg";
  return undefined;
}

const BRAND = "Buildnexa";

/** Characters the standard PDF fonts can't write become "?" (they would throw). */
export function safe(font: PdfLib.PDFFont, s: string) {
  let out = "";
  for (const ch of s.replace(/\s+/g, " ")) {
    try {
      font.widthOfTextAtSize(ch, 10);
      out += ch;
    } catch {
      out += "?";
    }
  }
  return out;
}

/** Shortens the text with "…" until it fits the width. */
export function fit(font: PdfLib.PDFFont, s: string, size: number, width: number) {
  let t = safe(font, s);
  if (font.widthOfTextAtSize(t, size) <= width) return t;
  while (t.length > 1 && font.widthOfTextAtSize(`${t}…`, size) > width) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

const hex = (lib: Lib, c: string) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(c.trim());
  const n = m ? parseInt(m[1]!, 16) : 0x666666;
  return lib.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
};

export async function buildSheetPdf(lib: Lib, input: ExportInput): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb, degrees } = lib;
  const src = await PDFDocument.load(input.source, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  out.setTitle(input.title);
  out.setAuthor(input.author);
  out.setCreator(BRAND);
  out.setProducer(BRAND);
  const font = await out.embedFont(StandardFonts.Helvetica);
  const bold = await out.embedFont(StandardFonts.HelveticaBold);
  const brand = input.brand;
  const accent = brand?.color && /^#?[0-9a-f]{6}$/i.test(brand.color) ? hex(lib, brand.color) : rgb(0.08, 0.09, 0.11);
  // A logo that won't load leaves the company name in its place.
  let logo: PdfLib.PDFImage | undefined;
  if (brand?.logo) {
    try {
      logo = brand.logo.type === "png" ? await out.embedPng(brand.logo.bytes) : await out.embedJpg(brand.logo.bytes);
    } catch {
      logo = undefined;
    }
  }
  /** Draws the logo (else the company name) right-aligned in a box whose top right is (x, top). */
  const mark = (pg: PdfLib.PDFPage, xRight: number, top: number, maxW: number, maxH: number, nameSize: number) => {
    if (logo) {
      const k = Math.min(maxW / logo.width, maxH / logo.height);
      const w = logo.width * k;
      const h = logo.height * k;
      pg.drawImage(logo, { x: xRight - w, y: top - h, width: w, height: h });
      return;
    }
    const name = brand?.name ? fit(bold, brand.name, nameSize, maxW) : BRAND;
    pg.drawText(name, { x: xRight - bold.widthOfTextAtSize(name, nameSize), y: top - nameSize * 0.85, size: nameSize, font: bold, color: brand?.name ? accent : rgb(0.08, 0.09, 0.11) });
  };

  const page0 = src.getPage(0);
  const crop = page0.getCropBox();
  // An empty page (no content at all) can't be embedded: the export is then a blank sheet with the overlay.
  const embedded = page0.node.Contents() ? await out.embedPage(page0, { left: crop.x, bottom: crop.y, right: crop.x + crop.width, top: crop.y + crop.height }) : null;
  const place = placement(page0.getRotation().angle, crop.width, crop.height, 0);
  const W = place.width;
  const H = place.height;

  // Footer: about 5 % of the page width (A3 ≈ 60 pt), never smaller than 46 pt.
  const F = Math.max(46, Math.round(W * 0.05));
  const page = out.addPage([W, H + F]);
  const p = placement(page0.getRotation().angle, crop.width, crop.height, F);
  if (embedded) page.drawPage(embedded, { x: p.x, y: p.y, rotate: degrees(p.rotate), width: crop.width, height: crop.height });
  if (input.overlay) {
    const png = await out.embedPng(input.overlay);
    page.drawImage(png, { x: 0, y: F, width: W, height: H });
  }

  // ----- the footer band -----
  const s = F / 60;
  const ink = rgb(0.08, 0.09, 0.11);
  const grey = rgb(0.38, 0.4, 0.45);
  const red = rgb(0.75, 0.1, 0.1);
  page.drawRectangle({ x: 0, y: 0, width: W, height: F, color: rgb(1, 1, 1) });
  page.drawLine({ start: { x: 0, y: F }, end: { x: W, y: F }, thickness: Math.max(0.6, s), color: ink });
  if (brand) page.drawRectangle({ x: 0, y: F - 2.5 * s, width: W, height: 2.5 * s, color: accent });
  const pad = 7 * s;
  let left = pad;
  if (input.qr) {
    const q = F - pad * 2;
    const cell = q / (input.qr.size + 2);
    page.drawRectangle({ x: left, y: pad, width: q, height: q, color: rgb(1, 1, 1) });
    page.drawSvgPath(input.qr.d, { x: left + cell, y: pad + q - cell, scale: cell, color: rgb(0, 0, 0), borderWidth: 0 });
    left += q + pad * 1.4;
  }
  const rightW = Math.min(W * 0.3, 240 * s);
  const textW = W - left - rightW - pad * 2;
  const size1 = 13 * s;
  const size2 = 9 * s;
  const size3 = 7.5 * s;
  const num = fit(bold, input.sheet.number, size1, textW * 0.4);
  const numW = bold.widthOfTextAtSize(num, size1);
  page.drawText(num, { x: left, y: F - pad - size1 * 0.85, size: size1, font: bold, color: brand ? accent : ink });
  page.drawText(fit(bold, ` · ${input.sheet.title}`, size1, textW - numW), { x: left + numW, y: F - pad - size1 * 0.85, size: size1, font: bold, color: ink });
  const rev = fit(bold, input.revLine, size2, textW * 0.45);
  page.drawText(rev, { x: left, y: F / 2 - size2 * 0.35, size: size2, font: bold, color: ink });
  const revW = bold.widthOfTextAtSize(rev, size2);
  page.drawText(fit(bold, `  ${input.state.text}`, size2, textW - revW), { x: left + revW, y: F / 2 - size2 * 0.35, size: size2, font: bold, color: input.state.warn ? red : grey });
  page.drawText(fit(font, input.byLine, size3, textW), { x: left, y: pad, size: size3, font, color: grey });
  const rx = W - pad - rightW;
  // The company's logo (else its name) at top right; the middle and bottom lines stay for the counts and the scan hint.
  mark(page, rx + rightW, F - pad * 0.8, rightW, F * 0.36, size2);
  const c = fit(font, input.contents, size3, rightW);
  page.drawText(c, { x: rx + rightW - font.widthOfTextAtSize(c, size3), y: F / 2 - size3 * 0.35, size: size3, font, color: grey });
  if (input.qr) {
    const h = fit(font, input.scanHint, size3, rightW);
    page.drawText(h, { x: rx + rightW - font.widthOfTextAtSize(h, size3), y: pad, size: size3, font, color: grey });
  }

  // ----- page 2+: what the pins and notes are -----
  const list = input.list;
  if (list && (list.pins.length || list.notes.length)) {
    const A4: [number, number] = [595.28, 841.89];
    const M = 42;
    const cols = [M, M + 92, M + 170, A4[0] - M - 110];
    let pg = out.addPage(A4);
    const head0 = A4[1] - M + 8;
    let y = head0;
    const line = (txt: string, x: number, size: number, f: PdfLib.PDFFont, width: number, color = ink) => pg.drawText(fit(f, txt, size, width), { x, y, size, font: f, color });
    // The letterhead on every list page: the logo (else the company name) at left, the project at
    // right, a rule in the company's colour under both.
    const letterhead = () => {
      const top = A4[1] - 30;
      if (brand && logo) {
        const k = Math.min(150 / logo.width, 30 / logo.height);
        pg.drawImage(logo, { x: M, y: top - logo.height * k, width: logo.width * k, height: logo.height * k });
      } else {
        pg.drawText(fit(bold, brand?.name || BRAND, 13, 260), { x: M, y: top - 13, size: 13, font: bold, color: brand?.name ? accent : ink });
      }
      const proj = fit(font, input.byLine.split(" · Exported")[0] ?? "", 8, 230);
      pg.drawText(proj, { x: A4[0] - M - font.widthOfTextAtSize(proj, 8), y: top - 11, size: 8, font, color: grey });
      pg.drawRectangle({ x: M, y: top - 40, width: A4[0] - M * 2, height: 1.6, color: accent });
      y = top - 66;
    };
    letterhead();
    const newPage = () => {
      pg = out.addPage(A4);
      letterhead();
    };
    line(list.heading, M, 15, bold, A4[0] - M * 2);
    y -= 14;
    line(`${input.sheet.number} · ${input.sheet.title} · ${input.revLine}`, M, 9, font, A4[0] - M * 2, grey);
    y -= 26;
    const table = (rows: ExportRow[], heading?: string) => {
      if (heading) {
        if (y < M + 60) newPage();
        line(heading, M, 11, bold, A4[0] - M * 2);
        y -= 18;
      }
      const head = () => {
        list.columns.forEach((name, i) => line(name, cols[i]! + (i === 0 ? 14 : 0), 7.5, bold, (cols[i + 1] ?? A4[0] - M) - cols[i]! - 8, grey));
        y -= 6;
        pg.drawLine({ start: { x: M, y }, end: { x: A4[0] - M, y }, thickness: 0.5, color: brand ? accent : grey });
        y -= 13;
      };
      head();
      for (const r of rows) {
        if (y < M + 14) {
          newPage();
          head();
        }
        pg.drawCircle({ x: M + 4, y: y + 3, size: 4, color: hex(lib, r.colour) });
        line(r.mark, M + 14, 9, bold, cols[1]! - M - 20);
        line(r.kind, cols[1]!, 9, font, cols[2]! - cols[1]! - 8);
        line(r.title, cols[2]!, 9, font, cols[3]! - cols[2]! - 10);
        line(r.status, cols[3]!, 9, font, A4[0] - M - cols[3]!);
        y -= 15;
      }
      y -= 16;
    };
    if (list.pins.length) table(list.pins);
    if (list.notes.length) table(list.notes, list.notesHeading);
    const pages = out.getPages();
    const total = pages.length - 1;
    pages.forEach((pp, i) => {
      if (i === 0) return;
      pp.drawLine({ start: { x: M, y: 40 }, end: { x: A4[0] - M, y: 40 }, thickness: 0.4, color: grey });
      if (brand?.footer) pp.drawText(fit(font, brand.footer, 7, A4[0] - M * 2 - 50), { x: M, y: 29, size: 7, font, color: grey });
      pp.drawText(fit(font, input.byLine, 7, A4[0] - M * 2 - 50), { x: M, y: brand?.footer ? 19 : 29, size: 7, font, color: grey });
      const n = `${i} / ${total}`;
      pp.drawText(n, { x: A4[0] - M - font.widthOfTextAtSize(n, 7), y: 29, size: 7, font, color: grey });
    });
  }
  return out.save();
}
