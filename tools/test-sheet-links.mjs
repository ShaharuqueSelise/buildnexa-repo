// Sheet links (src/features/drawings/sheetLinks.ts). Run: node tools/test-sheet-links.mjs
import { editsOf, findLinks, linkAt, linkKey, linksShown } from "../src/features/drawings/sheetLinks.ts";
import { findText, plainText } from "../src/features/drawings/sheetReading.ts";

let passed = 0;
let failed = 0;
const same = (a, b, what) => { if (JSON.stringify(a) === JSON.stringify(b)) passed += 1; else { failed += 1; console.log(`FAIL ${what}: ${JSON.stringify(a)} (want ${JSON.stringify(b)})`); } };
const yes = (v, what) => { if (v) passed += 1; else { failed += 1; console.log(`FAIL ${what}`); } };

const reg = [
  { id: "self", number: "A-105" },
  { id: "a501", number: "A-501" },
  { id: "a101", number: "A-101" },
  { id: "a101a", number: "A-101a" },
  { id: "s301", number: "S3.01" },
  { id: "nonum", number: "Cover" }
];
const at = (str, x = 0.1, y = 0.2, w = 0.2, h = 0.01) => ({ str, x, y, w, h });

same(findLinks([at("SEE DETAIL 5/A-501")], reg, "self").map((l) => l.to), ["a501"], "detail bubble");
same(findLinks([at("A-105")], reg, "self"), [], "the sheet's own number is no link");
same(findLinks([at("see A 501 and A501 and a.501")], reg, "self").map((l) => l.to), ["a501", "a501", "a501"], "any separator, any case");
same(findLinks([at("A-5010 XA-501 A-501B")], reg, "self"), [], "no partial numbers");
same(findLinks([at("A-101a")], reg, "self").map((l) => l.to), ["a101a"], "longer number wins");
same(findLinks([at("S3.01 / S301")], reg, "self").map((l) => l.to), ["s301", "s301"], "dotted numbers");
same(findLinks([at("Cover 2")], reg, "self"), [], "register entries without a digit are never links");
same(findLinks([at("no numbers here")], reg, "self"), [], "no digits");
// The box is cut out of the text in proportion: "see A-501" → the last 5 of 9 characters.
const [box] = findLinks([at("see A-501", 0.1, 0.2, 0.09, 0.01)], reg, "self");
yes(Math.abs(box.x - 0.14) < 1e-9 && Math.abs(box.w - 0.05) < 1e-9 && box.y === 0.2, `box ${JSON.stringify(box)}`);
same(box.key, linkKey("A-501", 0.14, 0.2), "stable key");
same(box.key, "A501@140,200", "key spelling (the server checks it)");
// The same number twice in the same place is one link.
same(findLinks([at("A-501"), at("A-501")], reg, "self").length, 1, "duplicates");

// Edits: hide a found one, add one by hand, drop links to sheets that left the register.
const found = findLinks([at("A-501", 0.1, 0.2), at("A-101", 0.5, 0.5)], reg, "self");
const edits = editsOf({ add: [{ x: 0.3, y: 0.3, w: 0.05, h: 0.02, to: "s301" }, { x: 0, y: 0, w: 0.1, h: 0.1, to: "gone" }], hide: [found[0].key] });
const shown = linksShown(found, edits, reg);
same(shown.map((l) => `${l.to}${l.manual ? "*" : ""}`), ["a101", "s301*"], "hidden goes, hand-made comes, unknown target dropped");
same(linksShown(found, edits, reg, true).filter((l) => l.hidden).map((l) => l.to), ["a501"], "fixers still see hidden ones");
same(editsOf("nonsense"), { add: [], hide: [] }, "broken edits read as none");
same(linksShown(found, editsOf(undefined), reg.filter((s) => s.id !== "a101")).map((l) => l.to), ["a501"], "a sheet removed from the register stops being a link");

// Tapping: the smallest link under the finger, with a little slack.
same(linkAt(shown, 0.302, 0.31)?.to, "s301", "tap inside");
same(linkAt(shown, 0.298, 0.299)?.to, "s301", "tap just outside, within slack");
same(linkAt(shown, 0.9, 0.9), undefined, "tap on nothing");

// Search (F7): words found line by line, also across pieces of text.
const words = [at("FIRE", 0.1, 0.5, 0.04, 0.01), at("DAMPER FD-1", 0.146, 0.5, 0.11, 0.01), at("fire damper", 0.1, 0.1, 0.11, 0.01), at("Sprinkler", 0.6, 0.8, 0.09, 0.01)];
same(plainText(words), "fire damper\nFIRE DAMPER FD-1\nSprinkler", "plain text, top to bottom");
const fd = findText(words, " Fire  Damper ");
same(fd.length, 2, "found twice, across pieces");
yes(fd[0].y === 0.1 && Math.abs(fd[1].x - 0.1) < 1e-9 && fd[1].w > 0.09 && fd[1].w < 0.12, `boxes ${JSON.stringify(fd)}`);
same(findText(words, "x"), [], "one letter finds nothing");
same(findText(words, "valve"), [], "not there");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
