// The context menu of a row (UI build plan P11: close, rename and pin on the sidebar's projects and the Sessions tab's rows). Opened by right-click, and from the keyboard by Shift+F10 or the menu key
// (the menu then hangs from the row that has focus). Guides `context-menu` and `menu`.
//
// Native popover: `popover="auto"` gives the top layer, Esc and a click outside closing it. Where the browser has no popover the same menu is a fixed box and Esc / a press outside are handled here. The menu is
// placed at the pointer (the zero-size-anchor idea of the guide, done with fixed insets: anchor positioning is not in every browser we run in), then moved back inside the window if it would overflow.
//
// Not the `focusgroup` of the guide: it is in Chromium only, so the arrow keys, Home and End move focus here, over explicit `menu` / `menuitem` roles. Focus goes to the first item on open and back to the row on close.
// One menu per host (`useContextMenu`), its id unique; the rows of the host share it, the latest `bind` wins.

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

export type MenuAction = { key: string; label: string; danger?: boolean; onSelect: () => void };

type Open = { label: string; actions: MenuAction[]; x: number; y: number; source: HTMLElement | null };

const supportsPopover = (el: HTMLElement): boolean => typeof (el as HTMLElement & { showPopover?: unknown }).showPopover === "function";
const MARGIN = 8;

/** The handlers a row takes: right-click, and Shift+F10 or the menu key while the row has focus. */
export type MenuTriggers = { onContextMenu: (e: ReactMouseEvent<HTMLElement>) => void; onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void };

export function useContextMenu(): { bind: (label: string, actions: MenuAction[]) => MenuTriggers; menu: ReactNode } {
  const id = useId();
  const [open, setOpen] = useState<Open | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const native = useRef(false);

  const openRef = useRef<Open | null>(null);
  openRef.current = open;
  const close = useCallback((restore: boolean) => {
    const source = openRef.current?.source;
    setOpen(null);
    if (restore && source?.isConnected) queueMicrotask(() => source.focus());
  }, []);

  const bind = useCallback(
    (label: string, actions: MenuAction[]): MenuTriggers => ({
      onContextMenu: (e) => {
        if (actions.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        // a menu key press that the browser also reports as a context menu has no pointer: hang it from the row then
        const at = e.clientX === 0 && e.clientY === 0 ? e.currentTarget.getBoundingClientRect() : null;
        const next: Open = { label, actions, x: at ? at.left : e.clientX, y: at ? at.bottom : e.clientY, source: e.currentTarget };
        if (e.buttons === 0) return setOpen(next);
        // Linux and macOS report this on the press: a popover shown now is light-dismissed by the same button's release, so it is shown once that is over
        const released = new AbortController();
        const show = () => {
          released.abort();
          setOpen(next);
        };
        window.addEventListener("pointerup", show, { signal: released.signal });
        window.addEventListener("pointercancel", show, { signal: released.signal });
      },
      onKeyDown: (e) => {
        if (actions.length === 0 || e.target !== e.currentTarget) return;
        if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
        e.preventDefault();
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        setOpen({ label, actions, x: r.left + 16, y: r.bottom, source: e.currentTarget });
      },
    }),
    [],
  );

  // opened: shown in the top layer where there is one, put inside the window, and focus on the first item
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    native.current = supportsPopover(el);
    if (native.current && !el.matches(":popover-open")) (el as HTMLElement & { showPopover: () => void }).showPopover();
    const r = el.getBoundingClientRect();
    const left = Math.max(MARGIN, Math.min(open.x, window.innerWidth - r.width - MARGIN));
    const top = Math.max(MARGIN, Math.min(open.y, window.innerHeight - r.height - MARGIN));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    // light dismiss (Esc, a click outside) closes it without us: the state follows, and focus goes back to the row
    const onToggle = (e: Event) => (e as Event & { newState?: string }).newState === "closed" && close(true);
    el.addEventListener("toggle", onToggle);
    return () => el.removeEventListener("toggle", onToggle);
  }, [open, close]);

  // no popover: Esc and a press outside close it, as the browser would
  useEffect(() => {
    if (!open || native.current) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && close(true);
    const press = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", press, true);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", press, true);
    };
  }, [open, close]);

  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => {
      e.preventDefault();
      items[(i + items.length) % items.length]?.focus();
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at < 0 ? -1 : at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(-1);
    else if (e.key === "Tab") close(true);
  };

  const menu = open ? (
    <div
      ref={ref}
      id={`wm-ctx-${id}`}
      className="wm-ctxmenu"
      role="menu"
      aria-label={open.label}
      data-testid="wm-context-menu"
      {...({ popover: "auto" } as object)}
      onKeyDown={onMenuKey}
    >
      {open.actions.map((a) => (
        <button
          key={a.key}
          type="button"
          role="menuitem"
          className={`wm-ctxitem${a.danger ? " wm-ctxitem-danger" : ""}`}
          onClick={() => {
            const el = ref.current;
            if (el && native.current && el.matches(":popover-open")) (el as HTMLElement & { hidePopover: () => void }).hidePopover();
            setOpen(null);
            a.onSelect();
          }}
        >
          {a.label}
        </button>
      ))}
    </div>
  ) : null;

  return { bind, menu };
}
