// A small multi-page drawing set for the Park View test script (Part 19): a cover page and three
// MEP sheets (M-101, M-102, P-101) at true size on A3, scale 1:100, grid lines 7.00 m apart.
// Run from web/: node tools/make-park-view-set.mjs "<out.pdf>"
import fs from "node:fs";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

const out = process.argv[2];
if (!out) throw new Error("Give the output file.");
const W = 1190.55, H = 841.89; // A3 landscape, points
const MM = 72 / 25.4;
const M = 10 * MM; // 1 m at 1:100 = 10 mm on paper
const ink = rgb(0.1, 0.12, 0.16), grey = rgb(0.45, 0.48, 0.53), blue = rgb(0.06, 0.3, 0.5), red = rgb(0.75, 0.1, 0.1);

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
const bold = await doc.embedFont(StandardFonts.HelveticaBold);
doc.setTitle("Park View Office Fit-out: MEP drawing set");

function frame(page) {
  page.drawRectangle({ x: 28, y: 28, width: W - 56, height: H - 56, borderColor: ink, borderWidth: 1.2 });
}
const txt = (page, s, x, y, size = 8, f = font, color = ink) => page.drawText(s, { x, y, size, font: f, color });

function titleBlock(page, number, title) {
  const x = W - 28 - 250, w = 250;
  page.drawLine({ start: { x, y: 28 }, end: { x, y: H - 28 }, thickness: 1, color: ink });
  let y = H - 60;
  txt(page, "GENERAL NOTES", x + 12, y, 8, bold);
  const notes = [
    "1. Do not scale from this drawing. Use figured dimensions.",
    "2. All dimensions in metres unless noted otherwise.",
    "3. Partition types and heads: see A-301.",
    "4. Electrical containment and cable tray: see E-101.",
    "5. Fire damper FD-1 at every F30 wall crossing.",
    "6. Report discrepancies to the engineer via RFI."
  ];
  notes.forEach((n, i) => txt(page, n, x + 12, y - 16 - i * 13, 7.5));
  const rows = [
    ["CLIENT", "Park View Properties", 9],
    ["GENERAL CONTRACTOR", "Bright Build", 9],
    ["MEP ENGINEER", "Blue Line Architects (MEP team)", 9],
    ["PROJECT", "Park View Office Fit-out, 3rd floor (PV-03)", 9],
    ["SHEET TITLE", title, 13],
    ["SCALE", "1:100", 9],
    ["REVISION", "0", 9],
    ["DATE", "2026-12-18", 9],
    ["SHEET NO.", number, 22]
  ];
  let top = 330;
  for (const [label, value, size] of rows) {
    page.drawLine({ start: { x, y: 28 + top }, end: { x: x + w, y: 28 + top }, thickness: 0.6, color: ink });
    txt(page, label, x + 12, 28 + top - 11, 6, font, grey);
    txt(page, value, x + 12, 28 + top - 13 - size, size, size > 10 ? bold : font);
    top -= size > 20 ? 48 : size > 10 ? 38 : 30;
  }
}

/** The third floor outline, 28 m x 19 m at 1:100, with grid lines every 7 m and dimensions. */
function plan(page, x0, y0) {
  const w = 28 * M, h = 19 * M;
  page.drawRectangle({ x: x0, y: y0, width: w, height: h, borderColor: ink, borderWidth: 1.6 });
  for (let i = 0; i <= 4; i++) {
    const x = x0 + i * 7 * M;
    page.drawLine({ start: { x, y: y0 - 26 }, end: { x, y: y0 + h + 14 }, thickness: 0.4, color: grey, dashArray: [6, 3] });
    page.drawCircle({ x, y: y0 + h + 24, size: 9, borderColor: grey, borderWidth: 0.6 });
    txt(page, "ABCDE"[i], x - 3, y0 + h + 21, 8, bold, grey);
    if (i < 4) txt(page, "7.00", x + 3.5 * M - 8, y0 - 22, 8);
  }
  page.drawLine({ start: { x: x0, y: y0 - 14 }, end: { x: x0 + w, y: y0 - 14 }, thickness: 0.5, color: ink });
  page.drawLine({ start: { x: x0, y: y0 - 40 }, end: { x: x0 + w, y: y0 - 40 }, thickness: 0.5, color: ink });
  txt(page, "28.00", x0 + w / 2 - 10, y0 - 52, 8);
  // corridor and a few rooms
  page.drawLine({ start: { x: x0, y: y0 + 9 * M }, end: { x: x0 + w, y: y0 + 9 * M }, thickness: 0.8, color: ink });
  page.drawLine({ start: { x: x0, y: y0 + 11 * M }, end: { x: x0 + w, y: y0 + 11 * M }, thickness: 0.8, color: ink });
  [7, 14, 21].forEach((m) => page.drawLine({ start: { x: x0 + m * M, y: y0 + 11 * M }, end: { x: x0 + m * M, y: y0 + h }, thickness: 0.8, color: ink }));
  txt(page, "MEETING 3.01", x0 + 1.5 * M, y0 + 15 * M, 8, font, grey);
  txt(page, "MEETING 3.02", x0 + 8.5 * M, y0 + 15 * M, 8, font, grey);
  txt(page, "OFFICE 3.05", x0 + 15.5 * M, y0 + 15 * M, 8, font, grey);
  txt(page, "SERVER 3.07", x0 + 22.5 * M, y0 + 15 * M, 8, font, grey);
  txt(page, "CORRIDOR 3.CR", x0 + 11.5 * M, y0 + 9.7 * M, 8, font, grey);
  txt(page, "OPEN OFFICE 3.10", x0 + 10.5 * M, y0 + 4 * M, 8, font, grey);
  return { w, h };
}

