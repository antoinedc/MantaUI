// Durable history for the prototype: one SQLite file, shared by every engine process (WAL). Pi keeps a session as an append-only list of entries;
// each entry is one row, written before Pi carries on. Pi's own storage is one JSONL file per session.
import { DatabaseSync } from "node:sqlite";
export function openStore(path) {
  const db = new DatabaseSync(path); db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS session(id TEXT PRIMARY KEY, dir TEXT, parent TEXT, model TEXT, thinking TEXT, status TEXT, owner TEXT, internal INT, created INT, updated INT);
    CREATE TABLE IF NOT EXISTS entry(session TEXT, seq INTEGER, id TEXT, type TEXT, at INT, json TEXT, PRIMARY KEY(session, seq)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS queued(session TEXT, mode TEXT, seq INT, text TEXT, PRIMARY KEY(session, mode, seq));`);
  const q = (s) => db.prepare(s), S = {
    add: q("INSERT INTO session VALUES(?,?,?,?,?,?,?,?,?,?)"), get: q("SELECT * FROM session WHERE id=?"), status: q("UPDATE session SET status=?, updated=? WHERE id=?"),
    interrupted: q("SELECT id FROM session WHERE status='running' AND owner=?"), entry: q("INSERT INTO entry VALUES(?,?,?,?,?,?)"), entries: q("SELECT json FROM entry WHERE session=? ORDER BY seq"),
    last: q("SELECT json FROM entry WHERE session=? AND type IN ('message','custom_message','compaction') ORDER BY seq DESC LIMIT ?"), max: q("SELECT COALESCE(MAX(seq),0) n FROM entry WHERE session=?"),
    qdel: q("DELETE FROM queued WHERE session=?"), qadd: q("INSERT INTO queued VALUES(?,?,?,?)"), qget: q("SELECT mode,text FROM queued WHERE session=? ORDER BY mode DESC, seq") };
  return {
    create: (s) => S.add.run(s.id, s.dir, s.parent ?? null, s.model, s.thinking ?? "off", "idle", s.owner, s.internal ? 1 : 0, Date.now(), Date.now()), get: (id) => S.get.get(id), setStatus: (id, st) => S.status.run(st, Date.now(), id),
    interrupted: (owner) => S.interrupted.all(owner).map((r) => r.id), append: (id, seq, e) => S.entry.run(id, seq, e.id ?? "", e.type, Date.now(), JSON.stringify(e)), nextSeq: (id) => S.max.get(id).n + 1,
    entries: (id) => S.entries.all(id).map((r) => JSON.parse(r.json)), last: (id, n) => S.last.all(id, n).reverse().map((r) => JSON.parse(r.json)), saveQueue: (id, steer, follow) => { S.qdel.run(id); steer.forEach((t, i) => S.qadd.run(id, "steer", i, t)); follow.forEach((t, i) => S.qadd.run(id, "followUp", i, t)); }, queue: (id) => S.qget.all(id), close: () => db.close(),
  };
}
