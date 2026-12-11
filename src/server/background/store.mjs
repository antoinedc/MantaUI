// background/store.mjs — the durable state of background-message routing (consolidated work, phase 4a).
//
// One own file, `statePath("background", "state.sqlite")` (WAL, file 0600 in a 0700 folder, opened lazily, one writer = this process).
// Three tables: `triage_queue` (every routed delivery, until its outcome), `background_item` (the ONE recorded outcome of each: quiet,
// card, tell, ask or fallback — read only on the box, never returned to a client) and `live_card` (one card per repeating check-in).
// Plus `ask_hold` (an ask delivered into the project chat until that turn ends) and `session_rev` (a revision per target session, for the hint).
//
// A file that can't be opened, is corrupt, or was written by a NEWER layout switches routing OFF (`isOff()`), logged once: every delivery
// then goes the old way. Nothing here ever throws into the delivery path.

import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../../shared/paths.mjs";

let defaultSqlite = null;
try {
  defaultSqlite = await import("node:sqlite");
} catch {
  defaultSqlite = null;
}

export const SCHEMA_VERSION = 1;
export const ITEM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const ITEM_MAX_ROWS = 5000;
export const CARD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const QUEUE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const HISTORY_MAX = 50;
export const ACTIONS = Object.freeze(["quiet", "card", "tell", "ask", "fallback"]);
const BUSY_TIMEOUT_MS = 5000;

export function defaultBackgroundStorePath() {
  return statePath("background", "state.sqlite");
}

const parseJson = (s, fallback) => {
  try {
    const v = JSON.parse(s);
    return v ?? fallback;
  } catch {
    return fallback;
  }
};

function cardOf(r) {
  if (!r) return null;
  return {
    id: r.id,
    topicId: r.topic_id ?? null,
    scheduleJobId: r.schedule_job_id,
    targetSessionId: r.target_session_id,
    anchorSessionId: r.anchor_session_id ?? r.target_session_id,
    watched: r.watched,
    status: r.status_line,
    needsYou: r.needs_you === 1,
    checkedAt: r.checked_at,
    nextAt: r.next_at ?? null,
    messageId: r.message_id ?? null,
    history: parseJson(r.history, []),
    endedAt: r.ended_at ?? null,
  };
}

function queueRowOf(r) {
  if (!r) return null;
  return {
    id: r.id,
    projectSlug: r.project_slug,
    targetSessionId: r.target_session_id,
    origin: r.origin,
    sourceRef: r.source_ref ?? null,
    text: r.text,
    model: r.model ? parseJson(r.model, null) : null,
    coalesceKey: r.coalesce_key ?? null,
    topicId: r.topic_id ?? null,
    enqueuedAt: r.enqueued_at,
    state: r.state,
    attempts: r.attempts,
    triageSessionId: r.triage_session_id ?? null,
    fallbackReason: r.fallback_reason ?? null,
    sessionDeleteAfter: r.session_delete_after ?? null,
    sessionDeleted: r.session_deleted === 1,
    error: r.error ?? null,
  };
}

/**
 * @param {object} [deps]
 * @param {string} [deps.path]
 * @param {() => number} [deps.now]
 * @param {{ DatabaseSync: Function } | null} [deps.sqliteModule]  `null` = unavailable
 * @param {(...a: any[]) => void} [deps.warn]
 */
