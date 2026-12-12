// The topics above the composer, grouped by status (docs/screens/consolidated-work/topic-navigation-proposals.html, proposal B · By status).
// Three buttons — "N waiting on you", "N in progress", "N open" — replace the chip row; a group with no topic has no button. A button opens
// that group's list just above it (a popover): every topic with its title in full and one line under it; a waiting topic says what it waits
// on (the box's own words, else words from the kind of item) and has an Answer button. Choosing a topic focuses it, exactly as a chip did:
// it shows only that topic AND is the reply target. The selected topic is the existing "Replying in … ×" chip at the end of the bar.
//
// Native platform pieces (modern-web-guidance `viewport-aware-dropdowns`, `toolbar`, `accessibility`): the bar is a `role="toolbar"` with
// ONE tab stop and ← → Home End between its buttons (the roving tabindex; the desktop's Chromium 126 has no `focusgroup`, a browser that
// has it supplies the keys itself); ↓ on a group button opens its list. The list is a `popover="auto"` (top layer, light dismiss, Esc)
// anchored to its button with CSS anchor positioning and flipping at the viewport edge, placed from the button's rectangle where the
// browser has no `position-area` (as MoveMenu does). Inside the list ↑ ↓ Home End move between topics, Enter shows one, Esc closes and
// returns to the button. No new data: the groups are derived from the topics' statuses (model.statusGroups).

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { X } from "lucide-react";
import type { TopicSummary } from "../../shared/topicsWire";
import { placeFloating } from "../Popover";
import { TopicDot } from "./TopicDot";
import { canAnswer, nextIndex, selectableTopic, statusGroups, waitingWords, whenLabel, workingAgents, workStateWords, type StatusGroupKey, type SupportedThread } from "./model";
import { nowMs } from "../clock";
import "./topics.css";

const GROUPS: ReadonlyArray<{ key: StatusGroupKey; button: string; heading: string }> = [
  { key: "waiting", button: "waiting on you", heading: "Waiting on you" },
  { key: "inProgress", button: "in progress", heading: "In progress" },
  { key: "open", button: "open", heading: "Open" },
];

/** True when the browser has native `focusgroup` (the toolbar's roving tab stop and arrow keys then come from the browser). */
const hasNativeFocusgroup = () => typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype;

/** The line under a topic's title in a list: what it waits on, who is working on it, or that nothing runs. */
function subline(t: TopicSummary, now: number): string {
  if (t.status === "waiting") return `Waiting on you · ${waitingWords(t.waiting)}`;
  const running = t.work.find((w) => w.state === "running" || w.state === "paused");
  if (t.status === "inProgress") return running ? [running.agent ?? workingAgents(t)[0], workStateWords(running, now)].filter(Boolean).join(" · ") : "In progress";
  return `Open · nothing running · ${whenLabel(t.updatedAt, now)}`;
}

