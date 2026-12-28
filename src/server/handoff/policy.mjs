// handoff/policy.mjs — the pure decisions behind auto-handoff (spec §4):
// which entry point does what in which mode (§4.1), the context budget
// (§4.3), and whether a finished turn should start a handoff (§4.2).
// No I/O, no clock: every fact arrives as an argument.

export const HANDOFF_MODES = Object.freeze(["auto", "suggest", "off"]);
export const DEFAULT_HANDOFF_MODE = "suggest";

/** Anything unreadable falls back to the box default ("suggest"; it was "auto" until 2026-10-27). */
export function normalizeMode(value) {
  return HANDOFF_MODES.includes(value) ? value : DEFAULT_HANDOFF_MODE;
}

// ---- §4.1 entry points × mode ----------------------------------------------

export const TRIGGERS = Object.freeze(["user", "button", "agent", "auto"]);
export const ACTIONS = Object.freeze(["suggest", "handoff"]);

/**
 * PURE. What an entry point does in a mode.
 *   produce "none"  — nothing happens (automatic trigger, mode off)
 *   produce "card"  — a `ready` card the user acts on
 *   produce "start" — the server starts the handoff itself at the right moment:
 *                     a replacement with `disposition` "send", so the work
 *                     continues in the new session without the user having to
 *                     type anything (automatic turn end, or the agent asked).
 *                     "armed" (hold the handoff until the next message) is no
 *                     longer planned; the engine still honours old armed records.
 * `kind` is the record kind: "auto" when the server starts it, else "suggest".
 *
 * `unattended` (a manta-owned running job): nobody can click a card, so in auto
 * mode an agent `suggest` starts the handoff exactly like `handoff` does.
 *
 * @param {{ mode: string, trigger: string, action?: string, unattended?: boolean }} a
 * @returns {{ produce: "none"|"card"|"start", kind: "suggest"|"auto", how?: "clear", disposition?: "armed"|"send" }}
 */
export function entryPlan({ mode, trigger, action, unattended = false, start = false } = {}) {
  if (!TRIGGERS.includes(trigger)) throw new Error(`unknown trigger "${String(trigger)}"`);
  const m = normalizeMode(mode);
  if (trigger === "auto") {
    if (m === "off") return { produce: "none", kind: "suggest" };
    if (m === "suggest") return { produce: "card", kind: "suggest" };
    return { produce: "start", kind: "auto", how: "clear", disposition: "send" };
  }
  if (trigger === "agent") {
    if (!ACTIONS.includes(action)) throw new Error(`unknown action "${String(action)}"`);
    if (m === "auto" && (action === "handoff" || unattended === true)) return { produce: "start", kind: "auto", how: "clear", disposition: "send" };
    return { produce: "card", kind: "suggest" };
  }
  // `/handoff` and the "Hand off" button: an app that asks to `start` gets the handoff itself; an older one gets a card to review.
  if (start) return { produce: "start", kind: "auto", how: "clear", disposition: "send" };
  return { produce: "card", kind: "suggest" };
}

// ---- §4.3 budget -------------------------------------------------------------

export const WINDOW_FRACTION = 0.6;
/** From this much of the budget the plugin's note asks for a handoff, so it is told whether this session may (its 70% threshold). */
export const NOTE_FROM_FRACTION = 0.7;
/** How long a handoff may pause the composer, from its first pause: two writes of 120 s and 60 s to start. */
export const PAUSE_MAX_MS = 5 * 60_000;
export const COOLDOWN_MS = 30 * 60_000;
/** A new session is handed off inside its cooldown once it grew by this much of the budget since its first step. */
export const NEW_SESSION_GROWTH_FRACTION = 1 / 2;
/** A failed attempt is tried again inside its cooldown once the context grew by this much of the budget. */
export const RETRY_GROWTH_FRACTION = 1 / 6;

/**
 * PURE. A known window → 60% of it, whatever the model is called (it comes from opencode's own model list, else the
 * models.dev catalogue — the caller decides which). No known window → null: no budget, so no automatic trigger (a manual
 * handoff still works). Nothing is guessed from the model's name.
 * @param {{ contextLimit?: number|null }} a
 * @returns {number|null}
 */
export function handoffBudget({ contextLimit } = {}) {
  const win = typeof contextLimit === "number" && Number.isFinite(contextLimit) && contextLimit > 0 ? contextLimit : null;
  return win === null ? null : Math.floor(win * WINDOW_FRACTION);
}

// ---- a new session's cooldown ----------------------------------------------

/**
 * PURE. Is a session made by a handoff still too new to be replaced? Within the cooldown it is, unless it has grown by half
 * the budget since its first step (`startTokens`; null when not read: it holds).
 * @param {{ contextTokens: number, budget: number, now: number, successorCreatedAt?: number|null, cooldownMs?: number, startTokens?: number|null }} a
 */
