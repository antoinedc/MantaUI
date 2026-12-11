// Pure logic of the live progress card and the background labels (consolidated work, phase 4b). Nothing here touches React or the
// store: the rules that make "one copy of a card", "an announcement only when the status changes" and "quiet messages are never
// shown" testable on their own (model.test.ts).

import type { OpencodeMessage, OpencodePart } from "../../shared/types";
import type { LiveCard, MessageOrigin } from "../../shared/topicsWire";
import { whenLabel } from "../topics/model";

// ---------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------

export const isLiveCardPart = (p: OpencodePart): p is OpencodePart & { type: "live-card"; cardId: string } =>
  p.type === "live-card" && typeof p.cardId === "string" && p.cardId.length > 0;

export const isTopicNotePart = (p: OpencodePart): p is OpencodePart & { type: "topic-note"; topicId: string | null; text: string; source: string } =>
  p.type === "topic-note" && typeof p.text === "string" && p.text.trim().length > 0;

export type CardsById = ReadonlyMap<string, LiveCard>;
export const NO_CARDS: CardsById = new Map();

export const indexCards = (cards: ReadonlyArray<LiveCard>): CardsById => (cards.length === 0 ? NO_CARDS : new Map(cards.map((c) => [c.id, c])));

// ---------------------------------------------------------------------------
// One copy
// ---------------------------------------------------------------------------

/**
 * The card a `live-card` part of `messageId` draws: only when the card's CURRENT anchor is that message. An older anchor of the same card
 * (the card has since moved to a newer message), a card the box does not know (any more) and a box that sent no cards all draw nothing.
 */
export const currentCardFor = (cardId: string, messageId: string, cards: CardsById): LiveCard | null => {
  const c = cards.get(cardId);
  return c && c.messageId === messageId ? c : null;
};

const liveCardParts = (m: OpencodeMessage) => m.parts.filter(isLiveCardPart);

/** Does this message hold a live-card part that is the current anchor of its card? */
export const isCurrentCardMessage = (m: OpencodeMessage, cards: CardsById): boolean =>
  liveCardParts(m).some((p) => currentCardFor(p.cardId, m.info.id, cards) != null);

/**
 * The transcript's rows without the messages whose live-card part is not the current anchor: nothing would be drawn for them, and a row
 * that draws nothing must never reach Virtuoso (a zero-height item poisons its size cache). The same array comes back when nothing is
 * hidden, so the memo downstream stays still.
 */
export function hideStaleLiveCardMessages(list: OpencodeMessage[], cards: CardsById): OpencodeMessage[] {
  let hidden = false;
  const out = list.filter((m) => {
    if (m.info.role === "user" || !m.parts.some(isLiveCardPart)) return true;
    const keep = isCurrentCardMessage(m, cards);
    if (!keep) hidden = true;
    return keep;
  });
  return hidden ? out : list;
}

/**
 * While one topic is focused, a card is drawn in exactly one place: a RUNNING card of that topic is pinned at the top of the focus (its
 * anchor message is not also a row); an ended card of that topic keeps its place in the list. A card of another topic, or of none, is not
 * part of the focus.
 */
export const pinnedCardsOf = (topicId: string, cards: CardsById): LiveCard[] => [...cards.values()].filter((c) => c.topicId === topicId && c.endedAt == null);

/** Is this message the anchor of a card that is pinned in the focus of `topicId` (a running card of that topic)? It is not also a row. */
export const isPinnedCardMessage = (m: OpencodeMessage, topicId: string, cards: CardsById): boolean =>
  liveCardParts(m).some((p) => {
    const c = currentCardFor(p.cardId, m.info.id, cards);
    return c != null && c.topicId === topicId && c.endedAt == null;
  });

