// Reading a sheet's number and title from the drawing itself (F1, R2_DRAWINGS_PLAN.md).
// Pure: it gets the page's text with positions and gives back a guess the uploader checks.
// No DOM and no pdf.js here, so tools/test-sheet-reading.mjs runs it in Node.
//
// Where the facts come from, strongest first:
//   1. a number written next to a label ("Sheet No.", "Plan-Nr.", "Blatt", …) or one we already have;
//   2. the PDF's bookmark for that page (CAD exports usually name each page "A-101 Ground floor plan");
//   3. the biggest number-like text in the title block (bottom right), the way people read a sheet.
// Scanned drawings have no text, and a drawing index lists every number: nothing is guessed for them,
// and the uploader types the number.

/** One piece of text; x, y, w, h are fractions of the page (y from the top), x/y at the text's top-left. */
export type PageText = { str: string; x: number; y: number; w: number; h: number };

export type SheetGuess = {
  sheetNumber: string;
  title: string;
  /** label / known / bookmark: sure enough; titleBlock: from the title block's look only; "": nothing found. */
  numberFrom: "label" | "known" | "bookmark" | "titleBlock" | "";
};

type Line = { text: string; x: number; y: number; x2: number; h: number };

const LABEL_NUMBER = /\b(sheet|dwg|drawing|plan|zeichnungs?|blatt)[\s.-]*(no|nr|num|number|nummer)\b\.?|\bplan-?nr\b\.?|\bplannummer\b|\bblatt\b|\bsheet\b(?![\s-]*(title|size))|\bzeichnungsnummer\b|\bdwg\b/i;
const LABEL_TITLE = /^(sheet\s*title|drawing\s*title|dwg\s*title|title|titel|planinhalt|plan\s*inhalt|planbezeichnung|bezeichnung|inhalt|darstellung|description)\b\s*[:.]?\s*/i;
/** Labels and boilerplate that are never a title. */
const NOT_TITLE = /^(scale|maßstab|massstab|date|datum|drawn|gez|gezeichnet|checked|gepr|geprüft|project|projekt|bauvorhaben|bauherr|client|architect|architekt|rev|revision|index|sheet|blatt|plan-?nr|format|phase|leistungsphase|status|job|no\.?|nr\.?)\b/i;

/** A sheet number: letters, then digits, in up to three parts ("A-101", "S3.01", "FP-101", "AR-EG-101", "M1.02a"). */
const NUMBER = /^[A-Z]{1,4}(?:[-_.]?[A-Z]{0,4}\d{1,4}[A-Z]?|[-_.][A-Z]{1,4}){1,3}$/i;
/** Paper sizes and other look-alikes. */
const LOOKALIKE = /^(A[0-4]|DIN\d*|ISO\d*|EN\d*|M\d|LP\d|HOAI\d*|ID\d+|KW\d+|CO2|DN\d+)$/i;
/** A drawing index has this many lines that start with a sheet number followed by its title. */
const INDEX_LINES = 4;

export const looseKey = (n: string) => n.toUpperCase().replace(/[\s\-_.]+/g, "");

/** Pieces of text on one line (close in height and position), left to right. */
export function linesOf(items: PageText[]): Line[] {
  const parts = items.filter((i) => i.str.trim() && i.h > 0).sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: { items: PageText[]; y: number; h: number }[] = [];
  for (const it of parts) {
    const line = lines.find((l) => Math.abs(l.y - it.y) < Math.min(l.h, it.h) * 0.5 && Math.abs(l.h - it.h) < Math.max(l.h, it.h) * 0.35
      && l.items.some((o) => it.x - (o.x + o.w) < it.h * 2.5 && o.x - (it.x + it.w) < it.h * 2.5));
    if (line) line.items.push(it);
    else lines.push({ items: [it], y: it.y, h: it.h });
  }
  return lines.map((l) => {
    const sorted = [...l.items].sort((a, b) => a.x - b.x);
    let text = "";
    let end = -1;
    for (const it of sorted) {
      if (text && it.x - end > it.h * 0.2 && !/\s$/.test(text)) text += " ";
      text += it.str;
      end = it.x + it.w;
    }
    return { text: text.replace(/\s+/g, " ").trim(), x: sorted[0]!.x, y: l.y, x2: end, h: l.h };
  });
}

