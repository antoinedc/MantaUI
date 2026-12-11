// background/originStamp.mjs — `info.origin` on a user message whose recorded prompt origin is a background sender (contract §5).
// The way `info.command` is stamped (commandOrigins.mjs): a pure pass over the mapped messages, a shallow copy for a stamped one, the same
// array back when nothing matches. 4b draws a stamped message as a labelled note instead of a founder bubble.
import { sourceLabel } from "./liveCard.mjs";

export const STAMPED_ORIGINS = Object.freeze(["schedule", "webhook", "plugin", "peer", "tracker", "background-ask"]);

/**
 * @param {Array<{info?: {role?: string, id?: string}}>} messages
 * @param {(messageId: string) => ({ origin?: string }|null|undefined)} recordOf  the recorded prompt origin of a message id (promptOrigins.getRecord)
 */
export function stampPromptOrigins(messages, recordOf) {
  if (!Array.isArray(messages) || typeof recordOf !== "function") return messages;
  let out = null;
  messages.forEach((m, i) => {
    if (m?.info?.role !== "user" || typeof m.info.id !== "string") return;
    let rec = null;
    try {
      rec = recordOf(m.info.id);
    } catch {
      rec = null; // a failed read never hides or breaks a message
    }
    if (!rec || !STAMPED_ORIGINS.includes(rec.origin)) return;
    out ??= messages.slice();
    out[i] = { ...m, info: { ...m.info, origin: { kind: rec.origin, label: sourceLabel(rec.origin) } } };
  });
  return out ?? messages;
}
