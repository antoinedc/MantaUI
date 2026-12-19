// Open one of an agent's conversations in its window. Throws why not (the caller reports it); never fire-and-forget.

import { openChatWindow } from "./useOpenTask";

/** Open `sessionId` (one of the agent's conversations) in a window and select it; none → the agent's current conversation (or a first one). Answers the window it opened. */
export async function openConversation(slug: string, sessionId: string | null): Promise<{ tmuxSession: string; windowIndex: number }> {
  const r = await window.api.agentsOpenChat({ slug, ...(sessionId ? { sessionId } : {}) });
  await openChatWindow(r.tmuxSession, r.windowIndex);
  return { tmuxSession: r.tmuxSession, windowIndex: r.windowIndex };
}
