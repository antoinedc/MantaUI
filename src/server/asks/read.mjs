// The list of asks behind side chats: `asks:list` and `asks:seen` (wire types src/shared/askTypes.ts). The list itself is not built yet:
// where side chats are on, reading it fails rather than answering an empty list.
import { RequestError, refuse } from "../requests/errors.mjs";

/**
 * The last four are the box facts the list is made from.
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createAskStore>} deps.store
 * @param {(project: string) => Promise<boolean>} deps.lineEnabled
 * @param {(event: {kind: string, payload: object}) => void} deps.publish
 * @param {() => Promise<object[]>} deps.runs  the run records; throws when they can't be read
 * @param {(id: string) => Promise<object|null>} deps.card  one stored question card
 * @param {(sessionID: string) => string} deps.liveSession  where a conversation is now, after handoffs
 * @param {(sessionID: string) => Promise<object>} deps.readSession
 */
export function createAsksRead({ store, lineEnabled, publish, now = Date.now }) {
  return {
    async list(project) {
      if (!(await lineEnabled(project))) return { enabled: false };
      throw new RequestError("unavailable", "The list isn't available on this box yet.", 503);
    },

    async seen(askId) {
      const a = store.survivor(askId);
      if (!a || !(await lineEnabled(a.project_slug))) refuse("not_found", "That line no longer exists.", 404);
      // Only a finished line can be seen finished, and the first time counts.
      if (a.state !== "open" && a.seen_at === null) {
        store.mark(a.id, { seen_at: now() });
        publish({ kind: "asks.changed", payload: { project: a.project_slug } });
      }
      return { ok: true };
    },
  };
}
