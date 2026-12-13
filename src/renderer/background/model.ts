// Background receipts, in words and in sets (spec docs/specs/consolidated-work/2026-12-13-fix-design-background.md §4). Pure and tested
// (model.test.ts): what a receipt is called, which transcript messages are positively identified background inputs, what the focused
// topic shows, and when an older page is worth reading. Nothing here touches the store or the DOM.

import type { BackgroundListAnswer, Receipt, ReceiptOrigin } from "../../shared/backgroundTypes";

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const SOURCE_WORDS: Record<ReceiptOrigin, string> = {
  schedule: "Scheduled check",
  routine: "Routine check",
  peer: "Message from another chat",
  webhook: "Webhook",
  plugin: "Plugin task",
  tracker: "Tracker question",
  job: "Background task",
};

/** Where an automated input came from. An origin this client does not know (a newer box) is still named, never blank. */
export const sourceWords = (r: Pick<Receipt, "origin">): string => SOURCE_WORDS[r.origin] ?? "Background input";

/** What became of the input, in the box's own terms: the box confirms delivery, never that the model acted on it. */
export function outcomeWords(r: Pick<Receipt, "state" | "reason">): string {
  switch (r.state) {
    case "waiting":
      if (r.reason === "busy") return "Waiting for the chat to be free";
      if (r.reason === "retry") return "Waiting to retry";
      return "Waiting to be delivered";
    case "sending":
      return "Being delivered";
    case "posted":
      return "Delivered to the chat";
    case "folded":
      return "Merged into an identical check";
    case "cancelled":
      return r.reason === "schedule-cancelled" ? "Cancelled before it ran" : "Cancelled";
    case "failed":
      if (r.reason === "target-gone") return "Not delivered · the chat is gone";
      if (r.reason === "not-sent") return "Not delivered · it was never sent";
      if (r.reason === "unconfirmed") return "Not delivered · couldn't confirm it arrived";
      return "Not delivered";
    default:
      return "Status unknown";
  }
}

export const isFailed = (r: Pick<Receipt, "state">): boolean => r.state === "failed";

export type ReceiptTone = "danger" | "warn" | "neutral";
export const toneOf = (r: Pick<Receipt, "state">): ReceiptTone => (r.state === "failed" ? "danger" : r.state === "waiting" || r.state === "sending" ? "warn" : "neutral");

/** The one line of a receipt: "Scheduled check · Cancelled before it ran". */
export const headlineOf = (r: Pick<Receipt, "origin" | "state" | "reason">): string => `${sourceWords(r)} · ${outcomeWords(r)}`;

// ---------------------------------------------------------------------------
// The transcript: which messages are positively identified background inputs
// ---------------------------------------------------------------------------

export type BackgroundInput = {
  messageId: string;
  /** The receipt that reached the transcript (the leader of a fold). */
  leader: Receipt;
  /** Identical repeats folded into it, newest first. */
  folded: ReadonlyArray<Receipt>;
};

/**
 * The transcript messages the box has CONFIRMED as automated inputs: a receipt that is posted or folded AND names its message. Folded
 * members share their leader's message. Anything else — waiting, cancelled and failed receipts have no message, and a message no receipt
 * names — is left exactly as it is, so a human message can never be mistaken for one.
 */
export function inputsByMessageId(items: ReadonlyArray<Receipt>): Map<string, BackgroundInput> {
  const leaders = new Map<string, Receipt>();
  const members = new Map<string, Receipt[]>();
  for (const r of items) {
    if (!r.messageId) continue;
    if (r.state === "posted") {
      const held = leaders.get(r.messageId);
      if (!held || r.at < held.at) leaders.set(r.messageId, r);
    } else if (r.state === "folded") {
      const list = members.get(r.messageId);
      if (list) list.push(r);
      else members.set(r.messageId, [r]);
    }
  }
  const out = new Map<string, BackgroundInput>();
  for (const [messageId, leader] of leaders) {
    const folded = (members.get(messageId) ?? []).filter((m) => m.id !== leader.id).sort((a, b) => b.at - a.at);
    out.set(messageId, { messageId, leader, folded });
  }
  return out;
}

/** True when two input maps would draw the same rows (the transcript keeps its memo still across an unchanged re-read). */
export function sameInputs(a: ReadonlyMap<string, BackgroundInput>, b: ReadonlyMap<string, BackgroundInput>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, x] of a) {
    const y = b.get(id);
    if (!y || !sameReceipt(x.leader, y.leader) || x.folded.length !== y.folded.length) return false;
    for (let i = 0; i < x.folded.length; i++) if (!sameReceipt(x.folded[i], y.folded[i])) return false;
  }
  return true;
}

export const sameReceipt = (a: Receipt, b: Receipt): boolean =>
  a === b ||
  (a.id === b.id && a.at === b.at && a.origin === b.origin && a.topicId === b.topicId && a.project === b.project && a.messageId === b.messageId && a.state === b.state && a.reason === b.reason && a.leaderId === b.leaderId);

// ---------------------------------------------------------------------------
// The disclosure: what the chat, or the focused topic, shows
// ---------------------------------------------------------------------------

export type BackgroundSummary = {
  /** The receipts listed: the whole chat shows all of them (unassigned ones too); a focused topic only its own. */
  visible: Receipt[];
  /** Failed deliveries among the visible ones. */
  failedHere: number;
  /** Failed deliveries the focus hides: counted, never listed. Only said once every failure's topic is known (see `failedAcrossTopics`). */
  failedElsewhere: number;
  /**
   * A focused topic while some failures are on pages not read yet: whose they are is not known, so the box's total for the chat is said
   * as a neutral total and `failedHere` / `failedElsewhere` stay 0. 0 = attribution is known (or nothing failed).
   */
  failedAcrossTopics: number;
};

