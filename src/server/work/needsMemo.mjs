// One shared memo around the box's Needs-you read (`agentsEngine.needsYou()`), so the sidebar's RPC, the project summaries and the per-project counts
// of the status reads cost ONE computation per window instead of three. That read merges five sources and is the heaviest thing the status reads depend on.
//
// It is kept for `ttlMs` and dropped at once by `invalidate()`, which the box calls on every hint that says a question, a change or the tracker moved
// (`taskQuestion`, `agentChange`, `agentFleet`, and the tracker's own change hook), so an answer a person just gave is never read back from the memo.
// Concurrent callers share one read in flight; a read that failed is not kept.

export const NEEDS_MEMO_MS = 3000;
const INVALIDATING_KINDS = new Set(["taskQuestion", "agentChange", "agentFleet"]);

/** @param {{ read: () => Promise<object>, now?: () => number, ttlMs?: number }} deps */
export function createNeedsMemo({ read, now = Date.now, ttlMs = NEEDS_MEMO_MS }) {
  let kept = null; // { at, value }
  let inflight = null;
  let generation = 0;
  return {
    get() {
      if (kept && now() - kept.at < ttlMs) return Promise.resolve(kept.value);
      if (inflight) return inflight.promise;
      const mine = generation;
      const promise = (async () => {
        const value = await read();
        if (mine === generation) kept = { at: now(), value }; // (invalidated while it ran: it is an answer, but not one to keep)
        return value;
      })().finally(() => { if (inflight?.promise === promise) inflight = null; });
      inflight = { promise };
      return promise;
    },
    invalidate() { generation += 1; kept = null; inflight = null; },
    /** A bus event: drops the memo when it says what Needs you shows has moved. */
    observe(evt) { if (INVALIDATING_KINDS.has(evt?.kind)) this.invalidate(); },
  };
}
