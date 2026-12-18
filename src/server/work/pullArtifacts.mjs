// PR artifacts (spec 2026-12-18-work-modes-backend.md §2.3, third row): a run that ends with commits on its own branch, while a pull request is open
// for that branch, records one `link` artifact for it.
//
//   onRunEnded(job)  right after a run ends: one forge question for that run's branch.
//   catchUp()        every 10 minutes: the runs that ended in the last 24 h with commits and no PR artifact yet. A PR opened after the run ended (a person
//                    clicks Create PR) is found here. At most `CATCH_UP_MAX_BRANCHES` branches are asked about per pass, the forge's rate limit ends the pass,
//                    and a branch is asked about at most once per `REASK_MS`.
//
// Never twice: the artifact's key is `pr:<repo>#<number>` (idempotent in the book), and a run that already has a PR artifact is not asked about again.
// Only a PR that is open (a draft counts: a background job opens at most a draft) is recorded; one that is closed or merged later changes nothing.
// A forge or store failure is the writer's, not the run's: it is thrown to the caller (logged there) and the catch-up pass covers it.
//
// THE SEAMS. `runs.producerOf(sessionId)` (W2's run lookup) says which project, item, request, agent and model the run's session belongs to; `endedRuns`
// is where the catch-up pass reads the recent runs from: today the delegate engine's records, and W1's `item_run` table (status ended, branch, code
// version) when it lands. Nothing here reads a job store itself.
import { ForgeRateLimitedError } from "../forge/index.mjs";
import { forUserOf } from "./artifactRecorder.mjs";

export const CATCH_UP_WINDOW_MS = 24 * 3600 * 1000;
export const CATCH_UP_MAX_BRANCHES = 20;
export const CATCH_UP_EVERY_MS = 10 * 60_000;
/** A branch with no PR yet is asked about again no sooner than this (a branch that never gets a PR would cost a forge call every pass for 24 h). */
export const REASK_MS = 30 * 60_000;
export const SOURCE = "pull-request";

/**
 * The one forge question: the open pull request (merge request) whose head is `branch`, in the repository `directory` is a checkout of.
 * `{ ok: true, repo, pr }` (`pr` null when there is none), `{ ok: false, reason }` (no remote, no forge, not connected) or `{ rateLimited: true }`.
 * @param {{ resolveRepoTarget: (t: { remoteUrl: string }) => Promise<any>, remoteOf: (cwd: string) => Promise<string|null> }} deps
 */
export function createOpenPullFinder({ resolveRepoTarget, remoteOf }) {
  return async function findOpenPull({ directory, branch }) {
    const remote = await remoteOf(directory);
    if (!remote) return { ok: false, reason: "no_remote" };
    const ctx = await resolveRepoTarget({ remoteUrl: remote });
    if (ctx.error) return { ok: false, reason: ctx.error };
    try {
      const { data } = await ctx.adapter.listPullRequests(ctx.repo, { state: "open", head: branch, fresh: true });
      const pr = (Array.isArray(data) ? data : []).find((p) => p.headRef === branch) ?? null;
      return { ok: true, repo: ctx.repoKey, pr: pr && { number: pr.number, title: pr.title, url: pr.url, state: pr.state } };
    } catch (e) {
      if (e instanceof ForgeRateLimitedError) return { rateLimited: true };
      throw e;
    }
  };
}

/** A run that ended leaving commits on its own branch: it has a branch and a head that isn't the commit it started from. */
export const leftCommits = (run) => !!run?.branch && !!run.endHead && run.endHead !== run.baseSha;

/** A finished delegate record → the facts a PR artifact needs. */
export const runOfJob = (job) => ({
  jobId: job.id, sessionId: job.childSessionID ?? null, branch: job.branch ?? null, endHead: job.endHead ?? null, baseSha: job.baseSha ?? null,
  directory: job.parentDirectory ?? null, finishedAt: job.finishedAt ?? null, agent: job.agent ?? null, agentName: job.agentName ?? null,
});

/**
 * @param {{ book: { record: Function, jobsWith: Function }, runs: { producerOf: (sessionId: string|null, o?: { jobId?: string }) => object|null },
 *   findOpenPull: (a: { directory: string, branch: string }) => Promise<object>,
 *   endedRuns: (a: { since: number }) => Promise<object[]>|object[], now?: () => number, warn?: Function }} deps
 */
