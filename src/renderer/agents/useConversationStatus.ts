// A conversation's live status for its dot: the status of the window carrying it, rolled up with the box's per-session rollup (so a
// conversation with no window still shows working / asking you, and one whose task is running reads as working).

import { useCallback } from "react";
import { AGENTS_TMUX_SESSION } from "../agentDispatch";
import { windowRowStatus } from "../sessionTree";
import { useStore, type WindowStatusUI } from "../store";

export function useConversationStatus(): (conversationId: string) => WindowStatusUI | undefined {
  const projects = useStore((s) => s.projects);
  const status = useStore((s) => s.status);
  const bySession = useStore((s) => s.windowStatusBySession);
  return useCallback(
    (id: string) => {
      const w = projects.find((p) => p.tmuxSession === AGENTS_TMUX_SESSION)?.windows.find((x) => x.opencodeSessionId === id);
      return windowRowStatus(w ? status[AGENTS_TMUX_SESSION]?.[w.index] : undefined, bySession[id]);
    },
    [projects, status, bySession],
  );
}
