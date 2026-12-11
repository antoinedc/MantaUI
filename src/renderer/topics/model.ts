// Topics in the project chat (consolidated work, phase 3): the pure rules the renderer applies to the box's `topics:thread` and
// `topics:membership` answers (wire shapes: src/shared/topicsWire.ts). No React, no I/O — every decision a chip, the focus
// filter, a card or the "All topics" panel makes is here and tested in model.test.ts.

import type { TopicMembership, TopicSummary, TopicThread, TopicStatus } from "../../shared/topicsWire";

export type SupportedThread = Extract<TopicThread, { supported: true }>;
export type SupportedMembership = Extract<TopicMembership, { supported: true }>;

/** How many Waiting-on-you chips stay pinned at the start of the chip row (chips-r5.md): the rest scroll with the others. */
export const MAX_PINNED = 2;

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
  /** Up to MAX_PINNED Waiting-on-you topics: they never scroll. */
  pinned: TopicSummary[];
  /** Every other chip, in the order they are drawn in the scrolling part. */
  rest: TopicSummary[];
};

/**
 * The chips above the composer (chips-r5.md): EVERY active topic has a chip, in status order. The first MAX_PINNED waiting ones are
 * pinned at the start; the rest scroll (a third waiting one leads them). The selected topic always has its chip (it is the reply
 * target) — even when it has just been finished, or is an Older one — added at the end of the scrolling part when it is not already
 * there. Chips keep their order when one is clicked: the order is a function of the topics, never of the selection.
 */
export function chipSet(thread: SupportedThread, selectedId: string | null, older?: ReadonlyArray<TopicSummary> | null): ChipSet {
  const active = sortByStatus(activeTopics(thread));
  const pinned = active.filter((t) => t.status === "waiting").slice(0, MAX_PINNED);
  const rest = active.filter((t) => !pinned.includes(t));
  if (selectedId && !active.some((t) => t.id === selectedId)) {
    const sel = selectableTopic(thread, older, selectedId);
    if (sel) rest.push(sel);
  }
  return { pinned, rest };
}

/**
 * The ONE lookup for "can this topic be selected?": it is in the thread, or in the loaded Older list (the All topics panel's Older
 * rows are real topics of this chat that the thread does not carry). Null when neither knows it.
 */
export function selectableTopic(thread: SupportedThread, older: ReadonlyArray<TopicSummary> | null | undefined, topicId: string | null): TopicSummary | null {
  if (topicId == null) return null;
  return thread.topics.find((t) => t.id === topicId) ?? older?.find((t) => t.id === topicId) ?? null;
}

/** Does the selection still point at a topic of this chat? A topic that went away (removed) clears it. */
export function selectionStillValid(thread: SupportedThread, selectedId: string | null, older?: ReadonlyArray<TopicSummary> | null): boolean {
  return selectedId == null || selectableTopic(thread, older, selectedId) != null;
}

/** The header's "All topics" button: only for a done or older topic (every active topic has a chip, however many there are). */
export function showAllTopicsButton(thread: SupportedThread): boolean {
  return thread.olderCount > 0 || thread.topics.some((t) => t.status === "done" || t.older);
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

/** "18 min", "2 h 5 min", "3 days": a duration in plain words (a start → end span, an outcome's "how long"). */
export function durationWords(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return "under a minute";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.round(ms / 86_400_000);
  return d === 1 ? "1 day" : `${d} days`;
}

/** When something happened, in words: today → "today 14:20", this week → "Tue 14:20", older → "12 Nov". */
export function whenLabel(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOfDay(n) - startOfDay(d)) / 86_400_000);
  if (days <= 0) return `today ${hhmm}`;
  if (days === 1) return `yesterday ${hhmm}`;
  if (days < 7) return `${d.toLocaleDateString("en-GB", { weekday: "short" })} ${hhmm}`;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

type Work = TopicSummary["work"][number];

/** The state of one piece of agent work, in words: "Working · 14m", "Finished · 18 min", "Failed", "Stopped", "Paused", "Queued". */
export function workStateWords(w: Work, now: number): string {
  const span = w.startedAt != null ? (w.endedAt ?? now) - w.startedAt : null;
  switch (w.state) {
    case "running":
      return span != null ? `Working · ${durationWords(span)}` : "Working";
    case "paused":
      return "Paused";
    case "queued":
      return "Queued";
    case "done":
      return span != null && w.endedAt != null ? `Finished · ${durationWords(span)}` : "Finished";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
  }
}

/** The line an outcome card carries after the title: "Done · took 18 min", "Closed · went quiet", "Stopped · you dropped it". */
export function outcomeMeta(t: Pick<TopicSummary, "doneKind" | "outcome">): string {
  if (t.doneKind === "quiet") return "Closed · went quiet";
  if (t.doneKind === "stopped") return "Stopped · you dropped it";
  const o = t.outcome;
  return o ? `Done · took ${durationWords(o.endedAt - o.startedAt)}` : "Done";
}

/** Which agents are working on a topic right now (running or paused work), without repeats, in order. */
export function workingAgents(t: Pick<TopicSummary, "work">): string[] {
  const out: string[] = [];
  for (const w of t.work) if ((w.state === "running" || w.state === "paused") && w.agent && !out.includes(w.agent)) out.push(w.agent);
  return out;
}
