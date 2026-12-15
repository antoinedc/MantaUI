// The sessions that count as ONE chat when the box decides whether a conversation may act on a task another session started: the handoff chain of
// the session (every part of a continued conversation) plus the project chat it belongs to (a lead chat that was cleared keeps working on what it
// started). A session that is part of neither is its own chain. Another chat of the same project, a topic's old source session and a task's own
// session are NOT in it, so a task of another chat stays protected.
//
// `handoff.chainOf(sid)` is the handoff engine's own read. `topics` is the box's topics engine as `topicsEngineRef.current` holds it (the object
// `createTopicsEngine` returns); the project chat's lineage is read from its `.live.lineageOf(sid)`. It may not be built yet (a box that is still
// starting): then only the handoff chain counts. A built engine WITHOUT `live.lineageOf` is a wiring mistake and throws, never a quiet fallback
// to the handoff chain alone.

/** @param {string} sid @param {{ handoff: { chainOf(sid: string): string[] }, topics?: { live: { lineageOf(sid: string): string[] } } | null }} sources @returns {string[]} */
export function chatChainOf(sid, { handoff, topics = null }) {
  if (topics && typeof topics.live?.lineageOf !== "function") throw new Error("chatChainOf: the topics engine has no live.lineageOf (the wrong object was passed)");
  return [...new Set([sid, ...handoff.chainOf(sid), ...(topics ? topics.live.lineageOf(sid) : [])])];
}
