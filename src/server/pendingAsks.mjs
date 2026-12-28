// pendingAsks.mjs — the open questions and permission requests of every session, held in memory so a screen (Needs you) reads them from here instead of asking
// opencode per conversation on every load.
//
// Fed by the events manta-server already reads (`form.created`, `form.replied` / `form.cancelled`, `permission.asked` / `permission.replied`, a turn's end, a deleted session) and
// checked against opencode by `reconcile()`: on every (re)connect and once a minute. After a gap in the stream (`invalidate()`) the index answers nothing (`null`) until the next
// reconcile has read opencode, so a question's truth after a reconnect always comes from that read, never from what the index remembered.
//
// What `reconcile` reads: opencode's box-wide lists (which opencode scopes to one folder), and each session's own lists for the sessions `sessionIds()` names (the agents'
// conversations, the sessions with a turn running: a pending ask holds its turn) and for every session the index already holds an ask for (so an ask answered elsewhere
// whose event was missed is dropped). Every outside read is injected.
//
// A reconcile vouches for the index only if the stream was up when it started and stayed up until it ended (`connected()` / `invalidate()` say which): an ask made while the stream
// was down arrives as no event, and a read that began before the stream was back may not have seen it. A reconcile asked for while a pass that can't vouch is running waits for it
// and then runs one fresh pass of its own.
import { isQuestionForm, questionFromForm, permissionFromV2 } from "../shared/opencodeV2.mjs";

