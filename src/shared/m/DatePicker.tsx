// The app's date field: a masked date input (dd/mm/yyyy in Europe, mm/dd/yyyy in the US, after the
// project's locale) with a calendar popover
// (docs/design/research/DATE_PICKER_OPTIONS.md; react-day-picker v10 in a Radix popover, chosen
// 6 Dec 2026 over React Aria for weight). Values stay the ISO "yyyy-mm-dd" strings the forms, the
// Functions and the schemas already use, so swapping an <input type="date"> for this changes nothing
// else. The calendar is unstyled by the library: every part is an m-dp-* / m-cal-* rule in m.css on
// our tokens, mapped through DayPicker's classNames.
import * as Popover from "@radix-ui/react-popover";
import { CalendarDays, ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { DayPicker } from "react-day-picker";
import { de, enGB } from "react-day-picker/locale";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { cx, useFieldLabelId } from "./ui";
import { dateOrder, uiLocale, weekStartsOn } from "../../lib/region";
import type { DateOrder } from "../../lib/region";

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
/** ISO string to a local Date at noon (no DST edge); anything else is undefined. */
export function isoToDate(s?: string): Date | undefined {
  const m = s ? ISO.exec(s) : null;
  if (!m) return undefined;
  const [y, mo, day] = [+(m[1] ?? 0), +(m[2] ?? 0), +(m[3] ?? 0)];
  const d = new Date(y, mo - 1, day, 12);
  return d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === day ? d : undefined;
}
const pad = (n: number) => String(n).padStart(2, "0");
export function dateToIso(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const SEP: Record<DateOrder, string> = { dmy: "/", mdy: "/", ymd: "-" };
const PLACEHOLDER: Record<DateOrder, string> = { dmy: "dd/mm/yyyy", mdy: "mm/dd/yyyy", ymd: "yyyy-mm-dd" };
/** "2026-12-15" → "15/12/2026", "12/15/2026" or "2026-12-15" for the field, after the locale's order. */
function isoToMask(s: string, order: DateOrder): string {
  const m = ISO.exec(s);
  if (!m) return "";
  const [y, mo, d] = [m[1] ?? "", m[2] ?? "", m[3] ?? ""];
  const sep = SEP[order];
  return order === "mdy" ? `${mo}${sep}${d}${sep}${y}` : order === "ymd" ? `${y}${sep}${mo}${sep}${d}` : `${d}${sep}${mo}${sep}${y}`;
}
/** Digits typed so far → the masked text with the separators put in as the person types. */
function digitsToMask(digits: string, order: DateOrder): string {
  const d = digits.slice(0, 8);
  const sep = SEP[order];
  if (order === "ymd") {
    if (d.length <= 4) return d;
    if (d.length <= 6) return `${d.slice(0, 4)}${sep}${d.slice(4)}`;
    return `${d.slice(0, 4)}${sep}${d.slice(4, 6)}${sep}${d.slice(6)}`;
  }
  if (d.length <= 2) return d;
  if (d.length <= 4) return `${d.slice(0, 2)}${sep}${d.slice(2)}`;
  return `${d.slice(0, 2)}${sep}${d.slice(2, 4)}${sep}${d.slice(4)}`;
}
/** Eight typed digits → ISO when they make a real date, else null. */
function digitsToIso(digits: string, order: DateOrder): string | null {
  if (digits.length !== 8) return null;
  const iso = order === "ymd" ? `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`
    : order === "mdy" ? `${digits.slice(4, 8)}-${digits.slice(0, 2)}-${digits.slice(2, 4)}`
    : `${digits.slice(4, 8)}-${digits.slice(2, 4)}-${digits.slice(0, 2)}`;
  return isoToDate(iso) ? iso : null;
}

export type DatePickerProps = {
  value: string;
  onChange: (iso: string) => void;
  /** ISO bounds, as min/max were on the input. */
  min?: string;
  max?: string;
  disabled?: boolean;
  /** An × in the field clears it (off for required dates). */
  clearable?: boolean;
  className?: string;
  id?: string;
  "aria-label"?: string;
  placeholder?: string;
  /** The locale for the typed order and the calendar; default the current project's (uiLocale). */
  locale?: string;
};

// DayPicker's slots → our classes (m.css). Keys are DayPicker's own slot names.
const CLASSES = {
  root: "m-cal",
  months: "m-cal-months",
  month: "m-cal-month",
  month_caption: "m-cal-cap",
  caption_label: "m-cal-title",
  nav: "m-cal-navbar",
  button_previous: "m-cal-nav",
  button_next: "m-cal-nav",
  chevron: "m-cal-chev",
  month_grid: "m-cal-grid",
  weekdays: "m-cal-dows",
  weekday: "m-cal-dow",
  week: "m-cal-week",
  day: "m-cal-day",
  day_button: "m-cal-daybtn",
  selected: "m-cal-day-sel",
  today: "m-cal-day-today",
  outside: "m-cal-day-out",
  disabled: "m-cal-day-off",
  hidden: "m-cal-day-hidden",
  focused: "m-cal-day-focus"
};

export function DatePicker({ value, onChange, min, max, disabled, clearable = true, className, id, "aria-label": ariaLabel, placeholder, locale }: DatePickerProps) {
  const fieldLabelId = useFieldLabelId();
  const { t, language } = useT();
  const [open, setOpen] = useState(false);
  const textRef = useRef<HTMLInputElement>(null);
  const tag = locale ?? uiLocale();
  const order = dateOrder(tag);
  // What the field shows: the value formatted, or what is being typed until it makes a date.
  const [text, setText] = useState(() => isoToMask(value, order));
  useEffect(() => { setText(isoToMask(value, order)); }, [value, order]);

  const selected = isoToDate(value);
  const minDate = isoToDate(min);
  const maxDate = isoToDate(max);
  const inRange = (iso: string) => (!min || iso >= min) && (!max || iso <= max);

  function onType(raw: string) {
    const digits = raw.replace(/\D/g, "").slice(0, 8);
    setText(digitsToMask(digits, order));
    if (digits.length === 0) { if (value) onChange(""); return; }
    const iso = digitsToIso(digits, order);
    if (iso && inRange(iso) && iso !== value) onChange(iso);
  }
  // Leaving the field with a half-typed or impossible date puts the real value back.
  function onBlur() { setText(isoToMask(value, order)); }

  const disabledDays = [
    ...(minDate ? [{ before: minDate }] : []),
    ...(maxDate ? [{ after: maxDate }] : [])
  ];

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      {/* The calendar lines up with the field's left edge, not with the small button that opens it. */}
      <Popover.Anchor asChild>
      <div className={cx("m-input m-dp-field", disabled && "m-dp-disabled", className)} data-state={open ? "open" : "closed"}>
        <input
          ref={textRef}
          id={id}
          className="m-dp-text"
          inputMode="numeric"
          autoComplete="off"
          placeholder={placeholder ?? PLACEHOLDER[order]}
          value={text}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabel ? undefined : fieldLabelId}
          onChange={(e) => onType(e.target.value)}
          onBlur={onBlur}
        />
        {/* The × unmounts itself once the value is gone, so focus moves to the text (not to the page). */}
        {clearable && value && !disabled ? (
          <button type="button" className="m-dp-btn" aria-label={t("dp.clear")} onClick={() => { onChange(""); textRef.current?.focus(); }}><X size={14} /></button>
        ) : null}
        <Popover.Trigger asChild>
          <button type="button" className="m-dp-btn m-dp-open" aria-label={t("dp.open")} disabled={disabled}><CalendarDays size={16} /></button>
        </Popover.Trigger>
      </div>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content className="m-dp-pop" align="start" sideOffset={6} collisionPadding={8}>
          <DayPicker
            mode="single"
            locale={language === "de" ? de : enGB}
            weekStartsOn={weekStartsOn(tag)}
            showOutsideDays
            selected={selected}
            defaultMonth={selected ?? minDate ?? new Date()}
            disabled={disabledDays.length ? disabledDays : undefined}
            onSelect={(d) => { onChange(d ? dateToIso(d) : ""); setOpen(false); }}
            classNames={CLASSES}
            formatters={{ formatWeekdayName: (d) => d.toLocaleDateString(tag, { weekday: "short" }).slice(0, 2), formatCaption: (d) => d.toLocaleDateString(tag, { month: "long", year: "numeric" }) }}
            components={{ Chevron: ({ orientation }) => (orientation === "left" ? <ChevronLeft size={16} /> : <ChevronRight size={16} />) }}
            autoFocus
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