/** Tokens that look like a sheet number, also when the drawing writes "A 101" or splits "A-" and "101". */
function numberTokens(text: string): string[] {
  const words = text.split(/[\s,;:()[\]|/]+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
    if (NUMBER.test(w) && /\d/.test(w)) out.push(w);
    const next = words[i + 1]?.replace(/[^A-Za-z0-9.\-]+$/g, "");
    if (next && /^[A-Z]{1,3}-?$/i.test(w) && /^\d{1,4}(?:\.\d{1,3})?[A-Z]?$/i.test(next)) out.push(`${w.replace(/-$/, "")}-${next}`);
  }
  return out;
}

/** The token as written on the drawing, whatever separates its parts ("A-101" finds "A 101", "A101", "A.101"). */
function tokRe(tok: string) {
  const parts = tok.match(/[A-Za-z]+|\d+/g) ?? [tok];
  return new RegExp(parts.join("[\\s\\-_.]*"), "i");
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
};

/** Trims spaces and separators, and a bracket only when it has no partner ("(A-101)" goes, "plan (F1)" stays). */
function tidy(s: string) {
  let t = s.replace(/\s+/g, " ").replace(/^[\s:.\-–]+|[\s:.\-–]+$/g, "").trim();
  for (let i = 0; i < 3; i += 1) {
    const opens = (t.match(/[([]/g) ?? []).length;
    const closes = (t.match(/[)\]]/g) ?? []).length;
    if (/^[)\]]/.test(t) || (/^[([]/.test(t) && closes < opens)) t = t.slice(1);
    else if (/[([]$/.test(t) || (/[)\]]$/.test(t) && opens < closes)) t = t.slice(0, -1);
    else break;
    t = t.replace(/^[\s:.\-–]+|[\s:.\-–]+$/g, "").trim();
  }
  return t;
}

const clip = (s: string) => (s.length > 120 ? s.slice(0, 120).trim() : s);

/**
 * The sheet's number and title as read from its text. `known`: the register's sheet numbers (a match
 * takes the register's spelling); `codes`: discipline codes ("A", "FP"); `bookmark`: the PDF outline's
 * title for this page, if any.
 */
