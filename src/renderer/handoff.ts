// ===== Auto-handoff — pure logic (spec 2026-10-26-auto-handoff.md) =====
//
// Everything the handoff UI decides, with no React and no I/O: the row at the end
// of the thread and its words, whether a bus event switches the pane and the
// "Previous sessions" list. The components in HandoffParts.tsx and the glue in
// hooks/useHandoffPanel.ts only wire these to the DOM / the box, so each rule has
// one tested home (the same split chatUtils.ts uses).

import type { HandoffEventPayload, HandoffMode, HandoffRecord, SessionThread } from "../shared/api";
import type { OpencodePart } from "../shared/types";

// ---------------------------------------------------------------------------
// The agent's `handoff` tool call
// ---------------------------------------------------------------------------

const HANDOFF_TOOL_RE = /^(?:manta[_-])?handoff$/i;

/** A transcript part is the agent-path `handoff` tool call. */
export function isHandoffToolPart(part: OpencodePart): boolean {
  if (part.type !== "tool") return false;
  return HANDOFF_TOOL_RE.test(String((part as Record<string, unknown>).tool ?? ""));
}

// ---------------------------------------------------------------------------
// The row at the end of the thread (spec 2026-12-25-handoff-one-conversation.md §4)
// ---------------------------------------------------------------------------

/** What the row shows. On a box with `handoff-run-1` it is the box's own `thread:get` answer. */
export type HandoffRowState = NonNullable<SessionThread["handoff"]>;

/**
 * An older box's row (§8), from the session's handoff records: it never says `waiting` and never pauses. A record whose
 * text is still being written shows nothing.
 */
export function recordRow(records: readonly HandoffRecord[], sessionId: string): HandoffRowState | null {
  const mine = records.filter((r) => r.fromSessionId === sessionId);
  if (mine.length === 0) return null;
  const newest = mine.reduce((a, b) => (b.createdAt >= a.createdAt ? b : a));
  const row = { id: newest.id, paused: false };
  if (newest.state === "ready") return { ...row, state: "suggested" };
  if (newest.state === "starting") return { ...row, state: "running" };
  if (newest.state === "failed") return { ...row, state: "failed", ...(newest.reason ? { reason: newest.reason } : {}) };
  return null;
}

export const PAUSED_WHY = "You can write again in a moment.";
// The box's own refusal words, for what must still wait while the composer doesn't.
export const HANDING_OFF_NOW = "A handoff is starting — try again in a moment.";
export const PAUSED_WHY_DRAFT = "Your draft is kept. You can write again in a moment.";

/** `: <reason>.` for "Couldn’t hand off…", with one full stop whatever the box's reason ends with. */
export function failedReason(reason: string | undefined): string {
  const r = (reason ?? "").trim().replace(/[.\s]+$/, "");
  return r ? `: ${r}.` : ".";
}

export const failedSentence = (reason: string | undefined) => `Couldn’t hand off${failedReason(reason)} You can keep writing.`;

/**
 * What a screen reader is told when the row changes: the start, the end and a failure. null: nothing new to say (the
 * same state, so a keystroke while paused repeats nothing). `pauses`: false on a box that keeps what is sent meanwhile,
 * so there is no "write again" to say.
 */
export function handoffAnnouncement(
  was: HandoffRowState["state"] | null,
  row: HandoffRowState | null,
  hasDraft: boolean,
  pauses = true,
): string | null {
  if ((row?.state ?? null) === was) return null;
  if (row?.state === "running") return row.paused ? `Handing off. ${hasDraft ? PAUSED_WHY_DRAFT : PAUSED_WHY}` : "Handing off.";
  if (row?.state === "failed") return failedSentence(row.reason);
  if (was === "running" && !row) return pauses ? "Handoff done. You can write again." : "Handoff done.";
  return "";
}

// ---------------------------------------------------------------------------
// Client reconciliation (§6.4)
// ---------------------------------------------------------------------------

/**
 * Does this bus event move the pane showing `displayedSessionId`? A committed
 * REPLACEMENT does, for any client showing the predecessor. A BRANCH never does
 * from an event — only the initiating client switches, and it learns that from
 * its own start call.
 */
export function shouldSwitchPane(
  displayedSessionId: string,
  ev: Pick<HandoffEventPayload, "fromSessionId" | "successorId" | "state" | "how">,
): boolean {
  return (
    ev.state === "committed" &&
    ev.how === "clear" &&
    !!ev.successorId &&
    ev.fromSessionId === displayedSessionId
  );
}

/** A record, as the bus event that would have announced it. */
export function eventOfRecord(r: HandoffRecord): HandoffEventPayload {
  return {
    id: r.id,
    fromSessionId: r.fromSessionId,
    successorId: r.successorId,
    state: r.state,
    how: r.how,
    disposition: r.disposition,
  };
}

// ---------------------------------------------------------------------------
// Mode control (§9)
// ---------------------------------------------------------------------------

