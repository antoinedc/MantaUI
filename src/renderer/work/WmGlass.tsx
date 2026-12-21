// The glass of the window's bars (approved mockup B2, "Liquid Glass, revised": docs/superpowers/specs/work-modes/chrome/glass-bars.html version 2 on branch wm-chrome-blend; CSS in wmGlass.css).
//
// CSS has only a uniform `backdrop-filter: blur()`, so a blur that grows toward the bar is a stack of sibling layers (guide `teaser`: "stack 4–6 overlay elements", "one element and one compositing pass per
// step"): six blur layers (0.5 / 1 / 2 / 4 / 8 / 16 px) and a tint, each masked to a band that overlaps its neighbours. The layers are SIBLINGS of the scroller, never inside it and never inside anything
// masked or semi-transparent (a `backdrop-filter` under such an ancestor blurs nothing). They draw nothing until content is under them: each fades in on the scroller's own scroll (wmGlass.css, no script).
//
// `WmScroll` is a page's scroller with the top glass beside it; `WmGlass` alone is for a conversation, which draws one over each edge. Both sit inside a box that holds the bar and the scroller: `.wm-screen`
// (a page) or `.manta-chat-panel` (a conversation). The only script is a measurement: how tall the bar, or the composer, is today (it wraps at narrow widths, and the composer grows with its text), so the
// content's padding and the glass's bands follow it.

import { useLayoutEffect, useRef, type HTMLAttributes, type ReactNode } from "react";
import { WmScroll } from "./WmGlass";

/** Seven layers: the six blurs, then the tint. wmGlass.css gives each its blur and its band by position. */
const LAYERS = [0, 1, 2, 3, 4, 5, 6] as const;

export function WmGlass({ edge }: { edge: "top" | "bottom" }) {
  return (
    <span className="wm-glass" data-edge={edge} aria-hidden="true">
      {LAYERS.map((i) => (
        <i key={i} className="wm-gl" />
      ))}
    </span>
  );
}

/**
 * Keeps a custom property of the element's parent equal to its height, in px (a page's bar, a conversation's top or its composer). The element is observed, not the property read back, so a bar that wraps or a
 * composer that grows moves the padding with it on the next frame.
 */
export function useMeasuredHeight(find: () => HTMLElement | null | undefined, property: string): void {
  const findRef = useRef(find);
  findRef.current = find;
  useLayoutEffect(() => {
    const el = findRef.current();
    const host = el?.parentElement;
    if (!el || !host) return;
    const write = () => host.style.setProperty(property, `${Math.round(el.getBoundingClientRect().height)}px`);
    write();
    if (typeof ResizeObserver === "undefined") return () => host.style.removeProperty(property);
    const ro = new ResizeObserver(write);
    ro.observe(el);
    return () => {
      ro.disconnect();
      host.style.removeProperty(property);
    };
  }, [property]);
}

/**
 * A page's scroller, with the top glass beside it. The page's own bar (`.wm-top`, the element before the scroller in the same `.wm-screen`) lies over the first `--wm-h` px of the scroller, whose content
 * starts below it and scrolls under it. A project's page has no bar of its own: its bar is App's and lies over the whole panel (`--wm-under`).
 */
export function WmScroll(props: HTMLAttributes<HTMLDivElement>) {
  const scroller = useRef<HTMLDivElement>(null);
  useMeasuredHeight(() => {
    const prev = scroller.current?.previousElementSibling;
    return prev instanceof HTMLElement && prev.classList.contains("wm-top") ? prev : null;
  }, "--wm-top-h");
  return (
    <>
      <div {...props} ref={scroller} className="wm-scroll" />
      <WmGlass edge="top" />
    </>
  );
}

/** A conversation's top (its header) or its dock (the cards and the composer): a box in the panel's flow whose height is the panel's `property` (--wm-top-h, --wm-dock-h). */
export function WmMeasured({ property, className, children }: { property: "--wm-top-h" | "--wm-dock-h"; className: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useMeasuredHeight(() => ref.current, property);
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}