export function readSheet(items: PageText[], opts: { known?: string[]; codes?: string[]; bookmark?: string } = {}): SheetGuess {
  const lines = linesOf(items);
  const knownByKey = new Map((opts.known ?? []).map((k) => [looseKey(k), k]));
  const codes = (opts.codes ?? []).map((c) => c.toUpperCase()).filter(Boolean);
  const mid = median(lines.map((l) => l.h)) || 0.01;
  const fromBookmark = opts.bookmark ? bookmarkGuess(opts.bookmark) : undefined;

  // A drawing index (a list of "A-101  Ground floor plan" lines) names every sheet but is none of them.
  const listed = lines.filter((l) => {
    const first = l.text.split(" ")[0] ?? "";
    return numberTokens(first).length > 0 && /[A-Za-zÄÖÜäöüß]{3}/.test(l.text.slice(first.length));
  });
  if (listed.length >= INDEX_LINES && !fromBookmark?.sheetNumber) return { sheetNumber: "", title: "", numberFrom: "" };

  type Cand = { number: string; score: number; from: SheetGuess["numberFrom"]; line: Line };
  const cands: Cand[] = [];
  const labels = lines.filter((l) => LABEL_NUMBER.test(l.text));
  for (const line of lines) {
    if (listed.length >= INDEX_LINES && listed.includes(line)) continue;
    for (const tok of numberTokens(line.text)) {
      const known = knownByKey.get(looseKey(tok));
      let score = 0;
      let from: SheetGuess["numberFrom"] = "titleBlock";
      const inBlock = line.x >= 0.5 && line.y >= 0.55;
      if (inBlock) score += 3;
      if (line.x >= 0.75) score += 1;
      score += Math.min(3, line.h / mid);
      // A label on the same line before it, or just above it in the same column.
      const at = line.text.search(tokRe(tok));
      const labelled = labels.some((l) => (l === line && at > 0 && LABEL_NUMBER.test(line.text.slice(0, at)))
        || (l !== line && l.y < line.y && line.y - l.y < Math.max(l.h, line.h) * 3.5 && Math.abs(l.x - line.x) < 0.12));
      if (labelled) { score += 5; from = "label"; }
      if (known) { score += 4; if (from !== "label") from = "known"; }
      if (fromBookmark?.sheetNumber && looseKey(fromBookmark.sheetNumber) === looseKey(tok)) { score += 4; if (from === "titleBlock") from = "bookmark"; }
      if (codes.some((c) => tok.toUpperCase().startsWith(c))) score += 1;
      if (LOOKALIKE.test(tok) && !known) score -= 8;
      if (!inBlock && from !== "label") score -= 3; // a reference in the drawing, not the sheet's own number
      cands.push({ number: known ?? tok.toUpperCase(), score, from, line });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  let best: Cand | undefined = cands[0] && cands[0].score > 3 ? cands[0] : undefined;
  let sheetNumber = best?.number ?? "";
  let numberFrom: SheetGuess["numberFrom"] = best?.from ?? "";
  // The bookmark wins over a title-block guess it doesn't agree with.
  if (fromBookmark?.sheetNumber && (!best || best.from === "titleBlock")) {
    sheetNumber = knownByKey.get(looseKey(fromBookmark.sheetNumber)) ?? fromBookmark.sheetNumber;
    numberFrom = knownByKey.has(looseKey(fromBookmark.sheetNumber)) ? "known" : "bookmark";
    best = cands.find((c) => looseKey(c.number) === looseKey(sheetNumber));
  }

  return { sheetNumber, title: titleOf(lines, sheetNumber, best?.line, fromBookmark?.title ?? "", mid), numberFrom };
}

function titleOf(lines: Line[], sheetNumber: string, numberLine: Line | undefined, bookmarkTitle: string, mid: number): string {
  // 1. A "Title:" label: the rest of its line, or the line(s) under it.
  for (const l of lines) {
    const m = LABEL_TITLE.exec(l.text);
    if (!m) continue;
    const rest = tidy(l.text.slice(m[0].length));
    if (rest.length >= 3 && !NOT_TITLE.test(rest)) return clip(rest);
    const under = lines
      .filter((o) => o.y > l.y && o.y - l.y < l.h * 6 && Math.abs(o.x - l.x) < 0.1 && !LABEL_TITLE.test(o.text) && !NOT_TITLE.test(o.text))
      .sort((a, b) => a.y - b.y)
      .slice(0, 2);
    const text = tidy(under.map((o) => o.text).join(" "));
    if (text.length >= 3) return clip(text);
  }
  // 2. The bookmark's words after the number.
  if (bookmarkTitle) return clip(bookmarkTitle);
  // 3. In the title block, the biggest line of words near the number that isn't a label, a date or the number.
  const key = looseKey(sheetNumber);
  const near = lines.filter((l) => l.x >= 0.5 && l.y >= 0.55
    && (!numberLine || (Math.abs(l.y - numberLine.y) < 0.15 && Math.abs(l.x - numberLine.x) < 0.3))
    && /[A-Za-zÄÖÜäöüß]{3}/.test(l.text) && l.text.length <= 80 && !NOT_TITLE.test(l.text) && !LABEL_NUMBER.test(l.text)
    && (!key || !looseKey(l.text).includes(key)) && !/\d{1,2}[./]\d{1,2}[./]\d{2,4}|1\s*:\s*\d+/.test(l.text) && l.h >= mid);
  near.sort((a, b) => b.h - a.h || a.y - b.y);
  return near[0] ? clip(tidy(near[0].text)) : "";
}

/** "A-101 Ground floor plan", "A101 - Ground floor plan", "Sheet A-101: Ground floor", "Ground floor (A-101)" */
export function bookmarkGuess(title: string): { sheetNumber: string; title: string } {
  const text = tidy(title.replace(/^(sheet|blatt|plan)\s+/i, ""));
  const tok = numberTokens(text).find((t) => !LOOKALIKE.test(t));
  if (!tok) return { sheetNumber: "", title: "" };
  const m = tokRe(tok).exec(text);
  const at = m?.index ?? 0;
  const before = tidy(text.slice(0, at));
  const after = tidy(text.slice(at + (m?.[0].length ?? 0)));
  return { sheetNumber: tok.toUpperCase(), title: clip(after || before) };
}

// ---------- search inside drawings (F7) ----------

/** A page's text as kept for search: one line per line of text on the drawing. */
export function plainText(items: PageText[]): string {
  return linesOf(items).map((l) => l.text).join("\n").slice(0, 20000);
}

export type FoundText = { x: number; y: number; w: number; h: number };

/**
 * Where the words are on the page: searched line by line (a word split over pieces of text is found),
 * case and spacing ignored; the box is cut out of the line in proportion to the characters.
 * Top to bottom, left to right.
 */
export function findText(items: PageText[], q: string): FoundText[] {
  const needle = q.toLowerCase().replace(/\s+/g, " ").trim();
  if (needle.length < 2) return [];
  const out: FoundText[] = [];
  for (const l of linesOf(items)) {
    const hay = l.text.toLowerCase();
    const span = l.x2 - l.x;
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
      out.push({ x: l.x + (span * i) / hay.length, y: l.y, w: (span * needle.length) / hay.length, h: l.h });
    }
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}