export const HANDOFF_MODES: readonly HandoffMode[] = ["auto", "suggest", "off"];

/** The box default is "suggest": anything unparseable or absent (an older box) means that. */
export function normalizeHandoffMode(v: unknown): HandoffMode {
  return v === "suggest" || v === "off" || v === "auto" ? v : "suggest";
}

/** Click cycles auto → suggest → off → auto. */
export function nextHandoffMode(mode: HandoffMode): HandoffMode {
  return HANDOFF_MODES[(HANDOFF_MODES.indexOf(mode) + 1) % HANDOFF_MODES.length];
}

export function describeHandoffMode(mode: HandoffMode): string {
  switch (mode) {
    case "auto":
      return "Handoff: auto — this conversation hands off to a fresh session on its own when it gets long. Applies to this conversation only. Click to switch to suggest.";
    case "suggest":
      return "Handoff: suggest — when this conversation gets long it suggests a handoff for you to start. Applies to this conversation only. Click to switch to off.";
    case "off":
      return "Handoff: off — nothing is automatic in this conversation; /handoff still works. Applies to this conversation only. Click to switch to auto.";
  }
}

// ---------------------------------------------------------------------------
// Errors (§11: 409 already_started / busy, 422 not_ready, 404 expired)
// ---------------------------------------------------------------------------

/** User-facing wording for a failed handoff rpc. The box's codes arrive as the error message. */
export function describeHandoffError(e: unknown): string {
  const raw = String((e as Error)?.message ?? e ?? "");
  if (/already_started/i.test(raw)) return "This handoff was already started.";
  if (/\bbusy\b/i.test(raw)) return "The session is busy — wait for it to finish, then try again.";
  if (/not_ready/i.test(raw)) return "This handoff isn't ready yet.";
  if (/expired|not.?found|\b404\b/i.test(raw)) return "This handoff has expired.";
  if (raw.trim() === "dismissed") return "Handoff suggestions were dismissed in this conversation.";
  return raw || "Something went wrong.";
}

// ---------------------------------------------------------------------------
// Previous sessions (§9)
// ---------------------------------------------------------------------------

export interface PreviousSessionEntry {
  id: string;
  /** "previous" = a replaced predecessor; "branched-from" = the session this one was branched off. */
  kind: "previous" | "branched-from";
  /** When the handoff happened — the list is newest first. */
  at: number;
  title: string | null;
}

export function previousEntryLabel(e: PreviousSessionEntry): string {
  const name = e.title || "Untitled session";
  return e.kind === "branched-from" ? `Branched from ${name}` : name;
}

/**
 * The "Previous sessions" list: the replacement chain walked backwards from the
 * displayed session, plus where it was branched from, newest first. `links` is
 * each hop's `replaces`/`branchedFrom` plus when that handoff ran.
 */
export function buildPreviousEntries(
  hops: ReadonlyArray<{ id: string; kind: PreviousSessionEntry["kind"]; at: number }>,
  titles: Readonly<Record<string, string | undefined>>,
): PreviousSessionEntry[] {
  const seen = new Set<string>();
  const out: PreviousSessionEntry[] = [];
  for (const h of hops) {
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    out.push({ id: h.id, kind: h.kind, at: h.at, title: titles[h.id]?.trim() || null });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** What a continued conversation's "Earlier part" fold shows: the part before the handoff, its summary, and any parts older still. */
export interface EarlierPartView {
  /** The part this conversation continued from (the newest earlier part). */
  nearest: PreviousSessionEntry;
  /** Parts older than that, newest first (a conversation handed off more than once). */
  older: PreviousSessionEntry[];
  /** The handoff summary that was carried over ("" when the box kept none). */
  summary: string;
  /** When the handoff happened. */
  at: number;
}

/**
 * The fold at the top of a continued conversation: built from the "Previous sessions" chain (replacements only — a branch is not an
 * earlier part) and the committed handoff record that created this session. null for a conversation that was never continued.
 */
export function earlierPartOf(
  previous: ReadonlyArray<PreviousSessionEntry>,
  creating: Pick<HandoffRecord, "text" | "how" | "createdAt"> | null,
): EarlierPartView | null {
  const parts = previous.filter((p) => p.kind === "previous");
  if (parts.length === 0) return null;
  const summary = creating?.how === "clear" && typeof creating.text === "string" ? creating.text.trim() : "";
  return { nearest: parts[0], older: parts.slice(1), summary, at: parts[0].at };
}

/** The committed record that created `sessionId` (as replacement successor or branch). */
export function creatingRecord(records: readonly HandoffRecord[], sessionId: string): HandoffRecord | null {
  const mine = records.filter((r) => r.successorId === sessionId && r.state === "committed");
  if (mine.length === 0) return null;
  return mine.reduce((a, b) => (b.createdAt >= a.createdAt ? b : a));
}
