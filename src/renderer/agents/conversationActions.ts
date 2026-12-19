// What the conversation rows do when pressed: open one in its window, or (the lead's row only) start a new one. Both throw why not (the
// caller reports it); neither is fire-and-forget.

import { AGENTS_TMUX_SESSION } from "../agentDispatch";
import { openChatWindow } from "./useOpenTask";

/** Open `sessionId` (one of the agent's conversations) in a window and select it; none → the agent's current conversation (or a first one). Answers the window it opened. */
export async function openConversation(slug: string, sessionId: string | null): Promise<{ tmuxSession: string; windowIndex: number }> {
  const r = await window.api.agentsOpenChat({ slug, ...(sessionId ? { sessionId } : {}) });
  await openChatWindow(r.tmuxSession, r.windowIndex);
  return { tmuxSession: r.tmuxSession, windowIndex: r.windowIndex };
}

/** A new conversation with the LEAD (the box refuses any other agent): nothing is confirmed or refused, the old one stays listed. `fromSessionId`: the one being left (its window carries the new one). */
export async function newConversation(slug: string, fromSessionId?: string | null): Promise<{ sessionId: string }> {
  const r = await window.api.agentsClearChat({ slug, ...(fromSessionId ? { fromSessionId } : {}) });
  await openChatWindow(AGENTS_TMUX_SESSION, r.windowIndex);
  return { sessionId: r.sessionId };
}
