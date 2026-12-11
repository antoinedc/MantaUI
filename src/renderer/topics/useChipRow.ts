// The behaviour of the topic chip row (chips-r5.md; prototype docs/screens/consolidated-work/chips-r5.html): it owns refs and timers, the
// numbers come from chipRow.ts. What it does:
//
//  - measures every chip's whole-title width and pins each chip to a pixel width (its rest width, or its widened width). The desktop
//    ships Chromium 126, which has no `interpolate-size`, so the 200 ms ease is a `width` transition between two measured lengths
//    (modern-web-guidance `single-line-overflow` / `animate-to-intrinsic-sizes` fallback, made exact by measuring);
//  - widens the chip the pointer rests on, keeps widened chips wide until the pointer leaves the row, and when there is no room on the
//    right grows the chip to the left while the row scrolls so the chip stays under the pointer;
//  - keeps the selected chip, and the keyboard-focused one, clear of the edge fades (`scrollTo` on the row only: Chromium 126 has no
//    `scrollIntoView({container})`, and without it the call can scroll the chat);
//  - when the pointer leaves the row, goes back to where the row was when the pointer came in (a chip that widened to the left had scrolled
//    it) — but never so far that the selected chip, or the one with keyboard focus, ends under a fade (`undoTarget`);
//  - maps a vertical wheel over an overflowing row to a sideways scroll;
//  - under reduced motion changes no chip's width: a label above the chip shows the whole title instead.
//
// Only refs and timers live here — nothing in this hook sets React state except the roving tab stop (`onFocusChip`), so hovering never
// re-renders anything.

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import {
  FADE,
  HOVER_DELAY_MS,
  LABEL_DELAY_MS,
  LEAVE_DELAY_MS,
  WIDEN_MS,
  capFor,
  growsLeft,
  labelLeft,
  layoutSpans,
  leftGrowthScroll,
  leftGrowthTarget,
  nextIndex,
  pinnedCap,
  pinnedWideRoom,
  restWidth,
  revealDelta,
  scrollerRoom,
  undoTarget,
  wheelScrollX,
  widenProgress,
} from "./chipRow";

type Sizes = { rest: number; wide: number; truncated: boolean };

/** How long the row follows a chip that grows to the left (a little over the 200 ms width transition). */
const LEFT_GROWTH_FRAME_MS = 320;

const CHIP = ".manta-topic-chip";

const reducedMotion = (): boolean => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export type ChipRowRefs = {
  row: RefObject<HTMLDivElement>;
  scroller: RefObject<HTMLDivElement>;
  label: RefObject<HTMLDivElement>;
};

/**
 * @param present   the row is drawn (there is at least one chip)
 * @param signature changes whenever a chip's text, status, order or selection changes: the widths are measured again
 * @param selectedId the selected topic: kept in view
 * @param onFocusChip told which chip took the focus (the roving tab stop)
 * @param nativeFocusgroup the browser's own `focusgroup` moves the focus between chips: the arrow-key fallback is then not installed
 */
