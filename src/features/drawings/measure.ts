// Scale and measuring on a sheet (F3, docs/R2_DRAWINGS_PLAN.md). Pure: no React, no pdf.js.
// Points are page fractions (0..1 of the rotated page, x along the width, y along the height). A scale
// is the real width in metres the whole page covers, so x fractions are worth widthMetres and y
// fractions widthMetres * aspect (aspect = page height / page width).

export type SheetScale = {
  widthMetres: number;
  /** "1:100" for a paper scale, "" when calibrated. */
  label: string;
  source: "paper" | "calibrated" | string;
  setByName?: string;
  setAt?: string;
  /** Set in this browser only, by someone who doesn't set scales for the team. */
  local?: boolean;
};

const POINT_M = 0.0254 / 72; // one PDF point on paper, in metres

/** A 1:ratio scale on a true-size PDF page `pageWidthPt` points wide. */
export function paperScaleWidth(ratio: number, pageWidthPt: number) {
  return ratio > 0 && pageWidthPt > 0 ? pageWidthPt * POINT_M * ratio : 0;
}

/** Two points a known `metres` apart: the page width in metres. */
export function calibratedWidth(points: number[], aspect: number, metres: number) {
  const [a = 0, b = 0, c = 0, d = 0] = points;
  const unit = Math.hypot(c - a, (d - b) * aspect); // in page widths
  return unit > 0 && metres > 0 ? metres / unit : 0;
}

/** Length along the points (a distance is two points), in metres. */
export function lengthOf(points: number[], aspect: number, widthMetres: number) {
  let sum = 0;
  for (let i = 2; i + 1 < points.length; i += 2) {
    sum += Math.hypot(points[i]! - points[i - 2]!, (points[i + 1]! - points[i - 1]!) * aspect);
  }
  return sum * widthMetres;
}

/** The polygon's area (shoelace), in square metres. */
export function areaOf(points: number[], aspect: number, widthMetres: number) {
  const n = Math.floor(points.length / 2);
  if (n < 3) return 0;
  let twice = 0;
  for (let i = 0; i < n; i += 1) {
    const j = (i + 1) % n;
    twice += points[i * 2]! * points[j * 2 + 1]! - points[j * 2]! * points[i * 2 + 1]!;
  }
  return (Math.abs(twice) / 2) * aspect * widthMetres * widthMetres;
}

/** The middle of a polygon's points, for its label. */
export function centreOf(points: number[]) {
  const n = Math.floor(points.length / 2) || 1;
  let x = 0;
  let y = 0;
  for (let i = 0; i < n; i += 1) { x += points[i * 2] ?? 0; y += points[i * 2 + 1] ?? 0; }
  return { x: x / n, y: y / n };
}

export function fmtLength(metres: number, locale: string) {
  if (metres < 1) return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(metres * 100)} cm`;
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(metres)} m`;
}
export function fmtArea(sqm: number, locale: string) {
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: sqm < 10 ? 2 : 1, maximumFractionDigits: sqm < 10 ? 2 : 1 }).format(sqm)} m²`;
}

/** The reading for a measurement markup, or "" when it isn't one or there's no scale. */
export function measureText(kind: string, points: number[], aspect: number, scale: SheetScale | undefined, locale: string) {
  if (!scale || !(scale.widthMetres > 0)) return "";
  if (kind === "distance" || kind === "path") return fmtLength(lengthOf(points, aspect, scale.widthMetres), locale);
  if (kind === "area") return fmtArea(areaOf(points, aspect, scale.widthMetres), locale);
  return "";
}

export const isMeasure = (kind: string) => kind === "distance" || kind === "path" || kind === "area";

/** Scales written on the sheet ("1:100", "M 1:50", "Maßstab 1 : 20"), most often first. */
export function scalesInText(text: string) {
  const seen = new Map<number, number>();
  for (const m of text.matchAll(/(?<![\d.,])1\s?:\s?(\d{1,4})(?![\d.,:])/g)) {
    const n = Number(m[1]);
    if ([1, 2, 5, 10, 20, 25, 50, 75, 100, 200, 250, 500, 1000, 2000, 2500, 5000].includes(n)) seen.set(n, (seen.get(n) ?? 0) + 1);
  }
  return [...seen].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([n]) => n);
}

export const COMMON_SCALES = [1, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];

// A scale someone set just for themselves, kept in this browser per revision.
const key = (revisionId: string) => `bnx.scale.${revisionId}`;
export function readLocalScale(revisionId: string | undefined): SheetScale | undefined {
  if (!revisionId) return undefined;
  try {
    const raw = window.localStorage.getItem(key(revisionId));
    const s = raw ? (JSON.parse(raw) as SheetScale) : undefined;
    return s && s.widthMetres > 0 ? { ...s, local: true } : undefined;
  } catch {
    return undefined;
  }
}
export function writeLocalScale(revisionId: string, scale: SheetScale | undefined) {
  try {
    if (scale) window.localStorage.setItem(key(revisionId), JSON.stringify({ widthMetres: scale.widthMetres, label: scale.label, source: scale.source }));
    else window.localStorage.removeItem(key(revisionId));
  } catch {
    /* private mode: the scale lasts until the page closes */
  }
}
