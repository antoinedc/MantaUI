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
import { aggregate, aggregateEndpointStats, extractEndpointRow, ledgerRowsBetween, readAllSessionMeta, scanSessionSync, readSessionList, latestRowsForSessions } from "./modelLedger.mjs";
import { PART_SQL, MESSAGE_SQL } from "./opencodeDb.mjs";
import { aroundAnswer } from "./boxReadAnswer.mjs";
import { mapProjects, openStoreReader } from "../coordinator/store/readers.mjs";
import { ARCHIVE_TASKS } from "./historyArchiveTasks.mjs";
import { statusLineOf } from "./sessionLine.mjs";
import { mapTimeline } from "../shared/opencodeV2.mjs";
import { NOTE_FILE, splitAttachedFiles, splitNoteFile } from "../shared/attachedFiles.mjs";
import { sandboxTimeSteps, sandboxTimeSummary } from "./sandboxTime/task.mjs";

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
      ? `SELECT time_created AS t FROM session_message_keys WHERE ${scope}time_created <= ? ORDER BY time_created DESC LIMIT 1 OFFSET ?`
      : `SELECT time_created AS t FROM session_message_keys WHERE ${scope}time_created >= ? ORDER BY time_created ASC LIMIT 1 OFFSET ?`;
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

/** One page of the agents' session list (contextProjects): the caller's statement, newest update first, cut at `limit`. */
function historySessions(db, { sql, params = [], limit }) {
  return { rows: db.prepare(sql).all(...params, limit) };
}

/**
 * The rows around one message, for contextAround: its session, the message, the asked part, and the neighbours with their parts, oldest
 * first. A message's parts are cut at `partsPerMessage`; around an asked part they are centred on it. `capped`: some were left out.
 */
function aroundRows(db, { columns, sessionId, messageId, partId, before, after, maxNeighbors, partsPerMessage }) {
  const found = { session: db.prepare(`SELECT ${columns} FROM session_v2 WHERE id = ?`).get(sessionId) ?? null, anchor: null, anchorPart: null, messages: [] };
  if (!found.session) return found;
  const messageSql = `SELECT id, time_created, time_updated, role FROM ${MESSAGE_SQL}`;
  const anchor = db.prepare(`${messageSql} WHERE id = ? AND session_id = ?`).get(messageId, sessionId);
  if (!anchor) return found;
  found.anchor = anchor;
  const partSql = `SELECT id, time_created, data FROM ${PART_SQL}`;
  if (partId != null) {
    found.anchorPart = db.prepare(`${partSql} WHERE message_id = ? AND id = ? AND session_id = ?`).get(messageId, partId, sessionId) ?? null;
    if (!found.anchorPart) return found;
  }
  const beside = (sql, row, op, order, ...rest) =>
    db
      .prepare(`${sql} AND ((time_created ${op} ?) OR (time_created = ? AND id ${op} ?)) ORDER BY time_created ${order}, id ${order} LIMIT ?`)
      .all(...rest.slice(0, -1), row.time_created ?? 0, row.time_created ?? 0, row.id, rest.at(-1));
  const older = before > 0 ? beside(`${messageSql} WHERE session_id = ?`, anchor, "<", "DESC", sessionId, before) : [];
  const newerCount = Math.min(after, maxNeighbors - older.length);
  const newer = newerCount > 0 ? beside(`${messageSql} WHERE session_id = ?`, anchor, ">", "ASC", sessionId, newerCount) : [];

  // around the asked part: this many on each side of it
  const side = Math.floor((partsPerMessage - 1) / 2);
  const partsOf = (row) => {
    const at = row === anchor ? found.anchorPart : null;
    if (at) {
      const earlier = beside(`${partSql} WHERE message_id = ?`, at, "<", "DESC", row.id, side + 1);
      const later = beside(`${partSql} WHERE message_id = ?`, at, ">", "ASC", row.id, side + 1);
      const parts = [...earlier.slice(0, side).reverse(), at, ...later.slice(0, side)];
      // a centred window may leave parts outside it (60 parts, window 49): one bounded count says so
      const capped = earlier.length > side || later.length > side || db.prepare(`SELECT count(*) AS n FROM ${PART_SQL} WHERE message_id = ?`).get(row.id).n > parts.length;
      return { row, parts, capped };
    }
    const parts = db.prepare(`${partSql} WHERE message_id = ? ORDER BY time_created ASC, id ASC LIMIT ?`).all(row.id, partsPerMessage + 1);
    return { row, parts: parts.slice(0, partsPerMessage), capped: parts.length > partsPerMessage };
  };
  found.messages = [...older.reverse(), anchor, ...newer].map(partsOf);
  return found;
}

