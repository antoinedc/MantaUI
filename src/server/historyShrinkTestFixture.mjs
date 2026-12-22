import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A V2-shaped history file (session_v2 + session_message) with half its conversations deleted: ~half the pages are free.
// `noRowidTable` adds a table with no primary key, for the rebuild's every-table row-count check.
export function makeHistory(dir, { name = "opencode.db", sessions = 20, perSession = 12, removeEveryOther = true, noRowidTable = false } = {}) {
  const path = join(dir, name);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);`);
  if (noRowidTable) db.exec("CREATE TABLE no_rowid_pk (a TEXT NOT NULL, b INTEGER);");
  const addSession = db.prepare("INSERT INTO session_v2 VALUES (?, ?)");
  const addMessage = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)");
  for (let s = 0; s < sessions; s++) {
    addSession.run(`ses_${s}`, `conversation ${s}`);
    for (let m = 0; m < perSession; m++) addMessage.run(`msg_${s}_${m}`, `ses_${s}`, m, `{"text":"${"x".repeat(3000)}"}`);
  }
  if (noRowidTable) db.prepare("INSERT INTO no_rowid_pk VALUES ('a', 1), ('b', 2)").run();
  if (removeEveryOther) {
    db.exec("DELETE FROM session_message WHERE CAST(substr(session_id, 5) AS INTEGER) % 2 = 0");
    db.exec("DELETE FROM session_v2 WHERE CAST(substr(id, 5) AS INTEGER) % 2 = 0");
  }
  db.close(); // the last connection closing checkpoints and removes the WAL, as a stopped opencode does
  return path;
}
