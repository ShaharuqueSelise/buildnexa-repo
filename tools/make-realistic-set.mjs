// A realistic 4-sheet drawing set for trying the drawing features by hand. Run from web/:
//   node tools/make-realistic-set.mjs <out.pdf>
// A3 landscape, true size, so the paper scale in the title block is the real one:
//   A-111 Ground floor plan 1:100 · A-112 First floor plan 1:100 · A-311 Section A-A and south elevation 1:100 · A-511 Details 1:10
// What each feature finds:
//   upload a set   one sheet per page, number/title/scale read from the title block ("SHEET NO.", "SHEET TITLE", "SCALE")
//   scale/measure  the building is 18.00 x 10.00 m, grids and room sizes are dimensioned, room areas are written in the rooms
//   sheet links    section marks, detail bubbles and "see A-..." notes point at the other three sheets
//   search         notes, room names, materials and keynotes are real text
import { PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFString, PDFNumber } from "pdf-lib";
import fs from "node:fs";

const out = process.argv[2];
if (!out) { console.error("usage: node tools/make-realistic-set.mjs <out.pdf>"); process.exit(1); }

const doc = await PDFDocument.create();
doc.setTitle("Kita Lindenhof - construction drawings (test set)");
const font = await doc.embedFont(StandardFonts.Helvetica);
const bold = await doc.embedFont(StandardFonts.HelveticaBold);
const W = 1190.55, H = 841.89; // A3 landscape, true size
const MM = 72 / 25.4;
const K = rgb(0, 0, 0), G = rgb(0.45, 0.45, 0.45), LG = rgb(0.72, 0.72, 0.72), WALL = rgb(0.22, 0.22, 0.22), WHITE = rgb(1, 1, 1);
const STRIP = 300; // title strip on the right
const SX = W - 20 - STRIP;
const DATE = "12.12.2026";

let p; // the page being drawn
const line = (x1, y1, x2, y2, t = 0.5, color = K, dash) => p.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: t, color, ...(dash ? { dashArray: dash } : {}) });
const rect = (x, y, w, h, o = {}) => p.drawRectangle({ x, y, width: w, height: h, ...(o.fill ? { color: o.fill } : {}), ...(o.stroke === false ? {} : { borderColor: o.color ?? K, borderWidth: o.t ?? 0.5 }) });
const fill = (x, y, w, h, color) => p.drawRectangle({ x, y, width: w, height: h, color });
function text(s, x, y, size = 7, o = {}) {
  const f = o.bold ? bold : font;
  const w = f.widthOfTextAtSize(s, size);
  if (o.rot) { p.drawText(s, { x: x + size * 0.35, y: y - w / 2, size, font: f, color: o.color ?? K, rotate: degrees(90) }); return; }
  p.drawText(s, { x: o.center ? x - w / 2 : o.right ? x - w : x, y, size, font: f, color: o.color ?? K });
}
function circle(x, y, r, o = {}) { p.drawCircle({ x, y, size: r, borderColor: o.color ?? K, borderWidth: o.t ?? 0.6, ...(o.fill ? { color: o.fill } : {}), ...(o.dash ? { borderDashArray: o.dash } : {}) }); }
function arc(cx, cy, r, a0, a1, t = 0.35) {
  const n = 14; let px = cx + r * Math.cos(a0), py = cy + r * Math.sin(a0);
  for (let i = 1; i <= n; i++) { const a = a0 + ((a1 - a0) * i) / n; const x = cx + r * Math.cos(a), y = cy + r * Math.sin(a); line(px, py, x, y, t, G); px = x; py = y; }
}
/** Diagonal hatch inside a box. dir 1 = rising, -1 = falling. */
function hatch(x, y, w, h, s = 5, dir = 1, color = G, t = 0.25) {
  for (let c = -h; c < w; c += s) {
    const xa = Math.max(0, c), xb = Math.min(w, c + h);
    if (xb - xa < 0.5) continue;
    const ya = xa - c, yb = xb - c;
    if (dir > 0) line(x + xa, y + ya, x + xb, y + yb, t, color); else line(x + xa, y + h - ya, x + xb, y + h - yb, t, color);
  }
}
/** Insulation: a zigzag across the box's short side. */
function zigzag(x, y, w, h, color = G) {
  const vertical = h > w; const len = vertical ? h : w; const amp = vertical ? w : h; const step = amp * 0.9; let up = false;
  for (let d = 0; d < len - 0.1; d += step) {
    const e = Math.min(len, d + step);
    if (vertical) line(x + (up ? amp : 0), y + d, x + (up ? 0 : amp), y + e, 0.3, color); else line(x + d, y + (up ? amp : 0), x + e, y + (up ? 0 : amp), 0.3, color);
    up = !up;
  }
}
/** Dots (screed, gravel): a fixed pattern, so the file is the same on every run. */
function dots(x, y, w, h, s = 6, r = 0.5, color = G, ring = false) {
  let k = 0;
  for (let yy = y + s / 2; yy < y + h; yy += s) for (let xx = x + s / 2 + ((k++ % 2) * s) / 2; xx < x + w - r; xx += s) p.drawCircle({ x: xx, y: yy, size: r, ...(ring ? { borderColor: color, borderWidth: 0.3 } : { color }) });
}
/** Earth: short strokes in groups of three. */
function earth(x, y, w, h) {
  for (let yy = y + 5; yy < y + h - 2; yy += 9) for (let xx = x + 3 + (((yy - y) / 9) % 2) * 5; xx < x + w - 6; xx += 12) for (let i = 0; i < 3; i++) line(xx + i * 2, yy, xx + i * 2 + 3, yy + 3, 0.3, G);
}
function tick(x, y) { line(x - 2.2, y - 2.2, x + 2.2, y + 2.2, 0.7); }
function dimH(x1, x2, y, label, o = {}) {
  line(x1 - 4, y, x2 + 4, y, 0.3); tick(x1, y); tick(x2, y);
  if (o.ext) { line(x1, y - 3, x1, o.ext, 0.2, G); line(x2, y - 3, x2, o.ext, 0.2, G); }
  text(label, (x1 + x2) / 2, y + 2.5, o.size ?? 6, { center: true });
}
function dimV(x, y1, y2, label, o = {}) {
  line(x, y1 - 4, x, y2 + 4, 0.3); tick(x, y1); tick(x, y2);
  if (o.ext) { line(x + 3, y1, o.ext, y1, 0.2, G); line(x + 3, y2, o.ext, y2, 0.2, G); }
  text(label, x - 8.5, (y1 + y2) / 2, o.size ?? 6, { rot: true });
}
function bubble(x, y, label, r = 9) { circle(x, y, r, { fill: WHITE }); text(label, x, y - 3, 8, { center: true, bold: true }); }
/** A detail or section bubble: the detail number over the sheet it is drawn on. */
function refBubble(x, y, no, sheet, r = 13) {
  circle(x, y, r, { fill: WHITE, t: 0.8 }); line(x - r, y, x + r, y, 0.5);
  text(String(no), x, y + 2.5, 8, { center: true, bold: true }); text(sheet, x, y - 8.5, 5.5, { center: true });
}
function leader(x1, y1, x2, y2) { line(x1, y1, x2, y2, 0.35); p.drawCircle({ x: x1, y: y1, size: 1.1, color: K }); }
function levelMark(x, y, label, name) {
  line(x - 34, y, x + 4, y, 0.35);
  p.drawSvgPath("M 0 0 L 4 -6 L -4 -6 Z", { x: x - 12, y, color: K });
  text(label, x + 8, y + 1.5, 7, { bold: true }); if (name) text(name, x + 8, y - 6.5, 5.5, { color: G });
}

