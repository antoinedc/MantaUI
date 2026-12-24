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

export const ARCHIVE_TASKS = { archiveIndex, archiveState, archiveSession, archiveMessages, archiveMessage, archiveList, archiveTree, archiveImportBody, archiveCompare };