/**
 * What the disclosure draws. `failedTotal` is the box's count across the whole scope, so a failure in another topic is still said (as a
 * count) while a topic is focused; with no topic focused every failure is listed and nothing is "elsewhere". A failure is attributed
 * to a topic only once its receipt has been read: until every failed receipt is loaded, a focused topic says the neutral total and never
 * labels an unseen failure as belonging to another topic.
 */
export function summarize(items: ReadonlyArray<Receipt>, failedTotal: number, focusTopicId: string | null): BackgroundSummary {
  const visible = focusTopicId == null ? items.slice() : items.filter((r) => r.topicId === focusTopicId);
  const failedLoaded = items.filter(isFailed).length;
  if (focusTopicId == null) return { visible, failedHere: Math.max(failedLoaded, failedTotal), failedElsewhere: 0, failedAcrossTopics: 0 };
  if (failedTotal > failedLoaded) return { visible, failedHere: 0, failedElsewhere: 0, failedAcrossTopics: failedTotal };
  const failedHere = visible.filter(isFailed).length;
  return { visible, failedHere, failedElsewhere: Math.max(0, failedTotal - failedHere), failedAcrossTopics: 0 };
}

/** The disclosure exists only when there is something to say: a receipt in view, or a failure counted. */
export const hasActivity = (s: BackgroundSummary): boolean => s.visible.length > 0 || s.failedElsewhere > 0 || s.failedAcrossTopics > 0;

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

/** A receipt is recorded before its message is written (a retry can take an hour or more), so a message can sit well after its receipt. */
export const MAPPING_SLACK_MS = 2 * 60 * 60 * 1000;

/**
 * Is another (older) page worth reading without anyone asking? Yes while the oldest receipt read could still name a message that is
 * loaded in the transcript — a receipt more than the slack older than the oldest loaded message cannot — so every loaded background
 * input is found however far back the chat is loaded, and no further.
 */
export function wantsOlderForTranscript(items: ReadonlyArray<Receipt>, next: string | null, oldestMessageAt: number | null): boolean {
  if (next == null || oldestMessageAt == null || items.length === 0) return false;
  return items[items.length - 1].at + MAPPING_SLACK_MS >= oldestMessageAt;
}

// ---------------------------------------------------------------------------
// Reading the wire
// ---------------------------------------------------------------------------

const isStr = (x: unknown): x is string => typeof x === "string";
const isStrOrNull = (x: unknown): x is string | null => x === null || typeof x === "string";

function parseReceipt(x: unknown): Receipt | null {
  if (typeof x !== "object" || x === null) return null;
  const r = x as Record<string, unknown>;
  if (!isStr(r.id) || r.id === "" || typeof r.at !== "number" || !Number.isFinite(r.at)) return null;
  if (!isStr(r.origin) || !isStr(r.state)) return null;
  if (!isStrOrNull(r.topicId) || !isStrOrNull(r.project) || !isStrOrNull(r.messageId) || !isStrOrNull(r.reason) || !isStrOrNull(r.leaderId)) return null;
  return r as unknown as Receipt;
}

/**
 * The box's answer, checked. A body that is not the §4 shape (a proxy page, a different box version) is `null`: the caller says the
 * activity is unavailable rather than drawing half a list or crashing on it.
 */
export function parseListAnswer(raw: unknown): BackgroundListAnswer | null {
  if (typeof raw !== "object" || raw === null) return null;
  const a = raw as Record<string, unknown>;
  if (a.ok === false) return isStr(a.code) ? ({ ok: false, code: a.code } as BackgroundListAnswer) : null;
  if (a.ok !== true || !Array.isArray(a.items) || !isStrOrNull(a.next) || typeof a.failed !== "number") return null;
  const items: Receipt[] = [];
  for (const x of a.items) {
    const r = parseReceipt(x);
    if (!r) return null;
    items.push(r);
  }
  return { ok: true, items, next: a.next, failed: a.failed };
}

export function parseDetailAnswer(raw: unknown): { ok: true; text: string } | { ok: false; code: string } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const a = raw as Record<string, unknown>;
  if (a.ok === true) return isStr(a.text) ? { ok: true, text: a.text } : null;
  if (a.ok === false) return isStr(a.code) ? { ok: false, code: a.code } : null;
  return null;
}

export const UNAVAILABLE_SENTENCE = "Background activity is unavailable right now.";
export const UNREADABLE_SENTENCE = "Background activity couldn't be read for this chat.";
export const UNREACHABLE_SENTENCE = "Couldn't reach the box to read background activity.";
/** The box named a cursor already read: paging stops there rather than asking again (a retry could only get the same answer). */
export const HISTORY_CUT_SENTENCE = "Earlier background activity couldn't be read any further.";

/** Merge newer-first pages, the first occurrence of an id winning. */
export function mergePages(...pages: ReadonlyArray<ReadonlyArray<Receipt>>): Receipt[] {
  const seen = new Set<string>();
  const out: Receipt[] = [];
  for (const page of pages) {
    for (const r of page) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    }
  }
  return out;
}

/**
 * The next input map, reusing the previous object of every message whose receipts did not change, so a re-read that changed nothing
 * (and one that changed a single message) leaves every other memoised row still.
 */
export function stabilizeInputs(prev: ReadonlyMap<string, BackgroundInput> | null, next: Map<string, BackgroundInput>): ReadonlyMap<string, BackgroundInput> {
  if (!prev) return next;
  if (sameInputs(prev, next)) return prev;
  const out = new Map<string, BackgroundInput>();
  for (const [id, n] of next) {
    const p = prev.get(id);
    out.set(id, p && sameInputs(new Map([[id, p]]), new Map([[id, n]])) ? p : n);
  }
  return out;
}
