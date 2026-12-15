// promptOriginWire.mjs — what a transcript tells a client about WHO sent a user message that was not typed by a person.
//
// The box records the sender of every prompt it posts (promptOrigins.mjs: kind + the id of the schedule job / hook / session / cap job / routine /
// tracker item). This module puts that record onto the user messages the clients read, as `info.origin = { kind, ref? }` (contract:
// docs/screens/background-messages/wire-contract.md). Read-only: nothing is recorded, changed or decided here, no model is called.
//
// Only a message with a recorded background sender is stamped. A person's own message (`user`), a message whose sender was not known (`unknown`),
// a message from before recording began or past its 90-day retention, and every assistant message carry no `info.origin`, so a client that sees none
// renders the message exactly as it always did.

import { PROMPT_ORIGINS } from "./promptOrigins.mjs";

/** The kinds that can appear in `info.origin.kind`: every recorded origin except a person's own, "unknown" and "settled" (drawn as before). */
export const WIRE_ORIGIN_KINDS = Object.freeze(PROMPT_ORIGINS.filter((k) => k !== "user" && k !== "unknown" && k !== "settled"));

/**
 * Stamp `info.origin` onto the user messages (`{info, parts}[]`) with a recorded background sender. Returns the same array when nothing matches;
 * never mutates a message (a stamped one is a shallow copy).
 *
 * @param {Array<{info?: {id?: string, role?: string}}>} messages
 * @param {((ids: string[]) => Map<string, { origin?: string, sourceRef?: string|null }>) | null | undefined} recordsOf  the batch lookup of the origin store
 */
export function stampPromptOrigins(messages, recordsOf) {
  if (!Array.isArray(messages) || messages.length === 0 || typeof recordsOf !== "function") return messages;
  const ids = [];
  for (const m of messages) if (m?.info?.role === "user" && typeof m.info.id === "string") ids.push(m.info.id);
  if (ids.length === 0) return messages;
  let records;
  try {
    records = recordsOf(ids);
  } catch (e) {
    // The record is an extra: a store that cannot answer leaves the transcript as it was (and the failure in the log), never a failed read.
    console.warn("[promptOriginWire] origin lookup failed; transcript sent without origins:", e?.message ?? e);
    return messages;
  }
  if (!(records instanceof Map) || records.size === 0) return messages;
  let out = null;
  messages.forEach((m, i) => {
    if (m?.info?.role !== "user") return;
    const rec = records.get(m.info.id);
    if (!rec || !WIRE_ORIGIN_KINDS.includes(rec.origin)) return;
    out ??= messages.slice();
    out[i] = { ...m, info: { ...m.info, origin: { kind: rec.origin, ...(typeof rec.sourceRef === "string" && rec.sourceRef ? { ref: rec.sourceRef } : {}) } } };
  });
  return out ?? messages;
}
