// Agent awareness for auto-handoff: a one-line "you are at N of a B budget" note
// appended after the last message of a `context`-hook request.
// Spec: docs/superpowers/specs/2026-10-26-auto-handoff.md §4.4 (+ §15 generate marker).
//
// Gating (all must hold, else NO note): the session's policy is authoritative for
// THIS session (never the lastAny fallback), it carries a `handoff` block with
// mode ≠ off and measuredAt < 10 min old, the request is not a server `generate`
// call, and usage crossed 70% (once) or 90% (once) of the budget since it last
// sat below 50%. In `auto` mode, from 100% the note is firm and is said again at
// every further 10% (110, 120, …). The size is that of the latest finished step; the budget and mode are the cached
// policy's. In `auto` mode every note needs the server's say-so (`canHandoff`, computed from 70%): until that has arrived
// nothing is said, and it is asked for again. Threshold state lives in plugin memory per (sessionID, budget);
// an opencode restart forgets it (at most one repeat). Fail open: any throw → no note.

import type { Policy } from "./mask.ts";
import type { StepReading } from "./step-context.ts";

export const HANDOFF_GENERATE_MARKER = "<!-- manta-handoff-generate -->";
export const HANDOFF_MAX_AGE_MS = 10 * 60_000;
export const HANDOFF_FIRST_THRESHOLD = 0.7;
export const HANDOFF_SECOND_THRESHOLD = 0.9;
export const HANDOFF_RESET_BELOW = 0.5;
const MAX_TRACKED = 512;

export interface HandoffPolicy {
  contextTokens: number;
  budget: number;
  measuredAt: number;
  mode: "auto" | "suggest" | "off";
  /** Present from 70% of the budget. false: a subagent or routine run, never told to insist. */
  canHandoff?: boolean;
  /** A new session still in its cooldown: told nothing, or obeying would loop. */
  hold?: boolean;
}

/** `over`: the highest tenth of the budget (10 = 100%) the firm note was said at. */
type Said = { t70: boolean; t90: boolean; over?: number };

export interface HandoffNoteDeps {
  policies: {
    resolvePolicy(sessionID: string): { policy: Policy; authoritative: boolean };
    refreshIfAskedBefore?(sessionID: string, time: number): void;
  };
  /** The context size at the session's latest finished step, when the plugin has seen one. */
  latestStep?: (sessionID: string) => StepReading | null;
  now?: () => number;
  /** Which thresholds were already said (the real plugin keeps ONE for the opencode process). */
  state?: Map<string, Said>;
}

function textOf(message: any): string {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((p: any) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).join("\n");
}

function lastUserText(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return textOf(messages[i]);
  }
  return "";
}

export function renderHandoffNote(contextTokens: number, budget: number): string {
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  return (
    `Context: ${k(contextTokens)} of a ${k(budget)} working budget. When you reach a natural ` +
    "stopping point and intend to keep working, call `handoff` with action `handoff`; " +
    "if you're done, just finish."
  );
}

function renderFirmNote(contextTokens: number, budget: number): string {
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  return (
    `Context: ${k(contextTokens)} of a ${k(budget)} working budget. The working budget is used up: finish ` +
    "the step in hand, call `handoff` with action `handoff` now and end the turn; the work continues in the " +
    "new session. Otherwise this conversation will be compacted and detail lost."
  );
}

export function createHandoffNote(deps: HandoffNoteDeps) {
  const now = deps.now ?? (() => Date.now());
  const state = deps.state ?? new Map<string, Said>();

  /** Append the note to `event.messages` when due. Returns whether it did. Never throws. */
  return function maybeAppendHandoffNote(event: any): boolean {
    try {
      const messages = event?.messages;
      const sessionID: string = typeof event?.sessionID === "string" ? event.sessionID : "";
      if (!sessionID || !Array.isArray(messages)) return false;
      if (lastUserText(messages).includes(HANDOFF_GENERATE_MARKER)) return false;

      const { policy, authoritative } = deps.policies.resolvePolicy(sessionID);
      if (!authoritative) return false;
      const h = (policy as Policy & { handoff?: HandoffPolicy | null }).handoff;
      const step = deps.latestStep?.(sessionID) ?? null;
      if (!h || typeof h !== "object") {
        // no budget yet (the server had measured nothing when asked): ask again after each step
        if (step) deps.policies.refreshIfAskedBefore?.(sessionID, step.at);
        return false;
      }
      if (h.mode !== "auto" && h.mode !== "suggest") return false;
      const { budget } = h;
      const used = step?.tokens ?? h.contextTokens;
      const measuredAt = step?.at ?? h.measuredAt;
      if (![used, budget, measuredAt].every((n) => typeof n === "number" && Number.isFinite(n))) return false;
      if (budget <= 0 || used < 0) return false;
      if (now() - measuredAt >= HANDOFF_MAX_AGE_MS) return false;

      const key = `${sessionID}:${budget}`;
      const ratio = used / budget;
      const prev = state.get(key) ?? { t70: false, t90: false };
      if (ratio < HANDOFF_RESET_BELOW) {
        state.delete(key);
        return false;
      }
      const unasked = h.mode === "auto" && ratio >= HANDOFF_FIRST_THRESHOLD && typeof h.canHandoff !== "boolean";
      if (unasked || h.hold === true) {
        // the policy predates the first threshold, or holds a new session back: ask again after each step
        if (step) deps.policies.refreshIfAskedBefore?.(sessionID, step.at);
        return false;
      }
      const next: Said = { ...prev };
      const tenth = Math.floor((used * 10) / budget);
      const firm = h.mode === "auto" && h.canHandoff === true && tenth >= 10;
      if (firm) {
        if (tenth <= (prev.over ?? 0)) return false;
        next.over = tenth;
        next.t90 = true;
        next.t70 = true;
      } else if (ratio >= HANDOFF_SECOND_THRESHOLD && !prev.t90) {
        next.t90 = true;
        next.t70 = true; // a first sighting at ≥90% must not also fire the 70% note later
      } else if (ratio >= HANDOFF_FIRST_THRESHOLD && !prev.t70) {
        next.t70 = true;
      } else {
        return false;
      }

      messages.push({ role: "user", content: [{ type: "text", text: (firm ? renderFirmNote : renderHandoffNote)(used, budget) }], metadata: {} });
      state.delete(key); // re-insert so the oldest-first eviction below is LRU
      state.set(key, next);
      while (state.size > MAX_TRACKED) {
        const oldest = state.keys().next().value;
        if (oldest === undefined) break;
        state.delete(oldest);
      }
      return true;
    } catch {
      return false;
    }
  };
}
