// Sheet viewer (DRW-03, DRW-04), built from the demo app's SheetViewer: the PDF drawn by pdf.js on a
// canvas with zoom and pan (wheel, buttons, drag, pinch, double click), pins of RFIs (blue) and punch
// items (orange) and daily log photos (teal, camera) on it, "Add pin" (New RFI here, New punch item here, or pin an existing RFI or punch
// item), move and remove pins, the revision switcher with the red "Superseded" banner, and the side
// panel (revisions, pins, info). ?placePhoto=<photoId> (from "Pin on a drawing" on a log photo) makes the next tap pin that photo.
// The page is drawn again at a higher resolution after zooming in, within a pixel budget that is
// smaller on phones. Pins sit in page coordinates (0..1), so they stay on the spot at any zoom.
// The Changes tab (revision impact, ImpactPanel): red clouds where the newest revision changed, a "!"
// on open items pinned there, and each subcontractor's "we build to rev X".
// Markups (F2, MarkupLayer): clouds, boxes, arrows, pen and text drawn on the current revision,
// private to their author until shared (GC team and designer); on a newer revision their author
// says whether they still fit. Not real yet: side-by-side compare and offline sheets.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import {
  AlertTriangle, ArrowLeft, Ban, Camera, Check, ClipboardCheck, Cloud, Columns2, Download, Eye, EyeOff, FileQuestion, Link2, Loader2, Lock, MapPin, Maximize2, Move,
  MoveUpRight, PenLine, Pencil, Pentagon, Search as SearchIcon, ChevronDown, X, QrCode as QrIcon, Printer, CheckCircle2, FileDown, Ruler, Spline, Square, Trash, Type, Undo2, Upload, Users, WifiOff, ZoomIn, ZoomOut
} from "lucide-react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { useQueryClient } from "@tanstack/react-query";
import { projectCan } from "../../lib/permissions";
import { todayIso } from "../../lib/workdays";
import {
  Badge, Button, Checkbox, Dialog, Field, KeyValue, Note, ReleaseTag, Select, Tabs, Timeline, cx, fmt
} from "../../shared/m/ui";
import type { Tone } from "../../shared/m/ui";
import { useProjects } from "../projects/projectsApi";
import { fmtDate, fmtShortDate } from "../projects/ProjectsPage";
import { fileSize } from "../files/files";
import { fetchBytes, pdfjs, saveUrlAs } from "../files/FileViewer";
import { RfiFormDialog, makeRfiCtx } from "../rfis/RfisPage";
import { PunchHereDialog } from "../punch/PunchPage";
import { addPendingPin, pageText, refreshDrawings, saveText, showSavingPin, useDrawingAction, useDrawings, useLinksAction, useMarkupAction, useScaleAction, useSheet } from "./drawingsApi";
import { editsOf, findLinks, linkAt, linksShown } from "./sheetLinks";
import type { LinkEdits, SheetLink } from "./sheetLinks";
import { findText, plainText, type PageText } from "./sheetReading";
import { ScaleDialog } from "./ScaleDialog";
import { calibratedWidth, isMeasure, measureText, readLocalScale, writeLocalScale } from "./measure";
import type { SheetScale } from "./measure";
import { MARKUP_COLORS, MARKUP_COLOR_LIST, MarkupLayer, drawnEnough, markupAnchor, simplifyPen } from "./MarkupLayer";
import type { MarkupDraft } from "./MarkupLayer";
import { compareRevision, useComparing } from "./compare";
import { ImpactPanel } from "./ImpactPanel";
import { PrintLabels, QrLabel, scanUrl, type LabelData, type LabelWords } from "./qrLabels";
import { qrPath, scanState } from "./qrPath";
import qrcode from "qrcode-generator";
import { buildSheetPdf, imageKind, type ExportBrand, type ExportRow } from "./sheetExport";
import { overlayPng } from "./exportOverlay";
import { useCurrentUser, userDisplayName } from "../profile/useCurrentUser";
import { FUNCTIONS, FunctionRefused, callFunction } from "../../lib/blocks/functions";
import type { Letterhead } from "../reports/reportsApi";
import type { MarkupColor, MarkupKind, Proposal, Revision, SheetDetail, SheetMarkup, SheetPin } from "./drawingsApi";
import { DEFAULT_SET, UploadDialog, errorText } from "./DrawingsPage";
import type { T, Toast } from "./DrawingsPage";
import { SkeletonPage } from "../../shared/m/Skeleton";
import { uiLocale } from "../../lib/region";

const MARKUP_TOOLS: [MarkupKind, typeof Cloud, Parameters<T>[0]][] = [
  ["cloud", Cloud, "drw.tool.cloud"],
  ["box", Square, "drw.tool.box"],
  ["arrow", MoveUpRight, "drw.tool.arrow"],
  ["pen", PenLine, "drw.tool.pen"],
  ["text", Type, "drw.tool.text"]
];
// Measuring (F3): a distance is dragged; a path or an area is tapped point by point, then finished.
const MEASURE_TOOLS: [MarkupKind, typeof Cloud, Parameters<T>[0]][] = [
  ["distance", Ruler, "drw.tool.distance"],
  ["path", Spline, "drw.tool.path"],
  ["area", Pentagon, "drw.tool.area"]
];
const DRAG_KINDS = new Set<MarkupKind>(["cloud", "box", "arrow", "pen", "distance"]);
const isPoly = (k: MarkupKind | null) => k === "path" || k === "area";
/** Drops points tapped on top of the one before (a double click adds the last point twice). */
function tidyPoly(points: number[]) {
  const out: number[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    const n = out.length;
    if (n >= 2 && Math.hypot(points[i]! - out[n - 2]!, points[i + 1]! - out[n - 1]!) < 0.003) continue;
    out.push(points[i]!, points[i + 1]!);
  }
  return out;
}

