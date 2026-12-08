// Field app, part 3: the Drawings tab and one sheet (FieldPage.tsx is the shell). It runs on the
// drawings Function through drawingsApi, as the desktop's register and viewer do, and draws the
// sheet with the desktop viewer's PDF canvas and pin markers (SheetViewer.tsx):
// - find a sheet by number or title; the current revision opens, with the pins the person may see;
// - pinch or drag to move around, double-tap to zoom in, "Fit" to see the whole sheet;
// - tap a pin: what it is and who has it; a punch item opens in the app, an RFI on the full site;
// - "Punch item here" (superintendent, PM): tap the spot, then the 3-tap capture saves the item
//   pinned there (the photo is optional, as on the desktop).
// Desktop only: older revisions, compare, uploading, moving and removing pins, RFIs from a pin.
import { ArrowLeft, Camera, ChevronRight, FileQuestion, Loader2, Map as MapIcon, MapPin, Maximize, Monitor, Search, X, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { Badge, Empty, Note, cx, fmt } from "../../shared/m/ui";
import { SkCardList, SkRows } from "../../shared/m/Skeleton";
import { useDrawings, useSheet } from "../drawings/drawingsApi";
import type { SheetDetail, SheetPin, SheetRow } from "../drawings/drawingsApi";
import { PAPER_W, PdfSheet, PinMarker, aspect, isPhoto, isPunch, onRevision, photoWhere, statusOf, toneOf } from "../drawings/SheetViewer";
import { errorText } from "../drawings/DrawingsPage";
import { AppBar } from "./fieldUi";
import type { Ctx } from "./fieldUi";

// ---------- the register ----------

export function DrawingsTab({ ctx }: { ctx: Ctx }) {
  const { t, project } = ctx;
  const list = useDrawings(project.ItemId);
  const [q, setQ] = useState("");
  const sheets = useMemo(() => {
    const words = q.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return (list.data?.sheets ?? [])
      .filter((s) => !s.removed && s.current)
      .filter((s) => words.every((w) => `${s.sheetNumber} ${s.title} ${s.discipline}`.toLocaleLowerCase().includes(w)))
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.sheetNumber.localeCompare(b.sheetNumber));
  }, [list.data, q]);
  const disciplines = new Map((list.data?.disciplines ?? []).map((d) => [d.code, d.name]));

  return (
    <>
      <AppBar title={t("fld.tab.drawings")} sub={`${project.number} · ${project.name}`} right={list.data ? <Badge tone="gray">{sheets.length}</Badge> : null} />
      <div className="fld-body">
        <label className="fld-search">
          <Search size={18} />
          <input className="m-input fld-input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("fld.sheetSearch")} enterKeyHint="search" />
          {q ? <button type="button" className="fld-back" aria-label={t("fld.clearSearch")} onClick={() => setQ("")}><X size={18} /></button> : null}
        </label>
        {list.isLoading ? <SkRows rows={6} avatar label={t("shell.loading")} />
          : list.isError ? <Note tone="warn">{errorText(t, list.error)}</Note>
          : sheets.length ? (
            <div className="fld-list">
              {sheets.slice(0, 120).map((s) => <SheetLine key={s.ItemId} s={s} discipline={disciplines.get(s.discipline) ?? s.discipline} ctx={ctx} />)}
            </div>
          ) : list.data?.sheets.length ? <p className="fld-muted fld-center">{t("fld.noSheetMatch")}</p>
          : <Empty icon={<MapIcon size={28} />} title={t("fld.noSheets")}>{t("fld.noSheetsBody")}</Empty>}
        {sheets.length > 120 ? <p className="fld-muted fld-center">{fmt(t("fld.moreOnDesktop"), { count: sheets.length - 120 })}</p> : null}
      </div>
    </>
  );
}

function SheetLine({ s, discipline, ctx }: { s: SheetRow; discipline: string; ctx: Ctx }) {
  const { t } = ctx;
  return (
    <button type="button" className="fld-row" onClick={() => ctx.open({ kind: "sheet", id: s.ItemId })}>
      <span className="fld-thumb fld-thumb-sheet">{s.current?.thumbUrl ? <img src={s.current.thumbUrl} alt="" loading="lazy" /> : <MapIcon size={18} />}</span>
      <span className="fld-row-main">
        <b><span className="m-mono">{s.sheetNumber}</span> · {s.title}</b>
        <small>{[discipline, s.current ? fmt(t("fld.revShort"), { label: s.current.revisionLabel }) : ""].filter(Boolean).join(" · ")}</small>
        {s.pins ? <small><MapPin size={11} /> {fmt(t(s.pins === 1 ? "fld.pins1" : "fld.pins"), { count: s.pins })}</small> : null}
      </span>
      <ChevronRight size={18} className="fld-chev" />
    </button>
  );
}

