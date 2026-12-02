// The agents' conversations (`agents:conversations`), kept fresh: read on mount, again on the box's agent hints (a task started or
// ended, a conversation made or handed off) and every CONVERSATIONS_POLL_MS (a conversation's title arrives after its first turn, which
// no hint announces), and whenever the set of the agents' windows changes (a conversation opened, started, handed off or deleted:
// the Delete session flow closes its window). A box without the channel reads
// as `unsupported`, never an error. `lines` also asks for each conversation's last line (the pages that show it).

import { useEffect, useRef } from "react";
import type { AgentConversation } from "../../shared/types";
import { AGENTS_TMUX_SESSION } from "../agentDispatch";
import { useStore } from "../store";
import { useAgentsRead, type AgentsRead } from "./useAgentsRead";

export const CONVERSATIONS_POLL_MS = 30_000;

export function useAgentConversations({ lines = false, enabled = true }: { lines?: boolean; enabled?: boolean } = {}): AgentsRead<AgentConversation[]> {
  // the agents' windows, as one string that changes when one appears, goes or is re-stamped with another conversation
  const refreshKey = useStore((s) =>
    (s.projects.find((p) => p.tmuxSession === AGENTS_TMUX_SESSION)?.windows ?? []).map((w) => `${w.index}:${w.opencodeSessionId ?? ""}`).join(","),
  );
  const read = useAgentsRead<AgentConversation[]>(!enabled ? null : async () => {
    const api = window.api as Partial<typeof window.api> | undefined;
    if (!api?.agentsConversations) return null;
    const got = await api.agentsConversations({ lines });
    return got && Array.isArray(got.conversations) ? got.conversations : null;
  }, `${lines ? "lines" : "plain"}${enabled ? "" : "-off"}`, { subscribe: enabled }); // a disabled read listens to nothing

  const reload = useRef(read.reload);
  reload.current = read.reload;
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => void reload.current(), CONVERSATIONS_POLL_MS);
    return () => clearInterval(t);
  }, [enabled]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void reload.current();
  }, [refreshKey]);
  return read;
}
