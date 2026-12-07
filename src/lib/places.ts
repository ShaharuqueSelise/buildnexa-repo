// Places (Block E, Part 1): the Building › Level › Room tree a project keeps in its settings.
// Punch items, RFIs and crew rows carry a place's code; these helpers turn codes into paths, build
// the tree for the picker, and parse the indented text the PM types in Project settings › Places.
// Mirrors functions/_shared/calendar.js (sitePlacesOf, placePathOf, PLACE_CODE).

export type Place = { code: string; name: string; level: number; parentCode: string; sortOrder: number };
export type PlaceNode = Place & { children: PlaceNode[] };

export const PLACE_CODE = /^[A-Z0-9][A-Z0-9.\-]{0,23}$/;
export const MAX_PLACES = 500;
export const PLACE_LEVELS = ["building", "level", "room"] as const;

/** The places a project row carries, cleaned and in order (empty when none). */
export function placesOf(rows?: Partial<Place>[] | null): Place[] {
  return (rows ?? [])
    .filter((p): p is Partial<Place> & { code: string } => Boolean(p && typeof p.code === "string" && p.code))
    .map((p) => ({ code: p.code, name: p.name ?? "", level: Number(p.level) || 1, parentCode: p.parentCode ?? "", sortOrder: Number(p.sortOrder) || 0 }))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code));
}

/** "Building A › Level 2 › Room 2.04" for a code ("" when the code is not in the tree). */
export function placePath(code: string | undefined, places: Place[], sep = " › "): string {
  if (!code) return "";
  const byCode = new Map(places.map((p) => [p.code, p]));
  const parts: string[] = [];
  let cur = byCode.get(code);
  let guard = 0;
  while (cur && guard++ < 5) {
    parts.unshift(cur.name || cur.code);
    cur = cur.parentCode ? byCode.get(cur.parentCode) : undefined;
  }
  return parts.join(sep);
}

/** The place's own name ("" when unknown): the room, not the whole path. */
/** Every place written out as text (both separators seen in older free-text locations), to keep
 *  rooms that are places already out of a free-text suggestion list. */
export function placeTexts(places: Place[]): string[] {
  return places.flatMap((p) => [placePath(p.code, places), placePath(p.code, places, " · "), p.name]);
}
export const placeName = (code: string | undefined, places: Place[]) => (code ? places.find((p) => p.code === code)?.name ?? "" : "");

/** The tree, buildings first, each with its levels and rooms in sort order. */
export function placeTree(places: Place[]): PlaceNode[] {
  const nodes = new Map(places.map((p) => [p.code, { ...p, children: [] as PlaceNode[] }]));
  const roots: PlaceNode[] = [];
  for (const n of nodes.values()) {
    const parent = n.parentCode ? nodes.get(n.parentCode) : undefined;
    if (parent && parent !== n) parent.children.push(n);
    else roots.push(n);
  }
  return roots;
}

/** Every place under (and including) a code, for grouping items by building or level. */
export function placeAndDescendants(code: string, places: Place[]): Set<string> {
  const out = new Set<string>([code]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of places) if (p.parentCode && out.has(p.parentCode) && !out.has(p.code)) { out.add(p.code); grew = true; }
  }
  return out;
}

/** The tree as indented text (two spaces per level), "CODE Name" per line: what the settings page edits. */
export function placesToText(places: Place[]): string {
  const lines: string[] = [];
  const walk = (nodes: PlaceNode[], depth: number) => {
    for (const n of nodes) {
      lines.push(`${"  ".repeat(depth)}${n.code} ${n.name}`.trimEnd());
      walk(n.children, depth + 1);
    }
  };
  walk(placeTree(places), 0);
  return lines.join("\n");
}

export type PlaceParse = { places: Place[]; errors: { line: number; text: string }[] };

/**
 * Parses the indented text back into places. A line is "CODE Name" (the code up to the first space,
 * upper-cased); its depth (two spaces, or a tab, per level) says whether it is a building, a level
 * or a room; the parent is the nearest line one level up. Lines that break the rules are reported
 * with their number and skipped, so the page can show them next to the text.
 */
export function parsePlaces(text: string): PlaceParse {
  const places: Place[] = [];
  const errors: { line: number; text: string }[] = [];
  const codes = new Set<string>();
  const stack: (string | undefined)[] = [undefined, undefined, undefined];
  text.split(/\r?\n/).forEach((raw, i) => {
    if (!raw.trim()) return;
    const indent = raw.match(/^[ \t]*/)?.[0] ?? "";
    const depth = Math.min(2, Math.floor(indent.replace(/\t/g, "  ").length / 2));
    const body = raw.trim();
    const sp = body.search(/\s/);
    const code = (sp < 0 ? body : body.slice(0, sp)).toUpperCase();
    const name = sp < 0 ? "" : body.slice(sp).trim();
    const line = i + 1;
    if (!PLACE_CODE.test(code)) return void errors.push({ line, text: "code" });
    if (codes.has(code)) return void errors.push({ line, text: "duplicate" });
    if (!name) return void errors.push({ line, text: "name" });
    const parentCode = depth === 0 ? "" : stack[depth - 1];
    if (depth > 0 && !parentCode) return void errors.push({ line, text: "parent" });
    codes.add(code);
    places.push({ code, name, level: depth + 1, parentCode: parentCode ?? "", sortOrder: places.length });
    stack[depth] = code;
    for (let d = depth + 1; d < 3; d += 1) stack[d] = undefined;
  });
  return { places, errors };
}

/** Punch items (or anything with a placeCode) grouped per top-level building, then per level. */
export function groupByPlace<T extends { placeCode?: string }>(rows: T[], places: Place[]): { place: PlaceNode | undefined; rows: T[] }[] {
  const tree = placeTree(places);
  const groups = tree.map((b) => ({ place: b as PlaceNode | undefined, set: placeAndDescendants(b.code, places), rows: [] as T[] }));
  const none = { place: undefined as PlaceNode | undefined, set: new Set<string>(), rows: [] as T[] };
  for (const r of rows) {
    const g = r.placeCode ? groups.find((x) => x.set.has(r.placeCode!)) : undefined;
    (g ?? none).rows.push(r);
  }
  return [...groups.filter((g) => g.rows.length), ...(none.rows.length ? [none] : [])].map(({ place, rows: rs }) => ({ place, rows: rs }));
}
