// Sheet links (F4, docs/R2_DRAWINGS_PLAN.md): sheet numbers written on a drawing ("see A-501",
// a detail bubble "5 / A-501", a drawing index) become links to that sheet.
// Pure: it gets the page's text with positions (read by pdf.js in the browser) and the register's
// numbers, so tools/test-sheet-links.mjs runs it in Node. Links are found again every time a sheet
// opens, so a sheet added to the register later becomes a link by itself; a revision keeps only the
// hand-made changes (a link drawn by hand, a found one hidden as wrong).
import type { PageText } from "./sheetReading";

export type LinkTarget = { id: string; number: string; title?: string };
/** A link on the page: x, y, w, h are fractions of the page, y from the top. */
export type SheetLink = { key: string; x: number; y: number; w: number; h: number; to: string; number: string; manual?: boolean; hidden?: boolean };
export type LinkEdits = { add: { x: number; y: number; w: number; h: number; to: string }[]; hide: string[] };

const KEY_PART = (n: string) => n.toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 24);
/** A found link's name, the same on every reading of the same revision: its number and where it sits. */
export const linkKey = (number: string, x: number, y: number) => `${KEY_PART(number)}@${Math.round(x * 1000)},${Math.round(y * 1000)}`;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The number as written on a drawing, whatever separates its parts ("A-101" also finds "A 101", "A101", "A.101"). */
function numberRe(number: string) {
  const parts = number.match(/[A-Za-z]+|\d+/g);
  if (!parts || !/\d/.test(number)) return null;
  return new RegExp(`(?<![A-Za-z0-9])${parts.map(esc).join("[\\s\\-_.]?")}(?![A-Za-z0-9])`, "gi");
}

/**
 * The sheet numbers on this page that are in the register, except the sheet's own (its title block).
 * The box of each is cut out of its piece of text in proportion to the characters.
 */
export function findLinks(items: PageText[], targets: LinkTarget[], selfId: string): SheetLink[] {
  const res = targets
    .filter((s) => s.id !== selfId && s.number.trim())
    .map((s) => ({ s, re: numberRe(s.number.trim()) }))
    .filter((r): r is { s: LinkTarget; re: RegExp } => Boolean(r.re));
  if (!res.length) return [];
  const out = new Map<string, SheetLink>();
  for (const it of items) {
    const str = it.str;
    if (!str || str.length > 400 || !/\d/.test(str) || it.w <= 0 || it.h <= 0) continue;
    const taken: [number, number][] = [];
    // Longer numbers first, so "A-101a" wins over "A-101" where both would fit.
    for (const { s, re } of [...res].sort((a, b) => b.s.number.length - a.s.number.length)) {
      re.lastIndex = 0;
      for (let m = re.exec(str); m; m = re.exec(str)) {
        const a = m.index;
        const b = a + m[0].length;
        if (taken.some(([p, q]) => a < q && p < b)) continue;
        taken.push([a, b]);
        const x = it.x + (it.w * a) / str.length;
        const w = (it.w * (b - a)) / str.length;
        const key = linkKey(s.number, x, it.y);
        if (!out.has(key)) out.set(key, { key, x, y: it.y, w, h: it.h, to: s.id, number: s.number });
      }
    }
  }
  return [...out.values()];
}

/** Reads a revision's stored edits leniently: anything broken counts as none. */
export function editsOf(v: unknown): LinkEdits {
  const o = (v ?? {}) as Partial<LinkEdits>;
  return { add: Array.isArray(o.add) ? o.add : [], hide: Array.isArray(o.hide) ? o.hide : [] };
}

/**
 * The links people see: the found ones not hidden, then the hand-made ones. With `all`, hidden ones
 * stay in (marked), for the people who fix links. Links to sheets no longer in the register go.
 */
export function linksShown(found: SheetLink[], edits: LinkEdits, targets: LinkTarget[], all = false): SheetLink[] {
  const byId = new Map(targets.map((s) => [s.id, s]));
  const hidden = new Set(edits.hide);
  const auto = found
    .filter((l) => byId.has(l.to) && (all || !hidden.has(l.key)))
    .map((l) => (hidden.has(l.key) ? { ...l, hidden: true } : l));
  const manual = edits.add
    .map((l, i) => ({ ...l, key: `m${i}`, number: byId.get(l.to)?.number ?? "", manual: true }))
    .filter((l) => byId.has(l.to));
  return [...auto, ...manual];
}

/** The link under a point of the page (a little slack around small text, for fingers). */
export function linkAt(links: SheetLink[], x: number, y: number, slack = 0.004): SheetLink | undefined {
  let best: SheetLink | undefined;
  let bestArea = Infinity;
  for (const l of links) {
    if (x < l.x - slack || x > l.x + l.w + slack || y < l.y - slack || y > l.y + l.h + slack) continue;
    const area = l.w * l.h;
    if (area < bestArea) { best = l; bestArea = area; }
  }
  return best;
}
