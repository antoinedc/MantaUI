// Topics in the project chat (consolidated work, phase 3): the pure rules the renderer applies to the box's `topics:thread` and
// `topics:membership` answers (wire shapes: src/shared/topicsWire.ts). No React, no I/O — every decision a status button, the focus
// filter, a card or the "All topics" panel makes is here and tested in model.test.ts.

import type { TopicMembership, TopicSummary, TopicThread, TopicStatus } from "../../shared/topicsWire";

export type SupportedThread = Extract<TopicThread, { supported: true }>;
export type SupportedMembership = Extract<TopicMembership, { supported: true }>;

export const isSupportedThread = (t: TopicThread | null | undefined): t is SupportedThread => t?.supported === true;
export const isSupportedMembership = (m: TopicMembership | null | undefined): m is SupportedMembership => m?.supported === true;

/** Waiting first, then in progress, then open; a done topic (a selected one that just finished) sorts last. */
const RANK: Record<TopicStatus, number> = { waiting: 0, inProgress: 1, open: 2, done: 3 };

/** Waiting → in progress → open, ties by `updatedAt`, newest first. */
export function sortByStatus(topics: ReadonlyArray<TopicSummary>): TopicSummary[] {
  return [...topics].sort((a, b) => RANK[a.status] - RANK[b.status] || b.updatedAt - a.updatedAt);
}

/** The active topics: every one that is not done. */
export function activeTopics(thread: SupportedThread): TopicSummary[] {
  return thread.topics.filter((t) => t.status !== "done");
}

export type StatusGroupKey = "waiting" | "inProgress" | "open";

export type StatusGroups = Record<StatusGroupKey, TopicSummary[]>;

/** The three groups above the composer (proposal B · By status): every active topic, newest first inside its group. Done topics are in none. */
export function statusGroups(thread: SupportedThread): StatusGroups {
  const active = sortByStatus(activeTopics(thread));
  return {
    waiting: active.filter((t) => t.status === "waiting"),
    inProgress: active.filter((t) => t.status === "inProgress"),
    open: active.filter((t) => t.status === "open"),
  };
}

const WAITING_WORDS: Record<NonNullable<TopicSummary["waiting"]>["kind"], string> = {
  question: "A question for you",
  permission: "Permission to go on",
  failed: "Work stopped — decide what next",
  tracker: "An item for you in Needs you",
  ask: "A finding to review",
};

/** What a waiting topic waits on, in words: the box's own line when it sent one, else words derived from the kind of item. Never empty. */
export function waitingWords(waiting: TopicSummary["waiting"]): string {
  return waiting?.text || (waiting ? WAITING_WORDS[waiting.kind] : undefined) || "Something for you";
}

/**
 * Does a waiting topic ask the person something they can answer in the chat? A question, a permission and a finding to review do; so does
 * a task that ended on an open decision question (`decision`, set by the box). Every other waiting row (a task that failed, was stopped or
 * never started; an item that lives in Needs you) has nothing to answer, so it has no Answer button. A box that predates `decision` sends
 * none, so such a row simply has no button. Decided from the wire fields only, never from the line's words.
 */
export function canAnswer(waiting: TopicSummary["waiting"]): boolean {
  if (!waiting) return false;
  return waiting.kind === "question" || waiting.kind === "permission" || waiting.kind === "ask" || (waiting.kind === "failed" && waiting.decision === true);
}

/**
 * The index a key lands on in a row (← →) or a list (↑ ↓) of `n` controls, wrapping at the ends, Home and End to the ends; null for any
 * other key (the caller leaves the event alone).
 */
export function nextIndex(i: number, n: number, key: string, axis: "row" | "list" = "row"): number | null {
  if (n <= 0 || i < 0) return null;
  const [forward, back] = axis === "row" ? ["ArrowRight", "ArrowLeft"] : ["ArrowDown", "ArrowUp"];
  if (key === forward) return (i + 1) % n;
  if (key === back) return (i - 1 + n) % n;
  if (key === "Home") return 0;
  if (key === "End") return n - 1;
  return null;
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

/**
 * The header's "All topics" button: whenever the chat has any topic. The status buttons above the composer were the way to a waiting, in-progress or open topic and are gone
 * (work modes P1), so this panel is the only way to one; it lists every topic.
 */
export function showAllTopicsButton(thread: SupportedThread): boolean {
  return thread.topics.length > 0 || thread.olderCount > 0;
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
