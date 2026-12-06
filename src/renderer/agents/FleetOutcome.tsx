// ===== The one outcome sentence of a project (docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md §4.1) =====
//
// A second plain paragraph under the project's short summary: the sentence, a link that works (Open mockup / Download <file>), and when it
// was reported. No title, card, badge or tint. The link's press ends visibly: a save names its folder (with Reveal) or says why it failed.

import { useState, type ReactNode } from "react";
import { isPageArtifact } from "../requests/artifactState";
import { PrivateViewer, useSaveResult } from "../requests/ResultActions";
import { reportedLabel } from "./fleetView";
import type { Outcome, OutcomeLink } from "./fleetOutcomes";

const linkButton = "m-0 inline-flex min-h-7 items-center whitespace-nowrap rounded-xs border-0 bg-transparent p-0 text-label font-medium text-accent-tx hover:underline hover:underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-default disabled:text-text-muted disabled:no-underline";
const paragraph = "m-0 mt-2 max-w-[72ch] text-body leading-[1.55] text-text-muted [text-wrap:pretty]";

function Sentence({ outcome, now, children }: { outcome: Outcome; now: number; children?: ReactNode }) {
  return (
    <p data-testid="fleet-outcome" className={paragraph}>
      {outcome.text}
      {children}{" "}
      <span data-testid="fleet-outcome-time" className="whitespace-nowrap text-meta tabular-nums">
        ({reportedLabel(outcome.at, now)})
      </span>
    </p>
  );
}

function WithLink({ outcome, link, now }: { outcome: Outcome; link: OutcomeLink; now: number }) {
  const page = isPageArtifact(link.artifact);
  const [viewing, setViewing] = useState(false);
  const file = useSaveResult(link.row, link.answer, link.artifact);
  return (
    <div data-testid="fleet-outcome-block">
      <Sentence outcome={outcome} now={now}>
        {" "}
        {page ? (
          <button type="button" className={linkButton} onClick={() => setViewing(true)}>
            Open mockup
          </button>
        ) : (
          <button type="button" className={linkButton} disabled={file.busy} onClick={() => void file.save()}>
            {file.busy ? "Saving…" : `Download ${link.artifact.label}`}
          </button>
        )}
      </Sentence>
      {file.savedMessage && (
        <p role="status" data-testid="fleet-outcome-saved" className="m-0 mt-1 text-meta text-text-muted">
          {file.savedMessage}{" "}
          <button type="button" className={linkButton} onClick={() => void file.reveal()}>
            Reveal
          </button>
        </p>
      )}
      {file.error && (
        <p role="alert" data-testid="fleet-outcome-error" className="m-0 mt-1 break-words text-meta text-danger">
          {file.error}
        </p>
      )}
      {viewing && <PrivateViewer row={link.row} answer={link.answer} artifact={link.artifact} onClose={() => setViewing(false)} />}
    </div>
  );
}

export function FleetOutcome({ outcome, now }: { outcome: Outcome; now: number }) {
  return outcome.link ? <WithLink outcome={outcome} link={outcome.link} now={now} /> : <Sentence outcome={outcome} now={now} />;
}
