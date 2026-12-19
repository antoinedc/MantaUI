// The compact artifact card under the reply that delivers it (UI build plan row 15, mockup r9 `.achat`): the same row as Ready for you and the Artifacts list (`ArtifactRow`: kind tile, title,
// who made it on which model and when, ONE primary action), set in a card of the conversation's own. No project pill (the conversation is the project's) and no Dismiss (the row draws one only
// where it is handed `onDismiss`): the person acts on the card or leaves it. Context and Read open the panels the row opens everywhere (artifactPanelStore, mounted once by App).

import { memo, useState } from "react";
import type { ArtifactRow as Row } from "../../shared/workTypes";
import { ArtifactRow } from "./ArtifactRow";

export const ChatArtifactCards = memo(function ChatArtifactCards({ rows }: { rows: readonly Row[] }) {
  const [acted, setActed] = useState<ReadonlySet<string>>(new Set());
  return (
    <div className="wm-chatarts" data-testid="wm-chat-artifacts">
      {rows.map((r) => (
        <div key={r.id} className="wm-chatart">
          <ArtifactRow row={r} acted={acted.has(r.id)} onActed={(x) => setActed((s) => new Set(s).add(x.id))} />
        </div>
      ))}
    </div>
  );
});
