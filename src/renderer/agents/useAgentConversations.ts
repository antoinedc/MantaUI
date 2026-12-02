// The agents' conversations (`agents:conversations`), kept fresh: read on mount, again on the box's agent hints (a task started or
// ended, a conversation made or handed off) and every CONVERSATIONS_POLL_MS (a conversation's title arrives after its first turn, which
// no hint announces), and whenever `refreshKey` changes (the sidebar passes its set of agent windows). A box without the channel reads
// as `unsupported`, never an error. `lines` also asks for each conversation's last line (the pages that show it).

import { useEffect, useRef } from "react";
import type { AgentConversation } from "../../shared/types";
import { useAgentsRead, type AgentsRead } from "./useAgentsRead";

export const CONVERSATIONS_POLL_MS = 30_000;

export function useAgentConversations({ lines = false, refreshKey = "" }: { lines?: boolean; refreshKey?: string } = {}): AgentsRead<AgentConversation[]> {
  const read = useAgentsRead<AgentConversation[]>(async () => {
    const api = window.api as Partial<typeof window.api> | undefined;
    if (!api?.agentsConversations) return null;
    const got = await api.agentsConversations({ lines });
    return got && Array.isArray(got.conversations) ? got.conversations : null;
  }, lines ? "lines" : "plain");

  const reload = useRef(read.reload);
  reload.current = read.reload;
  useEffect(() => {
    const t = setInterval(() => void reload.current(), CONVERSATIONS_POLL_MS);
    return () => clearInterval(t);
  }, []);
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
