// Project settings › Places: the Building › Level › Room tree punch items, RFIs, inspections and
// crew rows pick from. Edited as a clickable tree (13 Dec 2026, replacing the indented text box,
// which people found confusing): add a building, then its levels, then each level's rooms; codes are
// filled in for you and can be changed. A big list can still be pasted as text ("Paste a list").
// The project's own Project Manager saves (projects Function: savePlaces); the Function decides.
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Building2, ClipboardPaste, DoorOpen, Layers, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { MAX_PLACES, PLACE_CODE, parsePlaces, placeTree, placesToText } from "../../lib/places";
import type { Place, PlaceNode } from "../../lib/places";
import { Button, Note, Panel, fmt } from "../../shared/m/ui";
import type { ToastTone } from "../../shared/m/ui";
import { useSavePlaces } from "../projects/projectsApi";
import type { ProjectRow } from "../projects/projectsApi";
import { refusalText } from "../punch/punchApi";
import { SaveBar, SaveButton, SaveStatus } from "./SaveBar";
import type { SaveState } from "./SaveBar";

type T = (key: TranslationKey) => string;
type Toast = (text: string, tone?: ToastTone) => void;

/** One place in the editor; `key` stays put while the code is edited. */
type Ed = { key: string; code: string; name: string; children: Ed[] };

const KINDS = ["building", "level", "room"] as const;
const ICONS = [Building2, Layers, DoorOpen];
let seq = 0;
const newKey = () => `n${++seq}`;

const fromTree = (nodes: PlaceNode[]): Ed[] => nodes.map((n) => ({ key: `p${++seq}`, code: n.code, name: n.name, children: fromTree(n.children) }));
const fromPlaces = (places: Place[]) => fromTree(placeTree(places));

/** The editor's tree as the flat, parent-first list the Function stores. */
function toPlaces(tree: Ed[]): Place[] {
  const out: Place[] = [];
  const walk = (nodes: Ed[], depth: number, parentCode: string) => {
    for (const n of nodes) {
      const code = n.code.trim().toUpperCase();
      out.push({ code, name: n.name.trim(), level: depth + 1, parentCode, sortOrder: out.length });
      if (depth < 2) walk(n.children, depth + 1, code);
    }
  };
  walk(tree, 0, "");
  return out;
}

const allCodes = (tree: Ed[]): string[] => tree.flatMap((n) => [n.code.trim().toUpperCase(), ...allCodes(n.children)]);

/** A free code: the next letter for a building, Parent.N for a level, Parent.NN for a room. */
function nextCode(tree: Ed[], parent: Ed | undefined, depth: number): string {
  const used = new Set(allCodes(tree));
  if (!parent) {
    for (let i = 0; i < 26; i += 1) { const c = String.fromCharCode(65 + i); if (!used.has(c)) return c; }
    for (let i = 27; ; i += 1) if (!used.has(`B${i}`)) return `B${i}`;
  }
  const base = parent.code.trim().toUpperCase() || "X";
  for (let i = parent.children.length + 1; ; i += 1) {
    const c = `${base}.${depth === 2 ? String(i).padStart(2, "0") : i}`.slice(0, 24);
    if (!used.has(c)) return c;
  }
}

const mapTree = (tree: Ed[], key: string, fn: (n: Ed) => Ed): Ed[] => tree.map((n) => (n.key === key ? fn(n) : { ...n, children: mapTree(n.children, key, fn) }));
const dropNode = (tree: Ed[], key: string): Ed[] => tree.filter((n) => n.key !== key).map((n) => ({ ...n, children: dropNode(n.children, key) }));
function moveNode(tree: Ed[], key: string, by: -1 | 1): Ed[] {
  const i = tree.findIndex((n) => n.key === key);
  if (i >= 0) {
    const j = i + by;
    if (j < 0 || j >= tree.length) return tree;
    const next = [...tree];
    next.splice(j, 0, ...next.splice(i, 1));
    return next;
  }
  return tree.map((n) => ({ ...n, children: moveNode(n.children, key, by) }));
}
const count = (tree: Ed[]): number => tree.reduce((s, n) => s + 1 + count(n.children), 0);

