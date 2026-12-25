// The recovery ledger (failed-tasks design): one row per failing piece of work (its item, else its root task), with a confirmed cause.
// It only RECORDS: nothing here starts, stops, asks or notifies.
//
// `jobEnded` records at an end; `sweep` catches missed ends and settles rows whose work has moved on. The first sweep ever also adopts
// the failures of the last 24 h that the project status still counts, marked `quiet`.
import { randomUUID } from "node:crypto";
import { causeOf, missingFolderIn, signInSuggested } from "../../../shared/failureCause.mjs";
import { LOST_RUN_MESSAGE, rootJobOf } from "../../delegate.mjs";
import { STANDING_FAILURE } from "../failureRule.mjs";

export const RECOVERY_WINDOW_MS = 4 * 60 * 60_000; // how long recovering may last, from the first failure
export const ADOPT_WINDOW_MS = 24 * 60 * 60_000;
const SAME_RESTART_MS = 60_000; // two readings of one process's start differ by seconds
const ADOPTED = "recovery_adopted_at";

const ACTIVE = "state IN ('recovering','retrying','asking','acting')"; // a search of `recovery_state`, never a walk of every row

/**
 * What a row knows had gone out, or couldn't check, as the next failure of the same work keeps it: a fresh start knows nothing of it.
 * The row's `outside_effect`, or null when there is nothing to keep.
 */
export function carriedOver(row) {
  let seen = null;
  try { seen = JSON.parse(row?.outside_effect ?? null); } catch { /* an unreadable finding is none */ }
  const found = [seen?.record, seen, seen?.earlier].filter((f) => ["all", "some", "unknown"].includes(f?.effect));
  if (!found.length) return null;
  const went = found.filter((f) => f.effect !== "unknown");
  const own = found.some((f) => f !== seen.earlier);
  const runs = [...new Set([...(seen.earlier?.runs ?? []), ...(own ? [row.latest_job_id] : [])])];
  const effect = went.some((f) => f.effect === "some") ? "some" : went.length ? "all" : "unknown";
  return JSON.stringify({ earlier: { runs, effect, kind: found.find((f) => f.kind)?.kind ?? null, evidence: [...new Set(went.flatMap((f) => f.evidence ?? []))] } });
}

export const SQL = Object.freeze({
  run: "SELECT * FROM item_run WHERE job_id=?",
  newestRun: "SELECT * FROM item_run WHERE item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
  item: "SELECT state_category FROM item WHERE id=?",
  // the tracker step this run was for is closed: its next step is what waits now
  stepClosed: `SELECT 1 AS x FROM item_event e WHERE e.item_id=? AND e.kind='work-ended' AND json_extract(e.data,'$.jobId')=? AND json_extract(e.data,'$.label') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM item_label il JOIN label l ON l.id=il.label_id WHERE il.item_id=e.item_id AND il.removed_at IS NULL AND l.name=json_extract(e.data,'$.label') AND il.round=json_extract(e.data,'$.round'))`,
  standing: `SELECT r.job_id FROM item_run r WHERE ${STANDING_FAILURE}`,
  failedSince: "SELECT job_id FROM item_run WHERE ended_at IS NOT NULL AND ended_at>=? AND status='failed'",
  active: `SELECT * FROM recovery WHERE ${ACTIVE}`,
  activeOfItem: "SELECT * FROM recovery WHERE item_id=? AND state<>'settled'",
  activeOfRoot: "SELECT * FROM recovery WHERE root_job_id=? AND item_id IS NULL AND state<>'settled'",
  activeOfRun: `SELECT * FROM recovery WHERE ${ACTIVE} AND run_id=?`,
  recorded: "SELECT 1 AS x FROM recovery WHERE latest_job_id=?",
  restarts: `SELECT subject FROM recovery WHERE ${ACTIVE} AND cause='restart' AND project_slug=?`,
  insert: `INSERT INTO recovery(id,project_slug,item_id,root_job_id,latest_job_id,routine_id,run_id,cause,subject,group_key,state,first_failed_at,deadline_at,quiet,outside_effect)
    VALUES (?,?,?,?,?,?,?,?,?,?,'recovering',?,?,?,?)`,
  answeredOfItem: "SELECT latest_job_id, outside_effect FROM recovery WHERE item_id=? AND state='settled' AND settled_as='answered' ORDER BY answered_at DESC LIMIT 1",
  // a new failed run of the same work: it recovers again, and whoever claimed the last one no longer holds it
  update: `UPDATE recovery SET latest_job_id=?, routine_id=?, run_id=?, cause=?, subject=?, group_key=?, deadline_at=?, failures=failures+1,
    state='recovering', step=NULL, step_at=NULL, claimed_by=NULL, question_id=NULL, outside_effect=? WHERE id=?`,
  settle: "UPDATE recovery SET state='settled', settled_as=? WHERE id=?",
  metaOf: "SELECT value FROM work_meta WHERE key=?",
  setMeta: "INSERT OR REPLACE INTO work_meta(key,value,at) VALUES (?,?,?)",
});

