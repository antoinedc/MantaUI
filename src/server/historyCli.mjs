#!/usr/bin/env node
// historyCli.mjs — `manta history "<SQL>"`: one read-only SQL statement over the whole conversation history, archived conversations
// included (historyArchiveFile.attachArchive), with OpenCode's own table and column names. One JSON object per row on stdout; SQLite's
// own error on stderr.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveDbPath } from "./opencodeDb.mjs";
import { attachArchive } from "./historyArchiveFile.mjs";

const USAGE = `usage: manta history "<SQL>"
  read-only; archived conversations are included
  tables: session_v2 (one row per conversation), session_message (data is JSON)
`;

const printable = (_key, value) => (typeof value === "bigint" ? String(value) : value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value);

export async function main(argv, { stdout = (s) => process.stdout.write(s), stderr = (s) => process.stderr.write(s), dbPath = resolveDbPath } = {}) {
  if (argv.length !== 1 || argv[0] === "-h" || argv[0] === "--help") {
    stderr(USAGE);
    return argv[0] === "-h" || argv[0] === "--help" ? 0 : 2;
  }
  let db;
  try {
    const path = dbPath();
    if (!path) throw new Error("no history file on this box");
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    attachArchive(db, path);
    const sql = argv[0].trim();
    const statement = db.prepare(sql);
    // SQLite compiles the first statement only: the rest must not be dropped without a word
    if (sql.slice(statement.sourceSQL.length).trim()) throw new Error("one statement at a time");
    for (const row of statement.iterate()) stdout(`${JSON.stringify(row, printable)}\n`);
    return 0;
  } catch (e) {
    stderr(`${e?.message ?? e}\n`);
    return 1;
  } finally {
    db?.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.on("error", (e) => process.exit(e.code === "EPIPE" ? 0 : 1)); // `| head` closes the pipe
  process.exitCode = await main(process.argv.slice(2));
}
