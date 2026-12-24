// The status reads, the overview and the "last looked" write the screens call over /rpc (spec §6): the same on desktop, web and iOS.
//
// Errors are class 1 (BET-1460): a WorkError carries a safe sentence and a status that rpc sends as is; anything else is logged here and the client gets one fixed
// sentence. `work:project`, `work:activity` and `work:item` are not here (the feed's own part adds them).
import { raiseMark } from "./projectMark.mjs";

const UNAVAILABLE = "Couldn't load your projects. Try again";
export const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** A refusal with a safe human sentence (rpc sends `rpcStatus` and the message to the client as is). */
export class WorkError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = "WorkError"; this.code = code; this.rpcStatus = status; }
}

/**
 * @param {{ reads: ReturnType<typeof import('./statusReads.mjs').createStatusReads>, handle: { get: Function, run: Function }, versions: { bump: (project: string) => void },
 *   projects: () => Promise<Array<{ slug: string }>>, overview?: ReturnType<typeof import('./overview.mjs').createOverview>, now?: () => number } | null} work  null when not wired (tests): the channels then answer 503.
 */
export function buildWorkStatusHandlers(work, { warn = console.warn } = {}) {
  const channel = (name, fn) => async (input) => {
    if (!work) throw new WorkError("unavailable", UNAVAILABLE, 503);
    try { return await fn(work, input && typeof input === "object" ? input : {}); } catch (e) {
      if (e instanceof WorkError) throw e;
      warn(`[work] ${name} failed:`, e?.code ?? e?.message ?? e);
      throw new WorkError("unavailable", UNAVAILABLE, 503);
    }
  };
  return {
    "work:counts": channel("work:counts", (w) => w.reads.counts()),
    "work:home": channel("work:home", (w) => w.reads.home()),
    /** The lock screen card's state (iPhone app spec C6, overview.mjs). */
    "work:overview": channel("work:overview", async (w) => (await w.overview.read()).overview),
    /** `{ project, at }` → `{ lastLookedAt }`. Monotonic: an earlier time, or one more than 60 s ahead of the box, is ignored. */
    "work:looked": channel("work:looked", async (w, i) => {
      if (typeof i.project !== "string" || !SLUG_RE.test(i.project)) throw new WorkError("invalid_input", "Invalid project", 400);
      if (typeof i.at !== "number" || !Number.isFinite(i.at) || i.at <= 0) throw new WorkError("invalid_input", "Invalid time", 400);
      if (!(await w.projects()).some((p) => p.slug === i.project)) throw new WorkError("not_found", "Project not found", 404);
      const { lastLookedAt, moved } = raiseMark(w.handle, { project: i.project, at: Math.floor(i.at), now: (w.now ?? Date.now)() });
      if (moved) w.versions.bump(i.project);
      return { lastLookedAt };
    }),
  };
}