/**
 * The stored reset time of the plan limit this failed run hit, or null. A typed `provider.quota` suggests a limit even when the error's words
 * are generic, and is read on the run's own account, so a success on another account of the provider doesn't hide it.
 */
export function planLimitOfEnd(limits, job) {
  const said = limits.limitOfJob(job);
  if (said) return said;
  if (job?.failure?.type !== "provider.quota" || typeof job.model !== "string") return null;
  const cut = job.model.indexOf("/");
  if (cut < 1) return null;
  const limit = limits.limitOf(job.model.slice(0, cut), job.failure.seatId ?? null, job.model.slice(cut + 1));
  return limit.limited ? limit : null;
}

/** Failures of one project and cause share a question; a lost sign-in is one for the whole box; a plan limit never asks. */
function groupKeyOf(project, { code, subject }, work) {
  if (code === "plan-limit") return null;
  if (code === "signed-out") return `${code}|${subject}`;
  if (code === "refused" || code === "may-have-sent" || code === "unknown") return `${project}|${code}|${work}`;
  return subject ? `${project}|${code}|${subject}` : `${project}|${code}`;
}

/**
 * @param {object} deps
 * @param {{ get: Function, all: Function, run: Function, tx: Function }} deps.handle the request store's `trackerHandle()`
 * @param {() => Promise<any[]>} deps.loadJobs the job records; throws when the store can't be read
 * @param {(path: string) => Promise<{ exists: boolean, mounted: boolean }>} deps.folderState
 * @param {(providerID: string) => Promise<number|null>} deps.usableAccounts null: this provider's sign-in can't be told
 * @param {(job: any) => { resetsAt: number }|null} deps.planLimit
 * @param {() => Promise<number|null>} deps.processStartedAt when the running opencode started
 */
