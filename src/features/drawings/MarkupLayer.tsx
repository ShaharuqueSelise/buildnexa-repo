// Markups on the sheet (F2, docs/R2_DRAWINGS_PLAN.md): clouds, boxes, arrows, pen sketches and text,
// drawn as SVG on the zoomed stage in the sheet's own units, so they stay on the drawing like ink.
// Points are page fractions (0..1, origin top left), as the drawings Function stores them.
import { useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { MarkupColor, MarkupKind, SheetMarkup } from "./drawingsApi";
import { centreOf } from "./measure";

export const MARKUP_COLORS: Record<MarkupColor, string> = { red: "#dc2626", blue: "#2563eb", green: "#16a34a", amber: "#d97706" };
export const MARKUP_COLOR_LIST: MarkupColor[] = ["red", "blue", "green", "amber"];
export const MAX_PEN_POINTS = 400;
const TEXT_SIZE = 22; // sheet units (the stage is 1200 wide at 100 %)
const NOTE_SIZE = 16;

/** A shape being drawn: same layout as a markup's points. */
export type MarkupDraft = { kind: MarkupKind; color: MarkupColor; points: number[] };

/** Line width in sheet units: readable when the sheet is small on screen, not a marker pen when zoomed in. */
export const strokeFor = (scale: number) => Math.min(8, Math.max(1.4, 2.6 / scale));

const box = (p: number[], W: number, H: number) => {
  const [a = 0, b = 0, c = 0, d = 0] = p;
  return { x: Math.min(a, c) * W, y: Math.min(b, d) * H, w: Math.abs(c - a) * W, h: Math.abs(d - b) * H };
};

/** A revision cloud around the box: scallops along each side, bulging outwards (clockwise, sweep 1). */
export function cloudPath(x: number, y: number, w: number, h: number) {
  const r = Math.max(5, Math.min(18, Math.min(w, h) / 5));
  const corners: [number, number][] = [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]];
  let d = `M ${x} ${y}`;
  for (let i = 0; i < 4; i += 1) {
    const [ax, ay] = corners[i]!;
    const [bx, by] = corners[i + 1]!;
    const len = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.round(len / (r * 1.6)));
    for (let k = 1; k <= n; k += 1) {
      const px = ax + ((bx - ax) * k) / n;
      const py = ay + ((by - ay) * k) / n;
      const rr = len / n / 2;
      d += ` A ${rr} ${rr} 0 0 1 ${px} ${py}`;
    }
  }
  return `${d} Z`;
}

/** Drops pen points closer than `min` to the last kept one, and keeps at most MAX_PEN_POINTS. */
export function simplifyPen(points: number[], min = 0.0025) {
  const out: number[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    const x = points[i]!;
    const y = points[i + 1]!;
    const n = out.length;
    if (n >= 2 && Math.hypot(x - out[n - 2]!, y - out[n - 1]!) < min && i + 2 < points.length) continue;
    out.push(x, y);
  }
  if (out.length / 2 <= MAX_PEN_POINTS) return out;
  const step = Math.ceil(out.length / 2 / MAX_PEN_POINTS);
  const thin: number[] = [];
  for (let i = 0; i < out.length / 2; i += step) thin.push(out[i * 2]!, out[i * 2 + 1]!);
  return thin;
}

/** Big enough to keep: a drag of a few pixels is a tap, not a shape. */
export function drawnEnough(d: MarkupDraft) {
  if (d.kind === "text") return true;
  if (d.kind === "pen" || d.kind === "path") return d.points.length >= 4;
  if (d.kind === "area") return d.points.length >= 6;
  const [a = 0, b = 0, c = 0, e = 0] = d.points;
  return Math.hypot(c - a, e - b) > 0.008;
}

/** The shape's box in page fractions; a text's box follows its lines and length. */
export function markupBounds(m: { kind: MarkupKind; points: number[]; text?: string }, W: number, H: number) {
  let x1 = 1, y1 = 1, x2 = 0, y2 = 0;
  for (let i = 0; i + 1 < m.points.length; i += 2) {
    x1 = Math.min(x1, m.points[i]!); x2 = Math.max(x2, m.points[i]!);
    y1 = Math.min(y1, m.points[i + 1]!); y2 = Math.max(y2, m.points[i + 1]!);
  }
  if (m.kind === "text") {
    const lines = (m.text || " ").split("\n");
    x2 = x1 + (Math.max(...lines.map((l) => l.length)) * TEXT_SIZE * 0.58) / W;
    y2 = y1 + (lines.length * TEXT_SIZE * 1.2) / H;
  }
  return { x1, y1, x2, y2 };
}