export function createPullArtifacts({ book, runs, findOpenPull, endedRuns, now = Date.now, warn = console.warn }) {
  const asked = new Map(); // branch → when it was last asked about

  /** Who the run belongs to, or null when no project is known (then the forge is not asked: there would be nowhere to put the answer). */
  function bind(run) {
    const producer = runs.producerOf(run.sessionId, { jobId: run.jobId });
    return producer?.project ? producer : null;
  }

  /** Ask the forge about the run's branch and record the PR found. `{ status }`: recorded | exists | no-pr | skipped | rate-limited. */
  async function recordFor(run) {
    const who = bind(run);
    if (!who || !run.directory) return { status: "skipped" };
    asked.set(run.branch, now());
    const found = await findOpenPull({ directory: run.directory, branch: run.branch });
    if (found.rateLimited) { asked.delete(run.branch); return { status: "rate-limited" }; } // not answered: the next pass asks again
    if (!found.ok || !found.pr) return { status: found.ok ? "no-pr" : "skipped" };
    const { pr, repo } = found;
    if (pr.state !== "open" && pr.state !== "draft") return { status: "no-pr" }; // not open: nothing to hand over
    const key = `pr:${repo}#${pr.number}`;
    const out = book.record({
      sourceKey: key, versionKey: key, project: who.project, itemId: who.itemId, requestId: who.requestId, jobId: run.jobId, sessionId: run.sessionId,
      kind: "link", source: SOURCE, title: pr.title || `${repo}#${pr.number}`, preview: null,
      payload: { url: pr.url, pr: { repo, number: pr.number, state: pr.state } },
      agent: who.agent ?? run.agent, agentName: who.agentName ?? run.agentName, model: who.model,
      forUser: forUserOf({ source: SOURCE, requestLinked: who.requestLinked === true }), createdAt: now(),
    });
    return { status: out.created ? "recorded" : "exists", id: out.row.id };
  }

  return {
    /** A run just ended (the record the delegate engine settled): one forge question, only when it left commits on its branch. */
    async onRunEnded(job) {
      const run = runOfJob(job);
      if (!leftCommits(run)) return { status: "no-commits" };
      return recordFor(run);
    },

    /** The bounded pass over the recent runs that left commits and have no PR artifact yet. */
    async catchUp() {
      const t = now();
      const since = t - CATCH_UP_WINDOW_MS;
      for (const [branch, at] of asked) if (at < since) asked.delete(branch);
      const have = book.jobsWith(SOURCE, since);
      const byBranch = new Map(); // branch → { newest run, done: some run of it already has its PR artifact }
      for (const run of await endedRuns({ since })) {
        if (!leftCommits(run) || !(run.finishedAt >= since)) continue;
        const e = byBranch.get(run.branch) ?? { run, done: false };
        if (run.finishedAt > e.run.finishedAt) e.run = run;
        if (have.has(run.jobId)) e.done = true;
        byBranch.set(run.branch, e);
      }
      // never asked first, then the one asked longest ago, then the oldest run: a branch that never gets a PR can't keep the others waiting
      const due = [...byBranch.values()]
        .filter((e) => !e.done && t - (asked.get(e.run.branch) ?? -Infinity) >= REASK_MS)
        .sort((a, b) => (asked.get(a.run.branch) ?? -Infinity) - (asked.get(b.run.branch) ?? -Infinity) || a.run.finishedAt - b.run.finishedAt)
        .slice(0, CATCH_UP_MAX_BRANCHES);
      const out = { asked: 0, recorded: 0, rateLimited: false, failed: 0 };
      for (const { run } of due) {
        out.asked++;
        let r;
        try { r = await recordFor(run); }
        catch (e) { out.failed++; warn(`[pull-artifacts] couldn't look for a PR on ${run.branch}:`, e?.message ?? e); continue; }
        if (r.status === "rate-limited") { out.rateLimited = true; break; }
        if (r.status === "recorded") out.recorded++;
      }
      return out;
    },
  };
}
