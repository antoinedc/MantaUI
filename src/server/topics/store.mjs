// store.mjs — the topic store (consolidated work, spec §2 as amended by §12). Its own SQLite file, `statePath("topics","state.sqlite")`, with its
// own `PRAGMA user_version`: the request store refuses to open above its own version, so a shared file would switch request tracking off on a
// box that rolls this release back. Nothing here touches the request store.
//
// Lazy: construction creates nothing. A file that is not a database, or carries a newer version, makes every call THROW a TopicStoreError; it is
// never replaced with an empty one. One connection, one writer; each unit of a run is applied in its own transaction.
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../../shared/paths.mjs";

export const TOPICS_SCHEMA_VERSION = 1;
/** Plan runs kept; older run rows (and their units) are deleted. A run that was applied is never pruned: undo by run id needs it. */
export const RUNS_KEPT = 5;
const BUSY_TIMEOUT_MS = 5000;

export class TopicStoreError extends Error {
  /** @param {"unsupported_version"|"unreadable"|"not_found"|"invalid_state"} code */
  constructor(code, message) {
    super(message);
    this.name = "TopicStoreError";
    this.code = code;
  }
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS topic (
    id TEXT PRIMARY KEY, project_slug TEXT NOT NULL, thread_key TEXT NOT NULL, title TEXT NOT NULL, title_source TEXT,
    created_at INTEGER, updated_at INTEGER, created_by TEXT NOT NULL, started_from TEXT, done_at INTEGER, done_kind TEXT,
    outcome_seen_at INTEGER, run_id TEXT);
  CREATE INDEX IF NOT EXISTS topic_project_done ON topic(project_slug, done_at);
  CREATE TABLE IF NOT EXISTS topic_message (
    session_id TEXT NOT NULL, message_id TEXT NOT NULL, topic_id TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER, run_id TEXT,
    PRIMARY KEY (session_id, message_id));
  CREATE INDEX IF NOT EXISTS topic_message_topic ON topic_message(topic_id);
  CREATE TABLE IF NOT EXISTS topic_move (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, message_id TEXT, from_topic TEXT, to_topic TEXT, at INTEGER, by TEXT);
  CREATE TABLE IF NOT EXISTS topic_source (session_id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, run_id TEXT);
  CREATE TABLE IF NOT EXISTS topic_outcome (
    topic_id TEXT PRIMARY KEY, asked TEXT, conclusion TEXT, started_at INTEGER, ended_at INTEGER, links TEXT, posted_message_id TEXT, source TEXT);
  CREATE TABLE IF NOT EXISTS topic_link (
    topic_id TEXT NOT NULL, kind TEXT NOT NULL, url TEXT NOT NULL, label TEXT, source TEXT, observed_at INTEGER, PRIMARY KEY (topic_id, url));
  CREATE TABLE IF NOT EXISTS project_thread (
    key TEXT PRIMARY KEY, project_slug TEXT UNIQUE, live_session_id TEXT, created_by TEXT, last_seen_at INTEGER, run_id TEXT);
  CREATE TABLE IF NOT EXISTS topic_migration (
    run_id TEXT PRIMARY KEY, version INTEGER NOT NULL, mode TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, report TEXT);
  CREATE TABLE IF NOT EXISTS topic_migration_unit (
    run_id TEXT NOT NULL, unit_key TEXT NOT NULL, state TEXT NOT NULL, plan TEXT, input_hash TEXT, error TEXT, PRIMARY KEY (run_id, unit_key));
  CREATE INDEX IF NOT EXISTS topic_migration_unit_state ON topic_migration_unit(run_id, state);
  CREATE TABLE IF NOT EXISTS topic_model_usage (day TEXT PRIMARY KEY, calls INTEGER NOT NULL, in_tokens INTEGER NOT NULL, out_tokens INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS topic_resort (run_id TEXT PRIMARY KEY, from_run_id TEXT NOT NULL, backup TEXT, started_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS topic_resort_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, unit_key TEXT NOT NULL, op TEXT NOT NULL, tbl TEXT NOT NULL, row TEXT);
  CREATE INDEX IF NOT EXISTS topic_resort_journal_run ON topic_resort_journal(run_id);
`;
/** Every table of the store, in the order their row counts are reported. */
export const TOPIC_TABLES = Object.freeze(["topic", "topic_message", "topic_move", "topic_source", "topic_outcome", "topic_link", "project_thread", "topic_migration", "topic_migration_unit", "topic_model_usage"]);

/** The tables a re-sort adds (additive, `CREATE TABLE IF NOT EXISTS`, no `user_version` bump: a box rolled back opens the file and ignores them). */
export const RESORT_TABLES = Object.freeze(["topic_resort", "topic_resort_journal"]);

const parse = (s) => (typeof s === "string" ? JSON.parse(s) : null);
/** Apply order of a run's units: project chats first (a topic names its chat), then everything else. */
const unitOrder = (plan) => (plan?.kind === "thread" ? 0 : 1);

/** Insert a row captured by `SELECT *` (column names come from the database itself). */
function putRow(h, tbl, row, replace) {
  const cols = Object.keys(row);
  h.run(`INSERT OR ${replace ? "REPLACE" : "IGNORE"} INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...cols.map((c) => row[c]));
}

