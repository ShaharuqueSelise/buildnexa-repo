// Budget maths shared by the budget and change-orders Functions (copied into both by
// tools/sync-functions.mjs between the "shared budget" markers). One place, so the budget page,
// the owner's summary and a change order's "budget impact" always reconcile.
//
// Money: the gateway stores a Float in whole currency units; every sum here is done in integer
// cents and rounded once (docs/architecture/07-budget.md §1).
// - revised = original + approved changes (from the BudgetLineChange ledger)
// - projected = revised + pending changes (lines of change orders waiting for a decision)
//
// Applying a change order is idempotent: one ledger row per change order line and cost code, with
// key "<changeOrderId>:<costCodeId>:apply" (or ":reversal" when an approved order is voided). A
// second run finds the row and writes nothing, so a Function that runs twice moves the budget once.

const BUDGET_FIELDS = "ItemId projectId status currency rev lineCount originalAmount approvedChanges pendingChanges lockedAt unlockedAt lockedByUserId lockedByName";
const LINE_FIELDS = "ItemId projectId budgetId costCodeId costCode costCodeName division description originalAmount approvedChanges pendingChanges sortOrder createdByChangeOrder isVoided";
const LEDGER_FIELDS = "ItemId projectId key kind budgetLineId costCodeId changeOrderId changeOrderNumber amount appliedAt";
const COST_CODE_FIELDS = "ItemId projectId code name division isActive sortOrder";
const CO_LINE_FIELDS = "ItemId number title type status lines { costCodeId costCode description amount } total decidedAt";
const DEFAULT_CURRENCY = "EUR";
// Largest amount accepted on a line or an original: 1 billion.
const MAX_AMOUNT_CENTS = 100_000_000_000;

// A money input ("1250.50", 1250.5) as integer cents; refused when it is not a number with at most
// two decimals. `allowZero` for originals; a change order line must move something.
function toCents(v, { allowZero = true, allowNegative = false, what = "The amount" } = {}) {
  const s = String(v ?? "").replace(/\s|€/g, "").replace(",", ".").trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) throw new Refused("BAD_AMOUNT", `${what} must be a number with at most two decimals.`);
  const cents = Math.round(Number(s) * 100);
  if (!allowZero && cents === 0) throw new Refused("BAD_AMOUNT", `${what} can't be zero.`);
  if (!allowNegative && cents < 0) throw new Refused("BAD_AMOUNT", `${what} can't be negative.`);
  if (Math.abs(cents) > MAX_AMOUNT_CENTS) throw new Refused("BAD_AMOUNT", `${what} is too large.`);
  return cents;
}
const cents = (v) => Math.round(Number(v ?? 0) * 100) || 0;
const units = (c) => Math.round(c) / 100;

// Cost codes sort by code ("01 50 00" < "03 30 00"), whatever the sortOrder says.
const byCode = (a, b) => String(a.code ?? a.costCode ?? "").localeCompare(String(b.code ?? b.costCode ?? ""), "en", { numeric: true });

async function loadCostCodes(db, tenantRole, projectId) {
  return (await db.list("CostCode", COST_CODE_FIELDS, tenantRole, { projectId })).sort(byCode);
}

// The project's budget and its live lines. Two budgets made at once (Blocks has no unique index):
// the one with the smaller id is the budget, the other is ignored.
async function loadBudget(db, tenantRole, projectId) {
  const [budgets, lines] = await Promise.all([
    db.list("Budget", BUDGET_FIELDS, tenantRole, { projectId }),
    db.list("BudgetLine", LINE_FIELDS, tenantRole, { projectId })
  ]);
  const budget = budgets.sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)))[0];
  return { budget, lines: budget ? lines.filter((l) => l.budgetId === budget.ItemId && !l.isVoided).sort(byCode) : [] };
}

// The budget row, made as a draft when the project has none yet.
async function ensureBudget(db, me, projectId) {
  const { budget } = await loadBudget(db, me.tenantRole, projectId);
  if (budget) return budget;
  // A new budget is in the project's currency (General settings); a draft one follows later changes.
  const [project] = await db.list("Project", "ItemId currency", me.tenantRole, { ItemId: projectId });
  const row = { tenantRole: me.tenantRole, projectId, status: "draft", currency: project?.currency || DEFAULT_CURRENCY, rev: 0, lineCount: 0, originalAmount: 0, approvedChanges: 0, pendingChanges: 0 };
  const ItemId = await db.insert("Budget", row);
  // Someone else may have made one in the same moment: the smaller id wins for both of us.
  return (await loadBudget(db, me.tenantRole, projectId)).budget ?? { ...row, ItemId };
}