// ---------- one sheet ----------

export function SheetScreen({ ctx, id, pin }: { ctx: Ctx; id: string; pin?: string }) {
  const { t, project } = ctx;
  const sheet = useSheet(project.ItemId, id);
  const bar = (title = t("fld.tab.drawings")) => <AppBar title={title} onBack={ctx.back} backLabel={t("fld.back")} />;
  if (!sheet.data) {
    return <>{bar()}<div className="fld-body">{sheet.isError ? <Note tone="warn">{errorText(t, sheet.error)}</Note> : <SkCardList count={2} className="fld-card" label={t("shell.loading")} />}</div></>;
  }
  return <SheetView ctx={ctx} data={sheet.data} initialPin={pin} />;
}

type View = { s: number; tx: number; ty: number };

function SheetView({ ctx, data, initialPin }: { ctx: Ctx; data: SheetDetail; initialPin?: string }) {
  const { t } = ctx;
  const { sheet, revisions, can } = data;
  const current = revisions.find((r) => r.status === "current");
  const R = current?.revisionIndex ?? 0;
  const paperH = Math.round(PAPER_W * (aspect(current) || 0.7071));
  const pins = useMemo(() => data.pins.filter((p) => onRevision(p, R)), [data.pins, R]);
  const [view, setView] = useState<View>({ s: 0.3, tx: 0, ty: 0 });
  const [sel, setSel] = useState<string | null>(initialPin ?? null);
  const [adding, setAdding] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef({ moved: 0, dist: 0 });
  const touched = useRef(false);
  const selected = pins.find((p) => p.ItemId === sel);
  const canPunch = Boolean(can.createPunch && current);

  const fit = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const s = Math.min(el.clientWidth / PAPER_W, el.clientHeight / paperH) * 0.96;
    setView({ s, tx: (el.clientWidth - PAPER_W * s) / 2, ty: (el.clientHeight - paperH * s) / 2 });
  }, [paperH]);
  const zoomAt = useCallback((px: number, py: number, f: number) => {
    touched.current = true;
    setView((v) => {
      const s = Math.max(0.05, Math.min(10, v.s * f));
      const k = s / v.s;
      return { s, tx: px - (px - v.tx) * k, ty: py - (py - v.ty) * k };
    });
  }, []);
  const focusOn = useCallback((x: number, y: number) => {
    const el = canvasRef.current;
    if (!el) return;
    touched.current = true;
    const s = Math.max(1, (el.clientWidth / PAPER_W) * 3);
    setView({ s, tx: el.clientWidth / 2 - x * PAPER_W * s, ty: el.clientHeight / 2 - y * paperH * s });
  }, [paperH]);

  useLayoutEffect(() => {
    fit();
    const p = initialPin ? pins.find((x) => x.ItemId === initialPin) : undefined;
    if (p) focusOn(p.x, p.y);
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
    const ro = new ResizeObserver(() => { if (!touched.current) fit(); });
    ro.observe(el);
    return () => { el.removeEventListener("wheel", onWheel); ro.disconnect(); };
  }, [zoomAt, fit]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* released already */ }
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.current.size === 1) gesture.current.moved = 0;
    if (ptrs.current.size === 2) {
      const [a, b] = Array.from(ptrs.current.values());
      if (a && b) gesture.current.dist = Math.hypot(a.x - b.x, a.y - b.y);
    }
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = ptrs.current.get(e.pointerId);
    if (!prev) return;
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
    const single = ptrs.current.size === 1;
    ptrs.current.delete(e.pointerId);
    if (!single || gesture.current.moved > 5) return;
    // A tap: places the punch item in add mode, otherwise closes the pin card.
    if (!adding) { setSel(null); return; }
    const st = stageRef.current?.getBoundingClientRect();
    const x = st ? (e.clientX - st.left) / st.width : -1;
    const y = st ? (e.clientY - st.top) / st.height : -1;
    if (x < 0 || x > 1 || y < 0 || y > 1) { ctx.toast(t("drw.v.onSheet"), "warn"); return; }
    if (!current) return;
    setAdding(false);
    ctx.open({ kind: "capture", pin: { sheetId: sheet.ItemId, revisionIndex: current.revisionIndex, x, y, label: `${sheet.sheetNumber} · ${fmt(t("fld.revShort"), { label: current.revisionLabel })}` } });
  };
  const zoomCenter = (f: number) => {
    const el = canvasRef.current;
    if (el) zoomAt(el.clientWidth / 2, el.clientHeight / 2, f);
  };

  return (
    <>
      <header className="fld-appbar">
        <button type="button" className="fld-back" onClick={ctx.back} aria-label={t("fld.back")}><ArrowLeft size={22} /></button>
        <div className="fld-appbar-title">
          <h1><span className="m-mono">{sheet.sheetNumber}</span> · {sheet.title}</h1>
          <small>{current ? fmt(t("fld.revOf"), { label: current.revisionLabel, count: pins.length }) : t("drw.v.noPdf")}</small>
        </div>
      </header>
      <div className="fld-sheet">
        <div
          ref={canvasRef}
          className={cx("m-drw-canvas fld-sheet-canvas", adding && "m-drw-adding")}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={(e) => ptrs.current.delete(e.pointerId)}
          onDoubleClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); zoomAt(e.clientX - r.left, e.clientY - r.top, 2); }}
        >
          <div ref={stageRef} className="m-drw-stage" style={{ width: PAPER_W, height: paperH, transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.s})` }}>
            {current?.pdfUrl ? <PdfSheet key={current.ItemId} url={current.pdfUrl} paperW={PAPER_W} paperH={paperH} scale={view.s} t={t} />
              : <div className="m-drw-sheet-wait" style={{ width: PAPER_W, height: paperH }}><span>{t("drw.v.noPdf")}</span></div>}
            {pins.map((p) => (
              <PinMarker key={p.ItemId} pin={p} scale={view.s} paperW={PAPER_W} paperH={paperH} warn={false} selected={p.ItemId === sel}
                onSelect={() => { if (!adding) setSel(p.ItemId); }} />
            ))}
          </div>
          {adding ? <div className="m-drw-hint">{t("fld.tapSpot")}</div> : null}
          <div className="fld-zoom">
            <button type="button" aria-label={t("fld.zoomIn")} onClick={() => zoomCenter(1.5)}><ZoomIn size={18} /></button>
            <button type="button" aria-label={t("fld.zoomOut")} onClick={() => zoomCenter(1 / 1.5)}><ZoomOut size={18} /></button>
            <button type="button" aria-label={t("fld.fit")} onClick={() => { touched.current = false; fit(); }}><Maximize size={18} /></button>
          </div>
        </div>

        {selected ? <PinCard ctx={ctx} pin={selected} onClose={() => setSel(null)} />
          : adding ? (
            <div className="fld-sheet-foot">
              <button type="button" className="fld-big fld-secondary" onClick={() => setAdding(false)}><X size={20} /> {t("common.cancel")}</button>
            </div>
          ) : canPunch ? (
            <div className="fld-sheet-foot">
              <button type="button" className="fld-big fld-primary" onClick={() => { setSel(null); setAdding(true); }}><MapPin size={20} /> {t("fld.punchHere")}</button>
            </div>
          ) : null}
      </div>
    </>
  );
}

function PinCard({ ctx, pin, onClose }: { ctx: Ctx; pin: SheetPin; onClose: () => void }) {
  const { t } = ctx;
  const photo = isPhoto(pin);
  const punch = isPunch(pin);
  const open = () => {
    if (punch) ctx.open({ kind: "item", id: pin.recordId });
    else if (!photo) ctx.onNavigate(`/rfis/${encodeURIComponent(pin.recordId)}`);
  };
  return (
    <div className="fld-pin-card">
      <div className="fld-pin-head">
        <Badge tone={toneOf(pin)}>{statusOf(t, pin)}</Badge>
        {!photo ? <b className="m-mono">{pin.number}</b> : null}
        <button type="button" className="fld-back" aria-label={t("common.close")} onClick={onClose}><X size={18} /></button>
      </div>
      {photo ? (
        <>
          {pin.thumbUrl || pin.previewUrl ? <a className="fld-pin-photo" href={pin.previewUrl ?? pin.thumbUrl} target="_blank" rel="noreferrer"><img src={pin.previewUrl ?? pin.thumbUrl} alt={pin.title} /></a> : <span className="fld-muted"><Camera size={14} /></span>}
          <span className="fld-muted">{[pin.title, photoWhere(t, pin), pin.takenByName].filter(Boolean).join(" · ")}</span>
        </>
      ) : (
        <>
          <b className="fld-pin-title">{pin.title}</b>
          <span className="fld-muted">{[pin.companyName, pin.ballInCourtName ? fmt(t("fld.withName"), { name: pin.ballInCourtName }) : ""].filter(Boolean).join(" · ")}</span>
          <button type="button" className="fld-big fld-secondary fld-big-sm" onClick={open}>
            {punch ? <><ChevronRight size={18} /> {t("fld.openItem")}</> : <><FileQuestion size={18} /> {t("fld.openRfi")} <Monitor size={14} /></>}
          </button>
        </>
      )}
      {pin.saving ? <span className="fld-muted"><Loader2 size={12} className="spin" /> {t("fld.saving")}</span> : null}
    </div>
  );
}
