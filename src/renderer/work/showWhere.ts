// "Show where it started" (round 4 §3): the task panel opens the conversation the task came from and says which message. P2 stops there: it selects the window and puts the project's page on
// its Conversation tab, then publishes the message here. Scrolling to it and the 2.4 s highlight are the conversation's (P6 part 2, A6.3), which reads `useShowWhere(sessionId)`.

import { useSyncExternalStore } from "react";

export type ShowWhereTarget = { sessionId: string; messageId: string; /** Bumps on every request, so asking for the same message twice still shows. */ seq: number };

let target: ShowWhereTarget | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function requestShowWhere(from: { sessionId: string; messageId: string }): void {
  target = { ...from, seq: ++seq };
  listeners.forEach((l) => l());
}

/** The message to show in this conversation, when the task panel asked for one in it. `sessionIds`: every session of the conversation, comma-separated. */
export const useShowWhere = (sessionIds: string | null): ShowWhereTarget | null =>
  useSyncExternalStore(subscribe, () => (target && sessionIds?.split(",").includes(target.sessionId) ? target : null), () => null);
