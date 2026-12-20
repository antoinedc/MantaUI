// A question with two answers, as a native modal <dialog> (guides `dialog`, `light-dismiss-a-dialog`; its buttons close it with a `returnValue`, as `StopTaskDialog`'s do): the page's "Delete this routine?" and "Leave without saving?". The browser gives it the inert page, focus containment, Esc and
// the return of focus; nothing here re-implements those. The SAFE choice is the first button and has `autofocus`, so a stray Enter or Esc leaves everything as it was. Which button closed it is read from `returnValue` in the
// `close` listener and reset ("" = dismissed without choosing = the safe choice). `onResult(true)` is the second button.

import { useEffect, useId, useRef, type ReactNode } from "react";
import { useLightDismissFallback } from "./Sheet";

export function ConfirmDialog({ open, title, children, safeLabel, actLabel, danger = false, lightDismiss = false, onResult }: {
  open: boolean;
  title: string;
  children: ReactNode;
  /** The first button, focused: Keep it, Keep editing. */
  safeLabel: string;
  /** The second: Delete routine, Discard changes. */
  actLabel: string;
  /** The second button is drawn as the destructive one. */
  danger?: boolean;
  /** A click outside closes it as the safe choice (`closedby="any"`; where the browser lacks it, the pointer fallback). */
  lightDismiss?: boolean;
  onResult: (act: boolean) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const safeRef = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const openRef = useRef(open);
  openRef.current = open;
  const resultRef = useRef(onResult);
  resultRef.current = onResult;
  // the pointer fallback for light dismiss is for the dialogs that have it
  const noLightDismiss = useRef<HTMLDialogElement>(null);
  useLightDismissFallback(lightDismiss ? ref : noLightDismiss);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) dlg.showModal();
    else if (!open && dlg.open) dlg.close();
  }, [open]);

  // `autoFocus` in React is a focus() call that does nothing in a closed dialog: the attribute itself is what showModal() reads
  useEffect(() => {
    safeRef.current?.setAttribute("autofocus", "");
  }, []);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (lightDismiss) dlg.setAttribute("closedby", "any");
    else dlg.removeAttribute("closedby");
  }, [lightDismiss]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    const onNativeClose = () => {
      const chosen = dlg.returnValue;
      dlg.returnValue = "";
      // closed because the page said so (the prop is already false): nobody chose anything
      if (!openRef.current) return;
      resultRef.current(chosen === "act");
    };
    dlg.addEventListener("close", onNativeClose);
    return () => dlg.removeEventListener("close", onNativeClose);
  }, []);

  return (
    <dialog ref={ref} className="wm-confirm" aria-labelledby={headingId}>
      <h1 id={headingId}>{title}</h1>
      {children}
      <div className="wm-confirm-btns">
        <button ref={safeRef} type="button" className="wm-btn" onClick={() => ref.current?.close("safe")}>
          {safeLabel}
        </button>
        <button type="button" className={`wm-btn${danger ? " wm-btn-danger-p" : ""}`} onClick={() => ref.current?.close("act")}>
          {actLabel}
        </button>
      </div>
    </dialog>
  );
}
