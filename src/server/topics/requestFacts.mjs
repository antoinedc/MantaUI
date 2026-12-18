// requestFacts.mjs — what the sorting plan reads from the request store: the requests of the last 90 days with the facts that group them
// (code versions, evidence references, attempt inputs, the sessions their work ran in). READ-ONLY: the file is opened read-only with
// `query_only`, never through the request store itself, so nothing here can write to it, bump its revision or wake its watchers.
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { statePath } from "../../shared/paths.mjs";
import { CALLER_NAMED_ATTACH } from "../requests/attachReasons.mjs";

export const REQUEST_WINDOW_MS = 90 * 24 * 3600_000;

/** The request store's default file. */
export const requestStorePath = () => statePath("requests", "state.sqlite");

const parseJson = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * @param {{ path?: string, now?: number, windowMs?: number }} [o]
 * @returns {{ requests: import("./grouping.mjs").RequestFacts[], schemaVersion: number|null }}  `requests` is empty when the file does not exist (tracking never ran)
 */
export function readRequestFacts({ path = requestStorePath(), now = Date.now(), windowMs = REQUEST_WINDOW_MS } = {}) {
  if (!existsSync(path)) return { requests: [], schemaVersion: null };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = 1");
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
    const since = now - windowMs;
    const rows = db
      .prepare(
        `SELECT r.id, r.title, r.source_span, r.source_session, r.created_at, r.revision, r.project_slug, l.project AS label_project
         FROM request r LEFT JOIN request_label l ON l.request_id = r.id WHERE r.created_at >= ? ORDER BY r.created_at, r.id`,
      )
      .all(since);
    const byId = new Map();
    for (const r of rows) {
      const span = parseJson(r.source_span, {});
      const slug = typeof r.label_project === "string" && r.label_project ? r.label_project : r.project_slug;
      byId.set(r.id, {
        id: r.id,
        revision: Number(r.revision),
        title: String(r.title ?? ""),
        sourceSession: r.source_session,
        sourceMessageId: typeof span.userMessageId === "string" ? span.userMessageId : "",
        createdAt: Number(r.created_at),
        project: typeof slug === "string" ? slug : null,
        commits: [],
        evidence: [],
        refs: [],
        inputs: [],
        childSessions: [],
      });
    }
    const evidenceOwner = new Map();
    for (const e of db.prepare("SELECT id, request_id, json_extract(data, '$.payload.commitSha') AS sha FROM evidence").all()) {
      const r = byId.get(e.request_id);
      if (!r) continue;
      evidenceOwner.set(e.id, r);
      r.evidence.push(e.id);
      if (typeof e.sha === "string" && e.sha && !r.commits.includes(e.sha)) r.commits.push(e.sha);
    }
    for (const ref of db.prepare("SELECT evidence_id, referenced_id FROM evidence_ref").all()) {
      const r = evidenceOwner.get(ref.evidence_id);
      if (r && !r.refs.includes(ref.referenced_id)) r.refs.push(ref.referenced_id);
    }
    for (const a of db.prepare("SELECT request_id, inputs, session_id FROM attempt").all()) {
      const r = byId.get(a.request_id);
      if (!r) continue;
      for (const id of parseJson(a.inputs, [])) if (typeof id === "string" && !r.inputs.includes(id)) r.inputs.push(id);
      if (a.session_id && !r.childSessions.includes(a.session_id)) r.childSessions.push(a.session_id);
    }
    for (const o of db.prepare("SELECT request_id, child_session_id FROM operation WHERE request_id IS NOT NULL AND child_session_id IS NOT NULL").all()) {
      const r = byId.get(o.request_id);
      if (r && !r.childSessions.includes(o.child_session_id)) r.childSessions.push(o.child_session_id);
    }
    for (const r of byId.values()) {
      r.commits.sort();
      r.evidence.sort();
      r.refs.sort();
      r.inputs.sort();
      r.childSessions.sort();
    }
    return { requests: [...byId.values()], schemaVersion };
  } finally {
    db.close();
  }
}