/** Where a menu goes for the shape, in page fractions: its middle and its box (x1..x2, y..y2). */
export function markupAnchor(m: { kind: MarkupKind; points: number[]; text?: string }, W: number, H: number) {
  const b = markupBounds(m, W, H);
  return { x: (b.x1 + b.x2) / 2, y: b.y1, y2: b.y2, x1: b.x1, x2: b.x2 };
}

/** A measurement's reading, readable at any zoom: `ls` is the label size in sheet units. */
function Reading({ x, y, text, color, ls, anchor = "middle" }: { x: number; y: number; text: string; color: string; ls: number; anchor?: "middle" | "start" }) {
  return <text x={x} y={y} fill={color} fontSize={ls} fontWeight={700} textAnchor={anchor} dominantBaseline="middle" className="m-mk-text m-mk-reading">{text}</text>;
}

export function Shape({ kind, color, points, text, W, H, sw, faded, label, ls }: { kind: MarkupKind; color: string; points: number[]; text?: string; W: number; H: number; sw: number; faded?: boolean; label?: string; ls: number }) {
  const dash = faded ? `${sw * 3} ${sw * 2}` : undefined;
  const note = text && kind !== "text" ? (text.length > 48 ? `${text.slice(0, 46)}…` : text) : "";
  if (kind === "text") {
    const [x = 0, y = 0] = points;
    return (
      <text x={x * W} y={y * H} fill={color} fontSize={TEXT_SIZE} fontWeight={600} dominantBaseline="hanging" className="m-mk-text" opacity={faded ? 0.6 : 1}>
        {(text ?? "").split("\n").map((line, i) => <tspan key={i} x={x * W} dy={i ? TEXT_SIZE * 1.2 : 0}>{line}</tspan>)}
      </text>
    );
  }
  let body;
  if (kind === "distance" || kind === "path" || kind === "area") {
    const pts: string[] = [];
    for (let i = 0; i + 1 < points.length; i += 2) pts.push(`${points[i]! * W},${points[i + 1]! * H}`);
    const ends: [number, number, number, number][] = [];
    if (kind === "distance" && points.length >= 4) {
      // Ticks across both ends, like a dimension line.
      const [a = 0, b = 0, c = 0, d = 0] = points;
      const ang = Math.atan2((d - b) * H, (c - a) * W) + Math.PI / 2;
      const t = Math.max(8, sw * 4);
      for (const [x, y] of [[a * W, b * H], [c * W, d * H]] as [number, number][]) ends.push([x - t * Math.cos(ang), y - t * Math.sin(ang), x + t * Math.cos(ang), y + t * Math.sin(ang)]);
    }
    const at = kind === "area" ? centreOf(points) : kind === "distance" ? { x: ((points[0] ?? 0) + (points[2] ?? 0)) / 2, y: ((points[1] ?? 0) + (points[3] ?? 0)) / 2 } : { x: points[points.length - 2] ?? 0, y: points[points.length - 1] ?? 0 };
    const reading = label || "";
    return (
      <g opacity={faded ? 0.6 : 1}>
        {kind === "area"
          ? <polygon points={pts.join(" ")} fill={color} fillOpacity={0.14} stroke={color} strokeWidth={sw} strokeLinejoin="round" strokeDasharray={dash} />
          : <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={dash} />}
        {ends.map(([x1, y1, x2, y2], i) => <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} strokeWidth={sw} strokeLinecap="round" />)}
        {kind !== "distance" ? pts.map((p, i) => { const [x, y] = p.split(",").map(Number); return <circle key={i} cx={x} cy={y} r={sw * 1.4} fill={color} />; }) : null}
        {reading ? <Reading x={at.x * W + (kind === "path" ? ls * 0.6 : 0)} y={at.y * H - (kind === "distance" ? ls * 0.9 : 0)} text={reading} color={color} ls={ls} anchor={kind === "path" ? "start" : "middle"} /> : null}
        {text ? <Reading x={at.x * W} y={at.y * H + ls * (kind === "distance" ? 0.9 : 1.3)} text={text.length > 48 ? `${text.slice(0, 46)}…` : text} color={color} ls={ls * 0.85} /> : null}
      </g>
    );
  }
  if (kind === "pen") {
    const pts: string[] = [];
    for (let i = 0; i + 1 < points.length; i += 2) pts.push(`${points[i]! * W},${points[i + 1]! * H}`);
    body = <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={dash} />;
  } else if (kind === "arrow") {
    const [a = 0, b = 0, c = 0, d = 0] = points;
    const x1 = a * W, y1 = b * H, x2 = c * W, y2 = d * H;
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const head = Math.max(10, sw * 4.5);
    const p = (t: number) => `${x2 - head * Math.cos(ang + t)},${y2 - head * Math.sin(ang + t)}`;
    body = (
      <>
        <line x1={x1} y1={y1} x2={x2 - (head / 2) * Math.cos(ang)} y2={y2 - (head / 2) * Math.sin(ang)} stroke={color} strokeWidth={sw} strokeLinecap="round" strokeDasharray={dash} />
        <polygon points={`${x2},${y2} ${p(0.45)} ${p(-0.45)}`} fill={color} />
      </>
    );
  } else {
    const r = box(points, W, H);
    body = kind === "cloud"
      ? <path d={cloudPath(r.x, r.y, r.w, r.h)} fill={color} fillOpacity={0.06} stroke={color} strokeWidth={sw} strokeLinejoin="round" strokeDasharray={dash} />
      : <rect x={r.x} y={r.y} width={r.w} height={r.h} fill={color} fillOpacity={0.12} stroke={color} strokeWidth={sw} strokeDasharray={dash} />;
  }
  const a = markupAnchor({ kind, points }, W, H);
  return (
    <g opacity={faded ? 0.6 : 1}>
      {body}
      {note ? <text x={a.x * W} y={a.y * H - (kind === "cloud" ? 22 : 8)} fill={color} fontSize={NOTE_SIZE} fontWeight={600} textAnchor="middle" className="m-mk-text">{note}</text> : null}
    </g>
  );
}

