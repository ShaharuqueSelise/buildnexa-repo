// Sheet export with pins, markups and footer (src/features/drawings/sheetExport.ts, R2 drawings F6).
// Run: node tools/test-sheet-export.mjs
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import * as lib from "pdf-lib";
import qrcode from "qrcode-generator";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildSheetPdf, imageKind, placement, safe } from "../src/features/drawings/sheetExport.ts";
import { qrPath } from "../src/features/drawings/qrPath.ts";

pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(resolve("node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs")).href;
let passed = 0;
let failed = 0;
const same = (a, b, what) => { if (JSON.stringify(a) === JSON.stringify(b)) passed += 1; else { failed += 1; console.log(`FAIL ${what}: ${JSON.stringify(a)} (want ${JSON.stringify(b)})`); } };
const near = (a, b, what, tol = 0.01) => { if (Math.abs(a - b) <= tol) passed += 1; else { failed += 1; console.log(`FAIL ${what}: ${a} (want ${b})`); } };

/** Where each marker word sits on page 1 as a viewer shows it, in page fractions (top left = 0,0). */
async function marks(bytes, cutBottom = 0) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise;
  const page = await doc.getPage(1);
  const vp = page.getViewport({ scale: 1 });
  const text = await page.getTextContent();
  const out = {};
  for (const it of text.items) {
    const m = pdfjs.Util.transform(vp.transform, it.transform);
    out[it.str] = { x: m[4] / vp.width, y: m[5] / (vp.height - cutBottom) };
  }
  const all = text.items.map((i) => i.str).join(" ").replace(/\s+/g, " ");
  return { out, all, pages: doc.numPages, w: vp.width, h: vp.height };
}

// The placement maths alone: a 90° page 400 x 300 shows 300 wide and 400 tall.
same(placement(90, 400, 300, 50), { x: 0, y: 450, rotate: -90, width: 300, height: 400 }, "90° placement");
same(placement(-90, 400, 300, 0).rotate, 90, "-90 is 270");

for (const angle of [0, 90, 180, 270]) {
  const src = await lib.PDFDocument.create();
  const font = await src.embedFont(lib.StandardFonts.Helvetica);
  const pg = src.addPage([400, 300]);
  pg.drawText("TL", { x: 20, y: 270, size: 10, font });
  pg.drawText("BR", { x: 350, y: 20, size: 10, font });
  pg.setRotation(lib.degrees(angle));
  const bytes = await src.save();
  const before = await marks(bytes);

  const qr = qrPath(qrcode, "https://example.test/drawings/s1?project=p1&scan=r1");
  const outBytes = await buildSheetPdf(lib, {
    source: bytes, qr,
    sheet: { number: "A-105", title: "Third floor plan → north wing" },
    revLine: "Rev 3 · issued 17 Dec 2026", state: { text: "Current revision", warn: false },
    byLine: "PRJ-001 · Kita Lindenhof · Exported 18 Dec 2026 by Ines Vogel", contents: "2 pins · 1 markup", scanHint: "Scan to check the current revision",
    list: { heading: "Pins and notes", columns: ["Pin", "Type", "Title", "Status"], pins: [{ mark: "RFI-006", colour: "#2563eb", kind: "RFI", title: "Shaft size", status: "Open" }], notesHeading: "Notes", notes: [{ mark: "Cloud", colour: "#dc2626", kind: "Shared", title: "Größe prüfen", status: "Ines Vogel" }] },
    title: "A-105 Rev 3", author: "Ines Vogel"
  });
  const W = before.w;
  const F = Math.max(46, Math.round(W * 0.05));
  const after = await marks(outBytes, F);
  same([after.w, after.h], [before.w, before.h + F], `${angle}°: page = drawing + footer`);
  for (const k of ["TL", "BR"]) {
    near(after.out[k]?.x ?? -1, before.out[k].x, `${angle}° ${k} x`);
    near(after.out[k]?.y ?? -1, before.out[k].y, `${angle}° ${k} y`);
  }
  if (angle === 0) {
    same(after.all.includes("A-105 · Third floor plan ? north wing"), true, "footer title (arrow not in the font → ?)");
    same(after.all.includes("Rev 3 · issued 17 Dec 2026"), true, "footer revision");
    same(after.all.includes("Buildnexa"), true, "footer brand");
    same(after.pages, 2, "list page added");
    const doc = await pdfjs.getDocument({ data: new Uint8Array(outBytes), isEvalSupported: false }).promise;
    const p2 = (await (await doc.getPage(2)).getTextContent()).items.map((i) => i.str).join(" ");
    same(["RFI-006", "Shaft size", "Größe prüfen"].every((s) => p2.includes(s)), true, "list page rows (umlauts kept)");
  }
}

