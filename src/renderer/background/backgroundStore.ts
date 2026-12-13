// Background receipts per scope, in memory (spec docs/specs/consolidated-work/2026-12-13-fix-design-background.md §4). A scope is a chat
// (its session id) or the paired box's orphan failures (null — Fleet). One module store, read by the chat panel (the disclosure and the
// compact rows in the transcript) and by Fleet, so they see the same receipts. Nothing is persisted: the box owns them, and a reload
// reads them again.
//
// Reads: the newest page on open, on window focus, on a reconnect (`resync`) and on a `background.changed` hint that names the scope.
// A refresh re-reads as many pages as are loaded, so what is shown is one coherent snapshot, not a new head glued to an old tail. Older
// pages are read on demand (`loadOlder`, from the disclosure's scroll and from the transcript, which needs the receipts of every message
// it has loaded). A late answer is dropped: one asked before the latest reconnect, and an older page whose list was refreshed meanwhile.
// A failed read keeps the last good rows and says so; a box without the channels (or one that cannot place the session) reads as
// "nothing here" and the chat draws exactly as before.

import { useSyncExternalStore } from "react";
import type { Receipt } from "../../shared/backgroundTypes";
import { ship } from "../log";
import { UNAVAILABLE_SENTENCE, UNREACHABLE_SENTENCE, UNREADABLE_SENTENCE, mergePages, parseDetailAnswer, parseListAnswer } from "./model";

export type BackgroundEntry = {
  items: ReadonlyArray<Receipt>;
  /** Opaque cursor of the next older page; null = the oldest has been read. */
  next: string | null;
  /** Failed deliveries across the whole scope (the box's count; the loaded rows may be fewer). */
  failed: number;
  /** A good read has happened. */
  loaded: boolean;
  /** The box has no such channel, or no such session: nothing to draw, not an error. */
  hidden: boolean;
  /** The last read failed; the rows above are the last good ones. A sentence for the person. */
  error: string | null;
  loadingMore: boolean;
  moreError: string | null;
  /** The box answered with a cursor that had already been read, so paging stopped there (`next` is null). Said in words, no retry. */
  cut: boolean;
};

const EMPTY: BackgroundEntry = { items: [], next: null, failed: 0, loaded: false, hidden: false, error: null, loadingMore: false, moreError: null, cut: false };

type Internals = {
  epoch: number;
  seq: number;
  appliedSeq: number;
  reading: boolean;
  dirty: boolean;
  watchers: number;
  pages: number;
  gen: number;
  sessionId: string | null;
  /** Cursors read successfully since the list was last refreshed (this generation): none is ever asked for again. */
  read: Set<string>;
};

const ORPHAN_KEY = "orphan";
export const scopeKey = (sessionId: string | null): string => (sessionId == null ? ORPHAN_KEY : `s:${sessionId}`);

const entries = new Map<string, BackgroundEntry>();
const internals = new Map<string, Internals>();
const subs = new Set<() => void>();

const emit = () => {
  for (const fn of Array.from(subs)) fn();
};
const subscribe = (fn: () => void) => {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
};
const inner = (sessionId: string | null): Internals => {
  const key = scopeKey(sessionId);
  let i = internals.get(key);
  if (!i) {
    i = { epoch: 0, seq: 0, appliedSeq: 0, reading: false, dirty: false, watchers: 0, pages: 1, gen: 0, sessionId, read: new Set() };
    internals.set(key, i);
  }
  return i;
};
const patch = (sessionId: string | null, p: Partial<BackgroundEntry>) => {
  const key = scopeKey(sessionId);
  entries.set(key, { ...(entries.get(key) ?? EMPTY), ...p });
  emit();
};

export const getBackgroundEntry = (sessionId: string | null): BackgroundEntry => entries.get(scopeKey(sessionId)) ?? EMPTY;

