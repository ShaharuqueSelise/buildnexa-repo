// A text field with the app's own suggestion list under it, in place of the browser's <datalist>
// (which Chrome draws in its own white box and font). Typing filters the list; arrow keys move,
// Enter or a click takes a line, Escape closes; anything typed stays free text. The list is the
// Select's popover (m-select-pop / m-select-item in m.css), so it looks like every other list.
import * as Popover from "@radix-ui/react-popover";
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { cx } from "./ui";

/** A line of the list: the text that goes into the field, and an optional note beside it (a name, a title). */
export type Suggestion = string | { value: string; label?: string };

export type SuggestInputProps = {
  value: string;
  onChange: (value: string) => void;
  /** Earlier answers to offer; the ones in `exclude` and the current value are left out. */
  suggestions: Suggestion[];
  exclude?: string[];
  /** How many lines show at most (the newest first, as given). */
  limit?: number;
  placeholder?: string;
  maxLength?: number;
  className?: string;
  id?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  onBlur?: () => void;
  /** Keys the list did not use (Enter with nothing highlighted, say) go on to the caller. */
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
};

export function SuggestInput({ value, onChange, suggestions, exclude, limit = 8, placeholder, maxLength, className, id, autoFocus, disabled, onBlur, onKeyDown: onKeyDownProp }: SuggestInputProps) {
  const listId = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(-1);

  const needle = value.trim().toLowerCase();
  const skip = new Set((exclude ?? []).map((x) => x.trim().toLowerCase()));
  const options = suggestions
    .map((s) => (typeof s === "string" ? { value: s.trim(), label: "" } : { value: s.value.trim(), label: s.label?.trim() ?? "" }))
    .filter((o, i, all) => o.value && all.findIndex((x) => x.value === o.value) === i && !skip.has(o.value.toLowerCase()) && o.value.toLowerCase() !== needle
      && (!needle || o.value.toLowerCase().includes(needle) || o.label.toLowerCase().includes(needle)))
    .slice(0, limit);
  const open = focused && !dismissed && !disabled && options.length > 0;

  // A new value or a new list starts the keyboard position over.
  useEffect(() => { setActive(-1); setDismissed(false); }, [value]);

  function pick(s: string) {
    onChange(s);
    setDismissed(true);
  }
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (!open) {
      if (e.key === "ArrowDown" && options.length) { setDismissed(false); setActive(0); e.preventDefault(); }
      else onKeyDownProp?.(e);
      return;
    }
    const picked = active >= 0 ? options[active] : undefined;
    if (e.key === "ArrowDown") { setActive((i) => (i + 1) % options.length); e.preventDefault(); }
    else if (e.key === "ArrowUp") { setActive((i) => (i <= 0 ? options.length - 1 : i - 1)); e.preventDefault(); }
    else if (e.key === "Enter" && picked) { pick(picked.value); e.preventDefault(); }
    else if (e.key === "Escape") { setDismissed(true); e.stopPropagation(); }
    else onKeyDownProp?.(e);
  }

  return (
    <Popover.Root open={open}>
      <Popover.Anchor asChild>
        <div ref={anchor} className="m-suggest">
          <input
            id={id}
            className={cx("m-input", className)}
            value={value}
            placeholder={placeholder}
            maxLength={maxLength}
            autoFocus={autoFocus}
            disabled={disabled}
            autoComplete="off"
            role="combobox"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            aria-autocomplete="list"
            onChange={(e) => onChange(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => { setFocused(false); onBlur?.(); }}
            onKeyDown={onKeyDown}
          />
        </div>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          className="m-select-pop m-suggest-pop"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          // The field itself is outside the list: typing in it must not count as leaving.
          onInteractOutside={(e) => { if (anchor.current?.contains(e.target as Node)) e.preventDefault(); }}
        >
          <ul id={listId} role="listbox" className="m-select-list m-suggest-list">
            {options.map((o, i) => (
              <li
                key={o.value}
                role="option"
                aria-selected={i === active}
                className="m-select-item m-suggest-item"
                data-highlighted={i === active ? "" : undefined}
                // mousedown, not click: the field keeps its focus, so no blur fires before the pick.
                onMouseDown={(e) => { e.preventDefault(); pick(o.value); }}
                onMouseEnter={() => setActive(i)}
              >
                <span className="m-suggest-value">{o.value}</span>
                {o.label ? <span className="m-suggest-label">{o.label}</span> : null}
              </li>
            ))}
          </ul>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
