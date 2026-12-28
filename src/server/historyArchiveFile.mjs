// historyArchiveFile.mjs — the compressed conversation archive (#93): the file's format and the ONE reader seam.
// Design: docs/reviews/2026-12-24-fix-design-history-archive.md.
//
// `opencode-archive.db` sits beside OpenCode's history file (its real path) and holds, per conversation, the same two tables
// (`session_v2`, `session_message`, the message text gzipped), its rows of three side tables and OpenCode's own session record
// (`info`, which its import needs). Only Manta writes it, only from a worker thread (historyArchiveWorker.mjs).
//
// READERS: `attachArchive` attaches it to a read-only handle and shadows the two tables with TEMP views over both files, so a
// reader's SQL needs no change. LIVE WINS: an archived row counts only when the live file has no such conversation.

import { chmodSync, existsSync, realpathSync, renameSync, rmSync, statSync, closeSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const ARCHIVE_FILE = "opencode-archive.db";

/** The archive's path: beside the history file's real path. */
export function archivePath(livePath) {
  let real = livePath;
  try {
    real = realpathSync(livePath);
  } catch {
    /* no such file (a test double's path): beside the path as given */
  }
  return join(dirname(real), ARCHIVE_FILE);
}

/** What identifies the archive beside `livePath`, or null when there is none: a handle opened under another stamp is reopened. */
export function archiveStamp(livePath) {
  if (!livePath) return null;
  try {
    const st = statSync(archivePath(livePath));
    return `${st.dev}:${st.ino}`;
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

const unpack = (blob, onUnpack) => {
  if (blob == null) return null;
  const bytes = gunzipSync(blob);
  onUnpack?.(bytes.length);
  return bytes.toString("utf8");
};
const pack = (text) => (text == null ? null : gzipSync(Buffer.from(text, "utf8")));

const TABLES = ["session_v2", "session_message"];
const columns = (db, schema, table) => db.prepare(`PRAGMA ${schema}.table_info("${table}")`).all();
const KEY_COLUMNS = "id, session_id, type, time_created";

/** Which archived rows count: those of a conversation the live file doesn't have. `key` is the column naming the conversation. */
const archivedOnly = (key) => `NOT EXISTS (SELECT 1 FROM main.session_v2 l WHERE l.id = a.${key})`;

/**
 * THE reader seam, for a read-only handle on the history file at `livePath`. No archive file: the tables stay plain (only
 * `session_message_keys` is added). An archive that can't be opened THROWS: a reader must report "unavailable", never answer from a
 * silently shorter history.
 *
 * Returns `fresh()`: false once the handle must be reopened — an archive has appeared, or a column was added to either file (the views
 * name their columns).
 *
 * `session_message_keys` is the messages without their text: a walk along the time index must not unpack every older message first.
 *
 * `onUnpack(bytes)`: told of every archived text the handle's queries unpack; what it throws stops the query.
 */
export function attachArchive(db, livePath, { onUnpack } = {}) {
  // a test double that is no SQLite handle has nothing to attach to
  if (typeof db?.exec !== "function" || typeof db?.prepare !== "function") return () => true;
  const stamp = archiveStamp(livePath);
  if (stamp === null) {
    db.exec(`CREATE TEMP VIEW IF NOT EXISTS session_message_keys AS SELECT ${KEY_COLUMNS} FROM main.session_message`);
    return () => archiveStamp(livePath) === null;
  }
  db.function("history_unz", { deterministic: true }, (blob) => unpack(blob, onUnpack));
  db.prepare("ATTACH DATABASE ? AS arch").run(archivePath(livePath));
  for (const table of TABLES) {
    const live = columns(db, "main", table).map((c) => c.name);
    const kept = columns(db, "arch", table).map((c) => c.name);
    if (kept.length === 0) throw new Error(`the conversation archive has no ${table} table`);
    const all = [...live, ...kept.filter((c) => !live.includes(c))];
    const liveArm = all.map((c) => (live.includes(c) ? `"${c}"` : `NULL AS "${c}"`)).join(", ");
    const keptArm = all
      .map((c) => {
        if (!kept.includes(c)) return `NULL AS "${c}"`;
        if (table === "session_message" && c === "data") return `CAST(history_unz(a.data) AS TEXT) AS "data"`;
        return `a."${c}"`;
      })
      .join(", ");
    const key = table === "session_v2" ? "id" : "session_id";
    db.exec(`CREATE TEMP VIEW ${table} AS SELECT ${liveArm} FROM main.${table} UNION ALL SELECT ${keptArm} FROM arch.${table} a WHERE ${archivedOnly(key)}`);
  }
  db.exec(
    `CREATE TEMP VIEW session_message_keys AS SELECT ${KEY_COLUMNS} FROM main.session_message
     UNION ALL SELECT ${KEY_COLUMNS} FROM arch.session_message a WHERE ${archivedOnly("session_id")}`,
  );
  const main = db.prepare("PRAGMA main.schema_version");
  const arch = db.prepare("PRAGMA arch.schema_version");
  const versions = () => `${main.get()?.schema_version}/${arch.get()?.schema_version}`;
  const opened = versions();
  return () => archiveStamp(livePath) === stamp && versions() === opened;
}

export function hasArchive(db) {
  return db.prepare("PRAGMA database_list").all().some((r) => r.name === "arch");
}

// ---------------------------------------------------------------------------
// Writing (a worker thread only: historyArchiveWorker.mjs)
// ---------------------------------------------------------------------------

/** The conversation's rows in these tables are kept in the archive too (never read by the app; kept so nothing is lost). */
const SIDE_TABLES = { instruction_state: "session_id", event_sequence: "aggregate_id", job: "session_id" };

function declare(column) {
  const type = column.type || "";
  return `"${column.name}" ${column.name === "data" ? "BLOB" : type}${column.name === "id" ? " PRIMARY KEY" : ""}`;
}

/** A new archive is built aside and renamed into place: one that exists always has its whole schema. */
function createArchive(sqlite, live, path) {
  const partial = `${path}.partial`;
  for (const suffix of ["", "-wal", "-shm"]) rmSync(partial + suffix, { force: true });
  closeSync(openSync(partial, "w", 0o600));
  chmodSync(partial, 0o600);
  const db = new sqlite.DatabaseSync(partial);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    for (const table of TABLES) {
      db.exec(`CREATE TABLE ${table} (${columns(live, "main", table).map(declare).join(", ")})`);
      const indexes = live.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table);
      for (const { sql } of indexes) db.exec(sql);
    }
    db.exec("CREATE TABLE side_row (session_id TEXT NOT NULL, tbl TEXT NOT NULL, row BLOB NOT NULL); CREATE INDEX side_row_session_idx ON side_row (session_id)");
    db.exec("CREATE TABLE info (session_id TEXT PRIMARY KEY, json TEXT NOT NULL)");
  } finally {
    db.close();
  }
  renameSync(partial, path);
}

function openForWrite(sqlite, path) {
  const db = new sqlite.DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL");
  return db;
}

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function removeRows(db, id) {
  db.prepare("DELETE FROM session_message WHERE session_id = ?").run(id);
  db.prepare("DELETE FROM session_v2 WHERE id = ?").run(id);
  db.prepare("DELETE FROM side_row WHERE session_id = ?").run(id);
  db.prepare("DELETE FROM info WHERE session_id = ?").run(id);
}

/**
 * Copy these conversations from the history file into the archive, in one transaction. `sessions`: `[{ id, info }]`, `info` being
 * OpenCode's own session record. The history file is only read. A column the archive lacks is added.
 */
export function copyToArchive(sqlite, { livePath, sessions }) {
  const path = archivePath(livePath);
  const live = new sqlite.DatabaseSync(livePath, { readOnly: true });
  try {
    live.exec("PRAGMA busy_timeout = 5000");
    if (!existsSync(path)) createArchive(sqlite, live, path);
    const db = openForWrite(sqlite, path);
    try {
      const inserts = {};
      for (const table of TABLES) {
        const liveColumns = columns(live, "main", table);
        const have = new Set(columns(db, "main", table).map((c) => c.name));
        for (const c of liveColumns) if (!have.has(c.name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${declare(c)}`);
        const names = liveColumns.map((c) => c.name);
        const insert = db.prepare(`INSERT INTO ${table} (${names.map((c) => `"${c}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`);
        inserts[table] = (row) => insert.run(...names.map((c) => (table === "session_message" && c === "data" ? pack(row[c]) : row[c])));
      }
      const sides = Object.entries(SIDE_TABLES).filter(([t]) => columns(live, "main", t).length > 0);
      const side = db.prepare("INSERT INTO side_row (session_id, tbl, row) VALUES (?, ?, ?)");
      const info = db.prepare("INSERT INTO info (session_id, json) VALUES (?, ?)");
      live.exec("BEGIN");
      transaction(db, () => {
        for (const s of sessions) {
          const row = live.prepare("SELECT * FROM session_v2 WHERE id = ?").get(s.id);
          if (!row) throw new Error(`no conversation ${s.id} in the history file`);
          removeRows(db, s.id);
          inserts.session_v2(row);
          for (const m of live.prepare("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq").iterate(s.id)) inserts.session_message(m);
          for (const [table, key] of sides) {
            for (const r of live.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).all(s.id)) side.run(s.id, table, pack(JSON.stringify(r)));
          }
          info.run(s.id, JSON.stringify(s.info));
        }
      });
      live.exec("COMMIT");
    } finally {
      db.close();
    }
  } finally {
    live.close();
  }
}

/** Drop the archived copy of these conversations. */
export function removeFromArchive(sqlite, { livePath, ids }) {
  const path = archivePath(livePath);
  if (!existsSync(path)) return;
  const db = openForWrite(sqlite, path);
  try {
    transaction(db, () => {
      for (const id of ids) removeRows(db, id);
    });
  } finally {
    db.close();
  }
}

/** OpenCode's tables whose rows of a conversation are archived with it. Rows in any other table keep a conversation where it is. */
const ARCHIVED_TABLES = new Set(["session_v2", "session_message", "instruction_state", "event_sequence", "job"]);

/** The conversations (of `ids`, or all) that another table holds rows for. */
export function withOtherData(db, ids) {
  const out = new Set();
  for (const { name } of db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all()) {
    if (ARCHIVED_TABLES.has(name)) continue;
    for (const { name: column } of db.prepare(`PRAGMA main.table_info("${name}")`).all()) {
      if (column !== "session_id" && column !== "aggregate_id") continue;
      const only = ids ? ` AND "${column}" IN (${ids.map(() => "?").join(",")})` : "";
      for (const r of db.prepare(`SELECT DISTINCT "${column}" AS id FROM main."${name}" WHERE "${column}" IS NOT NULL${only}`).all(...(ids ?? []))) out.add(r.id);
    }
  }
  return out;
}

/**
 * The conversations of `ids` whose archived copy is NOT exactly what the history file holds: every column of the conversation and of each
 * message (the message text unpacked, compared byte for byte), and every side row. A column only the archive has is ignored.
 *
 * `alone`: about to be deleted by itself, so it also differs when it has a child or rows in another table: a delete would take those too,
 * and neither is in the archive.
 */
export function verifyArchived(sqlite, { livePath, ids, alone = false }) {
  const live = new sqlite.DatabaseSync(livePath, { readOnly: true });
  let db;
  try {
    live.exec("PRAGMA busy_timeout = 5000; BEGIN");
    db = new sqlite.DatabaseSync(archivePath(livePath), { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    const child = live.prepare("SELECT 1 AS x FROM session_v2 WHERE parent_id = ?");
    const other = alone ? withOtherData(live, ids) : new Set();
    return ids.filter((id) => !sameConversation(live, db, id) || (alone && (other.has(id) || child.get(id) !== undefined)));
  } finally {
    db?.close();
    live.close();
  }
}

const bytes = (v) => (v == null ? null : Buffer.from(v));
const sameValue = (a, b) => (a instanceof Uint8Array || b instanceof Uint8Array ? a != null && b != null && bytes(a).equals(bytes(b)) : a === b);
const sameRow = (live, kept) =>
  Boolean(kept) &&
  Object.keys(live).every((c) =>
    // only message text is stored packed
    c === "data" && "session_id" in live ? gunzipSync(kept.data).equals(Buffer.from(live.data)) : sameValue(live[c], kept[c]),
  );

function sameConversation(live, db, id) {
  const row = live.prepare("SELECT * FROM session_v2 WHERE id = ?").get(id);
  if (!row || !sameRow(row, db.prepare("SELECT * FROM session_v2 WHERE id = ?").get(id))) return false;
  const count = db.prepare("SELECT count(*) AS n FROM session_message WHERE session_id = ?").get(id).n;
  const one = db.prepare("SELECT * FROM session_message WHERE id = ? AND session_id = ?");
  let seen = 0;
  for (const m of live.prepare("SELECT * FROM session_message WHERE session_id = ?").iterate(id)) {
    if (!sameRow(m, one.get(m.id, id))) return false;
    seen++;
  }
  if (seen !== count) return false;
  const kept = db.prepare("SELECT tbl, row FROM side_row WHERE session_id = ?").all(id).map((r) => `${r.tbl} ${unpack(r.row)}`);
  const now = [];
  for (const [table, key] of Object.entries(SIDE_TABLES)) {
    if (columns(live, "main", table).length === 0) continue;
    for (const r of live.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).all(id)) now.push(`${table} ${JSON.stringify(r)}`);
  }
  return kept.sort().join("\n") === now.sort().join("\n");
}

/**
 * Copy (copyToArchive), then read the copy back from disk and compare it. A difference drops the copy and throws.
 * @returns {{ messages: number, liveBytes: number, archivedBytes: number }}
 */
export function copyVerified(sqlite, { livePath, sessions }) {
  copyToArchive(sqlite, { livePath, sessions });
  const ids = sessions.map((s) => s.id);
  const wrong = verifyArchived(sqlite, { livePath, ids });
  if (wrong.length) {
    removeFromArchive(sqlite, { livePath, ids });
    throw new Error(`the archived copy differs from the history file: ${wrong.join(", ")}`);
  }
  const db = new sqlite.DatabaseSync(archivePath(livePath), { readOnly: true });
  const live = new sqlite.DatabaseSync(livePath, { readOnly: true });
  try {
    const marks = ids.map(() => "?").join(",");
    const size = (d) => d.prepare(`SELECT count(*) AS n, coalesce(sum(length(CAST(data AS BLOB))), 0) AS bytes FROM session_message WHERE session_id IN (${marks})`).get(...ids);
    const before = size(live);
    return { messages: before.n, liveBytes: before.bytes, archivedBytes: size(db).bytes };
  } finally {
    live.close();
    db.close();
  }
}