export function useChipRow(
  refs: ChipRowRefs,
  { present, signature, selectedId, onFocusChip, nativeFocusgroup }: { present: boolean; signature: string; selectedId: string | null; onFocusChip: (id: string) => void; nativeFocusgroup: boolean },
) {
  const state = useRef({
    wide: new Set<string>(), // chips the pointer or keyboard widened; kept across re-renders so a click never makes the row jump
    sizes: new Map<string, Sizes>(),
    measure: () => {},
    keepSelected: (_smooth: boolean) => {},
    prevSelected: selectedId as string | null,
  }).current;
  const onFocusRef = useRef(onFocusChip);
  onFocusRef.current = onFocusChip;
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  // ---- measuring: after every render that changes a chip, before paint ----
  useLayoutEffect(() => {
    const row = refs.row.current;
    const scroller = refs.scroller.current;
    if (!present || !row || !scroller) return;
    const chips = () => [...row.querySelectorAll<HTMLElement>(CHIP)];
    const idOf = (c: HTMLElement) => c.dataset.topicId ?? "";

    state.measure = () => {
      const rowWidth = row.clientWidth;
      if (rowWidth === 0) return; // not on screen (a hidden pane): measured when the row gets its width (the ResizeObserver below)
      const all = chips();
      row.dataset.measuring = "1"; // transitions off while the widths are rewritten
      for (const c of all) c.style.width = "max-content";
      const full = all.map((c) => Math.ceil(c.getBoundingClientRect().width));
      const reduced = reducedMotion();
      const apply = (c: HTMLElement, rest: number, wide: number) => {
        const id = idOf(c);
        const truncated = wide > rest + 0.5;
        const keep = state.wide.has(id) && truncated && !reduced;
        state.sizes.set(id, { rest, wide, truncated });
        c.dataset.wide = keep ? "1" : "0";
        c.style.width = `${keep ? wide : rest}px`;
      };
      const isSelected = (c: HTMLElement) => c.getAttribute("aria-pressed") === "true";
      const cap = (c: HTMLElement) => capFor(isSelected(c), c.dataset.status === "waiting");
      const pinned = all.filter((c) => !scroller.contains(c));
      const pCap = pinnedCap(rowWidth, pinned.length);
      all.forEach((c, i) => {
        if (!scroller.contains(c)) apply(c, restWidth(full[i], cap(c), pCap), restWidth(full[i], Infinity, pinnedWideRoom(rowWidth)));
      });
      // the scrolling part's room is known once the pinned chips have their width
      for (const c of all) if (scroller.contains(c)) c.style.width = "96px";
      const room = scrollerRoom(scroller.clientWidth);
      all.forEach((c, i) => {
        if (scroller.contains(c)) apply(c, restWidth(full[i], cap(c), room), restWidth(full[i], Infinity, room));
      });
      const ids = new Set(all.map(idOf));
      for (const id of [...state.wide]) if (!ids.has(id) || !state.sizes.get(id)?.truncated) state.wide.delete(id);
      for (const id of [...state.sizes.keys()]) if (!ids.has(id)) state.sizes.delete(id);
      void row.offsetWidth; // commit the widths with transitions still off
      delete row.dataset.measuring;
    };

    state.keepSelected = (smooth) => {
      const id = selectedRef.current;
      const c = id ? chips().find((x) => idOf(x) === id) : undefined;
      if (c) reveal(scroller, c, smooth);
    };

    state.measure();
    // After a selection the row scrolls (smoothly) to the selected chip; after any other redraw it just keeps it in view.
    state.keepSelected(state.prevSelected !== selectedRef.current);
    state.prevSelected = selectedRef.current;
  }, [present, signature]); // eslint-disable-line react-hooks/exhaustive-deps -- refs are stable; `selectedId` is part of `signature`

  // ---- the row's own listeners ----
  useEffect(() => {
    const row = refs.row.current;
    const scroller = refs.scroller.current;
    const label = refs.label.current;
    if (!present || !row || !scroller) return;

    let enterTimer = 0;
    let leaveTimer = 0;
    let labelTimer = 0;
    let revealTimer = 0;
    let disposed = false;
    let hoverStartScroll: number | null = null;
    let userScrolled = false;
    let keyboardChip: HTMLElement | null = null;
    let labelShown = false;
    const chips = () => [...row.querySelectorAll<HTMLElement>(CHIP)];
    const idOf = (c: HTMLElement) => c.dataset.topicId ?? "";
    const chipOf = (t: EventTarget | null) => (t instanceof Element ? (t.closest(CHIP) as HTMLElement | null) : null);

    // A chip is widened or narrowed by writing its pixel width; the CSS transition does the easing.
    const setWide = (c: HTMLElement, wide: boolean): boolean => {
      const s = state.sizes.get(idOf(c));
      if (!s || !s.truncated) return false;
      if ((c.dataset.wide === "1") === wide) return false;
      c.dataset.wide = wide ? "1" : "0";
      if (wide) state.wide.add(idOf(c));
      else state.wide.delete(idOf(c));
      c.style.width = `${wide ? s.wide : s.rest}px`;
      return true;
    };
    const collapseAll = (except: HTMLElement | null) => {
      for (const c of chips()) if (c !== except) setWide(c, false);
    };

    // Pointer widening. Rule: a chip widens toward the side with room; nothing between the start of the row and the pointer changes size.
    const widenUnderPointer = (c: HTMLElement, pointerX: number) => {
      const before = c.getBoundingClientRect();
      if (!setWide(c, true)) return;
      if (!scroller.contains(c)) return; // a pinned chip pushes the scrolling part along
      const s = state.sizes.get(idOf(c))!;
      const visibleRight = scroller.getBoundingClientRect().right - FADE;
      if (!growsLeft(before.left, s.wide, visibleRight)) return;
      // No room on the right: grow to the left. The row scrolls by what keeps the chip's right edge on its path, frame by frame.
      const target = leftGrowthTarget(before.right, visibleRight, pointerX);
      const t0 = performance.now();
      const frame = (now: number) => {
        if (disposed) return;
        const r = c.getBoundingClientRect();
        scroller.scrollLeft += leftGrowthScroll(r.right, before.right, target, widenProgress(r.width, s.rest, s.wide));
        if (now - t0 < LEFT_GROWTH_FRAME_MS) requestAnimationFrame(frame);
      };
      frame(t0);
    };

    // Reduced motion: the whole title in a label above the chip; no layout change at all.
    const showLabel = (c: HTMLElement) => {
      if (!label) return;
      if (!state.sizes.get(idOf(c))?.truncated) {
        hideLabel();
        return;
      }
      label.textContent = c.querySelector(".l")?.textContent ?? "";
      if (!labelShown) label.showPopover();
      labelShown = true;
      const r = c.getBoundingClientRect();
      const lr = label.getBoundingClientRect();
      label.style.left = `${labelLeft(r.left, lr.width, window.innerWidth)}px`;
      label.style.top = `${r.top - lr.height - 6}px`;
    };
    const hideLabel = () => {
      window.clearTimeout(labelTimer);
      if (labelShown) label?.hidePopover();
      labelShown = false;
    };

    const onEnter = () => {
      if (hoverStartScroll == null) {
        hoverStartScroll = scroller.scrollLeft;
        userScrolled = false;
      }
    };
    const onOver = (e: PointerEvent) => {
      const c = chipOf(e.target);
      if (!c || e.pointerType === "touch") return;
      window.clearTimeout(leaveTimer);
      window.clearTimeout(enterTimer);
      if (reducedMotion()) {
        window.clearTimeout(labelTimer);
        labelTimer = window.setTimeout(() => showLabel(c), labelShown ? 0 : LABEL_DELAY_MS);
        return;
      }
      const x = e.clientX;
      enterTimer = window.setTimeout(() => widenUnderPointer(c, x), HOVER_DELAY_MS);
    };
    const onLeave = () => {
      window.clearTimeout(enterTimer);
      if (reducedMotion()) {
        hideLabel();
        return;
      }
      leaveTimer = window.setTimeout(() => {
        const focused = keyboardChip && document.activeElement === keyboardChip ? keyboardChip : null;
        collapseAll(focused);
        // Go back to where the row was when the pointer came in, unless the founder scrolled it; never so far that the selected chip or
        // the focused one (at the width it has now that the others eased back) ends under a fade.
        if (hoverStartScroll != null) {
          const target = undoTarget(hoverStartScroll, scroller.clientWidth, keptSpans(focused), userScrolled);
          if (target != null && Math.abs(target - scroller.scrollLeft) > 1) scroller.scrollTo({ left: target, behavior: reducedMotion() ? "auto" : "smooth" });
        }
        hoverStartScroll = null;
      }, LEAVE_DELAY_MS);
    };
    // The scrolling part's chips that must stay clear of the fades, with the place each will have once the widened ones are back
    // (rest width, or wide for the keyboard chip): the selected one, then the focused one (which wins when both cannot be clear).
    const keptSpans = (focused: HTMLElement | null) => {
      const inRow = chips().filter((c) => scroller.contains(c));
      const spans = layoutSpans(inRow.map((c) => { const s = state.sizes.get(idOf(c)); return !s ? c.getBoundingClientRect().width : c.dataset.wide === "1" ? s.wide : s.rest; }));
      const at = (id: string | null | undefined) => inRow.findIndex((c) => id != null && idOf(c) === id);
      return [at(selectedRef.current), focused ? at(idOf(focused)) : -1].filter((i) => i >= 0).map((i) => spans[i]);
    };

    // A vertical wheel over an overflowing row scrolls it sideways and never the chat; a sideways swipe (or Shift + wheel) is left to
    // the browser, which scrolls the row natively (`overscroll-behavior-x: contain`). A row that fits leaves the wheel to the chat.
    const onWheel = (e: WheelEvent) => {
      if (scroller.scrollWidth <= scroller.clientWidth + 1) return;
      userScrolled = true;
      hideLabel();
      if (e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      e.preventDefault();
      scroller.scrollLeft += wheelScrollX(e, scroller.clientWidth);
    };

    // Keyboard: arrows between chips (the browser's focusgroup, or `onKey` below where there is none); only the focused chip is wide.
    const onFocusIn = (e: FocusEvent) => {
      const c = chipOf(e.target);
      if (!c) return;
      onFocusRef.current(idOf(c));
      if (!c.matches(":focus-visible")) return; // a click focuses the chip too: the pointer has widened it already
      keyboardChip = c;
      if (reducedMotion()) {
        reveal(scroller, c, false);
        showLabel(c);
        return;
      }
      collapseAll(c);
      setWide(c, true);
      const widened = c.dataset.wide === "1";
      reveal(scroller, c, true, widened ? state.sizes.get(idOf(c))?.wide : undefined);
      // The row has not grown yet while the chip starts to widen, so the first glide may stop short of the end of the chip: top it up.
      window.clearTimeout(revealTimer);
      if (widened) revealTimer = window.setTimeout(() => { if (document.activeElement === c) reveal(scroller, c, true); }, WIDEN_MS + 40);
    };
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget instanceof Node && row.contains(e.relatedTarget)) return;
      keyboardChip = null;
      hideLabel();
      if (!row.matches(":hover")) collapseAll(null);
    };
    const onKey = (e: KeyboardEvent) => {
      const all = chips();
      const j = nextIndex(all.indexOf(document.activeElement as HTMLElement), all.length, e.key);
      if (j == null) return;
      e.preventDefault();
      all[j].focus();
    };

    const rowListeners: [string, EventListener, AddEventListenerOptions?][] = [
      ["pointerenter", onEnter as EventListener],
      ["pointerover", onOver as EventListener],
      ["pointerleave", onLeave],
      ["wheel", onWheel as EventListener, { passive: false }],
      ["focusin", onFocusIn as EventListener],
      ["focusout", onFocusOut as EventListener],
    ];
    if (!nativeFocusgroup) rowListeners.push(["keydown", onKey as EventListener]);
    for (const [type, fn, opts] of rowListeners) row.addEventListener(type, fn, opts);

    // The row is measured again when its width changes (a window resize, the side panel) and when the fonts are in.
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { state.measure(); state.keepSelected(false); }) : null;
    ro?.observe(row);
    void document.fonts?.ready.then(() => { if (!disposed) state.measure(); });
    // Switching reduced motion on or off while the row is on screen: back to rest widths, no label.
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    const onMotionChange = () => {
      hideLabel();
      state.wide.clear();
      state.measure();
    };
    mq?.addEventListener("change", onMotionChange);

    return () => {
      disposed = true;
      window.clearTimeout(enterTimer);
      window.clearTimeout(leaveTimer);
      window.clearTimeout(labelTimer);
      window.clearTimeout(revealTimer);
      for (const [type, fn, opts] of rowListeners) row.removeEventListener(type, fn, opts);
      ro?.disconnect();
      mq?.removeEventListener("change", onMotionChange);
      hideLabel();
    };
  }, [present]); // eslint-disable-line react-hooks/exhaustive-deps -- refs and `state` are stable
}

/** Scroll the row (only the row) so the chip sits clear of both fades. `width` is the chip's width once its widening ends. */
function reveal(scroller: HTMLElement, chip: HTMLElement, smooth: boolean, width?: number) {
  if (scroller.clientWidth === 0 || !scroller.contains(chip)) return; // not on screen, or a pinned chip (those never scroll)
  const dx = revealDelta(chip.getBoundingClientRect(), scroller.getBoundingClientRect(), FADE, width);
  if (dx === 0) return;
  scroller.scrollTo({ left: scroller.scrollLeft + dx, behavior: smooth && !reducedMotion() ? "smooth" : "auto" });
}
