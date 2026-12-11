// The decisions behind the topic chip row (chips-r5.md): widths, which way a chip widens, how far the row must scroll to keep a chip
// clear of the fades, which chip an arrow key lands on. Pure numbers in, numbers out — the DOM work (measuring, writing widths,
// timers, scrolling) is useChipRow.ts, which calls these. Tested in chipRow.test.ts.

/** The edge fade, in px: also the scroll padding, so a chip kept in view ends clear of it. */
export const FADE = 24;
/** The scroller's own padding at its start (room for a focus ring), in px. */
export const SCROLLER_PAD_START = 3;
/** Gap between chips, in px (the row's `gap`). */
export const CHIP_GAP = 6;

/** Rest caps (today's values): a chip shows its whole title up to this, then truncates with an ellipsis. */
export const CAP_NORMAL = 260;
export const CAP_WAITING = 220;
export const CAP_SELECTED = 300;

export const WIDEN_MS = 200; // the width transition (topics.css)
export const HOVER_DELAY_MS = 120; // pointer must rest this long before a chip widens
export const LEAVE_DELAY_MS = 250; // pointer must be off the row this long before widened chips ease back
export const LABEL_DELAY_MS = 300; // reduced motion: the title label shows after this (0 while one is showing)

/** A chip's cap at rest. */
export function capFor(selected: boolean, waiting: boolean): number {
  return selected ? CAP_SELECTED : waiting ? CAP_WAITING : CAP_NORMAL;
}

/** Rest width: the whole title up to the cap and up to the room there is. `room` may be Infinity. */
export function restWidth(full: number, cap: number, room: number): number {
  return Math.min(full, cap, room);
}

/** At rest the pinned chips take at most half the row; each is at most ½ row ÷ n (minimum 96 px) once the gaps are taken off. */
export function pinnedCap(rowWidth: number, n: number): number {
  if (n <= 0) return 0;
  return Math.max(96, Math.floor((rowWidth * 0.5 - CHIP_GAP * (n - 1)) / n));
}

/** A pinned chip widens to its whole title, but never past ¾ of the row. */
export function pinnedWideRoom(rowWidth: number): number {
  return Math.floor(rowWidth * 0.75);
}

/** What fits between the two fades in the scrolling part: a chip there is never wider than this, at rest or widened. */
export function scrollerRoom(scrollerClientWidth: number): number {
  return Math.max(0, scrollerClientWidth - SCROLLER_PAD_START - 2 * FADE);
}

/** Would a chip starting at `chipLeft` and widened to `wideWidth` pass the right fade? Then it grows to the left instead. */
export function growsLeft(chipLeft: number, wideWidth: number, visibleRight: number): boolean {
  return chipLeft + wideWidth > visibleRight + 0.5;
}

/**
 * Where the right edge of a chip that grows to the left ends: at the visible edge (the right fade), but never left of the pointer
 * (plus a little) — a chip you are on stays under you even when you reached it inside the fade — and never right of where it was.
 */
export function leftGrowthTarget(startRight: number, visibleRight: number, pointerX: number): number {
  return Math.min(startRight, Math.max(visibleRight, pointerX + 16));
}

/**
 * How far the row must scroll, frame by frame, while a chip widens to the left so that its right edge follows the straight path
 * from `fromRight` to `targetRight` as the widening progresses (`progress` 0..1). Positive = scroll right.
 */
export function leftGrowthScroll(currentRight: number, fromRight: number, targetRight: number, progress: number): number {
  const p = Math.min(1, Math.max(0, progress));
  return currentRight - (fromRight + (targetRight - fromRight) * p);
}

/** Widening progress of a chip, 0 at rest width and 1 at its widened width. */
export function widenProgress(width: number, rest: number, wide: number): number {
  const span = wide - rest;
  return Math.min(1, Math.max(0, (width - rest) / (span || 1)));
}

type Span = { left: number; right: number };

/**
 * How far to scroll the row (positive = right) so a chip sits clear of both fades. `width` is the chip's width once its widening ends,
 * so the scroll can start together with the widening. A chip wider than the space between the fades is lined up on its left edge.
 */
export function revealDelta(chip: Span, row: Span, fade: number, width?: number): number {
  const right = chip.left + (width ?? chip.right - chip.left);
  const toLeft = chip.left - row.left - fade;
  if (chip.left < row.left + fade) return Math.abs(toLeft) < 1 ? 0 : toLeft;
  if (right > row.right - fade) {
    const dx = Math.min(right - row.right + fade, toLeft);
    return Math.abs(dx) < 1 ? 0 : dx;
  }
  return 0;
}

/** The chip an arrow key lands on, wrapping at the ends; null for any other key (the caller then leaves the event alone). */
export function nextIndex(i: number, n: number, key: string): number | null {
  if (n <= 0 || i < 0) return null;
  switch (key) {
    case "ArrowRight":
      return (i + 1) % n;
    case "ArrowLeft":
      return (i - 1 + n) % n;
    case "Home":
      return 0;
    case "End":
      return n - 1;
    default:
      return null;
  }
}

/** A wheel event in px of sideways scroll: the larger of the two axes, lines → 16 px, pages → the row's width. */
export function wheelScrollX(e: { deltaX: number; deltaY: number; deltaMode: number }, pageWidth: number): number {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? pageWidth : 1;
  return (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit;
}

/** Left edge of the reduced-motion title label: aligned with the chip, kept inside the window. */
export function labelLeft(chipLeft: number, labelWidth: number, viewportWidth: number, margin = 8): number {
  return Math.max(margin, Math.min(chipLeft, viewportWidth - labelWidth - margin));
}
