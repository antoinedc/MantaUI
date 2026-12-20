// Sheet — the side panel (Task, Context and Read panels; UI build plan §2.2 #8, §4; guides `dialog`, `light-dismiss-a-dialog`, `animate-to-from-top-layer`).
// A native modal <dialog> opened with showModal(): the browser gives it the inert page, focus containment, the top layer, Esc and the return of focus to
// whatever opened it. Nothing here re-implements those. Named by its heading, which takes focus when it opens.
//
// Light dismiss (a click outside) is `closedby="any"`, which Chromium 126 (Electron 31) does not have: where the property is missing the guide's pointer-position
// fallback closes it instead (press AND release outside the panel, so a text selection that ends on the backdrop doesn't).
//
// `onClose` is called when the PERSON closes it (Esc, outside, ×). Closing it by setting `open` to false calls nothing.

import { Maximize2, Minimize2 } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

const EXIT_MS = 300;

const prefersReducedMotion = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Light dismiss (a click outside) is `closedby="any"`, which Chromium 126 (Electron 31) does not have: where the property is missing the guide's pointer-position fallback closes the
 * dialog instead (press AND release outside it, so a text selection that ends on the backdrop doesn't). Shared by the side panel and the narrow layout's drawer.
 */
export function useLightDismissFallback(ref: RefObject<HTMLDialogElement>): void {
  useEffect(() => {
    const dlg = ref.current;
    if (!dlg || "closedBy" in HTMLDialogElement.prototype) return;
    // Test the pointer position, not event.target: the <dialog> is also the target for its own padding and the gaps between its children.
    const outside = (e: MouseEvent) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    const down = (e: Event) => {
      pressedOutside = outside(e as MouseEvent);
    };
    const up = (e: Event) => {
      if (pressedOutside && outside(e as MouseEvent)) dlg.close();
      pressedOutside = false;
    };
    dlg.addEventListener("pointerdown", down);
    dlg.addEventListener("pointerup", up);
    return () => {
      dlg.removeEventListener("pointerdown", down);
      dlg.removeEventListener("pointerup", up);
    };
  }, [ref]);
}

/**
 * What a modal side surface (the Task, Context and Read panels, the narrow layout's drawer) shares: a native <dialog> opened with showModal() while `open` and closed with close(); `onClose` is
 * called when the PERSON closes it (Esc, a button, a tap outside), and closing it by setting `open` to false calls nothing; the content stays while it slides out and is then dropped (a closed
 * dialog runs no effects); and `afterShow` runs once it is open (where focus goes). Returns the dialog's ref and the content to draw in it.
 */
export function useModalDialog(open: boolean, onClose: () => void, children: ReactNode, afterShow: () => void): { ref: RefObject<HTMLDialogElement>; content: ReactNode } {
  const ref = useRef<HTMLDialogElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const afterShowRef = useRef(afterShow);
  afterShowRef.current = afterShow;

  const kept = useRef<ReactNode>(children);
  if (open) kept.current = children;
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (prefersReducedMotion()) {
      setMounted(false);
      return;
    }
    const t = setTimeout(() => setMounted(false), EXIT_MS);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      dlg.showModal();
      afterShowRef.current();
    } else if (!open && dlg.open) dlg.close();
  }, [open]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    const onNativeClose = () => {
      // closed because the page said so (the prop is already false): nobody chose anything
      if (openRef.current) onCloseRef.current();
    };
    dlg.addEventListener("close", onNativeClose);
    return () => dlg.removeEventListener("close", onNativeClose);
  }, []);
  useLightDismissFallback(ref);

  return { ref, content: open || mounted ? (open ? children : kept.current) : null };
}

// Expanded: the panel takes the whole main area (the transcript, the pages) instead of its side column. Remembered for the session per kind of panel (`testId`: the task panel, the job panel,
// the Read panel …), so a panel the person likes wide opens wide the next time; nothing is stored beyond the session.
const expandedKinds = new Map<string, boolean>();
export const resetExpandedSheets = (): void => expandedKinds.clear();

/**
 * The width that puts the panel's left edge on the main section's: from `<main>`'s left edge (so not over the sidebar, which is not the main area) to the window's right edge. Re-measured when the
 * window is resized (the narrow layout moves the sidebar behind a button: main is then the whole window).
 */
function useMainAreaWidth(ref: RefObject<HTMLDialogElement>, on: boolean): void {
  useLayoutEffect(() => {
    const dlg = ref.current;
    if (!dlg || !on) return;
    const fit = () => {
      const left = document.querySelector("main")?.getBoundingClientRect().left ?? 0;
      dlg.style.width = `${Math.max(0, window.innerWidth - left)}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("resize", fit);
      dlg.style.width = "";
    };
  }, [ref, on]);
}

export function Sheet({ open, onClose, title, header, subtitle, children, testId }: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** Above the title: a status pill. */
  header?: ReactNode;
  /** Under the title: one muted line ("Started from … · 09:41"). */
  subtitle?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const { ref, content } = useModalDialog(open, onClose, children, () => headingRef.current?.focus());
  const kind = testId ?? "sheet";
  const [expanded, setExpandedNow] = useState(() => expandedKinds.get(kind) ?? false);
  const setExpanded = (on: boolean) => {
    expandedKinds.set(kind, on);
    setExpandedNow(on);
  };
  useMainAreaWidth(ref, expanded);

  return (
    <dialog ref={ref} aria-labelledby={titleId} data-testid={testId} data-expanded={expanded ? "" : undefined} className="wm-sheet" {...({ closedby: "any" } as object)}>
      <div className="wm-sheet-head">
        <div className="wm-sheet-tools">
          <button type="button" className="wm-sheet-expand" aria-label={expanded ? "Collapse" : "Expand"} title={expanded ? "Collapse" : "Expand"} onClick={() => setExpanded(!expanded)}>
            {expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
          </button>
          <button type="button" className="wm-sheet-x" aria-label="Close" onClick={() => ref.current?.close()}>
            ×
          </button>
        </div>
        {header}
        <h1 id={titleId} ref={headingRef} tabIndex={-1} className="wm-sheet-title">
          {title}
        </h1>
        {subtitle ? <div className="wm-sheet-sub">{subtitle}</div> : null}
      </div>
      {content}
    </dialog>
  );
}