// ---------- the sheet frame, the notes strip and the title block ----------
function frame(sheet) {
  p = doc.addPage([W, H]);
  rect(20, 20, W - 40, H - 40, { t: 1.4 });
  line(SX, 20, SX, H - 20, 0.8);
  // fold / zone marks along the border
  for (let i = 1; i < 8; i++) { const x = 20 + ((SX - 20) * i) / 8; line(x, 20, x, 26, 0.4); line(x, H - 20, x, H - 26, 0.4); text(String(i), x - ((SX - 20) / 16), H - 17.5, 5, { center: true, color: G }); }
  "ABCDEF".split("").forEach((c, i) => { const y = 20 + ((H - 40) * (i + 1)) / 6; if (i < 5) line(20, y, 26, y, 0.4); text(c, 11, y - (H - 40) / 12, 5, { center: true, color: G }); });

  const x = SX + 12; let y = H - 40;
  text("GENERAL NOTES", x, y, 8, { bold: true }); y -= 13;
  for (const n of sheet.notes) {
    for (const [i, l] of wrap(n, STRIP - 34, 6.2).entries()) { text(i === 0 ? l : l, x + (i === 0 ? 0 : 9), y, 6.2); y -= 8.4; }
    y -= 2;
  }
  y -= 6; line(SX, y + 6, W - 20, y + 6, 0.5); y -= 8;
  text("LEGEND", x, y, 8, { bold: true }); y -= 16;
  for (const [kind, label] of sheet.legend) {
    const bx = x, by = y - 2, bw = 26, bh = 10;
    if (kind === "wall") fill(bx, by, bw, bh, WALL);
    if (kind === "conc") { rect(bx, by, bw, bh); hatch(bx, by, bw, bh, 4, 1); }
    if (kind === "mas") { rect(bx, by, bw, bh); hatch(bx, by, bw, bh, 5, -1); }
    if (kind === "ins") { rect(bx, by, bw, bh); zigzag(bx, by, bw, bh); }
    if (kind === "scr") { rect(bx, by, bw, bh); dots(bx, by, bw, bh, 4, 0.4); }
    if (kind === "earth") { line(bx, by + bh, bx + bw, by + bh, 0.9); earth(bx, by - 4, bw + 6, bh + 4); }
    if (kind === "grid") { line(bx, by + 5, bx + bw - 8, by + 5, 0.35, G, [6, 2, 1, 2]); circle(bx + bw - 4, by + 5, 4); }
    if (kind === "sect") { line(bx, by + 5, bx + bw, by + 5, 0.9, K, [8, 2, 2, 2]); }
    if (kind === "det") { circle(bx + 13, by + 5, 6); line(bx + 7, by + 5, bx + 19, by + 5, 0.4); }
    if (kind === "door") { line(bx + 2, by, bx + 2, by + 10, 0.6); arc(bx + 2, by, 10, Math.PI / 2, 0); }
    if (kind === "win") { rect(bx, by + 2, bw, 6); line(bx, by + 5, bx + bw, by + 5, 0.3); }
    if (kind === "level") { p.drawSvgPath("M 0 0 L 4 -6 L -4 -6 Z", { x: bx + 13, y: by + 9, color: K }); line(bx, by + 9, bx + bw, by + 9, 0.35); }
    text(label, x + 36, y + 1, 6.5); y -= 15;
  }
  y -= 2; line(SX, y + 4, W - 20, y + 4, 0.5); y -= 10;
  text("REVISIONS", x, y, 8, { bold: true }); y -= 12;
  [["REV", "DATE", "AMENDMENT", "BY"], ["A", "21.11.2026", "Issued for tender", "KH"], ["B", "03.12.2026", "Door schedule and fire ratings added", "KH"], ["C", DATE, "Issued for construction", "MW"]].forEach((r, i) => {
    text(r[0], x, y, 6, { bold: i === 0 }); text(r[1], x + 26, y, 6, { bold: i === 0 }); text(r[2], x + 74, y, 6, { bold: i === 0 }); text(r[3], x + 262, y, 6, { bold: i === 0 });
    line(x, y - 3, W - 32, y - 3, 0.2, LG); y -= 11;
  });

  // title block
  const ty = 20, th = 214; line(SX, ty + th, W - 20, ty + th, 0.8);
  const row = (yy) => line(SX, ty + yy, W - 20, ty + yy, 0.4);
  text("HOFFMANN ARCHITEKTEN", x, ty + th - 18, 11, { bold: true }); text("Hoff Architekten GmbH · Lindenstrasse 14 · 10969 Berlin", x, ty + th - 29, 5.8, { color: G });
  row(th - 36);
  text("PROJECT", x, ty + th - 46, 5.5, { color: G }); text("Kita Lindenhof - Kindergarten Renovation", x, ty + th - 58, 9.5, { bold: true });
  text("CLIENT", x, ty + th - 70, 5.5, { color: G }); text("Stadt Musterstadt, Hochbauamt", x + 34, ty + th - 70, 6.5);
  row(th - 76);
  text("SHEET TITLE", x, ty + th - 86, 5.5, { color: G }); let ts = 13; while (bold.widthOfTextAtSize(sheet.title, ts) > STRIP - 24) ts -= 0.5;
  text(sheet.title, x, ty + th - 102, ts, { bold: true });
  row(th - 110);
  const c2 = SX + 108, c3 = SX + 204;
  line(c2, ty + 44, c2, ty + th - 110, 0.4); line(c3, ty + 44, c3, ty + th - 110, 0.4);
  text("SCALE", x, ty + th - 120, 5.5, { color: G }); text(sheet.scale, x, ty + th - 134, 10, { bold: true });
  text("FORMAT", c2 + 8, ty + th - 120, 5.5, { color: G }); text("A3", c2 + 8, ty + th - 134, 10, { bold: true });
  text("DATE", c3 + 8, ty + th - 120, 5.5, { color: G }); text(DATE, c3 + 8, ty + th - 134, 9);
  row(th - 142);
  text("DRAWN", x, ty + th - 152, 5.5, { color: G }); text("K. Hoffmann", x, ty + th - 163, 7);
  text("CHECKED", c2 + 8, ty + th - 152, 5.5, { color: G }); text("M. Weber", c2 + 8, ty + th - 163, 7);
  text("STATUS", c3 + 8, ty + th - 152, 5.5, { color: G }); text("For construction", c3 + 8, ty + th - 163, 7);
  row(44);
  text("SHEET NO.", x, ty + 33, 5.5, { color: G }); text(sheet.n, x, ty + 9, 22, { bold: true });
  line(c3, ty, c3, ty + 44, 0.4);
  text("REVISION", c3 + 8, ty + 33, 5.5, { color: G }); text("C", c3 + 8, ty + 9, 22, { bold: true });
  return p;
}
function wrap(s, width, size) {
  const outLines = []; let cur = "";
  for (const w of s.split(" ")) { const t = cur ? `${cur} ${w}` : w; if (font.widthOfTextAtSize(t, size) > width && cur) { outLines.push(cur); cur = w; } else cur = t; }
  if (cur) outLines.push(cur);
  return outLines;
}
function viewTitle(x, y, no, title, scale) {
  circle(x + 11, y + 4, 11, { t: 0.8 }); text(String(no), x + 11, y + 0.5, 10, { center: true, bold: true });
  text(title, x + 30, y + 5, 11, { bold: true }); line(x + 30, y + 1.5, x + 30 + bold.widthOfTextAtSize(title, 11) + 40, y + 1.5, 0.8); text(`Scale ${scale}`, x + 30, y - 8, 7);
}
function scaleBar(x, y, m, units) {
  text("0", x, y + 8, 6, { center: true });
  units.forEach((u, i) => {
    const x0 = x + (i === 0 ? 0 : units[i - 1] * m), x1 = x + u * m;
    rect(x0, y, x1 - x0, 4, { fill: i % 2 === 0 ? K : WHITE, t: 0.4 }); text(String(u), x1, y + 8, 6, { center: true });
  });
  text("m", x + units.at(-1) * m + 9, y + 8, 6);
}
function northArrow(x, y) {
  circle(x, y, 16); p.drawSvgPath("M 0 -14 L 6 10 L 0 5 Z", { x, y, color: K }); p.drawSvgPath("M 0 -14 L -6 10 L 0 5 Z", { x, y, borderColor: K, borderWidth: 0.5 });
  text("N", x, y + 19, 9, { center: true, bold: true });
}

