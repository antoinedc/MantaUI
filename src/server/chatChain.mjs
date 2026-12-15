// The sessions that count as ONE chat when the box decides whether a conversation may act on a task another session started: the handoff chain of
// the session (every part of a continued conversation) plus the project chat it belongs to (a lead chat that was cleared keeps working on what it
// started). A session that is part of neither is its own chain. Another chat of the same project, a topic's old source session and a task's own
// session are NOT in it, so a task of another chat stays protected.
//
// `handoff.chainOf(sid)` and `topics.lineageOf(sid)` are the engines' own reads; `topics` may not be built yet (a box that is still starting).

/** @param {string} sid @param {{ handoff: { chainOf(sid: string): string[] }, topics?: { lineageOf(sid: string): string[] } | null }} sources @returns {string[]} */
export function chatChainOf(sid, { handoff, topics = null }) {
  return [...new Set([sid, ...handoff.chainOf(sid), ...(topics?.lineageOf?.(sid) ?? [])])];
}
