// The coordinator's store on node:sqlite: every method of memStore.mjs (the contract), plus what the worker endpoint keeps (hashes of
// credentials and enrol codes, delivered heads, pack files). WAL with synchronous=FULL, so nothing acknowledged is lost to a crash.
//
// node:sqlite is asked for only when a store is made: importing this module has no effect (workers are off by default).
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../../shared/paths.mjs";
import { briefOf, joinChunks } from "../../shared/workerProtocol/records.mjs";
import { MIGRATIONS } from "./migrations.mjs";

const TABLES = ["worker", "run", "conv", "part", "chunk", "message", "usage", "late", "result", "call", "credential", "enrol", "delivery", "blob", "quota", "ask"];
/** A message's place for readers of the view: a first stay keeps the engine's numbers, a later one comes after all of them. */
const ERA = 4294967296;

const parse = (row) => (row ? JSON.parse(row.data) : null);
const json = JSON.stringify;

export function createSqliteStore(path = statePath("coordinator.sqlite"), { now = Date.now } = {}) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
    closeSync(openSync(path, "a", 0o600)); // SQLite gives -wal and -shm the database file's mode
    chmodSync(path, 0o600);
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
  migrate(db);

  const cache = new Map();
  const q = (sql) => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
  const briefs = new Map(); // run key → its brief as last read; dropped when its row is written
  let inTx = false;
  const must = () => {
    if (!inTx) throw new Error("store: write outside tx");
  };
  const write = (sql, ...args) => {
    must();
    return q(sql).run(...args);
  };
  const rows = (sql, ...args) => q(sql).all(...args).map(parse);
  const one = (sql, ...args) => parse(q(sql).get(...args));

  // Bytes counted since the last commit: written into the next transaction, whoever's it is, so counting costs no write of its own.
  // (Never wrap the core's work in a transaction to add them: it sends its acks right after its own commit.)
  const owed = new Map();
  const changes = () => q("SELECT total_changes() AS n").get().n;
  function tx(fn, force = false) {
    if (inTx) return fn();
    db.exec("BEGIN IMMEDIATE");
    inTx = true;
    try {
      const before = changes();
      const value = fn();
      // only with a transaction that writes anyway: a streamed event must not cost a wait for the disk (`flush` writes them regardless)
      const add = force || changes() !== before;
      if (add) for (const [key, bytes] of owed) q("INSERT INTO quota (run_key, bytes) VALUES (?, ?) ON CONFLICT (run_key) DO UPDATE SET bytes = bytes + excluded.bytes").run(key, bytes);
      db.exec("COMMIT");
      if (add) owed.clear();
      return value;
    } catch (e) {
      db.exec("ROLLBACK");
      briefs.clear();
      throw e;
    } finally {
      inTx = false;
    }
  }

  function putConv(row) {
    const c = row.conv ?? {};
    const open = c.open ?? {};
    const session = row.runKey && !row.parent ? one("SELECT data FROM run WHERE key = ?", row.runKey)?.params?.session : undefined;
    const parentSession = row.parent ? (q("SELECT session_id FROM conv WHERE id = ?").get(row.parent)?.session_id ?? null) : (session?.parentId ?? null);
    const model = open.model === undefined || open.model === null || typeof open.model === "string" ? (open.model ?? null) : json(open.model);
    const at = now();
    write(
      `INSERT INTO conv (id, run_key, worker_id, parent, session_id, project_id, parent_id, agent, model, title, directory, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET run_key = excluded.run_key, worker_id = excluded.worker_id, parent = excluded.parent, session_id = excluded.session_id,
         project_id = excluded.project_id, parent_id = excluded.parent_id, agent = excluded.agent, model = excluded.model, title = excluded.title,
         directory = excluded.directory, time_updated = excluded.time_updated, data = excluded.data`,
      row.id, row.runKey ?? null, c.workerId ?? null, row.parent ?? null, open.sessionId ?? null, open.projectId ?? null, parentSession,
      open.agent ?? null, model, row.title ?? session?.title ?? "", open.workdir?.localPath ?? "", at, at, json(row),
    );
    if (row.runKey) for (const a of c.asks ?? []) write("INSERT OR IGNORE INTO ask (conv_id, ask_id, run_key) VALUES (?, ?, ?)", row.id, a.askId, row.runKey);
  }

  /**
   * Same rules as memStore. A part keeps the era it was first stored in while the same worker sends it, and its newest revision wins;
   * between workers the later era wins. Chunks of two workers never mix; chunks that don't make a record throw BadPart. → visible change?
   */
  function putPart(body, writer) {
    must();
    const { convId, partId, rev } = body;
    const current = q("SELECT rev, era, writer_worker FROM part WHERE conv_id = ? AND part_id = ?").get(convId, partId);
    const same = current?.writer_worker === writer.workerId;
    if (current && (same ? current.rev > rev : current.era > writer.era)) return false;
    let payload = body.part;
    if (body.of > 1) {
      write("DELETE FROM chunk WHERE conv_id = ? AND part_id = ? AND (rev <> ? OR worker_id <> ?)", convId, partId, rev, writer.workerId);
      write("INSERT OR REPLACE INTO chunk (conv_id, part_id, rev, chunk, worker_id, piece) VALUES (?, ?, ?, ?, ?, ?)", convId, partId, rev, body.chunk, writer.workerId, json(body.part));
      if (q("SELECT count(*) AS n FROM chunk WHERE conv_id = ? AND part_id = ?").get(convId, partId).n < body.of) return false;
      payload = joinChunks(q("SELECT piece FROM chunk WHERE conv_id = ? AND part_id = ? ORDER BY chunk").all(convId, partId).map((r) => JSON.parse(r.piece)));
    }
    write("DELETE FROM chunk WHERE conv_id = ? AND part_id = ?", convId, partId);
    const { chunk: _c, of: _o, part: _p, ...rest } = body;
    const era = same ? current.era : (writer.era ?? 0);
    write(
      `INSERT INTO part (conv_id, part_id, message_id, message_seq, ordinal, era, rev, body, payload, writer_worker, writer_seq, writer_records)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (conv_id, part_id) DO UPDATE SET message_id = excluded.message_id, message_seq = excluded.message_seq, ordinal = excluded.ordinal,
         era = excluded.era, rev = excluded.rev, body = excluded.body, payload = excluded.payload, writer_worker = excluded.writer_worker,
         writer_seq = excluded.writer_seq, writer_records = excluded.writer_records`,
      convId, partId, body.messageId, body.messageSeq, body.ordinal, era, rev, json(rest), json(payload), writer.workerId, writer.seq, writer.records ?? null,
    );
    const at = now();
    if (body.ordinal === 0) {
      const created = payload?.time?.created;
      write(
        `INSERT INTO message (conv_id, message_id, type, seq, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (conv_id, message_id) DO UPDATE SET type = excluded.type, seq = excluded.seq, time_created = excluded.time_created, time_updated = excluded.time_updated`,
        convId, body.messageId, typeof payload?.type === "string" ? payload.type : "", era * ERA + body.messageSeq,
        Number.isSafeInteger(created) ? created : at, at,
      );
    } else write("UPDATE message SET time_updated = ? WHERE conv_id = ? AND message_id = ?", at, convId, body.messageId);
    return true;
  }

  const partOf = (r) => ({ ...JSON.parse(r.body), part: JSON.parse(r.payload), writer: { workerId: r.writer_worker, seq: r.writer_seq, records: r.writer_records, era: r.era } });

  return {
    tx,
    // ---- the contract (memStore.mjs) ----
    workers: () => rows("SELECT data FROM worker ORDER BY rowid"),
    getWorker: (id) => one("SELECT data FROM worker WHERE id = ?", id),
    putWorker: (row) => void write("INSERT INTO worker (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data", row.id, json(row)),
    getRun: (key) => one("SELECT data FROM run WHERE key = ?", key),
    putRun(row) {
      write(
        `INSERT INTO run (key, status, worker_id, data) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET status = excluded.status, worker_id = excluded.worker_id, data = excluded.data`,
        row.key, row.run.status, row.workerId ?? null, json(row),
      );
      briefs.delete(row.key);
    },
    runBrief(key) {
      if (!briefs.has(key)) {
        const row = one("SELECT data FROM run WHERE key = ?", key);
        if (!row) return null;
        briefs.set(key, briefOf(row));
      }
      return { ...briefs.get(key) };
    },
    liveRuns: () => rows("SELECT data FROM run INDEXED BY run_live WHERE status <> 'terminal' ORDER BY rowid"),
    runsOf: (workerId) => rows("SELECT data FROM run WHERE worker_id = ? AND status <> 'terminal' ORDER BY rowid", workerId),
    getConv: (id) => one("SELECT data FROM conv WHERE id = ?", id),
    putConv,
    /** Every conversation, finished ones too, without its messages. */
    convs: () => q("SELECT id, run_key AS runKey, parent, session_id AS sessionId FROM conv ORDER BY rowid").all().map((r) => ({ ...r })),
    /** The ids of the conversations on one session. */
    convIdsOfSession: (sessionId) => q("SELECT id FROM conv WHERE session_id = ? ORDER BY rowid").all(sessionId).map((r) => r.id),
    convsOf: (workerId) => rows("SELECT data FROM conv WHERE worker_id = ? ORDER BY rowid", workerId),
    putPart,
    parts: (convId) => q("SELECT body, payload, era, writer_worker, writer_seq, writer_records FROM part WHERE conv_id = ? ORDER BY era, message_seq, ordinal, rowid").all(convId).map(partOf),
    putUsage: (row) => void write("INSERT INTO usage (data) VALUES (?)", json(row)),
    usage: () => rows("SELECT data FROM usage ORDER BY rowid"),
    putLate: (row) => void write("INSERT INTO late (data) VALUES (?)", json(row)),
    late: () => rows("SELECT data FROM late ORDER BY rowid"),
    putResult: (key, row) =>
      void write(
        `INSERT INTO result (key, delivered, data) VALUES (?, 0, ?) ON CONFLICT (key) DO UPDATE SET delivered = 0, data = excluded.data`,
        key, json({ key, delivered: false, row }),
      ),
    getResult: (key) => one("SELECT data FROM result WHERE key = ?", key)?.row ?? null,
    undelivered: () => rows("SELECT data FROM result WHERE delivered = 0 ORDER BY rowid"),
    markDelivered: (key) => void write("UPDATE result SET delivered = 1 WHERE key = ?", key),
    getCall: (id) => one("SELECT data FROM call WHERE id = ?", id),
    putCall(row) {
      must();
      // a call not seen before is one more of its attempt's; but not the check the add-on makes before every shell command, which
      // is no tool call of the task's (tools.mjs still limits how fast it may come)
      const runKey = row.what === "POST /api/agent/command-check" || q("SELECT 1 FROM call WHERE id = ?").get(row.callId) ? null : q("SELECT run_key FROM conv WHERE id = ?").get(row.convId)?.run_key;
      if (runKey) write("INSERT INTO quota (run_key, calls) VALUES (?, 1) ON CONFLICT (run_key) DO UPDATE SET calls = calls + 1", runKey);
      write("INSERT INTO call (id, at, data) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at, data = excluded.data", row.callId, row.at, json(row));
    },
    dropCalls: (before) => void write("DELETE FROM call WHERE at < ?", before),

    // ---- the worker endpoint's own: hashes only ----
    putEnrol: (workerId, hash, expires) => void write("INSERT OR REPLACE INTO enrol (worker_id, hash, expires) VALUES (?, ?, ?)", workerId, hash, expires),
    /** Uses the code up, whether or not it was still valid. → the worker it was for, or null. */
    takeEnrol(hash, at) {
      const row = q("SELECT worker_id, expires FROM enrol WHERE hash = ?").get(hash);
      if (!row) return null;
      write("DELETE FROM enrol WHERE hash = ?", hash);
      return row.expires > at ? row.worker_id : null;
    },
    putCredential: (workerId, hash) => void write("INSERT OR REPLACE INTO credential (worker_id, hash) VALUES (?, ?)", workerId, hash),
    workerByCredential: (hash) => q("SELECT worker_id FROM credential WHERE hash = ?").get(hash)?.worker_id ?? null,
    getDelivered: (runKey) => q("SELECT head FROM delivery WHERE run_key = ?").get(runKey)?.head ?? null,
    putDelivered: (runKey, head) => void write("INSERT OR REPLACE INTO delivery (run_key, head) VALUES (?, ?)", runKey, head),
    putBlob: (sha256, data) => void write("INSERT OR IGNORE INTO blob (sha256, data) VALUES (?, ?)", sha256, data),
    getBlob(sha256) {
      const row = q("SELECT data FROM blob WHERE sha256 = ?").get(sha256);
      return row ? Buffer.from(row.data) : null;
    },

    // ---- usage the server has not taken yet ----
    usageOwed: (limit = 200) => q("SELECT rowid AS id, data FROM usage WHERE taken = 0 ORDER BY rowid LIMIT ?").all(limit).map((r) => ({ id: r.id, ...JSON.parse(r.data) })),
    takeUsage: (id) => void write("UPDATE usage SET taken = 1 WHERE rowid = ?", id),

    // ---- quotas per attempt ----
    /** The attempt a worker's traffic counts towards: the last it was given. */
    attemptOf: (workerId) => q("SELECT key FROM run WHERE worker_id = ? ORDER BY rowid DESC LIMIT 1").get(workerId)?.key ?? null,
    spend: (runKey, bytes) => void owed.set(runKey, (owed.get(runKey) ?? 0) + bytes),
    /** Write what was spent when no other transaction is coming. */
    flush: () => void (owed.size && tx(() => {}, true)),
    quota(runKey) {
      const row = q("SELECT bytes, calls FROM quota WHERE run_key = ?").get(runKey);
      return {
        bytes: (row?.bytes ?? 0) + (owed.get(runKey) ?? 0),
        calls: row?.calls ?? 0,
        asks: q("SELECT count(*) AS n FROM ask WHERE run_key = ?").get(runKey).n,
        children: q("SELECT count(*) AS n FROM conv WHERE run_key = ? AND parent IS NOT NULL").get(runKey).n,
      };
    },
    hasAsk: (convId, askId) => Boolean(q("SELECT 1 FROM ask WHERE conv_id = ? AND ask_id = ?").get(convId, askId)),

    close: () => db.close(),
    /** Tests: the whole content, to compare or to restore an older copy. */
    dump: () => Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT rowid AS _rowid, * FROM ${t} ORDER BY rowid`).all().map((r) => ({ ...r }))])),
    load(copy) {
      briefs.clear();
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const t of TABLES) {
          db.exec(`DELETE FROM ${t}`);
          for (const { _rowid, ...row } of copy[t]) {
            const cols = Object.keys(row);
            db.prepare(`INSERT INTO ${t} (rowid, ${cols.join(", ")}) VALUES (${["?", ...cols.map(() => "?")].join(", ")})`).run(_rowid, ...cols.map((c) => row[c]));
          }
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    /** Tests: the connection, for query plans and the views. */
    db,
  };
}

function migrate(db) {
  const at = db.prepare("PRAGMA user_version").get().user_version;
  if (at > MIGRATIONS.length) throw new Error(`the coordinator store was written by a newer version (schema ${at}, this one reads ${MIGRATIONS.length})`);
  for (let v = at; v < MIGRATIONS.length; v++) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
}