// The budget line of one cost code, made with an original of 0 when a change order reaches a cost
// code the budget never had (createdByChangeOrder). A voided line comes back instead of a new one.
async function ensureLine(db, me, budget, costCode, { byChangeOrder = false } = {}) {
  const all = await db.list("BudgetLine", LINE_FIELDS, me.tenantRole, { projectId: budget.projectId, budgetId: budget.ItemId, costCodeId: costCode.ItemId });
  const sorted = all.sort((a, b) => String(a.ItemId).localeCompare(String(b.ItemId)));
  const live = sorted.find((l) => !l.isVoided) ?? sorted[0];
  if (live) {
    if (live.isVoided) {
      await db.update("BudgetLine", live.ItemId, me.tenantRole, { isVoided: false, createdByChangeOrder: byChangeOrder });
      return { ...live, isVoided: false, createdByChangeOrder: byChangeOrder };
    }
    return live;
  }
  const row = {
    tenantRole: me.tenantRole,
    projectId: budget.projectId,
    budgetId: budget.ItemId,
    costCodeId: costCode.ItemId,
    costCode: costCode.code,
    costCodeName: costCode.name,
    division: costCode.division ?? "",
    description: costCode.name,
    originalAmount: 0,
    approvedChanges: 0,
    pendingChanges: 0,
    sortOrder: Number(costCode.sortOrder ?? 0) || 0,
    createdByChangeOrder: byChangeOrder,
    isVoided: false
  };
  const ItemId = await db.insert("BudgetLine", row);
  return { ...row, ItemId };
}

// Rebuilds approved changes (from the ledger) and pending changes (from change orders waiting for
// a decision) on every line, then the budget's totals. Called after every write that can move
// them; writes only the rows whose figures changed. Answers the fresh budget and lines.
async function recomputeBudget(db, me, projectId) {
  const { budget, lines } = await loadBudget(db, me.tenantRole, projectId);
  if (!budget) return { budget: undefined, lines: [] };
  const [ledger, orders] = await Promise.all([
    db.list("BudgetLineChange", LEDGER_FIELDS, me.tenantRole, { projectId }),
    db.list("ChangeOrder", CO_LINE_FIELDS, me.tenantRole, { projectId, status: "pending" })
  ]);
  const approved = new Map();
  for (const x of ledger) {
    const sign = x.kind === "reversal" ? -1 : 1;
    approved.set(x.costCodeId, (approved.get(x.costCodeId) ?? 0) + sign * cents(x.amount));
  }
  const pending = new Map();
  for (const co of orders) for (const l of co.lines ?? []) pending.set(l.costCodeId, (pending.get(l.costCodeId) ?? 0) + cents(l.amount));
  const totals = { original: 0, approved: 0, pending: 0 };
  const fresh = [];
  for (const l of lines) {
    const a = approved.get(l.costCodeId) ?? 0;
    const p = pending.get(l.costCodeId) ?? 0;
    totals.original += cents(l.originalAmount);
    totals.approved += a;
    totals.pending += p;
    const next = { ...l, approvedChanges: units(a), pendingChanges: units(p) };
    fresh.push(next);
    if (cents(l.approvedChanges) !== a || cents(l.pendingChanges) !== p) await db.update("BudgetLine", l.ItemId, me.tenantRole, { approvedChanges: next.approvedChanges, pendingChanges: next.pendingChanges });
  }
  const summary = { originalAmount: units(totals.original), approvedChanges: units(totals.approved), pendingChanges: units(totals.pending), lineCount: lines.length };
  const changed = ["originalAmount", "approvedChanges", "pendingChanges", "lineCount"].some((k) => Number(budget[k] ?? 0) !== summary[k]);
  if (changed) await db.update("Budget", budget.ItemId, me.tenantRole, { ...summary, rev: Number(budget.rev ?? 0) + 1 });
  return { budget: { ...budget, ...summary, rev: changed ? Number(budget.rev ?? 0) + 1 : Number(budget.rev ?? 0) }, lines: fresh };
}

// Writes the ledger rows of an approved change order (kind "apply"), or takes them back when an
// approved order is voided (kind "reversal"). Idempotent by key. Lines the budget never had are
// made on the way (original 0). Answers how many rows were written this time.
async function applyChangeOrder(db, me, co, kind = "apply") {
  const projectId = co.projectId;
  const budget = await ensureBudget(db, me, projectId);
  const codes = await loadCostCodes(db, me.tenantRole, projectId);
  const byCostCode = new Map();
  for (const l of co.lines ?? []) byCostCode.set(l.costCodeId, (byCostCode.get(l.costCodeId) ?? 0) + cents(l.amount));
  const existing = await db.list("BudgetLineChange", LEDGER_FIELDS, me.tenantRole, { projectId, changeOrderId: co.ItemId });
  const have = new Set(existing.map((x) => x.key));
  let written = 0;
  for (const [costCodeId, amount] of byCostCode) {
    const key = `${co.ItemId}:${costCodeId}:${kind}`;
    if (have.has(key)) continue;
    const code = codes.find((x) => x.ItemId === costCodeId);
    if (!code) throw new Error(`cost code ${costCodeId} of ${co.number} is gone`);
    const line = await ensureLine(db, me, budget, code, { byChangeOrder: true });
    await db.insert("BudgetLineChange", {
      tenantRole: me.tenantRole,
      projectId,
      key,
      kind,
      budgetLineId: line.ItemId,
      costCodeId,
      changeOrderId: co.ItemId,
      changeOrderNumber: co.number ?? "",
      amount: units(amount),
      appliedAt: new Date().toISOString()
    });
    written += 1;
  }
  return written;
}