// ---------- the building (metres; origin = outside south-west corner) ----------
const BW = 18, BD = 10, EXT = 0.36;
const GRID_X = [0.18, 4.5, 7.5, 11.5, 14.5, 17.82];
const GRID_Y = [0.18, 4.0, 5.66, 9.82];
const NORTH_X = [6.5, 12.5]; // partitions between the north rooms
const m2 = (v) => `${v.toFixed(2)} m²`;

function plan(sheet, floor) {
  frame(sheet);
  const M = MM * 10; // 1:100 -> 1 m = 10 mm
  const ox = 196, oy = 318;
  const X = (v) => ox + v * M, Y = (v) => oy + v * M;
  const wall = (x, y, w, h) => fill(X(x), Y(y), w * M, h * M, WALL);
  const hole = (x, y, w, h) => fill(X(x) - 0.2, Y(y) - 0.2, w * M + 0.4, h * M + 0.4, WHITE);

  // grid lines
  GRID_X.forEach((g, i) => { line(X(g), Y(-2.5), X(g), Y(BD + 0.5), 0.3, G, [10, 3, 2, 3]); bubble(X(g), Y(-2.85), String(i + 1)); });
  GRID_Y.forEach((g, i) => { line(X(-2.15), Y(g), X(BW + 0.5), Y(g), 0.3, G, [10, 3, 2, 3]); bubble(X(-2.5), Y(g), "ABCD"[i]); });

  // walls
  wall(0, 0, BW, EXT); wall(0, BD - EXT, BW, EXT); wall(0, 0, EXT, BD); wall(BW - EXT, 0, EXT, BD);
  wall(EXT, 3.94, BW - 2 * EXT, 0.12); wall(EXT, 5.60, BW - 2 * EXT, 0.12);
  for (const g of [4.5, 7.5, 11.5, 14.5]) wall(g - 0.06, EXT, 0.12, 3.58);
  for (const g of NORTH_X) wall(g - 0.06, 5.72, 0.12, 3.92);

  // windows: [side, start, width]
  const win = (side, a, w) => {
    if (side === "N" || side === "S") { const y = side === "N" ? BD - EXT : 0; hole(a, y, w, EXT); rect(X(a), Y(y), w * M, EXT * M, { t: 0.5 }); line(X(a), Y(y + EXT * 0.4), X(a + w), Y(y + EXT * 0.4), 0.3); line(X(a), Y(y + EXT * 0.6), X(a + w), Y(y + EXT * 0.6), 0.3); }
    else { const x = side === "E" ? BW - EXT : 0; hole(x, a, EXT, w); rect(X(x), Y(a), EXT * M, w * M, { t: 0.5 }); line(X(x + EXT * 0.4), Y(a), X(x + EXT * 0.4), Y(a + w), 0.3); line(X(x + EXT * 0.6), Y(a), X(x + EXT * 0.6), Y(a + w), 0.3); }
  };
  for (const a of [1.2, 3.8, 7.2, 9.9, 13.2, 15.6]) win("N", a, 1.8);
  win("W", 6.8, 1.8); win("E", 7.0, 1.2); win("E", 1.5, 0.9);
  win("S", 5.55, 0.9); win("S", 8.6, 1.8); win("S", 12.4, 1.2);
  if (floor === 1) win("S", 1.5, 1.8);

  // doors: an opening in a wall, a leaf and its swing
  const door = (x, y, w, t, hinge, a0, a1, tag) => {
    hole(x, y, w, t);
    const [hx, hy] = hinge; line(X(hx), Y(hy), X(hx + w * Math.cos(a0)), Y(hy + w * Math.sin(a0)), 0.7); arc(X(hx), Y(hy), w * M, a0, a1);
    if (tag) { circle(X(x + w + 0.42), Y(tag[1]), 6.5, { fill: WHITE, t: 0.4 }); text(tag[0], X(x + w + 0.42), Y(tag[1]) - 2, 5, { center: true }); }
  };
  const up = Math.PI / 2, down = -Math.PI / 2;
  const d0 = floor === 0 ? "D0" : "D1";
  [[4.9, 1], [10.9, 2], [15.9, 3]].forEach(([x, i]) => door(x, 5.60, 0.9, 0.12, [x, 5.72], up, 0, [`${d0}${i}`, 6.08]));
  [[5.85, 5], [9.0, 6], [12.3, 7], [15.3, 8]].forEach(([x, i]) => door(x, 3.94, 0.9, 0.12, [x, 3.94], down, 0, [`${d0}${i}`, 3.58]));
  if (floor === 0) {
    hole(1.2, 3.94, 2.4, 0.12); line(X(1.2), Y(4.0), X(3.6), Y(4.0), 0.3, G, [3, 2]); // open to the corridor
    hole(1.8, 0, 1.2, EXT); // entrance, double door
    line(X(1.8), Y(EXT), X(1.8), Y(EXT + 0.6), 0.7); arc(X(1.8), Y(EXT), 0.6 * M, up, 0); line(X(3.0), Y(EXT), X(3.0), Y(EXT + 0.6), 0.7); arc(X(3.0), Y(EXT), 0.6 * M, up, Math.PI);
    circle(X(3.6), Y(0.72), 6.5, { fill: WHITE, t: 0.4 }); text("D04", X(3.6), Y(0.72) - 2, 5, { center: true });
    line(X(1.4), Y(-0.9), X(3.4), Y(-0.9), 0.4); line(X(1.4), Y(-0.9), X(1.4), Y(0), 0.4); line(X(3.4), Y(-0.9), X(3.4), Y(0), 0.4); text("Canopy over", X(2.4), Y(-0.65), 5, { center: true, color: G });
  } else door(2.2, 3.94, 0.9, 0.12, [2.2, 3.94], down, 0, ["D14", 3.58]);

  // stair (grid 4-5): treads, direction
  for (let i = 0; i <= 8; i++) line(X(11.56), Y(0.7 + i * 0.28), X(12.9), Y(0.7 + i * 0.28), 0.3);
  for (let i = 0; i <= 8; i++) line(X(13.1), Y(0.7 + i * 0.28), X(14.44), Y(0.7 + i * 0.28), 0.3);
  line(X(13.0), Y(0.7), X(13.0), Y(2.94), 0.6); line(X(12.23), Y(0.8), X(12.23), Y(3.02), 0.3); line(X(12.23), Y(3.02), X(13.77), Y(3.02), 0.3); line(X(13.77), Y(3.02), X(13.77), Y(0.9), 0.3);
  p.drawSvgPath("M 0 0 L -3 -7 L 3 -7 Z", { x: X(13.77), y: Y(0.9), color: K, rotate: degrees(180) });
  text(floor === 0 ? "UP 18 R 178/280" : "DN 18 R 178/280", X(13.6), Y(0.48), 4.6, { center: true });
  if (floor === 1) line(X(11.56), Y(1.9), X(12.9), Y(2.2), 0.5, K, [4, 2]);

  // fittings
  for (let i = 0; i < 3; i++) { rect(X(5.0 + i * 0.75), Y(0.5), 0.5 * M, 0.6 * M, { t: 0.3 }); circle(X(5.25 + i * 0.75), Y(0.75), 3, { t: 0.3 }); line(X(4.9 + i * 0.75), Y(0.42), X(4.9 + i * 0.75), Y(1.35), 0.3); }
  rect(X(4.62), Y(3.4), 1.12 * M, 0.45 * M, { t: 0.3 }); for (let i = 0; i < 2; i++) circle(X(4.92 + i * 0.52), Y(3.62), 3.2, { t: 0.3 });
  if (floor === 0) { rect(X(13.0), Y(9.0), 4.5 * M, 0.6 * M, { t: 0.3 }); rect(X(17.0), Y(6.7), 0.6 * M, 2.3 * M, { t: 0.3 }); circle(X(14.0), Y(9.3), 4, { t: 0.3 }); rect(X(15.2), Y(9.08), 0.9 * M, 0.44 * M, { t: 0.3 }); text("Worktop h = 0.90", X(15.2), Y(8.7), 4.8, { center: true, color: G }); }

  // rooms
  const north = floor === 0 ? [["GROUP ROOM 1", "0.01"], ["GROUP ROOM 2", "0.02"], ["KITCHEN", "0.03"]] : [["GROUP ROOM 3", "1.01"], ["GROUP ROOM 4", "1.02"], ["SLEEP ROOM", "1.03"]];
  const south = floor === 0 ? [["ENTRANCE HALL", "0.04"], ["WC CHILDREN", "0.05"], ["STAFF ROOM", "0.06"], ["STAIR 1", "0.07"], ["PLANT ROOM", "0.08"]] : [["OFFICE", "1.04"], ["WC STAFF", "1.05"], ["MEETING ROOM", "1.06"], ["STAIR 1", "1.07"], ["STORAGE", "1.08"]];
  const finN = floor === 0 ? ["Linoleum 2.5 mm", "Linoleum 2.5 mm", "Ceramic tile R10"] : ["Linoleum 2.5 mm", "Linoleum 2.5 mm", "Carpet tile"];
  const finS = floor === 0 ? ["Ceramic tile R10", "Ceramic tile R10", "Linoleum 2.5 mm", "Terrazzo", "Epoxy coating"] : ["Carpet tile", "Ceramic tile R10", "Carpet tile", "Terrazzo", "Linoleum 2.5 mm"];
  const label = (cx, cy, [name, no], area, fin, small) => {
    text(name, X(cx), Y(cy) + 9, small ? 5.6 : 7, { center: true, bold: true });
    text(no, X(cx), Y(cy) + 1, small ? 5.2 : 6, { center: true });
    text(m2(area), X(cx), Y(cy) - 7, small ? 5.2 : 6, { center: true });
    text(fin, X(cx), Y(cy) - 14.5, 4.6, { center: true, color: G });
  };
  const nx = [EXT, ...NORTH_X.flatMap((g) => [g - 0.06, g + 0.06]), BW - EXT];
  north.forEach((r, i) => { const a = nx[i * 2], b = nx[i * 2 + 1]; label((a + b) / 2, 7.9, r, (b - a) * 3.92, finN[i]); });
  const sx = [EXT, ...[4.5, 7.5, 11.5, 14.5].flatMap((g) => [g - 0.06, g + 0.06]), BW - EXT];
  south.forEach((r, i) => { const a = sx[i * 2], b = sx[i * 2 + 1]; if (i === 3) { text(r[0], X(12.0), Y(0.48), 5, { center: true, bold: true }); return; } label((a + b) / 2, i === 1 ? 2.25 : 2.0, r, (b - a) * 3.58, finS[i], b - a < 3.2); });
  text(`CORRIDOR  ${floor === 0 ? "0.09" : "1.09"}  ·  ${m2(17.28 * 1.54)}  ·  Linoleum 2.5 mm`, X(9.6), Y(4.72), 5.6, { center: true, bold: true });

  // dimensions
  const dy1 = Y(-1.35), dy2 = Y(-2.0);
  for (let i = 0; i < GRID_X.length - 1; i++) dimH(X(GRID_X[i]), X(GRID_X[i + 1]), dy1, (GRID_X[i + 1] - GRID_X[i]).toFixed(2));
  dimH(X(0), X(BW), dy2, BW.toFixed(2));
  const tx = [0.18, ...NORTH_X, 17.82];
  for (let i = 0; i < 3; i++) dimH(X(tx[i]), X(tx[i + 1]), Y(BD + 0.75), (tx[i + 1] - tx[i]).toFixed(2));
  const dx1 = X(-0.95), dx2 = X(-1.6);
  for (let i = 0; i < GRID_Y.length - 1; i++) dimV(dx1, Y(GRID_Y[i]), Y(GRID_Y[i + 1]), (GRID_Y[i + 1] - GRID_Y[i]).toFixed(2));
  dimV(dx2, Y(0), Y(BD), BD.toFixed(2));
  // one room, clear size
  line(X(EXT), Y(9.2), X(6.44), Y(9.2), 0.25, G); tick(X(EXT), Y(9.2)); tick(X(6.44), Y(9.2)); text("6.08 clear", X(3.4), Y(9.2) + 2, 5, { center: true, color: G });

  // section A-A (looking east) and the detail callouts
  const sxm = 9.5;
  line(X(sxm), Y(-3.5), X(sxm), Y(-2.3), 1.1, K, [10, 3, 3, 3]); line(X(sxm), Y(BD + 1.25), X(sxm), Y(BD + 2.2), 1.1, K, [10, 3, 3, 3]);
  for (const yy of [Y(-3.5), Y(BD + 2.2)]) { p.drawSvgPath("M 0 0 L 12 5 L 0 10 Z", { x: X(sxm), y: yy + 5, color: K }); refBubble(X(sxm) - 16, yy, "A", "A-311"); }
  circle(X(0.3), Y(0.3), 15, { dash: [3, 2], t: 0.5 }); leader(X(0.3) - 10.6, Y(0.3) - 10.6, X(-1.75), Y(-3.3) + 12); refBubble(X(-1.75) - 4, Y(-3.3), 1, "A-511");
  circle(X(BW - 0.18), Y(7.6), 13, { dash: [3, 2], t: 0.5 }); leader(X(BW - 0.18) + 13, Y(7.6), X(BW + 1.25), Y(7.6)); refBubble(X(BW + 1.25) + 13, Y(7.6), 2, "A-511");

  // notes on the drawing
  if (floor === 0) {
    leader(X(2.0), Y(-0.45), X(1.3), Y(-3.38)); text("Entrance door D04: aluminium, thermally broken,", X(0.9), Y(-3.62), 5.2); text("barrier-free threshold max. 20 mm, panic hardware", X(0.9), Y(-3.84), 5.2);
    leader(X(17.1), Y(3.3), X(BW + 0.7), Y(3.3)); text("Plant room: floor gully DN 100,", X(BW + 0.8), Y(3.3) + 2, 5.2); text("fire door T30-RS (D08), wall F90", X(BW + 0.8), Y(3.3) - 4.5, 5.2);
    text("Underfloor heating in all rooms except 0.08. Screed joints at door thresholds.", X(0), Y(BD + 1.55), 5.6);
    text("First floor plan: see A-112. Sections and elevation: see A-311. Details: see A-511.", X(0), Y(BD + 1.9) + 4, 5.6, { bold: true });
  } else {
    leader(X(14.2), Y(2.4), X(BW + 0.7), Y(3.3)); text("Stair 1: balustrade h = 1.10 m,", X(BW + 0.8), Y(3.3) + 2, 5.2); text("child handrail at 0.65 m, smoke", X(BW + 0.8), Y(3.3) - 4.5, 5.2); text("vent 1.0 m² at roof (see A-311)", X(BW + 0.8), Y(3.3) - 11, 5.2);
    leader(X(17.2), Y(9.0), X(BW + 0.7), Y(9.4)); text("Sleep room: blackout blinds,", X(BW + 0.8), Y(9.4) + 2, 5.2); text("acoustic ceiling class A", X(BW + 0.8), Y(9.4) - 4.5, 5.2);
    text("Suspended acoustic ceiling at +2.70 above FFL in group rooms. Slab edge: see detail 3 / A-511.", X(0), Y(BD + 1.55), 5.6);
    text("Ground floor plan: see A-111. Sections and elevation: see A-311. Details: see A-511.", X(0), Y(BD + 1.9) + 4, 5.6, { bold: true });
  }

  viewTitle(40, 150, 1, floor === 0 ? "GROUND FLOOR PLAN" : "FIRST FLOOR PLAN", "1:100");
  text(`FFL ${floor === 0 ? "±0.00 = 34.20 m above sea level" : "+3.20"}`, 70, 132, 6.5, { color: G });
  scaleBar(60, 92, M, [1, 2, 5, 10]);
  northArrow(SX - 52, H - 78);

  // door schedule
  const tx0 = 372, ty0 = 172; const cols = [0, 34, 110, 168, 232];
  text("DOOR SCHEDULE", tx0, ty0, 7.5, { bold: true });
  const rows = floor === 0
    ? [["NO.", "ROOM", "SIZE (W x H)", "TYPE", "FIRE RATING"], ["D01", "Group room 1", "0.90 x 2.10", "Timber, glazed", "-"], ["D02", "Group room 2", "0.90 x 2.10", "Timber, glazed", "-"], ["D03", "Kitchen", "0.90 x 2.10", "Timber", "T30"], ["D04", "Entrance", "1.20 x 2.20", "Aluminium, double", "-"], ["D05", "WC children", "0.90 x 2.10", "Timber", "-"], ["D06", "Staff room", "0.90 x 2.10", "Timber", "-"], ["D07", "Stair 1", "0.90 x 2.10", "Steel, glazed", "T30-RS"], ["D08", "Plant room", "0.90 x 2.10", "Steel", "T30-RS"]]
    : [["NO.", "ROOM", "SIZE (W x H)", "TYPE", "FIRE RATING"], ["D11", "Group room 3", "0.90 x 2.10", "Timber, glazed", "-"], ["D12", "Group room 4", "0.90 x 2.10", "Timber, glazed", "-"], ["D13", "Sleep room", "0.90 x 2.10", "Timber, acoustic", "-"], ["D14", "Office", "0.90 x 2.10", "Timber", "-"], ["D15", "WC staff", "0.90 x 2.10", "Timber", "-"], ["D16", "Meeting room", "0.90 x 2.10", "Timber, glazed", "-"], ["D17", "Stair 1", "0.90 x 2.10", "Steel, glazed", "T30-RS"], ["D18", "Storage", "0.90 x 2.10", "Timber", "T30"]];
  rows.forEach((r, i) => { const y = ty0 - 12 - i * 9.6; r.forEach((c, j) => text(c, tx0 + cols[j], y, 5.6, { bold: i === 0 })); line(tx0, y - 2.6, tx0 + 300, y - 2.6, i === 0 ? 0.5 : 0.2, i === 0 ? K : LG); });
  rect(tx0 - 6, ty0 - 12 - rows.length * 9.6 + 4, 312, rows.length * 9.6 + 18, { t: 0.4 });
  // gross floor area
  text("AREAS", 704, 196, 7.5, { bold: true });
  [["Gross floor area", m2(BW * BD)], ["Net room area", m2(23.83 + 23.05 + 19.91 + 14.61 + 10.31 + 13.89 + 10.31 + 11.03 + 26.61)], ["Building footprint", "18.00 x 10.00 m"]].forEach(([a, b], i) => { text(a, 704, 184 - i * 10, 5.8); text(b, 846, 184 - i * 10, 5.8, { right: true, bold: true }); });
}