export function PlacesSection({ t, project, places, canEdit, toast }: { t: T; project: ProjectRow; places: Place[]; canEdit: boolean; toast: Toast }) {
  const save = useSavePlaces(project.ItemId);
  const savedJson = useMemo(() => JSON.stringify(places.map((p, i) => ({ ...p, sortOrder: i }))), [places]);
  const [tree, setTree] = useState<Ed[]>(() => fromPlaces(places));
  const [focusKey, setFocusKey] = useState<string>();
  const [pasting, setPasting] = useState<string | null>(null);
  useEffect(() => { setTree(fromPlaces(places)); setPasting(null); }, [savedJson]);

  const flat = useMemo(() => toPlaces(tree), [tree]);
  const dirty = JSON.stringify(flat) !== savedJson;
  const counts = { buildings: flat.filter((p) => p.level === 1).length, levels: flat.filter((p) => p.level === 2).length, rooms: flat.filter((p) => p.level === 3).length };

  // What stops saving, first problem first (shown in the save bar; the field itself turns red).
  const seen = new Map<string, number>();
  for (const p of flat) seen.set(p.code, (seen.get(p.code) ?? 0) + 1);
  const badName = (n: Ed) => !n.name.trim();
  const badCode = (n: Ed) => { const c = n.code.trim().toUpperCase(); return !PLACE_CODE.test(c) || (seen.get(c) ?? 0) > 1; };
  const firstBad = flat.find((p) => !p.name) ? t("pset.pl.v.name")
    : flat.find((p) => !PLACE_CODE.test(p.code)) ? fmt(t("pset.pl.v.code"), { code: flat.find((p) => !PLACE_CODE.test(p.code))!.code || "—" })
    : [...seen].find(([, n]) => n > 1) ? fmt(t("pset.pl.v.dup"), { code: [...seen].find(([, n]) => n > 1)![0] })
    : flat.length > MAX_PLACES ? fmt(t("pset.pl.max"), { max: MAX_PLACES }) : undefined;
  const state: SaveState = { dirty: dirty || pasting !== null, pending: save.isPending, saved: save.isSuccess && !dirty, blocked: pasting !== null ? t("pset.pl.v.pasting") : firstBad };
  const submit = () => save.mutate(flat, { onSuccess: () => toast(t("pset.pl.saved")), onError: (e) => toast(refusalText(e, t("common.error")), "warn") });
  const reset = () => { setTree(fromPlaces(places)); setPasting(null); };

  const add = (parent: Ed | undefined, depth: number) => {
    const node: Ed = { key: newKey(), code: nextCode(tree, parent, depth), name: "", children: [] };
    setTree(parent ? mapTree(tree, parent.key, (p) => ({ ...p, children: [...p.children, node] })) : [...tree, node]);
    setFocusKey(node.key);
  };
  const edit = (key: string, patch: Partial<Ed>) => setTree((cur) => mapTree(cur, key, (n) => ({ ...n, ...patch })));
  const example = () => setTree(fromPlaces(parsePlaces(t("pset.pl.ph")).places));

  // Paste a list: the old text form, for long lists. "Use this list" turns it back into the tree.
  const pasted = pasting !== null ? parsePlaces(pasting) : undefined;
  const applyPaste = () => { if (!pasted || pasted.errors.length) return; setTree(fromPlaces(pasted.places)); setPasting(null); };

  const ed = { t, canEdit, focusKey, badName, badCode, add, edit, remove: (key: string) => setTree((cur) => dropNode(cur, key)), move: (key: string, by: -1 | 1) => setTree((cur) => moveNode(cur, key, by)) };

  return (
    <Panel
      title={t("pset.pl.title")}
      actions={canEdit ? (
        <>
          <SaveStatus t={t} state={state} />
          <Button small variant="ghost" icon={<RotateCcw size={13} />} disabled={(!dirty && pasting === null) || save.isPending} onClick={reset}>{t("pset.reset")}</Button>
          <SaveButton t={t} state={state} onSave={submit} />
        </>
      ) : undefined}
    >
      <p className="m-muted m-small" style={{ marginTop: 0 }}>{t(canEdit ? "pset.pl.intro" : "pset.pl.introRead")}</p>

      {pasting !== null ? (
        <div className="m-places-paste">
          <p className="m-small" style={{ margin: 0 }}>{t("pset.pl.pasteHelp")}</p>
          <textarea className="m-input" value={pasting} spellCheck={false} autoFocus placeholder={t("pset.pl.ph")} onChange={(e) => setPasting(e.target.value)} />
          {pasted?.errors.map((e) => <Note key={e.line} tone="warn">{fmt(t(`pset.pl.err.${e.text}` as TranslationKey), { line: e.line })}</Note>)}
          <div className="m-row" style={{ gap: 8 }}>
            <Button small disabled={!pasted || pasted.errors.length > 0 || !pasted.places.length} onClick={applyPaste}>{fmt(t("pset.pl.pasteUse"), { n: pasted?.places.length ?? 0 })}</Button>
            <Button small variant="ghost" onClick={() => setPasting(null)}>{t("common.cancel")}</Button>
          </div>
        </div>
      ) : tree.length ? (
        <div className="m-places">
          <div className="m-places-head m-small m-muted"><span>{t("pset.pl.col.name")}</span><span title={t("pset.pl.codeHint")}>{t("pset.pl.col.code")}</span><span /></div>
          {tree.map((b, i) => <PlaceEditor key={b.key} node={b} depth={0} first={i === 0} last={i === tree.length - 1} {...ed} />)}
          {canEdit ? <button type="button" className="m-places-add m-places-add-b" onClick={() => add(undefined, 0)}><Plus size={14} />{t("pset.pl.addBuilding")}</button> : null}
        </div>
      ) : (
        <div className="m-places-empty">
          <Building2 size={28} />
          <b>{t("pset.pl.emptyTitle")}</b>
          <span className="m-muted m-small">{t(canEdit ? "pset.pl.emptyText" : "pset.pl.none")}</span>
          {canEdit ? (
            <div className="m-row" style={{ gap: 8, justifyContent: "center" }}>
              <Button small icon={<Plus size={13} />} onClick={() => add(undefined, 0)}>{t("pset.pl.addFirst")}</Button>
              <Button small variant="secondary" onClick={example}>{t("pset.pl.example")}</Button>
            </div>
          ) : null}
        </div>
      )}

      <div className="m-row m-row-wrap m-small m-muted" style={{ justifyContent: "space-between", gap: 8, marginTop: 10 }}>
        <span>{fmt(t("pset.pl.count"), counts)}{canEdit ? ` · ${t("pset.pl.inUse")}` : ""}</span>
        {canEdit && pasting === null ? (
          <button type="button" className="m-link m-places-pastelink" onClick={() => setPasting(count(tree) ? placesToText(flat) : "")}><ClipboardPaste size={13} />{t("pset.pl.paste")}</button>
        ) : null}
      </div>
      {canEdit ? <SaveBar t={t} state={state} onSave={submit} onReset={reset} /> : null}
    </Panel>
  );
}