// Page 1: the cover (no sheet number on it)
{
  const p = doc.addPage([W, H]);
  frame(p);
  txt(p, "PARK VIEW OFFICE FIT-OUT", 120, 520, 34, bold, blue);
  txt(p, "Mechanical and plumbing drawings, third floor", 120, 480, 18);
  txt(p, "Issued for construction on 18 December 2026", 120, 450, 13, font, grey);
  txt(p, "Drawing list", 120, 380, 12, bold);
  ["Ventilation layout, third floor", "Ventilation sections and details", "Plumbing layout, third floor"].forEach((s, i) => txt(p, `${i + 1}.  ${s}`, 120, 356 - i * 20, 11));
  txt(p, "Client: Park View Properties      General contractor: Bright Build", 120, 120, 10, font, grey);
}
// Page 2: M-101
{
  const p = doc.addPage([W, H]);
  frame(p); titleBlock(p, "M-101", "Ventilation layout third floor");
  const x0 = 70, y0 = 150; const { w } = plan(p, x0, y0);
  p.drawRectangle({ x: x0 + 0.5 * M, y: y0 + 9.6 * M, width: w - 1 * M, height: 0.8 * M, borderColor: blue, borderWidth: 1.2 });
  txt(p, "Supply duct 600x300, underside +3.05", x0 + 1 * M, y0 + 9.75 * M, 7, font, blue);
  [7, 14, 21].forEach((m) => { p.drawRectangle({ x: x0 + m * M - 5, y: y0 + 11 * M - 5, width: 10, height: 10, color: red }); txt(p, "FD-1", x0 + m * M + 8, y0 + 11 * M + 5, 7, bold, red); });
  txt(p, "Fire damper FD-1 where the duct crosses an F30 wall", x0 + 1 * M, y0 + 12.2 * M, 8, font, red);
  txt(p, "Duct crosses the partition head at grid C: see A-301", x0 + 14.4 * M, y0 + 8.2 * M, 8);
  txt(p, "Coordinate with the cable tray: see E-101", x0 + 1 * M, y0 + 8.2 * M, 8);
  txt(p, "Sections: see M-102", x0 + 1 * M, y0 + 1 * M, 8);
  txt(p, "VENTILATION LAYOUT - THIRD FLOOR", x0, 80, 12, bold); txt(p, "SCALE 1:100", x0, 64, 9);
}
// Page 3: M-102
{
  const p = doc.addPage([W, H]);
  frame(p); titleBlock(p, "M-102", "Ventilation sections and details");
  const x0 = 70, y0 = 420;
  p.drawRectangle({ x: x0, y: y0, width: 28 * M, height: 3.5 * M, borderColor: ink, borderWidth: 1.4 });
  p.drawRectangle({ x: x0, y: y0 + 2.75 * M, width: 28 * M, height: 0.3 * M, borderColor: blue, borderWidth: 1 });
  txt(p, "RC slab 280 mm (existing)", x0 + 1 * M, y0 + 3.7 * M, 8);
  txt(p, "Supply duct 600x300, underside +3.05", x0 + 1 * M, y0 + 2.4 * M, 8, font, blue);
  txt(p, "Suspended ceiling, underside +2.75", x0 + 1 * M, y0 + 1.9 * M, 8);
  txt(p, "Fire damper FD-1 with access panel 400x400 in the ceiling below", x0 + 12 * M, y0 + 2.4 * M, 8, font, red);
  txt(p, "SECTION A-A THROUGH THE CORRIDOR", x0, y0 - 24, 11, bold); txt(p, "SCALE 1:100", x0, y0 - 40, 9);
  txt(p, "Layout: see M-101.  Partition head at the duct: see A-301.", x0, 300, 9);
  txt(p, "Access panels are coordinated with the ceiling grid before boarding.", x0, 282, 9);
}
// Page 4: P-101
{
  const p = doc.addPage([W, H]);
  frame(p); titleBlock(p, "P-101", "Plumbing layout third floor");
  const x0 = 70, y0 = 150; plan(p, x0, y0);
  p.drawLine({ start: { x: x0 + 21 * M, y: y0 + 11 * M }, end: { x: x0 + 21 * M, y: y0 + 2 * M }, thickness: 1.4, color: blue });
  p.drawLine({ start: { x: x0 + 21 * M, y: y0 + 2 * M }, end: { x: x0 + 26 * M, y: y0 + 2 * M }, thickness: 1.4, color: blue });
  txt(p, "Cold water DN 25 to kitchen 3.08", x0 + 21.3 * M, y0 + 2.4 * M, 8, font, blue);
  txt(p, "Waste pipe DN 100, fall 2 %, to riser R2", x0 + 21.3 * M, y0 + 6 * M, 8, font, blue);
  txt(p, "Floor drain in WC 3.04", x0 + 1 * M, y0 + 6 * M, 8);
  txt(p, "Pipe penetrations through F30 walls get a fire collar", x0 + 1 * M, y0 + 1 * M, 8, font, red);
  txt(p, "PLUMBING LAYOUT - THIRD FLOOR", x0, 80, 12, bold); txt(p, "SCALE 1:100", x0, 64, 9);
}
fs.writeFileSync(out, await doc.save());
console.log("written", out, doc.getPageCount(), "pages");