// ---------- A-311: section A-A and the south elevation ----------
function section(sheet) {
  frame(sheet);
  const M = MM * 10;
  // section A-A, cut at grid 3-4, looking east: the 10.00 m depth of the building
  const ox = 128, z0 = 548; const X = (v) => ox + v * M, Z = (v) => z0 + v * M;
  const conc = (x, z, w, h) => { rect(X(x), Z(z), w * M, h * M, { fill: WHITE, t: 0.7 }); hatch(X(x), Z(z), w * M, h * M, 4.5, 1); };
  const mas = (x, z, w, h) => { rect(X(x), Z(z), w * M, h * M, { fill: WHITE, t: 0.7 }); hatch(X(x), Z(z), w * M, h * M, 5.5, -1); };
  // ground
  earth(X(-2.4), Z(-1.25), 2.4 * M, 1.1 * M); earth(X(BD), Z(-1.25), 2.4 * M, 1.1 * M); earth(X(0.36), Z(-1.25), 9.28 * M, 0.7 * M);
  line(X(-2.4), Z(-0.15), X(0), Z(-0.15), 0.9); line(X(BD), Z(-0.15), X(BD + 2.4), Z(-0.15), 0.9); text("-0.15 Ground level", X(BD + 0.5), Z(-0.15) + 3, 5.2);
  // footings and foundation walls
  for (const x of [-0.12, BD - 0.48]) conc(x, -1.0, 0.6, 0.4);
  for (const x of [0.06, BD - 0.30]) conc(x, -0.6, 0.24, 0.35);
  for (const x of [3.76, 5.42]) conc(x, -0.75, 0.48, 0.3);
  // slabs
  rect(X(0.3), Z(-0.37), 9.4 * M, 0.12 * M, { fill: WHITE, t: 0.4 }); zigzag(X(0.3), Z(-0.37), 9.4 * M, 0.12 * M);
  conc(0.06, -0.25, 9.88, 0.25);
  conc(0.06, 2.95, 9.88, 0.25); conc(0.06, 6.15, 9.88, 0.25);
  // walls: outer (masonry 0.24 + insulation 0.12), corridor walls
  for (const z of [0, 3.2]) {
    for (const x of [0.12, BD - 0.36]) { mas(x, z, 0.24, 0.9); mas(x, z + 2.2, 0.24, 0.75); }
    for (const x of [3.94, 5.60]) mas(x, z, 0.12, 2.95);
    // windows in the outer walls
    for (const x of [0.12, BD - 0.36]) { rect(X(x), Z(z + 0.9), 0.24 * M, 1.3 * M, { fill: WHITE, t: 0.4 }); line(X(x + 0.1), Z(z + 0.9), X(x + 0.1), Z(z + 2.2), 0.3); line(X(x + 0.14), Z(z + 0.9), X(x + 0.14), Z(z + 2.2), 0.3); }
    // doors in the corridor walls, seen beyond
    for (const x of [3.94, 5.60]) { rect(X(x) - 0.2, Z(z), 0.12 * M + 0.4, 2.1 * M, { fill: WHITE, t: 0.3 }); }
    // suspended ceiling
    line(X(0.36), Z(z + 2.7), X(3.94), Z(z + 2.7), 0.3, G, [4, 2]); line(X(5.72), Z(z + 2.7), X(9.64), Z(z + 2.7), 0.3, G, [4, 2]);
  }
  for (const x of [0, BD - 0.12]) { rect(X(x), Z(-0.6), 0.12 * M, 7.3 * M, { fill: WHITE, t: 0.4 }); zigzag(X(x), Z(-0.6), 0.12 * M, 7.3 * M); }
  // parapet, roof build-up
  for (const x of [0.12, BD - 0.36]) conc(x, 6.4, 0.24, 0.6);
  rect(X(0.36), Z(6.4), 9.28 * M, 0.2 * M, { fill: WHITE, t: 0.4 }); zigzag(X(0.36), Z(6.4), 9.28 * M, 0.2 * M);
  rect(X(0.36), Z(6.6), 9.28 * M, 0.06 * M, { fill: WHITE, t: 0.3 }); dots(X(0.36), Z(6.6), 9.28 * M, 0.06 * M, 3, 0.4, G, true);
  line(X(-0.04), Z(7.02), X(0.4), Z(7.02), 1.2); line(X(BD - 0.4), Z(7.02), X(BD + 0.04), Z(7.02), 1.2);
  // room names
  [["STAFF ROOM 0.06", 2.15, 1.4], ["CORRIDOR", 4.83, 1.4], ["GROUP ROOM 2  0.02", 7.68, 1.4], ["MEETING ROOM 1.06", 2.15, 4.6], ["CORRIDOR", 4.83, 4.6], ["GROUP ROOM 4  1.02", 7.68, 4.6]].forEach(([n, x, z]) => text(n, X(x), Z(z), n === "CORRIDOR" ? 4.6 : 5.6, { center: true, bold: true }));
  text("Suspended acoustic ceiling +2.70", X(7.68), Z(2.76), 4.4, { center: true, color: G });
  // levels
  const lx = X(BD + 2.4) + 40;
  [[7.0, "+7.00", "Top of parapet"], [6.4, "+6.40", "Top of roof slab"], [3.2, "+3.20", "FFL first floor"], [0, "±0.00", "FFL ground floor"], [-1.0, "-1.00", "Underside of footing"]].forEach(([z, l, n]) => { line(X(BD + 0.2), Z(z), lx - 34, Z(z), 0.2, G, [2, 2]); levelMark(lx, Z(z), l, n); });
  // heights
  const hx = X(-2.4) - 14;
  dimV(hx, Z(0), Z(2.95), "2.95"); dimV(hx, Z(2.95), Z(3.2), "25"); dimV(hx, Z(3.2), Z(6.15), "2.95"); dimV(hx, Z(6.15), Z(6.4), "25"); dimV(hx, Z(6.4), Z(7.0), "60");
  dimV(hx - 24, Z(0), Z(7.0), "7.00");
  dimH(X(0), X(BD), Z(-1.25) - 16, "10.00"); dimH(X(0.18), X(4.0), Z(-1.25) - 2, "3.82"); dimH(X(4.0), X(5.66), Z(-1.25) - 2, "1.66"); dimH(X(5.66), X(9.82), Z(-1.25) - 2, "4.16");
  [[0.18, "A"], [4.0, "B"], [5.66, "C"], [9.82, "D"]].forEach(([g, n]) => { line(X(g), Z(7.25), X(g), Z(7.75), 0.3, G, [10, 3, 2, 3]); bubble(X(g), Z(8.05), n, 8); });
  // detail callouts
  circle(X(0.2), Z(-0.1), 16, { dash: [3, 2], t: 0.5 }); leader(X(0.2) - 11, Z(-0.1) - 11.5, X(-1.4), Z(-1.9)); refBubble(X(-1.4) - 12, Z(-1.9) - 6, 1, "A-511");
  circle(X(BD - 0.2), Z(5.5), 15, { dash: [3, 2], t: 0.5 }); leader(X(BD - 0.2) + 15, Z(5.5), X(BD + 1.3), Z(5.2)); refBubble(X(BD + 1.3) + 13, Z(5.2), 2, "A-511");
  circle(X(0.2), Z(6.7), 16, { dash: [3, 2], t: 0.5 }); leader(X(0.2) - 14, Z(6.7) + 8, X(-1.3), Z(7.6)); refBubble(X(-1.3) - 12, Z(7.6) + 5, 3, "A-511");
  // build-up notes
  const nx0 = 606, ny0 = 770;
  text("BUILD-UPS", nx0, ny0, 7.5, { bold: true });
  [["Flat roof (R1)", "Gravel 50 mm · bituminous membrane, 2 layers · PIR insulation 200 mm · vapour barrier · reinforced concrete slab 250 mm"],
   ["Ground floor (F1)", "Linoleum 2.5 mm · cement screed 70 mm with underfloor heating · PE foil · EPS insulation 100 mm · DPM · reinforced concrete slab 250 mm · XPS 120 mm"],
   ["First floor (F2)", "Linoleum 2.5 mm · cement screed 60 mm · impact sound insulation 30 mm · reinforced concrete slab 250 mm · suspended acoustic ceiling"],
   ["External wall (W1)", "Mineral render 20 mm · mineral wool insulation 120 mm · clay block masonry 240 mm · gypsum plaster 15 mm · U = 0.21 W/m²K"],
   ["Corridor wall (W2)", "Clay block masonry 115 mm, plastered both sides, F90 where it bounds stair 1"]].forEach(([h, t], i) => {
    const y = ny0 - 14 - i * 38; text(h, nx0, y, 6.2, { bold: true }); wrap(t, 238, 5.6).forEach((l, j) => text(l, nx0, y - 8 - j * 7, 5.6));
  });
  text("Plans: see A-111 (ground floor) and A-112 (first floor).", nx0, 560, 5.8, { bold: true }); text("Details 1 to 3: see A-511.", nx0, 552, 5.8, { bold: true });
  text("Concrete C25/30, exposure class XC1 inside, XC4/XF1 outside.", nx0, 540, 5.6); text("Reinforcement B500B.", nx0, 532.5, 5.6);
  viewTitle(40, 432, 1, "SECTION A-A", "1:100");

  // south elevation: 18.00 m long
  const ex = 128, e0 = 150; const EX = (v) => ex + v * M, EZ = (v) => e0 + v * M;
  rect(EX(0), EZ(-0.15), BW * M, 7.15 * M, { t: 0.9, fill: WHITE });
  line(EX(-1.6), EZ(-0.15), EX(BW + 1.6), EZ(-0.15), 1.2); earth(EX(-1.6), EZ(-0.6), (BW + 3.2) * M, 0.42 * M);
  line(EX(0), EZ(6.4), EX(BW), EZ(6.4), 0.3, G); line(EX(0), EZ(3.2), EX(BW), EZ(3.2), 0.25, LG, [6, 3]); line(EX(0), EZ(0.3), EX(BW), EZ(0.3), 0.3, G);
  rect(EX(-0.05), EZ(7.0), (BW + 0.1) * M, 0.05 * M, { fill: K });
  const ewin = (x, z, w, h, mullions = 1) => { rect(EX(x), EZ(z), w * M, h * M, { t: 0.6 }); rect(EX(x) + 1.2, EZ(z) + 1.2, w * M - 2.4, h * M - 2.4, { t: 0.25 }); for (let i = 1; i <= mullions; i++) line(EX(x + (w * i) / (mullions + 1)), EZ(z), EX(x + (w * i) / (mullions + 1)), EZ(z + h), 0.4); line(EX(x) - 2, EZ(z) - 1, EX(x + w) + 2, EZ(z) - 1, 0.7); };
  for (const z of [0, 3.2]) { ewin(5.55, z + 1.4, 0.9, 0.8, 0); ewin(8.6, z + 0.9, 1.8, 1.3); ewin(12.4, z + 0.9, 1.2, 1.3, 0); }
  ewin(1.5, 4.1, 1.8, 1.3);
  rect(EX(1.8), EZ(0), 1.2 * M, 2.2 * M, { t: 0.7 }); line(EX(2.4), EZ(0), EX(2.4), EZ(2.2), 0.4); rect(EX(1.9), EZ(0.9), 0.4 * M, 1.1 * M, { t: 0.25 }); rect(EX(2.5), EZ(0.9), 0.4 * M, 1.1 * M, { t: 0.25 });
  rect(EX(1.4), EZ(2.45), 2.0 * M, 0.12 * M, { fill: LG, t: 0.5 }); line(EX(1.5), EZ(0), EX(1.5), EZ(2.45), 0.5); line(EX(3.3), EZ(0), EX(3.3), EZ(2.45), 0.5);
  for (let i = 0; i < 9; i++) line(EX(14.6), EZ(0.45 + i * 0.3), EX(17.6), EZ(0.45 + i * 0.3), 0.25, G); rect(EX(14.6), EZ(0.3), 3.0 * M, 2.7 * M, { t: 0.4 });
  leader(EX(16.1), EZ(1.6), EX(BW + 1.3), EZ(1.2)); text("Louvre, powder-coated", EX(BW + 1.3) + 3, EZ(1.2) + 3, 5.2); text("aluminium, RAL 7016", EX(BW + 1.3) + 3, EZ(1.2) - 3, 5.2);
  leader(EX(10.9), EZ(5.6), EX(BW + 1.3), EZ(5.9)); text("Mineral render, white,", EX(BW + 1.3) + 3, EZ(5.9) + 3, 5.2); text("RAL 9010, grain 2 mm", EX(BW + 1.3) + 3, EZ(5.9) - 3, 5.2);
  leader(EX(17.0), EZ(0.1), EX(BW + 1.3), EZ(-0.9) + 16); text("Plinth: fibre cement panel,", EX(BW + 1.3) + 3, EZ(-0.9) + 16, 5.2); text("anthracite, 300 mm high", EX(BW + 1.3) + 3, EZ(-0.9) + 10, 5.2);
  leader(EX(2.4), EZ(2.5), EX(-1.2), EZ(3.6)); text("Entrance canopy, steel", EX(-1.2) - 3, EZ(3.6) + 8, 5.2, { right: true }); text("frame, see detail 2 / A-511", EX(-1.2) - 3, EZ(3.6) + 2, 5.2, { right: true });
  GRID_X.forEach((g, i) => { line(EX(g), EZ(7.2), EX(g), EZ(7.6), 0.3, G, [10, 3, 2, 3]); bubble(EX(g), EZ(7.9), String(i + 1), 7.5); });
  [[7.0, "+7.00"], [3.2, "+3.20"], [0, "±0.00"]].forEach(([z, l]) => levelMark(EX(-1.6) - 26, EZ(z), l));
  dimH(EX(0), EX(BW), EZ(-0.6) - 14, "18.00");
  viewTitle(40, 62, 2, "SOUTH ELEVATION", "1:100");
  scaleBar(SX - 190, 44, M, [1, 2, 5]);
}

