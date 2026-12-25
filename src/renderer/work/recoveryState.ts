// What a failed run says while the box recovers it (failed-tasks design), for the screens that know a run only by its job id: the chat's task line, the job panel, the Sessions tab and an agent's
// Seats. The box says it on the job list the app already reads; the store keeps it by job id (`jobRecovery`). Read through the hooks: without the capability nothing changes.

import type { RunRecoveries, RunRecovery } from "../jobProgress";
import { useStore } from "../store";
import type { LogoState } from "./StatusLogo";
import { useRecoveryOn } from "./workModes";

export const RUN_RECOVERY: Record<RunRecovery, { words: string; logo: LogoState; label?: string }> = {
  recovering: { words: "Recovering", logo: "run", label: "Recovering" },
  asking: { words: "Waiting for your answer", logo: "you" },
  replaced: { words: "Stopped", logo: "idle" },
};

/** The words and logo of a run the box is recovering or asking about; null for any other (a replaced one included). */
export const beingRecovered = (state: RunRecovery | undefined) => (state && state !== "replaced" ? RUN_RECOVERY[state] : null);

const NONE: RunRecoveries = {};

export function useRunRecoveries(): RunRecoveries {
  const on = useRecoveryOn();
  return useStore((s) => (on ? s.jobRecovery : NONE));
}

export function useRunRecovery(jobId: string | null | undefined): RunRecovery | undefined {
  const on = useRecoveryOn();
  return useStore((s) => (on && jobId ? s.jobRecovery[jobId] : undefined));
}