// Totals by division for the owner's summary (original, approved, revised), never line by line.
function divisionSummary(lines) {
  const map = new Map();
  for (const l of lines) {
    const key = l.division || "Other";
    const d = map.get(key) ?? { division: key, originalAmount: 0, approvedChanges: 0, pendingChanges: 0, lineCount: 0 };
    d.originalAmount += cents(l.originalAmount);
    d.approvedChanges += cents(l.approvedChanges);
    d.pendingChanges += cents(l.pendingChanges);
    d.lineCount += 1;
    map.set(key, d);
  }
  return [...map.values()]
    .sort((a, b) => a.division.localeCompare(b.division, "en", { numeric: true }))
    .map((d) => ({ division: d.division, lineCount: d.lineCount, originalAmount: units(d.originalAmount), approvedChanges: units(d.approvedChanges), pendingChanges: units(d.pendingChanges), revisedAmount: units(d.originalAmount + d.approvedChanges) }));
}

// The standard list a new project starts from (CSI MasterFormat divisions, as in the demo app).
const DEFAULT_COST_CODES = [
  ["01 50 00", "01 General requirements", "Temporary facilities & controls"],
  ["01 71 00", "01 General requirements", "Site supervision & surveying"],
  ["02 41 00", "02 Existing conditions", "Demolition & site clearance"],
  ["03 11 00", "03 Concrete", "Formwork"],
  ["03 21 00", "03 Concrete", "Reinforcement"],
  ["03 30 00", "03 Concrete", "Cast-in-place concrete"],
  ["04 20 00", "04 Masonry", "Unit masonry"],
  ["05 12 00", "05 Metals", "Structural steel framing"],
  ["05 50 00", "05 Metals", "Metal fabrications & stairs"],
  ["06 10 00", "06 Wood & plastics", "Rough carpentry"],
  ["07 50 00", "07 Thermal & moisture", "Membrane roofing"],
  ["07 84 00", "07 Thermal & moisture", "Firestopping"],
  ["08 11 00", "08 Openings", "Metal doors & frames"],
  ["08 44 00", "08 Openings", "Curtain wall & glazed assemblies"],
  ["09 21 00", "09 Finishes", "Gypsum board assemblies"],
  ["09 51 00", "09 Finishes", "Acoustical ceilings"],
  ["09 65 00", "09 Finishes", "Resilient flooring"],
  ["09 91 00", "09 Finishes", "Painting"],
  ["14 21 00", "14 Conveying", "Elevators"],
  ["21 13 00", "21 Fire suppression", "Sprinkler systems"],
  ["22 10 00", "22 Plumbing", "Plumbing piping & fixtures"],
  ["23 30 00", "23 HVAC", "Air distribution"],
  ["23 64 00", "23 HVAC", "Chillers & plant"],
  ["26 05 00", "26 Electrical", "Power distribution"],
  ["26 50 00", "26 Electrical", "Lighting"],
  ["27 10 00", "27 Communications", "Structured cabling"],
  ["28 31 00", "28 Safety & security", "Fire detection & alarm"],
  ["31 23 00", "31 Earthwork", "Excavation & fill"],
  ["32 12 00", "32 Exterior improvements", "Paving"]
].map(([code, division, name], i) => ({ code, division, name, sortOrder: (i + 1) * 10 }));

// The division for a cost code that came without one (a CSV row, a quick Add my own): the standard
// list's division for that exact code, else the division the standard list or this project already
// uses for the same two-digit prefix ("07 50 00" -> "07 Thermal & moisture"), else nothing.
function guessDivision(code, projectCodes = []) {
  const norm = String(code ?? "").trim().toUpperCase();
  const exact = DEFAULT_COST_CODES.find((d) => d.code.toUpperCase() === norm);
  if (exact) return exact.division;
  const prefix = /^(\d{2})(?!\d)/.exec(norm)?.[1];
  if (!prefix) return "";
  const std = DEFAULT_COST_CODES.find((d) => d.code.startsWith(prefix));
  if (std) return std.division;
  const own = projectCodes.find((d) => String(d.code ?? "").trim().startsWith(prefix) && String(d.division ?? "").trim());
  return own ? String(own.division).trim() : "";
}

export { BUDGET_FIELDS, LINE_FIELDS, LEDGER_FIELDS, COST_CODE_FIELDS, DEFAULT_CURRENCY, DEFAULT_COST_CODES, guessDivision, toCents, cents, units, byCode, loadCostCodes, loadBudget, ensureBudget, ensureLine, recomputeBudget, applyChangeOrder, divisionSummary };
