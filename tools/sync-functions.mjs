// Copies functions/_shared/blocks.js (+ permissions.js) into every Function's index.js between the
// markers below (Blocks uploads only index.js + package.json, so a Function cannot import a sibling
// file). A Function that also carries the "shared trades" markers gets functions/_shared/trades.js
// there (projects, punch, drawings); one with the "shared budget" markers gets
// functions/_shared/budget.js (budget, change-orders); one with the "shared calendar" markers gets
// functions/_shared/calendar.js (Monday-to-Friday working days and places: projects, punch, rfis,
// submittals, change-orders, daily-logs).
// One with the "shared revision review" markers gets functions/_shared/revisionReview.js (approving a
// designer's drawing revision: drawings, rfis).
//   node tools/sync-functions.mjs          rewrite the copies
//   node tools/sync-functions.mjs --check  exit 1 if a copy is out of date (run before deploy)
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "functions");
const START = "// >>> shared: functions/_shared/blocks.js (copied by tools/sync-functions.mjs, do not edit here)";
const END = "// <<< shared";
const START_TRADES = "// >>> shared trades: functions/_shared/trades.js (copied by tools/sync-functions.mjs, do not edit here)";
const END_TRADES = "// <<< shared trades";
const START_BUDGET = "// >>> shared budget: functions/_shared/budget.js (copied by tools/sync-functions.mjs, do not edit here)";
const END_BUDGET = "// <<< shared budget";
const START_CAL = "// >>> shared calendar: functions/_shared/calendar.js (copied by tools/sync-functions.mjs, do not edit here)";
const END_CAL = "// <<< shared calendar";
const START_REV = "// >>> shared revision review: functions/_shared/revisionReview.js (copied by tools/sync-functions.mjs, do not edit here)";
const END_REV = "// <<< shared revision review";

// blocks.js (service identity, data access, handler) + permissions.js (the permission table, also
// imported by the screens), with `export ` removed.
const read = (file) =>
  readFileSync(join(root, "_shared", file), "utf8")
    .replace(/\r\n/g, "\n")
    .replace(/^export (?=(async function|function|const|class) )/gm, "")
    .trimEnd();
const shared = `${read("blocks.js")}\n\n${read("permissions.js")}`;
const block = `${START}\n${shared}\n${END}`;
const tradesBlock = `${START_TRADES}
${read("trades.js")}
${END_TRADES}`;
// budget.js ends with one `export { … }` list (the Functions get plain top-level names).
const budgetBlock = `${START_BUDGET}
${read("budget.js").replace(/^export \{[^}]*\};?\s*$/m, "").trimEnd()}
${END_BUDGET}`;
const calendarBlock = `${START_CAL}
${read("calendar.js").replace(/^export \{[^}]*\};?\s*$/m, "").trimEnd()}
${END_CAL}`;
const revisionBlock = `${START_REV}
${read("revisionReview.js")}
${END_REV}`;

// The text with one marked block replaced; unchanged when the markers are absent.
function replaceBlock(text, start, end, next) {
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a < 0 || b < a) return text;
  return text.slice(0, a) + next + text.slice(b + end.length);
}

const check = process.argv.includes("--check");
let stale = 0;
for (const name of readdirSync(root)) {
  const file = join(root, name, "index.js");
  if (name.startsWith("_") || !existsSync(file)) continue;
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  if (text.indexOf(START) < 0) continue; // this Function does not use the shared code
  const withShared = replaceBlock(replaceBlock(replaceBlock(text, START, END, block), START_TRADES, END_TRADES, tradesBlock), START_BUDGET, END_BUDGET, budgetBlock);
  const next = replaceBlock(replaceBlock(withShared, START_CAL, END_CAL, calendarBlock), START_REV, END_REV, revisionBlock);
  if (next === text) continue;
  stale += 1;
  if (check) console.log(`out of date: ${name}`);
  else {
    writeFileSync(file, next);
    console.log(`updated: ${name}`);
  }
}
if (check && stale) process.exit(1);
if (!stale) console.log("all Functions up to date");
