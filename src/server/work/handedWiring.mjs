// How the box builds what can be done about a failed task a conversation handed over (`handedActions.mjs`): the readers behind its seams, each given by `index.mjs` (the job store, the opencode session reader,
// the disk, git, the request delivery), and the list of standing failures it judges, which is the request store's own (an index range, `feedSql.mjs` `handedCandidates`). Kept apart from `feedWiring.mjs`,
// which the feed's A9.3 test keeps free of every store reader: the feed is handed the result and asks it only for verdicts already made.
import { createHandedActions } from "./handedActions.mjs";
import { FAILED_WINDOW_MS } from "./failureRule.mjs";
import { SQL } from "./feedSql.mjs";

/**
 * @param {object} deps
 * @param {{ all: Function }} deps.handle  the request store's `trackerHandle()`
 * @param {{ loadRecordsStrict: () => Promise<object[]>|object[], continueJob: Function }} deps.delegate
 * @param {(sessionId: string) => Promise<{ state?: string, session?: { directory?: string } }>} deps.readSession  `oc.readSession`
 * @param {(path: string) => boolean} deps.pathExists
 * @param {(a: string, b: string) => boolean} deps.samePath
 * @param {(directory: string) => Promise<string|null>} deps.branchOf
 * @param {{ canRedispatch: Function, redispatch: Function }} deps.delivery
 * @param {(projects: string[]) => void} deps.touch  moves the projects' versions (their feeds are read again)
 */
export function createBoxHandedActions({ handle, delegate, readSession, pathExists, samePath, branchOf, delivery, touch, now = Date.now, warn = console.warn }) {
  return createHandedActions({
    jobOf: async (jobId) => ((await delegate.loadRecordsStrict()) ?? []).find((j) => j.id === jobId) ?? null,
    readSession: async (sessionId) => {
      const read = await readSession(sessionId);
      return { state: read?.state ?? "unknown", directory: read?.session?.directory };
    },
    pathExists, samePath, branchOf,
    continueJob: (id, input) => delegate.continueJob(id, input),
    canRedispatch: (jobId) => delivery.canRedispatch(jobId),
    redispatch: (a) => delivery.redispatch(a),
    candidates: () => handle.all(SQL.handedCandidates, now() - FAILED_WINDOW_MS).map((r) => ({ jobId: r.job_id, project: r.project })),
    onChange: touch,
    warn,
  });
}
