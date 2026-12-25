// What the screens read of a failure being recovered (failed-tasks spec §8): the `Recovery` block of a task, a routine or a run. Reads only.
// A row that is `retrying` is drawn as an ordinary running task, and one that waits for a plan limit as Waiting: neither has a block.

export const WORDS = Object.freeze({
  resume: "Picking up where it stopped",
  retry: "Trying once more",
  "retry-at": "Trying again at",
  slot: "Waiting for a free slot",
  check: "Checking what already went out",
  look: "Manta is looking into it",
  answer: "Manta is acting on your answer",
});

const SHOWN = "state IN ('recovering','asking','acting') AND (step IS NULL OR step<>'limit')";

export const SQL = Object.freeze({
  shown: `SELECT * FROM recovery WHERE ${SHOWN}`,
  // recovering and acting work counts as running; one with a run live is counted by that run already
  counted: `SELECT project_slug, COUNT(*) AS n FROM recovery r WHERE r.state IN ('recovering','acting') AND (r.step IS NULL OR r.step<>'limit')
    AND NOT EXISTS (SELECT 1 FROM item_run x WHERE x.item_id=r.item_id AND x.status IN ('queued','running')) GROUP BY project_slug`,
  rows: `SELECT r.*, i.number AS number, i.title AS item_title, x.title AS run_title, x.agent AS agent, x.agent_name AS agent_name, x.model AS model, x.session_id AS session_id, x.started_at AS started_at, x.created_at AS created_at
    FROM recovery r LEFT JOIN item i ON i.id=r.item_id LEFT JOIN item_run x ON x.job_id=r.latest_job_id
    WHERE r.project_slug=? AND r.state IN ('recovering','acting') AND (r.step IS NULL OR r.step<>'limit')
    AND NOT EXISTS (SELECT 1 FROM item_run l WHERE l.item_id=r.item_id AND l.status IN ('queued','running'))`,
});

/** The `Recovery` of one ledger row, or null when it shows none. */
export function recoveryOf(row) {
  if (!row || !["recovering", "asking", "acting"].includes(row.state) || row.step === "limit") return null;
  if (row.state === "asking") return { state: "asking", step: "look", text: "Waiting for your answer", ...(row.question_id ? { waitId: row.question_id } : {}) };
  // ("cache": the account is chosen and the start waits for the plugin to see it)
  // ("start-failed": the start didn't go through and is made again at `step_at`)
  const step = row.state === "acting" ? "answer" : row.step === "cache" ? "retry" : row.step === "start-failed" ? "retry-at" : WORDS[row.step] ? row.step : "look";
  return { state: row.state, step, text: WORDS[step], ...(step === "retry-at" && row.step_at != null ? { at: row.step_at } : {}) };
}

/** @param {{ handle: { all: Function } }} deps */
export function createRecoveryView({ handle }) {
  const shown = () => handle.all(SQL.shown);
  const first = (field, value) => (value == null ? null : recoveryOf(shown().find((r) => r[field] === value)));
  return {
    byJob: (jobId) => first("latest_job_id", jobId),
    byItem: (itemId) => first("item_id", itemId),
    byRoutine: (routineId) => first("routine_id", routineId),
    byRun: (runId) => first("run_id", runId),
    /** `{ byJob }` in one read, for a list. */
    jobs: () => new Map(shown().map((r) => [r.latest_job_id, recoveryOf(r)])),
    counts: () => new Map(handle.all(SQL.counted).map((r) => [r.project_slug, r.n])),
    /** The project's recovering tasks, listed under Now. */
    nowRows: (project) => handle.all(SQL.rows, project).map((r) => ({
      itemId: r.item_id, number: r.number ?? null, title: r.item_title ?? r.run_title, runs: 1,
      agent: r.agent ?? null, agentName: r.agent_name ?? null, model: r.model ?? null,
      startedAt: r.started_at ?? r.created_at ?? r.first_failed_at, line: null, step: null, jobId: r.latest_job_id, sessionId: r.session_id ?? null,
      recovery: recoveryOf(r),
    })),
  };
}
