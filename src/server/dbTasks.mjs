// dbTasks.mjs — heavy READ-ONLY queries over opencode's own SQLite store, written
// as plain `(db, args) => result` functions so they run in two places with the
// SAME code: inside the dbWorker thread (production: manta-server's event loop
// never waits on them) and inline against a handle (tests, or MANTA_DB_OFFLOAD=inline).
//
// WHY: node:sqlite is synchronous. On the real box the history is ~34 GB, and a
// query whose predicate cannot be answered from an index (a text search over all
// parts, a 14-day tool-call scan, a GROUP BY over every message) is a multi-minute
// call. On the main thread that freezes every client (the 2026-10-19 wedge class).
//
// The shared trick is time windows: walk the message table in WINDOWS of ~N
// messages using the `time_created` index, run the caller's SQL over each window,
// and stop at a hard deadline. Every window is a short, index-driven query; a
// deadline returns what was read so far plus where to resume, so the result
// degrades to "the newest part of the answer" instead of "nothing" or "a frozen
// server".

import { isPauseGap } from "../shared/cacheTtlPolicy.mjs";
import { aggregateEndpointStats, extractEndpointRow, scanSessionSync, latestRowsForSessions } from "./modelLedger.mjs";

export const WINDOW_TOKEN = "/*RANGE*/";
const MAXT = 8_640_000_000_000_000; // beyond any epoch ms

const intOr = (v, d) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d);

/**
 * The time bound `windowMessages` messages away from `edge` along the
 * `time_created` index (an index walk of that many entries, no row reads).
 * dir "desc": the time_created of the windowMessages-th newest message <= edge;
 * dir "asc": of the windowMessages-th oldest message >= edge. null → fewer
 * messages than that remain (the window is the whole remainder).
 */
function windowEdge(db, dir, edge, windowMessages, sessionId) {
  const scope = sessionId ? "session_id = ? AND " : "";
  const sql =
    dir === "desc"
      ? `SELECT time_created AS t FROM session_message WHERE ${scope}time_created <= ? ORDER BY time_created DESC LIMIT 1 OFFSET ?`
      : `SELECT time_created AS t FROM session_message WHERE ${scope}time_created >= ? ORDER BY time_created ASC LIMIT 1 OFFSET ?`;
  const row = db.prepare(sql).get(...(sessionId ? [sessionId] : []), edge, windowMessages - 1);
  return row && typeof row.t === "number" ? row.t : null;
}

/**
 * Successive inclusive [lo, hi] time windows covering [from..to] in `dir`
 * order, each ~windowMessages messages wide. Ties at a boundary stay inside one
 * window (both ends inclusive, the next window starts past it).
 */
export function* windowRanges(db, { dir = "desc", from, to, windowMessages = 200, sessionId }) {
  const asc = dir === "asc";
  let edge = Number.isFinite(from) ? Math.trunc(from) : asc ? 0 : MAXT;
  const far = Number.isFinite(to) ? Math.trunc(to) : asc ? MAXT : 0;
  const size = Math.max(1, intOr(windowMessages, 200));
  for (;;) {
    if (asc ? edge > far : edge < far) return;
    let bound = windowEdge(db, dir, edge, size, sessionId);
    bound = bound === null ? far : asc ? Math.min(bound, far) : Math.max(bound, far);
    yield asc ? { lo: edge, hi: bound, next: bound + 1 } : { lo: bound, hi: edge, next: bound - 1 };
    if (bound === far) return;
    edge = asc ? bound + 1 : bound - 1;
  }
}

/**
 * Run `sql` over successive time windows of the message table.
 *
 * `sql` MUST contain WINDOW_TOKEN exactly where an extra `AND <col> >= lo AND
 * <col> <= hi` belongs; the token is replaced with integer literals only (no
 * injection surface). It must NOT carry its own LIMIT — the remaining row budget
 * is appended.
 *
 * `sessionId` scopes the window walk to one session (the (session_id,
 * time_created, id) index) — the caller's SQL must filter on it too.
 *
 * @returns {{rows: any[], complete: boolean, limited: boolean, resumeAt: number|null, windows: number}}
 *   complete: every window up to `to` was read. limited: stopped because `limit`
 *   rows were collected. Neither: the deadline hit → continue from `resumeAt`
 *   (the next unread edge, same direction/inclusivity as `from`).
 */
