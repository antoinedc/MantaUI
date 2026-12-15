// promptOrigins.mjs — a positive record of WHO authored each prompt message
// (shared-knowledge spec §9.2). The knowledge system treats a message as
// user-authored evidence only when a `user` origin was recorded for its id at
// the one chokepoint every manta-server prompt passes through
// (`postPrompt` in opencode.mjs). Anything else — another origin, no record,
// a message from before the upgrade — is NOT user-authored (fail closed).
//
// Storage: one table in `statePath("knowledge", "state.sqlite")`, the same
// file the knowledge engine keeps its other tables in (so the connection runs
// WAL + a busy timeout and creates only its own table). Rows are kept 90 days.
//
// `node:sqlite` needs Node 24 (the box runtime). Without it the store reports
// `available: false`, records nothing and answers "not user-authored" — it
// never throws into the send path.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";

let defaultSqlite = null;
try {
  defaultSqlite = await import("node:sqlite");
} catch {
  defaultSqlite = null;
}

export const PROMPT_ORIGINS = Object.freeze(["user", "schedule", "webhook", "peer", "job", "routine", "plugin", "tracker", "settled", "unknown"]);
// ("settled": what Manta tells a session in place of the user's answer to a question it settled under the user's settings: never evidence of the user's words)
const SOURCE_REF_MAX = 200;
export const PROMPT_ORIGIN_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
const BUSY_TIMEOUT_MS = 5000;
const RECORDS_CHUNK = 400; // well under SQLite's bound-parameter limit
/** The origins that are events on a project's timeline; every other origin is only a time (for the rhythm). */
const EVENT_ORIGINS = ["user", "schedule"];
export const ACTIVITY_EVENT_LIMIT = 10_000;
export const ACTIVITY_STAMP_LIMIT = 20_000;
export const ACTIVITY_PER_SESSION = 500;

/** The default store file (shared with the knowledge engine's other tables). */
export function defaultPromptOriginsPath() {
  return statePath("knowledge", "state.sqlite");
}

/** Anything that is not a known origin string is `unknown` — never "user" by accident. */
export function normalizeOrigin(origin) {
  return typeof origin === "string" && PROMPT_ORIGINS.includes(origin) ? origin : "unknown";
}

/** The id of whatever sent a background prompt (a schedule job, a hook, a cap job, a session, a routine, an item): a short string or null. */
export function normalizeSourceRef(ref) {
  return typeof ref === "string" && ref !== "" ? ref.slice(0, SOURCE_REF_MAX) : null;
}

/**
 * @param {object} [deps]
 * @param {string} [deps.path]  sqlite file (default `statePath("knowledge","state.sqlite")`).
 * @param {() => number} [deps.now]
 * @param {{ DatabaseSync: Function } | null} [deps.sqliteModule]  injectable node:sqlite module; `null` = unavailable.
 * @param {(...a: any[]) => void} [deps.warn]
 * @returns {{
 *   available: boolean,
 *   record: (o: { messageID: string, sessionID: string, origin?: string, sourceRef?: string, busy?: boolean|null, fresh?: boolean }) => boolean,
 *   activitySince: (sinceMs: number, o?: { eventLimit?: number, stampLimit?: number, perSession?: number }) => { rows: Array<{ messageID: string, sessionID: string, origin: string, at: number, busy: boolean|null, first: boolean }>, stamps: Array<{ sessionID: string, at: number }> },
 *   get: (messageID: string) => string | null,
 *   isUserAuthored: (messageID: string) => boolean,
 *   userSessions: () => { sessions: Set<string>, since: number | null },
 *   prune: () => number,
 *   close: () => void,
 * }}
 */