// Without pins or notes there is no second page.
{
  const src = await lib.PDFDocument.create();
  src.addPage([200, 100]);
  const out = await buildSheetPdf(lib, { source: await src.save(), sheet: { number: "S-1", title: "x" }, revLine: "Rev 0", state: { text: "", warn: false }, byLine: "", contents: "", scanHint: "", title: "S-1", author: "" });
  same((await marks(out)).pages, 1, "one page without a list");
}
{
  const doc = await lib.PDFDocument.create();
  const f = await doc.embedFont(lib.StandardFonts.Helvetica);
  same(safe(f, "Maße 10 m² → ok"), "Maße 10 m² ? ok", "safe text");
}

// With the company's letterhead: its name in the footer and on the list page, its legal line at the foot.
{
  const src = await lib.PDFDocument.create();
  src.addPage([800, 560]).drawText("x", { x: 10, y: 10 });
  const base = { source: await src.save(), sheet: { number: "S-2", title: "Plan" }, revLine: "Rev 1", state: { text: "Current revision", warn: false }, byLine: "PRJ-9 · Hof · Exported now by Ines", contents: "1 pin", scanHint: "", title: "S-2", author: "Ines",
    list: { heading: "Pins", columns: ["a", "b", "c", "d"], pins: [{ mark: "P-1", colour: "#ff0000", kind: "Punch", title: "Door", status: "Open" }], notesHeading: "Notes", notes: [] } };
  const named = await buildSheetPdf(lib, { ...base, brand: { name: "Bau Müller GmbH", color: "#1d4ed8", footer: "Bau Müller GmbH · Hauptstr. 1 · 10115 Berlin · VAT DE123" } });
  const doc = await pdfjs.getDocument({ data: new Uint8Array(named), isEvalSupported: false }).promise;
  const t1 = (await (await doc.getPage(1)).getTextContent()).items.map((i) => i.str).join(" ");
  const t2 = (await (await doc.getPage(2)).getTextContent()).items.map((i) => i.str).join(" ");
  same(t1.includes("Bau Müller GmbH") && !t1.includes("Buildnexa"), true, "footer shows the company, not Buildnexa");
  same(t2.includes("Bau Müller GmbH") && t2.includes("10115 Berlin · VAT DE123") && t2.includes("1 / 1"), true, "list page letterhead + legal line + page number");
  // A tiny PNG logo (1 x 1 px) replaces the name; a broken logo falls back to the name.
  const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
  same(imageKind(png), "png", "logo type sniffed");
  const withLogo = await buildSheetPdf(lib, { ...base, brand: { name: "Bau Müller GmbH", color: "#1d4ed8", footer: "", logo: { bytes: png, type: "png" } } });
  const d2 = await pdfjs.getDocument({ data: new Uint8Array(withLogo), isEvalSupported: false }).promise;
  const l1 = (await (await d2.getPage(1)).getTextContent()).items.map((i) => i.str).join(" ");
  same(l1.includes("Bau Müller GmbH"), false, "logo drawn instead of the name");
  const broken = await buildSheetPdf(lib, { ...base, brand: { name: "Bau Müller GmbH", color: "", footer: "", logo: { bytes: new Uint8Array([1, 2, 3]), type: "png" } } });
  const d3 = await pdfjs.getDocument({ data: new Uint8Array(broken), isEvalSupported: false }).promise;
  same((await (await d3.getPage(1)).getTextContent()).items.some((i) => i.str.includes("Bau Müller GmbH")), true, "broken logo → company name");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
