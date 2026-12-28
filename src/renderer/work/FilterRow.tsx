// One labelled row of filter chips (round 7c, round 9 §2): toggle buttons in a group named by its label. Shared by the Artifacts screens and the Schedules list. A chip may carry a count.

import { useId, type ReactNode } from "react";

export type FilterChip = { value: string; label: string; on: boolean; count?: number };

export function FilterRow({ label, chips, onPick, children }: { label: string; chips: FilterChip[]; onPick: (value: string) => void; children?: ReactNode }) {
  const id = useId();
  return (
    <div className="wm-frow">
      <span className="wm-flab" id={id}>
        {label}
      </span>
      <div className="wm-fchips" role="group" aria-labelledby={id}>
        {chips.map((c) => (
          <button key={c.value} type="button" className="wm-tone-chip" aria-pressed={c.on} onClick={() => onPick(c.value)}>
            {c.label}
            {c.count != null && <span className="wm-fn">{c.count}</span>}
          </button>
        ))}
      </div>
      {children}
    </div>
  );
}
