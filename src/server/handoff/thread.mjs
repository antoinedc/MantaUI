// handoff/thread.mjs — which sessions form one conversation, and what its handoff is doing
// (docs/superpowers/specs/2026-12-25-handoff-one-conversation.md). PURE over the engine's state: no I/O.

import { missingHeadings } from "./text.mjs";

/** Earlier parts listed at most (the live one comes on top). */
export const MAX_EARLIER_PARTS = 50;

/**
 * A resolver over the state as it is now; build one per read, then ask it about as many sessions as needed.
 * Replacement links only (a branch is its own conversation). The window is moved to the new session before the link is
 * written, so a replacement that is starting counts as a link too: once its commit has begun, or when the new session
 * itself is asked about.
 */
export function createThreadResolver(state) {
  const bySucc = new Map();
  const byPred = new Map();
  for (const r of Object.values(state.records)) {
    if (r.state !== "starting" || r.how !== "clear" || !r.successorId) continue;
    bySucc.set(r.successorId, r);
    if (r.internal?.commit) byPred.set(r.fromSessionId, r);
  }
  return function resolve(sessionId) {
    const prev = (s) => {
      if (state.links[s]?.replaces) return state.links[s].replaces;
      const r = bySucc.get(s);
      return r && (s === sessionId || r.internal?.commit) ? r.fromSessionId : undefined;
    };
    const next = (s) => state.links[s]?.replacedBy ?? byPred.get(s)?.successorId;
    const seen = new Set([sessionId]);
    const walk = (step) => {
      const out = [];
      for (let s = step(sessionId); s && !seen.has(s); s = step(s)) {
        seen.add(s);
        out.push(s);
      }
      return out;
    };
    const all = [...walk(prev).reverse(), sessionId];
    all.push(...walk(next));
    return {
      threadId: all[0],
      liveSessionId: all[all.length - 1],
      parts: all.slice(-(MAX_EARLIER_PARTS + 1)).map((id) => ({ sessionId: id })),
      /** Every session of the chain, oldest first, uncut (what deleting the whole conversation deletes). */
      all,
    };
  };
}

/**
 * The handoff row of the conversation whose live session is `liveSessionId`, or null when there is nothing to show.
 * `willStart(record)`: the engine is producing / starting this record by itself right now.
 */
export function handoffRow(records, liveSessionId, { willStart = () => false } = {}) {
  let waiting = null;
  let settled = null; // the newest suggestion / failure
  for (const r of Object.values(records)) {
    if (r.fromSessionId !== liveSessionId && !(r.state === "starting" && r.successorId === liveSessionId)) continue;
    const plan = r.internal?.plan;
    const running =
      (r.state === "starting" && r.how === "clear") ||
      (r.state === "generating" && plan?.how === "clear") ||
      (r.state === "ready" && willStart(r));
    if (running) return { id: r.id, state: "running", paused: false };
    if (r.state === "requested" && (plan || r.trigger === "user" || r.trigger === "button")) waiting = r;
    else if ((r.state === "ready" || r.state === "failed") && !(settled && settled.createdAt >= r.createdAt)) settled = r;
  }
  if (waiting) return { id: waiting.id, state: "waiting", paused: false };
  if (!settled) return null;
  if (settled.state === "ready") return { id: settled.id, state: "suggested", paused: false };
  return { id: settled.id, state: "failed", paused: false, ...(settled.reason ? { reason: settled.reason } : {}) };
}

/** What `rec`'s handoff text is stored as on its successor's link: the message id, or null when the text is mixed into the user's own message. */
export const handoffMessageIdOf = (rec) => (rec.disposition === "send" && rec.messageId ? rec.messageId : null);

/**
 * How to find the message of `sessionId` that holds its handoff text: `{id}`, `{byHeadings: true}` (a successor whose
 * record was gone before the id was kept: its first message, when it reads as a handoff), or null.
 */
export function handoffMessageRule(state, sessionId) {
  const link = state.links[sessionId];
  if (link?.handoffMessageId !== undefined) return link.handoffMessageId ? { id: link.handoffMessageId } : null;
  const starting = Object.values(state.records).find((r) => r.state === "starting" && r.successorId === sessionId);
  if (starting) return handoffMessageIdOf(starting) ? { id: starting.messageId } : null;
  return link?.replaces || link?.branchedFrom ? { byHeadings: true } : null;
}

/**
 * Does `text` read as a handoff on its own? All the template headings, and nothing typed after it: the old
 * "carried-over context" put the user's message after a `---` line below the last heading, and such a message is shown
 * as it is.
 */
export function isHandoffText(text) {
  if (missingHeadings(text).length > 0) return false;
  const last = text.search(/^#{1,3}\s+open questions/im);
  return !/\n\n---\n\n(?!## )/.test(text.slice(Math.max(0, last)));
}

/** `projects` with `threadId` on every window that holds a conversation. */
export function stampThreadIds(projects, resolve) {
  return projects.map((p) => ({
    ...p,
    windows: (p.windows ?? []).map((w) => (w.opencodeSessionId ? { ...w, threadId: resolve(w.opencodeSessionId).threadId } : w)),
  }));
}