// ---------- A-511: details 1:10 ----------
function details(sheet) {
  frame(sheet);
  const M = MM * 100; // 1:10 -> 1 m = 100 mm
  const key = (x, y, n) => { circle(x, y, 5.5, { fill: WHITE, t: 0.4 }); text(String(n), x, y - 2.2, 6, { center: true, bold: true }); };
  const keynotes = (x, y, list) => list.forEach((s, i) => { key(x + 5, y - i * 11 + 2, i + 1); text(s, x + 15, y - i * 11, 5.8); });
  const box = (X, Y, x, y, w, h, kind) => {
    const px = X(x), py = Y(y), pw = w * M, ph = h * M;
    rect(px, py, pw, ph, { fill: WHITE, t: 0.8 });
    if (kind === "conc") { hatch(px, py, pw, ph, 7, 1); dots(px, py, pw, ph, 13, 0.5); }
    if (kind === "mas") hatch(px, py, pw, ph, 6, -1);
    if (kind === "ins") zigzag(px, py, pw, ph);
    if (kind === "scr") dots(px, py, pw, ph, 5, 0.45);
    if (kind === "grav") dots(px, py, pw, ph, 6.5, 1.6, G, true);
  };
  const base = 372;

  // 1. wall base at the ground slab (x 0..0.80 m, y -0.60..0.45 m around FFL)
  {
    const ox = 46, oy = base + 0.6 * M; const X = (v) => ox + v * M, Y = (v) => oy + v * M;
    earth(X(0), Y(-0.6), 0.1 * M, 0.45 * M); line(X(-0.03), Y(-0.15), X(0.1), Y(-0.15), 1);
    box(X, Y, 0.44, -0.6, 0.36, 0.21, "grav");
    box(X, Y, 0.24, -0.6, 0.2, 0.43, "conc");       // foundation wall
    box(X, Y, 0.24, -0.39, 0.56, 0.22, "conc");     // slab 220 on the wall
    box(X, Y, 0.1, -0.6, 0.14, 0.9, "ins");         // perimeter insulation XPS
    box(X, Y, 0.1, 0.3, 0.14, 0.15, "ins");         // wall insulation above
    box(X, Y, 0.24, -0.17, 0.2, 0.62, "mas");       // masonry
    box(X, Y, 0.44, -0.17, 0.36, 0.1, "ins");       // floor insulation
    box(X, Y, 0.44, -0.07, 0.36, 0.07, "scr");      // screed
    line(X(0.24), Y(-0.17), X(0.8), Y(-0.17), 1.4);  // DPM
    line(X(0.085), Y(-0.6), X(0.085), Y(0.45), 1.1); // render / plinth render
    line(X(0.455), Y(0), X(0.455), Y(0.45), 0.5);    // internal plaster
    line(X(0.44), Y(0.004), X(0.8), Y(0.004), 1);    // floor finish
    for (let i = 0; i < 2; i++) circle(X(0.56 + i * 0.15), Y(-0.035), 2.2, { t: 0.4 }); // heating pipes
    line(X(0.8), Y(-0.6), X(0.8), Y(0.45), 0.3, G, [6, 2, 1, 2]);
    levelMark(X(0.8) + 44, Y(0), "±0.00", "FFL"); levelMark(X(-0.03) - 2, Y(-0.15), "-0.15", "");
    dimH(X(0.1), X(0.24), Y(0.45) + 12, "140"); dimH(X(0.24), X(0.44), Y(0.45) + 12, "240"); dimH(X(0.085), X(0.455), Y(0.45) + 26, "365");
    dimV(X(0.8) + 16, Y(-0.39), Y(-0.17), "220"); dimV(X(0.8) + 16, Y(-0.17), Y(-0.07), "100"); dimV(X(0.8) + 16, Y(-0.07), Y(0), "70");
    key(X(0.03), Y(0.2), 1); key(X(0.17), Y(-0.3), 2); key(X(0.34), Y(0.2), 3); key(X(0.34), Y(-0.48), 4); key(X(0.62), Y(-0.28), 5); key(X(0.62), Y(-0.12), 6); key(X(0.7), Y(-0.035), 7); key(X(0.62), Y(-0.5), 8); key(X(0.5), Y(-0.19), 9);
    viewTitle(46, base - 34, 1, "WALL BASE AT GROUND SLAB", "1:10");
    keynotes(46, base - 62, ["Plinth render, water-repellent, to 300 mm above ground", "Perimeter insulation XPS 140 mm, bonded", "Clay block masonry 240 mm, first course in mortar group III", "Foundation wall, concrete C25/30, 200 mm", "Reinforced concrete slab 220 mm", "EPS floor insulation 100 mm, 150 kPa", "Cement screed 70 mm with underfloor heating pipes", "Capillary break, gravel 16/32, 200 mm", "DPM, bituminous membrane, lapped 100 mm onto the wall"]);
  }

  // 2. window head with lintel (x 0..0.75, y 0..1.0)
  {
    const ox = 330, oy = base; const X = (v) => ox + v * M, Y = (v) => oy + v * M;
    box(X, Y, 0.24, 0.65, 0.2, 0.35, "mas");
    box(X, Y, 0.24, 0.42, 0.2, 0.23, "conc");       // lintel
    box(X, Y, 0.1, 0.42, 0.14, 0.58, "ins");
    box(X, Y, 0.1, 0.36, 0.1, 0.06, "ins");         // reveal insulation
    line(X(0.085), Y(0.36), X(0.085), Y(1.0), 1.1); line(X(0.085), Y(0.36), X(0.2), Y(0.36), 1.1);
    line(X(0.455), Y(0.4), X(0.455), Y(1.0), 0.5); line(X(0.3), Y(0.4), X(0.455), Y(0.4), 0.5);
    // frame and glazing
    rect(X(0.2), Y(0.33), 0.08 * M, 0.09 * M, { fill: LG, t: 0.7 }); rect(X(0.215), Y(0.24), 0.05 * M, 0.09 * M, { fill: WHITE, t: 0.6 });
    for (const dx of [0.228, 0.24, 0.252]) line(X(dx), Y(0), X(dx), Y(0.26), 0.4);
    line(X(0.2), Y(0.42), X(0.3), Y(0.42), 0.8, K, [2, 1.5]); // airtight tape
    rect(X(0.105), Y(0.26), 0.085 * M, 0.1 * M, { t: 0.5 }); circle(X(0.1475), Y(0.31), 7, { t: 0.4 }); // blind box
    line(X(0.1475), Y(0), X(0.1475), Y(0.26), 0.4, G, [3, 2]);
    for (let i = 0; i < 3; i++) { p.drawCircle({ x: X(0.3 + i * 0.05), y: Y(0.46), size: 1.6, color: K }); }
    line(X(0), Y(0), X(0.75), Y(0), 0.3, G, [6, 2, 1, 2]);
    text("OUTSIDE", X(0.02), Y(0.9), 6, { color: G }); text("INSIDE", X(0.56), Y(0.9), 6, { color: G });
    levelMark(X(0.75) + 2, Y(0.4), "+2.20", "Head of opening");
    dimH(X(0.1), X(0.24), Y(1.0) + 12, "140"); dimH(X(0.24), X(0.44), Y(1.0) + 12, "240");
    dimV(X(0.75) - 14, Y(0.42), Y(0.65), "230");
    key(X(0.17), Y(0.8), 1); key(X(0.34), Y(0.82), 2); key(X(0.34), Y(0.55), 3); key(X(0.24), Y(0.375), 4); key(X(0.147), Y(0.31) - 14, 5); key(X(0.33), Y(0.3), 6); key(X(0.24), Y(0.1), 7);
    viewTitle(330, base - 34, 2, "WINDOW HEAD", "1:10");
    keynotes(330, base - 62, ["Mineral wool insulation 140 mm, render 20 mm", "Clay block masonry 240 mm", "Precast concrete lintel 240 x 230, 3 dia. 12", "Timber-aluminium frame, fixed with brackets", "External venetian blind in insulated box", "Airtight tape inside, vapour-open tape outside", "Triple glazing Ug = 0.6 W/m²K"]);
  }

  // 3. roof parapet (x 0..0.80, y 0..1.05)
  {
    const ox = 610, oy = base; const X = (v) => ox + v * M, Y = (v) => oy + v * M;
    box(X, Y, 0.24, 0, 0.2, 0.3, "mas");
    box(X, Y, 0.24, 0.3, 0.56, 0.25, "conc");       // roof slab
    box(X, Y, 0.24, 0.55, 0.2, 0.4, "conc");        // parapet upstand
    box(X, Y, 0.1, 0, 0.14, 0.95, "ins");
    box(X, Y, 0.44, 0.55, 0.36, 0.2, "ins");        // roof insulation
    box(X, Y, 0.44, 0.76, 0.36, 0.05, "grav");
    box(X, Y, 0.44, 0.75, 0.06, 0.16, "ins");       // upstand insulation wedge
    line(X(0.5), Y(0.76), X(0.8), Y(0.76), 1.4); line(X(0.5), Y(0.76), X(0.5), Y(0.92), 1.4); line(X(0.44), Y(0.92), X(0.5), Y(0.92), 1.4); // membrane
    line(X(0.44), Y(0.55), X(0.8), Y(0.55), 0.9, K, [3, 1.5]); // vapour barrier
    line(X(0.085), Y(0), X(0.085), Y(0.95), 1.1);
    rect(X(0.1), Y(0.95), 0.36 * M, 0.03 * M, { fill: LG, t: 0.5 }); // timber plate
    line(X(0.06), Y(0.93), X(0.06), Y(0.995), 1.3); line(X(0.06), Y(0.995), X(0.53), Y(0.985), 1.3); line(X(0.53), Y(0.985), X(0.53), Y(0.93), 1.3); // coping
    line(X(0.455), Y(0), X(0.455), Y(0.3), 0.5);
    line(X(0.8), Y(0), X(0.8), Y(1.0), 0.3, G, [6, 2, 1, 2]);
    levelMark(X(0) - 40, Y(0.55), "+6.40", "Top of roof slab"); levelMark(X(0) - 40, Y(0.985), "+7.00", "Top of parapet");
    dimV(X(0.8) + 14, Y(0.3), Y(0.55), "250"); dimV(X(0.8) + 14, Y(0.55), Y(0.75), "200"); dimH(X(0.1), X(0.24), Y(0) - 14, "140"); dimH(X(0.24), X(0.44), Y(0) - 14, "240");
    key(X(0.3), Y(1.03), 1); key(X(0.34), Y(0.75), 2); key(X(0.62), Y(0.65), 3); key(X(0.62), Y(0.84), 4); key(X(0.56), Y(0.92), 5); key(X(0.62), Y(0.42), 6); key(X(0.17), Y(0.5), 7); key(X(0.7), Y(0.52), 8);
    viewTitle(610, base - 34, 3, "ROOF PARAPET", "1:10");
    keynotes(610, base - 62, ["Aluminium coping, 2 % fall inwards, on timber plate", "Reinforced concrete upstand 240 mm, C25/30", "PIR roof insulation 200 mm, laid to 2 % fall", "Gravel 16/32, 50 mm", "Bituminous membrane, 2 layers, upstand min. 150 mm", "Reinforced concrete roof slab 250 mm", "Mineral wool insulation 140 mm, render 20 mm", "Vapour barrier, bonded to the slab"]);
  }
  text("Details 1 to 3 are marked on the plans A-111 and A-112 and on section A-A, sheet A-311. All dimensions in millimetres.", 46, H - 44, 6.2, { bold: true });
  text("Check all dimensions on site. Do not scale from this drawing; written dimensions govern.", 46, H - 54, 5.8);
  scaleBar(SX - 250, 44, M, [0.1, 0.2, 0.5]);
}

