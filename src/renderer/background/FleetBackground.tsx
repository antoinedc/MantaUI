// Fleet: the automated inputs that failed and reach no chat (their chat is gone), in the same Background disclosure the chats draw,
// grouped by project. The box sends only those for a null scope, so nothing here is ever mixed with a chat's own activity. Drawn only
// while there is something to say; a read that failed says so (and offers "Try again") rather than leaving a failure unseen.

import { useCallback, useEffect, useMemo } from "react";
import type { Receipt } from "../../shared/backgroundTypes";
import { nowMs } from "../clock";
import { ErrorBoundary } from "../ErrorBoundary";
import { BackgroundDisclosure, showsDisclosure } from "./BackgroundActivity";
import { loadOlder, readBackground, useBackgroundEntry, watchBackground } from "./backgroundStore";
import { summarize } from "./model";

export const NO_PROJECT_LABEL = "Not in a project";

export function FleetBackground({ projectName }: { /** A project's display name from its id; null when it is not known. */ projectName: (project: string) => string | null }) {
  useEffect(() => watchBackground(null), []);
  const entry = useBackgroundEntry(null);
  const summary = useMemo(() => summarize(entry.items, entry.failed, null), [entry.items, entry.failed]);
  const groupLabel = useCallback((r: Receipt) => (r.project ? (projectName(r.project) ?? r.project) : NO_PROJECT_LABEL), [projectName]);
  const retry = useCallback(() => void readBackground(null), []);
  const older = useCallback(() => void loadOlder(null), []);
  if (entry.hidden || !showsDisclosure(summary, entry.error, entry.moreError != null || entry.cut)) return null;
  return (
    <div className="mb-6" data-testid="fleet-background">
      <ErrorBoundary>
        <BackgroundDisclosure
          sessionId={null}
          summary={summary}
          now={nowMs()}
          readError={entry.error}
          onRetryRead={retry}
          groupLabel={groupLabel}
          hasMore={entry.next != null}
          loadingMore={entry.loadingMore}
          moreError={entry.moreError}
          cut={entry.cut}
          onLoadOlder={older}
        />
      </ErrorBoundary>
    </div>
  );
}
