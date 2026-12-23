// OpenCode 2.6.7 no longer writes `recent` on a compaction record, and 2.0.30 requires it: after a rollback it answers 500 for the whole chat
// and drops new messages. 2.6.7 ignores the field, so filling it is safe on either version.
//
// scripts/self-update.sh reads this file BEFORE it swaps the release and runs it from memory just before restarting OpenCode: a rollback
// installs a release that doesn't carry it. So it imports only Node built-ins.

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** Give every completed compaction record in the history at `dbPath` an empty `recent` if it has none (a failed one needs none). Returns how many it filled. */
export function fillCompactionRecent(dbPath) {
  if (!existsSync(dbPath)) return 0;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 30000"); // OpenCode is still running and writing
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_message'").get()) return 0; // a V1 history
    // Found first, written by id: the search takes no write lock while OpenCode runs, and most of the time nothing is left to write.
    // The recursive part steps from chat to chat through the index; DISTINCT read a 16 GB history's whole index (65 s against 1 s).
    const missing = db
      .prepare(
        `WITH RECURSIVE chats(id) AS (
           SELECT min(session_id) FROM session_message
           UNION ALL SELECT (SELECT min(session_id) FROM session_message WHERE session_id > chats.id) FROM chats WHERE chats.id IS NOT NULL
         )
         SELECT m.id FROM chats JOIN session_message m ON m.session_id = chats.id AND m.type = 'compaction'
         WHERE json_extract(m.data, '$.status') = 'completed' AND json_extract(m.data, '$.recent') IS NULL`,
      )
      .all();
    const fill = db.prepare("UPDATE session_message SET data = json_set(data, '$.recent', '') WHERE id = ? AND json_extract(data, '$.recent') IS NULL");
    return missing.reduce((n, { id }) => n + Number(fill.run(id).changes), 0);
  } finally {
    db.close();
  }
}
