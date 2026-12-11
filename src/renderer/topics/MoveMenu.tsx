// "Move to topic…" on a USER message of the project chat (consolidated work, phase 3; mockup-r4 `.menu`). The ⋯ shows on hover and on
// focus; it opens a popover menu anchored to it: the active topics (dot + title) and "No topic (plain chat)", the message's current
// place marked and not choosable. Choosing awaits the box and says what happened in a toast with Undo (actions.moveToTopic).
//
// Native platform pieces (modern-web-guidance `menu`): a `popover="auto"` menu (top layer, light dismiss, Esc) positioned with CSS anchor
// positioning (`position-anchor` on the ⋯'s own `anchor-name`), flipping at the viewport edge, with a placement from the ⋯'s rectangle
// where the browser has no anchor positioning (Chromium 126 in the desktop app predates `position-area`). The declarative command invoker
// (`commandfor`/`command`) needs Chromium 135 and the bundled Electron is Chromium 126, so the ⋯ opens the popover from its click
// (`showPopover`); the menu is rendered only while open. Arrow keys / Home / End move between items (native `focusgroup` is not
// available either), Enter chooses, Esc closes and returns focus to the ⋯.

import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { TopicDot } from "./TopicDot";
import { placeFloating } from "../Popover";
import { moveToTopic } from "./actions";
import { activeTopics, isSupportedMembership, isSupportedThread } from "./model";
import { useTopicsEntry } from "./topicsStore";
import "./topics.css";

export const MoveMenu = memo(function MoveMenu({ sessionId, messageId }: { sessionId: string; messageId: string }) {
  const entry = useTopicsEntry(sessionId);
  const uid = useId().replace(/:/g, "");
  const anchor = `--manta-more-${uid}`;
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const enterOnOpen = useRef(false);
  const [moving, setMoving] = useState(false);

  const thread = isSupportedThread(entry.thread) ? entry.thread : null;
  const membership = isSupportedMembership(entry.membership) ? entry.membership : null;

  // show the popover once it is rendered; remember to enter it when the keyboard opened it
  useEffect(() => {
    const el = menuRef.current;
    if (!open || !el) return;
    if (!el.matches(":popover-open")) el.showPopover();
    // Without CSS anchor positioning (the desktop's Chromium 126) the menu is placed from the ⋯'s rectangle.
    if (!CSS.supports("position-area", "block-end") && btnRef.current) {
      const a = btnRef.current.getBoundingClientRect();
      const { top, left } = placeFloating(a, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, "below", "end");
      el.style.top = `${top}px`;
      el.style.left = `${left}px`;
    }
    if (enterOnOpen.current) {
      enterOnOpen.current = false;
      el.querySelector<HTMLButtonElement>('button[role="menuitem"]:not([aria-disabled="true"])')?.focus();
    }
  }, [open]);

  // light dismiss / Esc close the popover natively: a native `toggle` listener (React 18 does not route `toggle` on a plain element) puts
  // the state and the focus back on the ⋯
  useEffect(() => {
    const el = menuRef.current;
    if (!open || !el) return;
    const onToggle = (e: Event) => {
      if ((e as ToggleEvent).newState === "closed") {
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    el.addEventListener("toggle", onToggle);
    return () => el.removeEventListener("toggle", onToggle);
  }, [open]);

  const close = useCallback((refocus: boolean) => {
    const el = menuRef.current;
    if (el?.matches(":popover-open")) el.hidePopover();
    setOpen(false);
    if (refocus) btnRef.current?.focus();
  }, []);

  if (!thread || !membership) return null;
  const topics = activeTopics(thread);
  const current = membership.messages[messageId] ?? membership.sessionTopic ?? null;

  const choose = async (toTopicId: string | null, toTitle: string | null) => {
    close(true);
    setMoving(true);
    await moveToTopic({ sessionId, messageId, toTopicId, toTitle });
    setMoving(false);
  };

  const items: Array<{ id: string | null; title: string; status: (typeof topics)[number]["status"] | null }> = [
    ...topics.map((t) => ({ id: t.id, title: t.title, status: t.status })),
    { id: null, title: "No topic (plain chat)", status: null },
  ];

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="manta-topic-more absolute right-0 z-10 grid h-6 w-6 place-items-center rounded-xs border-0 bg-transparent text-text-faint hover:bg-fill-hover hover:text-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        style={{ bottom: -24, anchorName: anchor } as React.CSSProperties}
        data-testid="topic-move-trigger"
        aria-label="More for this message"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={moving}
        onClick={(e) => {
          if (open) {
            close(false);
            return;
          }
          // detail 0 = the keyboard (Enter / Space) pressed it: enter the menu; a pointer open keeps focus on the ⋯
          enterOnOpen.current = e.detail === 0;
          setOpen(true);
        }}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={menuRef}
          {...({ popover: "auto" } as Record<string, string>)}
          role="menu"
          aria-label="Move to topic"
          data-testid="topic-move-menu"
          className="manta-topic-menu"
          style={{ positionAnchor: anchor } as React.CSSProperties}
          onKeyDown={(e) => {
            const els = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')].filter((b) => b.getAttribute("aria-disabled") !== "true");
            const at = els.indexOf(document.activeElement as HTMLButtonElement);
            const go = (i: number) => {
              e.preventDefault();
              els[(i + els.length) % els.length]?.focus();
            };
            if (e.key === "ArrowDown") go(at + 1);
            else if (e.key === "ArrowUp") go(at <= 0 ? els.length - 1 : at - 1);
            else if (e.key === "Home") go(0);
            else if (e.key === "End") go(els.length - 1);
          }}
        >
          <div className="mh" aria-hidden="true">
            Move to topic…
          </div>
          {items.map((it) => {
            const here = it.id === current;
            return (
              <button
                key={it.id ?? "none"}
                type="button"
                role="menuitem"
                aria-disabled={here ? "true" : undefined}
                data-testid="topic-move-item"
                data-topic-id={it.id ?? ""}
                onClick={async () => {
                  if (here) return;
                  await choose(it.id, it.id ? it.title : null);
                }}
              >
                {it.status ? <TopicDot status={it.status} /> : <span aria-hidden="true" style={{ width: 7 }} />}
                <span className="t">{it.title}</span>
                {here && <span className="ml-auto text-meta text-text-faint">Here now</span>}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
});