export function scanWindows(db, o) {
  const dir = o.dir === "asc" ? "asc" : "desc";
  const col = o.col ?? "p.time_created";
  const limit = Math.max(1, intOr(o.limit, 800));
  const params = o.params ?? [];
  const deadlineAt = Number.isFinite(o.deadlineAt) ? o.deadlineAt : Infinity;
  const rows = [];
  let windows = 0;
  let resumeAt = Number.isFinite(o.from) ? Math.trunc(o.from) : dir === "asc" ? 0 : MAXT;
  for (const w of windowRanges(db, { dir, from: o.from, to: o.to, windowMessages: o.windowMessages, sessionId: o.sessionId })) {
    if (Date.now() >= deadlineAt) return { rows, complete: false, limited: false, resumeAt, windows };
    const range = `AND ${col} >= ${w.lo} AND ${col} <= ${w.hi}`;
    const text = `${o.sql.replace(WINDOW_TOKEN, range)} LIMIT ${limit - rows.length}`;
    for (const r of db.prepare(text).all(...params)) rows.push(r);
    windows++;
    resumeAt = w.next;
    if (rows.length >= limit) return { rows, complete: false, limited: true, resumeAt, windows };
  }
  return { rows, complete: true, limited: false, resumeAt: null, windows };
}

/** A caller's one read-only statement, as is (contextProjects). */
function allRows(db, { sql, params = [] }) {
  return db.prepare(sql).all(...params);
}

/** The generic worker entry: a plain `sql` over time windows (contextSearch, tool scan, message search). */
function windowedRows(db, args) {
  return scanWindows(db, { ...args, deadlineAt: Date.now() + intOr(args.budgetMs, 15_000) });
}

/**
 * Per-endpoint measurement over assistant messages created >= sinceMs, newest
 * first, window by window. The JSON walk (tool calls) and the aggregation both
 * happen HERE, off the main thread; only the small result crosses back.
 * `complete:false` → the deadline hit: the figures cover the NEWEST part of the
 * window only (`coveredFromMs` says how far back).
 */
function endpointStats(db, { sinceMs = 0, budgetMs = 60_000, windowMessages = 400 } = {}) {
  const deadlineAt = Date.now() + intOr(budgetMs, 60_000);
  const since = Math.max(0, intOr(sinceMs, 0));
  const stmtText = (w) => `SELECT m.data AS data FROM session_message m WHERE m.type = 'assistant' AND m.time_created >= ${w.lo} AND m.time_created <= ${w.hi}`;
  const rows = [];
  let coveredFromMs = null;
  let complete = true;
  for (const w of windowRanges(db, { dir: "desc", to: since, windowMessages })) {
    if (Date.now() >= deadlineAt) {
      complete = false;
      break;
    }
    for (const { data } of db.prepare(stmtText(w)).all()) {
      const row = extractEndpointRow(data);
      if (row) rows.push(row);
    }
    coveredFromMs = w.lo;
  }
  return { endpoints: aggregateEndpointStats(rows), complete, coveredFromMs };
}

/**
 * ⌘F text search over the given sessions, newest first. One session at a time
 * (each walks its own (session_id, time_created) index in windows), merged and
 * cut to `limit`. `sql` is the caller's part query with WINDOW_TOKEN and a
 * single `p.session_id = ?` placeholder first, then `pattern`.
 */
function sessionSearch(db, { scope, sql, pattern, limit = 800, perSessionLimit = limit, budgetMs = 8_000, windowMessages = 100 }) {
  const deadlineAt = Date.now() + intOr(budgetMs, 8_000);
  const all = [];
  let complete = true;
  for (const sessionId of scope) {
    if (Date.now() >= deadlineAt) {
      complete = false;
      break;
    }
    const r = scanWindows(db, { sql, params: [sessionId, pattern], sessionId, limit: perSessionLimit, windowMessages, deadlineAt });
    for (const row of r.rows) all.push(row);
    if (!r.complete && !r.limited) complete = false;
  }
  all.sort((a, b) => b.time_created - a.time_created || (a.part_id < b.part_id ? 1 : a.part_id > b.part_id ? -1 : 0));
  return { rows: all.slice(0, limit), complete };
}

/**
 * Ledger rows for a batch of sessions: [{id, floor, ceil, meta}] → per-session
 * entries over message time_created in [floor, ceil). Processes items in order
 * until the budget is spent (always at least one), returning how many it did so
 * the caller can ask for the rest — each call stays short, results stream back.
 */
