// @mentions in comments (Block A, part 3): a comment box that offers the item's people when "@" is
// typed, and the thread text with the mentioned names highlighted. The box keeps the text plain
// ("@Kai Schulz …"): the ids of the people picked travel beside it as mentionUserIds, and a name
// deleted from the text drops its id again on send (see mentionIds).
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { AtSign } from "lucide-react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { cx } from "../../shared/m/ui";

type T = (key: TranslationKey) => string;
export type MentionPerson = { userId: string; displayName: string; role?: string; companyName?: string };
export const MAX_MENTIONS = 10;

/** The "@query" being typed right before the caret, if any: where it starts and the text after "@". */
function queryAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([^@\n]{0,40})$/.exec(before);
  const query = m?.[2];
  if (!m || query === undefined) return null;
  return { start: before.length - query.length - 1, query };
}
const norm = (s: string) => s.trim().toLowerCase();

/** The ids to send: the people picked whose "@Name" is still in the text, at most ten. */
export function mentionIds(text: string, picked: MentionPerson[]): string[] {
  return picked.filter((p) => text.includes(`@${p.displayName}`)).map((p) => p.userId).slice(0, MAX_MENTIONS);
}

export function MentionBox({ t, value, onChange, picked, onPick, people, placeholder, disabled, big, up, onSubmit }: {
  t: T;
  value: string;
  onChange: (text: string) => void;
  picked: MentionPerson[];
  onPick: (picked: MentionPerson[]) => void;
  people: MentionPerson[];
  placeholder: string;
  disabled?: boolean;
  /** The field app: one tall line, Enter sends, the list opens above the box (the keyboard is below). */
  big?: boolean;
  up?: boolean;
  onSubmit?: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [closed, setClosed] = useState(false);
  const listId = useId();
  const taken = new Set(mentionIds(value, picked));
  // Right after a name is picked the caret sits behind "@Kai Schulz ": that mention is finished, not
  // a new search (it used to leave "No one on this item matches" open under the box, 15 Dec 2026).
  const typed = disabled ? null : queryAt(value, caret);
  const finished = typed && people.some((p) => {
    const name = p.displayName.toLowerCase();
    const query = typed.query.toLowerCase();
    return query.startsWith(`${name} `) || (taken.has(p.userId) && query === name);
  });
  const q = finished ? null : typed;
  const options = q && !closed
    ? people.filter((p) => !taken.has(p.userId) && (!q.query || norm(p.displayName).includes(norm(q.query)) || norm(p.companyName ?? "").includes(norm(q.query)))).slice(0, 8)
    : [];
  const full = taken.size >= MAX_MENTIONS;
  const open = Boolean(q) && !closed && (options.length > 0 || full);
  useEffect(() => { setActive(0); }, [q?.query, options.length]);

  const sync = () => { const el = ref.current; if (el) setCaret(el.selectionStart ?? el.value.length); };
  const pick = (p: MentionPerson) => {
    if (!q) return;
    const head = value.slice(0, q.start);
    const tail = value.slice(caret);
    const next = `${head}@${p.displayName} ${tail.replace(/^\s/, "")}`;
    onChange(next);
    onPick(picked.some((x) => x.userId === p.userId) ? picked : [...picked, p]);
    const at = head.length + p.displayName.length + 2;
    requestAnimationFrame(() => { const el = ref.current; if (el) { el.focus(); el.setSelectionRange(at, at); setCaret(at); } });
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open && options.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => (a + 1) % options.length); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => (a + options.length - 1) % options.length); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); const p = options[active]; if (p) pick(p); return; }
    }
    if (open && e.key === "Escape") { e.preventDefault(); setClosed(true); return; }
    if (big && e.key === "Enter" && !e.shiftKey && onSubmit) { e.preventDefault(); onSubmit(); }
  };

  return (
    <div className={cx("m-mention-box", big && "m-mention-box-big")}>
      <textarea
        ref={ref}
        className={cx("m-input", big && "fld-input")}
        style={big ? undefined : { minHeight: 44 }}
        value={value}
        placeholder={placeholder}
        maxLength={2000}
        disabled={disabled}
        rows={big ? 1 : undefined}
        enterKeyHint={big ? "send" : undefined}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onChange={(e) => { setClosed(false); onChange(e.target.value); setCaret(e.target.selectionStart ?? e.target.value.length); }}
        onKeyDown={onKey}
        onKeyUp={sync}
        onClick={sync}
        onBlur={() => setTimeout(() => setClosed(true), 150)}
        onFocus={() => setClosed(false)}
      />
      {open ? (
        <div id={listId} role="listbox" aria-label={t("punch.mentionPeople")} className={cx("m-mention-menu", up && "m-mention-menu-up")}>
          {full ? <div className="m-mention-note">{t("punch.mentionMax")}</div> : null}
          {!full && options.map((p, i) => (
            <button
              type="button"
              key={p.userId}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => { e.preventDefault(); pick(p); }}
              onMouseEnter={() => setActive(i)}
            >
              <AtSign size={13} />
              <span><b>{p.displayName}</b>{p.companyName ? <small> · {p.companyName}</small> : null}</span>
            </button>
          ))}
        </div>
      ) : null}
      {q && !open && !closed && q.query ? <div className="m-mention-menu m-mention-empty">{t("punch.mentionNobody")}</div> : null}
    </div>
  );
}

/** A comment's words with each mentioned person's "@Name" highlighted. */
export function MentionText({ body, mentions }: { body: string; mentions: MentionPerson[] }): ReactNode {
  const names = mentions.map((m) => m.displayName).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!names.length) return body;
  const re = new RegExp(`@(${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "g");
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of body.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push(body.slice(last, at));
    out.push(<mark key={`${at}`} className="m-mention">{m[0]}</mark>);
    last = at + m[0].length;
  }
  if (last < body.length) out.push(body.slice(last));
  return out;
}
