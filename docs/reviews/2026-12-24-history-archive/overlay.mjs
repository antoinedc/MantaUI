// PROTOTYPE for the design of #93, not product code. The archive is a second SQLite file with the same two tables, `data` gzipped.
// `overlay(db, archivePath)` attaches it to a read-only connection and shadows session_v2 / session_message with TEMP views over both files, so a reader's
// SQL needs no change. A conversation present in both files (a move in progress) is read from the live file only.
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import zlib from "node:zlib";
const Z = process.env.ZSTD, zip = (s) => (Z ? zlib.zstdCompressSync(Buffer.from(s)) : zlib.gzipSync(Buffer.from(s))), cols = (db, schema, t) => db.prepare(`pragma ${schema}.table_info("${t}")`).all().map((c) => c.name);

export function overlay(db, archive) {
  if (typeof db.function !== "function" || !existsSync(archive)) return db;
  db.function("unz", { deterministic: true }, (b) => (b == null ? null : (Z ? zlib.zstdDecompressSync(b) : zlib.gunzipSync(b)).toString()));
  db.exec(`ATTACH '${archive.replaceAll("'", "''")}' AS arch`);
  const view = (t, key, expr) => { const live = cols(db, "main", t), kept = new Set(cols(db, "arch", t));
    db.exec(`CREATE TEMP VIEW ${t} AS SELECT ${live.map((c) => `"${c}"`).join()} FROM main.${t} UNION ALL SELECT ${live.map((c) => (!kept.has(c) ? `NULL AS "${c}"` : expr(c))).join()} FROM arch.${t} a WHERE NOT EXISTS (SELECT 1 FROM main.session_v2 l WHERE l.id = a.${key})`); };
  view("session_v2", "id", (c) => `a."${c}"`);
  view("session_message", "session_id", (c) => (c === "data" ? `CAST(unz(a.data) AS TEXT) AS "data"` : `a."${c}"`));
  // No `data` column here: SQLite then merges the two time indexes in order. With the unzipped column it builds the whole older history first.
  db.exec(`CREATE TEMP VIEW session_message_keys AS SELECT id, session_id, type, time_created FROM main.session_message UNION ALL SELECT id, session_id, type, time_created FROM arch.session_message a WHERE NOT EXISTS (SELECT 1 FROM main.session_v2 l WHERE l.id = a.session_id)`);
  return db;
}

/** Test set-up only: moves the sessions `pick` chooses out of the live file (the product lets OpenCode do the delete). */
export function moveOut(livePath, archive, pick) {
  const db = new DatabaseSync(livePath);
  db.exec(`PRAGMA foreign_keys=OFF; ATTACH '${archive}' AS arch`);
  for (const r of db.prepare("select sql from main.sqlite_master where tbl_name in ('session_v2','session_message') and sql is not null order by type desc").all())
    db.exec(r.sql.replace(/REFERENCES\s+[`"]?\w+[`"]?\s*\([^)]*\)(\s+ON (DELETE|UPDATE) (CASCADE|SET NULL|NO ACTION))*/gi, (m) => (/FOREIGN KEY/i.test(r.sql) ? m : "")).replace(/^CREATE TABLE (IF NOT EXISTS )?/i, "CREATE TABLE arch.").replace(/^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?/i, (m, u) => `CREATE ${u ?? ""}INDEX arch.`));
  db.function("zip", (s) => zip(s));
  const c = cols(db, "main", "session_message").map((x) => (x === "data" ? "zip(data)" : `"${x}"`)).join();
  db.exec("CREATE TEMP TABLE picked(id TEXT PRIMARY KEY)"); const ins = db.prepare("insert into picked values(?)");
  db.exec("begin"); for (const { id } of db.prepare("select id from main.session_v2").all()) if (pick(id)) ins.run(id); db.exec("commit");
  db.exec(`begin; insert into arch.session_v2 select * from main.session_v2 where id in (select id from picked); insert into arch.session_message select ${c} from main.session_message where session_id in (select id from picked) order by session_id, seq;
    delete from main.session_message where session_id in (select id from picked); delete from main.session_v2 where id in (select id from picked); commit`);
  db.close();
}
