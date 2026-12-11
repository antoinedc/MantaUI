// The topics of the project chat, per session, in memory (consolidated work, phase 3). One module store, read by the chat panel
// (chips, focus, cards), by the "All topics" panel (a sibling of the main pane, in the right slot) and by outcome cards deep in the
// transcript — so they all see the same thread. Nothing is persisted: the box owns topics; the focus is per session and lives only as
// long as the app does.
//
// Reads: `topics:thread` + `topics:membership` on open, again on a `topics.updated` hint that names the session, and on every
// `resync`. A late answer is dropped (acceptAnswer: an answer requested before the latest resync, one older than what was applied, or
// with an older revision). A box without the channels (or one that can't place the session) reads as "not supported": the chat then
// draws exactly as without topics.

import { useSyncExternalStore } from "react";
import type { TopicMembership, TopicSummary, TopicThread } from "../../shared/topicsWire";
import { ship } from "../log";
import { acceptAnswer, selectionStillValid } from "./model";

export type TopicsEntry = {
  thread: TopicThread | null;
  membership: TopicMembership | null;
  /** Older topics (`topics:list`), loaded when the panel's "Older" section is opened; null until then. */
  older: TopicSummary[] | null;
  olderState: "idle" | "loading" | "error";
  /** The selected topic: shown alone and the reply target. null = the whole chat. */
  focus: string | null;
};

const EMPTY: TopicsEntry = { thread: null, membership: null, older: null, olderState: "idle", focus: null };

type Internals = { epoch: number; seq: number; appliedSeq: number; reading: boolean; dirty: boolean; watchers: number };

const entries = new Map<string, TopicsEntry>();
const internals = new Map<string, Internals>();
const subs = new Set<() => void>();
/** Bumped on every change so a reader of "any topic" (`useTopicById`) re-renders. */
let version = 0;

const emit = () => {
  version++;
  for (const fn of Array.from(subs)) fn();
};
const subscribe = (fn: () => void) => {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
};
const inner = (sessionId: string): Internals => {
  let i = internals.get(sessionId);
  if (!i) {
    i = { epoch: 0, seq: 0, appliedSeq: 0, reading: false, dirty: false, watchers: 0 };
    internals.set(sessionId, i);
  }
  return i;
};
const patch = (sessionId: string, p: Partial<TopicsEntry>) => {
  entries.set(sessionId, { ...(entries.get(sessionId) ?? EMPTY), ...p });
  emit();
};

export const getTopicsEntry = (sessionId: string | null | undefined): TopicsEntry => (sessionId ? entries.get(sessionId) ?? EMPTY : EMPTY);

export function useTopicsEntry(sessionId: string | null | undefined): TopicsEntry {
  return useSyncExternalStore(subscribe, () => getTopicsEntry(sessionId));
}

/** A topic by id, from any session's thread (an outcome card knows only the topic id), else from an older list. */
export function findTopic(topicId: string): { topic: TopicSummary; sessionId: string } | null {
  for (const [sessionId, e] of entries) {
    const hit = (e.thread?.supported ? e.thread.topics : []).find((t) => t.id === topicId) ?? e.older?.find((t) => t.id === topicId);
    if (hit) return { topic: hit, sessionId };
  }
  return null;
}

export function useTopicById(topicId: string): { topic: TopicSummary; sessionId: string } | null {
  useSyncExternalStore(subscribe, () => version);
  return findTopic(topicId);
}

export type TopicLookup = { state: "found"; topic: TopicSummary; sessionId: string } | { state: "loading" } | { state: "missing" };

/**
 * Where a topic stands for a card that knows only its id (an outcome part). Found in a thread or a loaded Older list; "loading" while
 * a thread is still unread or an Older list that may hold it is not loaded yet; otherwise missing.
 */
export function lookupTopic(topicId: string): TopicLookup {
  const hit = findTopic(topicId);
  if (hit) return { state: "found", ...hit };
  if (entries.size === 0) return { state: "loading" };
  for (const e of entries.values()) {
    if (e.thread === null) return { state: "loading" };
    if (e.thread.supported && e.thread.olderCount > 0 && (e.older === null || e.olderState === "loading") && e.olderState !== "error") return { state: "loading" };
  }
  return { state: "missing" };
}

export function useTopicLookup(topicId: string): TopicLookup {
  useSyncExternalStore(subscribe, () => version);
  return lookupTopic(topicId);
}

