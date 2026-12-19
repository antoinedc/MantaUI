// Sheet — the side panel (Task, Context and Read panels; UI build plan §2.2 #8, §4; guides `dialog`, `light-dismiss-a-dialog`, `animate-to-from-top-layer`).
// A native modal <dialog> opened with showModal(): the browser gives it the inert page, focus containment, the top layer, Esc and the return of focus to
// whatever opened it. Nothing here re-implements those. Named by its heading, which takes focus when it opens.
//
// Light dismiss (a click outside) is `closedby="any"`, which Chromium 126 (Electron 31) does not have: where the property is missing the guide's pointer-position
// fallback closes it instead (press AND release outside the panel, so a text selection that ends on the backdrop doesn't).
//
// `onClose` is called when the PERSON closes it (Esc, outside, ×). Closing it by setting `open` to false calls nothing.

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";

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

export function Sheet({ open, onClose, title, header, children, testId }: { open: boolean; onClose: () => void; title: ReactNode; /** Above the title: a status pill. */ header?: ReactNode; children: ReactNode; testId?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // what the sheet showed last, so the content stays while it fades out, and is then dropped (a closed sheet runs no effects)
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
      headingRef.current?.focus();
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

  return (
    <dialog ref={ref} aria-labelledby={titleId} data-testid={testId} className="wm-sheet" {...({ closedby: "any" } as object)}>
      <div className="wm-sheet-head">
        <button type="button" className="wm-sheet-x" aria-label="Close" onClick={() => ref.current?.close()}>
          ×
        </button>
        {header}
        <h1 id={titleId} ref={headingRef} tabIndex={-1} className="wm-sheet-title">
          {title}
        </h1>
      </div>
      {open || mounted ? (open ? children : kept.current) : null}
    </dialog>
  );
}
