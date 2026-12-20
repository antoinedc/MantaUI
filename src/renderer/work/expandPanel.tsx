// What every panel that can take the whole main area shares: the Expand / Collapse button, the session's memory of which kind of panel was left expanded, and the box of the main area it
// expands into. `Sheet` (the work-modes side panels), the artifact preview and the conversation Artifacts panel all use these, so there is one control and one rule.
//
// Expanded means: from `<main>`'s left edge to the window's right edge. The sidebar is not in it, so it stays uncovered (a hidden sidebar moves `<main>`'s edge, and the box follows it).

import { Maximize2, Minimize2 } from "lucide-react";
import { useCallback, useLayoutEffect, useState } from "react";

// Remembered for the session per kind of panel, in memory only.
const expandedKinds = new Map<string, boolean>();
export const resetExpandedPanels = (): void => expandedKinds.clear();

/** Whether panels of `kind` are expanded, and the way to change it (kept for the session). `initially`: what a kind nobody has changed yet is (a page opens expanded). */
export function useExpandedKind(kind: string, initially = false): [boolean, (on: boolean) => void] {
  const [expanded, setNow] = useState(() => expandedKinds.get(kind) ?? initially);
  const set = useCallback(
    (on: boolean) => {
      expandedKinds.set(kind, on);
      setNow(on);
    },
    [kind],
  );
  return [expanded, set];
}

export type MainBox = { left: number; width: number };

/**
 * The main area's box (its left edge to the window's right edge) while `on`, else null. Measured before paint, again when the window is resized and when `<main>` changes size (a sidebar that hides or
 * shows moves its left edge). `key` re-measures when something else that can move it changes (a panel opening).
 */
export function useMainBox(on: boolean, key?: unknown): MainBox | null {
  const [box, setBox] = useState<MainBox | null>(null);
  useLayoutEffect(() => {
    if (!on) {
      setBox(null);
      return;
    }
    const main = document.querySelector("main");
    const fit = () => {
      const left = Math.max(0, Math.round(document.querySelector("main")?.getBoundingClientRect().left ?? 0));
      const width = Math.max(0, window.innerWidth - left);
      setBox((b) => (b && b.left === left && b.width === width ? b : { left, width }));
    };
    fit();
    window.addEventListener("resize", fit);
    const ro = main && typeof ResizeObserver !== "undefined" ? new ResizeObserver(fit) : null;
    if (main) ro?.observe(main);
    return () => {
      window.removeEventListener("resize", fit);
      ro?.disconnect();
    };
  }, [on, key]);
  return box;
}

/** The icon button at a panel's top right, next to its close: Expand, or Collapse once expanded. Named by what it does; the icon is decorative. */
export function ExpandButton({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const label = expanded ? "Collapse" : "Expand";
  return (
    <button type="button" className="wm-sheet-expand" aria-label={label} title={label} onClick={onToggle}>
      {expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
    </button>
  );
}
