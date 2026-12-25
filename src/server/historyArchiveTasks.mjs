// historyArchiveTasks.mjs — the reads of the request seam (historyArchive.mjs), run as dbTasks: `db` is a history handle the archive is
// attached to (historyArchiveFile.attachArchive), so `arch.*` is the archive itself and the plain names are both files.

import { hasArchive } from "./historyArchiveFile.mjs";

const marks = (list) => list.map(() => "?").join(",");
const inLive = (db, id) => db.prepare("SELECT 1 AS x FROM main.session_v2 WHERE id = ?").get(id) !== undefined;
const inArchive = (db, id) => hasArchive(db) && db.prepare("SELECT 1 AS x FROM arch.session_v2 WHERE id = ?").get(id) !== undefined;
const infoOf = (db, id) => {
  const row = db.prepare("SELECT json FROM arch.info WHERE session_id = ?").get(id);
  if (!row) throw new Error(`the conversation archive has no record of ${id}`);
  return JSON.parse(row.json);
};
/** A stored row as OpenCode's own message list and export give it. */
const message = (row) => ({ id: row.id, type: row.type, ...JSON.parse(row.data) });
const MESSAGE_COLUMNS = "id, type, CAST(history_unz(data) AS TEXT) AS data";

/** Every conversation the archive holds, with its parent. */
function archiveIndex(db) {
  if (!hasArchive(db)) return [];
  return db.prepare("SELECT id, parent_id FROM arch.session_v2").all().map((r) => ({ id: r.id, parentID: r.parent_id ?? null }));
}

function archiveState(db, { id }) {
  return { live: inLive(db, id), archived: inArchive(db, id) };
}

function archiveSession(db, { id }) {
  return infoOf(db, id);
}

/**
 * One page of a conversation's messages, as `GET /api/session/{id}/message` pages them: `order` newest first unless "asc"; a cursor's
 * `direction` "next" continues past `anchor` in that order, "previous" gives the ones just before it, in the same order.
 */
function archiveMessages(db, { id, limit, order, type, anchor, direction }) {
  const asc = order === "asc";
  const where = ["session_id = ?"];
  const params = [id];
  if (type) {
    where.push("type = ?");
    params.push(type);
  }
  const back = direction === "previous";
  // the rows are read outwards from the anchor, then put in the asked order
  const readAsc = back ? !asc : asc;
  if (anchor !== undefined) {
    const at = db.prepare("SELECT seq FROM arch.session_message WHERE session_id = ? AND id = ?").get(id, anchor);
    if (!at) return [];
    where.push(`seq ${readAsc ? ">" : "<"} ?`);
    params.push(at.seq);
  }
  const rows = db
    .prepare(`SELECT ${MESSAGE_COLUMNS} FROM arch.session_message WHERE ${where.join(" AND ")} ORDER BY seq ${readAsc ? "ASC" : "DESC"} LIMIT ?`)
    .all(...params, limit)
    .map(message);
  return back ? rows.reverse() : rows;
}

function archiveMessage(db, { id, messageId }) {
  const row = db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM arch.session_message WHERE session_id = ? AND id = ?`).get(id, messageId);
  return row ? message(row) : null;
}

/**
 * The records of the conversations ONLY the archive holds that run in `directory` / are children of `parentID` (both optional), in
 * OpenCode's list order (last activity, newest first unless "asc"). `search`: part of the title. `rootsOnly`: no children.
 */
function archiveList(db, { directory, parentID, rootsOnly, search, order }) {
  if (!hasArchive(db)) return [];
  const where = ["NOT EXISTS (SELECT 1 FROM main.session_v2 l WHERE l.id = a.id)"];
  const params = [];
  if (directory !== undefined) {
    where.push("a.directory = ?");
    params.push(directory);
  }
  if (parentID !== undefined) {
    where.push("a.parent_id = ?");
    params.push(parentID);
  }
  if (rootsOnly) where.push("a.parent_id IS NULL");
  if (search) {
    where.push("instr(lower(a.title), lower(?)) > 0");
    params.push(search);
  }
  const way = order === "asc" ? "ASC" : "DESC";
  return db
    .prepare(`SELECT i.json FROM arch.session_v2 a JOIN arch.info i ON i.session_id = a.id WHERE ${where.join(" AND ")} ORDER BY a.time_updated ${way}, a.id ${way}`)
    .all(...params)
    .map((r) => JSON.parse(r.json));
}

/**
 * The whole trees these conversations belong to, as far as the archive holds them: up through archived parents, then every archived
 * descendant. `down`: only the conversations themselves and what is below them (a delete). Parents come before their children.
 */
function archiveTree(db, { ids, down = false }) {
  if (!hasArchive(db)) return [];
  const parent = db.prepare("SELECT parent_id FROM arch.session_v2 WHERE id = ?");
  const children = db.prepare("SELECT id FROM arch.session_v2 WHERE parent_id = ?");
  const roots = new Set();
  for (let id of ids) {
    if (!down) {
      const seen = new Set([id]);
      for (let up = parent.get(id)?.parent_id; up && !seen.has(up) && parent.get(up); up = parent.get(up)?.parent_id) {
        seen.add(up);
        id = up;
      }
    }
    roots.add(id);
  }
  const out = new Set();
  const queue = [...roots];
  while (queue.length) {
    const id = queue.shift();
    if (out.has(id)) continue;
    out.add(id);
    for (const c of children.all(id)) queue.push(c.id);
  }
  return [...out]
    .filter((id) => parent.get(id) !== undefined || down)
    .map((id) => ({ id, parentID: parent.get(id)?.parent_id ?? null, live: inLive(db, id), archived: inArchive(db, id) }));
}

/** The body of `POST /api/experimental/session/import` for one archived conversation, already serialised. */
function archiveImportBody(db, { id }) {
  const info = infoOf(db, id);
  const messages = db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM arch.session_message WHERE session_id = ? ORDER BY seq`).all(id).map(message);
  return JSON.stringify({ info, messages, location: info.location });
}

