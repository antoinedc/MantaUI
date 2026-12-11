// The topic chips above the composer (consolidated work, phase 3; docs/screens/consolidated-work/rules.md §1, mockup-r4.html).
// A chip is an `aria-pressed` toggle: pressing it shows only that topic AND makes it the reply target (the next send carries its
// id); pressing it again, its ×, "Show the whole chat" or Esc goes back. The chips are a plain group of buttons in the tab order —
// no roving tabindex of our own. A chip widens to its whole title on hover and keyboard focus (CSS only, see topics.css); its
// accessible name is always the full title (the "Replying in" lead and the × are decoration).

import { X } from "lucide-react";
import type { TopicSummary } from "../../shared/topicsWire";
import { TopicDot } from "./TopicDot";
import { chipSet, type SupportedThread } from "./model";
import "./topics.css";

const STATUS_WORDS: Record<TopicSummary["status"], string> = { waiting: "Waiting on you", inProgress: "In progress", open: "Open", done: "Done" };

export function TopicChips({
  thread,
  older,
  selectedId,
  onSelect,
  onOpenAll,
}: {
  thread: SupportedThread;
  /** The loaded Older list: a selected older topic keeps its chip. */
  older?: ReadonlyArray<TopicSummary> | null;
  selectedId: string | null;
  onSelect: (topicId: string | null) => void;
  onOpenAll: () => void;
}) {
  const { chips, overflow } = chipSet(thread, selectedId, older);
  if (chips.length === 0 && overflow === 0) return null;
  return (
    <div
      role="group"
      aria-label="Topics"
      data-testid="topic-chips"
      className="manta-topic-chips"
      onKeyDown={(e) => {
        // Esc on a chip leaves the focus (back to the whole chat); the composer keeps its own Esc (interrupt).
        if (e.key === "Escape" && selectedId) {
          e.preventDefault();
          e.stopPropagation();
          onSelect(null);
        }
      }}
    >
      {chips.map((t) => {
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
      })}
      {overflow > 0 && (
        <button
          type="button"
          className="manta-topic-chip ovf"
          data-testid="topic-chip-more"
          aria-label={`${overflow} more ${overflow === 1 ? "topic" : "topics"} — open All topics`}
          onClick={onOpenAll}
        >
          +{overflow}
        </button>
      )}
    </div>
  );
}