/** Load the Older list of every thread that has one and has not loaded it (a card whose topic went older asks for it). */
export function ensureTopicLoaded(): void {
  for (const [sessionId, e] of entries) {
    if (e.thread?.supported && e.thread.olderCount > 0 && e.older === null && e.olderState === "idle") void loadOlder(sessionId);
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

type TopicsApi = {
  topicsThread?: (i: { sessionId: string }) => Promise<TopicThread | null>;
  topicsMembership?: (i: { sessionId: string }) => Promise<TopicMembership | null>;
  topicsList?: (i: { sessionId: string; include: "older" }) => Promise<{ supported: true; topics: TopicSummary[] } | { supported: false } | null>;
};
const api = (): TopicsApi => ((typeof window !== "undefined" ? window.api : undefined) ?? {}) as TopicsApi;
const UNSUPPORTED = { supported: false } as const;

/** Read the session's thread and membership now. A read in flight is not doubled: the hint is remembered and answered after it. */
export async function readTopics(sessionId: string): Promise<void> {
  const st = inner(sessionId);
  if (st.reading) {
    st.dirty = true;
    return;
  }
  st.reading = true;
  try {
    do {
      st.dirty = false;
      const asked = { epoch: st.epoch, seq: ++st.seq };
      const a = api();
      const [thread, membership] = await Promise.all([
        a.topicsThread ? a.topicsThread({ sessionId }) : null,
        a.topicsMembership ? a.topicsMembership({ sessionId }) : null,
      ]);
      const now = { epoch: st.epoch, appliedSeq: st.appliedSeq };
      const held = getTopicsEntry(sessionId);
      const nextThread = thread ?? UNSUPPORTED;
      const nextMembership = membership ?? UNSUPPORTED;
      const takeThread = acceptAnswer(held.thread, nextThread, asked, now);
      const takeMembership = acceptAnswer(held.membership, nextMembership, asked, now);
      if (takeThread || takeMembership) {
        st.appliedSeq = asked.seq;
        const next: Partial<TopicsEntry> = {};
        if (takeThread) next.thread = nextThread;
        if (takeMembership) next.membership = nextMembership;
        patch(sessionId, next);
        // a changed thread makes a loaded "Older" list stale: read it again, quietly
        if (takeThread && held.older && nextThread.supported && held.thread?.supported && nextThread.revision !== held.thread.revision) void loadOlder(sessionId, { quiet: true });
        // a selected topic the thread no longer has (went older, removed) clears the selection
        if (takeThread && nextThread.supported && held.focus && !selectionStillValid(nextThread, held.focus, held.older)) patch(sessionId, { focus: null });
        if (takeThread && !nextThread.supported && held.focus) patch(sessionId, { focus: null });
      }
    } while (st.dirty);
  } catch (e) {
    // a read is not a user action: the chat keeps what it has, and the failure is in the log (not hidden)
    ship("warn", "topics read failed", { sessionId, error: String((e as Error)?.message ?? e) });
  } finally {
    st.reading = false;
  }
}

/** Older topics, on demand (the panel's "Older" section opened). */
export async function loadOlder(sessionId: string, opts: { quiet?: boolean } = {}): Promise<void> {
  const list = api().topicsList;
  if (!list) {
    patch(sessionId, { olderState: "error" });
    return;
  }
  if (!opts.quiet) patch(sessionId, { olderState: "loading" });
  try {
    const got = await list({ sessionId, include: "older" });
    if (got && got.supported) patch(sessionId, { older: got.topics, olderState: "idle" });
    else patch(sessionId, { olderState: "error" });
  } catch (e) {
    ship("warn", "topics older read failed", { sessionId, error: String((e as Error)?.message ?? e) });
    patch(sessionId, { olderState: "error" });
  }
}

/** Select a topic (focus + reply target) or, with null, go back to the whole chat. */
export function setTopicFocus(sessionId: string, topicId: string | null): void {
  if (getTopicsEntry(sessionId).focus === topicId) return;
  patch(sessionId, { focus: topicId });
}

/**
 * The chat panel of a session registers its own select function (the chips' one: saves the scroll position, runs the view transition,
 * restores on leave) so a pick from somewhere else — a row of the All topics panel — takes the very same path.
 */
const selectors = new Map<string, (topicId: string | null) => void>();

export function registerTopicSelect(sessionId: string, fn: (topicId: string | null) => void): () => void {
  selectors.set(sessionId, fn);
  return () => {
    if (selectors.get(sessionId) === fn) selectors.delete(sessionId);
  };
}

/** Select a topic the way a chip does; with no chat panel mounted for the session there is no scroll to keep, so only the focus is set. */
export function selectTopic(sessionId: string, topicId: string | null): void {
  const fn = selectors.get(sessionId);
  if (fn) fn(topicId);
  else setTopicFocus(sessionId, topicId);
}

// ---------------------------------------------------------------------------
// Hints and resync — one subscription for every watched session
// ---------------------------------------------------------------------------

let totalWatchers = 0;
let unsubHints: (() => void) | null = null;
let unsubResync: (() => void) | null = null;

function attachListeners(): void {
  const a = window.api as Partial<typeof window.api> | undefined;
  unsubHints = a?.onTopicsUpdated?.((p) => {
    const ids = Array.isArray(p?.sessionIds) ? p.sessionIds : [];
    for (const id of ids) if (internals.get(id)?.watchers) void readTopics(id);
  }) ?? null;
  unsubResync = a?.onStreamEvent?.((ev) => {
    if (ev.sub !== "resync") return;
    for (const [id, st] of internals) {
      if (!st.watchers) continue;
      st.epoch++;
      void readTopics(id);
    }
  }) ?? null;
}

function detachListeners(): void {
  unsubHints?.();
  unsubResync?.();
  unsubHints = null;
  unsubResync = null;
}

/** Keep a session's topics fresh while a panel shows it: read now, and on every hint / resync. Returns the way to stop. */
export function watchTopics(sessionId: string): () => void {
  const st = inner(sessionId);
  st.watchers++;
  if (++totalWatchers === 1) attachListeners();
  void readTopics(sessionId);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    st.watchers = Math.max(0, st.watchers - 1);
    if (--totalWatchers === 0) detachListeners();
  };
}

/** Forget everything (tests). */
export function resetTopicsStore(): void {
  detachListeners();
  totalWatchers = 0;
  entries.clear();
  internals.clear();
  selectors.clear();
  emit();
}
