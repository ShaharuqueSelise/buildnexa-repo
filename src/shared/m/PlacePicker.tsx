// The place picker (Block E, Part 1): a select over the project's Building › Level › Room tree
// (Project settings › Places). Buildings are groups, the building itself the first row, levels and
// rooms indented under it; built on the shared SelectShell so it looks like every other select.
// Pages show it only when the project has places and keep the free-text location beside it, so a
// project without a tree works as before.
import { Fragment } from "react";
import type { Place } from "../../lib/places";
import { placePath, placeTree } from "../../lib/places";
import * as RSelect from "@radix-ui/react-select";
import { SelectItem, SelectShell } from "./ui";

export function PlacePicker({ places, value, onChange, placeholder, disabled, className, id, autoFocus, onBlur }: {
  places: Place[]; value: string; onChange: (code: string) => void; placeholder: string; disabled?: boolean; className?: string; id?: string; autoFocus?: boolean; onBlur?: () => void;
}) {
  const tree = placeTree(places);
  const known = places.some((p) => p.code === value);
  return (
    <SelectShell value={value} onChange={onChange} placeholder={placeholder} disabled={disabled} className={className} id={id} autoFocus={autoFocus} onBlur={onBlur}>
      <SelectItem value="" label={placeholder} />
      {value && !known ? <SelectItem value={value} label={value} /> : null}
      {tree.map((b) => (
        <RSelect.Group key={b.code}>
          <RSelect.Label className="m-select-group">{b.name || b.code}</RSelect.Label>
          <SelectItem value={b.code} label={b.name || b.code} />
          {b.children.map((l) => (
            <Fragment key={l.code}>
              <SelectItem value={l.code} label={l.name || l.code} className="m-select-l1" />
              {l.children.map((r) => <SelectItem key={r.code} value={r.code} label={r.name || r.code} className="m-select-l2" />)}
            </Fragment>
          ))}
        </RSelect.Group>
      ))}
    </SelectShell>
  );
}

/** The place's path as text, with the free-text location after it when both are set. */
export function placeLabel(placeCode: string | undefined, location: string | undefined, places: Place[]): string {
  const path = placePath(placeCode, places) || (placeCode ?? "");
  return [path, location].filter(Boolean).join(" · ");
}