export function createRecoveryLedger({ handle, loadJobs, folderState, usableAccounts, planLimit, processStartedAt, now = Date.now, log = console }) {
  const { get, all, run, tx } = handle;

  /** A fact that can't be read confirms nothing (the cause is then `unknown` or a plainer one), and says so. */
  async function read(what, jobId, fn) {
    try {
      return await fn();
    } catch (e) {
      log.warn(`[recovery] couldn't read ${what} for ${jobId}:`, e?.message ?? e);
      return null;
    }
  }

  async function factsOf(r, job) {
    const cut = typeof job?.model === "string" ? job.model.indexOf("/") : -1;
    const provider = job?.failure?.provider ?? (cut > 0 ? job.model.slice(0, cut) : null);
    const facts = {
      error: job?.error ?? null,
      endReason: job?.endReason ?? r.end_reason,
      failure: { ...job?.failure, provider },
      lostRun: job?.error === LOST_RUN_MESSAGE,
      runStartedAt: r.started_at,
      resetsAt: job ? (await read("the plan limit", r.job_id, () => planLimit(job)))?.resetsAt ?? null : null,
      now: now(),
    };
    const gone = missingFolderIn(facts.error);
    if (gone) facts.folder = await read("the folder", r.job_id, () => folderState(gone));
    if (provider && signInSuggested(facts)) facts.usableAccounts = await read("the accounts", r.job_id, () => usableAccounts(provider));
    if (facts.lostRun) facts.processStartedAt = await read("opencode's start time", r.job_id, processStartedAt);
    return facts;
  }

  const activeRow = (itemId, root) => (itemId ? get(SQL.activeOfItem, itemId) : get(SQL.activeOfRoot, root));

  function settle(row, as) {
    if (row) run(SQL.settle, as, row.id);
  }

  /** Why the work needs no recovery any more, or null. `r` is its newest run. */
  function movedOn(r) {
    if (r.status === "done") return "fixed";
    if (r.status === "stopped") return "superseded";
    if (!r.item_id) return null;
    const state = get(SQL.item, r.item_id)?.state_category;
    if (state !== "open" && state !== "active") return "superseded";
    return get(SQL.stepClosed, r.item_id, r.job_id) ? "superseded" : null;
  }

  /** Brings the row of the work `jobId` belongs to up to date with the work's newest run. */
  async function consider(jobId, jobs, { quiet = false } = {}) {
    let r = get(SQL.run, jobId);
    if (!r) return; // no run of a project: nothing shows it as failed
    let job = jobs.find((j) => j.id === jobId) ?? null;
    const root = job ? rootJobOf(job) : jobId;
    const newest = r.item_id
      ? get(SQL.newestRun, r.item_id)
      : get(SQL.run, jobs.filter((j) => rootJobOf(j) === root).sort((a, b) => b.createdAt - a.createdAt)[0]?.id ?? jobId);
    // only a run made after this failure ended takes its place: one that ran beside it says nothing about it
    if (newest && newest.job_id !== r.job_id && (r.status !== "failed" || r.ended_at == null || newest.created_at >= r.ended_at)) {
      r = newest;
      job = jobs.find((j) => j.id === r.job_id) ?? null;
    }
    const why = movedOn(r);
    if (why) {
      return void tx(() => {
        const row = activeRow(r.item_id, root);
        const failedAt = row ? get(SQL.run, row.latest_job_id)?.ended_at : null;
        // a success or a stop of a run that ran beside the failed one leaves its row
        if (failedAt != null && r.job_id !== row.latest_job_id && r.created_at < failedAt && (r.status === "done" || r.status === "stopped")) return;
        settle(row, why);
      });
    }
    if (r.status !== "failed" || r.ended_at == null || get(SQL.recorded, r.job_id)) return;

    const cause = causeOf(await factsOf(r, job));
    tx(() => {
      if (get(SQL.recorded, r.job_id)) return; // the end and the sweep looked at once
      if (cause.code === "restart") {
        const same = all(SQL.restarts, r.project_slug).find((x) => Math.abs(Number(x.subject) - Number(cause.subject)) <= SAME_RESTART_MS);
        if (same) cause.subject = same.subject;
      }
      const row = activeRow(r.item_id, root);
      const firstFailedAt = row?.first_failed_at ?? r.ended_at;
      const deadline = cause.code === "plan-limit" ? null : firstFailedAt + RECOVERY_WINDOW_MS;
      const key = groupKeyOf(r.project_slug, cause, r.item_id ?? root);
      // (not for a routine: what an earlier run sent doesn't stop today's)
      const before = row ?? (r.item_id ? get(SQL.answeredOfItem, r.item_id) : null);
      const earlier = r.routine_id ? null : carriedOver(before);
      if (row) run(SQL.update, r.job_id, r.routine_id, r.run_id, cause.code, cause.subject, key, deadline, earlier, row.id);
      else run(SQL.insert, `rec_${randomUUID()}`, r.project_slug, r.item_id, root, r.job_id, r.routine_id, r.run_id, cause.code, cause.subject, key, firstFailedAt, deadline, quiet ? 1 : 0, earlier);
    });
  }

  async function each(jobIds, jobs, opts) {
    let failed = 0;
    for (const id of jobIds) {
      try {
        await consider(id, jobs, opts);
      } catch (e) {
        failed += 1;
        log.warn(`[recovery] couldn't record ${id}; the next sweep tries again:`, e?.message ?? e);
      }
    }
    return failed;
  }

  return {
    /** Is the routine run `runId` still being recovered? */
    holdsRun: (runId) => !!get(SQL.activeOfRun, runId),
    /** The routine run `runId` filed its report after all. */
    closeRun(runId) {
      tx(() => settle(get(SQL.activeOfRun, runId), "fixed"));
    },

    /** A task ended, however it ended: records a failure, settles the row of work that succeeded or moved on. */
    async jobEnded(job) {
      await consider(job.id, await loadJobs());
    },

    async sweep() {
      const jobs = await loadJobs();
      const t = now();
      const adoptedAt = Number(get(SQL.metaOf, ADOPTED)?.value) || null;
      if (adoptedAt === null) {
        const failed = await each(all(SQL.standing, t - ADOPT_WINDOW_MS).map((r) => r.job_id), jobs, { quiet: true });
        if (failed === 0) run(SQL.setMeta, ADOPTED, String(t), t);
      } else {
        await each(all(SQL.failedSince, Math.max(adoptedAt, t - ADOPT_WINDOW_MS)).map((r) => r.job_id), jobs);
      }
      await each(all(SQL.active).map((row) => row.latest_job_id), jobs);
    },
  };
}
