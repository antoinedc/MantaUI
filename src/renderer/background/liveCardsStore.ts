// The live progress cards of a chat, per session, in memory (consolidated work, phase 4b). One module store, read by the chat panel (which
// keeps it fresh), by the transcript (which hides a card message that is not the card's current anchor), by every card in the transcript
// and by the pinned card of a focus. Nothing is persisted: the box owns the cards.
//
// Reads: `background:live-cards` on open, again on a `background.updated` hint that names the session, and on every `resync`. A late
// answer is dropped (the same rule as topics: an answer requested before the latest resync, one older than what was applied, or with an
// older revision). A box without the channel, or one that can't place the session, reads as "not supported": nothing is drawn.
//
// The store also says what a screen reader should hear: ONE sentence when a card's status text changed since the last answer it applied
// (`announcement`), and nothing for a check-in whose status is the same, a card seen for the first time or the first read.

import { useEffect, useSyncExternalStore } from "react";
import type { LiveCard, LiveCardsAnswer } from "../../shared/topicsWire";
import { ship } from "../log";
import { acceptAnswer } from "../topics/model";
import { indexCards, NO_CARDS, statusAnnouncement, type CardsById } from "./model";

export type LiveCardsEntry = {
  answer: LiveCardsAnswer | null;
  /** The cards by id (empty while unread or unsupported). A stable reference until a card changes. */
  byId: CardsById;
  /** The latest thing worth saying aloud; `seq` grows with each one so the same sentence twice is still two announcements. */
  announcement: { seq: number; text: string } | null;
};

const EMPTY: LiveCardsEntry = { answer: null, byId: NO_CARDS, announcement: null };

type Internals = { epoch: number; seq: number; appliedSeq: number; reading: boolean; dirty: boolean; watchers: number; said: number };

const entries = new Map<string, LiveCardsEntry>();
const internals = new Map<string, Internals>();
const subs = new Set<() => void>();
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
    i = { epoch: 0, seq: 0, appliedSeq: 0, reading: false, dirty: false, watchers: 0, said: 0 };
    internals.set(sessionId, i);
  }
  return i;
};

export const getLiveCardsEntry = (sessionId: string | null | undefined): LiveCardsEntry => (sessionId ? entries.get(sessionId) ?? EMPTY : EMPTY);

export function useLiveCardsEntry(sessionId: string | null | undefined): LiveCardsEntry {
  return useSyncExternalStore(subscribe, () => getLiveCardsEntry(sessionId));
}

/** A card by id from any session's answer (a card in the transcript knows only its id). */
export function findLiveCard(cardId: string): LiveCard | null {
  for (const e of entries.values()) {
    const c = e.byId.get(cardId);
    if (c) return c;
  }
  return null;
}

export function useLiveCardById(cardId: string): LiveCard | null {
  useSyncExternalStore(subscribe, () => version);
  return findLiveCard(cardId);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

type LiveCardsApi = { backgroundLiveCards?: (i: { sessionId: string }) => Promise<LiveCardsAnswer | null> };
const api = (): LiveCardsApi => ((typeof window !== "undefined" ? window.api : undefined) ?? {}) as LiveCardsApi;
const UNSUPPORTED: LiveCardsAnswer = { supported: false };

/** Read the session's cards now. A read in flight is not doubled: the hint is remembered and answered after it. */
export async function readLiveCards(sessionId: string): Promise<void> {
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
      const read = api().backgroundLiveCards;
      const got = read ? await read({ sessionId }) : null;
      const next = got ?? UNSUPPORTED;
      const held = getLiveCardsEntry(sessionId);
      if (!acceptAnswer(held.answer, next, asked, { epoch: st.epoch, appliedSeq: st.appliedSeq })) continue;
      st.appliedSeq = asked.seq;
      const cards = next.supported ? next.cards : [];
      let announcement = held.announcement;
      // the first applied answer only sets the baseline; after that a changed status is said once
      if (held.answer?.supported) {
        const said = cards.map((c) => statusAnnouncement(held.byId.get(c.id), c)).filter((t): t is string => t != null);
        if (said.length > 0) announcement = { seq: ++st.said, text: said.join(". ") };
      }
      entries.set(sessionId, { answer: next, byId: indexCards(cards), announcement });
      emit();
    } while (st.dirty);
  } catch (e) {
    // a read is not a user action: the chat keeps the cards it has, and the failure is in the log (not hidden)
    ship("warn", "live cards read failed", { sessionId, error: String((e as Error)?.message ?? e) });
  } finally {
    st.reading = false;
  }
}

// ---------------------------------------------------------------------------
// Hints and resync — one subscription for every watched session
// ---------------------------------------------------------------------------

let totalWatchers = 0;
let unsubHints: (() => void) | null = null;
let unsubResync: (() => void) | null = null;

function attachListeners(): void {
  const a = window.api as Partial<typeof window.api> | undefined;
  unsubHints =
    a?.onBackgroundUpdated?.((p) => {
      const ids = Array.isArray(p?.sessionIds) ? p.sessionIds : [];
      for (const id of ids) if (internals.get(id)?.watchers) void readLiveCards(id);
    }) ?? null;
  unsubResync =
    a?.onStreamEvent?.((ev) => {
      if (ev.sub !== "resync") return;
      for (const [id, st] of internals) {
        if (!st.watchers) continue;
        st.epoch++;
        void readLiveCards(id);
      }
    }) ?? null;
}

function detachListeners(): void {
  unsubHints?.();
  unsubResync?.();
  unsubHints = null;
  unsubResync = null;
}

/** Keep a session's cards fresh while a panel shows it: read now, and on every hint / resync. Returns the way to stop. */
export function watchLiveCards(sessionId: string): () => void {
  const st = inner(sessionId);
  st.watchers++;
  if (++totalWatchers === 1) attachListeners();
  void readLiveCards(sessionId);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    st.watchers = Math.max(0, st.watchers - 1);
    if (--totalWatchers === 0) detachListeners();
  };
}

/** Keep the session's cards fresh while `enabled`, without subscribing to them (the chat panel only keeps them; the transcript draws them). */
export function useWatchLiveCards(sessionId: string, enabled = true): void {
  useEffect(() => (enabled ? watchLiveCards(sessionId) : undefined), [enabled, sessionId]);
}

/** Watch the session's cards while `enabled` and return what is known. `{supported:false}` (or no answer) reads as no cards. */
export function useLiveCards(sessionId: string, enabled = true): LiveCardsEntry {
  useWatchLiveCards(sessionId, enabled);
  return useLiveCardsEntry(enabled ? sessionId : null);
}

/** Forget everything (tests). */
export function resetLiveCardsStore(): void {
  detachListeners();
  totalWatchers = 0;
  entries.clear();
  internals.clear();
  emit();
}
