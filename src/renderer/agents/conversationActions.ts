// What a conversation row does when pressed: open it in its window. It throws why not (the caller reports it); it is not fire-and-forget.

import { openChatWindow } from "./useOpenTask";

/** Open `sessionId` (one of the agent's conversations) in a window and select it; none → the agent's current conversation (or a first one). */
export async function openConversation(slug: string, sessionId: string | null): Promise<void> {
  const r = await window.api.agentsOpenChat({ slug, ...(sessionId ? { sessionId } : {}) });
  await openChatWindow(r.tmuxSession, r.windowIndex);
}
