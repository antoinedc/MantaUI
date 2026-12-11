// background/liveCard.mjs — the pure rules of a live card (one copy, moves only on news, history folded) and the parts Manta posts.
//
// A live card stands for ONE repeating check-in. Its anchor is a box-authored message in the chat (a `live-card` part carrying only the card
// id); the renderer draws the card from `background:live-cards`, so a check with no news changes the card without a new message.

import { createHash } from "node:crypto";
import { HISTORY_MAX } from "./store.mjs";

export const WATCHED_MAX = 80;
export const STATUS_MAX = 160;
export const NOTE_MAX = 400;
export const SUMMARY_MAX = 200;

/** A card's id is its schedule job's: one card per repeating check-in, the same after a retry or a restart. */
export const cardIdOf = (scheduleJobId) => `lc_${scheduleJobId}`;

/** A message id that is the same for the same (queue item, purpose): posting it twice admits it once. */
export function stableMessageId(queueId, purpose) {
  return `msg_${createHash("sha256").update(`${queueId}:${purpose}`).digest("hex").slice(0, 32)}`;
}

export const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

/**
 * Add a check to a card's history (newest first). A result identical to the newest entry's folds into it (its `to` moves);
 * anything else starts a new entry. At most HISTORY_MAX entries, oldest dropped.
 * @param {{ from: number, to: number, status: string }[]} history
 */
export function foldHistory(history, status, at) {
  const list = Array.isArray(history) ? history.map((h) => ({ ...h })) : [];
  const head = list[0];
  if (head && head.status === status) {
    head.to = Math.max(head.to, at);
    return list.slice(0, HISTORY_MAX);
  }
  list.unshift({ from: at, to: at, status });
  return list.slice(0, HISTORY_MAX);
}

/**
 * The card after a check. `news` (or no anchor yet) means a new anchor must be posted; the caller posts it and stores its id.
 * @returns {{ card: object, postAnchor: boolean }}
 */
export function applyCheck(existing, { cardId, scheduleJobId, topicId, targetSessionId, anchorSessionId, watched, status, news, needsYou, now, nextAt }) {
  const w = clip(watched, WATCHED_MAX);
  const s = clip(status, STATUS_MAX);
  const postAnchor = !existing || !existing.messageId || news === true || existing.endedAt != null;
  const card = {
    id: existing?.id ?? cardId,
    topicId: topicId ?? existing?.topicId ?? null,
    scheduleJobId: existing?.scheduleJobId ?? scheduleJobId,
    targetSessionId,
    anchorSessionId: postAnchor ? anchorSessionId : (existing?.anchorSessionId ?? anchorSessionId),
    watched: w || existing?.watched || "",
    status: s,
    needsYou: needsYou === true,
    checkedAt: now,
    nextAt: nextAt ?? null,
    messageId: existing?.messageId ?? null,
    history: foldHistory(existing?.history, s, now),
    endedAt: null,
  };
  return { card, postAnchor };
}

/** The synthetic message that anchors a card in the chat (not a prompt: it starts no turn). */
export function liveCardSynthetic({ messageId, card }) {
  return {
    id: messageId,
    text: `Check-in on ${card.watched}: ${card.status}`,
    description: card.watched,
    metadata: { source: "manta", manta: { kind: "live-card", cardId: card.id, ...(card.topicId ? { topicId: card.topicId } : {}) } },
    delivery: "queue",
  };
}

/** The synthetic message of a short note to the founder (`bg_tell`). */
export function topicNoteSynthetic({ messageId, text, topicId, source }) {
  return {
    id: messageId,
    text,
    description: "Note from Manta",
    metadata: { source: "manta", manta: { kind: "topic-note", ...(topicId ? { topicId } : {}), source } },
    delivery: "queue",
  };
}

/** The card as the wire sends it (`LiveCard` in the contract). */
export function cardWire(c) {
  return {
    id: c.id,
    topicId: c.topicId ?? null,
    watched: c.watched,
    status: c.status,
    needsYou: c.needsYou === true,
    checkedAt: c.checkedAt,
    nextAt: c.nextAt ?? null,
    messageId: c.messageId ?? "",
    history: (c.history ?? []).slice(0, HISTORY_MAX),
    endedAt: c.endedAt ?? null,
  };
}

/** A plain label for where a background message came from (the note's `source`, and the stamp on a user message). */
export function sourceLabel(origin) {
  switch (origin) {
    case "schedule":
      return "Scheduled check-in";
    case "webhook":
      return "Webhook";
    case "plugin":
      return "Plugin";
    case "peer":
      return "Another session";
    case "tracker":
      return "Tracker";
    case "background-ask":
      return "Background check";
    default:
      return "Background message";
  }
}