export function useBackgroundEntry(sessionId: string | null, enabled = true): BackgroundEntry {
  return useSyncExternalStore(subscribe, () => (enabled ? getBackgroundEntry(sessionId) : EMPTY));
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

type BackgroundApi = Pick<Window["api"], "backgroundList" | "backgroundDetail" | "onBackgroundChanged" | "onStreamEvent">;
const api = (): Partial<BackgroundApi> => ((typeof window !== "undefined" ? window.api : undefined) ?? {}) as Partial<BackgroundApi>;

type PageOutcome = { kind: "ok"; items: Receipt[]; next: string | null; failed: number } | { kind: "hidden" } | { kind: "error"; message: string };

/** One page, normalised: a wire refusal, an unknown box and a thrown failure each become the outcome the store acts on. */
async function readPage(sessionId: string | null, before: string | undefined): Promise<PageOutcome> {
  const list = api().backgroundList;
  if (!list) return { kind: "hidden" };
  let raw: unknown;
  try {
    raw = await list(before === undefined ? { sessionId } : { sessionId, before });
  } catch (e) {
    ship("warn", "background read failed", { error: String((e as Error)?.message ?? e) });
    return { kind: "error", message: UNREACHABLE_SENTENCE };
  }
  const a = parseListAnswer(raw);
  if (!a) {
    ship("warn", "background read malformed", {});
    return { kind: "error", message: UNAVAILABLE_SENTENCE };
  }
  if (a.ok) return { kind: "ok", items: a.items, next: a.next, failed: a.failed };
  if (a.code === "UNSUPPORTED" || a.code === "NOT_FOUND") return { kind: "hidden" };
  return { kind: "error", message: a.code === "INVALID" ? UNREADABLE_SENTENCE : UNAVAILABLE_SENTENCE };
}

/**
 * Read the scope now: the newest page, and as many older ones as are already loaded. A read in flight is not doubled — the hint is
 * remembered and answered after it. Never rejects: a failure is on the entry (the rows stay) and in the log.
 */
export async function readBackground(sessionId: string | null): Promise<void> {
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
      const depth = Math.max(1, st.pages);
      const pages: Receipt[][] = [];
      let failed = 0;
      let next: string | null = null;
      let before: string | undefined;
      let stop: PageOutcome | null = null;
      const used = new Set<string>();
      let cut = false;
      for (let i = 0; i < depth; i++) {
        const out = await readPage(sessionId, before);
        if (out.kind !== "ok") {
          stop = out;
          break;
        }
        pages.push(out.items);
        if (i === 0) failed = out.failed;
        if (before !== undefined) used.add(before);
        next = out.next;
        if (next == null) break;
        if (used.has(next)) {
          ship("warn", "background cursor repeated", {});
          next = null;
          cut = true;
          break;
        }
        before = next;
      }
      // a reconnect happened (or a newer answer is already applied) while this was asked: the next loop iteration, or nothing, answers
      if (asked.epoch !== st.epoch || asked.seq <= st.appliedSeq) continue;
      st.appliedSeq = asked.seq;
      if (stop?.kind === "hidden") {
        st.gen++;
        st.pages = 1;
        st.read = new Set();
        patch(sessionId, { items: [], next: null, failed: 0, loaded: true, hidden: true, error: null, moreError: null, loadingMore: false, cut: false });
      } else if (stop?.kind === "error") {
        patch(sessionId, { error: stop.message });
      } else {
        st.gen++;
        st.pages = Math.max(1, pages.length);
        st.read = used;
        patch(sessionId, { items: mergePages(...pages), next, failed, loaded: true, hidden: false, error: null, moreError: null, loadingMore: false, cut });
      }
    } while (st.dirty);
  } finally {
    st.reading = false;
  }
}

