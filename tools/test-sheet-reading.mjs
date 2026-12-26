// Reading sheet number and title from a drawing's text (src/features/drawings/sheetReading.ts).
// Run: node tools/test-sheet-reading.mjs   (Node 23.6+ reads the .ts file directly)
import { readSheet, bookmarkGuess, linesOf } from "../src/features/drawings/sheetReading.ts";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log(`  ok ${name}`); } catch (e) { failed += 1; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const eq = (a, b, m) => { if (a !== b) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

// A piece of text: x, y in page fractions (y from the top), h = text height; width from the length.
const T = (str, x, y, h = 0.008) => ({ str, x, y, w: str.length * h * 0.55, h });

// The drawing area: notes, grid letters, a detail bubble pointing at another sheet.
const body = [
  T("1", 0.1, 0.05, 0.012), T("2", 0.3, 0.05, 0.012), T("A", 0.02, 0.2, 0.012),
  T("5", 0.4, 0.4, 0.01), T("A-501", 0.4, 0.415, 0.01),
  T("SEE DETAIL 3/A-502", 0.2, 0.5), T("Wall type W2, 175 mm", 0.25, 0.3)
];

const english = [
  ...body,
  T("PROJECT", 0.78, 0.82, 0.006), T("Kita Lindenhof", 0.78, 0.835, 0.012),
  T("SHEET TITLE", 0.78, 0.86, 0.006), T("Ground floor plan", 0.78, 0.873, 0.014),
  T("SCALE", 0.78, 0.9, 0.006), T("1:100", 0.84, 0.9, 0.008), T("FORMAT", 0.9, 0.9, 0.006), T("A1", 0.95, 0.9, 0.008),
  T("SHEET NO.", 0.78, 0.92, 0.006), T("A-101", 0.78, 0.932, 0.02),
  T("DATE", 0.9, 0.92, 0.006), T("12.11.2026", 0.9, 0.932, 0.008)
];

const german = [
  ...body,
  T("Bauvorhaben", 0.72, 0.8, 0.006), T("Neubau Kita Lindenhof, Berlin", 0.72, 0.812, 0.01),
  T("Planinhalt", 0.72, 0.84, 0.006), T("Grundriss Erdgeschoss", 0.72, 0.852, 0.013),
  T("Maßstab 1:50", 0.72, 0.88, 0.008), T("Datum 03.12.2026", 0.85, 0.88, 0.008),
  T("Plan-Nr.: AR-EG-101", 0.72, 0.91, 0.014), T("Index B", 0.9, 0.91, 0.01)
];

test("English title block: number next to SHEET NO., title under SHEET TITLE", () => {
  const g = readSheet(english, { codes: ["A", "S", "M"] });
  eq(g.sheetNumber, "A-101", "number");
  eq(g.numberFrom, "label", "source");
  eq(g.title, "Ground floor plan", "title");
});

test("German title block: Plan-Nr. on the same line, Planinhalt label", () => {
  const g = readSheet(german, {});
  eq(g.sheetNumber, "AR-EG-101", "number");
  eq(g.numberFrom, "label", "source");
  eq(g.title, "Grundriss Erdgeschoss", "title");
});

test("a detail bubble (A-501) and the paper size (A1) are never the sheet's number", () => {
  const g = readSheet(english.filter((i) => i.str !== "A-101"), {});
  if (g.sheetNumber === "A-501" || g.sheetNumber === "A1" || g.sheetNumber === "A-502") throw new Error(`picked ${g.sheetNumber}`);
});

test("no labels: the biggest number in the title block", () => {
  const plain = [...body, T("Kita Lindenhof", 0.8, 0.88, 0.01), T("Section A–A", 0.8, 0.9, 0.012), T("S-201", 0.85, 0.94, 0.022)];
  const g = readSheet(plain, {});
  eq(g.sheetNumber, "S-201", "number");
  eq(g.numberFrom, "titleBlock", "source");
  eq(g.title, "Section A–A", "title");
});

test("a sheet we already have: the register's spelling wins (A101 -> A-101)", () => {
  const g = readSheet([...body, T("A101", 0.85, 0.94, 0.02)], { known: ["A-101", "A-102"] });
  eq(g.sheetNumber, "A-101", "number");
  eq(g.numberFrom, "known", "source");
});

test("split across two pieces of text: 'A-' and '102'", () => {
  const g = readSheet([...body, T("SHEET NO.", 0.8, 0.92, 0.006), T("A-", 0.8, 0.932, 0.02), T("102", 0.815, 0.932, 0.02)], {});
  eq(g.sheetNumber, "A-102", "number");
});

test("the bookmark names the page when the title block has no text", () => {
  const g = readSheet(body.filter((i) => !/A-50/.test(i.str)), { bookmark: "M-201 Ventilation level 1" });
  eq(g.sheetNumber, "M-201", "number");
  eq(g.numberFrom, "bookmark", "source");
  eq(g.title, "Ventilation level 1", "title");
});

test("a labelled number beats a bookmark that disagrees", () => {
  const g = readSheet(english, { bookmark: "Page 3" });
  eq(g.sheetNumber, "A-101", "number");
});

test("a scanned drawing (no text): nothing found", () => {
  const g = readSheet([], {});
  eq(g.sheetNumber, "", "number");
  eq(g.title, "", "title");
  eq(g.numberFrom, "", "source");
});

test("bookmark forms", () => {
  eq(bookmarkGuess("A-101 Ground floor plan").sheetNumber, "A-101", "plain");
  eq(bookmarkGuess("A101 - Ground floor plan").title, "Ground floor plan", "dash");
  eq(bookmarkGuess("Sheet S3.01: Foundations").sheetNumber, "S3.01", "decimal");
  eq(bookmarkGuess("Ground floor plan (A-101)").title, "Ground floor plan", "number last");
  eq(bookmarkGuess("Cover sheet").sheetNumber, "", "no number");
});

test("a drawing index lists every number but is no sheet", () => {
  const index = [T("DRAWING INDEX", 0.05, 0.05, 0.02), ...["A-101 Ground floor plan", "A-102 First floor plan", "A-201 Sections", "S-101 Foundation plan", "M-201 Ventilation"].map((s, i) => T(s, 0.05, 0.1 + i * 0.03, 0.012))];
  const g = readSheet(index, { known: ["A-101"] });
  eq(g.sheetNumber, "", "number");
});

test("a title keeps its own brackets", () => {
  const g = readSheet([...english.filter((i) => i.str !== "Ground floor plan"), T("Ground floor plan (option 2)", 0.78, 0.873, 0.014)], {});
  eq(g.title, "Ground floor plan (option 2)", "title");
});

test("text pieces on one line join in order", () => {
  const lines = linesOf([T("plan", 0.157, 0.5), T("Ground", 0.1, 0.5), T("floor", 0.13, 0.5), T("Notes", 0.6, 0.5)]);
  eq(lines.length, 2, "two lines (Notes is far away)");
  eq(lines[0].text, "Ground floor plan", "text");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
