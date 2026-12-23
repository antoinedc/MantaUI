// OpenCode 2.6.7 no longer writes `recent` on a compaction record, and 2.0.30 requires it: after a rollback it answers 500 for the whole chat
// and drops new messages. 2.6.7 ignores the field, so filling it is safe on either version.
//
// scripts/self-update.sh reads this file BEFORE it swaps the release and runs it from memory just before restarting OpenCode: a rollback
// installs a release that doesn't carry it. So it imports only Node built-ins.

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** Give every compaction record in the history at `dbPath` an empty `recent` if it has none. Returns how many it filled. */
export function fillCompactionRecent(dbPath) {
  if (!existsSync(dbPath)) return 0;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 30000"); // OpenCode is still running and writing
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_message'").get()) return 0; // a V1 history
    // Through the (session_id, type) index: a history is tens of GB and this must not read all of it.
    return Number(
      db
        .prepare(
          "UPDATE session_message SET data = json_set(data, '$.recent', '') WHERE session_id IN (SELECT DISTINCT session_id FROM session_message) AND type = 'compaction' AND json_extract(data, '$.recent') IS NULL",
        )
        .run().changes,
    );
  } finally {
    db.close();
  }
}
