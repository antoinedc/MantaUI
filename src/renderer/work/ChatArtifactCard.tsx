// The compact artifact card under the reply that delivers it (UI build plan row 15, mockup r9 `.achat`): the same row as Ready for you and the Artifacts list (`ArtifactRow`: kind tile, title,
// who made it on which model and when, ONE primary action), set in a card of the conversation's own. It carries no project pill (the conversation is the project's) and no Dismiss: the
// person acts on it or leaves it; Ready for you is where a thing is cleared without opening.
//
// Read opens the report in a side panel, as it does in Ready for you (the row hands the report over; the panel is this card's own).

import { memo, useState } from "react";
import type { ArtifactRow as Row } from "../../shared/workTypes";
import { ArtifactRow } from "./ArtifactRow";
import { Sheet } from "./Sheet";

/** Dismiss is not offered on this card (the CSS leaves no slot for it); the row asks for the handler, so a press, were one ever possible, says so instead of doing nothing. */
const noDismiss = (): Promise<void> => Promise.reject(new Error("Dismiss isn’t offered in the conversation. Use Ready for you."));

export const ChatArtifactCards = memo(function ChatArtifactCards({ rows }: { rows: readonly Row[] }) {
  const [acted, setActed] = useState<ReadonlySet<string>>(new Set());
  const [reading, setReading] = useState<{ title: string; body: string } | null>(null);
  return (
    <div className="wm-chatarts" data-testid="wm-chat-artifacts">
      {rows.map((r) => {
        // spread, so a row that takes `onRead` (this one) or has its own report panel (a later one) is the row's own business
        const rowProps = { row: r, acted: acted.has(r.id), onActed: (x: Row) => setActed((s) => new Set(s).add(x.id)), onDismiss: noDismiss, onRead: (_row: Row, read: { title: string; body: string }) => setReading(read) };
        return (
          <div key={r.id} className="wm-chatart">
            <ArtifactRow {...rowProps} />
          </div>
        );
      })}
      <Sheet open={reading != null} onClose={() => setReading(null)} title={reading?.title ?? ""}>
        <div className="wm-sheet-body">{reading?.body}</div>
      </Sheet>
    </div>
  );
});
