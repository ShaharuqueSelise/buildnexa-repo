// F6: the pins and markups of a sheet as one transparent PNG, drawn by the same code the viewer uses,
// for sheetExport.ts to lay over the original drawing. Browser only (canvas).
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { MarkupKind, SheetMarkup } from "./drawingsApi";
import { MARKUP_COLORS, Shape, strokeFor } from "./MarkupLayer";

export type OverlayPin = { x: number; y: number; color: string; label: string; faded: boolean };

const PIN_PATH = "M14 33 C14 33 2 20 2 12 A12 12 0 0 1 26 12 C26 20 14 33 14 33 Z";
const PIN_H = 30; // sheet units (the page is 1200 wide)

function Overlay({ W, H, markups, pins, measure, carried }: {
  W: number; H: number; markups: SheetMarkup[]; pins: OverlayPin[];
  measure: (kind: MarkupKind, points: number[]) => string; carried: (m: SheetMarkup) => boolean;
}) {
  const sw = strokeFor(1);
  const ls = 13;
  const k = PIN_H / 34;
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <style>{".m-mk-text{font-family:Arial,Helvetica,sans-serif;paint-order:stroke;stroke:#fff;stroke-linejoin:round;stroke-width:3px}"}</style>
      {markups.map((m) => (
        <Shape key={m.ItemId} kind={m.kind} color={MARKUP_COLORS[m.color] ?? MARKUP_COLORS.red} points={m.points} text={m.text} W={W} H={H} sw={sw}
          faded={carried(m)} ls={ls} label={measure(m.kind, m.points)} />
      ))}
      {pins.map((p, i) => (
        <g key={i} transform={`translate(${p.x * W - 14 * k} ${p.y * H - 34 * k}) scale(${k})`} opacity={p.faded ? 0.55 : 1}>
          <path d={PIN_PATH} fill={p.color} stroke="#fff" strokeWidth={2} />
          <text x={14} y={13} fill="#fff" fontSize={p.label.length > 2 ? 8 : 10} fontWeight={700} textAnchor="middle" dominantBaseline="middle" fontFamily="Arial,Helvetica,sans-serif">{p.label}</text>
        </g>
      ))}
    </svg>
  );
}

/** The overlay as PNG bytes, sharp enough to print: up to 6000 px wide and 36 megapixels. */
export async function overlayPng(props: Parameters<typeof Overlay>[0]): Promise<Uint8Array> {
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(<Overlay {...props} />));
  const svg = host.querySelector("svg");
  const xml = svg ? new XMLSerializer().serializeToString(svg) : "";
  root.unmount();
  if (!xml) throw new Error("Nothing to draw");
  const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(5, 6000 / props.W, Math.sqrt(36e6 / (props.W * props.H)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(props.W * k);
    canvas.height = Math.round(props.H * k);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("No canvas");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/png"));
    if (!blob) throw new Error("No picture");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}