/** Should the focused topic's list include this message because it carries one of the topic's cards or notes? */
export function focusIncludesBackgroundMessage(m: OpencodeMessage, topicId: string, cards: CardsById): boolean {
  for (const p of m.parts) {
    if (isTopicNotePart(p) && p.topicId === topicId) return true;
    if (isLiveCardPart(p)) {
      const c = currentCardFor(p.cardId, m.info.id, cards);
      if (c && c.topicId === topicId && c.endedAt != null) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// One announcement per status change
// ---------------------------------------------------------------------------

/**
 * What to say aloud when a card's answer arrives, or null. Only a CHANGED status is announced: a no-news check-in (same status, new
 * time), a card seen for the first time and an ended card with the same status say nothing.
 */
export function statusAnnouncement(prev: LiveCard | undefined, next: LiveCard): string | null {
  if (!prev || prev.status === next.status) return null;
  return `${next.watched}: ${next.status}${next.needsYou ? ". It needs you" : ""}`;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const hhmm = (at: number): string => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const dayOf = (at: number): number => {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** A moment on the card: "14:30" today, else "yesterday 14:30" / "Tue 14:30" / "12 Nov". */
export const momentLabel = (at: number, now: number): string => (dayOf(at) === dayOf(now) ? hhmm(at) : whenLabel(at, now));

/** "checked 14:30 · next 15:00"; an ended card has no next time: "Check-ins stopped · last checked 14:30". */
export function checkLine(card: Pick<LiveCard, "checkedAt" | "nextAt" | "endedAt">, now: number): string {
  if (card.endedAt != null) return `Check-ins stopped · last checked ${momentLabel(card.checkedAt, now)}`;
  const next = card.nextAt != null ? ` · next ${momentLabel(card.nextAt, now)}` : "";
  return `checked ${momentLabel(card.checkedAt, now)}${next}`;
}

/** One history range: "14:00–15:30" (a single minute: "14:00"); across days each end carries its day. */
export function rangeLabel(h: { from: number; to: number }, now: number): string {
  if (dayOf(h.from) !== dayOf(h.to)) return `${momentLabel(h.from, now)} – ${momentLabel(h.to, now)}`;
  const day = dayOf(h.from) === dayOf(now) ? "" : `${whenLabel(h.from, now).replace(/ \d\d:\d\d$/, "")} `;
  return hhmm(h.from) === hhmm(h.to) ? `${day}${hhmm(h.from)}` : `${day}${hhmm(h.from)}–${hhmm(h.to)}`;
}

/** "Earlier check-ins · N". */
export const historyTitle = (n: number): string => `Earlier check-ins · ${n}`;

// ---------------------------------------------------------------------------
// Where a background message came from
// ---------------------------------------------------------------------------

const SOURCE_PHRASE: Record<MessageOrigin["kind"], string> = {
  schedule: "the scheduled check-in",
  webhook: "a webhook",
  plugin: "a plugin",
  peer: "another session",
  tracker: "the tracker",
  "background-ask": "a background check",
};
const LABEL_PHRASE: Record<string, string> = {
  "scheduled check-in": SOURCE_PHRASE.schedule,
  webhook: SOURCE_PHRASE.webhook,
  plugin: SOURCE_PHRASE.plugin,
  "another session": SOURCE_PHRASE.peer,
  tracker: SOURCE_PHRASE.tracker,
  "background check": SOURCE_PHRASE["background-ask"],
};

/** "the scheduled check-in", "a webhook": the box's source (a kind, or the plain label it sent) as a phrase for "from …". null = unknown. */
export function sourcePhrase(source: { kind?: string; label?: string }): string | null {
  if (source.kind && source.kind in SOURCE_PHRASE) return SOURCE_PHRASE[source.kind as MessageOrigin["kind"]];
  const label = (source.label ?? "").trim().toLowerCase();
  if (!label) return null;
  return LABEL_PHRASE[label] ?? label;
}

const ORIGIN_LEAD = "Manta was asked to check this with you";

/** The one line that stands in for a user message a background source sent: "Manta was asked to check this with you · from the scheduled check-in". */
export function originNoteText(origin: MessageOrigin): string {
  const from = sourcePhrase(origin);
  return from ? `${ORIGIN_LEAD} · from ${from}` : ORIGIN_LEAD;
}

/** The small source line under a note: "From the scheduled check-in"; null when the box named none. */
export function noteSourceLine(source: string): string | null {
  const p = sourcePhrase({ label: source });
  return p ? `From ${p}` : null;
}