/** The shape's outline for clicking: a wide invisible stroke along it (a text: its box). */
function HitArea({ m, W, H, sw }: { m: SheetMarkup; W: number; H: number; sw: number }) {
  const wide = Math.max(14, sw * 5);
  if (m.kind === "text") {
    const [x = 0, y = 0] = m.points;
    const lines = (m.text || " ").split("\n");
    const w = Math.max(...lines.map((l) => l.length)) * TEXT_SIZE * 0.58 + 8;
    return <rect x={x * W - 4} y={y * H - 4} width={w} height={lines.length * TEXT_SIZE * 1.2 + 8} fill="transparent" />;
  }
  if (m.kind === "area") {
    const pts: string[] = [];
    for (let i = 0; i + 1 < m.points.length; i += 2) pts.push(`${m.points[i]! * W},${m.points[i + 1]! * H}`);
    return <polygon points={pts.join(" ")} fill="transparent" stroke="transparent" strokeWidth={wide} />;
  }
  if (m.kind === "pen" || m.kind === "arrow" || m.kind === "distance" || m.kind === "path") {
    const pts: string[] = [];
    for (let i = 0; i + 1 < m.points.length; i += 2) pts.push(`${m.points[i]! * W},${m.points[i + 1]! * H}`);
    return <polyline points={pts.join(" ")} fill="none" stroke="transparent" strokeWidth={wide} strokeLinecap="round" />;
  }
  const r = box(m.points, W, H);
  return <rect x={r.x} y={r.y} width={r.w} height={r.h} fill="none" stroke="transparent" strokeWidth={wide} />;
}

/**
 * Every markup shown on the revision in view, the one being drawn, and the selected one's outline.
 * `drawing`: a tool is on, so markups let the pointer through to the sheet. Your own selected markup
 * can be dragged; `onMoved` gets its new points when it's let go.
 */
