// Prompt-cache TTL policy: which Anthropic cache lifetime a session's requests ask for.
//
//   The user chose a TTL in Settings (stored `cacheTtl` "5m" | "1h")  → that, everywhere (as before).
//   The user never chose (stored `cacheTtl` absent)                    → per kind of session:
//       a CONVERSATION (no parent session, not Manta-internal) ........ "1h"
//       everything else (jobs, subagents, routine runs, one-shots) .... "5m", and "1h" once the session has paused: two of
//                                                                        its request starts more than 5 minutes apart
//
// Why: a conversation pauses (5-60 min) and then rewrites its whole history on a cold cache; background work makes
// requests seconds apart, so the 1-hour write (2x) only costs it. Spec docs/specs/token-optimisation.md, Brief R1.
//
// This is the SERVER's copy of the rule, used to predict when a session's cache goes cold (the context pill's
// stale-cache warning). The request side lives in the manta-claude-max plugin
// (docs/opencode-plugins-v2/manta-claude-max/lib/cachePolicy.ts), which is copied to the box on its own and cannot
// import from here: keep the two in step.

/** Agents opencode runs its own housekeeping sessions on (mirrors INTERNAL_AGENTS in internalSessionMarker.mjs). */
const INTERNAL_AGENTS = new Set(["title", "compaction", "summary"]);

/** The TTL the user explicitly chose, or null when they never did (stored value absent / anything else). */
export function explicitCacheTtl(config) {
  const v = config?.cacheTtl;
  return v === "5m" || v === "1h" ? v : null;
}

/**
 * Is this session record an interactive conversation: no parent session and not marked internal
 * (`metadata.manta.internal`, which routine runs and one-shots carry)? `session` is the mapped record from
 * `GET /api/session/{id}`. Null/garbage → false.
 */
export function isConversationSession(session) {
  if (!session || typeof session !== "object") return false;
  const parent = session.parentID ?? session.parentId;
  if (typeof parent === "string" && parent.length > 0) return false;
  if (session.metadata?.manta?.internal === true) return false;
  if (typeof session.agent === "string" && INTERNAL_AGENTS.has(session.agent)) return false;
  return true;
}

/** More than this between two request starts of one session means its 5-minute cache expired (the plugin's PAUSE_SWITCH_MS). */
export const PAUSE_SWITCH_MS = 5 * 60_000;

/** Is `at` (a request start, epoch ms) more than 5 minutes after the session's previous request start? No previous start → false. */
export function isPauseGap(previousStart, at) {
  if (!Number.isFinite(previousStart) || !Number.isFinite(at)) return false;
  return at - previousStart > PAUSE_SWITCH_MS;
}

/**
 * Has a session paused, judged from its transcript: a gap of more than 5 minutes between the creation times of two consecutive
 * assistant messages (in OpenCode V2 each model request is its own assistant message). `messages` = `[{info:{role,time:{created}}}]`.
 */
export function sessionHasPaused(messages) {
  if (!Array.isArray(messages)) return false;
  const starts = [];
  for (const m of messages) {
    const created = m?.info?.role === "assistant" ? m.info.time?.created : null;
    if (Number.isFinite(created)) starts.push(created);
  }
  starts.sort((a, b) => a - b);
  for (let i = 1; i < starts.length; i++) if (isPauseGap(starts[i - 1], starts[i])) return true;
  return false;
}

/**
 * The TTL label ("5m" | "1h") a session's requests carry.
 * @param {{ chosen?: "5m"|"1h"|null, conversation?: boolean|null, paused?: boolean }} a
 *   `chosen`: the user's explicit choice; `conversation`: true / false, or null when not known yet (read as "5m");
 *   `paused`: the session has had a gap of more than 5 minutes between two request starts (a background session then carries 1h).
 */
export function effectiveCacheTtl({ chosen = null, conversation = null, paused = false } = {}) {
  if (chosen === "5m" || chosen === "1h") return chosen;
  if (conversation === true) return "1h";
  return conversation === false && paused ? "1h" : "5m";
}

/**
 * Is session `sessionId` a conversation? true / false, or null when it could not be read (the caller then treats it as
 * "not known yet", never as either answer). `readSession` is `oc.readSession` (`{state:"found", session}` | missing | unknown).
 */
export async function conversationKindOf(readSession, sessionId) {
  try {
    const r = await readSession(sessionId);
    return r?.state === "found" ? isConversationSession(r.session) : null;
  } catch {
    return null;
  }
}
