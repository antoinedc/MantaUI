// The toast region of the new shell (UI build plan row 24, P9; mockup `#notify`; guides `persistent-toast-notifications`, `animate-to-from-top-layer`). Top right, at most three stacked, newest on top. A ping's toast
// carries ONE action (Answer, or Open) and ×; artifact and failure toasts close after 8 s, a decision's stays until it is closed. The app's own toasts (an error, a saved file, a notice) are drawn in the same
// stack, so there is one region to find, not two.
//
// Native popover: the stack is ONE `popover="manual"` (no light dismiss: a click elsewhere never closes a toast, and several coexist) inside a `role="region"` named "Notifications". Where `popover` is missing
// (the web client on an older browser) the stack is a fixed-position box: nothing else changes.
//
// Held while a modal is open: a modal makes the page inert, so a toast under it could not be reached; it is shown when the modal closes. Closing is never by focus: × is focusable but nothing takes
// focus when a toast appears; a toast whose control has focus is not closed by its timer; closing the one that holds focus moves focus to the next toast, else back where it was.
// A screen reader hears a ping once, with "Actions available": through `ariaNotify` where the browser has it, else a polite live region that is in the page from the start.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import mantaMark from "../assets/manta-mark-128.png";
import { useGlobalToasts } from "../GlobalToasts";
import { MAX_TOASTS, Toast, type ToastItem } from "../Toast";
import { announcement, dismissPingToast, usePingToasts, type PingToast } from "./pingToasts";

/** Is a modal open? (Its page is inert, so a toast would be unreachable.) A dialog the browser can't say is modal counts as one. */
export function modalIsOpen(doc: Document = document): boolean {
  for (const d of doc.querySelectorAll("dialog[open]")) {
    try {
      if (d.matches(":modal")) return true;
    } catch {
      return true;
    }
  }
  return doc.querySelector('[aria-modal="true"]') != null;
}

/** Re-checked while something waits to be shown: a dialog opens and closes with no event a region could listen to. */
const MODAL_CHECK_MS = 300;

function useModalOpen(watch: boolean): boolean {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!watch) {
      setOpen(false);
      return;
    }
    const check = () => setOpen(modalIsOpen());
    check();
    const id = setInterval(check, MODAL_CHECK_MS);
    return () => clearInterval(id);
  }, [watch]);
  return open;
}

const supportsPopover = (): boolean => typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;

type Item = { kind: "ping"; ping: PingToast } | { kind: "app"; item: ToastItem };
const itemId = (i: Item) => (i.kind === "ping" ? i.ping.id : i.item.id);

function PingToastView({ toast, onAction, onClose }: { toast: PingToast; onAction: (t: PingToast) => void; onClose: (id: string, from: HTMLElement) => void }) {
  const [holding, setHolding] = useState(false); // a control of the toast has focus: its timer waits
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (toast.ttl == null || holding) return;
    const id = setTimeout(() => onClose(toast.id, ref.current as HTMLElement), toast.ttl);
    return () => clearTimeout(id);
  }, [toast.id, toast.ttl, holding, onClose]);
  return (
    <div
      ref={ref}
      className="wm-toast"
      data-testid="wm-toast"
      data-kind={toast.kind}
      onFocus={() => setHolding(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHolding(false);
      }}
    >
      <span className="wm-toast-mk" aria-hidden="true">
        <img src={mantaMark} alt="" width={22} height={14} />
      </span>
      <div className="wm-toast-b">
        <b>{toast.title}</b>
        <span className="wm-toast-t">{toast.body}</span>
        <button type="button" className="wm-btn" onClick={(e) => { onAction(toast); onClose(toast.id, e.currentTarget); }}>
          {toast.action}
        </button>
      </div>
      <button type="button" className="wm-toast-x" aria-label="Close" onClick={(e) => onClose(toast.id, e.currentTarget)}>
        ×
      </button>
    </div>
  );
}

export function WmToasts({ onOpen }: {
  /** The action of a ping's toast: where the ping leads (`useWmPings().open`). */
  onOpen: (t: PingToast) => void;
}) {
  const pings = usePingToasts();
  const { toasts: app, dismissToast } = useGlobalToasts();
  const items: Item[] = useMemo(() => [...pings.map((ping): Item => ({ kind: "ping", ping })), ...app.map((item): Item => ({ kind: "app", item }))].slice(0, MAX_TOASTS), [pings, app]);
  const held = useModalOpen(items.length > 0);
  const shown = held ? [] : items;

  const region = useRef<HTMLDivElement>(null);
  const stack = useRef<HTMLDivElement>(null);
  const native = useMemo(supportsPopover, []);
  useLayoutEffect(() => {
    const el = stack.current;
    if (!el || !native) return;
    const isOpen = el.matches(":popover-open");
    if (shown.length > 0 && !isOpen) el.showPopover();
    else if (shown.length === 0 && isOpen) el.hidePopover();
  }, [shown.length, native]);

  // focus: remember where it was outside the region; when the toast that holds it is closed, hand it on
  const before = useRef<HTMLElement | null>(null);
  const handOn = useRef(false);
  useEffect(() => {
    const on = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && t !== document.body && !region.current?.contains(t)) before.current = t;
    };
    document.addEventListener("focusin", on);
    return () => document.removeEventListener("focusin", on);
  }, []);
  useEffect(() => {
    if (!handOn.current) return;
    handOn.current = false;
    const next = stack.current?.querySelector<HTMLElement>(".wm-toast-x");
    if (next) next.focus();
    else if (before.current?.isConnected) before.current.focus();
  }, [shown.length]);
  const close = useCallback(
    (id: string, from: HTMLElement | null) => {
      if (from?.closest(".wm-toast")?.contains(document.activeElement)) handOn.current = true;
      dismissPingToast(id);
      dismissToast(id);
    },
    [dismissToast],
  );

  // announced once each, when first shown
  const [live, setLive] = useState("");
  const said = useRef(new Set<string>());
  useEffect(() => {
    const doc = document as Document & { ariaNotify?: (text: string) => void };
    for (const i of shown) {
      if (i.kind !== "ping") continue;
      const key = `${i.ping.id}|${i.ping.title}|${i.ping.body}`;
      if (said.current.has(key)) continue;
      said.current.add(key);
      if (typeof doc.ariaNotify === "function") doc.ariaNotify(announcement(i.ping));
      else setLive(announcement(i.ping));
    }
  }, [shown]);

  return (
    <div ref={region} role="region" aria-label="Notifications" className="wm-toasts">
      <div className="wm-sr" aria-live="polite">
        {live}
      </div>
      <div ref={stack} {...({ popover: "manual" } as object)} className={`wm-toast-stack${native ? "" : " wm-toast-fixed"}`} data-testid="wm-toast-stack">
        {shown.map((i) =>
          i.kind === "ping" ? (
            <PingToastView key={itemId(i)} toast={i.ping} onAction={onOpen} onClose={close} />
          ) : (
            <Toast key={itemId(i)} toast={i.item} onDismiss={(id) => close(id, null)} />
          ),
        )}
      </div>
    </div>
  );
}