export function MarkupLayer({ markups, draft, W, H, scale, selectedId, carried, drawing, toPage, onSelect, onMoved, measure }: {
  markups: SheetMarkup[];
  draft?: MarkupDraft | null;
  W: number;
  H: number;
  scale: number;
  selectedId?: string | null;
  /** Drawn on an older revision and not yet confirmed on this one: shown dashed. */
  carried: (m: SheetMarkup) => boolean;
  drawing: boolean;
  toPage: (clientX: number, clientY: number) => { x: number; y: number };
  onSelect: (id: string) => void;
  onMoved: (m: SheetMarkup, points: number[]) => void;
  /** A measurement's reading ("4.25 m", "18.6 m²"), or "" without a scale. */
  measure: (kind: MarkupKind, points: number[]) => string;
}) {
  const sw = strokeFor(scale);
  const ls = Math.min(48, Math.max(10, 13 / scale));
  const drag = useRef<{ id: string; x: number; y: number; moved: boolean } | null>(null);
  const [offset, setOffset] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const shifted = (m: SheetMarkup) => (offset && offset.id === m.ItemId ? m.points.map((v, i) => Math.min(1, Math.max(0, v + (i % 2 ? offset.dy : offset.dx)))) : m.points);

  const down = (e: ReactPointerEvent, m: SheetMarkup) => {
    if (drawing) return;
    e.stopPropagation();
    if (m.ItemId === selectedId && m.canEdit && !m.saving) {
      const p = toPage(e.clientX, e.clientY);
      drag.current = { id: m.ItemId, x: p.x, y: p.y, moved: false };
      try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch { /* released already */ }
    }
  };
  const move = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = toPage(e.clientX, e.clientY);
    const dx = p.x - d.x;
    const dy = p.y - d.y;
    if (!d.moved && Math.hypot(dx * W, dy * H) < 4) return;
    d.moved = true;
    setOffset({ id: d.id, dx, dy });
  };
  const up = (e: ReactPointerEvent, m: SheetMarkup) => {
    if (drawing) return;
    e.stopPropagation();
    const d = drag.current;
    drag.current = null;
    if (d?.moved && offset) {
      const pts = shifted(m);
      setOffset(null);
      onMoved(m, pts);
      return;
    }
    setOffset(null);
    onSelect(m.ItemId);
  };

  const selected = markups.find((m) => m.ItemId === selectedId);
  const selBox = selected ? (() => {
    const pts = shifted(selected);
    const b = markupBounds({ ...selected, points: pts }, W, H);
    const pad = 8;
    return { x: b.x1 * W - pad, y: b.y1 * H - pad, w: (b.x2 - b.x1) * W + pad * 2, h: (b.y2 - b.y1) * H + pad * 2 };
  })() : undefined;

  return (
    <svg className={drawing ? "m-mk-layer is-drawing" : "m-mk-layer"} width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      {markups.map((m) => (
        <g
          key={m.ItemId}
          className={m.ItemId === selectedId && m.canEdit ? "m-mk is-movable" : "m-mk"}
          onPointerDown={(e) => down(e, m)}
          onPointerMove={move}
          onPointerUp={(e) => up(e, m)}
          opacity={m.saving ? 0.7 : 1}
        >
          <Shape kind={m.kind} color={MARKUP_COLORS[m.color] ?? MARKUP_COLORS.red} points={shifted(m)} text={m.text} W={W} H={H} sw={sw} faded={carried(m)} ls={ls} label={measure(m.kind, shifted(m))} />
          <HitArea m={{ ...m, points: shifted(m) }} W={W} H={H} sw={sw} />
        </g>
      ))}
      {selBox ? <rect className="m-mk-sel" x={selBox.x} y={selBox.y} width={selBox.w} height={selBox.h} fill="none" strokeWidth={Math.max(1, 1.2 / scale)} strokeDasharray={`${4 / scale} ${3 / scale}`} /> : null}
      {draft ? <Shape kind={draft.kind} color={MARKUP_COLORS[draft.color]} points={draft.points} W={W} H={H} sw={sw} ls={ls} label={measure(draft.kind, draft.points)} /> : null}
    </svg>
  );
}
