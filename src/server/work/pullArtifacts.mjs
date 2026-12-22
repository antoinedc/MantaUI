// PR artifacts (spec 2026-12-18-work-modes-backend.md §2.3, third row): a run that ends with commits on its own branch, while a pull request is open
// for that branch, records one `link` artifact for it.
//
//   onRunEnded(job)  right after a run ends: one forge question for that run's branch.
//   catchUp()        every 10 minutes: the runs that ended in the last 24 h with commits and no PR artifact yet. A PR opened after the run ended (a person
//                    clicks Create PR) is found here. At most `CATCH_UP_MAX_BRANCHES` branches are asked about per pass, the forge's rate limit ends the pass,
//                    and a branch is asked about at most once per `REASK_MS`.
//
// Never twice: the artifact's key is `pr:<repo>#<number>` (idempotent in the book), and a run that already has a PR artifact is not asked about again.
// Only a PR that is open (a draft counts: a background job opens at most a draft) is recorded.
//
// READY follows the user's autonomy setting for `merge` (autonomy.mjs): at `ask` or `never` the person has to merge, so a request-linked run's PR is Ready
// (and pings); at `auto` or `tell` Manta merges, so it stays in Artifacts only.
//
//   settleReady()    at start and every 10 minutes, brings Ready in line with the setting and the forge:
//                    auto / tell: every PR waiting in Ready leaves it. It is NOT marked seen, so it can come back if the setting changes.
//                    ask / never: each unseen request-linked PR artifact is asked about by its PR number on its run's branch and folder (the run table's):
//                    open → in Ready (and pinged); merged or closed → marked seen (nothing waits on the person). At most `SETTLE_MAX` forge questions
//                    per pass, the one checked longest ago first, and the forge's rate limit ends the pass. A row with no run record stays as it is.
//                    Setting unreadable: nothing changes; the next pass tries again.
// A forge or store failure is the writer's, not the run's: it is thrown to the caller (logged there) and the catch-up pass covers it.
//
// THE SEAMS. `runs.producerOf(sessionId)` (W2's run lookup) says which project, item, request, agent and model the run's session belongs to; `endedRuns`
// reads the recent runs from the `item_run` table. Nothing here reads a job store itself.
import { forUserOf } from "./artifactRecorder.mjs";

export const CATCH_UP_WINDOW_MS = 24 * 3600 * 1000;
export const CATCH_UP_MAX_BRANCHES = 20;
export const CATCH_UP_EVERY_MS = 10 * 60_000;
/** A branch with no PR yet is asked about again no sooner than this (a branch that never gets a PR would cost a forge call every pass for 24 h). */
export const REASK_MS = 30 * 60_000;
export const SOURCE = "pull-request";
/** The Ready pass asks the forge about at most this many PR artifacts per pass (the one checked longest ago first). */
export const SETTLE_MAX = 20;

/**
 * The one forge question, over the shared `forgePulls` (topics/forgePulls.mjs): the open pull request (merge request) whose head is `branch`, in the
 * repository `directory` is a checkout of, asked fresh. `{ ok: true, repo, pr }` (`pr` null when there is none), `{ ok: false, reason }` or `{ rateLimited: true }`.
 * @param {(a: { cwd: string, branch: string, state: string, fresh: boolean }) => Promise<object>} forgePulls
 */
export function openPullFinder(forgePulls) {
  return async function findOpenPull({ directory, branch }) {
    const r = await forgePulls({ cwd: directory, branch, state: "open", fresh: true });
    return r.ok ? { ok: true, repo: r.repo, pr: r.prs[0] ?? null } : r;
  };
}

/**
 * The other forge question, for a PR artifact already Ready: that PR (by its number) on the run's branch, in any state, asked fresh. `{ ok: true, repo, pr }` (`pr` null
 * when the forge no longer lists it), `{ ok: false, reason }` or `{ rateLimited: true }`.
 * @param {(a: { cwd: string, branch: string, state: string, fresh: boolean }) => Promise<object>} forgePulls
 */
