// Test (and demo) builders for the live progress card and the background parts. Override what the case is about.

import type { LiveCard, MessageOrigin } from "../../shared/topicsWire";
import type { OpencodeMessage } from "../../shared/types";
import { T0 } from "../topics/fixtures";

export { T0 };
const MIN = 60_000;

export const card = (id: string, over: Partial<LiveCard> = {}): LiveCard => ({
  id,
  topicId: null,
  watched: "App Store review of 2.4",
  status: "Waiting for Apple’s review",
  needsYou: false,
  checkedAt: T0 - 5 * MIN,
  nextAt: T0 + 25 * MIN,
  messageId: `m_${id}`,
  history: [],
  endedAt: null,
  ...over,
});

/** A box-posted message holding a live-card part (what 4a posts each time the card moves to the end of the chat). */
export const cardMsg = (messageId: string, cardId: string, at = T0): OpencodeMessage => ({
  info: { id: messageId, sessionID: "ses_chat", role: "assistant", background: true, time: { created: at, completed: at } },
  parts: [{ type: "live-card", id: `${messageId}_p`, messageID: messageId, sessionID: "ses_chat", cardId }],
});

export const noteMsg = (messageId: string, topicId: string | null, text = "Apple asked for a new screenshot.", source = "Scheduled check-in", at = T0): OpencodeMessage => ({
  info: { id: messageId, sessionID: "ses_chat", role: "assistant", background: true, time: { created: at, completed: at } },
  parts: [{ type: "topic-note", id: `${messageId}_p`, messageID: messageId, sessionID: "ses_chat", topicId, text, source }],
});

export const originUser = (id: string, text = "Check the review", origin: MessageOrigin = { kind: "schedule", label: "Scheduled check-in" }, at = T0): OpencodeMessage => ({
  info: { id, sessionID: "ses_chat", role: "user", origin, time: { created: at } },
  parts: [{ type: "text", id: `${id}_t`, messageID: id, text }],
});

export const cardsAnswer = (cards: LiveCard[], revision = 1) => ({ supported: true as const, revision, cards });