/**
 * Did the caller of this launch name the message (or the request) it was for? The fact is the launch's own durable dispatch record (`attachedBy`, written when
 * the launch was attached). It is never read from the request: a request's `implicit` flag is cleared by a later classification, which says nothing about
 * which launches were for that message. No record (an older box, work started another way) is "not named": misses are safe, wrong joins are not.
 */
function namedByCaller(db, operationId) {
  if (!operationId || !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'request_delivery'").get()) return false;
  const rec = db.prepare("SELECT data FROM request_delivery WHERE kind = 'dispatch' AND json_extract(data, '$.operationId') = ? LIMIT 1").get(operationId);
  return CALLER_NAMED_ATTACH.has(parseJson(rec?.data, {}).attachedBy);
}

/**
 * The human message a piece of work ran for: the source message of the request whose operation (or attempt) names this child session, and the session that
 * message was typed in (the request's own source session: after a hand-off it is often an EARLIER part of the chain than the session the work was started from,
 * and a message can only be read from the session it lives in). Read-only (same rules as above); null when the request store has nothing, never a guess.
 * `guessed` is true unless the caller of the launch named the message or the request (`namedByCaller`): otherwise the intake took "the latest ask" at that
 * moment, and two asks typed close together make that a different ask than the one the work ran for (a title about one thing, a message about another). The
 * topics floor then neither shows that message to the join check as the work's own words nor places the work through it.
 * @param {string} childSessionId
 * @param {{ path?: string }} [o]
 * @returns {{ messageId: string, sessionId: string|null, guessed: boolean }|null}
 */
export function sourceOfChild(childSessionId, { path = requestStorePath() } = {}) {
  if (!childSessionId || !existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = 1");
    const row =
      db.prepare("SELECT o.id AS operation_id, r.source_span, r.source_session FROM operation o JOIN request r ON r.id = o.request_id WHERE o.child_session_id = ? ORDER BY r.created_at LIMIT 1").get(childSessionId) ??
      db.prepare("SELECT a.operation_id AS operation_id, r.source_span, r.source_session FROM attempt a JOIN request r ON r.id = a.request_id WHERE a.session_id = ? ORDER BY r.created_at LIMIT 1").get(childSessionId);
    const span = parseJson(row?.source_span, {});
    if (typeof span.userMessageId !== "string" || !span.userMessageId) return null;
    return { messageId: span.userMessageId, sessionId: typeof row.source_session === "string" && row.source_session ? row.source_session : null, guessed: !namedByCaller(db, row.operation_id) };
  } finally {
    db.close();
  }
}

/**
 * The title of the request the work in this child session ran for (the same lookup as `sourceOfChild`). Read-only; null when there is none.
 * @param {string} childSessionId
 * @param {{ path?: string }} [o]
 * @returns {string|null}
 */
export function requestTitleOfChild(childSessionId, { path = requestStorePath() } = {}) {
  if (!childSessionId || !existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = 1");
    const row =
      db.prepare("SELECT r.title FROM operation o JOIN request r ON r.id = o.request_id WHERE o.child_session_id = ? ORDER BY r.created_at LIMIT 1").get(childSessionId) ??
      db.prepare("SELECT r.title FROM attempt a JOIN request r ON r.id = a.request_id WHERE a.session_id = ? ORDER BY r.created_at LIMIT 1").get(childSessionId);
    return typeof row?.title === "string" && row.title.trim() ? row.title : null;
  } finally {
    db.close();
  }
}

/**
 * The title of the earliest request whose source message is this message. Matched on the message id alone: the request's source session can be another
 * session of the same handoff chain than the one a topic remembers (1 of 18 live topics misses when the session is matched too). Read-only; null when there is none.
 * @param {string} messageId
 * @param {{ path?: string }} [o]
 * @returns {string|null}
 */
export function requestTitleOfMessage(messageId, { path = requestStorePath() } = {}) {
  if (!messageId || !existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = 1");
    const row = db.prepare("SELECT title FROM request WHERE json_extract(source_span, '$.userMessageId') = ? ORDER BY created_at, id LIMIT 1").get(messageId);
    return typeof row?.title === "string" && row.title.trim() ? row.title : null;
  } finally {
    db.close();
  }
}