/** Which of `ids` the history file holds with exactly the archived messages: same ids in the same order, same type, time and content. */
function archiveCompare(db, { ids }) {
  const equal = [];
  for (const id of ids) {
    if (!inLive(db, id)) continue;
    const live = db.prepare("SELECT id, type, time_created, data FROM main.session_message WHERE session_id = ? ORDER BY seq").all(id);
    const kept = db.prepare("SELECT id, type, time_created, CAST(history_unz(data) AS TEXT) AS data FROM arch.session_message WHERE session_id = ? ORDER BY seq").all(id);
    const same = (a, b) => a.id === b.id && a.type === b.type && a.time_created === b.time_created && sameJson(a.data, b.data);
    if (live.length === kept.length && live.every((row, i) => same(row, kept[i]))) equal.push(id);
  }
  return equal;
}

// key order is not content: OpenCode may write the same message's fields in another order
const canonical = (v) =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;
const sameJson = (a, b) => a === b || JSON.stringify(canonical(JSON.parse(a))) === JSON.stringify(canonical(JSON.parse(b)));

// ---- the mover (historyMover.mjs) ----

/** OpenCode's tables whose rows of a conversation are archived with it. Rows in any other table keep a conversation where it is. */
const ARCHIVED_TABLES = new Set(["session_v2", "session_message", "instruction_state", "event_sequence", "job"]);

/** The conversations (of `ids`, or all) that another table holds rows for. */
function withOtherData(db, ids) {
  const out = new Set();
  for (const { name } of db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all()) {
    if (ARCHIVED_TABLES.has(name)) continue;
    for (const { name: column } of db.prepare(`PRAGMA main.table_info("${name}")`).all()) {
      if (column !== "session_id" && column !== "aggregate_id") continue;
      const only = ids ? ` AND "${column}" IN (${marks(ids)})` : "";
      for (const r of db.prepare(`SELECT DISTINCT "${column}" AS id FROM main."${name}" WHERE "${column}" IS NOT NULL${only}`).all(...(ids ?? []))) out.add(r.id);
    }
  }
  return out;
}

/** `ids` and everything below them in the history file. */
function withDescendants(db, ids) {
  const out = new Set(ids);
  const children = db.prepare("SELECT id FROM main.session_v2 WHERE parent_id = ?");
  for (const id of out) for (const c of children.all(id)) out.add(c.id);
  return [...out];
}

/**
 * Does the archived copy of this conversation hold a message the history file lacks, or holds differently? Then it may be the only
 * faithful one (a return that came back different): it is neither dropped nor written over.
 */
function copyHoldsMore(db, id) {
  const live = db.prepare("SELECT type, data FROM main.session_message WHERE id = ? AND session_id = ?");
  for (const kept of db.prepare("SELECT id, type, CAST(history_unz(data) AS TEXT) AS data FROM arch.session_message WHERE session_id = ?").iterate(id)) {
    const now = live.get(kept.id, id);
    if (!now || now.type !== kept.type || !sameJson(now.data, kept.data)) return true;
  }
  return false;
}

/**
 * What the mover decides from, read from the history FILE only: each conversation's parent, newest activity, message count, whether an
 * undo is in progress and whether another table holds rows for it; and `both`: the ids that are in the archive as well. `ids`: only
 * those conversations and what is below them.
 */
function moverCandidates(db, { ids } = {}) {
  const wanted = ids ? withDescendants(db, ids) : null;
  const only = (column) => (wanted ? ` WHERE ${column} IN (${marks(wanted)})` : "");
  const stats = new Map();
  // answered from the (session_id, time_created, id) index alone
  for (const r of db.prepare(`SELECT session_id, count(*) AS n, max(time_created) AS t FROM main.session_message${only("session_id")} GROUP BY session_id`).all(...(wanted ?? []))) stats.set(r.session_id, r);
  const other = withOtherData(db, wanted);
  const columns = new Set(db.prepare('PRAGMA main.table_info("session_v2")').all().map((c) => c.name));
  const undo = columns.has("revert") ? "revert IS NOT NULL" : "0";
  const both = hasArchive(db) ? db.prepare("SELECT a.id FROM arch.session_v2 a JOIN main.session_v2 l ON l.id = a.id").all().map((r) => r.id) : [];
  const differs = new Set(both.filter((id) => copyHoldsMore(db, id)));
  const conversations = db
    .prepare(`SELECT id, parent_id, time_created, time_updated, ${undo} AS undo FROM main.session_v2${only("id")}`)
    .all(...(wanted ?? []))
    .map((r) => ({
      id: r.id,
      parentID: r.parent_id ?? null,
      lastAt: Math.max(r.time_created ?? 0, r.time_updated ?? 0, stats.get(r.id)?.t ?? 0),
      messages: stats.get(r.id)?.n ?? 0,
      undo: Boolean(r.undo),
      otherData: other.has(r.id),
      differs: differs.has(r.id),
    }));
  return { conversations, both };
}

/** The bytes of these conversations' message text in the history file: the most their copy can take. */
function moverSize(db, { ids }) {
  return db.prepare(`SELECT coalesce(sum(length(CAST(data AS BLOB))), 0) AS n FROM main.session_message WHERE session_id IN (${marks(ids)})`).get(...ids).n;
}

export const ARCHIVE_TASKS = { moverCandidates, moverSize, archiveIndex, archiveState, archiveSession, archiveMessages, archiveMessage, archiveList, archiveTree, archiveImportBody, archiveCompare };
