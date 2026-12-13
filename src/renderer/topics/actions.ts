// The two things a person can do to the sorting: move a message to a topic (or to plain chat) and take that move back. Both await the
// box and say what happened in a toast — success AND failure (the downloadFeedback.ts shape). A press never ends silently.

import { useStore } from "../store";
import { readTopics } from "./topicsStore";
import { movedMessage } from "./model";

const sentence = (e: unknown): string => String((e as Error)?.message ?? e ?? "").trim() || "Something went wrong.";

/** Take a move back (the toast's Undo). Resolves true when the box undid it. */
export async function undoTopicMove(sessionId: string, undoToken: string): Promise<boolean> {
  const { pushAppToast } = useStore.getState();
  try {
    const r = await window.api.topicsUndoMove({ undoToken });
    if (r?.ok) {
      pushAppToast({ message: "Move undone" });
      void readTopics(sessionId);
      return true;
    }
    pushAppToast({ tone: "error", message: r?.error ?? "Couldn't undo the move." });
    return false;
  } catch (e) {
    pushAppToast({ tone: "error", message: `Couldn't undo the move: ${sentence(e)}` });
    return false;
  }
}

/**
 * Move a user message of the project chat to a topic (`toTopicId`) or to plain chat (null). The box moves the replies with it. Resolves
 * true when the box moved it; the toast carries Undo.
 */
export async function moveToTopic(input: { sessionId: string; messageId: string; toTopicId: string | null; toTitle: string | null }): Promise<boolean> {
  const { pushAppToast } = useStore.getState();
  try {
    const r = await window.api.topicsMove({ sessionId: input.sessionId, messageId: input.messageId, toTopicId: input.toTopicId });
    if (!r?.ok) {
      pushAppToast({ tone: "error", message: r?.error ?? "Couldn't move the message." });
      return false;
    }
    pushAppToast({
      message: movedMessage(input.toTitle),
      actions: [{ label: "Undo", onClick: () => void undoTopicMove(input.sessionId, r.undoToken) }],
    });
    void readTopics(input.sessionId);
    return true;
  } catch (e) {
    pushAppToast({ tone: "error", message: `Couldn't move the message: ${sentence(e)}` });
    return false;
  }
}
