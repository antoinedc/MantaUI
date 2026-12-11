// A short message Manta wrote for the founder out of a background check-in (consolidated work, phase 4b): Manta's own text, the same way
// an assistant reply is drawn, with where it came from in small text under it ("From the scheduled check-in"). It is not a founder bubble
// and has no control. It belongs to its topic: while that topic is focused it is one of its messages (see focusIncludesBackgroundMessage).

import { memo } from "react";
import { renderMarkdown } from "../MarkdownBody";
import { noteSourceLine } from "./model";
import "../topics/topics.css";

export const TopicNote = memo(function TopicNote({ text, source, topicId }: { text: string; source: string; topicId: string | null }) {
  const from = noteSourceLine(source);
  return (
    <div data-testid="topic-note" data-topic-id={topicId ?? undefined}>
      <div className="break-words text-text">{renderMarkdown(text.replace(/^\n+|\n+$/g, ""))}</div>
      {from && (
        <p className="manta-topic-note m-0 mt-1" data-testid="topic-note-source">
          {from}
        </p>
      )}
    </div>
  );
});
