// A right-hand panel that slides open and shut on the same slide as the Explorer and Artifacts panels: a width transition on
// `--motion-base` / `--ease-out` (see `.manta-slide-panel` in index.css, next to the Explorer's `data-animating` rule), calm under
// `prefers-reduced-motion`. The panel stays mounted so it can slide; its content holds one fixed width so it never re-wraps
// mid-slide, is kept (not reachable: `inert`) while the slide shuts, and is unmounted once the slide has ended, so a closed
// panel runs no effects. Below 720 px of the container beside it the panel takes the whole container (CSS only).
//
// The slide's end is `transitionend`; the fallback timer covers the cases where none fires (reduced motion, a hidden window, jsdom),
// exactly as the Explorer's slide does.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { MOTION_BASE } from "./chatMotion";

const SLIDE_FALLBACK_MS = Math.round(MOTION_BASE * 1000) + 50;

const prefersReducedMotion = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function SlidePanel({ open, children, testId, className = "" }: { open: boolean; children: ReactNode; testId?: string; className?: string }) {
  // what the panel showed last, so the content stays put while it slides shut
  const kept = useRef<ReactNode>(null);
  if (open) kept.current = children;
  const [mounted, setMounted] = useState(open);
  const inner = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    if (prefersReducedMotion()) {
      setMounted(false);
      return;
    }
    const t = setTimeout(() => setMounted(false), SLIDE_FALLBACK_MS);
    return () => clearTimeout(t);
  }, [open, mounted]);

  // a panel that is sliding shut (or shut) is not reachable by keyboard or screen reader
  useEffect(() => {
    const el = inner.current;
    if (!el) return;
    if (open) el.removeAttribute("inert");
    else el.setAttribute("inert", "");
  });

  const show = open || mounted;
  return (
    <div
      data-testid={testId}
      data-open={open ? "" : undefined}
      className={`manta-slide-panel ${className}`}
      onTransitionEnd={(e) => {
        if (!open && e.target === e.currentTarget && e.propertyName === "width") setMounted(false);
      }}
    >
      {show && (
        <div ref={inner} className="h-full" style={{ width: "var(--slide-w)" }}>
          {open ? children : kept.current}
        </div>
      )}
    </div>
  );
}
