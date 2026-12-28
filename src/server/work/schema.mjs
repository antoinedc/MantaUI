// The run table of the work-modes backend (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §1.6).
// Additive and idempotent: it runs in the request store's CREATE TABLE IF NOT EXISTS block, never rewrites a table and never changes the
// schema version, so rolling the server back leaves these tables unread. `item_link_ref` is the reverse index the job links never had.
// Each artifact table is created by the part that writes it, not here.

export const WORK_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS item_run (
    job_id TEXT PRIMARY KEY,
    item_id TEXT REFERENCES item(id),
    project_slug TEXT NOT NULL,
    kind TEXT NOT NULL,
    how TEXT NOT NULL,
    continues TEXT,
    agent TEXT, agent_name TEXT, model TEXT, title TEXT NOT NULL,
    branch TEXT, from_branch TEXT, directory TEXT, -- directory: the folder the run was started in (the repository the PR artifacts ask the forge about)
    session_id TEXT, parent_session_id TEXT, routine_id TEXT, run_id TEXT,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, end_reason TEXT, code_version TEXT,
    auto_routed INTEGER, -- 1: the launch named no model, so Auto chose it; 0: the caller named it; null: not recorded (older rows)
    result_text TEXT); -- the run's plain "Result:" line, taken from its final message; null: it wrote none
  CREATE INDEX IF NOT EXISTS item_run_item    ON item_run(item_id, created_at);
  CREATE INDEX IF NOT EXISTS item_run_live    ON item_run(project_slug, status) WHERE status IN ('queued','running');
  CREATE INDEX IF NOT EXISTS item_run_ended   ON item_run(project_slug, ended_at);
  CREATE INDEX IF NOT EXISTS item_run_ended_at ON item_run(ended_at) WHERE ended_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS item_run_done    ON item_run(project_slug, ended_at) WHERE status='done'; -- finished since the last look: counted from the index alone
  CREATE INDEX IF NOT EXISTS item_run_strip   ON item_run(ended_at, project_slug, status) WHERE ended_at IS NOT NULL; -- the 24-hour strip and the failed runs: read from the index alone
  CREATE INDEX IF NOT EXISTS item_run_branch  ON item_run(project_slug, branch) WHERE branch IS NOT NULL;
  CREATE INDEX IF NOT EXISTS item_run_session ON item_run(session_id);
  CREATE INDEX IF NOT EXISTS item_run_code    ON item_run(code_version, project_slug) WHERE code_version IS NOT NULL; -- whose Result a merge card shows
  CREATE INDEX IF NOT EXISTS item_link_ref    ON item_link(kind, ref);
  CREATE INDEX IF NOT EXISTS item_run_started ON item_run(project_slug, started_at); -- the project feed: runs that began in a time range (W4)
  CREATE INDEX IF NOT EXISTS request_project  ON request(project_slug, created_at);  -- the project feed: requests in a time range (W4; spec §3.3)
  CREATE TABLE IF NOT EXISTS work_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS project_mark (project_slug TEXT PRIMARY KEY, last_looked_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  -- the recovery ledger (work/recovery): one row per failing piece of work, its item or else its root task; active until state='settled'
  CREATE TABLE IF NOT EXISTS recovery (
    id TEXT PRIMARY KEY,
    project_slug TEXT NOT NULL,
    item_id TEXT, root_job_id TEXT NOT NULL, latest_job_id TEXT NOT NULL, routine_id TEXT, run_id TEXT,
    cause TEXT NOT NULL, subject TEXT, group_key TEXT,
    state TEXT NOT NULL, step TEXT, step_at INTEGER,
    first_failed_at INTEGER NOT NULL, deadline_at INTEGER,
    claimed_by TEXT, outside_effect TEXT, question_id TEXT, settled_as TEXT,
    quiet INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 1, tried TEXT, pinned INTEGER NOT NULL DEFAULT 0, answered_at INTEGER, answered_cause TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS recovery_item ON recovery(item_id) WHERE state<>'settled' AND item_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS recovery_root ON recovery(root_job_id) WHERE state<>'settled' AND item_id IS NULL;
  CREATE INDEX IF NOT EXISTS recovery_state ON recovery(state);
  CREATE INDEX IF NOT EXISTS recovery_latest ON recovery(latest_job_id);
  CREATE INDEX IF NOT EXISTS recovery_of_item ON recovery(item_id); -- every row of an item, settled ones too: what its runs were found to have sent
  CREATE TABLE IF NOT EXISTS recovery_question (
    id TEXT PRIMARY KEY, group_key TEXT NOT NULL, seq INTEGER NOT NULL, options TEXT NOT NULL, tried_options TEXT NOT NULL,
    state TEXT NOT NULL, answer TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS recovery_question_open ON recovery_question(group_key) WHERE state='open';
  CREATE TABLE IF NOT EXISTS account_refusal (
    provider TEXT NOT NULL, organisation TEXT NOT NULL, kind TEXT NOT NULL, refused_at INTEGER, passed_at INTEGER,
    PRIMARY KEY(provider, organisation, kind));`;

/**
 * Creates the run table, its indexes and `work_meta` on an open request-store handle that is already at schema 4 (it needs `item_link`). The project feed (W4)
 * reads item events by their project, so `item_event` gains a nullable `project_slug` (written with each event) and the index `item_event_feed (project, kind, at)`;
 * an existing store is altered once (no rows are rewritten). `item_event_item_kind (item, kind, seq)` serves the tracker's per-item reads by kind.
 */
export function ensureWorkSchema(db) {
  db.exec(WORK_SCHEMA_SQL);
  if (!db.prepare("PRAGMA table_info(item_event)").all().some((c) => c.name === "project_slug")) db.exec("ALTER TABLE item_event ADD COLUMN project_slug TEXT");
  if (!db.prepare("PRAGMA table_info(item_run)").all().some((c) => c.name === "auto_routed")) db.exec("ALTER TABLE item_run ADD COLUMN auto_routed INTEGER");
  if (!db.prepare("PRAGMA table_info(item_run)").all().some((c) => c.name === "result_text")) db.exec("ALTER TABLE item_run ADD COLUMN result_text TEXT");
  // the recovery engine's counters: failed runs of the row, the answers already tried, and whether an account was chosen for its task
  const recovery = db.prepare("PRAGMA table_info(recovery)").all().map((c) => c.name);
  for (const [name, type] of [["failures", "INTEGER NOT NULL DEFAULT 1"], ["tried", "TEXT"], ["pinned", "INTEGER NOT NULL DEFAULT 0"], ["answered_at", "INTEGER"], ["answered_cause", "TEXT"]]) {
    if (!recovery.includes(name)) db.exec(`ALTER TABLE recovery ADD COLUMN ${name} ${type}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS item_event_feed ON item_event(project_slug, kind, at)");
  // The tracker's per-item reads (`item_id=? AND kind='…'`). Without it the planner answers them from item_event_kind and walks every event of the kind for each
  // item: one pass cost 15 s of main-thread time on the live history (spec 2026-12-20-fix-design-tracker-pass-freeze).
  db.exec("CREATE INDEX IF NOT EXISTS item_event_item_kind ON item_event(item_id, kind, seq)");
}

/** The kinds of item event the project feed reads (`feedSql.mjs`). */
export const FEED_EVENT_KINDS = Object.freeze(["shipped", "answered", "held", "created", "state-set"]);
/** The feed's window: nothing older is ever read. */
const FEED_WINDOW_MS = 7 * 86_400_000;

/**
 * Gives the feed's recent events the project they were written without: events of before this column existed, of a build that was rolled back to, of an item
 * that had no project yet. Bounded to the feed's own kinds and its 7-day window, one range of `item_event_feed` per kind (`project_slug IS NULL`), so it is cheap
 * at every boot and leaves nothing a screen could miss. Returns how many events it settled.
 */
export function backfillEventProjects(handle, { now = Date.now() } = {}) {
  let settled = 0;
  handle.tx(() => {
    for (const kind of FEED_EVENT_KINDS) {
      settled += Number(handle.run("UPDATE item_event SET project_slug=(SELECT project_slug FROM item WHERE id=item_event.item_id) WHERE project_slug IS NULL AND kind=? AND at>=? AND (SELECT project_slug FROM item WHERE id=item_event.item_id) IS NOT NULL", kind, now - FEED_WINDOW_MS).changes);
    }
  });
  return settled;
}