function ledgerScan(db, { items, pageRows = 100, budgetMs = 3_000 }) {
  const deadlineAt = Date.now() + intOr(budgetMs, 3_000);
  const results = [];
  let processed = 0;
  for (const it of items) {
    if (processed > 0 && Date.now() >= deadlineAt) break;
    const ceil = it.ceil === null || it.ceil === undefined || it.ceil === Infinity ? Number.MAX_SAFE_INTEGER : it.ceil;
    results.push({ index: processed, entries: scanSessionSync(db, it.id, it.meta, it.floor, ceil, pageRows) });
    processed++;
  }
  return { results, processed };
}

/** The newest ledger rows of each of `ids` that is a session (its metadata is read here too, for just those ids), any age. */
function ledgerLatestFor(db, { ids }) {
  return { results: latestRowsForSessions(db, ids) };
}

/**
 * Sessions with a user/assistant message created in [start, end), oldest first-message
 * first, with their first in-range message time. One index seek per candidate
 * session (session_id, time_created) instead of a GROUP BY over every message in the
 * range (25 s on the real box). Candidates are the sessions updated since `start`
 * (a session's time_updated is never older than its newest message beyond a small
 * slack — see LEDGER_HORIZON_SLACK_MS).
 */
function sessionsInRange(db, { start, end, slackMs = 10 * 60 * 1000 }) {
  const cands = db
    .prepare("SELECT id, directory, agent, time_updated FROM session_v2 WHERE time_updated IS NULL OR time_updated >= ?")
    .all(Math.max(0, intOr(start, 0) - slackMs));
  const first = db.prepare(
    "SELECT MIN(time_created) AS t FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') AND time_created >= ? AND time_created < ?",
  );
  const out = [];
  for (const c of cands) {
    const r = first.get(c.id, intOr(start, 0), intOr(end, MAXT));
    if (r && typeof r.t === "number") out.push({ sid: String(c.id), directory: c.directory ?? null, agent: c.agent ?? null, first_ts: r.t });
  }
  out.sort((a, b) => a.first_ts - b.first_ts || (a.sid < b.sid ? -1 : 1));
  return out;
}

/**
 * Which of `ids` hold no message at all, and when each session was created: one primary-key read and one indexed `LIMIT 1` seek on
 * (session_id, time_created) per id — never a count. A session that does not exist is simply absent from the answer.
 * @returns {{ results: Record<string, { empty: boolean, createdAt: number|null }> }}
 */
function sessionEmptiness(db, { ids }) {
  const session = db.prepare("SELECT time_created FROM session_v2 WHERE id = ?");
  const any = db.prepare("SELECT 1 AS x FROM session_message WHERE session_id = ? LIMIT 1");
  const results = {};
  for (const id of Array.isArray(ids) ? ids : []) {
    const s = session.get(id);
    if (!s) continue;
    results[id] = { empty: any.get(id) === undefined, createdAt: typeof s.time_created === "number" ? s.time_created : null };
  }
  return { results };
}

const SESSION_RECORD_CHUNK = 400; // ids per primary-key IN-query (well under SQLite's bound-variable limit)
const SESSION_RECORD_COLUMNS = ["parent_id", "directory", "agent", "metadata", "time_created", "time_updated"];

/**
 * Session records by id, in the shape `oc.readSession` gives after `sessionFromV2` (`{ id, parentID, directory, agent, metadata, time: { created, updated } }`), for
 * the callers that need the record of many sessions at once (the chat windows' pass): primary-key lookups only, in chunks of at most 400 ids; no message is read.
 * A session that does not exist is absent from the answer; a column the store's schema lacks leaves that field out (never a throw); `metadata` is the parsed object, or
 * omitted when null or unreadable; `parentID` is omitted for a top-level session; `title` is there only when asked for (`withTitle`).
 * @returns {Record<string, { id: string, parentID?: string, directory?: string, agent?: string, title?: string, metadata?: object, time: { created?: number, updated?: number } }>}
 */
