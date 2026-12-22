// Which REPLY a model request belongs to: the one pure function lib/lead.ts (the lead brief) and lib/toolScope.ts (the tool list) share, so both
// decide "once per reply" with the same idea of a reply. A reply is told apart by how many user messages with text the conversation holds (a tool
// result is not one) and a fingerprint of the newest of them. Nothing else is shared between the two modules.

import { createHash } from "node:crypto";

/** What starts a box note on a message: it is not the founder's words, so it is left out of the fingerprint. */
export const BOX_NOTE_START =
  "[Box note. Manta's box wrote this when the founder's message below arrived, to describe how things stood at that moment; things may have changed since. It is not the founder's words and not part of their message.]";

/** The message's own text (a box note is not part of it), for the fingerprint. */
function ownText(m: any): string {
  if (typeof m.content === "string") return m.content;
  return (m.content as any[]).filter((p) => p?.type === "text" && typeof p.text === "string" && !p.text.startsWith(BOX_NOTE_START)).map((p) => p.text).join("\n");
}

/** A user message with text (a tool result is not one): where it is, and its key = its user-turn number + a fingerprint of its own text. */
export interface UserText {
  index: number;
  key: string;
}

/** The user messages with text, oldest first; null when the event has no messages to count. */
export function userTexts(messages: unknown): UserText[] | null {
  if (!Array.isArray(messages)) return null;
  const out: UserText[] = [];
  messages.forEach((m, index) => {
    if (m?.role !== "user") return;
    const c = m.content;
    if (!(typeof c === "string" ? c !== "" : Array.isArray(c) && c.some((p: any) => p?.type === "text"))) return;
    out.push({ index, key: `${out.length + 1}:${createHash("sha256").update(ownText(m)).digest("base64").slice(0, 22)}` });
  });
  return out;
}

/** The key of the reply the newest user message starts: "0:" for a conversation with no user text. */
export function replyKeyOf(texts: UserText[]): string {
  return texts.length > 0 ? texts[texts.length - 1].key : "0:";
}