/** The next older page, on demand. One at a time; an answer for a list that was refreshed meanwhile is dropped (the refresh re-reads it). */
export async function loadOlder(sessionId: string | null): Promise<void> {
  const st = inner(sessionId);
  const held = getBackgroundEntry(sessionId);
  if (held.next == null || held.loadingMore || st.reading) return;
  const cursor = held.next;
  if (st.read.has(cursor)) {
    // already read in this list: asking again can only return the same page, so stop here instead of looping
    ship("warn", "background cursor repeated", {});
    patch(sessionId, { next: null, cut: true });
    return;
  }
  const gen = st.gen;
  patch(sessionId, { loadingMore: true, moreError: null });
  const out = await readPage(sessionId, cursor);
  const now = getBackgroundEntry(sessionId);
  if (st.gen !== gen || now.next !== cursor) {
    patch(sessionId, { loadingMore: false });
    return;
  }
  if (out.kind === "ok") {
    st.pages++;
    st.read.add(cursor);
    const cycles = out.next != null && st.read.has(out.next);
    if (cycles) ship("warn", "background cursor repeated", {});
    patch(sessionId, { items: mergePages(now.items, out.items), next: cycles ? null : out.next, loadingMore: false, moreError: null, cut: cycles });
  } else {
    patch(sessionId, { loadingMore: false, moreError: out.kind === "error" ? out.message : UNAVAILABLE_SENTENCE });
  }
}

// ---------------------------------------------------------------------------
// The original text of one receipt (immutable once written, so a read is kept)
// ---------------------------------------------------------------------------

export type DetailResult = { ok: true; text: string } | { ok: false; message: string };
const DETAIL_CACHE_MAX = 100;
const details = new Map<string, string>();

export async function readBackgroundDetail(sessionId: string | null, id: string): Promise<DetailResult> {
  const key = `${scopeKey(sessionId)}\n${id}`;
  const kept = details.get(key);
  if (kept !== undefined) return { ok: true, text: kept };
  const detail = api().backgroundDetail;
  if (!detail) return { ok: false, message: UNAVAILABLE_SENTENCE };
  let raw: unknown;
  try {
    raw = await detail({ sessionId, id });
  } catch (e) {
    ship("warn", "background detail failed", { error: String((e as Error)?.message ?? e) });
    return { ok: false, message: "Couldn't load the original text — try again." };
  }
  const a = parseDetailAnswer(raw);
  if (!a) return { ok: false, message: "Couldn't load the original text — try again." };
  if (!a.ok) return { ok: false, message: a.code === "NOT_FOUND" ? "The original text is no longer available." : "Couldn't load the original text — try again." };
  if (details.size >= DETAIL_CACHE_MAX) details.delete(details.keys().next().value as string);
  details.set(key, a.text);
  return { ok: true, text: a.text };
}

// ---------------------------------------------------------------------------
// Hints, reconnects and focus — one subscription for every watched scope
// ---------------------------------------------------------------------------

let totalWatchers = 0;
let unsubHints: (() => void) | null = null;
let unsubResync: (() => void) | null = null;

const watched = (): Internals[] => Array.from(internals.values()).filter((s) => s.watchers > 0);
const onFocus = () => {
  for (const s of watched()) void readBackground(s.sessionId);
};

function attachListeners(): void {
  const a = api();
  unsubHints =
    a.onBackgroundChanged?.((p) => {
      const sid = typeof p?.sessionId === "string" ? p.sessionId : null;
      if (internals.get(scopeKey(sid))?.watchers) void readBackground(sid);
    }) ?? null;
  unsubResync =
    a.onStreamEvent?.((ev) => {
      if (ev.sub !== "resync") return;
      for (const s of watched()) {
        s.epoch++;
        void readBackground(s.sessionId);
      }
    }) ?? null;
  if (typeof window !== "undefined") window.addEventListener("focus", onFocus);
}

function detachListeners(): void {
  unsubHints?.();
  unsubResync?.();
  unsubHints = null;
  unsubResync = null;
  if (typeof window !== "undefined") window.removeEventListener("focus", onFocus);
}

/** Keep a scope fresh while something shows it: read now, and on every hint, reconnect and window focus. Returns the way to stop. */
export function watchBackground(sessionId: string | null): () => void {
  const st = inner(sessionId);
  st.watchers++;
  if (++totalWatchers === 1) attachListeners();
  void readBackground(sessionId);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    st.watchers = Math.max(0, st.watchers - 1);
    if (--totalWatchers === 0) detachListeners();
  };
}

/** Forget everything (tests). */
export function resetBackgroundStore(): void {
  detachListeners();
  totalWatchers = 0;
  entries.clear();
  internals.clear();
  details.clear();
  emit();
}