function sessionsById(db, { ids = [], withTitle = false } = {}) {
  const cols = sessionRecordColumns(db, withTitle === true);
  const unique = [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === "string" && x))];
  const out = {};
  for (let i = 0; i < unique.length; i += SESSION_RECORD_CHUNK) {
    const chunk = unique.slice(i, i + SESSION_RECORD_CHUNK);
    const rows = db.prepare(`SELECT id${cols.map((c) => `, ${c}`).join("")} FROM session_v2 WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk);
    for (const r of rows) out[String(r.id)] = sessionRecord(r);
  }
  return out;
}

/** The record columns this store has (`title` too when `withTitle`): a column the schema lacks leaves that field out, never a throw. */
function sessionRecordColumns(db, withTitle) {
  const have = new Set(db.prepare("PRAGMA table_info(session_v2)").all().map((c) => c.name));
  return (withTitle ? [...SESSION_RECORD_COLUMNS, "title"] : SESSION_RECORD_COLUMNS).filter((c) => have.has(c));
}

/** One `session_v2` row as the record `oc.readSession` gives (see `sessionsById`); `title` only when the row was read with it (as `sessionFromV2` gives it: a string, "" when unset). */
function sessionRecord(r) {
  const rec = { id: String(r.id) };
  if (typeof r.parent_id === "string" && r.parent_id) rec.parentID = r.parent_id;
  if (typeof r.directory === "string") rec.directory = r.directory;
  if (typeof r.agent === "string") rec.agent = r.agent;
  if ("title" in r) rec.title = typeof r.title === "string" ? r.title : "";
  if (typeof r.metadata === "string" && r.metadata) {
    try {
      const md = JSON.parse(r.metadata);
      if (md && typeof md === "object" && !Array.isArray(md)) rec.metadata = md;
    } catch {
      /* unreadable metadata: left out, as a marker nobody can read marks nothing */
    }
  }
  const time = {};
  if (typeof r.time_created === "number") time.created = r.time_created;
  if (typeof r.time_updated === "number") time.updated = r.time_updated;
  rec.time = time;
  return rec;
}

/**
 * The sessions that run in any of these folders, in the record shape of `sessionsById` plus `title` — for the agents' conversation lists, which ask opencode
 * once per agent home otherwise (each ask boots that folder's location). `topLevelOnly` leaves out child sessions (`parent_id IS NULL`). One query per 400 folders; `session_v2` has
 * no index on `directory`, so this is one pass over the table (~25 ms for 24,000 sessions). Newest update first. No message is read.
 * @param {{ dirs?: string[], topLevelOnly?: boolean }} [args]
 * @returns {{ sessions: Array<{ id: string, parentID?: string, directory?: string, agent?: string, title: string, metadata?: object, time: { created?: number, updated?: number } }> }}
 */
function sessionsInDirectories(db, { dirs = [], topLevelOnly = false } = {}) {
  const cols = sessionRecordColumns(db, true);
  const unique = [...new Set((Array.isArray(dirs) ? dirs : []).filter((x) => typeof x === "string" && x))];
  const sessions = [];
  for (let i = 0; i < unique.length; i += SESSION_RECORD_CHUNK) {
    const chunk = unique.slice(i, i + SESSION_RECORD_CHUNK);
    const rows = db
      .prepare(`SELECT id${cols.map((c) => `, ${c}`).join("")} FROM session_v2 WHERE directory IN (${chunk.map(() => "?").join(",")})${topLevelOnly ? " AND parent_id IS NULL" : ""}`)
      .all(...chunk);
    for (const r of rows) sessions.push(sessionRecord(r));
  }
  return { sessions: sessions.sort((a, b) => (b.time.updated ?? 0) - (a.time.updated ?? 0)) };
}

/**
 * Facts about sessions for the topic planner (consolidated work, phase 2): one primary-key read, one `LIMIT 1` emptiness seek and the metadata
 * marker per id (`parent`, folder, title, times, routine / internal marks), and — when `scanHomes` — the ids of every top-level session whose folder
 * ends in `/home` (an agent's or Manta's own home; the caller decides which). Also the whole table's size, so the report can say how many sessions it
 * leaves alone. A session that does not exist is absent. A box whose session table has no `metadata` column answers without it.
 */
function topicSessionFacts(db, { ids = [], scanHomes = false }) {
  const hasMetadata = db.prepare("PRAGMA table_info(session_v2)").all().some((c) => c.name === "metadata");
  const session = db.prepare(`SELECT parent_id, directory, title, agent, time_created, time_updated${hasMetadata ? ", metadata" : ""} FROM session_v2 WHERE id = ?`);
  const any = db.prepare("SELECT 1 AS x FROM session_message WHERE session_id = ? LIMIT 1");
  const homeIds = scanHomes ? db.prepare("SELECT id FROM session_v2 WHERE parent_id IS NULL AND directory LIKE '%/home'").all().map((r) => String(r.id)) : [];
  const sessions = {};
  for (const id of new Set([...(Array.isArray(ids) ? ids : []), ...homeIds])) {
    const s = session.get(id);
    if (!s) continue;
    let routineId = null;
    let internal = ["title", "compaction", "summary"].includes(s.agent);
    try {
      const md = s.metadata ? JSON.parse(s.metadata) : null;
      routineId = typeof md?.manta?.routineId === "string" && md.manta.routineId ? md.manta.routineId : null;
      if (md?.manta?.internal === true) internal = true;
    } catch {
      /* unreadable metadata: not marked */
    }
    sessions[id] = {
      parentID: s.parent_id || null,
      directory: s.directory || "",
      title: s.title ?? "",
      createdAt: typeof s.time_created === "number" ? s.time_created : null,
      updatedAt: typeof s.time_updated === "number" ? s.time_updated : null,
      empty: any.get(id) === undefined,
      routineId,
      internal,
    };
  }
  const totals = { sessions: Number(db.prepare("SELECT count(*) AS n FROM session_v2").get().n), topLevel: Number(db.prepare("SELECT count(*) AS n FROM session_v2 WHERE parent_id IS NULL").get().n) };
  return { sessions, homeIds, totals };
}

/**
 * The human messages of these sessions, oldest first, for the topic planner: id, time, text cut to `maxChars`, and the first line of the answer
 * that followed (the first text among the first 4 assistant rows between this message and the next human one, cut to `answerChars`; read for the newest
 * `answersFor` messages of a session only, older ones carry an empty answer). Only `user`-type rows
 * are read as messages; the answer is one bounded lookup per message on the (session, type, seq) index. Stops at `budgetMs`: `complete:false`
 * means the lists are NOT whole (the caller must not plan from them).
 * @returns {{ sessions: Record<string, { id: string, at: number, text: string, answer: string }[]>, complete: boolean }}
 */
const ANSWER_ROWS = 4;
function topicUnitMessages(db, { sessionIds = [], maxChars = 600, answerChars = 240, answersFor = 400, budgetMs = 10_000 }) {
  const deadlineAt = Date.now() + intOr(budgetMs, 10_000);
  const users = db.prepare("SELECT id, seq, time_created, substr(json_extract(data, '$.text'), 1, ?) AS text FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq");
  // The first text of the turn that answered, looked for in its first few assistant rows only: a long turn's rows can be megabytes of tool output,
  // and reading them all for one line of excerpt made a 2,800-message conversation take half a minute cold.
  const answer = db.prepare(
    `SELECT substr(json_extract(j.value, '$.text'), 1, ?) AS t FROM
       (SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? AND seq < ? ORDER BY seq LIMIT ${ANSWER_ROWS}) m,
       json_each(m.data, '$.content') j
     WHERE json_extract(j.value, '$.type') = 'text' LIMIT 1`,
  );
  const out = {};
  for (const sid of Array.isArray(sessionIds) ? sessionIds : []) {
    const rows = users.all(intOr(maxChars, 600), sid);
    const list = [];
    for (let i = 0; i < rows.length; i++) {
      if (Date.now() >= deadlineAt) return { sessions: out, complete: false };
      const r = rows[i];
      const next = i + 1 < rows.length ? rows[i + 1].seq : Number.MAX_SAFE_INTEGER;
      // only the newest `answersFor` messages get an answer excerpt: the planner sends no more than that to the model (older ones are summed up as "earlier"), and a
      // 3,000-message conversation has megabytes of tool output between its messages
      const a = i >= rows.length - intOr(answersFor, 400) ? answer.get(intOr(answerChars, 240), sid, r.seq, next)?.t : undefined;
      list.push({ id: String(r.id), at: r.time_created, text: typeof r.text === "string" ? r.text : "", answer: typeof a === "string" ? a : "" });
    }
    out[sid] = list;
  }
  return { sessions: out, complete: true };
}

/**
 * Small, indexed reads for the live topics engine (consolidated work, phase 3a). Each `op` is a handful of `LIMIT`ed seeks on the (session, type, seq) /
 * (session, time) indexes — never a scan of a conversation:
 * - `texts`: the text of the named user messages (cut to `maxChars`);
 * - `humansBefore`: the newest `limit` user messages at or before `at`, newest first (the message a launch came from);
 * - `firstAfter`: the first assistant / synthetic message after `at` in any of `sessionIds` (the "since you were here" divider);
 * - `assistantAfter` / `userBefore`: the first assistant message after a user message / the last user message before an assistant one;
 * - `lastExchanges`: the first lines of the newest `n` user messages, oldest first;
 * - `lastAnswer`: the first text of the newest assistant message that has one (among the newest four).
 * @returns {object}
 */
function topicHistory(db, args) {
  const cut = intOr(args.maxChars, 600);
  const seqOf = (sid, id) => db.prepare("SELECT seq FROM session_message WHERE session_id = ? AND id = ?").get(sid, id)?.seq;
  switch (args.op) {
    case "texts": {
      const q = db.prepare("SELECT substr(json_extract(data, '$.text'), 1, ?) AS text FROM session_message WHERE session_id = ? AND id = ? AND type = 'user'");
      const texts = {};
      for (const id of (Array.isArray(args.ids) ? args.ids : []).slice(0, 50)) {
        const r = q.get(cut, args.sessionId, id);
        if (r && typeof r.text === "string") texts[id] = r.text;
      }
      return { texts };
    }
    case "humansBefore": {
      const rows = db
        .prepare("SELECT id, time_created, substr(json_extract(data, '$.text'), 1, ?) AS text FROM session_message WHERE session_id = ? AND type = 'user' AND time_created <= ? ORDER BY seq DESC LIMIT ?")
        .all(cut, args.sessionId, intOr(args.at, 0), Math.min(20, intOr(args.limit, 8)));
      return { rows: rows.map((r) => ({ id: String(r.id), at: r.time_created, text: typeof r.text === "string" ? r.text : "" })) };
    }
    case "firstAfter": {
      const q = db.prepare("SELECT id, time_created FROM session_message WHERE session_id = ? AND type IN ('assistant', 'synthetic') AND time_created > ? ORDER BY time_created LIMIT 1");
      let best = null;
      for (const sid of (Array.isArray(args.sessionIds) ? args.sessionIds : []).slice(0, 12)) {
        const r = q.get(sid, intOr(args.at, 0));
        if (r && (!best || r.time_created < best.at)) best = { id: String(r.id), at: r.time_created };
      }
      return { first: best };
    }
    case "assistantAfter": {
      const seq = seqOf(args.sessionId, args.messageId);
      if (seq === undefined) return { id: null };
      const r = db.prepare("SELECT id FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? ORDER BY seq LIMIT 1").get(args.sessionId, seq);
      return { id: r ? String(r.id) : null };
    }
    case "userBefore": {
      const seq = seqOf(args.sessionId, args.messageId);
      if (seq === undefined) return { id: null };
      const r = db.prepare("SELECT id FROM session_message WHERE session_id = ? AND type = 'user' AND seq < ? ORDER BY seq DESC LIMIT 1").get(args.sessionId, seq);
      return { id: r ? String(r.id) : null };
    }
    case "lastAnswer": {
      const r = db
        .prepare(
          `SELECT substr(json_extract(j.value, '$.text'), 1, ?) AS t FROM
             (SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 4) m,
             json_each(m.data, '$.content') j
           WHERE json_extract(j.value, '$.type') = 'text' LIMIT 1`,
        )
        .get(cut, args.sessionId);
      return { text: typeof r?.t === "string" ? r.t : "" };
    }
    case "lastExchanges": {
      const rows = db
        .prepare("SELECT substr(json_extract(data, '$.text'), 1, ?) AS text FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq DESC LIMIT ?")
        .all(cut, args.sessionId, Math.min(6, intOr(args.n, 3)));
      return { lines: rows.reverse().map((r) => String(r.text ?? "").split("\n")[0].trim()).filter(Boolean) };
    }
    default:
      throw new Error(`unknown topicHistory op ${args.op}`);
  }
}

/**
 * Has a session paused: two consecutive assistant steps created more than 5 minutes apart (`sessionHasPaused`, over the whole history). Only the creation
 * times are read, on the (session, time) index, and the walk stops at the first pause — the transcript over HTTP costs seconds for the same answer (#300).
 */
function sessionPaused(db, { sessionId }) {
  let previous = null;
  for (const r of db.prepare("SELECT time_created AS t FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY time_created").iterate(sessionId)) {
    if (isPauseGap(previous, r.t)) return { paused: true };
    previous = r.t;
  }
  return { paused: false };
}

export const TASKS = { allRows, sessionPaused, sessionsInRange, windowedRows, endpointStats, sessionSearch, ledgerScan, ledgerLatestFor, sessionEmptiness, sessionsById, sessionsInDirectories, topicSessionFacts, topicUnitMessages, topicHistory };
