// The top of a focused topic (consolidated work, phase 3): the one quiet line "title · Show the whole chat", the "Earlier, in
// *title*" fold when the topic's history lives in an older conversation, and — when the reply the topic card hangs under is not part
// of what is shown — the topic card itself.
//
// "Earlier, in …" is a native <details>: opening it opens the existing read-only view of that conversation (the same view and Back bar
// as an earlier handoff part); nothing of it is loaded before then. If it can't be opened the fold says so and stays shut.

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { OpencodePart } from "../../shared/types";
import type { LiveCard, TopicSummary } from "../../shared/topicsWire";
import { LiveCardView } from "../background/LiveCard";
import { TopicCard } from "./TopicCard";
import "./topics.css";

const NO_CARDS: ReadonlyArray<LiveCard> = [];

export function TopicFocusHeader({
  topic,
  pinnedCards = NO_CARDS,
  cardHere,
  resultParts,
  onLeave,
  onOpenSource,
}: {
  topic: TopicSummary;
  /** The running live cards of this topic (phase 4): pinned under the focus line, and not also rows of the list. */
  pinnedCards?: ReadonlyArray<LiveCard>;
  /** The topic card is not drawn under any reply shown here: draw it at the top. */
  cardHere: boolean;
  resultParts: ReadonlyMap<string, OpencodePart>;
  onLeave: () => void;
  /** Open the read-only view of the older conversation; resolves with a sentence when it could not be opened. */
  onOpenSource: (source: NonNullable<TopicSummary["source"]>) => Promise<string | null>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const source = topic.source;
  return (
    <div className="flex flex-col gap-2" data-testid="topic-focus-header">
      <div className="manta-focus-line" data-testid="topic-focus-line">
        <b title={topic.title}>{topic.title}</b>
        <span aria-hidden="true">·</span>
        <button type="button" className="manta-linkbtn" onClick={onLeave}>
          Show the whole chat
        </button>
      </div>
      {pinnedCards.map((c) => (
        <LiveCardView key={c.id} card={c} />
      ))}
      {source && (
        <details
          className="manta-topic-work"
          data-testid="topic-earlier"
          onToggle={async (e) => {
            const el = e.currentTarget;
            if (!el.open || opening) return;
            setOpening(true);
            setError(null);
            const problem = await onOpenSource(source);
            setOpening(false);
            if (problem) {
              setError(problem);
              el.open = false;
            }
          }}
        >
          <summary>
            <ChevronRight size={11} aria-hidden="true" />
            <span>
              Earlier, in <b className="font-semibold text-text-muted">{source.title}</b>
            </span>
          </summary>
          {opening && <p className="m-0 mt-1 text-meta text-text-faint">Opening…</p>}
        </details>
      )}
      {error && (
        <p role="alert" className="m-0 text-meta text-danger" data-testid="topic-earlier-error">
          {error}
        </p>
      )}
      {cardHere && <TopicCard topicId={topic.id} resultParts={resultParts} embedResults={false} />}
    </div>
  );
}
