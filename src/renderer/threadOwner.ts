// A link (a notification, a row of Needs you, a task's "show where it started") can name a session a handoff has since
// replaced. The box knows which session the conversation lives in now; that one has the window.

import { resolveSessionOwner, useStore } from "./store";

/** The window of the conversation `sessionId` belongs to, or null when it isn't open. Throws when the box can't be asked. */
export async function findConversationOwner(sessionId: string): Promise<ReturnType<typeof resolveSessionOwner>> {
  const owner = resolveSessionOwner(useStore.getState().projects, sessionId);
  // An older box has no conversations across handoffs: the session is all there is.
  if (owner || !useStore.getState().boxCapabilities.ids.includes("handoff-thread-1")) return owner;
  const live = (await window.api.threadGet(sessionId)).liveSessionId;
  return live === sessionId ? null : resolveSessionOwner(useStore.getState().projects, live);
}
