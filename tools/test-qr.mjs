// QR labels (src/features/drawings/qrPath.ts, R2 drawings F5). Run: node tools/test-qr.mjs
import qrcode from "qrcode-generator";
import { qrPath, scanPath, scanState } from "../src/features/drawings/qrPath.ts";

let passed = 0;
let failed = 0;
const same = (a, b, what) => { if (JSON.stringify(a) === JSON.stringify(b)) passed += 1; else { failed += 1; console.log(`FAIL ${what}: ${JSON.stringify(a)} (want ${JSON.stringify(b)})`); } };

// The link: sheet, project and the printed revision, all encoded.
same(scanPath("p 1", "s/2", "r&3"), "/drawings/s%2F2?project=p%201&scan=r%263", "link is encoded");

// The drawn path holds exactly the dark modules of the code (so phones read what we meant).
const url = "https://dbldiu.slsblx.com:5173" + scanPath("dfaf8044-d32d-4cd4-85ab-dd8ffb22aa62", "48f36907-d6a8-49ef-88a9-f3c0ee242355", "a6004f44-bf59-4b06-b408-934a25099dd1");
const { size, d } = qrPath(qrcode, url);
const ref = qrcode(0, "M");
ref.addData(url);
ref.make();
same(size, ref.getModuleCount(), "size matches the library");
const drawn = new Set();
for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)/g)) for (let c = 0; c < Number(m[3]); c++) drawn.add(`${m[2]},${Number(m[1]) + c}`);
let wrong = 0;
for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (ref.isDark(r, c) !== drawn.has(`${r},${c}`)) wrong += 1;
same(wrong, 0, "every module drawn right");
same(size <= 65, true, "a 170-character link stays small enough for a 38 mm label");

// What a scan means.
const R = (id, status, i) => ({ ItemId: id, status, revisionIndex: i, revisionLabel: String(i), issuedDate: `2026-12-0${i}` });
const revs = [R("r1", "superseded", 1), R("r2", "void", 2), R("r3", "current", 3), R("r4", "pending", 4), R("r5", "rejected", 5)];
same(scanState(revs, "r3").kind, "current", "print of the current revision");
const old = scanState(revs, "r1");
same([old.kind, old.printed?.ItemId, old.current?.ItemId], ["old", "r1", "r3"], "print of an older revision");
const v = scanState(revs, "r2");
same([v.kind, v.current?.ItemId], ["void", "r3"], "print of a withdrawn revision");
same(scanState(revs, "r4").kind, "unknown", "a proposal was never issued");
same(scanState(revs, "r5").kind, "unknown", "nor a rejected one");
same(scanState(revs, "nope").kind, "unknown", "a revision from somewhere else");
same(scanState([R("r1", "superseded", 1)], "r1").kind, "unknown", "no current revision to compare with");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
