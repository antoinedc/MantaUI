// The hourly prune of stale autopilot sessions against the OpenCode V2 layout. It failed every run after the V2 upgrade ("no such table: session"): it still read
// the V1 tables. The database here is built in a temp dir with the V2 tables as a real 2.0.x store declares them; the script is always pointed at it through
// OPENCODE_DB, never at the box's own database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./opencode-prune-autopilot-sessions.py", import.meta.url));
const HOUR = 3_600_000;
const python = spawnSync("python3", ["--version"]);

// The tables the prune reads or deletes from, as the live V2 database declares them (columns the prune never touches included).
const V2_SCHEMA = `
  CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, fork_session_id text, fork_boundary text, slug text NOT NULL,
    directory text NOT NULL, path text, title text, version text NOT NULL, share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text,
    metadata text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL,
    tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL, revert text, permission text, agent text, model text, time_created integer NOT NULL,
    time_updated integer NOT NULL, time_idle integer, time_viewed integer, idle_outcome text, time_compacting integer, time_archived integer, time_suspended integer,
    resume_attempts integer DEFAULT 0 NOT NULL);
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, type text NOT NULL, seq integer NOT NULL,
    time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE session_pending (id text PRIMARY KEY, session_id text NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, type text NOT NULL, data text NOT NULL, delivery text,
    admitted_seq integer NOT NULL, time_created integer NOT NULL);
  CREATE TABLE session_inbox (id text PRIMARY KEY, session_id text NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, type text NOT NULL, payload text NOT NULL,
    delivery text NOT NULL, enqueued_seq integer NOT NULL, time_created integer NOT NULL);
  CREATE TABLE instruction_entry (session_id text NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE, key text NOT NULL, value text, removed integer DEFAULT false NOT NULL,
    time_created integer NOT NULL, time_updated integer NOT NULL, PRIMARY KEY(session_id, key));
  CREATE TABLE instruction_state (session_id text PRIMARY KEY REFERENCES session_v2(id) ON DELETE CASCADE, epoch_start integer NOT NULL, through_seq integer NOT NULL,
    initial_values text NOT NULL, current_values text NOT NULL);
  CREATE TABLE event_sequence (aggregate_id text PRIMARY KEY, seq integer NOT NULL, owner_id text);
  CREATE TABLE event (id text PRIMARY KEY, aggregate_id text NOT NULL REFERENCES event_sequence(aggregate_id) ON DELETE CASCADE, seq integer NOT NULL, created integer DEFAULT 0 NOT NULL,
    type text NOT NULL, data text NOT NULL);`;

const TABLES = ["session_v2", "session_message", "session_pending", "session_inbox", "instruction_entry", "instruction_state", "event_sequence", "event"];

/** A V2 store with three sessions, each holding one row in every table that hangs off a session. */
function store() {
  const dir = mkdtempSync(join(tmpdir(), "manta-prune-"));
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec(V2_SCHEMA);
  const now = Date.now();
  const session = (id, directory, updated) => {
    db.prepare("INSERT INTO session_v2(id,project_id,slug,directory,version,time_created,time_updated) VALUES (?,?,?,?,?,?,?)").run(id, "p", id, directory, "2.0.30", updated - 1000, updated);
    db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)").run(`m_${id}`, id, "user", 1, updated, updated, "{}");
    db.prepare("INSERT INTO session_pending VALUES (?,?,?,?,?,?,?)").run(`p_${id}`, id, "prompt", "{}", null, 1, updated);
    db.prepare("INSERT INTO session_inbox VALUES (?,?,?,?,?,?,?)").run(`i_${id}`, id, "x", "{}", "now", 1, updated);
    db.prepare("INSERT INTO instruction_entry VALUES (?,?,?,?,?,?)").run(id, "k", "v", 0, updated, updated);
    db.prepare("INSERT INTO instruction_state VALUES (?,?,?,?,?)").run(id, 0, 0, "{}", "{}");
    db.prepare("INSERT INTO event_sequence VALUES (?,?,?)").run(id, 1, null);
    db.prepare("INSERT INTO event VALUES (?,?,?,?,?,?)").run(`e_${id}`, id, 1, updated, "x", "{}");
  };
  session("ses_old_autopilot", "/home/dev/multica_workspaces/ws1/task", now - 5 * HOUR);
  session("ses_fresh_autopilot", "/home/dev/multica_workspaces/ws1/task", now - 1 * HOUR);
  session("ses_old_project", "/home/dev/projects/app", now - 50 * HOUR);
  return { db, run: () => execFileSync("python3", [SCRIPT], { env: { ...process.env, OPENCODE_DB: path, PRUNE_TTL_HOURS: "2" }, encoding: "utf8" }),
    close() { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const sessionsIn = (db, table) => db.prepare(`SELECT ${table === "session_v2" ? "id" : table.startsWith("event") ? "aggregate_id" : "session_id"} AS s FROM ${table} ORDER BY 1`).all().map((r) => r.s);

test("a stale autopilot session goes with every row that hangs off it; a fresh one and a real project's stay", { skip: python.status !== 0 && "python3 is not installed" }, () => {
  const s = store();
  try {
    const out = s.run();
    assert.match(out, /pruned ttl=2h: sessions=1 messages=1 pending=1 inbox=1 \| remaining sessions=2/);
    for (const table of TABLES) assert.deepEqual(sessionsIn(s.db, table), ["ses_fresh_autopilot", "ses_old_project"], table);
  } finally { s.close(); }
});

test("with nothing stale it says so, deletes nothing and does not fail", { skip: python.status !== 0 && "python3 is not installed" }, () => {
  const s = store();
  try {
    s.db.prepare("UPDATE session_v2 SET time_updated=? WHERE id='ses_old_autopilot'").run(Date.now());
    assert.match(s.run(), /nothing to prune \(ttl=2h, total=3\)/);
    assert.equal(sessionsIn(s.db, "session_v2").length, 3);
  } finally { s.close(); }
});