/**
 * A run writes (and takes back) whole topics across project chats: every chat's revision moves, inside the same transaction, so no kept answer outlives it.
 * A box whose live tables don't exist yet keeps no answers.
 */
export function bumpThreads(h) {
  if (!h.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'thread_revision'")) return;
  h.run("INSERT INTO thread_revision (key, n) SELECT key, 1 FROM project_thread WHERE true ON CONFLICT(key) DO UPDATE SET n = n + 1");
}

/** What `topic_resort_journal` keeps so a re-sort can be taken back exactly: rows it deleted (`row`), the prior state of rows it changed or made (`was`), units it marked (`unit`). */
export const journalWriter = (h, runId, unitKey) => (op, tbl, payload) =>
  h.run("INSERT INTO topic_resort_journal (run_id, unit_key, op, tbl, row) VALUES (?,?,?,?,?)", runId, unitKey, op, tbl, payload == null ? null : JSON.stringify(payload));

/** Tables whose topic-bound rows go with a topic that is deleted (and come back with it). */
const TOPIC_BOUND = ["topic_outcome", "topic_note", "topic_link", "topic_link_check"];

/**
 * Take a re-sort run back, inside the caller's transaction: the rows it made go, the rows it deleted come back exactly as they were (journal), the links it
 * moved move back, the units it replaced are applied again. Rows a person's or Manta's later act put in (a membership whose reason is not `migration`, a
 * topic that holds one) are never removed, and a restored row never overwrites one that is there now.
 */
function undoResort(h, runId) {
  h.run("DELETE FROM topic_message WHERE run_id = ? AND reason = 'migration'", runId);
  h.run("DELETE FROM topic_source WHERE run_id = ?", runId);
  const doomed = h.all(
    `SELECT id FROM topic WHERE run_id = ? AND created_by = 'migration'
       AND NOT EXISTS (SELECT 1 FROM topic_message m WHERE m.topic_id = topic.id) AND NOT EXISTS (SELECT 1 FROM topic_source s WHERE s.topic_id = topic.id)`,
    runId,
  ).map((t) => t.id);
  for (const id of doomed) {
    for (const t of TOPIC_BOUND) h.run(`DELETE FROM ${t} WHERE topic_id = ?`, id);
    h.run("DELETE FROM topic WHERE id = ?", id);
  }
  const journal = h.all("SELECT * FROM topic_resort_journal WHERE run_id = ? ORDER BY seq DESC", runId);
  for (const e of journal) {
    const p = e.row == null ? null : JSON.parse(e.row);
    if (e.op === "row") putRow(h, e.tbl, p, false);
    else if (e.op === "was") {
      const where = Object.keys(p.key).map((c) => `"${c}" = ?`).join(" AND ");
      if (p.prior) putRow(h, e.tbl, p.prior, true);
      else h.run(`DELETE FROM "${e.tbl}" WHERE ${where}`, ...Object.values(p.key));
    } else if (e.op === "unit") h.run("UPDATE topic_migration_unit SET state = ? WHERE run_id = ? AND unit_key = ?", p.state, p.run_id, p.unit_key);
  }
  h.run("DELETE FROM topic_resort_journal WHERE run_id = ?", runId);
  h.run("DELETE FROM topic_replaced WHERE run_id = ?", runId);
  h.run("DELETE FROM topic_applied WHERE run_id = ?", runId);
  const threads = Number(h.run("DELETE FROM project_thread WHERE run_id = ? AND created_by = 'migration' AND NOT EXISTS (SELECT 1 FROM topic t WHERE t.thread_key = project_thread.key)", runId).changes);
  h.run("UPDATE topic_migration SET mode = 'undone' WHERE run_id = ?", runId);
  bumpThreads(h);
  return { undone: true, removed: { topic: doomed.length, project_thread: threads, restored: journal.filter((e) => e.op === "row").length } };
}

/** The project chat a topic of `project` belongs to: the one in the store (this run's chat units are applied first), else none. */
const threadKeyOf = (h, project) => h.get("SELECT key FROM project_thread WHERE project_slug = ?", project)?.key ?? "";

/** One unit's rows, written inside the caller's transaction (`h` is the connection's `{ get, all, run }`). */
export function applyUnitRows(h, runId, plan, at) {
  if (plan?.kind === "thread") {
    h.run("INSERT INTO project_thread (key, project_slug, live_session_id, created_by, last_seen_at, run_id) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING", plan.key, plan.project, plan.liveSessionId ?? null, "migration", at, runId);
    return;
  }
  for (const t of plan?.topics ?? []) {
    h.run(
      `INSERT INTO topic (id, project_slug, thread_key, title, title_source, created_at, updated_at, created_by, started_from, done_at, done_kind, outcome_seen_at, run_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET project_slug=excluded.project_slug, thread_key=excluded.thread_key, title=excluded.title, title_source=excluded.title_source,
         updated_at=excluded.updated_at, done_at=excluded.done_at, done_kind=excluded.done_kind, outcome_seen_at=excluded.outcome_seen_at
       WHERE topic.created_by = 'migration'`,
      t.id, t.project, plan.threadKey ?? threadKeyOf(h, t.project), t.title, t.titleSource ?? "migration", t.startedAt ?? at, at, "migration", null, t.doneAt ?? null, t.doneKind ?? null, t.outcomeSeenAt ?? null, runId,
    );
    if (t.outcome) {
      h.run(
        "INSERT INTO topic_outcome (topic_id, asked, conclusion, started_at, ended_at, links, posted_message_id, source) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(topic_id) DO NOTHING",
        t.id, t.outcome.asked ?? null, t.outcome.conclusion ?? null, t.outcome.startedAt ?? null, t.outcome.endedAt ?? null, "[]", null, "migration",
      );
    }
    for (const m of t.members ?? []) {
      // a membership the person changed (any reason but "migration") is never overwritten
      h.run(
        `INSERT INTO topic_message (session_id, message_id, topic_id, reason, at, run_id) VALUES (?,?,?,?,?,?)
         ON CONFLICT(session_id, message_id) DO UPDATE SET topic_id=excluded.topic_id, at=excluded.at WHERE topic_message.reason = 'migration'`,
        m.sessionId, m.messageId, t.id, "migration", m.at ?? at, runId,
      );
    }
    for (const sessionId of t.sourceSessions ?? []) {
      h.run("INSERT INTO topic_source (session_id, topic_id, run_id) VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET topic_id=excluded.topic_id WHERE topic_source.run_id IS NOT NULL", sessionId, t.id, runId);
    }
  }
}

/**
 * @param {{ path?: string, now?: () => number }} [deps]
 */
export function createTopicStore({ path = statePath("topics", "state.sqlite"), now = Date.now } = {}) {
  let db;

  function open() {
    if (db) return db;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(path), 0o700);
    let d;
    try {
      d = new DatabaseSync(path);
      d.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
      const version = Number(d.prepare("PRAGMA user_version").get().user_version);
      if (version > TOPICS_SCHEMA_VERSION) throw new TopicStoreError("unsupported_version", "the topic store was written by a newer version");
      if (version === 0 && d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get()) throw new TopicStoreError("unreadable", "the topic store is not a topic store");
      d.exec("PRAGMA journal_mode=WAL");
      d.exec(SCHEMA);
      if (version === 0) d.exec(`PRAGMA user_version=${TOPICS_SCHEMA_VERSION}`);
    } catch (e) {
      try { d?.close(); } catch { /* nothing to close */ }
      if (e instanceof TopicStoreError) throw e;
      throw new TopicStoreError("unreadable", `the topic store couldn't be opened: ${e?.message ?? e}`);
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      try { chmodSync(path + suffix, 0o600); } catch { /* the WAL files exist only while the connection is busy */ }
    }
    db = d;
    return db;
  }

  const get = (sql, ...a) => open().prepare(sql).get(...a);
  const all = (sql, ...a) => open().prepare(sql).all(...a).map((r) => ({ ...r })); // plain objects (node:sqlite rows have no prototype)
  const run = (sql, ...a) => open().prepare(sql).run(...a);
  function tx(fn) {
    const d = open();
    d.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      d.exec("COMMIT");
      return r;
    } catch (e) {
      try { d.exec("ROLLBACK"); } catch { /* the connection already rolled it back */ }
      throw e;
    }
  }

  const runRow = (r) => (r ? { runId: r.run_id, version: r.version, mode: r.mode, startedAt: r.started_at, finishedAt: r.finished_at ?? null, report: parse(r.report) } : null);
  const requireRun = (runId) => {
    const r = get("SELECT * FROM topic_migration WHERE run_id = ?", runId);
    if (!r) throw new TopicStoreError("not_found", `no sorting run ${runId}`);
    return r;
  };

  return {
    /** Where the file is (the re-sort's copy is made beside it). */
    path,
    /** Opens (creating) the file; THROWS a TopicStoreError for a newer or unreadable one. */
    ensure() { open(); return true; },

    startRun({ runId, version, startedAt = now() }) {
      run("INSERT INTO topic_migration (run_id, version, mode, started_at) VALUES (?,?,?,?)", runId, version, "plan", startedAt);
    },
    /** The newest run that has not finished (a restart resumes it), or null. */
    unfinishedRun() {
      return runRow(get("SELECT * FROM topic_migration WHERE mode = 'plan' AND finished_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1"));
    },
    /** The run named, else the newest one (`finishedOnly`: the newest that finished). Null when there is none. */
    latestRun({ runId, finishedOnly = false } = {}) {
      if (runId) return runRow(get("SELECT * FROM topic_migration WHERE run_id = ?", runId));
      return runRow(get(`SELECT * FROM topic_migration ${finishedOnly ? "WHERE finished_at IS NOT NULL AND mode <> 'undone'" : ""} ORDER BY started_at DESC, rowid DESC LIMIT 1`));
    },
    /**
     * The newest run that has begun to be applied and was not undone (mode `apply`, or at least one unit already `applied` — a crash can leave
     * a run half applied). The migration is applied ONCE: from then on this is the only run that is ever applied, and the planner starts no other.
     */
    appliedRun() {
      return runRow(
        get(
          `SELECT * FROM topic_migration m WHERE m.mode <> 'undone'
             AND (m.mode = 'apply' OR EXISTS (SELECT 1 FROM topic_migration_unit u WHERE u.run_id = m.run_id AND u.state = 'applied'))
           ORDER BY m.started_at DESC, m.rowid DESC LIMIT 1`,
        ),
      );
    },
    /** The newest run other than `runId` that was applied (or begun to be) and not undone, started before it: the run a re-sort replaces. */
    previousAppliedRun(runId) {
      const at = get("SELECT started_at, rowid AS rid FROM topic_migration WHERE run_id = ?", runId);
      if (!at) return null;
      return runRow(
        get(
          `SELECT * FROM topic_migration m WHERE m.run_id <> ? AND m.mode <> 'undone' AND (m.started_at < ? OR (m.started_at = ? AND m.rowid < ?))
             AND (m.mode = 'apply' OR EXISTS (SELECT 1 FROM topic_migration_unit u WHERE u.run_id = m.run_id AND u.state IN ('applied','replaced')))
           ORDER BY m.started_at DESC, m.rowid DESC LIMIT 1`,
          runId, at.started_at, at.started_at, at.rid,
        ),
      );
    },
    finishRun(runId, report, finishedAt = now()) {
      requireRun(runId);
      run("UPDATE topic_migration SET finished_at = ?, report = ? WHERE run_id = ?", finishedAt, JSON.stringify(report ?? null), runId);
    },
    /** Replace a run's report (units that were waiting got planned after the run finished). */
    setRunReport(runId, report) {
      requireRun(runId);
      run("UPDATE topic_migration SET report = ? WHERE run_id = ?", JSON.stringify(report ?? null), runId);
    },

    /** This run re-sorts a box that applied the older run `fromRunId`; `backup` is the verified copy made before it started. */
    markResort({ runId, fromRunId, backup = null, at = now() }) {
      requireRun(runId);
      run("INSERT INTO topic_resort (run_id, from_run_id, backup, started_at) VALUES (?,?,?,?) ON CONFLICT(run_id) DO NOTHING", runId, fromRunId, backup, at);
    },
    /** `{ fromRunId, backup, startedAt }` when the run is a re-sort, else null. */
    resortOf(runId) {
      const r = get("SELECT * FROM topic_resort WHERE run_id = ?", runId);
      return r ? { fromRunId: r.from_run_id, backup: r.backup ?? null, startedAt: r.started_at } : null;
    },

    /** Save one unit's plan (or its failure). Replaces an earlier row of the same unit in the same run. */
    savePlanUnit({ runId, unitKey, state = "planned", plan = null, inputHash = null, error = null }) {
      requireRun(runId);
      run(
        "INSERT INTO topic_migration_unit (run_id, unit_key, state, plan, input_hash, error) VALUES (?,?,?,?,?,?) ON CONFLICT(run_id, unit_key) DO UPDATE SET state=excluded.state, plan=excluded.plan, input_hash=excluded.input_hash, error=excluded.error",
        runId, unitKey, state, plan === null ? null : JSON.stringify(plan), inputHash, error,
      );
    },
    unitsOfRun(runId, { state } = {}) {
      const rows = state ? all("SELECT * FROM topic_migration_unit WHERE run_id = ? AND state = ? ORDER BY rowid", runId, state) : all("SELECT * FROM topic_migration_unit WHERE run_id = ? ORDER BY rowid", runId);
      return rows.map((r) => ({ unitKey: r.unit_key, state: r.state, plan: parse(r.plan), inputHash: r.input_hash, error: r.error }));
    },
    /** Units of a run that are waiting for the model's answer. */
    retryableCount(runId) {
      return Number(get("SELECT count(*) AS n FROM topic_migration_unit WHERE run_id = ? AND state = 'waiting'", runId).n);
    },
    /** The newest saved plan of this unit from any OTHER run (the one a re-run reuses when nothing it read has changed). */
    previousUnit(unitKey, { exceptRunId } = {}) {
      const r = get(
        "SELECT u.*, m.version AS version FROM topic_migration_unit u JOIN topic_migration m ON m.run_id = u.run_id WHERE u.unit_key = ? AND u.state = 'planned' AND u.run_id <> ? ORDER BY m.started_at DESC, m.rowid DESC LIMIT 1",
        unitKey, exceptRunId ?? "",
      );
      return r ? { runId: r.run_id, version: r.version, plan: parse(r.plan), inputHash: r.input_hash } : null;
    },

    /**
     * Write a run's plan into the topic tables, one unit per transaction. A throw inside a unit rolls back that unit only; it is marked `failed`
     * with the reason and the next unit goes on. Safe to call twice (rows are upserted; a membership the person changed is never overwritten).
     * @returns {{ applied: number, failed: { unitKey: string, error: string }[] }}
     */
    applyRun(runId, { at = now() } = {}) {
      const r = requireRun(runId);
      if (r.mode === "undone") throw new TopicStoreError("invalid_state", `sorting run ${runId} was undone`);
      const units = all("SELECT unit_key, plan FROM topic_migration_unit WHERE run_id = ? AND state IN ('planned','applied') ORDER BY rowid", runId)
        .map((u) => ({ unitKey: u.unit_key, plan: parse(u.plan) }))
        .sort((a, b) => unitOrder(a.plan) - unitOrder(b.plan));
      let applied = 0;
      const failed = [];
      for (const u of units) {
        try {
          tx(() => {
            applyUnitRows({ get, all, run }, runId, u.plan, at);
            bumpThreads({ get, run });
            run("UPDATE topic_migration_unit SET state = 'applied', error = NULL WHERE run_id = ? AND unit_key = ?", runId, u.unitKey);
          });
          applied++;
        } catch (e) {
          const error = String(e?.message ?? e);
          failed.push({ unitKey: u.unitKey, error });
          run("UPDATE topic_migration_unit SET state = 'failed', error = ? WHERE run_id = ? AND unit_key = ?", error, runId, u.unitKey);
        }
      }
      run("UPDATE topic_migration SET mode = 'apply' WHERE run_id = ?", runId);
      return { applied, failed };
    },

    /**
     * Take a run back: delete every row it added except memberships the person changed (their reason is not `migration`) and any topic that still
     * holds one, then mark the run `undone`. A run that only planned has no rows: it is just marked. Undoing twice does nothing the second time.
     * @returns {{ undone: boolean, removed: Record<string, number> }}
     */
    undoRun(runId) {
      const r = requireRun(runId);
      if (r.mode === "undone") return { undone: false, removed: {} };
      if (get("SELECT 1 AS x FROM topic_resort WHERE run_id = ?", runId)) {
        // a re-sort run: its own undo, from the journal (it needs the live tables, which the caller has created: a re-sort only runs on a box that applied one)
        if (!get("SELECT 1 AS x FROM topic_resort_journal WHERE run_id = ? LIMIT 1", runId) && all("SELECT 1 FROM topic_migration_unit WHERE run_id = ? AND state = 'applied'", runId).length) {
          throw new TopicStoreError("invalid_state", `the undo journal of sorting run ${runId} has been pruned; restore the copy made before the re-sort instead`);
        }
        return tx(() => undoResort({ get, all, run }, runId));
      }
      return tx(() => {
        const removed = {};
        removed.topic_message = Number(run("DELETE FROM topic_message WHERE run_id = ? AND reason = 'migration'", runId).changes);
        removed.topic_source = Number(run("DELETE FROM topic_source WHERE run_id = ?", runId).changes);
        const doomed = all(
          `SELECT id FROM topic WHERE run_id = ? AND created_by = 'migration'
             AND NOT EXISTS (SELECT 1 FROM topic_message m WHERE m.topic_id = topic.id)
             AND NOT EXISTS (SELECT 1 FROM topic_source s WHERE s.topic_id = topic.id)`,
          runId,
        ).map((t) => t.id);
        for (const id of doomed) {
          run("DELETE FROM topic_outcome WHERE topic_id = ?", id);
          run("DELETE FROM topic_link WHERE topic_id = ?", id);
          run("DELETE FROM topic WHERE id = ?", id);
        }
        removed.topic = doomed.length;
        removed.project_thread = Number(
          run("DELETE FROM project_thread WHERE run_id = ? AND created_by = 'migration' AND NOT EXISTS (SELECT 1 FROM topic t WHERE t.thread_key = project_thread.key)", runId).changes,
        );
        run("UPDATE topic_migration SET mode = 'undone' WHERE run_id = ?", runId);
        bumpThreads({ get, run });
        return { undone: true, removed };
      });
    },

    /** Delete the run rows (and their units) older than the `keep` newest. A run that was applied stays: undo by run id needs it. */
    pruneRuns(keep = RUNS_KEPT) {
      return tx(() => {
        const old = all("SELECT run_id FROM topic_migration ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET ?", keep).map((x) => x.run_id);
        let pruned = 0;
        for (const id of old) {
          // an applied run stays (undo by run id needs it), and so does one whose units a later run replaced
          if (get("SELECT mode FROM topic_migration WHERE run_id = ?", id)?.mode === "apply" || get("SELECT 1 AS x FROM topic_migration_unit WHERE run_id = ? AND state IN ('applied','replaced') LIMIT 1", id)) continue;
          run("DELETE FROM topic_migration_unit WHERE run_id = ?", id);
          run("DELETE FROM topic_migration WHERE run_id = ?", id);
          pruned++;
        }
        return pruned;
      });
    },

    /** Drop the undo journals of re-sorts older than `keepMs`: the copy made before the re-sort is the last resort after that. Returns the rows removed. */
    pruneResortJournal({ keepMs, at = now() }) {
      return Number(run("DELETE FROM topic_resort_journal WHERE run_id IN (SELECT run_id FROM topic_resort WHERE started_at < ?)", at - keepMs).changes);
    },

    /** Model calls booked on one day (`YYYY-MM-DD`, UTC), across every run: the daily cap reads it, so a restart does not forget what was spent. */
    modelUsage(day) {
      const r = get("SELECT calls, in_tokens, out_tokens FROM topic_model_usage WHERE day = ?", day);
      return { calls: r?.calls ?? 0, inTokens: r?.in_tokens ?? 0, outTokens: r?.out_tokens ?? 0 };
    },
    addModelUsage(day, { calls = 0, inTokens = 0, outTokens = 0 }) {
      run(
        "INSERT INTO topic_model_usage (day, calls, in_tokens, out_tokens) VALUES (?,?,?,?) ON CONFLICT(day) DO UPDATE SET calls=calls+excluded.calls, in_tokens=in_tokens+excluded.in_tokens, out_tokens=out_tokens+excluded.out_tokens",
        day, calls, inTokens, outTokens,
      );
    },

    /**
     * Stage 3a's accessor: run `fn` on this connection, so the live tables (liveStore.mjs) share the one writer and the one file.
     * `write` is one transaction (a throw rolls it back); `read` is not. `fn` gets `{ get, all, run, exec }`.
     */
    read: (fn) => fn({ get, all, run, exec: (sql) => open().exec(sql) }),
    write: (fn) => tx(() => fn({ get, all, run, exec: (sql) => open().exec(sql) })),

    /** Row counts of every table that exists in the file (the topic store's, the live tables', the re-sort's): what a verified copy must match. */
    countAllTables() {
      const names = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
      return Object.fromEntries(names.map((t) => [t, Number(get(`SELECT count(*) AS n FROM "${t}"`).n)]));
    },
    /** Row counts per table (tests, the corpus gate). */
    rowCounts() {
      return Object.fromEntries(TOPIC_TABLES.map((t) => [t, Number(get(`SELECT count(*) AS n FROM ${t}`).n)]));
    },
    /** Read rows (tests, the corpus gate). */
    query(sql, ...params) { return all(sql, ...params); },
    close() {
      if (db) db.close();
      db = undefined;
    },
  };
}