export function pullFinder(forgePulls) {
  return async function findPull({ directory, branch, number }) {
    const r = await forgePulls({ cwd: directory, branch, state: "all", fresh: true });
    return r.ok ? { ok: true, repo: r.repo, pr: r.prs.find((p) => p.number === number) ?? null } : r;
  };
}

/** At these levels of the `merge` setting the person merges, so an open PR waits on them. */
const userMerges = (level) => level === "ask" || level === "never";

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
 *   findPull: (a: { directory: string, branch: string, number: number }) => Promise<object>,
 *   mergeLevel: () => Promise<string>, endedRuns: (a: { since: number }) => Promise<object[]>|object[], now?: () => number, warn?: Function }} deps
 *   `mergeLevel` is the user's `merge` setting, read strictly: it throws when the settings can't be read.
 */
export function createPullArtifacts({ book, runs, findOpenPull, findPull, mergeLevel, endedRuns, now = Date.now, warn = console.warn }) {
  const asked = new Map(); // branch → when it was last asked about
  const checked = new Map(); // PR artifact id → when the Ready pass last asked about it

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
    let forUser = false;
    try {
      forUser = userMerges(await mergeLevel()) && forUserOf({ source: SOURCE, requestLinked: who.requestLinked === true });
    } catch (e) {
      warn(`[pull-artifacts] couldn't read the merge setting; PR #${pr.number} goes to Artifacts, the next Ready pass decides:`, e?.message ?? e); // (recorded now, so it isn't lost)
    }
    const out = book.record({
      sourceKey: key, versionKey: key, project: who.project, itemId: who.itemId, requestId: who.requestId, jobId: run.jobId, sessionId: run.sessionId,
      kind: "link", source: SOURCE, title: pr.title || `${repo}#${pr.number}`, preview: null,
      payload: { url: pr.url, pr: { repo, number: pr.number, state: pr.state } },
      agent: who.agent ?? run.agent, agentName: who.agentName ?? run.agentName, model: who.model,
      forUser, createdAt: now(),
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

    /** Bring Ready in line with the `merge` setting and the forge (see the header). */
    async settleReady() {
      const out = { asked: 0, settled: 0, shown: 0, hidden: 0, skipped: 0, rateLimited: false, failed: 0 };
      if (!userMerges(await mergeLevel())) {
        for (let ids; (ids = book.readyIdsOfSource(SOURCE)).length;) {
          for (const id of ids) if (book.setForUser(id, false)) out.hidden++;
        }
        return out;
      }
      const due = [];
      const openIds = new Set();
      for (const row of book.openPulls()) {
        openIds.add(row.id);
        const where = runs.branchOf(row.jobId);
        const number = row.payload?.pr?.number;
        if (!where || !Number.isInteger(number)) { out.skipped++; continue; }
        due.push({ id: row.id, forUser: row.forUser, number, ...where });
      }
      for (const id of checked.keys()) if (!openIds.has(id)) checked.delete(id);
      due.sort((a, b) => (checked.get(a.id) ?? -Infinity) - (checked.get(b.id) ?? -Infinity));
      for (const row of due.slice(0, SETTLE_MAX)) {
        out.asked++;
        checked.set(row.id, now());
        try {
          const found = await findPull({ directory: row.directory, branch: row.branch, number: row.number });
          if (found.rateLimited) { checked.delete(row.id); out.rateLimited = true; break; } // not answered: the next pass asks again
          if (!found.ok || !found.pr) continue; // the forge can't say (not connected, no remote, PR not listed): it stays as it is
          if (found.pr.state === "merged" || found.pr.state === "closed") { book.seen(row.id); out.settled++; }
          else if (!row.forUser && book.setForUser(row.id, true)) out.shown++;
        } catch (e) {
          out.failed++;
          warn(`[pull-artifacts] couldn't check whether PR #${row.number} on ${row.branch} is still open:`, e?.message ?? e);
        }
      }
      return out;
    },
  };
}