type EdProps = {
  t: T; canEdit: boolean; focusKey?: string;
  badName: (n: Ed) => boolean; badCode: (n: Ed) => boolean;
  add: (parent: Ed | undefined, depth: number) => void; edit: (key: string, patch: Partial<Ed>) => void;
  remove: (key: string) => void; move: (key: string, by: -1 | 1) => void;
};

function PlaceEditor({ node, depth, first, last, ...ed }: EdProps & { node: Ed; depth: number; first: boolean; last: boolean }) {
  const { t, canEdit } = ed;
  const kind = KINDS[depth] ?? "room";
  const Icon = ICONS[depth] ?? DoorOpen;
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ed.focusKey === node.key) nameRef.current?.focus(); }, [ed.focusKey, node.key]);
  const label = t(`pset.pl.kind.${kind}` as TranslationKey);
  const inside = node.children.length ? fmt(t("pset.pl.removeInside"), { n: count(node.children) }) : "";

  return (
    <div className={`m-places-node m-places-d${depth}`}>
      <div className="m-places-row">
        <span className="m-places-kind" title={label}><Icon size={15} /><span>{label}</span></span>
        {canEdit ? (
          <>
            <input
              ref={nameRef}
              className={`m-input${ed.badName(node) ? " m-places-bad" : ""}`}
              value={node.name}
              maxLength={80}
              placeholder={t(`pset.pl.ph.${kind}` as TranslationKey)}
              aria-label={`${label} ${t("pset.pl.col.name")}`}
              onChange={(e) => ed.edit(node.key, { name: e.target.value })}
            />
            <input
              className={`m-input m-places-code${ed.badCode(node) ? " m-places-bad" : ""}`}
              value={node.code}
              maxLength={24}
              title={t("pset.pl.codeHint")}
              aria-label={`${label} ${t("pset.pl.col.code")}`}
              onChange={(e) => ed.edit(node.key, { code: e.target.value.toUpperCase().replace(/\s/g, "") })}
            />
            <span className="m-places-tools">
              <button type="button" className="m-icon-btn" disabled={first} title={t("pset.pl.up")} aria-label={t("pset.pl.up")} onClick={() => ed.move(node.key, -1)}><ArrowUp size={14} /></button>
              <button type="button" className="m-icon-btn" disabled={last} title={t("pset.pl.down")} aria-label={t("pset.pl.down")} onClick={() => ed.move(node.key, 1)}><ArrowDown size={14} /></button>
              <button type="button" className="m-icon-btn m-places-del" title={`${t("pset.pl.remove")}${inside ? ` (${inside})` : ""}`} aria-label={t("pset.pl.remove")} onClick={() => ed.remove(node.key)}><Trash2 size={14} /></button>
            </span>
          </>
        ) : (
          <>
            <span className="m-places-name">{node.name}</span>
            <span className="m-mono m-muted m-small">{node.code}</span>
            <span />
          </>
        )}
      </div>
      {depth < 2 && (node.children.length || canEdit) ? (
        <div className="m-places-kids">
          {node.children.map((c, i) => <PlaceEditor key={c.key} node={c} depth={depth + 1} first={i === 0} last={i === node.children.length - 1} {...ed} />)}
          {canEdit ? (
            <button type="button" className="m-places-add" onClick={() => ed.add(node, depth + 1)}>
              <Plus size={13} />{fmt(t(depth === 0 ? "pset.pl.addLevel" : "pset.pl.addRoom"), { name: node.name.trim() || node.code })}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