export function createBackgroundStore(deps = {}) {
  const { path = defaultBackgroundStorePath(), now = Date.now, sqliteModule = defaultSqlite, warn = console.warn, itemMaxRows = ITEM_MAX_ROWS } = deps;
  let db = null;
  let off = sqliteModule == null || typeof sqliteModule.DatabaseSync !== "function";
  let offReason = off ? "node:sqlite is not available on this runtime" : null;
  let loggedOff = false;
  let lastPruneAt = 0;
  // A read or write that failed for a reason that may pass (a full disk, a busy file): routing pauses (`degraded`) and every delivery goes the old
  // way until the next sweep calls `retry()`. A file that can't be opened, is corrupt or is newer than this code is `off` for good.
  let degraded = false;
  let degradedReason = null;
  let stmts = {};

  function switchOff(reason) {
    off = true;
    offReason = reason;
    closeHandle();
    if (!loggedOff) {
      loggedOff = true;
      warn(`[background] routing is OFF: ${reason}. Every delivery goes straight into its chat.`);
    }
  }

  function closeHandle() {
    stmts = {};
    if (!db) return;
    try {
      db.close();
    } catch {
      /* already closed */
    }
    db = null;
  }

  function open() {
    if (degraded) return null;
    if (db) return db;
    if (off) {
      if (!loggedOff && offReason) switchOff(offReason);
      return null;
    }
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try {
        chmodSync(dirname(path), 0o700);
      } catch {
        /* a folder we don't own (a test's) keeps its mode */
      }
      const d = new sqliteModule.DatabaseSync(path);
      d.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      d.exec("PRAGMA journal_mode = WAL");
      const version = Number(d.prepare("PRAGMA user_version").get()?.user_version ?? 0);
      if (version > SCHEMA_VERSION) {
        d.close();
        switchOff(`the store was written by a newer version (layout ${version}, this one reads ${SCHEMA_VERSION})`);
        return null;
      }
      d.exec(`CREATE TABLE IF NOT EXISTS triage_queue (
        id TEXT PRIMARY KEY,
        project_slug TEXT NOT NULL,
        target_session_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        source_ref TEXT,
        text TEXT NOT NULL,
        model TEXT,
        coalesce_key TEXT,
        topic_id TEXT,
        enqueued_at INTEGER NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        triage_session_id TEXT,
        fallback_reason TEXT,
        session_delete_after INTEGER,
        session_deleted INTEGER NOT NULL DEFAULT 0,
        error TEXT)`);
      d.exec("CREATE INDEX IF NOT EXISTS triage_queue_state ON triage_queue (state, enqueued_at)");
      d.exec(`CREATE TABLE IF NOT EXISTS background_item (
        id TEXT PRIMARY KEY,
        queue_id TEXT NOT NULL UNIQUE,
        project_slug TEXT NOT NULL,
        target_session_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        source_ref TEXT,
        topic_id TEXT,
        action TEXT NOT NULL,
        summary TEXT,
        reason TEXT,
        at INTEGER NOT NULL,
        triage_session_id TEXT,
        tokens_in INTEGER,
        tokens_out INTEGER)`);
      d.exec("CREATE INDEX IF NOT EXISTS background_item_at ON background_item (at)");
      d.exec(`CREATE TABLE IF NOT EXISTS live_card (
        id TEXT PRIMARY KEY,
        topic_id TEXT,
        schedule_job_id TEXT NOT NULL UNIQUE,
        target_session_id TEXT NOT NULL,
        anchor_session_id TEXT,
        watched TEXT NOT NULL,
        status_line TEXT NOT NULL,
        needs_you INTEGER NOT NULL DEFAULT 0,
        checked_at INTEGER NOT NULL,
        next_at INTEGER,
        message_id TEXT,
        history TEXT NOT NULL DEFAULT '[]',
        ended_at INTEGER)`);
      d.exec(`CREATE TABLE IF NOT EXISTS ask_hold (
        queue_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        topic_id TEXT,
        source_ref TEXT,
        created_at INTEGER NOT NULL,
        cleared_at INTEGER)`);
      d.exec("CREATE TABLE IF NOT EXISTS session_rev (session_id TEXT PRIMARY KEY, rev INTEGER NOT NULL)");
      d.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      try {
        chmodSync(path, 0o600);
      } catch {
        /* best effort: the file's mode is the umask's otherwise */
      }
      db = d;
      return db;
    } catch (e) {
      switchOff(`the store can't be opened (${e?.message ?? e})`);
      return null;
    }
  }

  // sqlite's own "this file is damaged" answers (SQLITE_CORRUPT 11, SQLITE_NOTADB 26)
  const isCorruption = (e) => e?.errcode === 11 || e?.errcode === 26 || /malformed|not a database|corrupt/i.test(String(e?.message ?? ""));

  /**
   * Run `fn(db)` and answer `fallback` when it fails. A damaged file switches routing off for good; any other failure (a full disk, a busy file)
   * pauses routing until the next sweep retries it — the messages already queued are then read again, none is stranded for the life of the process.
   */
  function guarded(fn, fallback = null) {
    const d = open();
    if (!d) return fallback;
    try {
      return fn(d);
    } catch (e) {
      if (isCorruption(e)) {
        switchOff(`a read or write failed (${e?.message ?? e})`);
        return fallback;
      }
      closeHandle();
      degraded = true;
      degradedReason = String(e?.message ?? e);
      warn(`[background] a store read or write failed (${degradedReason}); background messages go straight into their chats until the next check`);
      return fallback;
    }
  }
  const stmt = (d, key, sql) => (stmts[key] ??= d.prepare(sql));

  function tx(d, fn) {
    d.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      d.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        d.exec("ROLLBACK");
      } catch {
        /* nothing open */
      }
      throw e;
    }
  }

  function bumpRev(d, sessionId) {
    stmt(d, "bump", "INSERT INTO session_rev (session_id, rev) VALUES (?, 1) ON CONFLICT(session_id) DO UPDATE SET rev = rev + 1").run(sessionId);
  }

  const api = {
    /** Can the store be used right now? (opens it on first call). */
    ready() {
      return open() != null;
    },
    isOff() {
      open();
      return off;
    },
    offReason: () => offReason,
    /** Did a failed read or write pause routing? (cleared by `retry`) */
    isDegraded: () => degraded,
    /**
     * The sweep's retry after a pause: reopen the file. True when the store is usable again (or never was paused); false when it is still
     * failing or is off for good.
     */
    retry() {
      if (!degraded) return !off;
      degraded = false;
      const d = open();
      if (!d) {
        degraded = true;
        return false;
      }
      try {
        // a real write and its undo: a file that opens and reads can still refuse writes (a full disk)
        d.prepare("INSERT INTO session_rev (session_id, rev) VALUES ('__probe__', 0) ON CONFLICT(session_id) DO UPDATE SET rev = 0").run();
        d.prepare("DELETE FROM session_rev WHERE session_id = '__probe__'").run();
      } catch (e) {
        closeHandle();
        degraded = true;
        degradedReason = String(e?.message ?? e);
        return false;
      }
      warn(`[background] the store works again (it had paused: ${degradedReason}); routing is back on`);
      degradedReason = null;
      return true;
    },

    // ---- queue --------------------------------------------------------------------------------------------------
    /** Add a routed delivery. Returns false when the store is off. */
    enqueue(row) {
      return guarded((d) => {
        stmt(
          d,
          "qIns",
          "INSERT INTO triage_queue (id, project_slug, target_session_id, origin, source_ref, text, model, coalesce_key, topic_id, enqueued_at, state, attempts) VALUES (?,?,?,?,?,?,?,?,?,?, 'queued', 0)",
        ).run(row.id, row.projectSlug, row.targetSessionId, row.origin, row.sourceRef ?? null, row.text, row.model ? JSON.stringify(row.model) : null, row.coalesceKey ?? null, row.topicId ?? null, row.enqueuedAt ?? now());
        return true;
      }, false);
    },
    /** Queued + running rows of one project (the bound is on these). */
    countOpen(projectSlug) {
      return guarded((d) => Number(stmt(d, "qCount", "SELECT COUNT(*) AS n FROM triage_queue WHERE project_slug = ? AND state IN ('queued','running')").get(projectSlug)?.n ?? 0), 0);
    },
    getQueue(id) {
      return guarded((d) => queueRowOf(stmt(d, "qGet", "SELECT * FROM triage_queue WHERE id = ?").get(id)));
    },
    /** A queued (not yet running) row of the same session + coalesce key, oldest first. */
    findQueuedByKey(sessionId, coalesceKey) {
      if (!coalesceKey) return null;
      return guarded((d) => queueRowOf(stmt(d, "qKey", "SELECT * FROM triage_queue WHERE target_session_id = ? AND coalesce_key = ? AND state = 'queued' ORDER BY enqueued_at LIMIT 1").get(sessionId, coalesceKey)));
    },
    listQueue(states) {
      return guarded((d) => {
        const marks = states.map(() => "?").join(",");
        return d.prepare(`SELECT * FROM triage_queue WHERE state IN (${marks}) ORDER BY enqueued_at`).all(...states).map(queueRowOf);
      }, []);
    },
    updateQueue(id, patch) {
      const cols = { state: "state", attempts: "attempts", triageSessionId: "triage_session_id", fallbackReason: "fallback_reason", sessionDeleteAfter: "session_delete_after", sessionDeleted: "session_deleted", error: "error" };
      const keys = Object.keys(patch).filter((k) => k in cols);
      if (keys.length === 0) return true;
      return guarded((d) => {
        d.prepare(`UPDATE triage_queue SET ${keys.map((k) => `${cols[k]} = ?`).join(", ")} WHERE id = ?`).run(...keys.map((k) => (typeof patch[k] === "boolean" ? (patch[k] ? 1 : 0) : patch[k])), id);
        return true;
      }, false);
    },
    /** The running row whose triage session is `sessionId`. */
    runningBySession(sessionId) {
      return guarded((d) => queueRowOf(stmt(d, "qSess", "SELECT * FROM triage_queue WHERE triage_session_id = ? AND state = 'running'").get(sessionId)));
    },
    /** Triage sessions still to delete (their time has come). */
    sessionsToDelete(at) {
      return guarded((d) => d.prepare("SELECT * FROM triage_queue WHERE triage_session_id IS NOT NULL AND session_deleted = 0 AND session_delete_after IS NOT NULL AND session_delete_after <= ?").all(at).map(queueRowOf), []);
    },

    // ---- items (the one recorded outcome) -----------------------------------------------------------------------
    /**
     * Record the outcome of a queue row, once. Returns true when THIS call recorded it, false when one already exists (or the store is off).
     * The queue row moves to `done` / `fallback` in the same transaction.
     */
    recordItem({ queueId, action, summary = null, reason = null, topicId = null, tokensIn = null, tokensOut = null, triageSessionId = null, id }) {
      if (!ACTIONS.includes(action)) throw new Error(`unknown background action "${action}"`);
      return guarded((d) => {
        return tx(d, () => {
          const q = stmt(d, "qGet", "SELECT * FROM triage_queue WHERE id = ?").get(queueId);
          if (!q) return false;
          const r = stmt(
            d,
            "iIns",
            "INSERT OR IGNORE INTO background_item (id, queue_id, project_slug, target_session_id, origin, source_ref, topic_id, action, summary, reason, at, triage_session_id, tokens_in, tokens_out) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          ).run(id ?? `bi_${queueId}`, queueId, q.project_slug, q.target_session_id, q.origin, q.source_ref ?? null, topicId ?? q.topic_id ?? null, action, summary, reason, now(), triageSessionId ?? q.triage_session_id ?? null, tokensIn, tokensOut);
          if (Number(r?.changes ?? 0) === 0) return false;
          stmt(d, "qDone", "UPDATE triage_queue SET state = ? WHERE id = ?").run(action === "fallback" ? "fallback" : "done", queueId);
          bumpRev(d, q.target_session_id);
          return true;
        });
      }, false);
    },
    /** What the triage run spent (read from its session before the session is deleted). */
    setItemUsage(queueId, tokensIn, tokensOut) {
      return guarded((d) => {
        stmt(d, "iUse", "UPDATE background_item SET tokens_in = ?, tokens_out = ? WHERE queue_id = ?").run(Number.isFinite(tokensIn) ? tokensIn : null, Number.isFinite(tokensOut) ? tokensOut : null, queueId);
        return true;
      }, false);
    },
    hasItem(queueId) {
      return guarded((d) => stmt(d, "iHas", "SELECT 1 AS x FROM background_item WHERE queue_id = ?").get(queueId) != null, false);
    },
    /** Box-side reads only (the engine's own tests and the box-read notes). Never wired to a channel. */
    readItemsForBox({ limit = 50 } = {}) {
      return guarded((d) => d.prepare("SELECT * FROM background_item ORDER BY at DESC LIMIT ?").all(Math.max(1, Math.min(500, limit))), []);
    },
    /**
     * What this source did before, for the prompt of its next check-in: the newest recorded outcomes of the same source within `sinceMs` (a
     * message from a source with a stable reference matches on origin + reference; without one, on origin + chat). A hand-back is not an
     * outcome about the content and is left out. Box-side only.
     */
    recentOutcomes({ origin, sourceRef = null, targetSessionId = null, excludeQueueId = null, sinceMs, limit = 3 }) {
      if (!origin) return [];
      return guarded((d) => {
        // a plugin completion's reference is its own job id (never the same twice): that source is told apart by its chat
        const byRef = sourceRef != null && sourceRef !== "" && origin !== "plugin";
        const rows = d
          .prepare(
            `SELECT action, summary, at FROM background_item WHERE origin = ? AND ${byRef ? "source_ref = ?" : "target_session_id = ?"} AND action != 'fallback' AND at >= ? AND queue_id != ? ORDER BY at DESC LIMIT ?`,
          )
          .all(origin, byRef ? sourceRef : targetSessionId, now() - sinceMs, excludeQueueId ?? "", Math.max(1, Math.min(10, limit)));
        return rows.map((r) => ({ action: r.action, summary: r.summary ?? null, at: r.at }));
      }, []);
    },
    /** Box-side read behind `box_read background_items`: filtered, newest first. Never wired to a channel the clients can call. */
    queryItems({ project = null, origin = null, sinceMs = null, query = null, limit = 50 } = {}) {
      return guarded((d) => {
        const where = [];
        const params = [];
        if (project) (where.push("project_slug = ?"), params.push(project));
        if (origin) (where.push("origin = ?"), params.push(origin));
        if (sinceMs != null) (where.push("at >= ?"), params.push(now() - sinceMs));
        if (query) (where.push("instr(lower(COALESCE(summary, '')), lower(?)) > 0"), params.push(query));
        return d
          .prepare(`SELECT * FROM background_item ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC LIMIT ?`)
          .all(...params, Math.max(1, Math.min(100, limit)));
      }, []);
    },
    /** Rows whose outcome is recorded but whose triage session has no delete time (a run that crashed between the two). */
    undeletedDecidedSessions() {
      return guarded((d) => d.prepare("SELECT * FROM triage_queue WHERE state IN ('done','fallback') AND triage_session_id IS NOT NULL AND session_deleted = 0 AND session_delete_after IS NULL").all().map(queueRowOf), []);
    },
    countItems() {
      return guarded((d) => Number(d.prepare("SELECT COUNT(*) AS n FROM background_item").get()?.n ?? 0), 0);
    },

    // ---- live cards ---------------------------------------------------------------------------------------------
    getCardByJob(scheduleJobId) {
      return guarded((d) => cardOf(stmt(d, "cJob", "SELECT * FROM live_card WHERE schedule_job_id = ?").get(scheduleJobId)));
    },
    getCard(id) {
      return guarded((d) => cardOf(stmt(d, "cGet", "SELECT * FROM live_card WHERE id = ?").get(id)));
    },
    /** Insert or replace a card (one per schedule job). */
    saveCard(card) {
      return guarded((d) => {
        stmt(
          d,
          "cSave",
          `INSERT INTO live_card (id, topic_id, schedule_job_id, target_session_id, anchor_session_id, watched, status_line, needs_you, checked_at, next_at, message_id, history, ended_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET topic_id=excluded.topic_id, target_session_id=excluded.target_session_id, anchor_session_id=excluded.anchor_session_id, watched=excluded.watched,
             status_line=excluded.status_line, needs_you=excluded.needs_you, checked_at=excluded.checked_at, next_at=excluded.next_at, message_id=excluded.message_id, history=excluded.history, ended_at=excluded.ended_at`,
        ).run(card.id, card.topicId ?? null, card.scheduleJobId, card.targetSessionId, card.anchorSessionId ?? card.targetSessionId, card.watched, card.status, card.needsYou ? 1 : 0, card.checkedAt, card.nextAt ?? null, card.messageId ?? null, JSON.stringify((card.history ?? []).slice(0, HISTORY_MAX)), card.endedAt ?? null);
        bumpRev(d, card.anchorSessionId ?? card.targetSessionId);
        if (card.targetSessionId !== (card.anchorSessionId ?? card.targetSessionId)) bumpRev(d, card.targetSessionId);
        return true;
      }, false);
    },
    activeCards() {
      return guarded((d) => d.prepare("SELECT * FROM live_card WHERE ended_at IS NULL").all().map(cardOf), []);
    },
    /** Cards whose anchor or target session is one of `sessionIds`, active first, newest check first. */
    cardsForSessions(sessionIds) {
      if (!Array.isArray(sessionIds) || sessionIds.length === 0) return [];
      return guarded((d) => {
        const marks = sessionIds.map(() => "?").join(",");
        return d.prepare(`SELECT * FROM live_card WHERE anchor_session_id IN (${marks}) OR target_session_id IN (${marks}) ORDER BY (ended_at IS NOT NULL), checked_at DESC`).all(...sessionIds, ...sessionIds).map(cardOf);
      }, []);
    },
    revisionOf(sessionIds) {
      if (!Array.isArray(sessionIds) || sessionIds.length === 0) return 0;
      return guarded((d) => {
        const marks = sessionIds.map(() => "?").join(",");
        return Number(d.prepare(`SELECT COALESCE(SUM(rev), 0) AS n FROM session_rev WHERE session_id IN (${marks})`).get(...sessionIds)?.n ?? 0);
      }, 0);
    },
    bumpRevision(sessionId) {
      return guarded((d) => {
        bumpRev(d, sessionId);
        return true;
      }, false);
    },

    // ---- ask holds ----------------------------------------------------------------------------------------------
    addAskHold(h) {
      return guarded((d) => {
        stmt(d, "hIns", "INSERT OR REPLACE INTO ask_hold (queue_id, session_id, message_id, topic_id, source_ref, created_at, cleared_at) VALUES (?,?,?,?,?,?,NULL)").run(h.queueId, h.sessionId, h.messageId, h.topicId ?? null, h.sourceRef ?? null, h.createdAt ?? now());
        return true;
      }, false);
    },
    openAskHolds(sessionId = null) {
      return guarded(
        (d) =>
          (sessionId ? d.prepare("SELECT * FROM ask_hold WHERE cleared_at IS NULL AND session_id = ?").all(sessionId) : d.prepare("SELECT * FROM ask_hold WHERE cleared_at IS NULL").all()).map((r) => ({
            queueId: r.queue_id,
            sessionId: r.session_id,
            messageId: r.message_id,
            topicId: r.topic_id ?? null,
            sourceRef: r.source_ref ?? null,
            createdAt: r.created_at,
          })),
        [],
      );
    },
    clearAskHold(queueId) {
      return guarded((d) => {
        stmt(d, "hClr", "UPDATE ask_hold SET cleared_at = ? WHERE queue_id = ? AND cleared_at IS NULL").run(now(), queueId);
        return true;
      }, false);
    },

    // ---- retention ----------------------------------------------------------------------------------------------
    /** Items: 30 days or 5,000 rows. Ended cards: 30 days. Finished queue rows: 7 days (their session already deleted). Cleared holds: 7 days. */
    prune() {
      return guarded((d) => {
        const t = now();
        lastPruneAt = t;
        let n = 0;
        n += Number(d.prepare("DELETE FROM background_item WHERE at < ?").run(t - ITEM_RETENTION_MS)?.changes ?? 0);
        n += Number(d.prepare("DELETE FROM background_item WHERE id IN (SELECT id FROM background_item ORDER BY at DESC LIMIT -1 OFFSET ?)").run(itemMaxRows)?.changes ?? 0);
        n += Number(d.prepare("DELETE FROM live_card WHERE ended_at IS NOT NULL AND ended_at < ?").run(t - CARD_RETENTION_MS)?.changes ?? 0);
        n += Number(
          d
            .prepare("DELETE FROM triage_queue WHERE state IN ('done','fallback') AND enqueued_at < ? AND (triage_session_id IS NULL OR session_deleted = 1) AND NOT EXISTS (SELECT 1 FROM ask_hold h WHERE h.queue_id = triage_queue.id AND h.cleared_at IS NULL)")
            .run(t - QUEUE_RETENTION_MS)?.changes ?? 0,
        );
        d.prepare("DELETE FROM ask_hold WHERE cleared_at IS NOT NULL AND cleared_at < ?").run(t - QUEUE_RETENTION_MS);
        return n;
      }, 0);
    },
    lastPruneAt: () => lastPruneAt,

    close() {
      closeHandle();
      off = true;
      loggedOff = true;
    },
  };
  return api;
}
