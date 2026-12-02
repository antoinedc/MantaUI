// Whether a chat window is an agent's conversation. Every conversation runs in its agent's home folder, so the window's folder says
// whose it is — no box read, nothing to go stale when a conversation is created, handed off or opened from the list.

import { AGENTS_TMUX_SESSION } from "./agentDispatch";
import { agentOfHome } from "./agentConversations";
import { usePackageAgents } from "./packageAgents";

/** The agent whose conversation this is — only for a window of the agents' tmux session; every other session is null. */
export function useAgentConversation(
  sessionId: string | null | undefined,
  tmuxSession: string | null | undefined,
  cwd: string | null | undefined,
): { slug: string; name: string } | null {
  const { agents } = usePackageAgents();
  if (tmuxSession !== AGENTS_TMUX_SESSION || !sessionId) return null;
  return agentOfHome(cwd, agents);
}
