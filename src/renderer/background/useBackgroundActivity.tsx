// Everything a chat panel needs to draw background receipts, in one hook so ChatPanel itself grows by a few lines: the watch on the
// scope (read on open, on hints, reconnects and focus), the map of transcript messages the box has confirmed as automated inputs, and
// the one disclosure beside the chat's cards. Inert — nothing drawn, nothing changed — on a box without the channels, in a chat the box
// does not know and while nothing was ever recorded: the transcript then draws exactly as before.

import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { OpencodeMessage } from "../../shared/types";
import { nowMs } from "../clock";
import { ErrorBoundary } from "../ErrorBoundary";
import { BackgroundDisclosure, showsDisclosure } from "./BackgroundActivity";
import { loadOlder, readBackground, useBackgroundEntry, watchBackground } from "./backgroundStore";
import { inputsByMessageId, stabilizeInputs, summarize, wantsOlderForTranscript, type BackgroundInput } from "./model";

type Args = {
  sessionId: string;
  /** Off for surfaces that are never a Manta-led chat (a routine run, an agent's own conversation, a job's read-only view). */
  enabled: boolean;
  /** The panel is the one on screen: only that one reads (every chat is mounted at once). */
  isActive: boolean;
  /** What the transcript has loaded, oldest first. */
  messages: ReadonlyArray<OpencodeMessage> | null;
  /** The selected topic (the focus), else null = the whole chat. */
  selectedTopicId: string | null;
};

export type BackgroundActivity = {
  /** Transcript messages the box has confirmed as automated inputs, by message id; undefined = none (nothing is replaced). */
  inputs: ReadonlyMap<string, BackgroundInput> | undefined;
  /** The disclosure for beside the chat's cards; null = nothing to say. */
  node: ReactNode;
};

const oldestCreated = (messages: ReadonlyArray<OpencodeMessage> | null): number | null => {
  if (!messages) return null;
  for (const m of messages) {
    const t = m.info.time?.created;
    if (typeof t === "number" && !m.info.optimistic) return t;
  }
  return null;
};

export function useBackgroundActivity({ sessionId, enabled, isActive, messages, selectedTopicId }: Args): BackgroundActivity {
  const watching = enabled && isActive;
  useEffect(() => (watching ? watchBackground(sessionId) : undefined), [watching, sessionId]);
  const entry = useBackgroundEntry(sessionId, enabled);

  const prevInputs = useRef<ReadonlyMap<string, BackgroundInput> | null>(null);
  const inputs = useMemo(() => {
    const next = stabilizeInputs(prevInputs.current, inputsByMessageId(entry.items));
    prevInputs.current = next;
    return next.size === 0 ? undefined : next;
  }, [entry.items]);

  const summary = useMemo(() => summarize(entry.items, entry.failed, selectedTopicId), [entry.items, entry.failed, selectedTopicId]);

  // Older pages, read without anyone asking: every automated input in the loaded transcript must be found, and a focused topic that
  // shows nothing yet is searched for page by page until one of its receipts turns up or the history ends (the store never asks for a
  // cursor twice and a failed page stops the search, so this cannot loop). Nothing of the topics passed on the way is drawn.
  const oldestAt = oldestCreated(messages);
  useEffect(() => {
    if (!watching || entry.loadingMore || entry.moreError || entry.next == null) return;
    const want = wantsOlderForTranscript(entry.items, entry.next, oldestAt) || (selectedTopicId != null && summary.visible.length === 0);
    if (want) void loadOlder(sessionId);
  }, [watching, sessionId, selectedTopicId, entry.items, entry.next, entry.loadingMore, entry.moreError, summary.visible.length, oldestAt]);

  const retryRead = useCallback(() => void readBackground(sessionId), [sessionId]);
  const older = useCallback(() => void loadOlder(sessionId), [sessionId]);

  const node = useMemo<ReactNode>(() => {
    if (!enabled || entry.hidden || !showsDisclosure(summary, entry.error, entry.moreError != null || entry.cut)) return null;
    return (
      <ErrorBoundary>
        <BackgroundDisclosure
          sessionId={sessionId}
          summary={summary}
          now={nowMs()}
          readError={entry.error}
          onRetryRead={retryRead}
          hasMore={entry.next != null}
          loadingMore={entry.loadingMore}
          moreError={entry.moreError}
          cut={entry.cut}
          onLoadOlder={older}
        />
      </ErrorBoundary>
    );
  }, [enabled, entry.hidden, entry.error, entry.next, entry.loadingMore, entry.moreError, entry.cut, summary, sessionId, retryRead, older]);

  return { inputs: enabled ? inputs : undefined, node };
}