export function heldByNewSessionCooldown({ contextTokens, budget, now, successorCreatedAt = null, cooldownMs = COOLDOWN_MS, startTokens = null }) {
  if (typeof successorCreatedAt !== "number" || now - successorCreatedAt >= cooldownMs) return false;
  return !(typeof startTokens === "number" && contextTokens - startTokens >= budget * NEW_SESSION_GROWTH_FRACTION);
}

// ---- §4.2 automatic trigger --------------------------------------------------

/**
 * PURE. Should a turn that just ended start an automatic handoff?
 * `reason` names the first failing condition (it is what the log line reads).
 * @param {{ mode: string, turnSucceeded: boolean, contextTokens: number|null, budget: number|null, now: number, successorCreatedAt?: number|null, cooldownMs?: number, startTokens?: number|null }} a
 *   `startTokens`: the context of a new session's first step (null when not read: its cooldown holds).
 * @returns {{ fire: boolean, reason: string }}
 */
export function decideAutoTrigger({ mode, turnSucceeded, contextTokens, budget, now, successorCreatedAt = null, cooldownMs = COOLDOWN_MS, startTokens = null } = {}) {
  if (normalizeMode(mode) === "off") return { fire: false, reason: "mode-off" };
  if (turnSucceeded !== true) return { fire: false, reason: "turn-not-successful" };
  if (typeof budget !== "number" || !(budget > 0)) return { fire: false, reason: "no-budget" };
  if (typeof contextTokens !== "number" || !Number.isFinite(contextTokens)) return { fire: false, reason: "no-measurement" };
  if (!(contextTokens > budget)) return { fire: false, reason: "under-budget" };
  if (heldByNewSessionCooldown({ contextTokens, budget, now, successorCreatedAt, cooldownMs, startTokens })) return { fire: false, reason: "cooldown" };
  return { fire: true, reason: "over-budget" };
}

// ---- cold-cache handoff: who writes the text (spec B1) -------------------------

/** Tunables (spec: not research results — revisit once the decision log has data). */
export const CONDENSE_MIN_TOKENS = 32_000;
export const WARM_MARGIN_MS = 30_000;

/**
 * PURE. Choose the writer of a server-written handoff. First match wins; the
 * decision is final (a prompt that doesn't fit fails visibly, it never switches).
 *   forced        → that writer (Rewrite → "session"; a retry of a condensed attempt → "condensed")
 *   a send        → session  (the new session starts on it at once; never a cheap guess)
 *   no size       → session
 *   small         → session
 *   warm cache    → session  (cache reads are cheap)
 *   no summary    → session
 *   otherwise     → condensed (cold)
 * An unknown idle time counts as warm: the conservative, pre-existing behaviour.
 *
 * @param {{ disposition?: string|null, contextTokens?: number|null, idleMs?: number|null, cacheTtlMs: number, summaryModel?: any, forced?: "session"|"condensed"|null }} a
 * @returns {{ writer: "session"|"condensed", reason: string }}
 */
export function chooseWriter({ disposition, contextTokens, idleMs, cacheTtlMs, summaryModel, forced } = {}) {
  if (forced === "session" || forced === "condensed") return { writer: forced, reason: "forced" };
  if (disposition === "send") return { writer: "session", reason: "unseen-send" };
  if (typeof contextTokens !== "number" || !Number.isFinite(contextTokens)) return { writer: "session", reason: "no-measurement" };
  if (contextTokens < CONDENSE_MIN_TOKENS) return { writer: "session", reason: "small" };
  if (!(typeof idleMs === "number" && Number.isFinite(idleMs) && idleMs >= cacheTtlMs - WARM_MARGIN_MS)) return { writer: "session", reason: "warm" };
  if (!summaryModel) return { writer: "session", reason: "no-summary-model" };
  return { writer: "condensed", reason: "cold" };
}

/** What a Rewrite (a full-history generation on the session's own model) is expected to produce, for the estimate. */
export const REWRITE_OUTPUT_TOKENS = 2_000;

/**
 * PURE. The estimated list-price cost of a Rewrite: the whole context written to
 * a cold cache plus a ~2 000-token reply. `rates` = priceForPrompt(...) of the
 * session model's list price; null when unpriced or when the result isn't finite.
 * @param {{ rates: { output: number, cacheWrite: number, cacheWrite1h?: number }|null, oneHour: boolean, estTokens: number }} a
 * @returns {number|null}
 */
export function estimateRewriteCostUsd({ rates, oneHour, estTokens }) {
  if (!rates) return null;
  const writeRate = oneHour ? rates.cacheWrite1h : rates.cacheWrite;
  const usd = (writeRate * estTokens + rates.output * REWRITE_OUTPUT_TOKENS) / 1e6;
  return Number.isFinite(usd) ? usd : null;
}