export const PAPER_W = 1200; // the page's width on the stage at 100 %; its height follows the page size
const RFI_TONE: Record<string, Tone> = { draft: "gray", open: "blue", answered: "amber", closed: "green" };
const PUNCH_TONE: Record<string, Tone> = { open: "blue", inProgress: "amber", readyForReview: "purple", closed: "green" };
const PIN_COLOR = { rfi: "#2563eb", punchItem: "#ea580c", photo: "#0d9488" } as const;
export const isPunch = (p: SheetPin) => p.type === "punchItem";
export const isPhoto = (p: SheetPin) => p.type === "photo";
export const toneOf = (p: SheetPin): Tone => (isPhoto(p) ? "teal" : (isPunch(p) ? PUNCH_TONE : RFI_TONE)[p.status] ?? "gray");
export const statusOf = (t: T, p: SheetPin) => (isPhoto(p) ? t("drw.photo.badge") : t((isPunch(p) ? `punch.status.${p.status}` : `rfi.status.${p.status}`) as never) || p.status);
const labelOf = (t: T, p: SheetPin) => (isPhoto(p) ? t("drw.photo.label") : p.number || t(isPunch(p) ? "drw.v.newPunch" : "drw.v.draftRfi"));
/** "a site photo" for photo pins in toasts, the record number for the rest. */
const nameOf = (t: T, p: SheetPin) => (isPhoto(p) ? t("drw.photo.aPhoto") : p.number);
/** Where a photo pin's photo belongs: "Log Mon 24 Nov", or "On RFI-002" for an RFI or punch item photo. */
export const photoWhere = (t: T, p: SheetPin) => (p.logDate ? fmt(t("drw.photo.logOf"), { date: dayOf(p.logDate) }) : p.linkNumber ? fmt(t("drw.photo.onRecord"), { number: p.linkNumber }) : "");
const dayOf = (iso?: string) => (iso ? new Date(`${iso}T12:00:00Z`).toLocaleDateString(uiLocale(), { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }) : "");
const whenOf = (iso?: string) => (iso ? new Date(iso).toLocaleString(uiLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");

type View = { s: number; tx: number; ty: number };
type SideTab = "revisions" | "changes" | "pins" | "info";

const query = () => new URLSearchParams(window.location.search);
export const aspect = (r?: Revision) => (r && r.pageWidthPt > 0 ? r.pageHeightPt / r.pageWidthPt : 0);
export const onRevision = (p: SheetPin, index: number) => p.fromRevisionIndex <= index && (!p.toRevisionIndex || index <= p.toRevisionIndex);
const digitsOf = (number: string) => number.replace(/^\D+-0*/, "") || "?";

// ---------- the PDF on a canvas ----------
export function PdfSheet({ url, paperW, paperH, scale, t, onText }: { url: string; paperW: number; paperH: number; scale: number; t: T; onText?: (text: PageText[]) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [pct, setPct] = useState(0);
  const [failed, setFailed] = useState(false);
  const [want, setWant] = useState(0);
  const [drawn, setDrawn] = useState(false);
  const rendered = useRef(0);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  useEffect(() => {
    let live = true;
    let loaded: PDFDocumentProxy | undefined;
    setDoc(undefined);
    setFailed(false);
    setDrawn(false);
    setPct(0);
    rendered.current = 0;
    (async () => {
      const [lib, data] = await Promise.all([pdfjs(), fetchBytes(url, (p) => live && setPct(p))]);
      loaded = await lib.getDocument({ data, isEvalSupported: false }).promise;
      if (!live) return void loaded.destroy();
      setDoc(loaded);
      // The page's text, for sheet links (F4): read once, after the drawing starts loading.
      if (onTextRef.current) {
        const text = await pageText(lib, await loaded.getPage(1));
        if (live) onTextRef.current?.(text);
      }
    })().catch(() => live && setFailed(true));
    return () => {
      live = false;
      void loaded?.destroy();
    };
  }, [url]);

  // The resolution to draw at: enough for the zoom, within a pixel budget (smaller on phones).
  useEffect(() => {
    const dpr = window.devicePixelRatio || 1;
    const coarse = window.matchMedia?.("(pointer: coarse)").matches;
    const maxPixels = coarse ? 8_000_000 : 16_000_000;
    const maxW = Math.floor(Math.sqrt((maxPixels * paperW) / paperH));
    const target = Math.round(Math.min(maxW, Math.max(1200, paperW * scale * dpr)));
    const timer = window.setTimeout(() => {
      if (!rendered.current || Math.abs(target - rendered.current) / rendered.current > 0.25) setWant(target);
    }, rendered.current ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [scale, paperW, paperH]);

  useEffect(() => {
    if (!doc || !want) return;
    let live = true;
    let task: RenderTask | undefined;
    (async () => {
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: want / base.width });
      const off = document.createElement("canvas");
      off.width = Math.round(vp.width);
      off.height = Math.round(vp.height);
      const g = off.getContext("2d");
      if (!g) throw new Error("no canvas");
      g.fillStyle = "#fff";
      g.fillRect(0, 0, off.width, off.height);
      task = page.render({ canvasContext: g, viewport: vp });
      await task.promise;
      const c = canvasRef.current;
      if (!live || !c) return;
      c.width = off.width;
      c.height = off.height;
      c.getContext("2d")?.drawImage(off, 0, 0);
      off.width = 0;
      rendered.current = want;
      setDrawn(true);
    })().catch(() => {
      if (live) setFailed(true);
    });
    return () => {
      live = false;
      task?.cancel();
    };
  }, [doc, want]);

  return (
    <>
      <canvas ref={canvasRef} className="m-drw-sheet" style={{ width: paperW, height: paperH }} />
      {!drawn ? (
        <div className="m-drw-sheet-wait" style={{ width: paperW, height: paperH }}>
          {failed ? <><AlertTriangle size={30} /><span>{t("drw.v.failed")}</span></> : <><Loader2 className="spin" size={30} /><span>{pct ? fmt(t("drw.v.loadingPct"), { pct }) : t("drw.v.loading")}</span></>}
        </div>
      ) : null}
    </>
  );
}

export function PinMarker({ pin, selected, scale, paperW, paperH, warn, onSelect }: {
  pin: SheetPin; selected: boolean; scale: number; paperW: number; paperH: number; warn: boolean; onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className={cx("m-drw-pin", isPhoto(pin) ? "m-drw-pin-photo" : isPunch(pin) ? "m-drw-pin-punch" : "m-drw-pin-rfi", pin.closed && "m-drw-pin-closed", selected && "m-drw-pin-sel", pin.saving && "m-drw-pin-saving")}
      style={{ left: pin.x * paperW, top: pin.y * paperH, transform: `translate(-50%, -100%) scale(${1 / scale})`, ...(isPunch(pin) && pin.tradeColour ? { color: pin.tradeColour } : {}) }}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      onClick={(e) => { e.stopPropagation(); onSelect(); }}
      title={isPhoto(pin) ? `${pin.title || "Photo"} · ${pin.logDate ? dayOf(pin.logDate) : pin.linkNumber ?? ""}` : `${pin.number}${pin.trade ? ` · ${pin.trade} ${pin.tradeName ?? ""}`.trimEnd() : ""} · ${pin.title}`}
      aria-label={isPhoto(pin) ? `Photo ${pin.title}` : `${pin.number} ${pin.title}`}
    >
      <svg width={28} height={34} viewBox="0 0 28 34"><path d="M14 33 C14 33 2 20 2 12 A12 12 0 0 1 26 12 C26 20 14 33 14 33 Z" fill="currentColor" stroke="#fff" strokeWidth={2} /></svg>
      {isPhoto(pin) ? <Camera size={12} className="m-drw-pin-icon" /> : <b>{digitsOf(pin.number)}</b>}
      {warn ? <i className="m-drw-pin-warn">!</i> : null}
    </button>
  );
}

// ---------- the viewer ----------
export function SheetViewer({ projectId, sheetId, onNavigate, toast, t }: { projectId: string; sheetId: string; onNavigate: (path: string) => void; toast: Toast; t: T }) {
  const sheetQuery = useSheet(projectId, sheetId);
  const data = sheetQuery.data;
  if (!data) {
    if (sheetQuery.error) {
      return (
        <div>
          <Button variant="ghost" small icon={<ArrowLeft size={15} />} onClick={() => onNavigate("/drawings")}>{t("drw.title")}</Button>
          {query().get("scan") && sheetQuery.error instanceof FunctionRefused && ["NOT_ON_PROJECT", "NOT_FOUND", "NOT_ALLOWED"].includes(sheetQuery.error.code)
            ? <p className="m-drw-scan-cant"><QrIcon size={16} /> {t("drw.qr.cannotOpen")}</p> : null}
          <Note tone="danger">{errorText(t, sheetQuery.error)}</Note>
        </div>
      );
    }
    return <SkeletonPage kind="sheet" label={t("common.loading")} />;
  }
  return <Viewer projectId={projectId} data={data} onNavigate={onNavigate} toast={toast} t={t} />;
}

function Viewer({ projectId, data, onNavigate, toast, t }: { projectId: string; data: SheetDetail; onNavigate: (path: string) => void; toast: Toast; t: T }) {
  const queryClient = useQueryClient();
  const action = useDrawingAction(projectId);
  const { ws, project, myUserId, myRole } = useProjects();
  const { sheet, revisions, can } = data;
  const current = revisions.find((r) => r.status === "current");
  const [revIndex, setRevIndex] = useState<number | undefined>(() => {
    const n = Number(query().get("rev"));
    return Number.isInteger(n) && n > 0 ? n : undefined;
  });
  const viewed = revisions.find((r) => r.revisionIndex === (revIndex ?? current?.revisionIndex)) ?? current ?? revisions[0];
  const isCurrent = viewed?.status === "current";
  const R = viewed?.revisionIndex ?? 0;
  const paperH = Math.round(PAPER_W * (aspect(viewed) || 0.7071));

  const [view, setView] = useState<View>({ s: 0.5, tx: 0, ty: 0 });
  const [size, setSize] = useState({ w: 800, h: 560 });
  const [addMode, setAddMode] = useState(false);
  const [moving, setMoving] = useState<string>();
  const [draft, setDraft] = useState<{ x: number; y: number } | null>(null);
  const [selPin, setSelPin] = useState<string | null>(() => query().get("pin"));
  const [tab, setTab] = useState<SideTab>(() => (query().get("tab") === "changes" && data.impact ? "changes" : query().get("pin") ? "pins" : "revisions"));
  const [showClouds, setShowClouds] = useState(true);
  const [showClosed, setShowClosed] = useState(true);
  const [showRfi, setShowRfi] = useState(true);
  const [showPunch, setShowPunch] = useState(true);
  const [showPhoto, setShowPhoto] = useState(true);
  // "Pin on a drawing" from a daily log photo: the next tap on the sheet pins that photo.
  const [placePhoto, setPlacePhoto] = useState<string | null>(() => query().get("placePhoto"));
  const [linkWhat, setLinkWhat] = useState(""); // "rfi:<id>" | "punchItem:<id>"
  const [rfiDialog, setRfiDialog] = useState<{ x: number; y: number } | null>(null);
  const [punchDialog, setPunchDialog] = useState<{ x: number; y: number } | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [voiding, setVoiding] = useState<Revision>();
  const [deciding, setDeciding] = useState<"approve" | "reject">();
  const [confirmRemove, setConfirmRemove] = useState(false);
  // ----- markups (F2): the tool in hand, its colour, whether new ones are shared, the one selected -----
  const markupAction = useMarkupAction(projectId);
  const [tool, setTool] = useState<MarkupKind | null>(null);
  const [penColor, setPenColor] = useState<MarkupColor>("red");
  const [shareNew, setShareNew] = useState(false);
  const [showMarkups, setShowMarkups] = useState(true);
  const [selMarkup, setSelMarkup] = useState<string | null>(() => query().get("markup"));
  const [mkDraft, setMkDraft] = useState<MarkupDraft | null>(null);
  const mkDraftRef = useRef<MarkupDraft | null>(null);
  const drawingRef = useRef<number | null>(null); // the pointer drawing a shape
  const [textAt, setTextAt] = useState<{ x: number; y: number } | null>(null);
  const [mkText, setMkText] = useState(() => data.markups?.find((m) => m.ItemId === query().get("markup"))?.text ?? "");
  const [mkConfirm, setMkConfirm] = useState(false);
  // ----- scale and measuring (F3) -----
  const scaleAction = useScaleAction(projectId);
  const [scaleOpen, setScaleOpen] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [calLine, setCalLine] = useState<number[] | null>(null);
  const [calLen, setCalLen] = useState("");
  const [hoverPt, setHoverPt] = useState<{ x: number; y: number } | null>(null);
  const [localTick, setLocalTick] = useState(0);
  // ----- sheet links (F4) -----
  const register = useDrawings(projectId).data;
  const linksAction = useLinksAction(projectId);
  const [pageWords, setPageWords] = useState<PageText[]>([]);
  const [linkEdit, setLinkEdit] = useState(false);
  const [addingLink, setAddingLink] = useState(false);
  const [newLinkBox, setNewLinkBox] = useState<number[] | null>(null);
  const [linkTo, setLinkTo] = useState("");
  const [pickedLink, setPickedLink] = useState<SheetLink | null>(null);
  const [hoverLink, setHoverLink] = useState("");
  // ----- find on the sheet (F7) -----
  const cameFind = useRef(query().get("find"));
  const [findOpen, setFindOpen] = useState(Boolean(cameFind.current));
  const [findQ, setFindQ] = useState(cameFind.current ?? "");
  const [findAt, setFindAt] = useState(0);
  const [wordsRead, setWordsRead] = useState("");
  const textSaved = useRef(new Set<string>());
  const canvasRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef({ moved: 0, dist: 0 });
  const touched = useRef(false); // the user zoomed or panned: keep their view when the canvas resizes
  const popRef = useRef<HTMLDivElement>(null);
  const [popMeasured, setPopMeasured] = useState(0); // the pin menu's real height (notes make it taller)

  // Opened from a link on another sheet (F4): read once, before the address is tidied below.
  const cameFrom = useRef(query().get("from"));
  // ----- QR labels (F5): opened by scanning a printed sheet's label; read once like "from" -----
  const cameScan = useRef(query().get("scan"));
  const [scanShown, setScanShown] = useState(Boolean(cameScan.current));
  const scan = useMemo(() => (cameScan.current ? scanState(revisions, cameScan.current) : null), [revisions]);
  const [qrOpen, setQrOpen] = useState(false);
  const [printing, setPrinting] = useState<LabelData[] | null>(null);
  // ----- export with pins and markups (F6) -----
  const me = useCurrentUser();
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);

  // Keeps the address shareable without a reload: /drawings/<id>[?rev=n].
  useEffect(() => {
    const q = revIndex && revIndex !== current?.revisionIndex ? `?rev=${revIndex}` : "";
    const path = `/drawings/${encodeURIComponent(sheet.ItemId)}${q}`;
    if (`${window.location.pathname}${window.location.search}` !== path) window.history.replaceState(null, "", path);
  }, [revIndex, current?.revisionIndex, sheet.ItemId]);

  // ----- pins on the revision in view -----
  // A voided revision shows no file, so no pins either (they live on the revisions that are still valid).
  const onThis = viewed?.status === "void" ? [] : data.pins.filter((p) => onRevision(p, R));
  const shown = onThis.filter((p) => (showClosed || !p.closed) && (isPhoto(p) ? showPhoto : isPunch(p) ? showPunch : showRfi));
  const punchCount = onThis.filter(isPunch).length;
  const photoCount = onThis.filter(isPhoto).length;
  const rfiCount = onThis.length - punchCount - photoCount;
  const fromAspect = (p: SheetPin) => aspect(revisions.find((r) => r.revisionIndex === p.fromRevisionIndex));
  const outOfPlace = (p: SheetPin) => {
    const a = fromAspect(p);
    const b = aspect(viewed);
    return Boolean(a && b && Math.abs(a - b) / b > 0.01);
  };
  const misplaced = onThis.filter(outOfPlace).length;
  // ----- markups on the revision in view -----
  const markupsHere = viewed?.status === "void" ? [] : (data.markups ?? []).filter((m) => m.fromRevisionIndex <= R && (!m.toRevisionIndex || R <= m.toRevisionIndex));
  const markupsShown = showMarkups ? markupsHere : [];
  // Drawn on an older revision and nobody said yet that it still fits this one: dashed, with the question.
  const carried = (m: SheetMarkup) => isCurrent && m.fromRevisionIndex < R && m.checkedRevisionIndex < R;
  const selMk = markupsShown.find((m) => m.ItemId === selMarkup);
  const markupReason = !can.markup ? (data.archived ? t("drw.archived") : t("drw.mk.who")) : !isCurrent ? t("drw.mk.currentOnly") : "";
  const revLabelOf = (index: number) => revisions.find((r) => r.revisionIndex === index)?.revisionLabel ?? "?";
  const targets = useMemo(() => (register?.sheets ?? []).filter((r) => !r.removed).map((r) => ({ id: r.ItemId, number: r.sheetNumber, title: r.title })), [register]);
  const found = useMemo(() => findLinks(pageWords, targets, data.sheet.ItemId), [pageWords, targets, data.sheet.ItemId]);
  const linkEdits = editsOf(viewed?.linkEdits);
  const links = useMemo(() => linksShown(found, linkEdits, targets, linkEdit), [found, viewed?.linkEdits, targets, linkEdit]); // eslint-disable-line react-hooks/exhaustive-deps
  const editsLinks = Boolean(can.editLinks && viewed && viewed.status !== "void");
  const titleOf = (id: string) => targets.find((x) => x.id === id);
  useEffect(() => { setPageWords([]); setWordsRead(""); setPickedLink(null); setNewLinkBox(null); setAddingLink(false); }, [viewed?.ItemId]);
  const onPageText = useCallback((words: PageText[]) => { setPageWords(words); setWordsRead(viewed?.ItemId ?? ""); }, [viewed?.ItemId]);
  const found7 = useMemo(() => (findOpen ? findText(pageWords, findQ) : []), [findOpen, pageWords, findQ]);
  useEffect(() => { setFindAt(0); findStepped.current = false; }, [findQ, viewed?.ItemId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Arriving from a search: zoom to the first place once the words are read.
  const findZoomed = useRef(false);
  const findStepped = useRef(false); // Enter: the first press shows the current place, the next ones move on
  useEffect(() => {
    if (!cameFind.current || findZoomed.current || !found7.length) return;
    findZoomed.current = true;
    const m = found7[0]!;
    focusOn(m.x + m.w / 2, m.y + m.h / 2);
  }, [found7]); // eslint-disable-line react-hooks/exhaustive-deps
  const goFind = (i: number) => {
    if (!found7.length) return;
    const n = (i + found7.length) % found7.length;
    setFindAt(n);
    findStepped.current = true;
    const m = found7[n]!;
    focusOn(m.x + m.w / 2, m.y + m.h / 2);
  };
  // A sheet uploaded before search: the people who upload keep its text the first time they open it.
  useEffect(() => {
    const id = viewed?.ItemId;
    if (!id || wordsRead !== id || viewed?.textRead || !can.upload || textSaved.current.has(id)) return;
    textSaved.current.add(id);
    saveText(projectId, [{ revisionId: id, text: plainText(pageWords) }]).catch(() => textSaved.current.delete(id));
  }, [wordsRead]); // eslint-disable-line react-hooks/exhaustive-deps
  const openLink = (l: SheetLink) => onNavigate(`/drawings/${encodeURIComponent(l.to)}?project=${encodeURIComponent(projectId)}&from=${encodeURIComponent(data.sheet.ItemId)}`);
  const saveLinks = (next: LinkEdits, done: string) => {
    if (!viewed) return;
    setPickedLink(null);
    linksAction.mutateAsync({ sheetId: data.sheet.ItemId, revisionId: viewed.ItemId, add: next.add, hide: next.hide })
      .then(() => toast(done))
      .catch((error) => toast(errorText(t, error), "warn"));
  };
  // The scale in use: the team's; someone who can't set it for everyone may keep their own.
  const localScale = useMemo(() => (can.setScale ? undefined : readLocalScale(viewed?.ItemId)), [viewed?.ItemId, can.setScale, localTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const effScale: SheetScale | undefined = localScale ?? viewed?.scale;
  const pageAspect = paperH / PAPER_W;
  const measure = (kind: MarkupKind, points: number[]) => measureText(kind, points, pageAspect, effScale, uiLocale());
  const toPage = (px: number, py: number) => {
    const st = stageRef.current?.getBoundingClientRect();
    return st ? { x: (px - st.left) / st.width, y: (py - st.top) / st.height } : { x: -1, y: -1 };
  };
  const setDraftShape = (d: MarkupDraft | null) => { mkDraftRef.current = d; setMkDraft(d); };
  // ----- revision impact -----
  const impact = data.impact;
  const comparing = useComparing(impact?.revisionId);
  const onImpactRev = Boolean(impact && impact.revisionIndex === R);
  const toCheckIds = new Set(onImpactRev ? impact?.toCheck ?? [] : []);
  // A designer's revision waiting for approval: approvers see where it differs from the current one.
  const proposal = sheet.proposal;
  const comparingProposal = useComparing(proposal?.revisionId);
  const onProposalRev = Boolean(proposal && proposal.revisionIndex === R);
  const clouds = onImpactRev && showClouds && impact?.state === "compared" ? impact.areas : onProposalRev && showClouds && proposal?.state === "compared" ? proposal.areas : [];
  useEffect(() => {
    if (proposal?.state === "pending" && (can.upload || can.manage || can.approve)) {
      void compareRevision({ projectId, sheetId: sheet.ItemId, revisionId: proposal.revisionId, detail: data, queryClient });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposal?.state, proposal?.revisionId, can.upload, can.manage, can.approve, projectId, sheet.ItemId, queryClient]);
  // Nobody compared the newest revision yet (the uploader closed the tab): whoever uploads drawings does it now.
  useEffect(() => {
    if (impact?.state === "pending" && (can.upload || can.manage)) {
      void compareRevision({ projectId, sheetId: sheet.ItemId, revisionId: impact.revisionId, detail: data, queryClient });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [impact?.state, impact?.revisionId, can.upload, can.manage, projectId, sheet.ItemId, queryClient]);
  const pinnedIds = new Set(data.pins.filter((p) => onRevision(p, current?.revisionIndex ?? 0)).map((p) => p.recordId));
  // Only open RFIs and active punch items without a pin are offered; a closed one keeps the pins it has.
  const linkable = [
    ...data.rfis.filter((r) => r.status !== "closed" && !pinnedIds.has(r.ItemId)).map((r) => ({ value: `rfi:${r.ItemId}`, label: `${r.number} · ${r.subject}` })),
    ...(data.punchItems ?? []).filter((i) => !pinnedIds.has(i.ItemId)).map((i) => ({ value: `punchItem:${i.ItemId}`, label: `${i.number} · ${i.title}${i.companyName ? ` · ${i.companyName}` : ""}` }))
  ];

  // ----- view maths -----
  const fit = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    const s = Math.min(cw / PAPER_W, ch / paperH) * 0.95;
    setView({ s, tx: (cw - PAPER_W * s) / 2, ty: (ch - paperH * s) / 2 });
  }, [paperH]);

  const zoomAt = useCallback((px: number, py: number, f: number) => {
    touched.current = true;
    setView((v) => {
      const s = Math.max(0.08, Math.min(12, v.s * f));
      const k = s / v.s;
      return { s, tx: px - (px - v.tx) * k, ty: py - (py - v.ty) * k };
    });
  }, []);

  const focusOn = useCallback((x: number, y: number) => {
    const el = canvasRef.current;
    if (!el) return;
    touched.current = true;
    setView((v) => {
      const s = Math.max(v.s, 1.2);
      return { s, tx: el.clientWidth / 2 - x * PAPER_W * s, ty: el.clientHeight / 2 - y * paperH * s };
    });
  }, [paperH]);

  useLayoutEffect(() => {
    touched.current = false;
    fit();
    const el = canvasRef.current;
    if (el) setSize({ w: el.clientWidth, h: el.clientHeight });
    const p = selPin ? data.pins.find((x) => x.ItemId === selPin) : undefined;
    if (p) focusOn(p.x, p.y);
    const mk = !p && selMarkup ? data.markups?.find((x) => x.ItemId === selMarkup) : undefined;
    if (mk) { const a = markupAnchor(mk, PAPER_W, paperH); focusOn(a.x, (a.y + a.y2) / 2); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet.ItemId, R, paperH]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
      if (!touched.current) fit();
    });
    ro.observe(el);
    return () => { el.removeEventListener("wheel", onWheel); ro.disconnect(); };
  }, [zoomAt, fit]);

  useEffect(() => {
    if (!addMode && !draft && !moving && !selPin && !placePhoto && !tool && !selMarkup && !textAt && !calibrating && !calLine && !pickedLink && !newLinkBox && !addingLink) return;
    // Esc backs out of whatever is open on the sheet: add mode, a draft pin, a move, placing a photo, or an open pin menu.
    const h = (e: KeyboardEvent) => { if (e.key === "Escape") { setAddMode(false); setDraft(null); setMoving(undefined); setSelPin(null); setConfirmRemove(false); setPlacePhoto(null); setTool(null); setDraftShape(null); drawingRef.current = null; setTextAt(null); setSelMarkup(null); setMkConfirm(false); setCalibrating(false); setCalLine(null); setHoverPt(null); setPickedLink(null); setNewLinkBox(null); setAddingLink(false); }
      if (e.key === "Enter" && isPoly(tool) && mkDraftRef.current && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLInputElement)) { e.preventDefault(); finishRef.current(); } };
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, [addMode, draft, moving, selPin, placePhoto, tool, selMarkup, textAt, calibrating, calLine, pickedLink, newLinkBox, addingLink]);

  const zoomCenter = (f: number) => zoomAt(size.w / 2, size.h / 2, f);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (drawingRef.current !== null) {
      // A second finger: it's a pinch, not a drawing.
      drawingRef.current = null;
      setDraftShape(null);
    } else if ((calibrating || addingLink || (tool && DRAG_KINDS.has(tool) && !markupReason)) && ptrs.current.size === 0) {
      const p = toPage(e.clientX, e.clientY);
      if (p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) {
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* released already */ }
        drawingRef.current = e.pointerId;
        setSelMarkup(null);
        setCalLine(null);
        setPickedLink(null);
        setDraftShape({ kind: calibrating ? "distance" : addingLink ? "box" : tool!, color: calibrating || addingLink ? "blue" : penColor, points: [p.x, p.y, p.x, p.y] });
        return;
      }
    }
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* released already */ }
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.current.size === 1) gesture.current.moved = 0;
    if (ptrs.current.size === 2) {
      const [a, b] = Array.from(ptrs.current.values());
      if (a && b) gesture.current.dist = Math.hypot(a.x - b.x, a.y - b.y);
    }
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drawingRef.current === e.pointerId) {
      const p = toPage(e.clientX, e.clientY);
      const x = Math.min(1, Math.max(0, p.x));
      const y = Math.min(1, Math.max(0, p.y));
      const d = mkDraftRef.current;
      if (d) setDraftShape({ ...d, points: d.kind === "pen" ? [...d.points, x, y] : [d.points[0]!, d.points[1]!, x, y] });
      return;
    }
    const prev = ptrs.current.get(e.pointerId);
    if (!prev) {
      if (e.pointerType === "mouse" && !tool && !addMode && !moving && !placePhoto && !calibrating && !addingLink) {
        const p = toPage(e.clientX, e.clientY);
        const k = linkAt(links, p.x, p.y)?.key ?? "";
        if (k !== hoverLink) setHoverLink(k);
      }
      // A path or an area under way: show the next side following the mouse.
      if (isPoly(tool) && mkDraftRef.current && e.pointerType === "mouse") setHoverPt(toPage(e.clientX, e.clientY));
      return;
    }
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.current.size === 1) {
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      gesture.current.moved += Math.abs(dx) + Math.abs(dy);
      if (gesture.current.moved > 5) touched.current = true;
      setView((v) => ({ ...v, tx: v.tx + dx, ty: v.ty + dy }));
    } else if (ptrs.current.size === 2) {
      const [a, b] = Array.from(ptrs.current.values());
      const el = canvasRef.current;
      if (!a || !b || !el) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const r = el.getBoundingClientRect();
      if (gesture.current.dist > 0) zoomAt((a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top, dist / gesture.current.dist);
      gesture.current.dist = dist;
      gesture.current.moved += 10;
    }
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drawingRef.current === e.pointerId) {
      drawingRef.current = null;
      const d = mkDraftRef.current;
      setDraftShape(null);
      if (calibrating) {
        if (d && drawnEnough(d)) { setCalLine(d.points); setCalLen(""); setCalibrating(false); }
        return;
      }
      if (addingLink) {
        if (d && drawnEnough(d)) { setNewLinkBox(d.points); setLinkTo(""); setAddingLink(false); }
        return;
      }
      if (d && drawnEnough(d)) addMarkup(d.kind, d.kind === "pen" ? simplifyPen(d.points) : d.points);
      return;
    }
    const single = ptrs.current.size === 1;
    ptrs.current.delete(e.pointerId);
    if (!single || gesture.current.moved > 5) return;
    // a tap
    const st = stageRef.current?.getBoundingClientRect();
    const x = st ? (e.clientX - st.left) / st.width : -1;
    const y = st ? (e.clientY - st.top) / st.height : -1;
    const onSheet = x >= 0 && x <= 1 && y >= 0 && y <= 1;
    if (isPoly(tool) && !markupReason) {
      if (!onSheet) { toast(t("drw.v.onSheet"), "warn"); return; }
      const d = mkDraftRef.current;
      setSelMarkup(null);
      setDraftShape({ kind: tool!, color: penColor, points: [...(d?.points ?? []), x, y] });
      return;
    }
    if (tool === "text" && !markupReason) {
      if (!onSheet) { toast(t("drw.v.onSheet"), "warn"); return; }
      setSelMarkup(null);
      setMkText("");
      setTextAt({ x, y });
      return;
    }
    if (moving) {
      if (!onSheet) { toast(t("drw.v.onSheet"), "warn"); return; }
      const pin = data.pins.find((p) => p.ItemId === moving);
      setMoving(undefined);
      if (!pin || !current) return;
      action.mutateAsync({ action: "movePin", sheetId: sheet.ItemId, pinId: pin.ItemId, revisionIndex: current.revisionIndex, x, y })
        .then(() => toast(fmt(t("drw.v.moved"), { number: nameOf(t, pin) })))
        .catch((error) => toast(errorText(t, error), "warn"));
      return;
    }
    if (placePhoto) {
      if (!onSheet) { toast(t("drw.v.onSheet"), "warn"); return; }
      if (!current || !can.pin || !isCurrent) return;
      const photoId = placePhoto;
      setPlacePhoto(null);
      const temp: SheetPin = {
        ItemId: `temp-${Date.now().toString(36)}`, sheetId: sheet.ItemId, x, y, fromRevisionIndex: current.revisionIndex, toRevisionIndex: 0, version: 0,
        type: "photo", recordId: photoId, number: "", title: "", status: "", closed: false, dueDate: "", ballInCourtName: "",
        createdByName: "", createdAt: new Date().toISOString(), canMove: false, canRemove: false
      };
      action.mutateAsync({ action: "pin", sheetId: sheet.ItemId, revisionIndex: current.revisionIndex, x, y, recordType: "photo", recordId: photoId, temp })
        .then((answer) => {
          toast(fmt(t("drw.photo.pinned"), { sheet: sheet.sheetNumber }));
          if (answer.pin) { setSelPin(answer.pin.ItemId); setTab("pins"); }
        })
        .catch((error) => toast(errorText(t, error), "warn"));
      return;
    }
    if (addMode) {
      if (!onSheet) { toast(t("drw.v.onSheet"), "warn"); return; }
      setSelPin(null);
      setLinkWhat("");
      setDraft({ x, y });
      return;
    }
    const hit = onSheet && !tool ? linkAt(links, x, y, 0.004 / Math.max(0.3, view.s)) : undefined;
    if (hit) {
      setSelPin(null);
      setDraft(null);
      setSelMarkup(null);
      setTextAt(null);
      setNewLinkBox(null);
      if (linkEdit || hit.hidden) setPickedLink(hit);
      else openLink(hit);
      return;
    }
    setPickedLink(null);
    setNewLinkBox(null);
    setSelPin(null);
    setDraft(null);
    setConfirmRemove(false);
    setSelMarkup(null);
    setTextAt(null);
    setMkConfirm(false);
  };

  // ----- markup actions -----
  const mkFail = (error: unknown) => toast(errorText(t, error), "warn");
  const selectMarkup = (id: string) => {
    setSelPin(null);
    setDraft(null);
    setConfirmRemove(false);
    setTextAt(null);
    setMkConfirm(false);
    setSelMarkup(id);
    setMkText(data.markups?.find((m) => m.ItemId === id)?.text ?? "");
  };
  function addMarkup(kind: MarkupKind, points: number[], text = "") {
    if (!current) return;
    const now = new Date().toISOString();
    const shared = shareNew && Boolean(can.shareMarkup);
    const temp: SheetMarkup = {
      ItemId: `temp-${Date.now().toString(36)}`, sheetId: sheet.ItemId, kind, color: penColor, text, shared, points, fromRevisionIndex: current.revisionIndex,
      toRevisionIndex: 0, checkedRevisionIndex: 0, version: 0, createdByName: "", createdAt: now, updatedAt: now, mine: true, canEdit: false, canShare: false, canRemove: false
    };
    markupAction.mutateAsync({ action: "addMarkup", sheetId: sheet.ItemId, revisionIndex: current.revisionIndex, kind, color: penColor, points, text, shared, temp })
      .then((a) => { if (shared) toast(a.notified ? fmt(t("drw.mk.sharedToast"), { count: a.notified }) : t("drw.mk.sharedQuiet")); })
      .catch(mkFail);
  }
  const editMarkup = (m: SheetMarkup, change: { text?: string; color?: MarkupColor; points?: number[] }) => {
    markupAction.mutateAsync({ action: "editMarkup", sheetId: sheet.ItemId, markupId: m.ItemId, ...change }).catch(mkFail);
  };
  const shareMarkup = (m: SheetMarkup) => {
    markupAction.mutateAsync({ action: "shareMarkup", sheetId: sheet.ItemId, markupId: m.ItemId, shared: !m.shared })
      .then((a) => toast(m.shared ? t("drw.mk.privateToast") : a.notified ? fmt(t("drw.mk.sharedToast"), { count: a.notified }) : t("drw.mk.sharedQuiet")))
      .catch(mkFail);
  };
  const removeMarkup = (m: SheetMarkup) => {
    setSelMarkup(null);
    setMkConfirm(false);
    markupAction.mutateAsync({ action: "removeMarkup", sheetId: sheet.ItemId, markupId: m.ItemId }).then(() => toast(t("drw.mk.removed"))).catch(mkFail);
  };
  const keepMarkup = (m: SheetMarkup, keep: boolean) => {
    if (!keep) setSelMarkup(null);
    markupAction.mutateAsync({ action: "keepMarkup", sheetId: sheet.ItemId, markupId: m.ItemId, revisionIndex: R, keep })
      .then(() => toast(keep ? fmt(t("drw.mk.kept"), { label: viewed?.revisionLabel ?? "" }) : t("drw.mk.ended")))
      .catch(mkFail);
  };
  const pickTool = (kind: MarkupKind) => {
    setTool((v) => (v === kind ? null : kind));
    setShowMarkups(true);
    setAddMode(false);
    setDraft(null);
    setSelPin(null);
    setMoving(undefined);
    setSelMarkup(null);
    setTextAt(null);
  };

  // A bell link to a markup (?markup=<id>) while this sheet is already open: select it and zoom to it.
  const markupLink = useRef(query().get("markup"));
  useEffect(() => {
    const id = query().get("markup");
    if (!id || id === markupLink.current) return;
    markupLink.current = id;
    const mk = data.markups?.find((m) => m.ItemId === id);
    if (!mk) { toast(t("drw.mk.notFound"), "warn"); return; }
    setShowMarkups(true);
    selectMarkup(id);
    const a = markupAnchor(mk, PAPER_W, paperH);
    focusOn(a.x, (a.y + a.y2) / 2);
  });

  // ----- popover anchor -----
  const selected = shown.find((p) => p.ItemId === selPin) ?? onThis.find((p) => p.ItemId === selPin);
  const anchor: { x: number; y: number; y2?: number; x1?: number; x2?: number } | null = selected ? { x: selected.x, y: selected.y } : draft
    ?? (selMk ? markupAnchor(selMk, PAPER_W, paperH) : textAt ?? (calLine ? markupAnchor({ kind: "distance", points: calLine }, PAPER_W, paperH)
      : pickedLink ? { x: pickedLink.x + pickedLink.w / 2, y: pickedLink.y, y2: pickedLink.y + pickedLink.h, x1: pickedLink.x, x2: pickedLink.x + pickedLink.w }
      : newLinkBox ? markupAnchor({ kind: "box", points: newLinkBox }, PAPER_W, paperH) : null));
  let popStyle: CSSProperties | undefined;
  if (anchor) {
    const ax = view.tx + anchor.x * PAPER_W * view.s;
    const ay = view.ty + anchor.y * paperH * view.s;
    // A markup: the menu goes below its bottom edge, or above its top, so it doesn't cover it.
    const by = anchor.y2 !== undefined ? view.ty + anchor.y2 * paperH * view.s : ay;
    const rightOf = anchor.x2 !== undefined ? view.tx + anchor.x2 * PAPER_W * view.s : ax;
    const leftOf = anchor.x1 !== undefined ? view.tx + anchor.x1 * PAPER_W * view.s : ax;
    const popW = size.w < 520 ? 250 : 300;
    const left = Math.max(8, Math.min(size.w - popW - 8, ax - popW / 2));
    // Below the pin when it fits, else above it, else beside it (left or right) so it never covers the pin.
    const popH = popMeasured || (selected ? 230 : 250);
    const beside = rightOf + 24 + popW <= size.w - 8 ? rightOf + 24 : Math.max(8, leftOf - 24 - popW);
    popStyle = by + 10 + popH <= size.h - 8 ? { left, top: by + 10 }
      : ay - 40 - popH >= 8 ? { left, bottom: size.h - ay + 40 }
      : { left: beside, top: Math.max(8, Math.min(size.h - popH - 8, ay - popH / 2)) };
  }
  // After each render, read the menu's full height so the placement above uses it instead of a guess.
  useLayoutEffect(() => {
    const h = popRef.current?.scrollHeight ?? 0;
    if (Math.abs(h - popMeasured) > 2) setPopMeasured(h);
  });

  const pinExisting = () => {
    if (!draft || !current || !linkWhat) return;
    const [kind, id] = linkWhat.split(":") as ["rfi" | "punchItem", string];
    const rfi = kind === "rfi" ? data.rfis.find((r) => r.ItemId === id) : undefined;
    const item = kind === "punchItem" ? data.punchItems?.find((i) => i.ItemId === id) : undefined;
    const rec = rfi ? { number: rfi.number, title: rfi.subject, status: rfi.status } : item ? { number: item.number, title: item.title, status: item.status } : undefined;
    if (!rec) return;
    const temp: SheetPin = {
      ItemId: `temp-${Date.now().toString(36)}`, sheetId: sheet.ItemId, x: draft.x, y: draft.y, fromRevisionIndex: current.revisionIndex, toRevisionIndex: 0, version: 0,
      type: kind, recordId: id, ...rec, closed: rec.status === "closed", dueDate: "", ballInCourtName: "", companyName: item?.companyName,
      createdByName: "", createdAt: new Date().toISOString(), canMove: false, canRemove: false
    };
    setDraft(null);
    setAddMode(false);
    action.mutateAsync({ action: "pin", sheetId: sheet.ItemId, revisionIndex: current.revisionIndex, x: temp.x, y: temp.y, recordType: kind, recordId: id, temp })
      .then(() => toast(fmt(t("drw.v.pinned"), { number: rec.number, sheet: sheet.sheetNumber })))
      .catch((error) => toast(errorText(t, error), "warn"));
  };

  // New punch item here: the pin shows at once while the item saves in the background.
  const punchSaving = (at: { x: number; y: number }, saving: Promise<unknown>, title: string) => {
    if (!current) return;
    showSavingPin(queryClient, projectId, {
      ItemId: `saving-${Date.now().toString(36)}`, sheetId: sheet.ItemId, x: at.x, y: at.y, fromRevisionIndex: current.revisionIndex, toRevisionIndex: 0, version: 0,
      type: "punchItem", recordId: "", number: "", title, status: "open", closed: false, dueDate: "", ballInCourtName: "", createdByName: "",
      createdAt: new Date().toISOString(), canMove: false, canRemove: false
    });
    setTab("pins");
    void saving.then(() => undefined, () => undefined).then(() => refreshDrawings(queryClient, projectId, [sheet.ItemId]));
  };

  const removePin = (pin: SheetPin) => {
    setSelPin(null);
    setConfirmRemove(false);
    action.mutateAsync({ action: "removePin", sheetId: sheet.ItemId, pinId: pin.ItemId })
      .then(() => toast(fmt(t("drw.v.unpinned"), { number: nameOf(t, pin) })))
      .catch((error) => toast(errorText(t, error), "warn"));
  };

  const download = (r?: Revision) => {
    if (!r?.pdfUrl) return;
    void saveUrlAs(r.pdfUrl, `${sheet.sheetNumber}_rev${r.revisionLabel}.pdf`).catch(() => toast(t("drw.v.downloadFailed"), "warn"));
  };

  // RFI form (New RFI here) needs the projects workspace.
  const rfiCtx = useMemo(() => {
    if (!ws || !project) return undefined;
    const team = ws.team.filter((r) => r.projectId === project.ItemId && r.status === "active");
    return makeRfiCtx({ t, ws, project, team, myUserId, myRole, today: todayIso(), toast, onNavigate });
  }, [ws, project, myUserId, myRole, t, toast, onNavigate]);

  const pinReason = !can.pin
    ? data.archived ? t("drw.archived") : t("drw.v.pinWho")
    : !isCurrent ? t("drw.v.pinCurrentOnly") : "";

  const revOptions = revisions.map((r) => ({
    value: String(r.revisionIndex),
    label: `${fmt(t("drw.rev"), { label: r.revisionLabel })} · ${fmtShortDate(r.issuedDate)}${r.status === "current" ? ` (${t("drw.current")})` : r.status === "void" ? ` (${t("drw.void")})` : r.status === "pending" ? ` (${t("drw.pending")})` : r.status === "rejected" ? ` (${t("drw.rejected")})` : ""}`
  }));
  // ----- scale (F3) -----
  const finishPoly = () => {
    const d = mkDraftRef.current;
    setDraftShape(null);
    setHoverPt(null);
    if (!d) return;
    const points = tidyPoly(d.points);
    if (drawnEnough({ ...d, points })) addMarkup(d.kind, points);
    else toast(t(d.kind === "area" ? "drw.ms.areaNeeds" : "drw.ms.pathNeeds"), "warn");
  };
  const finishRef = useRef(finishPoly);
  finishRef.current = finishPoly;
  const undoPoint = () => {
    const d = mkDraftRef.current;
    if (d) setDraftShape(d.points.length > 2 ? { ...d, points: d.points.slice(0, -2) } : null);
  };
  const saveScale = (sc: SheetScale) => {
    if (!viewed) return;
    setScaleOpen(false);
    setCalLine(null);
    if (!can.setScale) {
      writeLocalScale(viewed.ItemId, sc);
      setLocalTick((n) => n + 1);
      toast(fmt(t("drw.sc.savedLocal"), { label: sc.label || t("drw.sc.calibrated") }));
      return;
    }
    scaleAction.mutateAsync({ sheetId: sheet.ItemId, revisionId: viewed.ItemId, widthMetres: sc.widthMetres, label: sc.label, source: sc.source })
      .then(() => toast(fmt(t("drw.sc.saved"), { label: sc.label || t("drw.sc.calibrated"), rev: viewed.revisionLabel })))
      .catch(mkFail);
  };
  const clearScale = () => {
    if (!viewed) return;
    setScaleOpen(false);
    if (!can.setScale || localScale) {
      writeLocalScale(viewed.ItemId, undefined);
      setLocalTick((n) => n + 1);
      return;
    }
    scaleAction.mutateAsync({ sheetId: sheet.ItemId, revisionId: viewed.ItemId, widthMetres: 0 }).then(() => toast(t("drw.sc.cleared"))).catch(mkFail);
  };
  const calMetres = Number(calLen.replace(",", "."));
  const calWidth = calLine && calMetres > 0 ? calibratedWidth(calLine, pageAspect, calMetres) : 0;
  const startCalibrating = () => {
    setScaleOpen(false);
    setTool(null);
    setSelMarkup(null);
    setSelPin(null);
    setDraft(null);
    setTextAt(null);
    setCalLine(null);
    setCalibrating(true);
  };

  const viewRev = (index: number) => {
    setRevIndex(index === current?.revisionIndex ? undefined : index);
    setCalibrating(false);
    setCalLine(null);
    setLinkEdit(false);
    setDraft(null);
    setAddMode(false);
    setMoving(undefined);
    setSelPin(null);
    setTool(null);
    setSelMarkup(null);
    setTextAt(null);
  };

  const sideNote = myRole === "project-manager" || myRole === "document-controller"
    ? t("drw.v.roleManager")
    : can.upload ? t("drw.v.roleDesigner") : can.pin ? t("drw.v.rolePinner") : t("drw.v.roleViewer");

  const qrWords: LabelWords = { rev: t("drw.qr.rev"), scan: t("drw.qr.scan"), printed: t("drw.qr.printed") };
  const qrLabelOf = (r: Revision): LabelData => ({
    projectId, sheetId: sheet.ItemId, revisionId: r.ItemId, number: sheet.sheetNumber, title: sheet.title,
    revLabel: r.revisionLabel, issued: fmtDate(r.issuedDate), project: project ? `${project.number ? `${project.number} · ` : ""}${project.name}` : ""
  });

  const runExport = async (o: ExportChoice) => {
    const r = viewed;
    if (!r?.pdfUrl) return;
    setExporting(true);
    try {
      const [lib, source, brand] = await Promise.all([import("pdf-lib"), fetchBytes(r.pdfUrl, () => undefined), brandFor(projectId)]);
      const mks = markupsHere.filter((m) => (m.shared ? o.shared : o.mine));
      const pins = o.pins ? shown : [];
      const overlay = mks.length || pins.length
        ? await overlayPng({
          W: PAPER_W, H: paperH, markups: mks, measure, carried,
          pins: pins.map((p) => ({ x: p.x, y: p.y, color: (isPunch(p) && p.tradeColour) || PIN_COLOR[p.type], label: isPhoto(p) ? "" : digitsOf(p.number), faded: p.closed }))
        })
        : undefined;
      const name = userDisplayName(me.data?.data) || t("drw.ex.title");
      const when = new Date().toLocaleString(uiLocale(), { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
      const pinRows: ExportRow[] = pins.map((p) => ({
        mark: labelOf(t, p), colour: (isPunch(p) && p.tradeColour) || PIN_COLOR[p.type],
        kind: isPhoto(p) ? t("drw.photo.label") : t(isPunch(p) ? "drw.ex.kind.punchItem" : "drw.ex.kind.rfi"),
        title: p.title || "", status: statusOf(t, p)
      }));
      const noteRows: ExportRow[] = mks.filter((m) => m.text || measure(m.kind, m.points)).map((m) => ({
        mark: t(`drw.mk.kind.${m.kind}` as never), colour: MARKUP_COLORS[m.color] ?? MARKUP_COLORS.red,
        kind: t(m.shared ? "drw.mk.shared" : "drw.mk.private"),
        title: [measure(m.kind, m.points), m.text].filter(Boolean).join(" · "), status: m.createdByName || ""
      }));
      const bytes = await buildSheetPdf(lib, {
        source, overlay,
        qr: qrPath(qrcode, scanUrl({ projectId, sheetId: sheet.ItemId, revisionId: r.ItemId })),
        sheet: { number: sheet.sheetNumber, title: sheet.title },
        revLine: fmt(t("drw.qr.rev"), { label: r.revisionLabel, date: fmtDate(r.issuedDate) }),
        state: r.status === "current" || !current ? { text: t("drw.ex.current"), warn: false }
          : { text: fmt(t("drw.ex.superseded"), { current: current.revisionLabel, date: fmtDate(current.issuedDate) }), warn: true },
        byLine: [project ? `${project.number ? `${project.number} · ` : ""}${project.name}` : "", fmt(t("drw.ex.exportedBy"), { when, name })].filter(Boolean).join(" · "),
        contents: `${fmt(t(pins.length === 1 ? "drw.ex.pinOne" : "drw.ex.pins_"), { count: pins.length })} · ${fmt(t(mks.length === 1 ? "drw.ex.markupOne" : "drw.ex.markups_"), { count: mks.length })}`,
        scanHint: t("drw.qr.scan"),
        list: o.list ? { heading: t("drw.ex.listHeading"), columns: [t("drw.ex.col.mark"), t("drw.ex.col.kind"), t("drw.ex.col.title"), t("drw.ex.col.status")], pins: pinRows, notesHeading: t("drw.ex.notesHeading"), notes: noteRows } : undefined,
        title: `${sheet.sheetNumber} Rev ${r.revisionLabel} · ${sheet.title}`, author: name,
        brand
      });
      const file = `${sheet.sheetNumber}_Rev${r.revisionLabel}_${todayIso()}.pdf`.replace(/[\\/:*?"<>|\s]+/g, "_");
      const href = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/pdf" }));
      const a = Object.assign(document.createElement("a"), { href, download: file });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
      setExportOpen(false);
      toast(fmt(t("drw.ex.done"), { name: file }));
    } catch (error) {
      console.error("Sheet export failed", error);
      toast(t("drw.ex.failed"), "warn");
    } finally {
      setExporting(false);
    }
  };

  const fromId = cameFrom.current;
  const fromSheet = fromId && fromId !== sheet.ItemId ? titleOf(fromId) : undefined;

  return (
    <div className="m-drw-page">
      <div className="m-drw-viewer-head">
        <button type="button" className="m-link m-small" onClick={() => onNavigate("/drawings")}><ArrowLeft size={14} style={{ display: "inline", verticalAlign: -2 }} /> {t("drw.title")}</button>
        {fromSheet ? (
          <button type="button" className="m-drw-back-chip" onClick={() => onNavigate(`/drawings/${encodeURIComponent(fromSheet.id)}?project=${encodeURIComponent(projectId)}`)} title={fromSheet.title}>
            <ArrowLeft size={13} /> {fmt(t("drw.ln.back"), { number: fromSheet.number })}
          </button>
        ) : null}
        <h1><span className="m-mono">{sheet.sheetNumber}</span> · {sheet.title}</h1>
        <Badge tone="gray">{sheet.discipline}</Badge>
        <Badge tone="blue">{sheet.setName || DEFAULT_SET}</Badge>
        {viewed ? <StatusBadge status={viewed.status} t={t} /> : null}
        <span className="m-drw-spacer" />
        <span style={{ minWidth: 200 }}><Select value={String(R)} onChange={(v) => viewRev(Number(v))} options={revOptions} /></span>
        <Button variant="secondary" small icon={<QrIcon size={14} />} onClick={() => setQrOpen(true)} title={t("drw.qr.buttonHint")}
          disabled={!viewed || (viewed.status !== "current" && viewed.status !== "superseded")}>{t("drw.qr.button")}</Button>
        <Button variant="secondary" small icon={<FileDown size={14} />} onClick={() => setExportOpen(true)} title={t("drw.ex.buttonHint")} disabled={!viewed?.pdfUrl}>{t("drw.ex.button")}</Button>
        <Button variant="secondary" small icon={<Download size={14} />} onClick={() => download(viewed)} disabled={!viewed?.pdfUrl}>PDF</Button>
        {can.upload ? <Button small icon={<Upload size={14} />} onClick={() => setUploadOpen(true)}>{t("drw.v.newRevision")}</Button> : null}
      </div>

      {scan && scanShown && (isCurrent || scan.kind === "unknown") ? (
        <div className={`m-drw-scan is-${scan.kind}`} role={scan.kind === "current" ? "status" : "alert"}>
          {scan.kind === "current" ? <CheckCircle2 size={18} /> : <AlertTriangle size={18} />}
          <span>
            {scan.kind === "current" ? fmt(t("drw.qr.upToDate"), { label: scan.printed.revisionLabel })
              : scan.kind === "old" ? fmt(t("drw.qr.outOfDate"), { printed: scan.printed.revisionLabel, current: scan.current.revisionLabel, date: fmtDate(scan.current.issuedDate) })
              : scan.kind === "void" ? `${fmt(t("drw.qr.voided"), { printed: scan.printed.revisionLabel })}${scan.current ? ` ${fmt(t("drw.qr.voidedCurrent"), { current: scan.current.revisionLabel })}` : ""}`
              : t("drw.qr.unknown")}
          </span>
          {scan.kind === "old" && data.impact ? <button type="button" onClick={() => setTab("changes")}>{t("drw.qr.whatChanged")}</button> : null}
          {scan.kind === "old" ? <button type="button" onClick={() => viewRev(scan.printed.revisionIndex)}>{fmt(t("drw.qr.viewPrint"), { label: scan.printed.revisionLabel })}</button> : null}
          <button type="button" className="m-drw-scan-x" onClick={() => setScanShown(false)} aria-label={t("drw.qr.dismiss")} title={t("drw.qr.dismiss")}><X size={15} /></button>
        </div>
      ) : null}
      {viewed && viewed.status === "superseded" && current ? (
        <div className="m-drw-banner" role="alert">
          <span>{fmt(t("drw.v.banner"), { current: current.revisionLabel, date: fmtDate(current.issuedDate), viewing: viewed.revisionLabel })}</span>
          <button type="button" onClick={() => viewRev(current.revisionIndex)}>{fmt(t("drw.v.openCurrent"), { label: current.revisionLabel })}</button>
        </div>
      ) : null}
      {proposal && !onProposalRev ? (
        <div className="m-drw-proposal" role="status">
          <span>{fmt(t(current ? "drw.p.banner" : "drw.p.bannerNew"), { name: proposal.uploadedByName || t("drw.p.aDesigner"), label: proposal.revisionLabel })}</span>
          <button type="button" onClick={() => viewRev(proposal.revisionIndex)}>{fmt(t("drw.p.view"), { label: proposal.revisionLabel })}</button>
        </div>
      ) : null}
      {proposal && onProposalRev ? (
        <div className="m-drw-proposal" role="status">
          <span className="m-stack-v" style={{ gap: 2 }}>
            <span>{fmt(t(current ? "drw.p.viewing" : "drw.p.viewingNew"), { name: proposal.uploadedByName || t("drw.p.aDesigner"), label: proposal.revisionLabel, current: current?.revisionLabel ?? "" })}</span>
            <span className="m-small" style={{ fontWeight: 500 }}>
              {proposal.outOfDate ? t("drw.p.outOfDate")
                : proposal.decideOn ? fmt(t("drw.p.onRfiNumber"), { number: proposal.decideOn.number || "RFI" })
                : proposal.state === "compared" ? fmt(t(proposal.areas.length === 1 ? "drw.p.changesOne" : "drw.p.changes"), { count: proposal.areas.length, label: proposal.previousLabel })
                : comparingProposal || proposal.state === "pending" ? t("drw.p.comparing")
                : proposal.state === "first" ? t("drw.p.first")
                : proposal.state === "redrawn" ? fmt(t("drw.p.redrawn"), { label: proposal.previousLabel })
                : proposal.state === "notComparable" ? t("drw.p.otherSize")
                : t("drw.p.notCompared")}
              {proposal.canDecide || proposal.decideOn ? "" : ` ${t("drw.p.whoDecides")}`}
            </span>
          </span>
          {proposal.decideOn ? (
            <span className="m-row" style={{ marginLeft: "auto" }}>
              <button type="button" className="m-drw-proposal-yes" onClick={() => onNavigate(`/rfis/${encodeURIComponent(proposal.decideOn!.ItemId)}`)}>
                {fmt(t("drw.p.openRfi"), { number: proposal.decideOn.number || "RFI" })}
              </button>
            </span>
          ) : proposal.canDecide ? (
            <span className="m-row" style={{ marginLeft: "auto" }}>
              <button type="button" onClick={() => setDeciding("reject")}>{t("drw.p.reject")}</button>
              <button type="button" className="m-drw-proposal-yes" onClick={() => setDeciding("approve")} disabled={proposal.outOfDate}>{t("drw.p.approve")}</button>
            </span>
          ) : null}
        </div>
      ) : null}
      {viewed?.status === "rejected" ? (
        <div className="m-drw-banner" role="alert">
          <span>{fmt(t("drw.p.rejectedBanner"), { label: viewed.revisionLabel, name: viewed.reviewedByName || "—", reason: viewed.rejectReason || "—" })}</span>
          {current ? <button type="button" onClick={() => viewRev(current.revisionIndex)}>{fmt(t("drw.v.openCurrent"), { label: current.revisionLabel })}</button> : null}
        </div>
      ) : null}
      {viewed?.status === "void" ? (
        <div className="m-drw-banner" role="alert">
          <span>{fmt(t("drw.v.voidBanner"), { label: viewed.revisionLabel, reason: viewed.voidReason || "—" })}</span>
          {current ? <button type="button" onClick={() => viewRev(current.revisionIndex)}>{fmt(t("drw.v.openCurrent"), { label: current.revisionLabel })}</button> : null}
        </div>
      ) : null}

      <div className="m-drw-viewer">
        <div className="m-drw-main">
          <div className="m-drw-toolbar">
            <button type="button" className="m-drw-tool" onClick={() => zoomCenter(1 / 1.25)} aria-label={t("drw.v.zoomOut")}><ZoomOut size={16} /></button>
            <span className="m-drw-zoom">{Math.round(view.s * 100)} %</span>
            <button type="button" className="m-drw-tool" onClick={() => zoomCenter(1.25)} aria-label={t("drw.v.zoomIn")}><ZoomIn size={16} /></button>
            <button type="button" className="m-drw-tool" onClick={fit}><Maximize2 size={15} /> {t("drw.v.fit")}</button>
            <button
              type="button"
              className={cx("m-drw-tool", addMode && "m-drw-tool-on")}
              disabled={Boolean(pinReason)}
              title={pinReason || t("drw.v.addPinHint")}
              onClick={() => { setAddMode((v) => !v); setDraft(null); setSelPin(null); setMoving(undefined); }}
            ><MapPin size={15} /> {addMode ? t("drw.v.tapSheet") : t("drw.v.addPin")}</button>
            <button type="button" className="m-drw-tool" disabled title={t("drw.v.compareHint")}><Columns2 size={15} /> {t("drw.v.compare")} <ReleaseTag release="R2" /></button>
            <span className="m-drw-markup" title={markupReason || t("drw.mk.hint")}>
              {MARKUP_TOOLS.map(([kind, Icon, key]) => (
                <button key={kind} type="button" className={cx("m-drw-tool", tool === kind && "m-drw-tool-on")} disabled={Boolean(markupReason)} aria-label={t(key)} title={markupReason || t(key)} aria-pressed={tool === kind} onClick={() => pickTool(kind)}>
                  <Icon size={15} />
                </button>
              ))}
              {MARKUP_COLOR_LIST.map((c) => (
                <button key={c} type="button" className={cx("m-mk-swatch", penColor === c && "is-on")} disabled={Boolean(markupReason)} aria-pressed={penColor === c}
                  aria-label={fmt(t("drw.tool.colour"), { name: t(`drw.colour.${c}`) })} title={fmt(t("drw.tool.colour"), { name: t(`drw.colour.${c}`) })} onClick={() => setPenColor(c)}>
                  <span style={{ background: MARKUP_COLORS[c] }} />
                </button>
              ))}
              {can.shareMarkup ? (
                <button type="button" className={cx("m-drw-tool", shareNew && "m-drw-tool-on")} disabled={Boolean(markupReason)} aria-pressed={shareNew} title={t(shareNew ? "drw.mk.newShared" : "drw.mk.newPrivate")} onClick={() => setShareNew((v) => !v)}>
                  {shareNew ? <Users size={13} /> : <Lock size={13} />} {t(shareNew ? "drw.mk.shared" : "drw.mk.private")}
                </button>
              ) : can.markup ? <span className="m-drw-tool m-mk-static" title={t("drw.mk.privateOnly")}><Lock size={13} /> {t("drw.mk.private")}</span> : null}
              <button type="button" className="m-drw-tool" aria-pressed={!showMarkups} title={fmt(t(showMarkups ? "drw.mk.hide" : "drw.mk.show"), { count: markupsHere.length })}
                onClick={() => { setShowMarkups((v) => !v); setSelMarkup(null); setTool(null); }}>
                {showMarkups ? <Eye size={15} /> : <EyeOff size={15} />} {markupsHere.length}
              </button>
            </span>
            <span className="m-drw-markup" title={t("drw.ms.hint")}>
              {MEASURE_TOOLS.map(([kind, Icon, key]) => (
                <button key={kind} type="button" className={cx("m-drw-tool", tool === kind && "m-drw-tool-on")} disabled={Boolean(markupReason)} aria-label={t(key)} title={markupReason || t(key)} aria-pressed={tool === kind}
                  onClick={() => { pickTool(kind); setDraftShape(null); setHoverPt(null); setCalibrating(false); setCalLine(null); }}>
                  <Icon size={15} />
                </button>
              ))}
              <button type="button" className={cx("m-drw-tool", (scaleOpen || calibrating) && "m-drw-tool-on")} disabled={!viewed || viewed.status === "void"} onClick={() => setScaleOpen(true)}
                title={effScale ? fmt(t(effScale.local ? "drw.sc.btnLocal" : "drw.sc.btn"), { label: effScale.label || t("drw.sc.calibrated") }) : t("drw.sc.set")}>
                {effScale ? (effScale.label || t("drw.sc.calibratedShort")) : t("drw.sc.set")}
              </button>
            </span>
            <button type="button" className={cx("m-drw-tool", findOpen && "m-drw-tool-on")} aria-pressed={findOpen} title={t("drw.find.onSheet")}
              onClick={() => { setFindOpen((v) => !v); setTool(null); }}>
              <SearchIcon size={15} />
            </button>
            {editsLinks ? (
              <button type="button" className={cx("m-drw-tool", linkEdit && "m-drw-tool-on")} aria-pressed={linkEdit} title={t("drw.ln.editHint")}
                onClick={() => { setLinkEdit((v) => !v); setTool(null); setPickedLink(null); setNewLinkBox(null); setAddingLink(false); }}>
                <Link2 size={15} /> {t("drw.ln.links")} {links.filter((l) => !l.hidden).length}
              </button>
            ) : links.length ? <span className="m-drw-tool m-mk-static" title={t("drw.ln.tapHint")}><Link2 size={14} /> {links.length}</span> : null}
            <span className="m-drw-spacer" />
            <button type="button" className="m-drw-tool" disabled title={t("drw.v.offlineHint")}><WifiOff size={15} /> {t("drw.v.offline")} <ReleaseTag release="R3" /></button>
          </div>

          <div
            ref={canvasRef}
            className={cx("m-drw-canvas", (addMode || moving || placePhoto || calibrating || addingLink || (tool && !markupReason)) && "m-drw-adding", hoverLink && "m-drw-on-link")}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={(e) => { ptrs.current.delete(e.pointerId); if (drawingRef.current === e.pointerId) { drawingRef.current = null; setDraftShape(null); } }}
            onDoubleClick={(e) => { if (isPoly(tool) && mkDraftRef.current) { finishPoly(); return; } if (tool || calibrating) return; const r = e.currentTarget.getBoundingClientRect(); zoomAt(e.clientX - r.left, e.clientY - r.top, 1.6); }}
          >
            <div ref={stageRef} className="m-drw-stage" style={{ width: PAPER_W, height: paperH, transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.s})` }}>
              {viewed?.pdfUrl ? <PdfSheet key={viewed.ItemId} url={viewed.pdfUrl} paperW={PAPER_W} paperH={paperH} scale={view.s} t={t} onText={onPageText} /> : (
                <div className="m-drw-sheet-wait" style={{ width: PAPER_W, height: paperH }}><Ban size={30} /><span>{t(viewed?.status === "void" ? "drw.v.voidNoPdf" : "drw.v.noPdf")}</span></div>
              )}
              {clouds.map((a, i) => (
                <span key={`cloud-${i}`} className="m-drw-cloud" style={{ left: a.x * PAPER_W, top: a.y * paperH, width: a.w * PAPER_W, height: a.h * paperH, borderWidth: Math.max(2, 2.5 / view.s) }}>
                  <b style={{ transform: `scale(${1 / view.s})` }}>{i + 1}</b>
                </span>
              ))}
              {found7.length ? (
                <div className="m-drw-finds" aria-hidden>
                  {found7.map((m, i) => (
                    <span key={i} className={cx("m-drw-found", i === findAt && "is-current")}
                      style={{ left: m.x * PAPER_W - 2, top: m.y * paperH - 2, width: m.w * PAPER_W + 4, height: m.h * paperH + 4 }} />
                  ))}
                </div>
              ) : null}
              <div className={cx("m-drw-links", linkEdit && "is-editing")} aria-label={t("drw.ln.links")}>
                {links.map((l) => {
                  const target = titleOf(l.to);
                  const pad = 3;
                  return (
                    <button key={l.key} type="button" tabIndex={0}
                      className={cx("m-drw-link", l.manual && "is-manual", l.hidden && "is-hidden", (hoverLink === l.key || pickedLink?.key === l.key) && "is-on")}
                      style={{ left: l.x * PAPER_W - pad, top: l.y * paperH - pad, width: l.w * PAPER_W + 2 * pad, height: l.h * paperH + 2 * pad }}
                      aria-label={fmt(t("drw.ln.open"), { number: target?.number ?? l.number })}
                      onClick={() => (linkEdit ? setPickedLink(l) : openLink(l))} />
                  );
                })}
              </div>
              <MarkupLayer
                markups={markupsShown}
                draft={newLinkBox ? { kind: "box", color: "blue", points: newLinkBox } : calLine ? { kind: "distance", color: "blue", points: calLine } : mkDraft && hoverPt && isPoly(mkDraft.kind) ? { ...mkDraft, points: [...mkDraft.points, hoverPt.x, hoverPt.y] } : mkDraft}
                W={PAPER_W} H={paperH} scale={view.s} selectedId={selMarkup} carried={carried} drawing={Boolean(tool) || calibrating}
                toPage={toPage} onSelect={selectMarkup} onMoved={(m, points) => editMarkup(m, { points })} measure={measure} />
              {shown.map((p) => (
                <PinMarker key={p.ItemId} pin={p} scale={view.s} paperW={PAPER_W} paperH={paperH} warn={outOfPlace(p) || toCheckIds.has(p.ItemId)} selected={p.ItemId === selPin}
                  onSelect={() => { setDraft(null); setConfirmRemove(false); setSelMarkup(null); setTextAt(null); setSelPin(p.ItemId); setTab("pins"); }} />
              ))}
              {draft ? (
                <span className="m-drw-pin m-drw-pin-rfi" style={{ left: draft.x * PAPER_W, top: draft.y * paperH, transform: `translate(-50%, -100%) scale(${1 / view.s})`, opacity: 0.75 }}>
                  <svg width={28} height={34} viewBox="0 0 28 34"><path d="M14 33 C14 33 2 20 2 12 A12 12 0 0 1 26 12 C26 20 14 33 14 33 Z" fill="currentColor" stroke="#fff" strokeWidth={2} strokeDasharray="3 2" /></svg>
                  <b>+</b>
                </span>
              ) : null}
            </div>
            {addMode && !draft ? <div className="m-drw-hint">{t("drw.v.tapHint")}</div> : null}
            {moving ? <div className="m-drw-hint">{t("drw.v.moveHint")}</div> : null}
            {tool && !isPoly(tool) && !markupReason && !mkDraft && !textAt ? (
              <div className="m-drw-hint">{t(tool === "text" ? "drw.mk.textHint" : tool === "distance" ? "drw.ms.distanceHint" : "drw.mk.drawHint")}{isMeasure(tool) && !effScale ? ` ${t("drw.ms.noScaleHint")}` : ""}</div>
            ) : null}
            {isPoly(tool) && !markupReason ? (
              <div className="m-drw-hint m-drw-hint-photo" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
                <span>{mkDraft ? fmt(t("drw.ms.points"), { count: mkDraft.points.length / 2 }) : t(tool === "area" ? "drw.ms.areaHint" : "drw.ms.pathHint")}{!effScale ? ` ${t("drw.ms.noScaleHint")}` : ""}</span>
                {mkDraft ? <button type="button" className="m-link m-small" onClick={undoPoint}><Undo2 size={12} style={{ display: "inline", verticalAlign: -2 }} /> {t("drw.ms.undo")}</button> : null}
                {mkDraft ? <button type="button" className="m-link m-small" onClick={finishPoly}>{t("drw.ms.finish")}</button> : null}
              </div>
            ) : null}
            {findOpen && !tool && !calibrating && !addingLink && !linkEdit ? (
              <div className="m-drw-findbar" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
                <SearchIcon size={14} />
                <input className="m-drw-findbar-input" value={findQ} autoFocus={!cameFind.current} placeholder={t("drw.find.placeholder")} aria-label={t("drw.find.onSheet")}
                  onChange={(e) => setFindQ(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); goFind(e.shiftKey ? findAt - 1 : findStepped.current ? findAt + 1 : findAt); } if (e.key === "Escape") setFindOpen(false); }} />
                <span className="m-small">{findQ.trim().length < 2 ? "" : !wordsRead ? t("drw.find.readingSheet") : found7.length ? fmt(t("drw.find.place"), { at: findAt + 1, count: found7.length }) : pageWords.length ? t("drw.find.notHere") : t("drw.find.noText")}</span>
                {found7.length > 1 ? <button type="button" className="m-link m-small" aria-label={t("drw.find.next")} onClick={() => goFind(findAt + 1)}><ChevronDown size={14} /></button> : null}
                <button type="button" className="m-link m-small" aria-label={t("common.close")} onClick={() => setFindOpen(false)}><X size={14} /></button>
              </div>
            ) : null}
            {calibrating ? <div className="m-drw-hint">{t("drw.sc.calHint")}</div> : null}
            {addingLink ? <div className="m-drw-hint">{t("drw.ln.drawHint")}</div> : linkEdit && !tool && !newLinkBox && !pickedLink ? (
              <div className="m-drw-hint m-drw-hint-photo" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
                <span>{found.length || linkEdits.add.length ? t("drw.ln.editing") : pageWords.length ? t("drw.ln.noneFound") : t("drw.ln.noText")}</span>
                <button type="button" className="m-link m-small" onClick={() => { setAddingLink(true); setPickedLink(null); }}>{t("drw.ln.add")}</button>
                <button type="button" className="m-link m-small" onClick={() => setLinkEdit(false)}>{t("drw.ln.done")}</button>
              </div>
            ) : null}
            {placePhoto ? (
              <div className="m-drw-hint m-drw-hint-photo" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
                <Camera size={15} />
                <span>{!can.pin ? t("drw.v.pinWho") : !isCurrent ? t("drw.v.pinCurrentOnly") : t("drw.photo.tapHint")}</span>
                <button type="button" className="m-link m-small" onClick={() => setPlacePhoto(null)}>{t("common.cancel")}</button>
              </div>
            ) : null}
            <div className="m-drw-legend">
              <Badge tone="blue">{rfiCount === 1 ? t("drw.v.rfiPin1") : fmt(t("drw.v.rfiPins"), { count: rfiCount })}</Badge>
              <Badge tone="amber">{punchCount === 1 ? t("drw.v.punchPin1") : fmt(t("drw.v.punchPins"), { count: punchCount })}</Badge>
              {photoCount ? <Badge tone="teal">{photoCount === 1 ? t("drw.photo.pin1") : fmt(t("drw.photo.pins"), { count: photoCount })}</Badge> : null}
              {data.hiddenPins ? <Badge tone="gray">{fmt(t("drw.v.hiddenBadge"), { count: data.hiddenPins })}</Badge> : null}
              {toCheckIds.size ? <button type="button" className="m-drw-legend-btn" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onClick={() => setTab("changes")}><Badge tone="red">{fmt(t("drw.v.toCheckBadge"), { count: toCheckIds.size })}</Badge></button> : null}
            </div>
            {anchor && popStyle ? (
              <div ref={popRef} className="m-drw-pop" style={popStyle}onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
                {selected && isPhoto(selected) ? (
                  <>
                    <div className="m-drw-pop-head">
                      <span className="m-row"><Camera size={16} color={PIN_COLOR.photo} /><b>{labelOf(t, selected)}</b></span>
                      <Badge tone="teal">{selected.logDate ? dayOf(selected.logDate) : selected.linkNumber}</Badge>
                    </div>
                    {selected.thumbUrl || selected.previewUrl ? (
                      <button type="button" className="m-drw-pop-photo" onClick={() => onNavigate(`/photos/${encodeURIComponent(selected.recordId)}`)} aria-label={t("drw.photo.open")}>
                        <img src={selected.previewUrl ?? selected.thumbUrl} alt={selected.title} />
                      </button>
                    ) : selected.saving ? null : <span className="m-muted m-small">{t("drw.photo.noImage")}</span>}
                    {selected.title ? <div className="m-strong">{selected.title}</div> : null}
                    <KeyValue items={[
                      [t("drw.photo.takenBy"), selected.takenByName ? `${selected.takenByName}${selected.takenAt ? ` · ${whenOf(selected.takenAt)}` : ""}` : <span className="m-muted">—</span>],
                      [t("drw.v.placedBy"), selected.createdByName ? `${selected.createdByName} · ${fmt(t("drw.rev"), { label: revisions.find((r) => r.revisionIndex === selected.fromRevisionIndex)?.revisionLabel ?? "?" })}` : <span className="m-muted">—</span>]
                    ]} />
                    {outOfPlace(selected) ? <Note tone="warn">{t("drw.v.misplacedOne")}</Note> : null}
                    {selected.saving ? <span className="m-small m-muted"><Loader2 className="spin" size={12} /> {t("drw.v.saving")}</span> : null}
                    {confirmRemove ? (
                      <div className="m-drw-pop-confirm">
                        <span className="m-small">{t("drw.photo.removeAsk")}</span>
                        <div className="m-row" style={{ justifyContent: "flex-end" }}>
                          <Button variant="ghost" small onClick={() => setConfirmRemove(false)}>{t("common.cancel")}</Button>
                          <Button variant="danger" small icon={<Trash size={13} />} onClick={() => removePin(selected)}>{t("drw.v.remove")}</Button>
                        </div>
                      </div>
                    ) : (
                      <div className="m-row m-row-wrap" style={{ justifyContent: "flex-end" }}>
                        {selected.canRemove && !selected.saving ? <Button variant="ghost" small icon={<Trash size={13} />} onClick={() => setConfirmRemove(true)}>{t("drw.v.remove")}</Button> : null}
                        {selected.canMove && isCurrent && !selected.saving && onRevision(selected, R) ? (
                          <Button variant="secondary" small icon={<Move size={13} />} onClick={() => { setMoving(selected.ItemId); setSelPin(null); }}>{t("drw.v.move")}</Button>
                        ) : null}
                        {selected.logDate && !selected.saving ? <Button variant="secondary" small onClick={() => onNavigate(`/daily-logs/${encodeURIComponent(selected.logDate!)}`)}>{t("drw.photo.openLog")}</Button>
                          : (selected.linkType === "rfi" || selected.linkType === "punchItem") && selected.linkId && !selected.saving
                            ? <Button variant="secondary" small onClick={() => onNavigate(`/${selected.linkType === "rfi" ? "rfis" : "punch"}/${encodeURIComponent(selected.linkId!)}`)}>{fmt(t("drw.photo.openRecord"), { number: selected.linkNumber ?? "" })}</Button>
                          : null}
                        {!selected.saving ? <Button small onClick={() => onNavigate(`/photos/${encodeURIComponent(selected.recordId)}`)}>{t("drw.photo.open")}</Button> : null}
                      </div>
                    )}
                  </>
                ) : selected ? (
                  <>
                    <div className="m-drw-pop-head">
                      <span className="m-row">{isPunch(selected) ? <ClipboardCheck size={16} color={selected.tradeColour || PIN_COLOR.punchItem} /> : <FileQuestion size={16} color={PIN_COLOR.rfi} />}<b>{labelOf(t, selected)}</b></span>
                      <Badge tone={toneOf(selected)}>{statusOf(t, selected)}</Badge>
                    </div>
                    <div className="m-strong">{selected.title}</div>
                    <KeyValue items={[
                      ...(isPunch(selected) ? [[t("drw.v.company"), selected.companyName || <span className="m-muted">—</span>] as [string, ReactNode]] : []),
                      ...(isPunch(selected) && selected.trade ? [[t("punch.trade"), <span key="tr" className="m-row" style={{ gap: 6 }}><span className="m-dot" style={{ background: selected.tradeColour || PIN_COLOR.punchItem }} />{selected.trade} · {selected.tradeName}</span>] as [string, ReactNode]] : []),
                      [t("drw.v.ball"), selected.ballInCourtName || <span className="m-muted">—</span>],
                      [t("drw.v.due"), selected.dueDate ? fmtDate(selected.dueDate) : <span className="m-muted">—</span>],
                      [t("drw.v.placedBy"), selected.createdByName ? `${selected.createdByName} · ${fmt(t("drw.rev"), { label: revisions.find((r) => r.revisionIndex === selected.fromRevisionIndex)?.revisionLabel ?? "?" })}` : <span className="m-muted">—</span>]
                    ]} />
                    {outOfPlace(selected) ? <Note tone="warn">{t("drw.v.misplacedOne")}</Note> : null}
                    {selected.saving ? <span className="m-small m-muted"><Loader2 className="spin" size={12} /> {t("drw.v.saving")}</span> : null}
                    {confirmRemove ? (
                      <div className="m-drw-pop-confirm">
                        <span className="m-small">{fmt(t("drw.v.removeAsk"), { number: selected.number })}</span>
                        <div className="m-row" style={{ justifyContent: "flex-end" }}>
                          <Button variant="ghost" small onClick={() => setConfirmRemove(false)}>{t("common.cancel")}</Button>
                          <Button variant="danger" small icon={<Trash size={13} />} onClick={() => removePin(selected)}>{t("drw.v.remove")}</Button>
                        </div>
                      </div>
                    ) : (
                      <div className="m-row m-row-wrap" style={{ justifyContent: "flex-end" }}>
                        {selected.canRemove && !selected.saving ? <Button variant="ghost" small icon={<Trash size={13} />} onClick={() => setConfirmRemove(true)}>{t("drw.v.remove")}</Button> : null}
                        {selected.canMove && isCurrent && !selected.saving && onRevision(selected, R) ? (
                          <Button variant="secondary" small icon={<Move size={13} />} onClick={() => { setMoving(selected.ItemId); setSelPin(null); }}>{t("drw.v.move")}</Button>
                        ) : null}
                        {selected.recordId ? (
                          <Button small onClick={() => onNavigate(isPunch(selected) ? `/punch/${selected.recordId}` : `/rfis/${selected.recordId}`)}>{t(isPunch(selected) ? "drw.v.openPunch" : "drw.v.openRfi")}</Button>
                        ) : null}
                      </div>
                    )}
                  </>
                ) : selMk ? (
                  <>
                    <div className="m-drw-pop-head">
                      <span className="m-row"><span className="m-mk-dot" style={{ background: MARKUP_COLORS[selMk.color] }} /><b>{t(`drw.mk.kind.${selMk.kind}`)}</b>{isMeasure(selMk.kind) ? <span className="m-strong">{measure(selMk.kind, selMk.points) || t("drw.ms.noScale")}</span> : null}</span>
                      <Badge tone={selMk.shared ? "blue" : "gray"}>{selMk.shared ? t("drw.mk.shared") : t("drw.mk.private")}</Badge>
                    </div>
                    <span className="m-small m-muted">{fmt(t("drw.mk.byOn"), { name: selMk.mine ? t("drw.mk.you") : selMk.createdByName, label: revLabelOf(selMk.fromRevisionIndex) })}</span>
                    {selMk.canEdit && !selMk.saving ? (
                      <>
                        <Field label={t(selMk.kind === "text" ? "drw.tool.text" : "drw.mk.note")}>
                          <textarea className="m-input" rows={2} maxLength={500} value={mkText} onChange={(e) => setMkText(e.target.value)} placeholder={t(selMk.kind === "text" ? "drw.mk.textPh" : "drw.mk.notePh")} />
                        </Field>
                        <span className="m-row" style={{ gap: 4 }}>
                          {MARKUP_COLOR_LIST.map((c) => (
                            <button key={c} type="button" className={cx("m-mk-swatch", selMk.color === c && "is-on")} aria-pressed={selMk.color === c} aria-label={fmt(t("drw.tool.colour"), { name: t(`drw.colour.${c}`) })}
                              onClick={() => { if (c !== selMk.color) editMarkup(selMk, { color: c }); }}>
                              <span style={{ background: MARKUP_COLORS[c] }} />
                            </button>
                          ))}
                          <span className="m-small m-muted" style={{ marginLeft: 6 }}>{t("drw.mk.dragHint")}</span>
                        </span>
                      </>
                    ) : selMk.text && selMk.kind !== "text" ? <div>{selMk.text}</div> : null}
                    {carried(selMk) && selMk.canRemove && !selMk.saving ? (
                      <div className="m-drw-pop-confirm">
                        <span className="m-small">{fmt(t("drw.mk.carried"), { from: revLabelOf(selMk.fromRevisionIndex), label: viewed?.revisionLabel ?? "" })}</span>
                        <div className="m-row" style={{ justifyContent: "flex-end" }}>
                          <Button variant="ghost" small onClick={() => keepMarkup(selMk, false)}>{t("drw.mk.end")}</Button>
                          <Button small icon={<Check size={13} />} onClick={() => keepMarkup(selMk, true)}>{t("drw.mk.keep")}</Button>
                        </div>
                      </div>
                    ) : null}
                    {selMk.saving ? <span className="m-small m-muted"><Loader2 className="spin" size={12} /> {t("drw.v.saving")}</span> : null}
                    {mkConfirm ? (
                      <div className="m-drw-pop-confirm">
                        <span className="m-small">{t("drw.mk.removeAsk")}</span>
                        <div className="m-row" style={{ justifyContent: "flex-end" }}>
                          <Button variant="ghost" small onClick={() => setMkConfirm(false)}>{t("common.cancel")}</Button>
                          <Button variant="danger" small icon={<Trash size={13} />} onClick={() => removeMarkup(selMk)}>{t("drw.v.remove")}</Button>
                        </div>
                      </div>
                    ) : selMk.saving ? null : (
                      <div className="m-row m-row-wrap" style={{ justifyContent: "flex-end" }}>
                        {selMk.canRemove ? <Button variant="ghost" small icon={<Trash size={13} />} onClick={() => setMkConfirm(true)}>{t("drw.v.remove")}</Button> : null}
                        {selMk.canShare ? (
                          <Button variant="secondary" small icon={selMk.shared ? <Lock size={13} /> : <Users size={13} />} onClick={() => shareMarkup(selMk)}>{t(selMk.shared ? "drw.mk.unshare" : "drw.mk.share")}</Button>
                        ) : null}
                        {selMk.canEdit && mkText.trim() !== selMk.text ? (
                          <Button small onClick={() => editMarkup(selMk, { text: mkText.trim() })} disabled={selMk.kind === "text" && !mkText.trim()}>{t("drw.mk.save")}</Button>
                        ) : null}
                      </div>
                    )}
                  </>
                ) : pickedLink ? (
                  <>
                    <div className="m-drw-pop-head">
                      <span className="m-row"><Link2 size={15} /><b className="m-mono">{titleOf(pickedLink.to)?.number ?? pickedLink.number}</b></span>
                      <button type="button" className="m-link m-small" onClick={() => setPickedLink(null)}>{t("common.close")}</button>
                    </div>
                    <span className="m-small">{titleOf(pickedLink.to)?.title ?? ""}</span>
                    <span className="m-small m-muted">{t(pickedLink.manual ? "drw.ln.manual" : pickedLink.hidden ? "drw.ln.hiddenNote" : "drw.ln.foundNote")}</span>
                    <div className="m-row" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
                      {editsLinks && pickedLink.manual ? <Button variant="ghost" small busy={linksAction.isPending} onClick={() => saveLinks({ add: linkEdits.add.filter((_l, i) => `m${i}` !== pickedLink.key), hide: linkEdits.hide }, t("drw.ln.removed"))}>{t("drw.ln.remove")}</Button> : null}
                      {editsLinks && !pickedLink.manual && !pickedLink.hidden ? <Button variant="ghost" small busy={linksAction.isPending} onClick={() => saveLinks({ add: linkEdits.add, hide: [...linkEdits.hide, pickedLink.key] }, t("drw.ln.hidden"))}>{t("drw.ln.hide")}</Button> : null}
                      {editsLinks && pickedLink.hidden ? <Button variant="ghost" small busy={linksAction.isPending} onClick={() => saveLinks({ add: linkEdits.add, hide: linkEdits.hide.filter((k) => k !== pickedLink.key) }, t("drw.ln.shown"))}>{t("drw.ln.show")}</Button> : null}
                      <Button small onClick={() => openLink(pickedLink)}>{fmt(t("drw.ln.open"), { number: titleOf(pickedLink.to)?.number ?? pickedLink.number })}</Button>
                    </div>
                  </>
                ) : newLinkBox ? (
                  <>
                    <div className="m-drw-pop-head"><b>{t("drw.ln.addTitle")}</b><button type="button" className="m-link m-small" onClick={() => setNewLinkBox(null)}>{t("common.cancel")}</button></div>
                    <Select value={linkTo} onChange={setLinkTo} placeholder={t("drw.ln.pick")}
                      options={targets.filter((x) => x.id !== data.sheet.ItemId).map((x) => ({ value: x.id, label: `${x.number} · ${x.title}` }))} />
                    <div className="m-row" style={{ justifyContent: "flex-end" }}>
                      <Button small disabled={!linkTo} busy={linksAction.isPending} onClick={() => {
                        const [x1, y1, x2, y2] = newLinkBox as [number, number, number, number];
                        const box = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), to: linkTo };
                        setNewLinkBox(null);
                        saveLinks({ add: [...linkEdits.add, box], hide: linkEdits.hide }, fmt(t("drw.ln.added"), { number: titleOf(linkTo)?.number ?? "" }));
                      }}>{t("drw.ln.addIt")}</Button>
                    </div>
                  </>
                ) : calLine ? (
                  <>
                    <div className="m-drw-pop-head"><b>{t("drw.sc.calTitle")}</b><button type="button" className="m-link m-small" onClick={() => setCalLine(null)}>{t("common.cancel")}</button></div>
                    <span className="m-row">
                      <input className="m-input" inputMode="decimal" autoFocus value={calLen} onChange={(e) => setCalLen(e.target.value)} placeholder="2.40" style={{ width: 110 }}
                        onKeyDown={(e) => { if (e.key === "Enter" && calWidth > 0) saveScale({ widthMetres: calWidth, label: "", source: "calibrated" }); }} />
                      <span>m</span>
                    </span>
                    <span className="m-small m-muted">{t(can.setScale ? "drw.sc.everyone" : "drw.sc.justYou")}</span>
                    <div className="m-row" style={{ justifyContent: "flex-end" }}>
                      <Button variant="ghost" small onClick={startCalibrating}>{t("drw.sc.again")}</Button>
                      <Button small disabled={!(calWidth > 0)} busy={scaleAction.isPending} onClick={() => saveScale({ widthMetres: calWidth, label: "", source: "calibrated" })}>{t("drw.sc.useLength")}</Button>
                    </div>
                  </>
                ) : textAt ? (
                  <>
                    <div className="m-drw-pop-head"><b>{t("drw.mk.kind.text")}</b><button type="button" className="m-link m-small" onClick={() => setTextAt(null)}>{t("common.cancel")}</button></div>
                    <textarea className="m-input" rows={2} maxLength={500} autoFocus value={mkText} onChange={(e) => setMkText(e.target.value)} placeholder={t("drw.mk.textPh")} />
                    <div className="m-row" style={{ justifyContent: "flex-end" }}>
                      <Button small disabled={!mkText.trim()} onClick={() => { addMarkup("text", [textAt.x, textAt.y], mkText.trim()); setTextAt(null); setMkText(""); }}>{t("drw.mk.add")}</Button>
                    </div>
                  </>
                ) : draft ? (
                  <>
                    <div className="m-drw-pop-head"><b>{t("drw.v.newPin")}</b><button type="button" className="m-link m-small" onClick={() => setDraft(null)}>{t("common.cancel")}</button></div>
                    <div className="m-row m-row-wrap">
                      {can.createPunch ? (
                        <Button small icon={<ClipboardCheck size={14} />} onClick={() => { setPunchDialog(draft); setDraft(null); setAddMode(false); }}>{t("drw.v.newPunchHere")}</Button>
                      ) : null}
                      {can.createRfi ? (
                        <Button small variant={can.createPunch ? "secondary" : "primary"} icon={<FileQuestion size={14} />} onClick={() => { setRfiDialog(draft); setDraft(null); setAddMode(false); }} disabled={!rfiCtx}>{t("drw.v.newRfiHere")}</Button>
                      ) : null}
                    </div>
                    <Field label={t("drw.v.linkExisting")}>
                      <Select value={linkWhat} onChange={setLinkWhat} placeholder={linkable.length ? t("drw.v.chooseRfi") : t("drw.v.noRfis")} options={linkable} disabled={!linkable.length} />
                    </Field>
                    <div className="m-row" style={{ justifyContent: "flex-end" }}>
                      <Button small variant="secondary" icon={<Link2 size={13} />} onClick={pinExisting} disabled={!linkWhat}>{t("drw.v.pinIt")}</Button>
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="m-drw-side">
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              { key: "revisions", label: t("drw.v.tab.revisions"), count: revisions.filter((r) => r.status === "current" || r.status === "superseded").length },
              ...(impact ? [{ key: "changes" as const, label: <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>{t("drw.v.tab.changes")}{comparing ? <Loader2 className="spin" size={12} /> : null}</span>, count: impact.toCheck.length || undefined }] : []),
              { key: "pins", label: t("drw.v.tab.pins"), count: onThis.length },
              { key: "info", label: t("drw.v.tab.info") }
            ]}
          />
          <div className="m-drw-side-body">
            {tab === "revisions" ? (
              <div className="m-stack-v">
                {can.upload ? <Button small icon={<Upload size={14} />} onClick={() => setUploadOpen(true)}>{t("drw.v.uploadRevision")}</Button> : <span className="m-muted m-small">{t("drw.v.revisionWho")}</span>}
                <Timeline items={revisions.map((r) => ({
                  who: r.uploadedByName,
                  when: fmtDate(r.issuedDate),
                  tone: r.status === "current" ? "green" : r.status === "void" || r.status === "rejected" ? "red" : r.status === "pending" ? "amber" : "gray",
                  title: (
                    <span className="m-row m-row-wrap">
                      <b>{fmt(t("drw.rev"), { label: r.revisionLabel })}</b>
                      <StatusBadge status={r.status} t={t} />
                      {r.revisionIndex === R ? <Badge tone="blue">{t("drw.v.viewing")}</Badge> : null}
                    </span>
                  ),
                  body: (
                    <span className="m-stack-v" style={{ gap: 6 }}>
                      <span>{r.note || <span className="m-muted">{t("drw.v.noNote")}</span>} · {fileSize(r.sizeBytes)}</span>
                      {r.status === "void" ? <span className="m-small" style={{ color: "hsl(var(--m-red-fg))" }}>{fmt(t("drw.v.voidReason"), { reason: r.voidReason || "—" })}</span> : null}
                      {r.status === "rejected" ? <span className="m-small" style={{ color: "hsl(var(--m-red-fg))" }}>{fmt(t("drw.p.rejectedBy"), { name: r.reviewedByName || "—", reason: r.rejectReason || "—" })}</span> : null}
                      {r.status === "pending" ? <span className="m-small m-muted">{t("drw.p.waitingNote")}</span> : null}
                      {r.reviewedAt && r.status !== "rejected" ? <span className="m-small m-muted">{fmt(t("drw.p.approvedBy"), { name: r.reviewedByName || "—" })}</span> : null}
                      <span className="m-row">
                        {r.revisionIndex !== R ? <button type="button" className="m-link m-small" onClick={() => viewRev(r.revisionIndex)}>{t("drw.v.view")}</button> : null}
                        {r.pdfUrl ? <button type="button" className="m-link m-small" onClick={() => download(r)}>{t("drw.v.download")}</button> : null}
                        {can.manage && (r.status === "current" || r.status === "superseded") ? <button type="button" className="m-link m-small" onClick={() => setVoiding(r)}>{t("drw.v.void")}</button> : null}
                        {r.status === "pending" && r.revisionIndex !== R ? <button type="button" className="m-link m-small" onClick={() => viewRev(r.revisionIndex)}>{t("drw.p.review")}</button> : null}
                      </span>
                    </span>
                  )
                }))} />
              </div>
            ) : null}

            {tab === "changes" && impact ? (
              <ImpactPanel
                projectId={projectId}
                data={data}
                impact={impact}
                comparing={comparing}
                viewingIndex={R}
                showClouds={showClouds}
                myName={ws?.team.find((m) => m.userId === myUserId && m.projectId === projectId)?.displayName ?? ""}
                t={t}
                toast={toast}
                onShowClouds={setShowClouds}
                onFocus={(x, y, pinId) => { if (!onImpactRev) viewRev(impact.revisionIndex); setDraft(null); setSelPin(pinId ?? null); focusOn(x, y); }}
                onMove={(p) => { if (!onImpactRev) viewRev(impact.revisionIndex); setSelPin(null); setMoving(p.ItemId); toast(fmt(t("drw.imp.moveHint"), { number: p.number, label: impact.revisionLabel })); }}
                onViewCurrent={() => viewRev(impact.revisionIndex)}
              />
            ) : null}

            {tab === "pins" ? (
              <div className="m-stack-v">
                <div className="m-row m-row-wrap">
                  <Checkbox checked={showRfi} onChange={setShowRfi} label={<span className="m-small">{t("drw.v.showRfis")}</span>} />
                  <Checkbox checked={showPunch} onChange={setShowPunch} label={<span className="m-small">{t("drw.v.showPunch")}</span>} />
                  {photoCount ? <Checkbox checked={showPhoto} onChange={setShowPhoto} label={<span className="m-small">{t("drw.photo.show")}</span>} /> : null}
                  <Checkbox checked={showClosed} onChange={setShowClosed} label={<span className="m-small">{t("drw.v.showClosed")}</span>} />
                </div>
                {data.hiddenPins > 0 ? <Note tone="info">{fmt(t(data.hiddenPins === 1 ? "drw.v.hiddenOne" : "drw.v.hidden"), { count: data.hiddenPins })}</Note> : null}
                {misplaced > 0 ? <Note tone="warn"><AlertTriangle size={14} style={{ display: "inline", verticalAlign: -2 }} /> {fmt(t(misplaced === 1 ? "drw.v.misplacedCountOne" : "drw.v.misplaced"), { count: misplaced })}</Note> : null}
                <Note tone="info">{t("drw.v.carryNote")}</Note>
                <div className="m-drw-list">
                  {shown.map((p) => (
                    <button key={p.ItemId} type="button" className={cx("m-drw-item", p.ItemId === selPin && "m-drw-item-on")} onClick={() => { setDraft(null); setSelPin(p.ItemId); focusOn(p.x, p.y); }}>
                      <span className="m-drw-dotpin" style={{ background: (isPunch(p) && p.tradeColour) || PIN_COLOR[p.type], opacity: p.closed ? 0.5 : 1 }} />
                      <span style={{ minWidth: 0 }}>
                        <span className="m-drw-item-title">{labelOf(t, p)}{p.title ? ` · ${p.title}` : ""}</span>
                        <span className="m-small m-muted">
                          {p.saving ? t("drw.v.saving")
                            : isPhoto(p) ? [photoWhere(t, p), p.takenByName ?? ""].filter(Boolean).join(" · ")
                            : [isPunch(p) && p.trade ? `${p.trade} ${p.tradeName ?? ""}`.trim() : "", p.dueDate ? fmt(t("drw.v.dueOn"), { date: fmtShortDate(p.dueDate) }) : "", isPunch(p) ? p.companyName ?? "" : p.dueDate ? "" : p.ballInCourtName].filter(Boolean).join(" · ")}
                          {outOfPlace(p) ? ` · ${t("drw.v.checkSpot")}` : ""}
                        </span>
                      </span>
                      <Badge tone={toneOf(p)}>{statusOf(t, p)}</Badge>
                    </button>
                  ))}
                  {shown.length === 0 ? <span className="m-muted m-small">{onThis.length ? t("drw.v.noPinsMatch") : t("drw.v.noPins")}</span> : null}
                </div>
              </div>
            ) : null}

            {tab === "info" ? (
              <div className="m-stack-v">
                <KeyValue items={[
                  [t("drw.f.number"), <span className="m-mono">{sheet.sheetNumber}</span>],
                  [t("drw.f.title"), sheet.title],
                  [t("drw.f.discipline"), sheet.discipline],
                  [t("drw.f.set"), sheet.setName],
                  [t("drw.v.currentRev"), current ? `${current.revisionLabel} · ${fmtDate(current.issuedDate)}` : "—"],
                  [t("drw.v.fileSize"), current ? `${fileSize(current.sizeBytes)} (${t("drw.v.limit")})` : "—"],
                  [t("drw.v.uploadedBy"), current?.uploadedByName || "—"],
                  [t("drw.v.pageSize"), current ? `${Math.round(current.pageWidthPt / 72 * 25.4)} × ${Math.round(current.pageHeightPt / 72 * 25.4)} mm` : "—"],
                  [t("drw.v.tab.pins"), fmt(t("drw.v.pinsCount"), { count: onThis.length, open: onThis.filter((p) => !p.closed && !isPhoto(p)).length })]
                ]} />
                <hr className="m-sep" />
                <div className="m-row m-row-wrap">
                  {can.manage ? <Button variant="secondary" small icon={<Pencil size={14} />} onClick={() => setEditOpen(true)}>{t("drw.v.editDetails")}</Button> : null}
                  <Button variant="secondary" small icon={<Link2 size={14} />} onClick={() => { void navigator.clipboard?.writeText(`${window.location.origin}/drawings/${sheet.ItemId}`); toast(t("drw.v.linkCopied")); }}>{t("drw.v.copyLink")}</Button>
                  <Button variant="secondary" small icon={<WifiOff size={14} />} disabled title={t("drw.v.offlineHint")}>{t("drw.v.offlineSheet")}</Button>
                  <ReleaseTag release="R3" />
                </div>
                <Note tone="info">{sideNote}</Note>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {rfiDialog && rfiCtx && current ? (
        <RfiFormDialog
          ctx={rfiCtx}
          seesCost={projectCan(myRole, "rfi.see_cost")}
          seesInternal={projectCan(myRole, "rfi.see_internal")}
          prefill={{ location: `${sheet.sheetNumber} ${sheet.title}`.slice(0, 120), discipline: ["Architectural", "Structural", "Mechanical", "Electrical", "Plumbing", "Fire protection", "Civil", "Landscape"].includes(sheet.discipline) ? sheet.discipline : "" }}
          pin={{ sheetId: sheet.ItemId, revisionIndex: current.revisionIndex, x: rfiDialog.x, y: rfiDialog.y }}
          pinLabel={fmt(t("drw.v.pinLabel"), { sheet: sheet.sheetNumber, label: current.revisionLabel })}
          onClose={() => setRfiDialog(null)}
          onDone={(rfiId, detail) => {
            const at = rfiDialog;
            setRfiDialog(null);
            addPendingPin(queryClient, projectId, {
              ItemId: `new-${rfiId}`, sheetId: sheet.ItemId, x: at.x, y: at.y, fromRevisionIndex: current.revisionIndex, toRevisionIndex: 0, version: 0, type: "rfi", recordId: rfiId,
              number: detail?.rfi.number ?? "", title: detail?.rfi.subject ?? "", status: detail?.rfi.status ?? "open", closed: false, dueDate: detail?.rfi.dueDate ?? "",
              ballInCourtName: detail?.rfi.ballInCourtName ?? "", createdByName: "", createdAt: new Date().toISOString(), canMove: false, canRemove: false
            });
            setTab("pins");
          }}
        />
      ) : null}

      {punchDialog && current ? (
        <PunchHereDialog
          projectId={projectId}
          pin={{ sheetId: sheet.ItemId, revisionIndex: current.revisionIndex, x: punchDialog.x, y: punchDialog.y, label: fmt(t("drw.v.pinLabel"), { sheet: sheet.sheetNumber, label: current.revisionLabel }) }}
          toast={toast}
          onNavigate={onNavigate}
          onClose={() => setPunchDialog(null)}
          onSaving={(saving, title) => punchSaving(punchDialog, saving, title)}
        />
      ) : null}

      {scaleOpen && viewed ? (
        <ScaleDialog revision={viewed} scale={effScale} forEveryone={Boolean(can.setScale)} busy={scaleAction.isPending}
          onSave={saveScale} onClear={clearScale} onCalibrate={startCalibrating} onClose={() => setScaleOpen(false)} t={t} />
      ) : null}
      {uploadOpen ? (
        <UploadDialog
          projectId={projectId}
          register={{ sheets: [sheet], disciplines: data.disciplines, sets: [sheet.setName], can, today: data.today }}
          presetSheetId={sheet.ItemId}
          onClose={() => setUploadOpen(false)}
          onDone={() => { setUploadOpen(false); setRevIndex(undefined); }}
          toast={toast}
          t={t}
        />
      ) : null}

      {editOpen ? <EditSheetDialog data={data} busy={action.isPending} t={t} onClose={() => setEditOpen(false)}
        onSave={(changes) => action.mutateAsync({ action: "updateSheet", sheetId: sheet.ItemId, version: sheet.version, ...changes })
          .then(() => { setEditOpen(false); toast(t("drw.v.saved")); })
          .catch((error) => toast(errorText(t, error), "warn"))} /> : null}

      {deciding && proposal ? <DecideDialog mode={deciding} sheetNumber={sheet.sheetNumber} proposal={proposal} currentLabel={current?.revisionLabel ?? ""} busy={action.isPending} t={t} onClose={() => setDeciding(undefined)}
        onSave={(reason) => action.mutateAsync({ action: "reviewRevision", sheetId: sheet.ItemId, revisionId: proposal.revisionId, decision: deciding, reason })
          .then(() => {
            setDeciding(undefined);
            if (deciding === "approve") setRevIndex(undefined);
            toast(fmt(t(deciding === "approve" ? "drw.p.approved" : "drw.p.rejected"), { number: sheet.sheetNumber, label: proposal.revisionLabel }));
          })
          .catch((error) => toast(errorText(t, error), "warn"))} /> : null}

      {qrOpen && viewed ? (
        <QrDialog label={qrLabelOf(viewed)} words={qrWords} printedOn={fmtDate(todayIso())} t={t} onClose={() => setQrOpen(false)}
          onPrint={() => { setQrOpen(false); setPrinting([qrLabelOf(viewed)]); }} />
      ) : null}
      {exportOpen && viewed ? (
        <ExportDialog t={t} number={sheet.sheetNumber} label={viewed.revisionLabel} busy={exporting}
          old={viewed.status !== "current" && current ? current.revisionLabel : ""}
          counts={{ pins: shown.length, shared: markupsHere.filter((m) => m.shared).length, mine: markupsHere.filter((m) => !m.shared).length }}
          onClose={() => setExportOpen(false)} onExport={(o) => void runExport(o)} />
      ) : null}
      {printing ? <PrintLabels labels={printing} words={qrWords} printedOn={fmtDate(todayIso())} onDone={() => setPrinting(null)} /> : null}

      {voiding ? <VoidDialog revision={voiding} sheetNumber={sheet.sheetNumber} isCurrent={voiding.status === "current"} busy={action.isPending} t={t} onClose={() => setVoiding(undefined)}
        onSave={(reason) => action.mutateAsync({ action: "voidRevision", sheetId: sheet.ItemId, revisionId: voiding.ItemId, reason })
          .then((answer) => {
            setVoiding(undefined);
            if (answer.sheetRemoved) {
              toast(fmt(t("drw.v.sheetRemoved"), { number: sheet.sheetNumber }));
              onNavigate("/drawings");
              return;
            }
            setRevIndex(undefined);
            toast(fmt(t("drw.v.voided"), { label: voiding.revisionLabel }));
          })
          .catch((error) => toast(errorText(t, error), "warn"))} /> : null}
    </div>
  );
}

function EditSheetDialog({ data, busy, t, onClose, onSave }: {
  data: SheetDetail; busy: boolean; t: T; onClose: () => void; onSave: (changes: { sheetNumber?: string; title?: string; discipline?: string; setName?: string }) => void;
}) {
  const s = data.sheet;
  const [number, setNumber] = useState(s.sheetNumber);
  const [title, setTitle] = useState(s.title);
  const [discipline, setDiscipline] = useState(s.discipline);
  const [setName, setSetName] = useState(s.setName);
  const changes = {
    ...(number.trim() !== s.sheetNumber ? { sheetNumber: number.trim() } : {}),
    ...(title.trim() !== s.title ? { title: title.trim() } : {}),
    ...(discipline !== s.discipline ? { discipline } : {}),
    ...(setName.trim() !== s.setName ? { setName: setName.trim() } : {})
  };
  const empty = Object.keys(changes).length === 0;
  return (
    <Dialog title={<span className="m-row"><Pencil size={17} /> {fmt(t("drw.v.editTitle"), { number: s.sheetNumber })}</span>} onClose={onClose} size="md"
      footer={<>
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button onClick={() => onSave(changes)} disabled={empty || busy || !number.trim() || !title.trim()} icon={busy ? <Loader2 className="spin" size={15} /> : undefined}>{t("common.save")}</Button>
      </>}
    >
      <div className="m-form">
        <Field label={t("drw.f.number")}><input className="m-input" value={number} maxLength={30} onChange={(e) => setNumber(e.target.value.toUpperCase())} /></Field>
        <Field label={t("drw.f.discipline")}><Select value={discipline} onChange={setDiscipline} options={data.disciplines.map((d) => d.name)} /></Field>
        <Field label={t("drw.f.title")} wide><input className="m-input" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field label={t("drw.f.set")} wide><input className="m-input" value={setName} maxLength={60} onChange={(e) => setSetName(e.target.value)} /></Field>
      </div>
      <p className="m-small m-muted">{t("drw.v.editNote")}</p>
    </Dialog>
  );
}

function StatusBadge({ status, t }: { status: Revision["status"]; t: T }) {
  if (status === "current") return <Badge tone="green">{t("drw.current")}</Badge>;
  if (status === "void") return <Badge tone="red">{t("drw.void")}</Badge>;
  if (status === "pending") return <Badge tone="amber">{t("drw.pending")}</Badge>;
  if (status === "rejected") return <Badge tone="red">{t("drw.rejected")}</Badge>;
  return <Badge tone="red">{t("drw.superseded")}</Badge>;
}

/** Approve (everyone hears, it becomes current) or reject with a reason (the designer hears why). */
function DecideDialog({ mode, sheetNumber, proposal, currentLabel, busy, t, onClose, onSave }: {
  mode: "approve" | "reject"; sheetNumber: string; proposal: Proposal; currentLabel: string; busy: boolean; t: T; onClose: () => void; onSave: (reason?: string) => void;
}) {
  const [reason, setReason] = useState("");
  const approve = mode === "approve";
  return (
    <Dialog title={fmt(t(approve ? "drw.p.approveTitle" : "drw.p.rejectTitle"), { number: sheetNumber, label: proposal.revisionLabel })} onClose={onClose} size="sm"
      footer={<>
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        {approve
          ? <Button onClick={() => onSave()} disabled={busy} icon={busy ? <Loader2 className="spin" size={15} /> : <Check size={15} />}>{t("drw.p.approve")}</Button>
          : <Button variant="danger" onClick={() => onSave(reason.trim())} disabled={!reason.trim() || busy} icon={busy ? <Loader2 className="spin" size={15} /> : <Ban size={15} />}>{t("drw.p.reject")}</Button>}
      </>}
    >
      <div className="m-stack-v">
        <Note tone={approve ? "info" : "warn"}>
          {approve
            ? fmt(t(currentLabel ? "drw.p.approveNote" : "drw.p.approveNoteNew"), { label: proposal.revisionLabel, current: currentLabel, name: proposal.uploadedByName || t("drw.p.aDesigner") })
            : fmt(t("drw.p.rejectNote"), { name: proposal.uploadedByName || t("drw.p.aDesigner") })}
        </Note>
        {approve ? null : <Field label={t("drw.p.reason")}><textarea className="m-input" rows={3} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder={t("drw.p.reasonPh")} autoFocus /></Field>}
      </div>
    </Dialog>
  );
}

function VoidDialog({ revision, sheetNumber, isCurrent, busy, t, onClose, onSave }: {
  revision: Revision; sheetNumber: string; isCurrent: boolean; busy: boolean; t: T; onClose: () => void; onSave: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <Dialog title={fmt(t("drw.v.voidTitle"), { number: sheetNumber, label: revision.revisionLabel })} onClose={onClose} size="sm"
      footer={<>
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="danger" onClick={() => onSave(reason.trim())} disabled={!reason.trim() || busy} icon={busy ? <Loader2 className="spin" size={15} /> : <Ban size={15} />}>{t("drw.v.void")}</Button>
      </>}
    >
      <div className="m-stack-v">
        <Note tone="warn">{isCurrent ? t("drw.v.voidCurrent") : t("drw.v.voidOld")}</Note>
        <Field label={t("drw.v.reason")}><input className="m-input" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder={t("drw.v.reasonPh")} autoFocus /></Field>
      </div>
    </Dialog>
  );
}
/** F5: preview of the QR label for the revision in view, and Print. */
function QrDialog({ label, words, printedOn, t, onClose, onPrint }: { label: LabelData; words: LabelWords; printedOn: string; t: T; onClose: () => void; onPrint: () => void }) {
  return (
    <Dialog title={<span className="m-row"><QrIcon size={17} /> {fmt(t("drw.qr.title"), { number: label.number })}</span>} onClose={onClose} size="md"
      footer={<>
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button onClick={onPrint} icon={<Printer size={15} />}>{t("drw.qr.print")}</Button>
      </>}
    >
      <div className="m-stack-v">
        <p className="m-muted m-small" style={{ margin: 0 }}>{fmt(t("drw.qr.intro"), { number: label.number, label: label.revLabel })}</p>
        <div className="m-qr-preview"><QrLabel label={label} words={words} printedOn={printedOn} /></div>
      </div>
    </Dialog>
  );
}

type ExportChoice = { pins: boolean; shared: boolean; mine: boolean; list: boolean };

/** F6: what goes into the exported PDF. Private markups are left out unless asked for. */
function ExportDialog({ t, number, label, old, counts, busy, onClose, onExport }: {
  t: T; number: string; label: string; old: string; counts: { pins: number; shared: number; mine: number }; busy: boolean;
  onClose: () => void; onExport: (o: ExportChoice) => void;
}) {
  const [o, setO] = useState<ExportChoice>({ pins: counts.pins > 0, shared: counts.shared > 0, mine: false, list: true });
  const set = (k: keyof ExportChoice) => (v: boolean) => setO((x) => ({ ...x, [k]: v }));
  return (
    <Dialog title={<span className="m-row"><FileDown size={17} /> {fmt(t("drw.ex.title"), { number, label })}</span>} onClose={busy ? () => undefined : onClose} size="md"
      footer={<>
        <Button variant="secondary" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
        <Button onClick={() => onExport(o)} disabled={busy} icon={busy ? <Loader2 className="spin" size={15} /> : <Download size={15} />}>{busy ? t("drw.ex.working") : t("drw.ex.download")}</Button>
      </>}
    >
      <div className="m-stack-v">
        <p className="m-muted m-small" style={{ margin: 0 }}>{t("drw.ex.intro")}</p>
        {old ? <Note tone="warn">{fmt(t("drw.ex.old"), { current: old })}</Note> : null}
        <div className="m-drw-ex-opts">
          {counts.pins ? <Checkbox checked={o.pins} onChange={set("pins")} label={fmt(t("drw.ex.pins"), { count: counts.pins })} /> : null}
          {counts.shared ? <Checkbox checked={o.shared} onChange={set("shared")} label={fmt(t("drw.ex.shared"), { count: counts.shared })} /> : null}
          {counts.mine ? (
            <div>
              <Checkbox checked={o.mine} onChange={set("mine")} label={fmt(t("drw.ex.mine"), { count: counts.mine })} />
              <p className="m-muted m-small" style={{ margin: "2px 0 0 26px" }}>{t("drw.ex.mineHint")}</p>
            </div>
          ) : null}
          <Checkbox checked={o.list} onChange={set("list")} label={t("drw.ex.list")} />
        </div>
      </div>
    </Dialog>
  );
}

/** The company's letterhead for the export (logo, colour, legal line); none if it can't be read. */
async function brandFor(projectId: string): Promise<ExportBrand | undefined> {
  try {
    const { letterhead } = await callFunction<{ letterhead: Letterhead }>(FUNCTIONS.drawings, { action: "letterhead", projectId });
    return { name: letterhead.companyName, color: letterhead.brandColor, footer: letterhead.footer, logo: letterhead.logoUrl ? await logoBytes(letterhead.logoUrl) : undefined };
  } catch {
    return undefined;
  }
}

/** The logo as PNG or JPEG bytes; another picture type is redrawn as PNG. */
async function logoBytes(url: string): Promise<ExportBrand["logo"]> {
  try {
    const res = await fetch(url, { mode: "cors" });
    if (!res.ok) return undefined;
    const bytes = new Uint8Array(await res.arrayBuffer());
    const type = imageKind(bytes);
    if (type) return { bytes, type };
    const bitmap = await createImageBitmap(new Blob([bytes]));
    const canvas = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height });
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ? { bytes: new Uint8Array(await blob.arrayBuffer()), type: "png" } : undefined;
  } catch {
    return undefined;
  }
}
