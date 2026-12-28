// M527.Chip — the chip/segmented-chip chrome primitive (BET-615, stage 2).
//
// Two components in one file: `Chip` (a single labelled chip, optionally in an
// "on"/active state) and `SplitChip` (two segments sharing one shell, with an
// optional accent on the right). They share the shell metrics and must not
// diverge, so they live together and own the ONE shared chrome with NO
// `className` escape hatch (epic standing decision 3): a caller cannot shear
// the height, radius, padding or tone, so the chip family can only drift if
// Chip.tsx itself is retuned.
//
// Chrome contract (BET-529 inventory): 29px hit area (`h-[29px]`), `--r-md`
// radius (`rounded-md`), 11px inline padding (`px-[11px]`) and a 6px gap
// (`gap-[6px]`) — the two off-grid px this primitive carries — plus `text-meta`
// chrome. Both chips run at `font-normal`. `Chip` toggles between the rest
// tone (`CHIP_REST`, a bordered soft chip) and the "on" tone (`CHIP_ON`, accent
// border on an accent-bg surface — e.g. an enabled worktree). `SplitChip`
// takes the rest tone for its shell and divides it with a `border-l` divider;
// `rightAccent` colours the right segment with `--accent-tx` (colour only — no
// weight change).
//
// Split rule (BET-634): hover is a fill on BOTH (`hover:bg-fill-hover`). On
// `Chip` the whole chip fills; on `SplitChip` only the hovered segment does,
// so a split control still tells you which half you're about to click. The
// border is the whole shell's (`wm-tone-chip`).
//
// Icons are the caller's job (a lucide icon at `size={13}`); the primitive does
// not style children beyond reserving the gap. There is deliberately no size
// prop: the spec has one chip size only.

import type { ReactNode, RefObject } from "react";

const CHIP_SHELL =
  "inline-flex items-center h-[29px] rounded-md border whitespace-nowrap " +
  "text-meta font-normal leading-none transition-colors";
const CHIP_REST = "border-border bg-bg-soft text-text-muted";
// `wm-tone-chip`: the hover/focus border in the status colour (workPrimitives.css). Resting chips only.
const CHIP_HOVER = "wm-tone-chip hover:bg-fill-hover hover:text-text";
const CHIP_ON = "border-accent bg-accent-bg text-accent-tx";
const CHIP_PAD = "gap-[6px] px-[11px]";

export function Chip({
  on = false,
  onClick,
  title,
  children,
  hook,
  disabled = false,
  pressed,
  label,
}: {
  /** The "on"/active state — accent border + accent-bg surface. Default off. */
  on?: boolean;
  onClick?: () => void;
  /** Native `title` tooltip. */
  title?: string;
  /** The chip content (optionally a lucide icon at `size={13}`). */
  children: ReactNode;
  /**
   * A stable `manta-*` identity class for the call site (repo contract for
   * popup triggers — the visual coverage registry keys on it). This is an
   * IDENTITY hook, not a chrome class: it has no styling and cannot shear the
   * chrome, so it is not the `className` escape hatch the epic forbids.
   */
  hook?: string;
  /**
   * The control is unavailable (e.g. plan mode when the box has no `plan`
   * agent). Follows SplitChip's `extraDisabled` recipe: dimmed, no hover,
   * `cursor-not-allowed`, not clickable. Tone is resolved BEFORE the disabled
   * check so an on-but-frozen control keeps its accent and dims instead of
   * flattening to grey and lying about its state.
   */
  disabled?: boolean;
  /**
   * Selected state for a chip inside a ChipGroup. When provided, renders
   * `aria-pressed` so a group of chips is announced as a set of toggles.
   */
  pressed?: boolean;
  /** Accessible name, when the visible content alone doesn't say what a press does. */
  label?: string;
}) {
  const tone = disabled
    ? `${on ? CHIP_ON : CHIP_REST} opacity-50 cursor-not-allowed`
    : on
      ? CHIP_ON
      : `${CHIP_REST} ${CHIP_HOVER}`;
  const className = `${hook ? `${hook} ` : ""}${CHIP_SHELL} ${CHIP_PAD} ${tone}`;
  const pressedAria = pressed !== undefined ? { "aria-pressed": pressed } : {};
  return (
    <button
      type="button"
      onClick={disabled ? undefined : onClick}
      disabled={disabled}
      title={title}
      aria-label={label}
      className={className}
      {...pressedAria}
    >
      {children}
    </button>
  );
}

/**
 * A labelled set of single-select chips (a reduced form of a segmented
 * control): a `role="group"` wrapper holding one toggleable `Chip` per option,
 * the selected one `on`+`pressed`. Shares the chip primitive's one chrome and
 * adds no wrapper border/dividers — separate chips with a `gap-2`, which is
 * what the chip family is for.
 */
