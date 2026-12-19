// "Tell Manta…" on the project page (UI build plan row 4; round 9 §2): the message goes to the project's conversation, the one the box picks for it (`agents:open-project-chat`, the
// same call the Conversation tab makes), as an ordinary message from the person. It opens no window and moves nothing on screen. While that conversation's turn is running the message
// joins it at its next step (the composer's own busy send: steer); idle, it starts a turn. Throws the sentence that says why not.

import { useStore } from "../store";

/** The opencode session of the project's conversation. */
export async function projectConversationSession(slug: string): Promise<string> {
  const r = await window.api.agentsOpenProjectChat({ project: slug });
  await useStore.getState().refresh();
  const sessionId = useStore.getState().projects.find((p) => p.tmuxSession === r.tmuxSession)?.windows.find((w) => w.index === r.windowIndex)?.opencodeSessionId;
  if (!sessionId) throw new Error("the project’s conversation didn’t open");
  return sessionId;
}

export async function tellProject(slug: string, text: string): Promise<void> {
  const sessionId = await projectConversationSession(slug);
  const running = useStore.getState().liveRunning[sessionId] === true;
  await window.api.opencodePrompt(sessionId, text, undefined, undefined, undefined, undefined, running ? { delivery: "steer" } : undefined);
}
