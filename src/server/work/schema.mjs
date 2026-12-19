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
    created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, end_reason TEXT, code_version TEXT);
  CREATE INDEX IF NOT EXISTS item_run_item    ON item_run(item_id, created_at);
  CREATE INDEX IF NOT EXISTS item_run_live    ON item_run(project_slug, status) WHERE status IN ('queued','running');
  CREATE INDEX IF NOT EXISTS item_run_ended   ON item_run(project_slug, ended_at);
  CREATE INDEX IF NOT EXISTS item_run_ended_at ON item_run(ended_at) WHERE ended_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS item_run_done    ON item_run(project_slug, ended_at) WHERE status='done'; -- finished since the last look: counted from the index alone
  CREATE INDEX IF NOT EXISTS item_run_strip   ON item_run(ended_at, project_slug, status) WHERE ended_at IS NOT NULL; -- the 24-hour strip and the failed runs: read from the index alone
  CREATE INDEX IF NOT EXISTS item_run_branch  ON item_run(project_slug, branch) WHERE branch IS NOT NULL;
  CREATE INDEX IF NOT EXISTS item_run_session ON item_run(session_id);
  CREATE INDEX IF NOT EXISTS item_link_ref    ON item_link(kind, ref);
  CREATE INDEX IF NOT EXISTS item_run_started ON item_run(project_slug, started_at); -- the project feed: runs that began in a time range (W4)
  CREATE INDEX IF NOT EXISTS request_project  ON request(project_slug, created_at);  -- the project feed: requests in a time range (W4; spec §3.3)
  CREATE TABLE IF NOT EXISTS work_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS project_mark (project_slug TEXT PRIMARY KEY, last_looked_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`;

/** Creates the run table, its indexes and `work_meta` on an open request-store handle that is already at schema 4 (it needs `item_link`). */
export function ensureWorkSchema(db) {
  db.exec(WORK_SCHEMA_SQL);
}
