// The narrow layout (UI build plan row 27; round 9 §4, mockup `@media (max-width:760px)`): under 760 px the sidebar is not drawn beside the page but behind a ≡ button, in a drawer that
// slides in over it. The drawer is a native modal <dialog> (guide `navigation-drawer`, "only ever a drawer"): the browser makes the page inert, handles Esc and gives focus back to ≡ on
// close; a tap outside closes it (the feature-detected fallback of Sheet.tsx, since Chromium 126 has no `closedby`). Its close button takes focus when it opens. The swipe-to-dismiss of the
// guide is not built: it was not approved.
//
// The ≡ lives here, in the new shell's own wrapper (Home's top bar, or the thin bar above any other page), never in the chat header.

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLightDismissFallback } from "../work/Sheet";

export const NARROW_QUERY = "(max-width: 760px)";
const EXIT_MS = 300;

const reduced = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Is the window narrow (≤ 760 px)? Follows the window as it is resized. */
export function useNarrow(): boolean {
  return useSyncExternalStore(
    (notify) => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
      const mq = window.matchMedia(NARROW_QUERY);
      mq.addEventListener("change", notify);
      return () => mq.removeEventListener("change", notify);
    },
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches,
    () => false,
  );
}

/** The ≡ that opens the drawer. */
export function WmMenuButton({ open, onOpen }: { open: boolean; onOpen: () => void }) {
  return (
    <button type="button" className="wm-menu-btn" aria-label="Menu" aria-expanded={open} aria-controls="wm-drawer" onClick={onOpen}>
      <svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
        <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
      </svg>
    </button>
  );
}

/** The thin bar above a page that has no top bar of its own (a conversation, Team, Schedules): just the ≡. */
export function WmNarrowBar({ open, onOpen }: { open: boolean; onOpen: () => void }) {
  return (
    <div className="wm-narrow-bar" data-testid="wm-narrow-bar">
      <WmMenuButton open={open} onOpen={onOpen} />
    </div>
  );
}

/** `onClose` is called when the PERSON closes it (Esc, the close button, a tap outside); closing it by setting `open` to false calls nothing. */
export function WmDrawer({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // the content stays while the drawer slides out, then goes (a closed drawer runs no effects and reads nothing)
  const kept = useRef<ReactNode>(children);
  if (open) kept.current = children;
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (reduced()) {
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
      // the close button takes focus (React draws no `autofocus` attribute, so the dialog's own focusing steps would not find it)
      closeRef.current?.focus();
    } else if (!open && dlg.open) dlg.close();
  }, [open]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    const onNativeClose = () => {
      if (openRef.current) onCloseRef.current();
    };
    dlg.addEventListener("close", onNativeClose);
    return () => dlg.removeEventListener("close", onNativeClose);
  }, []);
  useLightDismissFallback(ref);

  return (
    <dialog ref={ref} id="wm-drawer" className="wm-drawer" aria-label="Navigation" data-testid="wm-drawer" {...({ closedby: "any" } as object)}>
      <div className="wm-drawer-body">
        <button ref={closeRef} type="button" className="wm-drawer-x" aria-label="Close menu" onClick={() => ref.current?.close()}>
          ×
        </button>
        {open || mounted ? (open ? children : kept.current) : null}
      </div>
    </dialog>
  );
}
