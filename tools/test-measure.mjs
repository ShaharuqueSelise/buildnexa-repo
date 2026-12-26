// Scale and measuring maths (src/features/drawings/measure.ts). Run: node tools/test-measure.mjs
import { areaOf, calibratedWidth, fmtArea, fmtLength, lengthOf, measureText, paperScaleWidth, scalesInText } from "../src/features/drawings/measure.ts";

let passed = 0;
let failed = 0;
const near = (a, b, what) => { if (Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b))) passed += 1; else { failed += 1; console.log(`FAIL ${what}: ${a} (want ${b})`); } };
const same = (a, b, what) => { if (JSON.stringify(a) === JSON.stringify(b)) passed += 1; else { failed += 1; console.log(`FAIL ${what}: ${JSON.stringify(a)} (want ${JSON.stringify(b)})`); } };

// A1 landscape is 841 mm wide = 2383.94 pt; at 1:100 the page covers 84.1 m.
const a1 = 841 / 25.4 * 72;
near(paperScaleWidth(100, a1), 84.1, "A1 at 1:100");
near(paperScaleWidth(0, a1), 0, "no ratio");
// A page 10 m wide and half as tall: a 3-4-5 triangle in metres.
const aspect = 0.5;
const W = 10;
const p = [0, 0, 0.3, 0, 0.3, 0.8]; // 3 m along, then 0.8 of the height = 4 m down
near(lengthOf(p.slice(0, 4), aspect, W), 3, "distance");
near(lengthOf(p, aspect, W), 7, "path");
near(lengthOf([0, 0, 0.3, 0.8], aspect, W), 5, "diagonal");
near(areaOf(p, aspect, W), 6, "triangle area");
near(areaOf([0, 0, 0.3, 0], aspect, W), 0, "two points have no area");
// Calibrate: the diagonal is 5 m, so the page is 10 m wide.
near(calibratedWidth([0, 0, 0.3, 0.8], aspect, 5), 10, "calibrated width");
same(fmtLength(4.256, "de-DE"), "4,26 m", "German metres");
same(fmtLength(0.42, "en-GB"), "42 cm", "centimetres");
same(fmtArea(18.62, "en-GB"), "18.6 m²", "area");
same(measureText("area", p, aspect, undefined, "en-GB"), "", "no scale, no reading");
same(measureText("distance", [0, 0, 0.3, 0.8], aspect, { widthMetres: 10, label: "", source: "calibrated" }, "en-GB"), "5.00 m", "reading");
same(scalesInText("Maßstab 1:100  Detail M 1 : 20  1:100  Tel 1:2345 Datum 12.1:3"), [100, 20], "scales on a sheet");
same(scalesInText("Scale 1:50 @ A1"), [50], "english scale");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
