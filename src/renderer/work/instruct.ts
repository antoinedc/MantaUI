// "Tell Manta…" on the project page (UI build plan row 4; round 9 §2): the message goes to the project's conversation, the one the box picks for it (`agents:open-project-chat`, the same call
// the Conversation tab makes), as an ordinary message from the person. It opens no window and moves nothing on screen. It is sent the way the composer sends (ChatPanel.submit /
// sendWhileBusy), with the pieces the composer shares:
//   - the message carries an id minted here (`mintMessageId`) and goes through `sendWithRetry`: a retry, or pressing Send again after a failure, never makes a second message;
//   - while that conversation's turn is running the message joins it at its next step (steer), and a question that is blocking the turn is dismissed first (nothing is sent if that fails);
//   - while it is idle the message goes with the conversation's own model (the box's record of the session's choice, read with the composer's own rule `resolveSessionChoice`; an Auto
//     conversation is routed by the composer's router, which is the composer's alone, so it sends without one and the box uses its own).
// Throws the sentence that says why not.

import { uncertainChatSendCopy } from "../chatUtils";
import { readSessionAuto, resolveSessionChoice } from "../modelPrefs";
import { mintMessageId, sendWithRetry, transientSendFailureCopy } from "../sendRetry";
import { useStore } from "../store";

/** The opencode session of the project's conversation. */
export async function projectConversationSession(slug: string): Promise<string> {
  const r = await window.api.agentsOpenProjectChat({ project: slug });
  await useStore.getState().refresh();
  const sessionId = useStore.getState().projects.find((p) => p.tmuxSession === r.tmuxSession)?.windows.find((w) => w.index === r.windowIndex)?.opencodeSessionId;
  if (!sessionId) throw new Error("the project’s conversation didn’t open");
  return sessionId;
}

/** A question that blocks the turn is dismissed before the message goes (what the composer does for a busy send). Throws when one can't be, and then nothing is sent. */
async function dismissPendingQuestions(sessionId: string): Promise<void> {
  const own = ((await window.api.opencodeQuestions?.(sessionId)) ?? []).filter((q) => q.sessionID === sessionId);
  if (own.length === 0) return;
  let error: string | undefined;
  let rejected = 0;
  await Promise.all(
    own.map(async (q) => {
      try {
        await window.api.opencodeQuestionReject(q.id, sessionId); // the list's id is the `que_…` request id
        rejected += 1;
      } catch (e) {
        error ??= e instanceof Error ? e.message : String(e);
      }
    }),
  );
  if (error !== undefined) throw new Error(`Couldn't dismiss the pending question: ${error}`);
  if (rejected === own.length) useStore.getState().setChatAttention(sessionId, null);
}

/** What the failure of a send says: the composer's own words for an uncertain or a transient failure, else the box's. */
export const sendFailure = (e: unknown): string => uncertainChatSendCopy(e) ?? transientSendFailureCopy(e, false) ?? (e instanceof Error ? e.message : String(e));

/** The model the conversation is set to: its choice in the box's record, or none (Auto, or the server's default). Throws when the box can't say: sending on a model nobody chose is worse than not sending. */
async function conversationModel(sessionId: string): Promise<{ providerID: string; modelID: string; variant?: string } | undefined> {
  let prefs;
  try {
    prefs = await window.api.modelPrefsGet?.();
  } catch (e) {
    throw new Error(`couldn’t read the conversation’s model: ${e instanceof Error ? e.message : String(e)}`);
  }
  const choice = resolveSessionChoice(prefs?.sessions ?? {}, sessionId, readSessionAuto(sessionId));
  return choice.kind === "model" ? choice.model : undefined;
}

/** `messageId`: the id this text is sent with; the caller keeps it across a failed attempt, so sending the same text again is the same message. */
export async function tellProject(slug: string, text: string, messageId: string = mintMessageId()): Promise<void> {
  return tellSession(await projectConversationSession(slug), text, messageId);
}

/** The same send into a conversation that is already known (a page made in a chat sends its note back to that chat). */
export async function tellSession(sessionId: string, text: string, messageId: string = mintMessageId()): Promise<void> {
  const running = useStore.getState().liveRunning[sessionId] === true;
  if (running) {
    await dismissPendingQuestions(sessionId);
    await sendWithRetry(() => window.api.opencodePrompt(sessionId, text, undefined, undefined, undefined, undefined, { delivery: "steer", messageID: messageId }));
    return;
  }
  const model = await conversationModel(sessionId);
  await sendWithRetry(() => window.api.opencodePrompt(sessionId, text, model, undefined, undefined, undefined, { messageID: messageId }));
}
