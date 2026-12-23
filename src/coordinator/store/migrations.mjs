// The coordinator store's schema, by number (PRAGMA user_version). A released migration is never edited: add the next one.

// The engine's own columns (OpenCode 2.0 `session_v2` / `session_message`), so the box's readers can run their queries on the views.
const SESSION_NULLS = [
  "workspace_id", "fork_session_id", "fork_boundary", "path", "share_url", "summary_additions", "summary_deletions", "summary_files",
  "summary_diffs", "metadata", "revert", "permission", "time_idle", "time_viewed", "idle_outcome", "time_compacting", "time_archived", "time_suspended",
];
const SESSION_ZEROS = ["cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write", "resume_attempts"];

export const MIGRATIONS = [
  `
  CREATE TABLE worker (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE run (key TEXT PRIMARY KEY, status TEXT NOT NULL, worker_id TEXT, data TEXT NOT NULL);
  CREATE INDEX run_live ON run (status) WHERE status <> 'terminal';
  CREATE INDEX run_worker ON run (worker_id);
  CREATE TABLE conv (
    id TEXT PRIMARY KEY, run_key TEXT, worker_id TEXT,
    parent TEXT, session_id TEXT, project_id TEXT, parent_id TEXT, agent TEXT, model TEXT, title TEXT, directory TEXT,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX conv_worker ON conv (worker_id);
  CREATE INDEX conv_session ON conv (session_id);
  CREATE INDEX conv_directory ON conv (directory);
  CREATE INDEX conv_parent ON conv (parent_id);
  CREATE INDEX conv_run ON conv (run_key, parent);
  -- one row per finished-or-growing part; writer_*: who said it (worker, seq) and the records format of its payload.
  -- era: which stay of the conversation on a machine it belongs to (conversationReducer.mjs); history is ordered by it first.
  CREATE TABLE part (
    conv_id TEXT NOT NULL, part_id TEXT NOT NULL, message_id TEXT NOT NULL, message_seq INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    era INTEGER NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL, payload TEXT NOT NULL, writer_worker TEXT NOT NULL, writer_seq INTEGER NOT NULL, writer_records TEXT,
    PRIMARY KEY (conv_id, part_id)
  );
  CREATE INDEX part_order ON part (conv_id, era, message_seq, ordinal);
  CREATE INDEX part_message ON part (conv_id, message_id, ordinal);
  CREATE TABLE chunk (conv_id TEXT NOT NULL, part_id TEXT NOT NULL, rev INTEGER NOT NULL, chunk INTEGER NOT NULL, worker_id TEXT NOT NULL, piece TEXT NOT NULL, PRIMARY KEY (conv_id, part_id, chunk));
  -- one row per record whose head (ordinal 0) is in: what the session_message view lists
  CREATE TABLE message (
    conv_id TEXT NOT NULL, message_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
    PRIMARY KEY (conv_id, message_id)
  );
  CREATE INDEX message_seq ON message (conv_id, seq);
  CREATE INDEX message_type ON message (conv_id, type, seq);
  CREATE INDEX message_time ON message (conv_id, time_created, message_id);
  CREATE INDEX message_created ON message (time_created);
  CREATE TABLE usage (data TEXT NOT NULL, taken INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX usage_owed ON usage (taken) WHERE taken = 0;
  CREATE TABLE late (data TEXT NOT NULL);
  CREATE TABLE result (key TEXT PRIMARY KEY, delivered INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE INDEX result_owed ON result (delivered) WHERE delivered = 0;
  CREATE TABLE call (id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE INDEX call_at ON call (at);
  -- the gateway's own: only hashes of credentials and enrol codes are ever stored
  CREATE TABLE credential (worker_id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE);
  CREATE TABLE enrol (worker_id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL);
  CREATE TABLE delivery (run_key TEXT PRIMARY KEY, head TEXT NOT NULL);
  CREATE TABLE blob (sha256 TEXT PRIMARY KEY, data BLOB NOT NULL);
  -- what one attempt has used, so a restart resets nothing (subagents are counted from conv)
  CREATE TABLE quota (run_key TEXT PRIMARY KEY, bytes INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE ask (conv_id TEXT NOT NULL, ask_id TEXT NOT NULL, run_key TEXT NOT NULL, PRIMARY KEY (conv_id, ask_id, run_key));
  CREATE INDEX ask_run ON ask (run_key);

  CREATE VIEW session_v2 AS SELECT
    c.session_id AS id, c.project_id AS project_id, c.parent_id AS parent_id, c.id AS slug, c.directory AS directory, c.title AS title, '2' AS version,
    c.agent AS agent, c.model AS model, c.time_created AS time_created, c.time_updated AS time_updated,
    ${SESSION_NULLS.map((n) => `NULL AS ${n}`).join(", ")},
    ${SESSION_ZEROS.map((n) => `0 AS ${n}`).join(", ")}
  FROM conv c WHERE c.session_id IS NOT NULL;

  -- data = the engine's record without id and type, its content blocks put back into its head (records.mjs, joinRecords)
  CREATE VIEW session_message AS SELECT
    m.message_id AS id, c.session_id AS session_id, m.type AS type, m.seq AS seq, m.time_created AS time_created, m.time_updated AS time_updated,
    (SELECT json_remove(
       CASE WHEN json_type(h.payload, '$.content') = 'integer' THEN
         json_set(h.payload, '$.content', json((SELECT json_group_array(json(b.payload)) FROM
           (SELECT payload FROM part WHERE conv_id = m.conv_id AND message_id = m.message_id AND ordinal > 0 AND json_valid(payload) ORDER BY ordinal) b)))
       ELSE h.payload END, '$.id', '$.type')
     FROM part h WHERE h.conv_id = m.conv_id AND h.message_id = m.message_id AND h.ordinal = 0 AND json_valid(h.payload) LIMIT 1) AS data
  FROM message m JOIN conv c ON c.id = m.conv_id;
  `,
];
