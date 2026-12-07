// Trade categories (Block A, Part 1): the per-project list a punch item's `trade` code comes from,
// kept in Project.settings.trades (TradeCategory Dto: code, name, colour, isActive). A project
// without a list uses DEFAULT_TRADES (every project made before the list existed). The Project
// Manager edits the list on the Project settings page (projects Function, updateSettings).
// Shared by the projects, punch and drawings Functions (copied in by tools/sync-functions.mjs
// between the "shared trades" markers) and by the screens (src/lib/trades.ts imports this file),
// so the server and the app agree on codes, names and colours.

export const DEFAULT_TRADES = [
  { code: "EL", name: "Electrical", colour: "#f59e0b", isActive: true },
  { code: "PL", name: "Plumbing", colour: "#2563eb", isActive: true },
  { code: "HV", name: "HVAC", colour: "#0891b2", isActive: true },
  { code: "DR", name: "Drywall", colour: "#a16207", isActive: true },
  { code: "PA", name: "Paint", colour: "#db2777", isActive: true },
  { code: "FL", name: "Flooring", colour: "#7c3aed", isActive: true },
  { code: "CO", name: "Concrete", colour: "#6b7280", isActive: true },
  { code: "MA", name: "Masonry", colour: "#b91c1c", isActive: true },
  { code: "RO", name: "Roofing", colour: "#475569", isActive: true },
  { code: "CA", name: "Carpentry", colour: "#ca8a04", isActive: true },
  { code: "DW", name: "Doors and windows", colour: "#0d9488", isActive: true },
  { code: "LA", name: "Landscaping", colour: "#16a34a", isActive: true },
  { code: "SA", name: "Safety", colour: "#ea580c", isActive: true },
  { code: "CU", name: "Clean-up", colour: "#64748b", isActive: true },
  { code: "GE", name: "General", colour: "#1d4ed8", isActive: true }
];

/** A code is 2 or 3 capital letters (EL, HV, DRY). */
export const TRADE_CODE = /^[A-Z]{2,3}$/;
export const TRADE_COLOUR = /^#[0-9a-fA-F]{6}$/;
export const TRADE_NAME_MAX = 40;
export const MAX_TRADES = 40;
const FALLBACK_COLOUR = "#6b7280";

/** The project's trade list, cleaned: what its settings hold, else the defaults. */
export function tradesOf(settings) {
  const raw = Array.isArray(settings?.trades) ? settings.trades : [];
  const list = raw
    .filter((t) => t && TRADE_CODE.test(String(t.code ?? "")))
    .map((t) => ({
      code: String(t.code),
      name: String(t.name ?? "").trim() || String(t.code),
      colour: TRADE_COLOUR.test(String(t.colour ?? "")) ? String(t.colour).toLowerCase() : FALLBACK_COLOUR,
      isActive: t.isActive !== false
    }));
  return list.length ? list : DEFAULT_TRADES;
}

/** The trades a new item may be given (the inactive ones stay on old items only). */
export function activeTrades(trades) {
  return trades.filter((t) => t.isActive);
}

/**
 * The category behind a stored `trade` value: by code (EL), else by name (older items and a
 * company's trade text hold names such as "Electrical"), else the first category whose name the
 * text contains ("Electrical contractor"). Undefined when nothing matches.
 */
export function tradeOf(trades, value) {
  const v = String(value ?? "").trim();
  if (!v) return undefined;
  const lower = v.toLowerCase();
  return (
    trades.find((t) => t.code.toLowerCase() === lower) ??
    trades.find((t) => t.name.toLowerCase() === lower) ??
    trades.find((t) => t.name.length >= 4 && lower.includes(t.name.toLowerCase()))
  );
}

/** The code to store for a value people typed or a company's trade text; "" when it matches nothing. */
export function tradeCodeOf(trades, value) {
  return tradeOf(trades, value)?.code ?? "";
}