/** contextAround whole: the rows above and the answer built from them, so only that crosses back to the main thread. */
function messagesAround(db, args) {
  return { answer: aroundAnswer(aroundRows(db, args), args) };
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
 * `storePath`: tasks on machines are measured too (the figures are aggregates, so both files' rows are folded together here
 * rather than merged afterwards). That read takes at most half the budget and a failure leaves this box's figures as they are.
 */
function endpointStats(db, { sinceMs = 0, budgetMs = 60_000, windowMessages = 400, storePath = null } = {}) {
  const startedAt = Date.now();
  const budget = intOr(budgetMs, 60_000);
  const since = Math.max(0, intOr(sinceMs, 0));
  const rows = new Map(); // message id → row: one both files hold counts once
  const read = (handle, deadlineAt) => {
    let coveredFromMs = null;
    for (const w of windowRanges(handle, { dir: "desc", to: since, windowMessages })) {
      if (Date.now() >= deadlineAt) return { complete: false, coveredFromMs };
      const sql = `SELECT m.id AS id, m.data AS data FROM session_message m WHERE m.type = 'assistant' AND m.time_created >= ${w.lo} AND m.time_created <= ${w.hi}`;
      for (const { id, data } of handle.prepare(sql).all()) {
        const row = extractEndpointRow(data);
        if (row) rows.set(id, row);
      }
      coveredFromMs = w.lo;
    }
    return { complete: true, coveredFromMs };
  };
  if (storePath) {
    let store;
    try {
      store = openStoreReader(storePath, { abandoned: true });
      read(store, startedAt + Math.ceil(budget / 2));
    } catch (e) {
      console.warn("[dbTasks] endpointStats: the coordinator history can't be read:", e?.message ?? e);
    } finally {
      store?.close();
    }
  }
  const { complete, coveredFromMs } = read(db, startedAt + budget);
  return { endpoints: aggregateEndpointStats([...rows.values()]), complete, coveredFromMs };
}

/**
 * The model ledger's rows of tasks on machines (the coordinator's store). Each session has a `version` (its message count and newest
 * write): one that `known` already has is not read again, one that changed is read whole from `sinceMs`, so a machine that sends
 * old messages late is not missed. Past `budgetMs` a changed session comes back without `entries`, to be read next time.
 */
function ledgerStore(_db, { storePath, sinceMs = 0, known = {}, budgetMs = 3_000 }) {
  const deadlineAt = Date.now() + intOr(budgetMs, 3_000);
  const store = openStoreReader(storePath, { abandoned: true });
  try {
    const listed = store
      .prepare(
        `SELECT s.id, s.parent_id, s.agent, s.directory,
           (SELECT count(*) || ':' || max(m.time_updated) FROM main.message m WHERE m.conv_id = s.slug) AS version
         FROM session_v2 s`,
      )
      .all();
    let read = 0;
    const sessions = listed.map((r) => {
      const id = String(r.id);
      const meta = { parentId: r.parent_id ?? null, agent: r.agent ?? null, directory: r.directory ?? null };
      const version = r.version ?? "0:";
      if (known[id] === version || (read > 0 && Date.now() >= deadlineAt)) return { id, meta, version, entries: null };
      read++;
      return { id, meta, version, entries: scanSessionSync(store, id, meta, Math.max(0, intOr(sinceMs, 0)), Number.MAX_SAFE_INTEGER) };
    });
    return { sessions };
  } finally {
    store.close();
  }
}

/**
 * The spend card's summary of assistant messages created >= sinceMs, newest first, window by window; read and aggregated here.
 * `storePath`: tasks on machines count too. The figures are aggregates, so both files' rows are folded together here (a message both
 * hold counts once, as OpenCode has it). That read takes at most half the budget and a failure leaves this box's figures as they are.
 * `complete:false` → the deadline hit: the figures cover the turns since `coveredFromMs` only. The newest window is always read.
 */
function ledgerSummary(db, { sinceMs = 0, budgetMs = 20_000, windowMessages = 400, storePath = null } = {}) {
  const startedAt = Date.now();
  const budget = intOr(budgetMs, 20_000);
  const since = Math.max(0, intOr(sinceMs, 0));
  const read = (handle, deadlineAt) => {
    const meta = readAllSessionMeta(handle);
    const entries = [];
    let coveredFromMs = null;
    for (const w of windowRanges(handle, { dir: "desc", to: since, windowMessages })) {
      if (coveredFromMs !== null && Date.now() >= deadlineAt) return { entries, complete: false, coveredFromMs };
      for (const e of ledgerRowsBetween(handle, w.lo, w.hi, meta)) entries.push(e);
      coveredFromMs = w.lo;
    }
    return { entries, complete: true, coveredFromMs };
  };
  const sides = [];
  if (storePath) {
    let store;
    try {
      store = openStoreReader(storePath, { abandoned: true }); // what an abandoned run's machine spent stays counted
      sides.push(read(store, startedAt + Math.ceil(budget / 2)));
    } catch (e) {
      console.warn("[dbTasks] ledgerSummary: the coordinator history can't be read:", e?.message ?? e);
    } finally {
      store?.close();
    }
  }
  sides.push(read(db, startedAt + budget));
  // One side cut short: the totals are only true from where it got to, so both are cut there.
  const cut = sides.filter((s) => !s.complete).map((s) => s.coveredFromMs);
  const complete = cut.length === 0;
  const coveredFromMs = complete ? sides.at(-1).coveredFromMs : Math.max(...cut);
  const rows = new Map(); // message id → row
  for (const side of sides) for (const e of side.entries) if (complete || e.createdMs >= coveredFromMs) rows.set(e.id, e.row);
  return { ...aggregate([...rows.values()]), complete, coveredFromMs };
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

/** Every session with its metadata and last update time: what the ledger cache needs to know which sessions to read. */
function ledgerSessions(db) {
  return { sessions: readSessionList(db) };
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
function sessionsById(db, { ids = [], withTitle = false, withModel = false } = {}) {
  const cols = sessionRecordColumns(db, withTitle === true, withModel === true);
  const unique = [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === "string" && x))];
  const out = {};
  for (let i = 0; i < unique.length; i += SESSION_RECORD_CHUNK) {
    const chunk = unique.slice(i, i + SESSION_RECORD_CHUNK);
    const rows = db.prepare(`SELECT id${cols.map((c) => `, ${c}`).join("")} FROM session_v2 WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk);
    for (const r of rows) out[String(r.id)] = sessionRecord(r);
  }
  return out;
}

/** The record columns this store has (`title` / `model` too when asked): a column the schema lacks leaves that field out, never a throw. */
function sessionRecordColumns(db, withTitle, withModel = false) {
  const have = new Set(db.prepare("PRAGMA table_info(session_v2)").all().map((c) => c.name));
  return [...SESSION_RECORD_COLUMNS, ...(withTitle ? ["title"] : []), ...(withModel ? ["model"] : [])].filter((c) => have.has(c));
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
  if (typeof r.model === "string" && r.model) {
    try {
      const m = JSON.parse(r.model);
      if (m?.providerID && m?.id) rec.model = { providerID: m.providerID, modelID: m.id };
    } catch {
      /* unreadable: the session says nothing about its model */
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
 * The window a question asked by voice is answered from (voice/window.mjs), over the top-level sessions among `ids`, without those in
 * `exclude`: in each turn that ended between `from` and `to`, the last text among its last four assistant rows; every reply finished
 * before a note or a message arrived in its turn; the texts of the turn still running; the user rows. It starts from the turn-end rows:
 * assistant rows hold megabytes of tool output, so they are never all read. Every read of a conversation begins at its first row of the
 * window: a cold read of its older rows took seconds. `newest`: the most recently updated of those sessions, however old. `complete`:
 * false when `budgetMs` ran out.
 * @returns {{ newest: string|null, complete: boolean, sessions: {id: string, records: {id: string, at: number, role: string, text: string}[]}[] }}
 */
function projectWindow(db, { ids = [], exclude = [], from = 0, to = Number.MAX_SAFE_INTEGER, budgetMs = 4000 }) {
  const deadlineAt = Date.now() + intOr(budgetMs, 4000);
  const listed = (since) =>
    db
      .prepare(`SELECT id, time_updated FROM session_v2 WHERE parent_id IS NULL${since === null ? "" : " AND time_updated >= ?"} AND id IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY time_updated DESC, id DESC`)
      .all(...(since === null ? [] : [since]), JSON.stringify(ids), JSON.stringify(exclude));
  // by the time index: every other conversation the box ever had need not be looked at. A project quiet for the whole window is read
  // the long way, for its newest conversation only.
  const recent = listed(from);
  const newest = (recent[0] ?? listed(null)[0])?.id ?? null;
  // the columns ordered by are selected: over the conversation archive the walk stays on its index only then
  const first = db.prepare("SELECT seq, time_created, id FROM session_message WHERE session_id = ? AND time_created >= ? ORDER BY time_created, id LIMIT 1");
  // "+time_created": walked by (type, seq) from the window's first row, not by time over every row of the window
  // turn ends and notes are found in the index alone, their rows unread
  const ends = db.prepare("SELECT seq FROM session_message WHERE session_id = ? AND type = 'idle' AND seq >= ? ORDER BY seq");
  const users = db.prepare("SELECT id, seq, time_created AS at, json_extract(data, '$.text') AS text FROM session_message WHERE session_id = ? AND type = 'user' AND seq >= ? AND +time_created BETWEEN ? AND ? ORDER BY seq");
  const notes = db.prepare("SELECT seq FROM session_message WHERE session_id = ? AND type = 'synthetic' AND seq >= ? ORDER BY seq");
  const before = db.prepare("SELECT id, seq, time_created AS at, data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq < ? ORDER BY seq DESC LIMIT 1");
  const ofTurn = db.prepare("SELECT id, seq, time_created AS at, data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT 4");
  const running = db.prepare("SELECT id, seq, time_created AS at, data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? AND +time_created BETWEEN ? AND ? ORDER BY seq DESC LIMIT 20");
  const parsed = (row) => {
    try {
      return JSON.parse(row.data);
    } catch {
      return {}; // one unreadable row is not the whole window
    }
  };
  const textOf = (data) => (data.content ?? []).filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\n").trim();
  const out = [];
  const result = (complete) => ({ newest, complete, sessions: out });
  for (const { id } of recent) {
    if (Date.now() >= deadlineAt) return result(false);
    const floor = first.get(id, from)?.seq;
    if (floor === undefined) continue;
    const records = [];
    out.push({ id, records });
    const taken = new Set();
    const add = (row, role, text) => {
      if (!text || taken.has(row.id) || row.at < from || row.at > to) return;
      taken.add(row.id);
      records.push({ id: String(row.id), at: row.at, role, text });
    };
    const written = users.all(id, floor, from, to);
    for (const u of written) add(u, "user", typeof u.text === "string" ? u.text : "");
    // a note or a message that arrives in an open turn follows a finished reply, which the turn's last text no longer shows
    for (const { seq } of [...written, ...notes.all(id, floor)]) {
      if (Date.now() >= deadlineAt) return result(false);
      const row = before.get(id, seq);
      if (!row) continue;
      const data = parsed(row);
      if (data.finish === "stop") add(row, "assistant", textOf(data));
    }
    let last = floor - 1;
    for (const end of ends.all(id, floor)) {
      if (Date.now() >= deadlineAt) return result(false);
      for (const row of ofTurn.iterate(id, last, end.seq)) {
        const text = textOf(parsed(row));
        if (!text) continue;
        add(row, "assistant", text);
        break;
      }
      last = end.seq;
    }
    for (const row of running.all(id, last, from, to)) add(row, "assistant", textOf(parsed(row)));
  }
  return result(true);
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
// Over the conversation archive a query on `session_message` is a UNION of both files. It stays an indexed walk only when the column it is
// ORDERED BY is also selected (otherwise SQLite reads the whole conversation first): hence the `seq` in the selects below.
function topicUnitMessages(db, { sessionIds = [], maxChars = 600, answerChars = 240, answersFor = 400, budgetMs = 10_000 }) {
  const deadlineAt = Date.now() + intOr(budgetMs, 10_000);
  const users = db.prepare("SELECT id, seq, time_created, substr(json_extract(data, '$.text'), 1, ?) AS text FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq");
  // The first text of the turn that answered, looked for in its first few assistant rows only: a long turn's rows can be megabytes of tool output,
  // and reading them all for one line of excerpt made a 2,800-message conversation take half a minute cold.
  const answer = db.prepare(
    `SELECT substr(json_extract(j.value, '$.text'), 1, ?) AS t FROM
       (SELECT data, seq FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? AND seq < ? ORDER BY seq LIMIT ${ANSWER_ROWS}) m,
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
        .prepare("SELECT id, seq, time_created, substr(json_extract(data, '$.text'), 1, ?) AS text FROM session_message WHERE session_id = ? AND type = 'user' AND time_created <= ? ORDER BY seq DESC LIMIT ?")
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
      const r = db.prepare("SELECT id, seq FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? ORDER BY seq LIMIT 1").get(args.sessionId, seq);
      return { id: r ? String(r.id) : null };
    }
    case "userBefore": {
      const seq = seqOf(args.sessionId, args.messageId);
      if (seq === undefined) return { id: null };
      const r = db.prepare("SELECT id, seq FROM session_message WHERE session_id = ? AND type = 'user' AND seq < ? ORDER BY seq DESC LIMIT 1").get(args.sessionId, seq);
      return { id: r ? String(r.id) : null };
    }
    case "lastAnswer": {
      const r = db
        .prepare(
          `SELECT substr(json_extract(j.value, '$.text'), 1, ?) AS t FROM
             (SELECT data, seq FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 4) m,
             json_each(m.data, '$.content') j
           WHERE json_extract(j.value, '$.type') = 'text' LIMIT 1`,
        )
        .get(cut, args.sessionId);
      return { text: typeof r?.t === "string" ? r.t : "" };
    }
    case "lastExchanges": {
      const rows = db
        .prepare("SELECT substr(json_extract(data, '$.text'), 1, ?) AS text, seq FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq DESC LIMIT ?")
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

// ---------------------------------------------------------------------------
// The same task over both histories: the coordinator's store (tasks on machines) and OpenCode's database.
// ---------------------------------------------------------------------------

/** The least a side gets when the other has used up the budget: it must read something, or a paged search would never move on. */
const MIN_SIDE_MS = 1_000;

/** Newest first by (`time`, `id`), one row per id. */
function mergeRows(sides, time, id) {
  const all = sides.flatMap((s) => s?.rows ?? []).sort((a, b) => b[time] - a[time] || (a[id] < b[id] ? 1 : a[id] > b[id] ? -1 : 0));
  const seen = new Set();
  return all.filter((r) => !seen.has(r[id]) && seen.add(r[id]));
}

/** For an answer where a conversation missing from OpenCode's side would read as deleted or unused: the store alone is no answer. */
function needEngine(engine) {
  if (!engine) throw new Error("no readable opencode.db");
}

/** `topicHistory`'s answer from both sides, by the shape of its `op`; OpenCode's wins where both have one. */
function mergeHistory(store, engine, { op, limit = 8 }) {
  needEngine(engine);
  if (!store) return { ...engine };
  if (op === "texts") return { texts: { ...store.texts, ...engine.texts } };
  if (op === "humansBefore") return { rows: mergeRows([engine, store], "at", "id").slice(0, Math.min(20, intOr(limit, 8))) };
  if (op === "firstAfter") return { first: !engine.first || (store.first && store.first.at < engine.first.at) ? store.first : engine.first };
  const has = (side) => side.id || side.text || side.lines?.length;
  return { ...(has(engine) ? engine : store) };
}

/**
 * One page of two paged reads. `reach(side)` is the oldest (t, i) an unfinished side covered: older rows of the other side are dropped,
 * or the next page (which starts below the last row of this one) would skip what this side had not read yet. `after`: where to go on.
 */
function mergePage(sides, { time, id, limit, reach }) {
  let after = null;
  for (const s of sides) {
    const r = s && reach(s);
    if (r && (!after || r.t > after.t || (r.t === after.t && r.i > after.i))) after = r;
  }
  let rows = mergeRows(sides, time, id);
  if (after) rows = rows.filter((r) => r[time] > after.t || (r[time] === after.t && r[id] >= after.i));
  return { rows: rows.slice(0, limit), after };
}

const MERGES = {
  sessionSearch(store, engine, { limit = 800 }) {
    const sides = [store, engine];
    // a part's row is named `part_id`, a message's or a knowledge reader's `id`
    const key = sides.some((s) => s?.rows[0]?.part_id !== undefined) ? "part_id" : "id";
    return { rows: mergeRows(sides, "time_created", key).slice(0, limit), complete: sides.every((s) => s?.complete) };
  },
  sessionsInRange(store, engine) {
    needEngine(engine);
    const seen = new Set(engine.map((s) => s.sid));
    const all = [...engine, ...(store ?? []).filter((s) => !seen.has(s.sid))];
    return { sessions: all.sort((a, b) => a.first_ts - b.first_ts || (a.sid < b.sid ? -1 : 1)) };
  },
  topicSessionFacts(store, engine) {
    needEngine(engine);
    const own = Object.keys(store?.sessions ?? {}).filter((id) => !engine.sessions[id]).length;
    return {
      sessions: { ...store?.sessions, ...engine.sessions },
      homeIds: [...new Set([...engine.homeIds, ...(store?.homeIds ?? [])])],
      // only the asked sessions of the store are added: the totals say what of the whole history is left alone
      totals: { sessions: engine.totals.sessions + own, topLevel: engine.totals.topLevel },
    };
  },
  topicUnitMessages(store, engine) {
    needEngine(engine);
    const sessions = { ...engine.sessions };
    // each side answers an empty list for a session it doesn't hold
    for (const [id, list] of Object.entries(store?.sessions ?? {})) if (!sessions[id]?.length) sessions[id] = list;
    return { sessions, complete: engine.complete && store?.complete !== false };
  },
  topicHistory: mergeHistory,
  windowedRows(store, engine, { limit = 800 }) {
    const reach = (s) => {
      if (s.complete) return null;
      const last = s.rows.at(-1);
      // stopped at its row limit: its last row; out of time: everything newer than where it would resume
      return s.limited ? { t: last.time_created, i: last.part_id } : { t: s.resumeAt + 1, i: "" };
    };
    const page = mergePage([store, engine], { time: "time_created", id: "part_id", limit, reach });
    return { ...page, complete: !page.after, limited: page.rows.length >= limit };
  },
  historySessions(store, engine, { limit }, db) {
    const reach = (s) => (s.rows.length >= limit ? { t: s.rows.at(-1).time_updated, i: s.rows.at(-1).id } : null);
    // a session OpenCode also has is listed once, at OpenCode's place: at two places it would come back on a later page
    const theirs = db && db.prepare("SELECT 1 FROM session_v2 WHERE id = ?");
    const own = store && theirs ? { rows: store.rows.filter((r) => !theirs.get(r.id)), full: reach(store) } : store;
    return mergePage([own, engine], { time: "time_updated", id: "id", limit, reach: (s) => (s.full !== undefined ? s.full : reach(s)) });
  },
  messagesAround(store, engine) {
    const rank = (s) => (!s ? -1 : s.messages.length ? 3 : s.anchor ? 2 : s.session ? 1 : 0);
    return { ...(rank(store) > rank(engine) ? store : engine ?? store) };
  },
};

// A task answered from the MERGED rows of both histories: what is read from each side, then what is built from the merge.
const SPLIT = { messagesAround: { read: aroundRows, answer: aroundAnswer } };

/**
 * `task` on the coordinator's store first, on at most half of `budgetMs`, then on OpenCode's database with the time left, merged: OpenCode
 * gets at least half even when the store runs past its share. `engine` and `store` open the two handles. One that can't be read is named
 * in `unreadable` and the other still answers; neither: the error is thrown.
 */
export function runOverFiles(task, args, { engine, store }) {
  const startedAt = Date.now();
  const unreadable = new Set();
  let failure = null;
  const attempt = (name, fn) => {
    try {
      return fn();
    } catch (e) {
      console.warn(`[dbTasks] ${task}: the ${name} history can't be read:`, e?.message ?? e);
      failure ??= e;
      unreadable.add(name);
      return null;
    }
  };
  const engineDb = attempt("opencode", engine);
  const storeDb = attempt("coordinator", store);
  try {
    if (storeDb && engineDb) attempt("opencode", () => mapProjects(storeDb, engineDb));
    const half = args.budgetMs === undefined ? undefined : Math.ceil(args.budgetMs / 2);
    const share = half === undefined || !engineDb ? args : { ...args, budgetMs: half };
    const read = SPLIT[task]?.read ?? TASKS[task];
    const fromStore = storeDb && attempt("coordinator", () => read(storeDb, share));
    const left = half === undefined ? args : { ...args, budgetMs: Math.max(MIN_SIDE_MS, half, args.budgetMs - (Date.now() - startedAt)) };
    const fromEngine = engineDb && attempt("opencode", () => read(engineDb, left));
    if (!fromStore && !fromEngine) throw failure;
    const merged = { ...MERGES[task](fromStore, fromEngine, args, fromEngine ? engineDb : null), unreadable: [...unreadable] };
    return SPLIT[task] ? { answer: SPLIT[task].answer(merged, args), unreadable: merged.unreadable } : merged;
  } finally {
    storeDb?.close();
  }
}

/** How many of a session's newest messages can give its line (what the transcript read it replaces asked for). */
const LINE_MESSAGES = 6;

/**
 * The line each session's last words give, for many sessions in one job (sessionLine.mjs): the newest assistant message with text
 * among the session's newest 6 messages, as a transcript read maps them (all its text parts joined), cut from its END to the one
 * line `statusLineOf` shows. Rows are walked newest first and only as far as needed. A session this database doesn't have is
 * ABSENT from the answer (it may run on a task machine); one it has with nothing to say is "".
 * @returns {{ lines: Record<string, string> }}
 */
function sessionLastLines(db, { ids = [] }) {
  const known = db.prepare("SELECT 1 AS x FROM session_v2 WHERE id = ?");
  const newest = db.prepare("SELECT id, type, seq FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant', 'synthetic', 'compaction') ORDER BY seq DESC");
  const body = db.prepare("SELECT data FROM session_message WHERE id = ?");
  const lineOf = (sid) => {
    let seen = 0;
    for (const r of newest.iterate(sid)) {
      // a human message counts as one of the 6 and can't give the line: its text is not read
      if (r.type !== "user") {
        const [message] = mapTimeline([{ ...JSON.parse(body.get(r.id).data), id: r.id, type: r.type }], { sessionID: sid });
        if (!message) continue;
        const text = message.info.role === "assistant" ? message.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim() : "";
        if (text) return (text.split(/\r?\n/).findLast((l) => statusLineOf(l)) ?? "").trim();
      }
      if (++seen >= LINE_MESSAGES) break;
    }
    return "";
  };
  const lines = {};
  for (const id of ids) {
    if (!known.get(id)) continue;
    try {
      lines[id] = lineOf(id);
    } catch (e) {
      console.warn(`[dbTasks] sessionLastLines: ${id} can't be read:`, e?.message ?? e);
    }
  }
  return { lines };
}

/**
 * Whether a fork of `sessionId`, direct or through a chain of forks, still exists: it names that conversation's kept files.
 * OpenCode records a fork as `fork_session_id` (not `parent_id`), which stays when the source is deleted, and a fork outlives
 * its source. A direct fork is enough; every intact chain has one. When a conversation in the middle of a chain was deleted
 * nothing says where a later fork started, so each other fork's messages are asked: do they name a file kept for `sessionId`?
 * Throws when the store can't answer (no such column): the caller must then keep the files.
 * @returns {boolean}
 */
function forkUsesKeptFiles(db, { sessionId }) {
  const forks = db.prepare("SELECT id, fork_session_id FROM session_v2 WHERE fork_session_id IS NOT NULL").all();
  const names = db.prepare("SELECT 1 FROM session_message WHERE session_id = ? AND instr(data, ?) > 0 LIMIT 1");
  return forks.some((f) => f.fork_session_id === sessionId || !!names.get(f.id, `/kept/${sessionId}/`));
}

/**
 * The paths of the files under `root` that the user's messages of these sessions record as attached: a `file://` source, or a line
 * of the attached-files note (in the text, or the note file of a slash command). Newest first; `complete:false` past `budgetMs`.
 * @returns {{ paths: string[], complete: boolean }}
 */
function attachedPaths(db, { sessionIds = [], root, budgetMs = 2_000 }) {
  const deadlineAt = Date.now() + intOr(budgetMs, 2_000);
  const rows = db.prepare("SELECT id, instr(data, ?) > 0 OR instr(data, ?) > 0 AS hit FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq DESC");
  // only the note file's bytes are read out: an attached file's own stay in the database
  const message = db.prepare(
    `SELECT json_extract(data, '$.text') AS text,
       (SELECT json_group_array(json_object('name', json_extract(f.value, '$.name'), 'uri', json_extract(f.value, '$.source.uri'),
          'data', CASE WHEN json_extract(f.value, '$.name') = ? THEN json_extract(f.value, '$.data') END)) FROM json_each(m.data, '$.files') f) AS files
     FROM session_message m WHERE id = ?`,
  );
  const paths = new Set();
  for (const sid of sessionIds) {
    for (const r of rows.iterate(root, NOTE_FILE, sid)) {
      if (Date.now() >= deadlineAt) return { paths: [...paths], complete: false };
      if (!r.hit) continue;
      const m = message.get(NOTE_FILE, r.id);
      const { files, saved } = splitNoteFile(JSON.parse(m.files));
      for (const f of [...splitAttachedFiles(m.text).files, ...saved]) paths.add(f.path);
      // the server attaches a file of this computer as `file://<path>`, unencoded
      for (const f of files) if (f.uri?.startsWith("file://")) paths.add(f.uri.slice("file://".length));
    }
  }
  return { paths: [...paths], complete: true };
}

export const TASKS = { attachedPaths, forkUsesKeptFiles, sessionLastLines, ledgerStore, historySessions, messagesAround, allRows, sessionPaused, sessionsInRange, windowedRows, endpointStats, ledgerSummary, sessionSearch, ledgerSessions, ledgerScan, ledgerLatestFor, sessionEmptiness, sessionsById, sessionsInDirectories, projectWindow, topicSessionFacts, topicUnitMessages, topicHistory, sandboxTime: sandboxTimeSummary, sandboxTimeSteps, ...ARCHIVE_TASKS };