export function TopicStatusBar({
  thread,
  older,
  selectedId,
  onSelect,
}: {
  thread: SupportedThread;
  /** The loaded Older list: a selected older topic keeps its "Replying in" chip. */
  older?: ReadonlyArray<TopicSummary> | null;
  selectedId: string | null;
  onSelect: (topicId: string | null) => void;
}) {
  const groups = statusGroups(thread);
  const shown = GROUPS.filter((g) => groups[g.key].length > 0);
  const selected = selectableTopic(thread, older, selectedId);

  const uid = useId().replace(/:/g, "");
  const anchor = (k: StatusGroupKey) => `--manta-status-${uid}-${k}`;
  const barRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState<StatusGroupKey | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  // what was open when the pointer went down: light dismiss closes the list before the click arrives, and that click must not reopen it
  const openAtPress = useRef<StatusGroupKey | null | undefined>(undefined);
  const [nativeFocusgroup] = useState(hasNativeFocusgroup);

  // the roving tab stop: the last control focused, else the first
  const [stopKey, setStopKey] = useState<string | null>(null);
  const keys = [...shown.map((g) => g.key as string), ...(selected ? ["selected"] : [])];
  const tabStop = stopKey != null && keys.includes(stopKey) ? stopKey : (keys[0] ?? null);

  const triggerOf = useCallback((k: StatusGroupKey) => barRef.current?.querySelector<HTMLButtonElement>(`button[data-group="${k}"]`) ?? null, []);

  // a group that empties while its list is open closes it
  const openCount = open ? groups[open].length : 0;
  useEffect(() => {
    if (open && openCount === 0) popRef.current?.hidePopover();
  }, [open, openCount]);

  // show the popover once it is rendered, place it where the browser has no anchor positioning, move into it, and follow its native
  // closing (light dismiss, Esc) — React 18 does not route `toggle` on a plain element
  useEffect(() => {
    const el = popRef.current;
    if (!open || !el) return;
    if (!el.matches(":popover-open")) el.showPopover();
    const trigger = triggerOf(open);
    if (!CSS.supports("position-area", "block-start") && trigger) {
      const a = trigger.getBoundingClientRect();
      const { top, left } = placeFloating(a, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, "above", "start", 6);
      el.style.top = `${top}px`;
      el.style.left = `${left}px`;
    }
    el.querySelector<HTMLButtonElement>("button[data-row]")?.focus();
    const onToggle = (e: Event) => {
      if ((e as ToggleEvent).newState !== "closed") return;
      // back to the button, unless the person has already put the focus somewhere else (a click into the message box)
      const active = document.activeElement;
      const lost = active == null || active === document.body || el.contains(active);
      setOpen(null);
      if (lost) trigger?.focus();
    };
    el.addEventListener("toggle", onToggle);
    return () => el.removeEventListener("toggle", onToggle);
  }, [open, triggerOf]);

  if (shown.length === 0 && !selected) return null;

  const pick = (id: string) => {
    popRef.current?.hidePopover();
    onSelect(id);
  };

  const onBarKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // Esc on a control leaves the focus (back to the whole chat); the composer keeps its own Esc (interrupt).
    if (e.key === "Escape" && selectedId) {
      e.preventDefault();
      e.stopPropagation();
      onSelect(null);
      return;
    }
    const target = e.target as HTMLElement;
    if (e.key === "ArrowDown" && target.dataset.group) {
      e.preventDefault();
      setOpen(target.dataset.group as StatusGroupKey);
      return;
    }
    if (nativeFocusgroup) return;
    const items = [...(barRef.current?.querySelectorAll<HTMLButtonElement>("button[data-roving]") ?? [])];
    const i = nextIndex(items.indexOf(target as HTMLButtonElement), items.length, e.key, "row");
    if (i == null) return;
    e.preventDefault();
    items[i].focus();
  };

  const onListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-row]")];
    const i = nextIndex(rows.indexOf(document.activeElement as HTMLButtonElement), rows.length, e.key, "list");
    if (i == null) return;
    e.preventDefault();
    rows[i].focus();
  };

  const now = nowMs();
  const group = open ? GROUPS.find((g) => g.key === open)! : null;
  const list = open ? groups[open] : [];

  return (
    <>
      <div
        ref={barRef}
        role="toolbar"
        aria-label="Topics by status"
        data-testid="topic-status-bar"
        className="manta-topic-bar"
        {...({ focusgroup: "toolbar wrap" } as object)}
        onKeyDown={onBarKeyDown}
      >
        {shown.map((g) => (
          <button
            key={g.key}
            type="button"
            className="manta-status-btn"
            data-testid="topic-status-button"
            data-group={g.key}
            data-roving=""
            aria-expanded={open === g.key}
            aria-controls={open === g.key ? `manta-status-list-${uid}` : undefined}
            tabIndex={nativeFocusgroup ? undefined : g.key === tabStop ? 0 : -1}
            style={{ anchorName: anchor(g.key) } as CSSProperties}
            onFocus={() => setStopKey(g.key)}
            onPointerDown={() => {
              openAtPress.current = openRef.current;
            }}
            onClick={() => {
              const was = openAtPress.current === undefined ? openRef.current : openAtPress.current;
              openAtPress.current = undefined;
              if (was === g.key) popRef.current?.hidePopover();
              else setOpen(g.key);
            }}
          >
            <TopicDot status={g.key} />
            <span>
              <span className="num">{groups[g.key].length}</span> {g.button}
            </span>
          </button>
        ))}
        {selected && (
          <span className="manta-topic-selwrap">
            <button
              type="button"
              className="manta-topic-chip"
              data-testid="topic-chip"
              data-topic-id={selected.id}
              data-status={selected.status}
              data-roving=""
              aria-pressed="true"
              title={selected.title}
              tabIndex={nativeFocusgroup ? undefined : tabStop === "selected" ? 0 : -1}
              onFocus={() => setStopKey("selected")}
              onClick={() => onSelect(null)}
            >
              <TopicDot status={selected.status} />
              <span className="pre" aria-hidden="true">
                Replying in
              </span>
              <span className="l">{selected.title}</span>
              <span className="x" aria-hidden="true">
                <X size={12} />
              </span>
            </button>
          </span>
        )}
      </div>
      {group && (
        <div
          key={group.key}
          ref={popRef}
          id={`manta-status-list-${uid}`}
          {...({ popover: "auto" } as Record<string, string>)}
          role="group"
          aria-label={group.heading}
          data-testid="topic-status-popover"
          data-group={group.key}
          className="manta-topic-list-pop"
          style={{ positionAnchor: anchor(group.key) } as CSSProperties}
          onKeyDown={onListKeyDown}
        >
          <h3 className="pg" id={`manta-status-h-${uid}`}>
            {group.heading} <span className="n">{list.length}</span>
          </h3>
          <ul className="lst" data-testid="topic-status-list" aria-labelledby={`manta-status-h-${uid}`}>
            {list.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  className="trow"
                  data-testid="topic-status-row"
                  data-row=""
                  data-topic-id={t.id}
                  data-status={t.status}
                  aria-current={t.id === selectedId ? "true" : undefined}
                  title={t.title}
                  onClick={() => pick(t.id)}
                >
                  <TopicDot status={t.status} />
                  <span className="tt">
                    <span className="t1">{t.title}</span>
                    <span className="s">{subline(t, now)}</span>
                  </span>
                </button>
                {/* an item that lives in Needs you has no card in this chat to answer: the row alone shows the topic */}
                {t.status === "waiting" && canAnswer(t.waiting) && (
                  <button type="button" className="ans" data-testid="topic-status-answer" data-topic-id={t.id} aria-label={`Answer: ${t.title}`} onClick={() => pick(t.id)}>
                    Answer
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="foot" aria-hidden="true">
            <span>↑ ↓ to move · Enter to show it</span>
            <span>Esc closes</span>
          </div>
        </div>
      )}
    </>
  );
}
