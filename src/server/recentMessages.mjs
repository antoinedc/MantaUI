// For readers that need only a conversation's last answer (the meters, the handoff's measurement, the title writer's model): its newest page
// first, because reading all of a long one takes seconds (#270).

export const RECENT_MESSAGES = 50;

/**
 * The newest messages of a session when `enough(messages)` says they hold what the caller needs, or when they are the whole conversation
 * (fewer than were asked for); else the whole conversation.
 * @param {{ listMessages: (sessionId: string, opts: { limit?: number, slim: boolean }) => Promise<any[]> }} oc
 * @param {string} sessionId
 * @param {(messages: any[]) => unknown} enough
 */
export async function readRecentOrAll(oc, sessionId, enough) {
  const recent = await oc.listMessages(sessionId, { limit: RECENT_MESSAGES, slim: true });
  if (recent.length < RECENT_MESSAGES || enough(recent)) return recent;
  return oc.listMessages(sessionId, { slim: true });
}