// ---------- the four sheets ----------
const COMMON = [
  "1. All dimensions in metres unless noted; details in millimetres. Levels in metres relative to FFL ground floor ±0.00 = 34.20 m above sea level.",
  "2. Do not scale from this drawing. Written dimensions govern. Check all dimensions on site before starting work.",
  "3. Read with the structural drawings (S series) and the building services drawings (M and E series)."
];
const SHEETS = [
  { n: "A-111", title: "Ground floor plan", scale: "1:100", draw: (s) => plan(s, 0),
    notes: [...COMMON, "4. Fire doors T30-RS with door closers; walls of the plant room and stair 1 F90.", "5. All doors on escape routes open in the direction of escape; clear width min. 0.90 m.", "6. Wet rooms: waterproofing under tiles, floor fall 1.5 % to the gully."],
    legend: [["wall", "Wall, cut"], ["win", "Window"], ["door", "Door with swing"], ["grid", "Grid line"], ["sect", "Section line"], ["det", "Detail: number / sheet"]] },
  { n: "A-112", title: "First floor plan", scale: "1:100", draw: (s) => plan(s, 1),
    notes: [...COMMON, "4. Balustrades and window sills below 0.90 m: fall protection to 1.10 m above FFL.", "5. Sleep room 1.03: sound insulation of walls R'w min. 53 dB.", "6. Acoustic ceilings class A in group rooms, sleep room and meeting room."],
    legend: [["wall", "Wall, cut"], ["win", "Window"], ["door", "Door with swing"], ["grid", "Grid line"], ["sect", "Section line"], ["det", "Detail: number / sheet"]] },
  { n: "A-311", title: "Section A-A and south elevation", scale: "1:100", draw: section,
    notes: [...COMMON, "4. Roof drainage: two internal outlets DN 100 and two emergency overflows through the parapet.", "5. Smoke vent 1.0 m² above stair 1, opened from the ground floor.", "6. External wall U = 0.21 W/m²K; roof U = 0.14 W/m²K; windows Uw = 0.90 W/m²K."],
    legend: [["conc", "Reinforced concrete"], ["mas", "Masonry"], ["ins", "Thermal insulation"], ["earth", "Ground"], ["level", "Level"], ["det", "Detail: number / sheet"]] },
  { n: "A-511", title: "Details: wall base, window head, parapet", scale: "1:10", draw: details,
    notes: [...COMMON, "4. Airtightness: all window joints taped inside before plastering; blower-door test before finishes.", "5. Waterproofing to be inspected and signed off before backfilling and before the screed is laid.", "6. Thermal bridges at the wall base and the parapet built exactly as drawn."],
    legend: [["conc", "Reinforced concrete"], ["mas", "Masonry"], ["ins", "Thermal insulation"], ["scr", "Screed"], ["earth", "Ground"], ["level", "Level"]] }
];
const pages = [];
for (const s of SHEETS) { s.draw(s); pages.push({ title: `${s.n} ${s.title}`, page: p }); }

// bookmarks, one per sheet
const ctx = doc.context; const outlineRef = ctx.nextRef(); const refs = pages.map(() => ctx.nextRef());
pages.forEach((m, i) => {
  const d = ctx.obj({ Title: PDFString.of(m.title), Parent: outlineRef, Dest: [m.page.ref, PDFName.of("Fit")] });
  if (i > 0) d.set(PDFName.of("Prev"), refs[i - 1]); if (i < refs.length - 1) d.set(PDFName.of("Next"), refs[i + 1]);
  ctx.assign(refs[i], d);
});
ctx.assign(outlineRef, ctx.obj({ Type: "Outlines", First: refs[0], Last: refs[refs.length - 1], Count: PDFNumber.of(refs.length) }));
doc.catalog.set(PDFName.of("Outlines"), outlineRef);
fs.writeFileSync(out, await doc.save());
console.log("wrote", out, doc.getPageCount(), "pages");