export function createPromptOrigins(deps = {}) {
  const { path = defaultPromptOriginsPath(), now = Date.now, sqliteModule = defaultSqlite, warn = console.warn } = deps;
  const available = sqliteModule != null && typeof sqliteModule.DatabaseSync === "function";

  let db = null;
  let failed = false; // an open failure is not retried in a loop; the store stays inert
  let hasSourceRef = false;
  let hasBusy = false;
  let hasFresh = false;
  let lastPruneAt = 0;
  const stmts = {};

  function open() {
    if (db) return db;
    if (!available || failed) return null;
    try {
      mkdirSync(dirname(path), { recursive: true });
      const d = new sqliteModule.DatabaseSync(path);
      d.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      d.exec("PRAGMA journal_mode = WAL");
      d.exec(`CREATE TABLE IF NOT EXISTS prompt_origin (
        message_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        at INTEGER NOT NULL)`);
      d.exec("CREATE INDEX IF NOT EXISTS prompt_origin_at ON prompt_origin (at)");
      // Three columns are added in place to a file that already holds rows, each guarded by a column check so a second start adds nothing; existing
      // rows keep NULL. `source_ref` (consolidated work, phase 1): which schedule job / hook / cap job / session / routine / item sent a background
      // prompt. `busy`: was the session running when the prompt was sent (1 / 0; NULL = not known; the project-summary writer reads it, spec
      // 2026-11-30-project-summary-relevance §5.2). `fresh`: 1 only when the box saw the chat created and this was the first thing sent into it — the
      // one positive evidence that a message BEGAN a chat (NULL = not known, which is never read as "began"). The origin record itself (what a person
      // typed) must keep working without any of them.
      const addColumn = (name, ddl) => {
        try {
          if (!d.prepare("PRAGMA table_info(prompt_origin)").all().some((c) => c.name === name)) d.exec(`ALTER TABLE prompt_origin ADD COLUMN ${name} ${ddl}`);
          return true;
        } catch (e) {
          warn(`[promptOrigins] could not add ${name}; origins are recorded without it:`, e?.message ?? e);
          return false;
        }
      };
      hasSourceRef = addColumn("source_ref", "TEXT");
      hasBusy = addColumn("busy", "INTEGER");
      hasFresh = addColumn("fresh", "INTEGER");
      const insertCols = ["message_id", "session_id", "origin", "at", ...(hasSourceRef ? ["source_ref"] : []), ...(hasBusy ? ["busy"] : []), ...(hasFresh ? ["fresh"] : [])];
      stmts.insert = d.prepare(`INSERT OR IGNORE INTO prompt_origin (${insertCols.join(", ")}) VALUES (${insertCols.map(() => "?").join(", ")})`);
      // events (the owner's and scheduled prompts) and stamps (every other origin: only a time and its session) are two reads with their own bounds,
      // so a flood of agent prompts in one busy project can never evict a quiet project's older events from the window
      stmts.events = d.prepare(`SELECT message_id, session_id, origin, at, ${hasBusy ? "busy" : "NULL AS busy"}, ${hasFresh ? "fresh" : "NULL AS fresh"} FROM prompt_origin WHERE at >= ? AND origin IN (${EVENT_ORIGINS.map((o) => `'${o}'`).join(", ")}) ORDER BY at DESC, rowid DESC LIMIT ?`);
      stmts.stamps = d.prepare(
        `SELECT session_id, at FROM (SELECT session_id, at, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY at DESC) AS rn FROM prompt_origin WHERE at >= ? AND origin NOT IN (${EVENT_ORIGINS.map((o) => `'${o}'`).join(", ")})) WHERE rn <= ? ORDER BY at DESC LIMIT ?`,
      );
      // reads enforce the retention themselves (`at >= cutoff`): a row is only DELETED by a later write, so without this an expired record would still be answered
      stmts.get = d.prepare(hasSourceRef ? "SELECT origin, session_id, source_ref FROM prompt_origin WHERE message_id = ? AND at >= ?" : "SELECT origin, session_id FROM prompt_origin WHERE message_id = ? AND at >= ?");
      stmts.prune = d.prepare("DELETE FROM prompt_origin WHERE at < ?");
      stmts.userSessions = d.prepare("SELECT DISTINCT session_id FROM prompt_origin WHERE origin = 'user'");
      stmts.firstAt = d.prepare("SELECT MIN(at) AS first FROM prompt_origin");
      db = d;
      return db;
    } catch (e) {
      failed = true;
      warn("[promptOrigins] store unavailable:", e?.message ?? e);
      return null;
    }
  }

  /** The oldest `at` a record may have and still be answered (the same bound `prune` deletes below). */
  const cutoff = () => now() - PROMPT_ORIGIN_RETENTION_MS;

  function prune() {
    const d = open();
    if (!d) return 0;
    try {
      const r = stmts.prune.run(cutoff());
      lastPruneAt = now();
      return Number(r?.changes ?? 0);
    } catch (e) {
      warn("[promptOrigins] prune failed:", e?.message ?? e);
      return 0;
    }
  }

  return {
    available,

    /**
     * Record the origin of a prompt message. First write wins: V2 treats a
     * re-posted message id as the same message, so a later call can neither
     * upgrade nor downgrade it. Never throws; returns whether a row was added.
     * The caller (opencode.mjs postPrompt) records only AFTER opencode accepted
     * the message and never for an id that already existed in that session.
     */
    record({ messageID, sessionID, origin, sourceRef, busy, fresh } = {}) {
      if (typeof messageID !== "string" || !messageID || typeof sessionID !== "string" || !sessionID) return false;
      const d = open();
      if (!d) return false;
      try {
        const t = now();
        const kind = normalizeOrigin(origin);
        const values = [messageID, sessionID, kind, t];
        if (hasSourceRef) values.push(normalizeSourceRef(sourceRef));
        if (hasBusy) values.push(busy === true ? 1 : busy === false ? 0 : null);
        if (hasFresh) values.push(fresh === true && kind === "user" ? 1 : null);
        const r = stmts.insert.run(...values);
        if (t - lastPruneAt > PRUNE_EVERY_MS) prune();
        return Number(r?.changes ?? 0) > 0;
      } catch (e) {
        warn("[promptOrigins] record failed:", e?.message ?? e);
        return false;
      }
    },

    /** The recorded origin, or null when there is no record. */
    get(messageID) {
      if (typeof messageID !== "string" || !messageID) return null;
      const d = open();
      if (!d) return null;
      try {
        return stmts.get.get(messageID, cutoff())?.origin ?? null;
      } catch (e) {
        warn("[promptOrigins] get failed:", e?.message ?? e);
        return null;
      }
    },

    /** The recorded `{origin, sessionID, sourceRef}`, or null when there is no record (`sourceRef` is null for a row written without one). */
    getRecord(messageID) {
      if (typeof messageID !== "string" || !messageID) return null;
      const d = open();
      if (!d) return null;
      try {
        const r = stmts.get.get(messageID, cutoff());
        return r ? { origin: r.origin, sessionID: r.session_id, sourceRef: r.source_ref ?? null } : null;
      } catch (e) {
        warn("[promptOrigins] getRecord failed:", e?.message ?? e);
        return null;
      }
    },

    /**
     * The recorded `{origin, sourceRef}` of many messages at once, as a Map keyed by message id (an id with no record is absent). One indexed
     * query per 400 ids, so a transcript read costs a handful of lookups however long the history. Never throws (a failure answers nothing).
     */
    getRecords(messageIDs) {
      const out = new Map();
      const ids = [...new Set((Array.isArray(messageIDs) ? messageIDs : []).filter((x) => typeof x === "string" && x))];
      if (ids.length === 0) return out;
      const d = open();
      if (!d) return out;
      try {
        const cols = hasSourceRef ? "message_id, origin, source_ref" : "message_id, origin";
        for (let i = 0; i < ids.length; i += RECORDS_CHUNK) {
          const chunk = ids.slice(i, i + RECORDS_CHUNK);
          for (const r of d.prepare(`SELECT ${cols} FROM prompt_origin WHERE at >= ? AND message_id IN (${chunk.map(() => "?").join(",")})`).all(cutoff(), ...chunk)) {
            out.set(r.message_id, { origin: r.origin, sourceRef: r.source_ref ?? null });
          }
        }
        return out;
      } catch (e) {
        warn("[promptOrigins] getRecords failed:", e?.message ?? e);
        return new Map();
      }
    },

    /**
     * What the project summaries read: everything recorded since `sinceMs` (a 14-day window), in two bounded reads —
     *   `rows`: the owner's and scheduled prompts (the timeline's events), newest first, at most `eventLimit`: `{messageID, sessionID, origin, at,
     *           busy: true|false|null, first}`, where `first` is true ONLY for a user row the box recorded as the first message into a chat it saw
     *           created. Every other user row — a later message, the oldest row that survived 90-day pruning, a chat that predates recording — is a message
     *           into an existing chat: which row is the earliest one we still hold says nothing about whether the chat began there;
     *   `stamps`: every other origin as `{sessionID, at}` only (they count for a project's rhythm, nothing else), newest first, at most `perSession` per
     *           session and `stampLimit` in all.
     * The time range, not a row count, is what bounds it: a busy project cannot push a quiet one out. One range read on the `at` index and one window
     * query over the same range. Never throws (an unavailable store answers nothing).
     */
    activitySince(sinceMs, { eventLimit = ACTIVITY_EVENT_LIMIT, stampLimit = ACTIVITY_STAMP_LIMIT, perSession = ACTIVITY_PER_SESSION } = {}) {
      const d = open();
      if (!d) return { rows: [], stamps: [] };
      try {
        const since = Number.isFinite(sinceMs) ? sinceMs : 0;
        const bound = (n, max) => Math.max(1, Math.min(max, Math.floor(n)));
        const raw = stmts.events.all(since, bound(eventLimit, 50_000));
        const stamps = stmts.stamps.all(since, bound(perSession, 5000), bound(stampLimit, 100_000)).map((r) => ({ sessionID: r.session_id, at: Number(r.at) }));
        return {
          rows: raw.map((r) => ({
            messageID: r.message_id,
            sessionID: r.session_id,
            origin: r.origin,
            at: Number(r.at),
            busy: r.busy === 1 ? true : r.busy === 0 ? false : null,
            first: r.origin === "user" && r.fresh === 1,
          })),
          stamps,
        };
      } catch (e) {
        warn("[promptOrigins] activitySince failed:", e?.message ?? e);
        return { rows: [], stamps: [] };
      }
    },

    /** True only for a recorded `user` origin; no record, any other origin, or a store failure is false. */
    isUserAuthored(messageID) {
      return this.get(messageID) === "user";
    },

    /**
     * Every session with at least one prompt recorded as typed by the user, and when the record begins (the oldest row of any origin, ms; null when
     * it is empty). A session with no `user` row is one nobody typed in through Manta (a script or a job driving opencode, a routine, a trial).
     * Unlike the lookups above this THROWS when the store can't be read: an answer of "nobody typed anywhere" would be wrong, not safe.
     */
    userSessions() {
      const d = open();
      if (!d) throw new Error("the record of what the user typed isn't available on this box");
      try {
        const sessions = new Set(stmts.userSessions.all().map((r) => r.session_id));
        const first = stmts.firstAt.get()?.first;
        return { sessions, since: typeof first === "number" ? first : null };
      } catch (e) {
        throw new Error(`the record of what the user typed couldn't be read: ${e?.message ?? e}`);
      }
    },

    /** Drop rows older than the 90-day retention. Returns the number removed. */
    prune,

    close() {
      if (db) {
        try {
          db.close();
        } catch {
          /* already closed */
        }
        db = null;
      }
      failed = true; // a closed store stays inert
    },
  };
}
