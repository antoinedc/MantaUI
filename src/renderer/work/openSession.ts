// "Open session" for a task's job, and how many open questions each task has: what the task status lines (and the chat that hosts them) share.

import { createContext, useCallback, useEffect, useState } from "react";
import { backgroundApi, openJobSession } from "../backgroundRun";
import { useStore } from "../store";

/** The "Open session" action for a job, with its own in-flight + error state. Both outcomes are shown by the caller: the window is selected on success, and a refusal / failure is `error`. */
export function useOpenSession(jobId: string | null | undefined) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // another job (the panel that holds this hook stays mounted): nothing of the last one's outcome stays
  useEffect(() => {
    setBusy(false);
    setError(null);
  }, [jobId]);
  const open = useCallback(async () => {
    if (!jobId || busy) return;
    setBusy(true);
    setError(null);
    const r = await openJobSession(jobId, {
      open: (input) => backgroundApi().delegateOpenSession(input),
      // The window may be one the box just re-created, so re-list the tree first.
      select: async (tmuxSession, windowIndex) => {
        const st = useStore.getState();
        await st.refresh();
        await st.activateWindow(tmuxSession, windowIndex);
      },
    });
    setBusy(false);
    if (!r.ok) setError(r.error);
  }, [jobId, busy]);
  return { open, busy, error };
}

/**
 * How many open questions each task has, keyed by its root job id. ChatPanel provides it around the transcript (the status lines are rendered inside
 * Transcript, which doesn't pass props through).
 */
export const OpenQuestionsByJobContext = createContext<ReadonlyMap<string, number> | null>(null);
