// The artifact record's tables (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §2.2), in the request store next to the
// tracker's tables. Additive and idempotent: `CREATE ... IF NOT EXISTS`, run on every open, `user_version` untouched, no existing table
// rewritten. Rolling the server back leaves these tables unread.
//
// Index notes (the plan test `artifactPlans.test.mjs` holds them):
//  - `artifact_ready` is partial: it holds only the rows Ready counts, so a Ready read never walks the history.
//  - `artifact_project` / `artifact_time` order by (created_at DESC, id DESC) so a keyset page is an index range, never a sort.
//  - `artifact_open_pulls` is partial: only the unseen automatic PR links, which the pass that keeps Ready in step with the `merge` setting reads.
//  - `artifact_chips` serves the chip counts (project, kind, time) over live rows only.
//  - `item_link_ref` and `dispatch_session` are reverse lookups the producing-session binding needs; both are plain additive indexes.

export const ARTIFACT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS work_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS artifact (
  id TEXT PRIMARY KEY,
  source_key TEXT NOT NULL UNIQUE,
  version_key TEXT NOT NULL,
  project_slug TEXT NOT NULL, item_id TEXT, request_id TEXT, job_id TEXT, session_id TEXT,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  title TEXT NOT NULL, preview TEXT,
  payload TEXT NOT NULL,
  size INTEGER,
  agent TEXT, agent_name TEXT, model TEXT,
  for_user INTEGER NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER,
  seen_at INTEGER, dismissed_at INTEGER, superseded_by TEXT);
CREATE INDEX IF NOT EXISTS artifact_ready ON artifact(project_slug, created_at DESC, id DESC) WHERE for_user=1 AND seen_at IS NULL AND dismissed_at IS NULL AND superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS artifact_open_pulls ON artifact(created_at DESC) WHERE source='pull-request' AND seen_at IS NULL AND dismissed_at IS NULL AND superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS artifact_project ON artifact(project_slug, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS artifact_time ON artifact(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS artifact_chips ON artifact(project_slug, kind, created_at) WHERE superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS artifact_version ON artifact(version_key, created_at);
CREATE INDEX IF NOT EXISTS artifact_item ON artifact(item_id);
CREATE INDEX IF NOT EXISTS item_link_ref ON item_link(kind, ref);
CREATE INDEX IF NOT EXISTS dispatch_session ON dispatch(session_id);
CREATE TABLE IF NOT EXISTS page_change (
  lineage TEXT NOT NULL, id TEXT NOT NULL, n INTEGER NOT NULL, state TEXT NOT NULL, rev INTEGER NOT NULL,
  body TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (lineage, id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS page_change_head (
  lineage TEXT PRIMARY KEY, rev INTEGER NOT NULL, sent_n INTEGER NOT NULL DEFAULT 0, sent_line TEXT, updated_at INTEGER NOT NULL);
`;

/** Create the artifact tables and indexes on an open `DatabaseSync` (the tracker tables must already exist, which the store guarantees). */
export function ensureArtifactSchema(d) {
  d.exec(ARTIFACT_SCHEMA_SQL);
}
