// Prompt-cache TTL policy: which Anthropic cache lifetime a session's requests ask for.
//
//   The user chose a TTL in Settings (stored `cacheTtl` "5m" | "1h")  → that, everywhere (as before).
//   The user never chose (stored `cacheTtl` absent)                    → per kind of session:
//       a CONVERSATION (no parent session, not Manta-internal) ........ "1h"
//       everything else (jobs, subagents, routine runs, one-shots) .... "5m"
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

/**
 * The TTL label ("5m" | "1h") a session's requests carry.
 * @param {{ chosen?: "5m"|"1h"|null, conversation?: boolean|null }} a
 *   `chosen`: the user's explicit choice; `conversation`: true / false, or null when not known yet (read as "5m").
 */
export function effectiveCacheTtl({ chosen = null, conversation = null } = {}) {
  if (chosen === "5m" || chosen === "1h") return chosen;
  return conversation === true ? "1h" : "5m";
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
