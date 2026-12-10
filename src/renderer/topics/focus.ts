// Focus: which messages and cards a selected topic shows, and what hangs under a reply in the whole chat (consolidated work, phase 3).
// Pure and tested (focus.test.ts). The transcript filters Virtuoso's DATA with these sets; no memoized row receives a new prop.

import type { OpencodeMessage } from "../../shared/types";
import type { TopicSummary } from "../../shared/topicsWire";
import type { SupportedMembership, SupportedThread } from "./model";

export const isTopicOutcomeMessage = (m: OpencodeMessage, topicId?: string): boolean =>
  m.parts.some((p) => p.type === "topic-outcome" && (topicId === undefined || p.topicId === topicId));

/**
 * The messages shown while one topic is focused: its user messages (explicit membership, or the whole session when the session is
 * itself that topic), the assistant messages that answer them (`parentID`), the outcome message of that topic and the
 * background-result messages of its work. Nothing else — the topic card is drawn by the caller.
 */
export function focusedMessageIds(
  topicId: string,
  messages: ReadonlyArray<OpencodeMessage>,
  membership: SupportedMembership,
  topic: TopicSummary | null,
): Set<string> {
  const out = new Set<string>();
  if (membership.sessionTopic === topicId) {
    for (const m of messages) out.add(m.info.id);
    return out;
  }
  const results = new Set((topic?.work ?? []).map((w) => w.resultMessageId).filter((x): x is string => !!x));
  for (const m of messages) if (m.info.role === "user" && membership.messages[m.info.id] === topicId) out.add(m.info.id);
  for (const m of messages) {
    if (m.info.role === "user") continue;
    const parent = m.info.parentID;
    if ((parent && out.has(parent)) || results.has(m.info.id) || isTopicOutcomeMessage(m, topicId)) out.add(m.info.id);
  }
  return out;
}

/**
 * Background-result messages drawn inside a topic card (whole chat only), so they are not also drawn as standalone rows. Only the
 * topics whose card is actually on screen (the anchor reply is loaded) fold their results: a result with no card to hold it keeps its
 * own card, and so does a result whose job belongs to no topic.
 */
export function foldedResultIds(
  thread: SupportedThread,
  membership: SupportedMembership,
  loadedIds: ReadonlySet<string>,
): Set<string> {
  const placed = new Set<string>();
  for (const [messageId, topicId] of Object.entries(membership.cards)) if (loadedIds.has(messageId)) placed.add(topicId);
  const out = new Set<string>();
  for (const t of thread.topics) {
    if (!placed.has(t.id)) continue;
    for (const w of t.work) if (w.resultMessageId && loadedIds.has(w.resultMessageId)) out.add(w.resultMessageId);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cards under a reply
// ---------------------------------------------------------------------------

/** What is drawn under an assistant reply (outside the memoized MessageRow). Plain data: ids only; the components read the rest. */
export type TopicExtra =
  | { kind: "card"; topicId: string }
  | { kind: "promotion"; topicId: string; movedCount: number }
  | { kind: "suggestion"; topicId: string; userMessageId: string };

/**
 * The extras by the assistant message they hang under: the "This became a topic" line, the topic card, and the "Looks related to"
 * line. A suggestion is dropped once its message is in that topic (the line is gone); anything about a topic the thread does not
 * know is dropped.
 */
export function extrasByMessage(thread: SupportedThread, membership: SupportedMembership): Map<string, TopicExtra[]> {
  const known = new Set(thread.topics.map((t) => t.id));
  const out = new Map<string, TopicExtra[]>();
  const add = (messageId: string, e: TopicExtra) => {
    const list = out.get(messageId);
    if (list) list.push(e);
    else out.set(messageId, [e]);
  };
  for (const [messageId, p] of Object.entries(membership.promotions)) {
    if (known.has(p.topicId)) add(messageId, { kind: "promotion", topicId: p.topicId, movedCount: p.movedCount });
  }
  for (const [messageId, topicId] of Object.entries(membership.cards)) {
    if (known.has(topicId)) add(messageId, { kind: "card", topicId });
  }
  for (const [messageId, s] of Object.entries(membership.suggestions)) {
    if (!known.has(s.topicId)) continue;
    if (membership.messages[s.userMessageId] === s.topicId) continue; // already moved there
    add(messageId, { kind: "suggestion", topicId: s.topicId, userMessageId: s.userMessageId });
  }
  return out;
}

/** Does the focused topic's card have a reply to hang under in the filtered list? If not it is drawn at the top of the focus. */
export function cardAnchoredIn(topicId: string, membership: SupportedMembership, visibleIds: ReadonlySet<string>): boolean {
  for (const [messageId, id] of Object.entries(membership.cards)) if (id === topicId && visibleIds.has(messageId)) return true;
  return false;
}

