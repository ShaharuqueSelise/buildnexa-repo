// Test drawing sets for F1 (upload a whole set). Run from web/:
//   node tools/make-test-drawing-set.mjs <out.pdf> [small|large]
// small: 13 pages (cover, index, English + German title blocks, a label-less page, a bookmark-only page, a scan).
// large: 26 pages, 23 sheets after the cover, index and scan are left out = three publish batches of 10,
//        so the "one notice for the whole set" path runs. Numbers are 9xx (A-901, S-901…) so they never clash with real sheets and still get their discipline.
import { PDFDocument, StandardFonts, rgb, PDFName, PDFString, PDFNumber } from "pdf-lib";
import fs from "node:fs";
const out = process.argv[2];
const mode = process.argv[3] ?? "small";
const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
const bold = await doc.embedFont(StandardFonts.HelveticaBold);
const W = 1191, H = 842; // A3 landscape
const small = [
  { kind: "cover" },
  { kind: "index" },
  { n: "A-101", t: "Ground floor plan", en: true },
  { n: "A-105", t: "Wall sections", en: true },
  { n: "F1-A-201", t: "First floor plan (F1 test)", en: true },
  { n: "F1-A-202", t: "Second floor plan (F1 test)", en: true },
  { n: "F1-A-301", t: "Sections A-A and B-B (F1 test)", en: true },
  { n: "F1-S-101", t: "Foundation plan (F1 test)", en: true },
  { n: "F1-S-102", t: "Bodenplatte Bewehrung (F1 test)", de: true },
  { n: "F1-M-201", t: "Lüftung Erdgeschoss (F1 test)", de: true },
  { n: "F1-E-101", t: "Electrical ground floor (F1 test)", plain: true },
  { n: "F1-E-102", t: "Electrical first floor (F1 test)", bookmarkOnly: true },
  { kind: "scan" }
];
const style = (i) => (i % 5 === 3 ? { de: true } : i % 7 === 5 ? { plain: true } : i % 9 === 8 ? { bookmarkOnly: true } : { en: true });
const large = [
  { kind: "cover" },
  { kind: "index" },
  ...[
    ["A-901", "Site plan"], ["A-902", "Basement plan"], ["A-903", "Ground floor plan"], ["A-904", "First floor plan"],
    ["A-905", "Second floor plan"], ["A-906", "Roof plan"], ["A-907", "North and south elevations"], ["A-908", "East and west elevations"],
    ["A-909", "Section A-A"], ["A-910", "Section B-B"], ["A-911", "Window details"], ["A-912", "Door details"],
    ["S-901", "Foundation plan"], ["S-902", "Ground floor slab"], ["S-903", "Steel frame level 1"],
    ["M-901", "Heating ground floor"], ["M-902", "Ventilation ground floor"], ["M-903", "Plumbing risers"],
    ["E-901", "Lighting ground floor"], ["E-902", "Power ground floor"], ["E-903", "Distribution boards"],
    ["E-904", "Fire alarm layout"], ["E-905", "Earthing and lightning protection"]
  ].map(([n, t], i) => ({ n, t, ...style(i) })),
  { kind: "scan" }
];
const sheets = mode === "large" ? large : small;
const marks = [];
for (const s of sheets) {
  const p = doc.addPage([W, H]);
  p.drawRectangle({ x: 20, y: 20, width: W - 40, height: H - 40, borderColor: rgb(0, 0, 0), borderWidth: 1.5 });
  if (s.kind === "cover") { p.drawText("KITA LINDENHOF", { x: 300, y: 500, size: 48, font: bold }); p.drawText("Construction drawings · Issued for construction", { x: 300, y: 450, size: 20, font }); continue; }
  if (s.kind === "index") { p.drawText("DRAWING INDEX", { x: 60, y: 760, size: 22, font: bold }); sheets.filter((x) => x.n).forEach((x, i) => p.drawText(`${x.n}   ${x.t}`, { x: 60, y: 720 - i * 22, size: 12, font })); continue; }
  if (s.kind === "scan") { for (let i = 0; i < 30; i++) p.drawLine({ start: { x: 60 + i * 20, y: 100 }, end: { x: 60 + i * 30, y: 700 }, thickness: 0.6 }); continue; }
  // drawing body: grid, a detail bubble pointing elsewhere
  for (let i = 0; i < 8; i++) p.drawLine({ start: { x: 80 + i * 100, y: 120 }, end: { x: 80 + i * 100, y: 780 }, thickness: 0.3, color: rgb(.5,.5,.5) });
  p.drawCircle({ x: 400, y: 450, size: 18, borderWidth: 1 }); p.drawText("5", { x: 396, y: 454, size: 9, font }); p.drawText("A-501", { x: 388, y: 440, size: 7, font });
  p.drawText("SEE DETAIL 3/A-502", { x: 200, y: 300, size: 9, font });
  const tx = W - 330, ty = 40;
  p.drawRectangle({ x: tx, y: ty, width: 300, height: 200, borderWidth: 1, borderColor: rgb(0,0,0) });
  if (s.en) {
    p.drawText("PROJECT", { x: tx + 10, y: ty + 180, size: 6, font }); p.drawText("Kita Lindenhof", { x: tx + 10, y: ty + 166, size: 11, font });
    p.drawText("SHEET TITLE", { x: tx + 10, y: ty + 145, size: 6, font }); p.drawText(s.t, { x: tx + 10, y: ty + 128, size: 13, font: bold });
    p.drawText("SCALE", { x: tx + 10, y: ty + 100, size: 6, font }); p.drawText("1:100", { x: tx + 50, y: ty + 100, size: 8, font });
    p.drawText("FORMAT", { x: tx + 150, y: ty + 100, size: 6, font }); p.drawText("A3", { x: tx + 190, y: ty + 100, size: 8, font });
    p.drawText("SHEET NO.", { x: tx + 10, y: ty + 70, size: 6, font }); p.drawText(s.n, { x: tx + 10, y: ty + 45, size: 22, font: bold });
    p.drawText("DATE 12.12.2026", { x: tx + 180, y: ty + 45, size: 8, font });
  } else if (s.de) {
    p.drawText("Bauvorhaben", { x: tx + 10, y: ty + 180, size: 6, font }); p.drawText("Neubau Kita Lindenhof, Berlin", { x: tx + 10, y: ty + 167, size: 10, font });
    p.drawText("Planinhalt", { x: tx + 10, y: ty + 145, size: 6, font }); p.drawText(s.t.replace("ü", "ue"), { x: tx + 10, y: ty + 130, size: 13, font: bold });
    p.drawText("Massstab 1:50   Datum 03.12.2026", { x: tx + 10, y: ty + 100, size: 8, font });
    p.drawText(`Plan-Nr.: ${s.n}`, { x: tx + 10, y: ty + 60, size: 16, font: bold }); p.drawText("Index B", { x: tx + 220, y: ty + 60, size: 10, font });
  } else if (s.plain) {
    p.drawText("Kita Lindenhof", { x: tx + 10, y: ty + 170, size: 10, font }); p.drawText(s.t, { x: tx + 10, y: ty + 120, size: 13, font: bold });
    p.drawText(s.n, { x: tx + 150, y: ty + 30, size: 24, font: bold });
  }
  if (s.n) marks.push({ title: `${s.n} ${s.t}`, page: p });
}
// Bookmarks (outline) for the numbered pages
const ctx = doc.context; const outlineRef = ctx.nextRef(); const refs = marks.map(() => ctx.nextRef());
marks.forEach((m, i) => {
  const d = ctx.obj({ Title: PDFString.of(m.title), Parent: outlineRef, Dest: [m.page.ref, PDFName.of("Fit")] });
  if (i > 0) d.set(PDFName.of("Prev"), refs[i - 1]); if (i < refs.length - 1) d.set(PDFName.of("Next"), refs[i + 1]);
  ctx.assign(refs[i], d);
});
ctx.assign(outlineRef, ctx.obj({ Type: "Outlines", First: refs[0], Last: refs[refs.length - 1], Count: PDFNumber.of(refs.length) }));
doc.catalog.set(PDFName.of("Outlines"), outlineRef);
fs.writeFileSync(out, await doc.save());
console.log("wrote", out, doc.getPageCount(), "pages");