export function ChipGroup<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  /** Accessible name for the whole group (e.g. "Theme"). */
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}): JSX.Element {
  return (
    <div role="group" aria-label={label} className="inline-flex flex-wrap gap-2">
      {options.map((opt) => (
        <Chip
          key={opt.value}
          on={opt.value === value}
          pressed={opt.value === value}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </Chip>
      ))}
    </div>
  );
}

export function SplitChip({
  left,
  right,
  onLeftClick,
  onRightClick,
  rightAccent = false,
  leftAccent = false,
  leftTitle,
  rightTitle,
  hook,
  leftHook,
  rightHook,
  leftExpanded,
  rightExpanded,
  popup = false,
  extra,
  onExtraClick,
  extraTitle,
  extraLabel,
  extraHook,
  extraPressed,
  extraDisabled = false,
  loading = false,
  leftBtnRef,
  rightBtnRef,
}: {
  /** Left-segment content (e.g. model name + an icon). */
  left: ReactNode;
  /** Right-segment content (e.g. an effort/variant label, or a toggle). */
  right: ReactNode;
  onLeftClick: () => void;
  onRightClick: () => void;
  /** Accent the right segment (`--accent-tx` + semibold) — the split control's one accent element. */
  rightAccent?: boolean;
  /**
   * Accent the LEFT segment (`--accent-tx`, colour only) — the routed-model
   * pill uses this to mark that the model was chosen by the router rather than
   * the user. Mirrors `rightAccent`, the split control's one colour accent;
   * no weight change, same depth as the right accent.
   */
  leftAccent?: boolean;
  /** Native `title` on the left button. */
  leftTitle?: string;
  /** Native `title` on the right button. */
  rightTitle?: string;
  /** A stable `manta-*` identity class for the shell (identity only, never chrome). */
  hook?: string;
  /**
   * A stable `manta-*` identity class for the LEFT segment button. The popup
   * coverage registry (`assertSurfacesClosed`) keys on the SEGMENT buttons
   * (they carry `aria-haspopup` when `popup`), so a caller whose left segment
   * opens a popup must pass its hook here, not on the shell.
   */
  leftHook?: string;
  /** A stable `manta-*` identity class for the RIGHT segment button (see `leftHook`). */
  rightHook?: string;
  /**
   * `aria-expanded` for the left segment, reflecting whether its popup is open.
   * The popup coverage registry EXCLUDES an `aria-expanded="true"` trigger from
   * a row's closed-surface inventory, so the caller who owns the open state
   * must pass it here (a `popup` segment that never reports open reads as
   * permanently closed).
   */
  leftExpanded?: boolean;
  /** `aria-expanded` for the right segment (see `leftExpanded`). */
  rightExpanded?: boolean;
  /**
   * OPT-IN popup semantics. SplitChip is a generic split control — its two
   * segments are plain buttons and it does NOT assume either opens a popup.
   * A caller whose segments GENUINELY toggle a listbox (e.g. ModelPicker)
   * opts in to add `aria-haspopup="listbox"` to the segment button(s). A
   * caller whose left segment is a plain action and whose RIGHT segment opens
   * a listbox passes `{ right: true }` so the action button never falsely
   * claims `aria-haspopup` while the listbox segment still lands in the
   * popup-coverage registry (which keys on `[aria-haspopup]`):
   *   - `true`          → both segments.
   *   - `{ left?, right? }` → per segment.
   *   - omitted/`false` → neither (the non-popup default).
   */
  popup?: boolean | { left?: boolean; right?: boolean };
  /**
   * OPTIONAL third segment, for a boolean TOGGLE that belongs to the same
   * control (e.g. the composer's ⚡ fast-mode switch, which modifies the model
   * the other two segments describe). It is deliberately NOT a popup — it gets
   * `aria-pressed`, never `aria-haspopup`, so the popup coverage registry does
   * not count it as a surface that must be closed. Omit it and the chip is the
   * plain two-segment split.
   */
  extra?: ReactNode;
  onExtraClick?: () => void;
  /** Native `title` on the extra segment — state-dependent explanatory copy. */
  extraTitle?: string;
  /**
   * STABLE accessible name for the extra segment. Required in practice for an
   * icon-only toggle: without it the name falls back to `title`, which changes
   * with state, so the control renames itself as the user toggles it (and every
   * aria snapshot containing it churns). The label names the control; `title`
   * explains the state; `aria-pressed` carries the state itself.
   */
  extraLabel?: string;
  /** A stable `manta-*` identity class for the extra segment button. */
  extraHook?: string;
  /** `aria-pressed` for the extra segment — its on/off state. */
  extraPressed?: boolean;
  /** Render the extra segment non-interactive (dimmed, `disabled`). */
  extraDisabled?: boolean;
  /**
   * The control is still resolving what it describes. All segments drop their
   * hover affordance together and the shell reports `aria-busy` — they describe
   * ONE subject (in the composer: the model, its effort and its fast twin), so
   * a chip that looked half-live would imply the other half is known.
   *
   * Deliberately PRESENTATIONAL: it does not `disabled` the segments. A caller
   * whose segments are already inert while loading (ModelPicker's effort/toggle
   * early-return on an empty variant/fast resolution) gets that for free, and
   * one whose left segment opens a self-describing menu keeps it reachable —
   * which matters because a catalog fetch that fails leaves this state up until
   * the next remount, and a hard-disabled chip would be the user's only
   * affordance taken away.
   */
  loading?: boolean;
  /** Forwarded to the LEFT segment button (used as the model dropdown's anchor). */
  leftBtnRef?: RefObject<HTMLButtonElement>;
  /** Forwarded to the RIGHT segment button (used as the effort dropdown's anchor). */
  rightBtnRef?: RefObject<HTMLButtonElement>;
}) {
  // `aria-haspopup` is opted in per segment: `true` covers both, an object
  // covers whichever segment it names, omitted/`false` covers neither.
  const popupLeft = popup === true || (typeof popup === "object" && popup.left === true);
  const popupRight = popup === true || (typeof popup === "object" && popup.right === true);
  const leftListbox = popupLeft ? { "aria-haspopup": "listbox" as const } : {};
  const rightListbox = popupRight ? { "aria-haspopup": "listbox" as const } : {};
  const leftAria = leftExpanded !== undefined ? { "aria-expanded": leftExpanded } : {};
  const rightAria = rightExpanded !== undefined ? { "aria-expanded": rightExpanded } : {};
  const idle = loading ? " cursor-default" : " hover:bg-fill-hover hover:text-text";
  const leftClass =
    `${leftHook ? `${leftHook} ` : ""}inline-flex items-center ${CHIP_PAD} h-full${idle}` +
    `${leftAccent && !loading ? " text-accent-tx" : ""}`;
  // `rightAccent` is a COLOUR accent only. It used to add `font-semibold` too,
  // which made the effort label the heaviest text in the composer — the accent
  // already carries the emphasis, and the extra weight only shouted.
  const rightClass =
    `${rightHook ? `${rightHook} ` : ""}inline-flex items-center ${CHIP_PAD} h-full border-l border-border` +
    `${loading ? " cursor-default" : " hover:bg-fill-hover"}${rightAccent && !loading ? " text-accent-tx" : ""}`;
  // The toggle segment shares the divider + padding of the right segment, so
  // the three read as one control. Only its TONE differs, across three states
  // that must be told apart at a glance:
  //
  //   on        → accent (matching CHIP_ON's text)
  //   off       → --tx3, and it lights up on hover — the affordance IS the hover
  //   disabled  → --tx4 AND half-opacity, no hover, `cursor-not-allowed`
  //
  // Colour alone was not enough: --tx3 vs --tx4 is one step apart and the
  // toggle read as merely "off" when it was actually unavailable, so people
  // clicked it and nothing happened. Opacity is the second, unmistakable
  // channel (the caller is expected to swap the glyph too — see ModelPicker's
  // Zap/ZapOff). Tone is resolved BEFORE the disabled check so a control that
  // is on-but-frozen keeps its accent and dims, instead of flattening to grey
  // and lying about its state.
  const extraTone = extraPressed
    ? "text-accent-tx"
    : extraDisabled
      ? "text-text-quiet"
      : "text-text-faint";
  const extraInteraction = loading
    ? "cursor-default"
    : extraDisabled
      ? "opacity-50 cursor-not-allowed"
      : extraPressed
        ? "hover:bg-fill-hover"
        : "hover:bg-fill-hover hover:text-text";
  const extraClass =
    `${extraHook ? `${extraHook} ` : ""}inline-flex items-center ${CHIP_PAD} h-full border-l border-border ` +
    `${extraTone} ${extraInteraction}`;
  return (
    <div
      className={`${hook ? `${hook} ` : ""}${CHIP_SHELL} p-0 overflow-hidden ${CHIP_REST}${loading ? "" : " wm-tone-chip"}`}
      aria-busy={loading || undefined}
    >
      <button ref={leftBtnRef} type="button" onClick={onLeftClick} title={leftTitle} className={leftClass} {...leftListbox} {...leftAria}>
        {left}
      </button>
      {right !== undefined && (
        <button ref={rightBtnRef} type="button" onClick={onRightClick} title={rightTitle} className={rightClass} {...rightListbox} {...rightAria}>
          {right}
        </button>
      )}
      {extra !== undefined && (
        <button
          type="button"
          onClick={onExtraClick}
          title={extraTitle}
          aria-label={extraLabel}
          // `aria-pressed` is dropped while loading: the toggle's state is a
          // property of a model we haven't resolved, so reporting `false` would
          // assert "off" rather than "unknown".
          disabled={extraDisabled}
          aria-pressed={loading ? undefined : extraPressed}
          className={extraClass}
        >
          {extra}
        </button>
      )}
    </div>
  );
}
