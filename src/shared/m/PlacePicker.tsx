// The place picker (Block E, Part 1): a select over the project's Building › Level › Room tree
// (Project settings › Places). Buildings are option groups, the building itself the first option,
// levels and rooms indented under it. Pages show it only when the project has places and keep the
// free-text location beside it, so a project without a tree works as before.
import type { Place } from "../../lib/places";
import { placePath, placeTree } from "../../lib/places";
import { cx } from "./ui";

export function PlacePicker({ places, value, onChange, placeholder, disabled, className, id, autoFocus, onBlur }: {
  places: Place[]; value: string; onChange: (code: string) => void; placeholder: string; disabled?: boolean; className?: string; id?: string; autoFocus?: boolean; onBlur?: () => void;
}) {
  const tree = placeTree(places);
  const known = places.some((p) => p.code === value);
  return (
    <select id={id} className={cx("m-input", className)} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} autoFocus={autoFocus} onBlur={onBlur}>
      <option value="">{placeholder}</option>
      {value && !known ? <option value={value}>{value}</option> : null}
      {tree.map((b) => (
        <optgroup key={b.code} label={b.name || b.code}>
          <option value={b.code}>{b.name || b.code}</option>
          {b.children.map((l) => (
            <>
              <option key={l.code} value={l.code}>{`  ${l.name || l.code}`}</option>
              {l.children.map((r) => <option key={r.code} value={r.code}>{`    ${r.name || r.code}`}</option>)}
            </>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** The place's path as text, with the free-text location after it when both are set. */
export function placeLabel(placeCode: string | undefined, location: string | undefined, places: Place[]): string {
  const path = placePath(placeCode, places) || (placeCode ?? "");
  return [path, location].filter(Boolean).join(" · ");
}
