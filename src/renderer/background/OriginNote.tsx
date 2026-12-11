// A user message that a background source sent (the box stamps `info.origin`), drawn as one quiet line instead of a founder bubble:
// "Manta was asked to check this with you · from the scheduled check-in". Its text is not shown (it is Manta's instruction, not
// something the founder said) and it has no control of its own; it stays in its topic like any message.

import { memo } from "react";
import type { MessageOrigin } from "../../shared/topicsWire";
import { originNoteText } from "./model";
import "../topics/topics.css";

export const OriginNote = memo(function OriginNote({ origin }: { origin: MessageOrigin }) {
  return (
    <p className="manta-topic-note m-0" data-testid="origin-note" data-origin={origin.kind}>
      {originNoteText(origin)}
    </p>
  );
});
