// Schema 4 of the request store: the work-item tracker's tables (spec docs/superpowers/specs/2026-12-07-work-item-tracker.md §7.1).
// Items, labels, link rules, the event log, the launch queue, duties and the hidden tracker conversation of each project live in the
// same file and behind the same writer as requests, so a label change, its event and its launch row commit in ONE transaction.
// `operation` also gains a producer kind (a launch the box starts itself has no human source), which makes `enrollment_id` and
// `source_span` nullable: SQLite needs a table rebuild for that, and it rides the same transaction as the new tables.

const OPERATION_V4 = `CREATE TABLE operation_v4 (
  id TEXT PRIMARY KEY, producer_key TEXT NOT NULL UNIQUE, input_hash TEXT NOT NULL,
  producer_kind TEXT NOT NULL DEFAULT 'request',
  enrollment_id TEXT REFERENCES enrollment(id), request_id TEXT REFERENCES request(id), request_revision INTEGER,
  source_span TEXT, intent TEXT NOT NULL, agent TEXT NOT NULL, status TEXT NOT NULL, attempt_id TEXT,
  child_session_id TEXT, job_id TEXT, launch_message_id TEXT, result_message_id TEXT)`;

const TRACKER_TABLES = `
  CREATE TABLE item (
    id TEXT PRIMARY KEY, project_slug TEXT, number INTEGER NOT NULL,
    title TEXT NOT NULL, why TEXT NOT NULL, filer_kind TEXT NOT NULL, filer_id TEXT NOT NULL,
    owner TEXT, state_category TEXT NOT NULL, priority TEXT, suggested TEXT NOT NULL,
    parent_id TEXT, merged_into TEXT, drop_reason TEXT, not_before INTEGER,
    dedupe_key TEXT NOT NULL, seen_again INTEGER NOT NULL DEFAULT 0, chase_count INTEGER NOT NULL DEFAULT 0,
    held TEXT, deadline_at INTEGER, sort_due_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE UNIQUE INDEX item_dedupe ON item(COALESCE(project_slug,''), dedupe_key) WHERE state_category IN ('open','active');
  CREATE INDEX item_deadline ON item(deadline_at);
  CREATE INDEX item_not_before ON item(not_before);
  CREATE INDEX item_project ON item(project_slug, state_category);
  CREATE TABLE label (
    id TEXT PRIMARY KEY, project_slug TEXT NOT NULL, name TEXT NOT NULL, handlers TEXT NOT NULL,
    next TEXT NOT NULL, one_at_a_time INTEGER NOT NULL DEFAULT 0, UNIQUE(project_slug, name));
  CREATE TABLE label_rule (
    id TEXT PRIMARY KEY, project_slug TEXT NOT NULL, kind TEXT NOT NULL,
    while_label_id TEXT NOT NULL REFERENCES label(id), add_label_id TEXT NOT NULL REFERENCES label(id));
  CREATE TABLE item_label (
    item_id TEXT NOT NULL REFERENCES item(id), label_id TEXT NOT NULL REFERENCES label(id), round INTEGER NOT NULL,
    added_at INTEGER NOT NULL, removed_at INTEGER, note TEXT);
  CREATE UNIQUE INDEX item_label_open ON item_label(item_id, label_id) WHERE removed_at IS NULL;
  CREATE INDEX item_label_item ON item_label(item_id, label_id);
  CREATE TABLE item_link (
    item_id TEXT NOT NULL REFERENCES item(id), kind TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(item_id, kind, ref));
  CREATE TABLE item_event (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL REFERENCES item(id), kind TEXT NOT NULL,
    actor TEXT NOT NULL, cause_seq INTEGER, data TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX item_event_item ON item_event(item_id, seq);
  CREATE INDEX item_event_kind ON item_event(kind, at);
  CREATE TABLE dispatch (
    id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES item(id), label_id TEXT NOT NULL REFERENCES label(id),
    round INTEGER NOT NULL, state TEXT NOT NULL, handler TEXT, job_id TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
    completion_message_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, relaunched INTEGER NOT NULL DEFAULT 0, background INTEGER,
    next_at INTEGER NOT NULL, claimed_at INTEGER, note TEXT, UNIQUE(item_id, label_id, round));
  CREATE INDEX dispatch_state ON dispatch(state, next_at);
  CREATE UNIQUE INDEX dispatch_job ON dispatch(job_id);
  CREATE TABLE duty (project_slug TEXT NOT NULL, duty TEXT NOT NULL, label_id TEXT, agent_slug TEXT NOT NULL);
  CREATE UNIQUE INDEX duty_one ON duty(project_slug, duty, COALESCE(label_id,''));
  CREATE TABLE tracker_session (project_slug TEXT PRIMARY KEY, session_id TEXT NOT NULL);`;

/** The schema 3 → 4 step. Runs inside the caller's transaction, except that foreign keys must already be switched off for the table rebuild. */
export function migrateToV4(d) {
  d.exec(OPERATION_V4);
  d.exec(`INSERT INTO operation_v4 (id,producer_key,input_hash,producer_kind,enrollment_id,request_id,request_revision,source_span,intent,agent,status,attempt_id,child_session_id,job_id,launch_message_id,result_message_id)
    SELECT id,producer_key,input_hash,'request',enrollment_id,request_id,request_revision,source_span,intent,agent,status,attempt_id,child_session_id,job_id,launch_message_id,result_message_id FROM operation`);
  d.exec("DROP INDEX IF EXISTS operation_scope");
  d.exec("DROP TABLE operation");
  d.exec("ALTER TABLE operation_v4 RENAME TO operation");
  d.exec("CREATE INDEX operation_scope ON operation(enrollment_id,request_id,request_revision,agent,status)");
  d.exec(TRACKER_TABLES);
}
