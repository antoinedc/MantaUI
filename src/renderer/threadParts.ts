// ===== One conversation across several sessions — pure rules =====
//
// docs/superpowers/specs/2026-12-25-handoff-one-conversation.md §2, §3. A handoff continues a conversation in a new
// session. The box says which sessions form it; this module holds the few rules the app owns: which panel a window
// belongs to, how a tail refetch joins what is already on screen, and what is drawn between two parts.

import type { OpencodeMessage, Project } from "../shared/types";

/** One earlier part of the conversation, as loaded. `gone`: its session was deleted, so it has no messages. */
export interface ThreadPart {
  sessionId: string;
  messages: OpencodeMessage[];
  /** The whole part is loaded, not just its tail. */
  complete: boolean;
  gone?: boolean;
}

/** A read that says the session is gone (the box relays OpenCode's 404). */
export function isGoneSessionError(e: unknown): boolean {
  return /listMessages 404\b|SessionNotFound/.test(String((e as Error)?.message ?? e));
}

/**
 * The refetched tail of the live part, joined to what is already loaded: once earlier parts are shown above it, a
 * tail that slid forward must not leave a gap. null when the two don't overlap (read the whole part instead).
 */
export function joinTail(prev: OpencodeMessage[] | null, tail: OpencodeMessage[], limit: number): OpencodeMessage[] | null {
  if (!prev || tail.length < limit) return tail;
  const at = prev.findIndex((m) => m.info.id === tail[0]?.info.id);
  if (at < 0) return null;
  return at === 0 ? tail : [...prev.slice(0, at), ...tail];
}

// ---------------------------------------------------------------------------
// Panels
// ---------------------------------------------------------------------------

/** What a session was last filed under: its panel's key and the conversation it belongs to. */
export type ConversationMemory = Map<string, { key: string; thread: string; slot: string }>;

/**
 * The panel key of every window's session. A panel belongs to the conversation, not to the session: the key stays
 * when a handoff moves a window to a new session. `aliases` (successor → predecessor) covers a box that sends no
 * `threadId`. A session keeps the key it first got, so a later list can't rebuild its panel.
 */
export function conversationKeys(
  projects: ReadonlyArray<Project>,
  aliases: ReadonlyMap<string, string>,
  memory: ConversationMemory,
): Map<string, string> {
  const windows = projects.flatMap((p) =>
    p.windows.flatMap((w) =>
      w.opencodeSessionId ? [{ sid: w.opencodeSessionId, threadId: w.threadId, slot: `${p.tmuxSession}:${w.index}` }] : [],
    ),
  );
  const threadOf = (sid: string, threadId: string | undefined): string => {
    if (threadId) return threadId;
    let at = sid;
    for (const seen = new Set<string>(); aliases.has(at) && !seen.has(at); ) {
      seen.add(at);
      at = aliases.get(at)!;
    }
    return memory.get(at)?.thread ?? at;
  };
  const wanted = windows.map((w) => {
    const thread = threadOf(w.sid, w.threadId);
    const known = memory.get(w.sid)?.key ?? [...memory.values()].find((m) => m.thread === thread && m.slot === w.slot)?.key;
    return { ...w, thread, key: known ?? thread };
  });
  // Two windows of one conversation (an earlier part opened in its own window): the window the panel was in keeps it.
  const owner = new Map<string, (typeof wanted)[number]>();
  const rank = (w: (typeof wanted)[number]) => (memory.get(w.sid)?.key === w.key ? 2 : 0) + (w.sid !== w.thread ? 1 : 0);
  for (const w of wanted) {
    const cur = owner.get(w.key);
    if (!cur || rank(w) > rank(cur)) owner.set(w.key, w);
  }
  const out = new Map<string, string>();
  for (const w of wanted) {
    const key = owner.get(w.key) === w ? w.key : `part:${w.sid}`;
    out.set(w.sid, key);
    memory.set(w.sid, { key, thread: w.thread, slot: w.slot });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

export type ThreadMark = "handoff" | "gone";

/**
 * What is drawn between parts, keyed by the message it goes above (`tail`: nothing follows it yet). A part that
 * starts with its marked handoff message needs no line: that message is the row. One that doesn't gets a plain
 * "Handoff" row, and a deleted part leaves the "was deleted" line in its place.
 */
export function threadMarks(
  parts: ReadonlyArray<{ messages: ReadonlyArray<OpencodeMessage>; gone?: boolean }>,
  drawn: (m: OpencodeMessage) => boolean = () => true,
): { before: Map<string, ThreadMark[]>; tail: ThreadMark[] } {
  const before = new Map<string, ThreadMark[]>();
  let pending: ThreadMark[] = [];
  parts.forEach((part, i) => {
    if (part.gone) {
      pending.push("gone");
      return;
    }
    if (part.messages.length === 0) return;
    if (i > 0 && !part.messages[0].view?.handoff) pending.push("handoff");
    const anchor = part.messages.find(drawn);
    if (!anchor || pending.length === 0) return;
    before.set(anchor.info.id, pending);
    pending = [];
  });
  return { before, tail: pending };
}

/**
 * How far rows were prepended since `prev` — what Virtuoso's `firstItemIndex` must drop by to keep the reader's
 * place. Measured on a row that was there before (not on a length difference: a tool run starting in an older
 * message can absorb rows that were visible).
 */
export function prependedCount(prev: ReadonlyArray<string>, next: ReadonlyArray<string>): number {
  if (prev.length === 0) return 0;
  const at = new Map(next.map((id, i) => [id, i]));
  for (let i = 0; i < prev.length; i++) {
    const j = at.get(prev[i]);
    if (j !== undefined) return Math.max(0, j - i);
  }
  return 0;
}
