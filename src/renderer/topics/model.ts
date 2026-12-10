// Topics in the project chat (consolidated work, phase 3): the pure rules the renderer applies to the box's `topics:thread` and
// `topics:membership` answers (wire shapes: src/shared/topicsWire.ts). No React, no I/O — every decision a chip, the focus
// filter, a card or the "All topics" panel makes is here and tested in model.test.ts.

import type { OpencodeMessage } from "../../shared/types";
import type { TopicMembership, TopicSummary, TopicThread, TopicStatus } from "../../shared/topicsWire";

export type SupportedThread = Extract<TopicThread, { supported: true }>;
export type SupportedMembership = Extract<TopicMembership, { supported: true }>;

/** How many chips sit above the composer; the rest are counted in the "+N" chip. */
export const MAX_CHIPS = 4;

export const isSupportedThread = (t: TopicThread | null | undefined): t is SupportedThread => t?.supported === true;
export const isSupportedMembership = (m: TopicMembership | null | undefined): m is SupportedMembership => m?.supported === true;

/** Waiting first, then in progress, then open; a done topic (a selected one that just finished) sorts last. */
const RANK: Record<TopicStatus, number> = { waiting: 0, inProgress: 1, open: 2, done: 3 };

/** Chips: waiting → in progress → open, ties by `updatedAt`, newest first. */
export function sortByStatus(topics: ReadonlyArray<TopicSummary>): TopicSummary[] {
  return [...topics].sort((a, b) => RANK[a.status] - RANK[b.status] || b.updatedAt - a.updatedAt);
}

/** The topics that have a chip: every one that is not done. */
export function activeTopics(thread: SupportedThread): TopicSummary[] {
  return thread.topics.filter((t) => t.status !== "done");
}

export type ChipSet = {
  /** At most MAX_CHIPS, in the order they are drawn. */
  chips: TopicSummary[];
  /** Active topics that have no chip of their own (the "+N" chip's number). */
  overflow: number;
};

/**
 * The chips above the composer. Up to four active topics in status order; the selected topic always has its chip (it is the reply
 * target) — even when it has just been finished — and takes the last slot when it would not have fit. Chips keep their order when one
 * is clicked: the order is a function of the topics, never of the selection.
 */
export function chipSet(thread: SupportedThread, selectedId: string | null): ChipSet {
  const active = sortByStatus(activeTopics(thread));
  let chips = active.slice(0, MAX_CHIPS);
  if (selectedId && !chips.some((t) => t.id === selectedId)) {
    const sel = thread.topics.find((t) => t.id === selectedId);
    if (sel) chips = chips.length >= MAX_CHIPS ? [...chips.slice(0, -1), sel] : [...chips, sel];
  }
  const shown = new Set(chips.map((t) => t.id));
  return { chips, overflow: active.filter((t) => !shown.has(t.id)).length };
}

/** Does the selection still point at a topic of this chat? A topic that went away (older, removed) clears it. */
export function selectionStillValid(thread: SupportedThread, selectedId: string | null): boolean {
  return selectedId == null || thread.topics.some((t) => t.id === selectedId);
}

/** The header's "All topics" button: only when something is not shown by the chips — a done or older topic, or more than four active. */
export function showAllTopicsButton(thread: SupportedThread): boolean {
  return thread.olderCount > 0 || thread.topics.some((t) => t.status === "done" || t.older) || activeTopics(thread).length > MAX_CHIPS;
}

export type TopicSections = {
  waiting: TopicSummary[];
  inProgress: TopicSummary[];
  done: TopicSummary[];
};

const newestFirst = (a: TopicSummary, b: TopicSummary) => b.updatedAt - a.updatedAt;

/** All topics' sections (rules §1): Waiting on you, In progress (open ones included), Done. Older ones come from `topics:list`. */
export function topicSections(thread: SupportedThread): TopicSections {
  const live = thread.topics.filter((t) => !t.older);
  return {
    waiting: live.filter((t) => t.status === "waiting").sort(newestFirst),
    inProgress: live.filter((t) => t.status === "inProgress" || t.status === "open").sort(newestFirst),
    done: live.filter((t) => t.status === "done").sort(newestFirst),
  };
}

// ---------------------------------------------------------------------------
// Focus
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Accepting answers (the inbox tracker's rule, for topics)
// ---------------------------------------------------------------------------

/**
 * Should an answer replace what is held? A reply to a read requested before the latest `resync` is dropped (a late answer of a dead
 * connection must not overwrite the new one); a reply older than one already applied is dropped; an answer with an older `revision`
 * than the held one is dropped; anything else wins. "Not supported" always wins (the box says it can't place the session).
 */
export function acceptAnswer(
  held: { supported: boolean; revision?: number } | null,
  incoming: { supported: boolean; revision?: number },
  asked: { epoch: number; seq: number },
  now: { epoch: number; appliedSeq: number },
): boolean {
  if (asked.epoch !== now.epoch) return false;
  if (asked.seq < now.appliedSeq) return false;
  if (!incoming.supported) return true;
  if (held?.supported && held.revision != null && incoming.revision != null && incoming.revision < held.revision) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** The toast after a move: "Moved to <title>" / "Moved to plain chat". */
export function movedMessage(toTitle: string | null): string {
  return toTitle ? `Moved to ${toTitle}` : "Moved to plain chat";
}
