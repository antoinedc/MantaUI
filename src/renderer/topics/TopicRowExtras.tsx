// What hangs under an assistant reply of the project chat, outside the memoized MessageRow (so a keystroke never re-renders a row):
// the topic card, the "This became a topic" line and the "Looks related to … · Move it there" line. Plain data in (ids only); the
// text comes from the store.

import { memo, useState } from "react";
import type { OpencodePart } from "../../shared/types";
import { ErrorBoundary } from "../ErrorBoundary";
import { TopicCard } from "./TopicCard";
import { moveToTopic } from "./actions";
import { useTopicById } from "./topicsStore";
import type { TopicExtra } from "./focus";
import "./topics.css";

const earlier = (n: number) => `with the ${n} earlier ${n === 1 ? "message" : "messages"} about it`;

function PromotionNote({ topicId, movedCount }: { topicId: string; movedCount: number }) {
  const hit = useTopicById(topicId);
  if (!hit) return null;
  return (
    <div className="manta-topic-note" data-testid="topic-promotion">
      <span>
        This became a topic · <b>{hit.topic.title}</b> · {earlier(movedCount)}
      </span>
    </div>
  );
}

function SuggestionNote({ sessionId, topicId, userMessageId }: { sessionId: string; topicId: string; userMessageId: string }) {
  const hit = useTopicById(topicId);
  const [moving, setMoving] = useState(false);
  if (!hit) return null;
  const { topic } = hit;
  return (
    <div className="manta-topic-note" data-testid="topic-suggestion">
      <span>
        Looks related to <b>{topic.title}</b>
      </span>
      <button
        type="button"
        className="manta-minibtn"
        disabled={moving}
        onClick={async () => {
          setMoving(true);
          await moveToTopic({ sessionId, messageId: userMessageId, toTopicId: topic.id, toTitle: topic.title });
          setMoving(false);
        }}
      >
        {moving ? "Moving…" : "Move it there"}
      </button>
    </div>
  );
}

export const TopicRowExtras = memo(function TopicRowExtras({
  extras,
  sessionId,
  resultParts,
  embedResults,
}: {
  extras: ReadonlyArray<TopicExtra>;
  sessionId: string;
  resultParts: ReadonlyMap<string, OpencodePart>;
  embedResults: boolean;
}) {
  return (
    <div className="flex flex-col" style={{ gap: "var(--sp-2)", marginTop: "var(--sp-2)" }} data-testid="topic-extras">
      {extras.map((x) => (
        <ErrorBoundary key={`${x.kind}:${x.topicId}`}>
          {x.kind === "card" ? (
            <TopicCard topicId={x.topicId} resultParts={resultParts} embedResults={embedResults} />
          ) : x.kind === "promotion" ? (
            <PromotionNote topicId={x.topicId} movedCount={x.movedCount} />
          ) : (
            <SuggestionNote sessionId={sessionId} topicId={x.topicId} userMessageId={x.userMessageId} />
          )}
        </ErrorBoundary>
      ))}
    </div>
  );
});
