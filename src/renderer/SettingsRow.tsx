// M527.SettingsRow — the settings-row chrome primitive (BET-614, stage 5).
//
// Owns the ONE shared chrome for a settings row: a name (label) plus optional
// help text on the left, and a caller-supplied control on the right, separated
// by a row divider. NO `className` escape hatch (epic standing decision 3). A
// caller cannot shear the flex row layout, the label/help block, the trailing
// divider or the right-aligned control slot.
//
// The control (`children`) is the caller's job — e.g. a `Toggle`, a segmented
// control, or an `input`. The primitive owns the row chrome and the `gap-2`
// inside the control slot.
//
// The settings panel's schema rows (ToggleField, SegmentedField, and the
// plugins/launcher checkbox rows in Settings.tsx) adopt this primitive.
//
// Accepted divergence (BET-614 stage 5): the spec's name line-height is 1.4;
// `text-body` is 14px/1.5. We use `text-body` and do not invent an arbitrary
// line-height — the 0.1 delta is recorded under "Accepted divergences" in
// docs/screens/settings/conformance.md. Its off-grid px are the 2px control
// top-padding and the 3px help top-margin (plus the 12.5px help text, whose
// decimal tail reads as 5px).

import type { ReactNode } from "react";

const ROW =
  "flex items-start gap-5 py-3 border-b border-border-subtle last:border-b-0";
const LAB = "flex-1 min-w-0";
const NAME = "block text-body font-medium text-text";
const HELP = "block text-[12.5px] leading-[1.5] text-text-faint mt-[3px] max-w-[62ch]";
const CTL = "shrink-0 flex items-center gap-2 pt-[2px]";

// The row also carries `wm-*` hooks (settingsWm.css: label, one muted line, the control on the right).
const WM = { row: "wm-srow ", lab: "wm-slab ", name: "wm-sname ", help: "wm-shelp ", ctl: "wm-sctl " } as const;

export function SettingsRow({
  name,
  help,
  children,
}: {
  /** The setting's name — the bold label on the left of the row. */
  name: ReactNode;
  /** Optional help text shown below the name. */
  help?: ReactNode;
  /** The control — e.g. a Toggle, a segmented control, or an input. */
  children: ReactNode;
}) {
  return (
    <div className={WM.row + ROW}>
      <span className={WM.lab + LAB}>
        <span className={WM.name + NAME}>{name}</span>
        {help != null && <span className={WM.help + HELP}>{help}</span>}
      </span>
      <span className={WM.ctl + CTL}>{children}</span>
    </div>
  );
}

/**
 * A block of explanatory text with a button beside it (Backup, Danger zone, Run setup again…): a row of the one pattern, `name` as the label, the text as the
 * muted line, the button on the right.
 */
export function ActionRow({
  name,
  help,
  children,
}: {
  /** The row's label. */
  name: ReactNode;
  /** The explanation. */
  help: ReactNode;
  /** The control: a button, usually. */
  children: ReactNode;
}) {
  return (
    <SettingsRow name={name} help={help}>
      {children}
    </SettingsRow>
  );
}
