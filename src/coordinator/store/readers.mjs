// The box's history readers over the coordinator's store (dbTasks.mjs): a read-only handle where the store's two views have the engine's
// names, so a query written for OpenCode's database runs here unchanged. Opened per read and closed after it.
import { existsSync } from "node:fs";
import { statePath } from "../../shared/paths.mjs";

/** The store's file, or null when there is none: a box that never ran a task on a machine reads nothing and creates nothing. */
export function storeFile() {
  const path = statePath("coordinator.sqlite");
  return existsSync(path) ? path : null;
}

// What a reader may see: not deleted, and not a conversation on this box's own engine (`source: "local"`), which OpenCode's database
// already holds.
const SHOWN = `
  SELECT c.id, c.session_id FROM main.conv c
  WHERE c.session_id IS NOT NULL
    AND json_extract(c.data, '$.closed') IS NOT 1
    AND json_extract(c.data, '$.conv.open.workdir.source') IS NOT 'local'`;
// Nor one of an abandoned run (that task runs on the box instead), except for usage: what its machine spent stays counted.
const NOT_ABANDONED = `
    AND NOT EXISTS (SELECT 1 FROM main.run r WHERE r.key = c.run_key AND json_extract(r.data, '$.abandoned') IS 1)`;

export function openStoreReader(path, { abandoned = false } = {}) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`CREATE TEMP TABLE shown (conv_id TEXT PRIMARY KEY, session_id TEXT); INSERT INTO temp.shown ${SHOWN}${abandoned ? "" : NOT_ABANDONED};`);
    db.exec("CREATE INDEX temp.shown_session ON shown (session_id); CREATE TEMP TABLE folder (directory TEXT PRIMARY KEY, project_id TEXT);");
    // the store knows a project by its slug; `folder` (mapProjects) puts OpenCode's id over it
    const columns = db.prepare("PRAGMA main.table_info(session_v2)").all().map((c) => (c.name === "project_id" ? "COALESCE(f.project_id, s.project_id) AS project_id" : `s.${c.name}`));
    db.exec(`CREATE TEMP VIEW session_v2 AS SELECT ${columns.join(", ")} FROM main.session_v2 s LEFT JOIN temp.folder f ON f.directory = s.directory
      WHERE s.slug IN (SELECT conv_id FROM temp.shown)`);
    db.exec("CREATE TEMP VIEW session_message AS SELECT * FROM main.session_message WHERE session_id IN (SELECT session_id FROM temp.shown)");
    // the name the window walk reads (dbTasks.windowEdge); OpenCode's handle has its own (historyArchiveFile.attachArchive)
    db.exec("CREATE TEMP VIEW session_message_keys AS SELECT id, session_id, type, time_created FROM session_message");
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

/** Give each of the store's sessions the project id OpenCode (`engine`) has for its folder, so one project filter finds both. */
export function mapProjects(store, engine) {
  const dirs = store.prepare("SELECT DISTINCT directory FROM session_v2 WHERE directory <> ''").all().map((r) => r.directory);
  if (dirs.length === 0) return;
  const ids = new Map(); // newest session of a folder wins
  const rows = engine
    .prepare(`SELECT directory, project_id FROM session_v2 WHERE project_id <> 'global' AND directory IN (${dirs.map(() => "?").join(",")}) ORDER BY time_created`)
    .all(...dirs);
  for (const r of rows) ids.set(r.directory, r.project_id);
  const linked = engine.prepare(
    "SELECT project_id AS id FROM project_directory WHERE directory = ? AND project_id <> 'global' UNION SELECT id FROM project WHERE worktree = ? AND id <> 'global' LIMIT 1",
  );
  const insert = store.prepare("INSERT INTO temp.folder (directory, project_id) VALUES (?, ?)");
  for (const dir of dirs) {
    const id = ids.get(dir) ?? linked.get(dir, dir)?.id;
    if (id) insert.run(dir, id);
  }
}
