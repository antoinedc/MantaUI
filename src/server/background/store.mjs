// background/store.mjs — the durable receipt store (spec 2026-12-13 §3).
//
// One local SQLite file, `statePath("background", "state.sqlite")`, in a private directory (0700), WAL, full
// synchronous, bounded busy wait. Every method is one synchronous transaction, so a crash lands before or after
// it, never in the middle. A store that cannot be opened (no `node:sqlite`, disk error, damaged file) is
// `available: false` and every write is refused — a damaged file is NEVER deleted or recreated here.
//
// A receipt is one accepted background input: who sent it (origin), under which identity (eventKey), what it said
// (immutable envelope), where it was going (target chain), and what became of it (state). Nothing here knows how
// to send anything; the engine (engine.mjs) decides, the store records and fences.

import { chmodSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { statePath } from "../../shared/paths.mjs";

let defaultSqlite = null;
try {
  defaultSqlite = await import("node:sqlite");
} catch {
  defaultSqlite = null;
}

export const SCHEMA_VERSION = 1;
export const ORIGINS = Object.freeze(["schedule", "routine", "peer", "webhook", "plugin", "tracker", "job"]);
export const STATES = Object.freeze(["waiting", "sending", "posted", "folded", "cancelled", "failed"]);
export const REASONS = Object.freeze(["busy", "retry", "same-check", "schedule-cancelled", "target-gone", "not-sent", "unconfirmed"]);
export const PAGE_SIZE = 25;
const BUSY_TIMEOUT_MS = 5000;

export function defaultBackgroundStorePath() {
  return statePath("background", "state.sqlite");
}

/** The identity of an immutable payload: what must be byte-identical for a repeated key to be "the same input". */
export function payloadHash({ origin, sourceRef = null, text, schedule = null, synthetic = null }) {
  return createHash("sha256").update(JSON.stringify([origin, sourceRef ?? null, text, schedule, synthetic])).digest("hex");
}

/** What "exactly the same check" means for folding: origin, sender and the exact text bytes (the preamble is part of the text). */
export const contentHash = ({ origin, sourceRef = null, text }) => createHash("sha256").update(JSON.stringify([origin, sourceRef ?? null, text])).digest("hex");

/** Schedule generation: a recreated schedule is a new one even with the same job id. */
export const scheduleGeneration = (schedule) => (schedule ? `${schedule.id}:${schedule.createdAt}` : null);

// The three per-chain queries the partial indexes exist for (exported so the scale test can read their plans).
export const HEAD_SQL = "SELECT * FROM receipt WHERE chain_root = ? AND mode = 'drain' AND leader_id IS NULL AND state IN ('waiting','sending') ORDER BY seq LIMIT 1";
export const CAP_SQL = "SELECT count(*) AS n FROM receipt WHERE chain_root = ? AND mode = 'drain' AND leader_id IS NULL AND state IN ('waiting','sending')";
export const FAILED_SQL = "SELECT count(*) AS n FROM receipt WHERE chain_root = ? AND orphan = 0 AND state = 'failed'";

const rowOut = (r) => (r ? { ...r } : null);

/**
 * @param {object} [deps]
 * @param {string} [deps.path]  sqlite file, or ":memory:" (tests, replay)
 * @param {() => number} [deps.now]
 * @param {{ DatabaseSync: Function } | null} [deps.sqliteModule]
 * @param {(...a:any[]) => void} [deps.warn]
 */
export function createBackgroundStore(deps = {}) {
  const { path = defaultBackgroundStorePath(), now = Date.now, sqliteModule = defaultSqlite, warn = console.warn } = deps;
  /** @type {any} */
  let db = null;
  let failure = null;

  function open() {
    if (db || failure) return;
    if (!sqliteModule || typeof sqliteModule.DatabaseSync !== "function") {
      failure = new Error("node:sqlite is not available on this runtime");
      return;
    }
    try {
      if (path !== ":memory:") {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        try {
          chmodSync(dirname(path), 0o700);
        } catch {
          /* a directory we do not own keeps its mode */
        }
      }
      const d = new sqliteModule.DatabaseSync(path);
      d.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      d.exec("PRAGMA journal_mode = WAL");
      d.exec("PRAGMA synchronous = FULL");
      d.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS receipt (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          ukey TEXT NOT NULL UNIQUE,
          origin TEXT NOT NULL,
          event_key TEXT NOT NULL,
          source_ref TEXT,
          session_id TEXT NOT NULL,
          chain_root TEXT NOT NULL,
          project TEXT,
          topic_id TEXT,
          mode TEXT NOT NULL,
          led TEXT NOT NULL,
          envelope TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          sched_gen TEXT,
          recurring INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          settled_at INTEGER,
          state TEXT NOT NULL,
          reason TEXT,
          leader_id TEXT,
          message_id TEXT UNIQUE,
          attempted_target TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          maybe_sent INTEGER NOT NULL DEFAULT 0,
          due_at INTEGER NOT NULL,
          lease_token TEXT,
          lease_expiry INTEGER,
          failure_notice INTEGER NOT NULL DEFAULT 0,
          orphan INTEGER NOT NULL DEFAULT 0,
          revision INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS receipt_chain_seq ON receipt (chain_root, orphan, seq);
        CREATE INDEX IF NOT EXISTS receipt_state_due ON receipt (state, due_at);
        CREATE INDEX IF NOT EXISTS receipt_sched ON receipt (sched_gen, state);
        CREATE INDEX IF NOT EXISTS receipt_leader ON receipt (leader_id);
        CREATE INDEX IF NOT EXISTS receipt_orphan_seq ON receipt (orphan, seq);
        -- What is still owed per chain, and what failed per chain: small partial indexes, so the head of a queue, the external cap
        -- count and the failed count never walk a chain's settled history (the store grows for the conversation's lifetime).
        CREATE INDEX IF NOT EXISTS receipt_pending ON receipt (chain_root, seq) WHERE mode = 'drain' AND leader_id IS NULL AND state IN ('waiting','sending');
        CREATE INDEX IF NOT EXISTS receipt_failed ON receipt (chain_root, orphan) WHERE state = 'failed';
        CREATE TABLE IF NOT EXISTS cancel_tomb (sched_gen TEXT PRIMARY KEY, job_id TEXT NOT NULL, at INTEGER NOT NULL, projected INTEGER NOT NULL DEFAULT 0);
      `);
      const v = d.prepare("SELECT value FROM meta WHERE key = 'schema'").get();
      if (!v) d.prepare("INSERT INTO meta (key, value) VALUES ('schema', ?)").run(String(SCHEMA_VERSION));
      else if (Number(v.value) > SCHEMA_VERSION) throw new Error(`the background store is from a newer release (schema ${v.value})`);
      db = d;
    } catch (e) {
      failure = e;
      warn("[background] store unavailable:", e?.message ?? e);
    }
  }

  const one = (sql, ...args) => {
    open();
    if (!db) throw failure ?? new Error("background store unavailable");
    return db.prepare(sql).get(...args);
  };
  const all = (sql, ...args) => {
    open();
    if (!db) throw failure ?? new Error("background store unavailable");
    return db.prepare(sql).all(...args);
  };
  const run = (sql, ...args) => {
    open();
    if (!db) throw failure ?? new Error("background store unavailable");
    return db.prepare(sql).run(...args);
  };
  /** One transaction. Throws (and rolls back) when `fn` throws. */
  function tx(fn) {
    open();
    if (!db) throw failure ?? new Error("background store unavailable");
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw e;
    }
  }

  const get = (id) => rowOut(one("SELECT * FROM receipt WHERE id = ?", id));

  function touch(id, set, args = []) {
    const cols = Object.keys(set);
    run(`UPDATE receipt SET ${cols.map((c) => `${c} = ?`).join(", ")}, revision = revision + 1 WHERE id = ?`, ...cols.map((c) => set[c]), ...args, id);
  }

  /** Is this schedule generation cancelled? */
  const isTombstoned = (gen) => !!gen && !!one("SELECT 1 AS x FROM cancel_tomb WHERE sched_gen = ?", gen);

  return {
    get available() {
      open();
      return db !== null;
    },
    get failure() {
      open();
      return failure;
    },
    close() {
      try {
        db?.close();
      } catch {
        /* already closed */
      }
      db = null;
      failure = new Error("closed");
    },
    get,
    byUkey: (ukey) => rowOut(one("SELECT * FROM receipt WHERE ukey = ?", ukey)),
    byMessageId: (messageId) => rowOut(one("SELECT * FROM receipt WHERE message_id = ?", messageId)),
    isTombstoned,

    /**
     * Record one input. One transaction: duplicate check, tombstone check, fold decision, capacity, insert.
     * @returns {{ ok:true, id:string, duplicate?:boolean, state:string } | { ok:false, code:"CONFLICT"|"FULL" }}
     */
    insert(r) {
      return tx(() => {
        const dup = one("SELECT id, payload_hash, state FROM receipt WHERE ukey = ?", r.ukey);
        if (dup) return dup.payload_hash === r.payloadHash ? { ok: true, id: dup.id, duplicate: true, state: dup.state } : { ok: false, code: "CONFLICT" };
        const t = r.now;
        let state = "waiting";
        let reason = null;
        let leaderId = null;
        let settledAt = null;
        if (r.schedGen && isTombstoned(r.schedGen)) {
          state = "cancelled";
          reason = "schedule-cancelled";
          settledAt = t;
        } else if (r.externalCap != null && r.mode === "drain") {
          const n = one(CAP_SQL, r.chainRoot).n;
          if (n >= r.externalCap) return { ok: false, code: "FULL" };
        }
        if (state === "waiting" && r.foldable) {
          // Fold ONLY into the newest leader of the chain, and only while it is still waiting and unclaimed: a
          // different instruction since then, or a claim, ends the fold (no time-based guess).
          const last = one("SELECT * FROM receipt WHERE chain_root = ? AND leader_id IS NULL ORDER BY seq DESC LIMIT 1", r.chainRoot);
          if (last && last.state === "waiting" && last.lease_token == null && last.mode === "drain" && last.led === "led" && last.recurring === 1 && last.origin === r.origin && last.sched_gen === r.schedGen && last.content_hash === r.contentHash) {
            leaderId = last.id;
            reason = "same-check";
          }
        }
        db
          .prepare(
            `INSERT INTO receipt (id, ukey, origin, event_key, source_ref, session_id, chain_root, project, topic_id, mode, led, envelope, payload_hash, content_hash, sched_gen, recurring,
               created_at, settled_at, state, reason, leader_id, message_id, due_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            r.id, r.ukey, r.origin, r.eventKey, r.sourceRef ?? null, r.sessionId, r.chainRoot, r.project ?? null, r.topicId ?? null, r.mode, r.led,
            r.envelopeJson, r.payloadHash, r.contentHash, r.schedGen ?? null, r.recurring ? 1 : 0, t, settledAt, state, reason, leaderId, r.messageId ?? null, t,
          );
        return { ok: true, id: r.id, state, ...(leaderId ? { leaderId } : {}) };
      });
    },

    /** The head of a chain's queue: the oldest leader still owed (waiting or sending), in insertion order. Mirror receipts are never drained. */
    headOf: (chainRoot) =>
      rowOut(one(HEAD_SQL, chainRoot)),

    /** Chains that have drainable work due now (the sweep and startup). */
    dueChains: (t, limit = 200) => all("SELECT DISTINCT chain_root FROM receipt WHERE mode = 'drain' AND leader_id IS NULL AND state IN ('waiting','sending') AND due_at <= ? LIMIT ?", t, limit).map((r) => r.chain_root),
    pendingChains: (limit = 500) => all("SELECT DISTINCT chain_root FROM receipt WHERE mode = 'drain' AND leader_id IS NULL AND state IN ('waiting','sending') LIMIT ?", limit).map((r) => r.chain_root),

    /**
     * Claim the head for ONE send: fenced by a fresh token and a lease. Compare-and-set on the head's state and revision,
     * so two drainers (or a drainer and a cancellation) cannot both own it.
     */
    claim({ id, token, lease, minted, t }) {
      return tx(() => {
        const r = get(id);
        if (!r || r.leader_id || r.mode !== "drain") return null;
        if (r.state === "waiting" || (r.state === "sending" && (r.lease_token == null || (r.lease_expiry ?? 0) <= t))) {
          const messageId = r.message_id ?? minted;
          touch(id, { state: "sending", lease_token: token, lease_expiry: t + lease, message_id: messageId });
          return get(id);
        }
        return null;
      });
    },
    /** Persist "a send is about to be attempted" BEFORE it happens, so a crash after it reads as uncertain, never as unsent. */
    markAttempt({ id, token, target, t }) {
      return tx(() => {
        const r = get(id);
        if (!r || r.lease_token !== token) return false;
        touch(id, { attempts: r.attempts + 1, maybe_sent: 1, attempted_target: target, lease_expiry: t + 60_000 });
        return true;
      });
    },
    renewLease: ({ id, token, lease, t }) =>
      tx(() => {
        const r = get(id);
        if (!r || r.lease_token !== token) return false;
        touch(id, { lease_expiry: t + lease });
        return true;
      }),
    /**
     * Leave `sending`/`waiting` with a new reason and due time (compare the lease token when given). `definitelyNotSent`
     * clears the maybe-sent mark, so the next pass may re-send without asking first.
     */
    defer({ id, token = null, reason, dueAt, definitelyNotSent = false, state = "waiting", keepLease = false }) {
      return tx(() => {
        const r = get(id);
        if (!r || r.state === "posted" || r.state === "failed" || r.state === "cancelled" || r.state === "folded") return false;
        if (token && r.lease_token !== token) return false;
        touch(id, { state, reason, due_at: dueAt, ...(keepLease ? {} : { lease_token: null, lease_expiry: null }), ...(definitelyNotSent ? { maybe_sent: 0 } : {}) });
        return true;
      });
    },
    /** The message is confirmed in the transcript: this receipt and every unsent member of it settle together. */
    settlePosted({ id, token = null, t }) {
      return tx(() => {
        const r = get(id);
        if (!r) return { ok: false };
        if (token && r.lease_token !== token) return { ok: false, fenced: true };
        if (r.state === "posted") return { ok: true, already: true, members: [] };
        // A failed receipt whose late evidence shows it WAS delivered is reconciled in place.
        touch(id, { state: "posted", reason: null, settled_at: t, lease_token: null, lease_expiry: null, maybe_sent: 1 });
        const members = all("SELECT id FROM receipt WHERE leader_id = ? AND state IN ('waiting','failed')", id).map((m) => m.id);
        for (const m of members) touch(m, { state: "folded", reason: "same-check", settled_at: t });
        return { ok: true, members };
      });
    },
    /** A terminal failure (1 h unresolved, target gone): visible, body retained, never re-sent automatically. */
    settleFailed({ id, token = null, reason, orphan = false, t }) {
      return tx(() => {
        const r = get(id);
        if (!r || ["posted", "folded", "cancelled"].includes(r.state)) return { ok: false };
        if (token && r.lease_token !== token) return { ok: false, fenced: true };
        if (r.state === "failed") return { ok: true, already: true, members: [] };
        touch(id, { state: "failed", reason, settled_at: t, lease_token: null, lease_expiry: null, failure_notice: r.leader_id ? 0 : 1, ...(orphan ? { orphan: 1 } : {}) });
        const members = all("SELECT id FROM receipt WHERE leader_id = ? AND state = 'waiting'", id).map((m) => m.id);
        for (const m of members) touch(m, { state: "failed", reason, settled_at: t, ...(orphan ? { orphan: 1 } : {}) });
        return { ok: true, members };
      });
    },

    /**
     * Cancel a schedule generation: record the tombstone FIRST and settle every unsent, unclaimed recurring receipt of it
     * (and their members) in the SAME transaction. A claimed (sending) receipt is left alone: accepted work is never recalled.
     */
    cancelSchedule({ gen, jobId, t }) {
      return tx(() => {
        run("INSERT OR IGNORE INTO cancel_tomb (sched_gen, job_id, at) VALUES (?,?,?)", gen, jobId, t);
        // A member follows its leader: it is settled here only when its leader is itself waiting and unclaimed (and so settled in this loop too).
        const rows = all(
          `SELECT id, session_id, chain_root, orphan FROM receipt WHERE sched_gen = ? AND state = 'waiting' AND lease_token IS NULL AND mode = 'drain'
             AND (leader_id IS NULL OR leader_id IN (SELECT id FROM receipt WHERE state = 'waiting' AND lease_token IS NULL))`,
          gen,
        );
        for (const r of rows) touch(r.id, { state: "cancelled", reason: "schedule-cancelled", settled_at: t });
        // Members of a claimed leader follow that leader; members of a cancelled leader were settled in the loop above (they are rows of the same generation).
        return { cancelled: rows.length, rows };
      });
    },
    tombstones: () => all("SELECT * FROM cancel_tomb ORDER BY at"),
    markProjected: (gen) => run("UPDATE cancel_tomb SET projected = 1 WHERE sched_gen = ?", gen),

    /** Boot: leases that died with the process become claimable again; whether anything was sent stays recorded in maybe_sent. */
    releaseExpiredLeases(t) {
      return run("UPDATE receipt SET lease_token = NULL, lease_expiry = NULL, revision = revision + 1 WHERE state = 'sending' AND lease_token IS NOT NULL AND lease_expiry <= ?", t).changes;
    },
    /** Receipts older than the hour that are still owed (waiting or sending). */
    overdue: (t, windowMs, limit = 200) => all("SELECT * FROM receipt WHERE leader_id IS NULL AND state IN ('waiting','sending') AND created_at <= ? ORDER BY seq LIMIT ?", t - windowMs, limit),
    /** Mirror receipts and failed-but-maybe-sent ones that still need an evidence check. */
    toReconcile: (t, failedWindowMs, limit = 100) =>
      all(
        `SELECT * FROM receipt WHERE leader_id IS NULL AND maybe_sent = 1 AND due_at <= ?
           AND ((state = 'sending' AND mode = 'mirror') OR (state = 'failed' AND settled_at >= ?)) ORDER BY seq LIMIT ?`,
        t,
        t - failedWindowMs,
        limit,
      ),
    noticeOwed: (limit = 50) => all("SELECT * FROM receipt WHERE failure_notice = 1 AND state = 'failed' ORDER BY seq LIMIT ?", limit),
    markNoticeSent: (id) => run("UPDATE receipt SET failure_notice = 2, revision = revision + 1 WHERE id = ? AND failure_notice = 1", id).changes,
    setTopic: (id, topicId, project) => run("UPDATE receipt SET topic_id = ?, project = COALESCE(?, project) WHERE id = ?", topicId, project ?? null, id),
    /** Mirror-mode: flip the live state without a lease (the owner retries; the receipt only follows). */
    setMirrorState({ id, state, reason, dueAt, maybeSent }) {
      return tx(() => {
        const r = get(id);
        if (!r || ["posted", "folded", "cancelled"].includes(r.state)) return false;
        touch(id, { state, reason, ...(dueAt != null ? { due_at: dueAt } : {}), ...(maybeSent != null ? { maybe_sent: maybeSent } : {}) });
        return true;
      });
    },

    // ---- reads for the client contract ----
    page({ chainRoot = null, orphan = false, before = null, limit = PAGE_SIZE }) {
      const args = [];
      let where;
      if (orphan) where = "orphan = 1";
      else {
        where = "chain_root = ? AND orphan = 0";
        args.push(chainRoot);
      }
      if (before != null) {
        where += " AND seq < ?";
        args.push(before);
      }
      return all(`SELECT * FROM receipt WHERE ${where} ORDER BY seq DESC LIMIT ?`, ...args, limit + 1).map(rowOut);
    },
    failedCount: ({ chainRoot = null, orphan = false }) => (orphan ? one("SELECT count(*) AS n FROM receipt WHERE orphan = 1 AND state = 'failed'") : one(FAILED_SQL, chainRoot)).n,
    leaderOf: (id) => rowOut(one("SELECT * FROM receipt WHERE id = ?", id)),
    hasChain: (chainRoot) => !!one("SELECT 1 AS x FROM receipt WHERE chain_root = ? LIMIT 1", chainRoot),
    /** Explicit whole-conversation erasure: the ONLY way a receipt leaves the store. */
    purgeChain: (chainRoot) => run("DELETE FROM receipt WHERE chain_root = ?", chainRoot).changes,
    stats(t) {
      const byState = all("SELECT origin, state, count(*) AS n FROM receipt GROUP BY origin, state");
      const oldest = one("SELECT min(created_at) AS at FROM receipt WHERE leader_id IS NULL AND state IN ('waiting','sending')")?.at ?? null;
      const bytes = one("SELECT coalesce(sum(length(envelope)),0) AS b, count(*) AS n FROM receipt");
      return { byState, oldestPendingMs: oldest == null ? null : Math.max(0, t - oldest), envelopeBytes: bytes.b, receipts: bytes.n, attempts: one("SELECT coalesce(sum(attempts),0) AS a FROM receipt").a };
    },
  };
}
