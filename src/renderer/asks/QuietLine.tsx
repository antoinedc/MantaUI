// A message the user wrote in a line, noted in the main conversation as one quiet row (docs/screens/asks). Pressing it opens the line.
import type { AskLine, AskNoteMetadata } from "../../shared/askTypes";
import "./asks.css";

export function QuietLine({ messageId, note, line, onOpen }: {
  messageId: string;
  note: AskNoteMetadata["askNote"];
  /** The line as the list holds it; without it there is nothing to open, and the row is plain text. */
  line: AskLine | undefined;
  onOpen: (line: AskLine) => void;
}) {
  const words = (
    <>
      <b>{line?.title ?? note.title}</b> · {note.count > 1 ? `You added ${note.count} messages` : "You added a message"}
    </>
  );
  return (
    <div className="asks-quiet" data-message-id={messageId}>
      {line ? (
        <button type="button" onClick={() => onOpen(line)}>{words}</button>
      ) : (
        <span>{words}</span>
      )}
    </div>
  );
}
