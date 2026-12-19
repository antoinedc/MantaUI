// A read of the work-modes data, kept fresh by the box's hints (UI build plan §0 rule 3): the `useAgentsRead` pattern (subscribe before the first read, debounce a
// burst into one refetch, never roll back to an older answer, a failed refetch keeps what is shown) with the work hints. No polling: the only thing that makes it ask
// again is a hint that concerns what this screen shows, or the stream's `resync`.
//
//   work.changed {projects}   → refetch when it names this screen's project (an empty list means everything), or the screen is box-wide
//   artifacts.changed {project} → the same, only for a screen that shows artifacts
//   needs.context {key}       → only for the decision context this screen shows (`workChanged: false` leaves `work.changed` out for it)

import { useMemo } from "react";
import { useAgentsRead, type AgentsRead } from "../agents/useAgentsRead";

export type WorkHints = {
  /** The project this screen shows; omit for a box-wide screen (Home, the sidebar), which every hint concerns. */
  project?: string;
  /** The screen shows artifacts: `artifacts.changed` concerns it. */
  artifacts?: boolean;
  /** The screen shows this decision's context: `needs.context` for that key concerns it. */
  needsContext?: string;
  /** `false`: `work.changed` does not concern this screen (a decision's context is rewritten by `needs.context`, not by the work moving). Default: it does. */
  workChanged?: boolean;
};

/** Subscribes to the hints that concern a screen; `fire` is called for each. Returns the unsubscribe functions. */
export function workHintSubscriptions(h: WorkHints, fire: () => void): Array<() => void> {
  const api = window.api as Partial<typeof window.api> | undefined;
  const offs: Array<() => void> = [];
  const keep = (off: unknown) => {
    if (typeof off === "function") offs.push(off as () => void);
  };
  if (h.workChanged !== false) {
    keep(
      api?.onWorkChanged?.((p) => {
        if (h.project == null || !p?.projects?.length || p.projects.includes(h.project)) fire();
      }),
    );
  }
  if (h.artifacts) {
    keep(
      api?.onArtifactsChanged?.((p) => {
        if (h.project == null || p?.project === h.project) fire();
      }),
    );
  }
  if (h.needsContext != null) {
    keep(
      api?.onNeedsContext?.((p) => {
        if (p?.key === h.needsContext) fire();
      }),
    );
  }
  return offs;
}

/**
 * `read` may be null while there is nothing to ask; `key` restarts the hook (another project, another decision). What the screen shows (the project, whether it shows artifacts, the
 * decision whose context it shows) is part of the restart key too: the hints are subscribed when the hook (re)starts, so a filter that changed without it would go on listening for the
 * old project.
 */
export function useWorkRead<T>(read: (() => Promise<T | null | undefined>) | null, key: unknown, hints: WorkHints = {}): AgentsRead<T> {
  const filter = JSON.stringify([hints.project ?? null, hints.artifacts === true, hints.needsContext ?? null, hints.workChanged !== false]);
  const restart = useMemo(() => [key, filter], [key, filter]);
  return useAgentsRead(read, restart, { hints: (fire) => workHintSubscriptions(hints, fire) });
}