/** The raw events that end a turn: a pending ask dies with its turn (opencode cancels the form). */
const SESSION_ENDS = new Set(["session.deleted", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);
const ASK_EVENTS = new Set(["form.created", "form.replied", "form.cancelled", "permission.asked", "permission.replied", ...SESSION_ENDS]);
const READ_CONCURRENCY = 4;

/**
 * @param {object} deps
 * @param {(sessionId?: string, o?: { strict: boolean }) => Promise<object[]>} deps.listQuestions   pending questions in the `QuestionRequest` shape (`id`, `sessionID`, `questions`); box-wide without a session; rejects on a failed read under `strict`;
 *   a session that no longer exists (a 404 whose body carries opencode's typed `SessionNotFoundError` or `LocationNotFoundError` tag) rejects with `sessionGone: true`, decided by that typed error tag, never by the message text; a bare 404 (an unknown route) is not "gone"
 * @param {(sessionId?: string, o?: { strict: boolean }) => Promise<object[]>} deps.listPermissions  pending permissions in the V1 shape (`id`, `sessionID`, `permission`, `patterns`, `metadata`)
 * @param {() => Promise<string[]>} [deps.sessionIds]  sessions to read one by one at each reconcile (beyond the box-wide lists and the sessions the index holds an ask for)
 * @param {{ warn?: Function }} [deps.log]
 */
export function createPendingAsks({ listQuestions, listPermissions, sessionIds = async () => [], log = console }) {
  let questions = new Map(); // form id → the question
  let permissions = new Map(); // permission id → the permission
  let trusted = false; // a reconcile has read opencode since the last gap in the stream
  let up = false; // the stream is connected (false until the first connect and from each disconnect to the next connect)
  let epoch = 0; // counts the gaps: a reconcile that started before one cannot vouch for the index
  let journal = null; // the events seen while a reconcile's reads are out, put on top of what they found
  let running = null; // the pass in progress: { promise, vouches() }
  let queued = null; // the one fresh pass waiting for the running pass that can't vouch
  let failing = false;

  function dropSession(sessionID) {
    for (const map of [questions, permissions]) for (const [id, v] of map) if (v.sessionID === sessionID) map.delete(id);
  }

  /** An answer takes out only its own session's ask: a task machine writes the ids in its events. */
  function answered(map, id, sessionID) {
    if (sessionID && map.get(id)?.sessionID !== sessionID) return;
    map.delete(id);
  }

  /** → the session holding the ask `id` ("question" | "permission"), or undefined. */
  const holderOf = (kind, id) => (kind === "question" ? questions : permissions).get(id)?.sessionID;
  /** An id is its first holder's: a task machine writes its own ids, so another task's never takes it over. */
  const othersId = (kind, id, sessionID) => {
    const holder = holderOf(kind, id);
    return Boolean(holder) && holder !== sessionID;
  };

  function apply(raw) {
    const d = raw.data;
    if (raw.type === "form.created") {
      if (isQuestionForm(d?.form) && d.form.id && !othersId("question", d.form.id, d.form.sessionID)) questions.set(d.form.id, questionFromForm(d.form));
    } else if (raw.type === "form.replied" || raw.type === "form.cancelled") {
      answered(questions, d?.id, d?.sessionID);
    } else if (raw.type === "permission.asked") {
      const p = permissionFromV2(d);
      if (p?.id && !othersId("permission", p.id, p.sessionID)) permissions.set(p.id, p);
    } else if (raw.type === "permission.replied") {
      answered(permissions, d?.requestID, d?.sessionID);
    } else if (SESSION_ENDS.has(raw.type) && typeof d?.sessionID === "string" && d.sessionID) {
      dropSession(d.sessionID);
    }
  }

  async function pool(items, fn) {
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, async () => {
        for (;;) {
          const i = next++;
          if (i >= items.length) return;
          await fn(items[i]);
        }
      }),
    );
  }

  async function read() {
    const qs = new Map();
    const ps = new Map();
    // of two sessions with one id, the one that already held it keeps it, else the first read
    const put = (next, kind, v) => {
      const id = String(v.id);
      const other = next.get(id);
      if (other && other.sessionID !== v.sessionID && holderOf(kind, id) !== v.sessionID) return;
      next.set(id, v);
    };
    const take = (qList, pList) => {
      for (const q of qList) if (q?.id) put(qs, "question", q);
      for (const p of pList) if (p?.id) put(ps, "permission", p);
    };
    const [boxQ, boxP, named] = await Promise.all([listQuestions(undefined, { strict: true }), listPermissions(undefined, { strict: true }), sessionIds()]);
    take(boxQ, boxP);
    const held = [...questions.values(), ...permissions.values()].map((v) => v.sessionID);
    const sids = new Set([...named, ...held].filter((s) => typeof s === "string" && s));
    await pool([...sids], async (sid) => {
      try {
        const [q, p] = await Promise.all([listQuestions(sid, { strict: true }), listPermissions(sid, { strict: true })]);
        take(q, p);
      } catch (e) {
        // the session no longer exists: it holds nothing, so nothing is kept for it (its deletion event was lost)
        if (e?.sessionGone === true) return;
        // what this session holds is unknown: what the index held for it stays (a failed read never clears an ask)
        log.warn?.(`[pending-asks] couldn't read the asks of ${sid}, keeping what is held: ${e?.message ?? e}`);
        for (const [id, v] of questions) if (v.sessionID === sid) qs.set(id, v);
        for (const [id, v] of permissions) if (v.sessionID === sid) ps.set(id, v);
      }
    });
    return { qs, ps };
  }

  /** One pass: read opencode and make the index equal to what it reports, keeping the events that arrived during the read. Never throws. */
  function start() {
    const startEpoch = epoch;
    const startedUp = up;
    journal = [];
    const pass = { vouches: () => startedUp && startEpoch === epoch };
    pass.promise = (async () => {
      try {
        const { qs, ps } = await read();
        questions = qs;
        permissions = ps;
        for (const raw of journal) apply(raw);
        if (pass.vouches()) trusted = true;
        failing = false;
        return true;
      } catch (e) {
        if (!failing) log.warn?.(`[pending-asks] couldn't read opencode's open questions, ${trusted ? "keeping the index" : "reading them per conversation"}: ${e?.message ?? e}`);
        failing = true;
        return false;
      } finally {
        journal = null;
        running = null;
      }
    })();
    running = pass;
  }

  /** Read opencode and make the index equal to what it reports. Joins the pass already running when that one can vouch for the index; otherwise one fresh pass runs after it. Never throws. */
  function reconcile() {
    if (queued) return queued;
    if (!running) {
      start();
      return running.promise;
    }
    if (running.vouches()) return running.promise;
    queued = running.promise.then(() => {
      queued = null;
      start();
      return running.promise;
    });
    return queued;
  }

  return {
    holderOf,
    /** A raw event of opencode's stream. Returns at once for every event that is not an ask or the end of a session's turn. */
    observe(raw) {
      if (!ASK_EVENTS.has(raw?.type)) return;
      journal?.push(raw);
      apply(raw);
    },
    /** The stream is connected (call it before the connect's `reconcile()`): a pass that starts from now on can vouch for the index. */
    connected() {
      up = true;
    },
    /** The stream was cut: events may have been missed. The index answers nothing until the next reconcile has read opencode. */
    invalidate() {
      up = false;
      epoch++;
      trusted = false;
    },
    reconcile,
    /** The open questions, or null when they must be read from opencode (not reconciled yet, or the stream was cut since). */
    questions: () => (trusted ? [...questions.values()] : null),
    /** The open permission requests, or null as for `questions`. */
    permissions: () => (trusted ? [...permissions.values()] : null),
  };
}
