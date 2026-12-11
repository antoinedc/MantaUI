// The topic chips above the composer (consolidated work; docs/screens/consolidated-work/chips-r5.md, prototype chips-r5.html).
// Every active topic has a chip. Up to two Waiting-on-you chips are pinned at the start; the others scroll sideways in a row with edge
// fades (no "+N"). A chip is an `aria-pressed` toggle: pressing it shows only that topic AND makes it the reply target (the next send
// carries its id); pressing it again, its ×, "Show the whole chat" or Esc goes back. The row is a `role="toolbar"` with ONE tab stop
// (the selected chip, else the first; the last one focused is remembered), ← → Home End move between chips (the roving tabindex of
// modern-web-guidance `toolbar`: Chromium 126 has no `focusgroup`). A chip widens to its whole title on pointer rest and keyboard focus;
// the behaviour — measuring, easing, scrolling, the reduced-motion label — is useChipRow.ts. The accessible name of a chip is always
// its full title (the "Replying in" lead, the "?" and the × are decoration).

import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { TopicSummary } from "../../shared/topicsWire";
import { TopicDot } from "./TopicDot";
import { chipSet, type SupportedThread } from "./model";
import { hasNativeFocusgroup } from "./chipRow";
import { useChipRow } from "./useChipRow";
import "./topics.css";

const STATUS_WORDS: Record<TopicSummary["status"], string> = { waiting: "Waiting on you", inProgress: "In progress", open: "Open", done: "Done" };

export function TopicChips({
  thread,
  older,
  selectedId,
  onSelect,
}: {
  thread: SupportedThread;
  /** The loaded Older list: a selected older topic keeps its chip. */
  older?: ReadonlyArray<TopicSummary> | null;
  selectedId: string | null;
  onSelect: (topicId: string | null) => void;
}) {
  const { pinned, rest } = chipSet(thread, selectedId, older);
  const all = [...pinned, ...rest];

  // the roving tab stop: the last chip focused, else the selected one, else the first
  const [focusedId, setFocusedId] = useState<string | null>(null);
  useEffect(() => {
    if (selectedId) setFocusedId(selectedId);
  }, [selectedId]);
  const stopId = [focusedId, selectedId].find((id) => id != null && all.some((t) => t.id === id)) ?? all[0]?.id ?? null;

  const [nativeFocusgroup] = useState(hasNativeFocusgroup);

  const rowRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLDivElement>(null);
  useChipRow(
    { row: rowRef, scroller: scrollerRef, label: labelRef },
    {
      present: all.length > 0,
      // anything that changes a chip's width or place: measured again
      signature: `${pinned.length}|${selectedId ?? ""}|${all.map((t) => `${t.id}\u0001${t.status}\u0001${t.title}`).join("\u0002")}`,
      selectedId,
      onFocusChip: setFocusedId,
      nativeFocusgroup,
    },
  );

  if (all.length === 0) return null;

  const chip = (t: TopicSummary) => {
    const selected = t.id === selectedId;
    return (
      <button
        key={t.id}
        type="button"
        className="manta-topic-chip"
        data-testid="topic-chip"
        data-topic-id={t.id}
        data-status={t.status}
        aria-pressed={selected}
        aria-description={STATUS_WORDS[t.status]}
        tabIndex={nativeFocusgroup ? undefined : t.id === stopId ? 0 : -1}
        onClick={() => onSelect(selected ? null : t.id)}
      >
        <TopicDot status={t.status} />
        {t.status === "waiting" && !selected && (
          <span className="q" aria-hidden="true">
            ?
          </span>
        )}
        {selected && (
          <span className="pre" aria-hidden="true">
            Replying in
          </span>
        )}
        <span className="l">{t.title}</span>
        {selected && (
          <span className="x" aria-hidden="true">
            <X size={12} />
          </span>
        )}
      </button>
    );
  };

  return (
    <div
      ref={rowRef}
      role="toolbar"
      aria-label="Topics"
      data-testid="topic-chips"
      className="manta-topic-chips"
      {...({ focusgroup: "toolbar wrap" } as object)}
      onKeyDown={(e) => {
        // Esc on a chip leaves the focus (back to the whole chat); the composer keeps its own Esc (interrupt).
        if (e.key === "Escape" && selectedId) {
          e.preventDefault();
          e.stopPropagation();
          onSelect(null);
        }
      }}
    >
      {pinned.length > 0 && <div className="manta-topic-pinned">{pinned.map(chip)}</div>}
      {/* tabIndex -1: newer Chromium makes a scroller whose children are all tabindex -1 a tab stop of its own */}
      <div ref={scrollerRef} className="manta-topic-scroller" tabIndex={-1}>
        {rest.map(chip)}
      </div>
      {/* reduced motion: the whole title of a truncated chip, drawn above it (a popover, so it sits over everything); it only repeats the name */}
      <div ref={labelRef} className="manta-topic-chip-label" aria-hidden="true" {...({ popover: "manual" } as object)} />
    </div>
  );
}
