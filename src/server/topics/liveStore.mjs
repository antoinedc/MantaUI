// liveStore.mjs — the live tables of the topic store (consolidated work, stage 3a): what the box records once topics are in use. They sit in the
// SAME file as stage 2's tables and are created with `CREATE TABLE IF NOT EXISTS` on first use, WITHOUT bumping `user_version`: a box rolled back to
// the stage-2 release opens the file normally and ignores them (decision 2, spec §13). Every write goes through the stage-2 store's one connection
// (`store.write`), is short, and bumps the revision of the thread it touches and schedules one coalesced hint (`onChange`).
//
// Nothing here knows about OpenCode, delegate or the clock beyond `now`: the engine decides, this file only keeps facts.
import { randomUUID } from "node:crypto";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS thread_revision (key TEXT PRIMARY KEY, n INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS topic_suggestion (assistant_message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_message_id TEXT, topic_id TEXT NOT NULL, at INTEGER);
  CREATE TABLE IF NOT EXISTS topic_promotion (assistant_message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, topic_id TEXT NOT NULL, moved_count INTEGER NOT NULL, at INTEGER);
  CREATE TABLE IF NOT EXISTS topic_card (assistant_message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, topic_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS topic_hold (topic_id TEXT NOT NULL, source_ref TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, at INTEGER, PRIMARY KEY (topic_id, source_ref));
  CREATE TABLE IF NOT EXISTS topic_post (topic_id TEXT NOT NULL, kind TEXT NOT NULL, message_id TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER, PRIMARY KEY (topic_id, kind));
  CREATE TABLE IF NOT EXISTS topic_undo (token TEXT PRIMARY KEY, seq INTEGER, at INTEGER NOT NULL, used_at INTEGER, prev TEXT);
  CREATE TABLE IF NOT EXISTS topic_schedule (topic_id TEXT NOT NULL, schedule_job_id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS topic_job (job_id TEXT PRIMARY KEY, topic_id TEXT NOT NULL, at INTEGER);
  CREATE INDEX IF NOT EXISTS topic_job_topic ON topic_job(topic_id);
  CREATE TABLE IF NOT EXISTS topic_role (session_id TEXT PRIMARY KEY, project_slug TEXT NOT NULL, run_id TEXT);
  CREATE TABLE IF NOT EXISTS topic_note (topic_id TEXT PRIMARY KEY, asked TEXT, where_it_stood TEXT);
  CREATE TABLE IF NOT EXISTS topic_link_check (topic_id TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, final INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS topic_quiet_day (day TEXT PRIMARY KEY, n INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS topic_applied (run_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS topic_replaced (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, run_id TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS thread_main (key TEXT PRIMARY KEY, root_session_id TEXT NOT NULL);
`;
/** Tables this file adds (the rollback test and the corpus tooling list them). */
export const LIVE_TABLES = Object.freeze(["thread_revision", "topic_suggestion", "topic_promotion", "topic_card", "topic_hold", "topic_post", "topic_undo", "topic_schedule", "topic_job", "topic_role", "topic_note", "topic_link_check", "topic_quiet_day", "topic_applied", "topic_replaced", "thread_main"]);

/** A membership row with this topic id says "plain chat, whatever its session says" (a message moved out of a topic). */
export const PLAIN = "";

const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
export const newTopicId = () => `top_${randomUUID().replace(/-/g, "").slice(0, 24)}`;

/**
 * @param {{ store: ReturnType<import("./store.mjs").createTopicStore>, now?: () => number, onChange?: (threadKeys: string[]) => void }} d
 */
export function createLiveStore({ store, now = Date.now, onChange = () => {} }) {
  let ready = false;
  const ensure = () => {
    if (ready) return;
    store.write((h) => h.exec(SCHEMA));
    ready = true;
  };
  const rd = (fn) => (ensure(), store.read(fn));
  const wr = (fn) => (ensure(), store.write(fn));
  const pending = new Set();
  /** Bump a thread's revision inside the caller's transaction; the hint goes out after the commit. */
  const bump = (h, key) => {
    if (!key) return;
    h.run("INSERT INTO thread_revision (key, n) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET n = n + 1", key);
    pending.add(key);
  };
  const flush = () => {
    if (!pending.size) return;
    const keys = [...pending];
    pending.clear();
    onChange(keys);
  };
  /** Run a write, then announce it. */
  const mutate = (fn) => {
    try {
      return wr(fn);
    } finally {
      flush();
    }
  };
  const keyOfTopic = (h, topicId) => h.get("SELECT thread_key FROM topic WHERE id = ?", topicId)?.thread_key ?? null;

  const topicRow = (r) =>
    r && {
      id: r.id, project: r.project_slug, threadKey: r.thread_key, title: r.title, titleSource: r.title_source ?? null, createdAt: r.created_at ?? 0, updatedAt: r.updated_at ?? r.created_at ?? 0,
      createdBy: r.created_by, startedFrom: r.started_from ?? null, doneAt: r.done_at ?? null, doneKind: r.done_kind ?? null, outcomeSeenAt: r.outcome_seen_at ?? null,
    };
  const threadRow = (r) => r && { key: r.key, project: r.project_slug, liveSessionId: r.live_session_id, createdBy: r.created_by, lastSeenAt: r.last_seen_at ?? null, rootSessionId: r.root_session_id ?? r.key };
  const THREADS = "SELECT p.*, m.root_session_id FROM project_thread p LEFT JOIN thread_main m ON m.key = p.key";

  return {
    ensure,
    flush,

    // ---------- threads ----------
    threads: () => rd((h) => h.all(`${THREADS} ORDER BY p.project_slug`).map(threadRow)),
    threadByKey: (key) => rd((h) => threadRow(h.get(`${THREADS} WHERE p.key = ?`, key))),
    revisionOf: (key) => rd((h) => Number(h.get("SELECT n FROM thread_revision WHERE key = ?", key)?.n ?? 0)),
    /** Moves when ANOTHER connection (another process) commits to the file: its writes are not known to bump a revision. */
    dataVersion: () => rd((h) => Number(h.get("PRAGMA data_version").data_version)),
    /** Make `key` the project chat of `project`. Never replaces one that exists (decision 3). Returns the thread that stands. */
    createThread({ project, key, liveSessionId, createdBy }) {
      return mutate((h) => {
        h.run("INSERT INTO project_thread (key, project_slug, live_session_id, created_by, last_seen_at, run_id) VALUES (?,?,?,?,NULL,NULL) ON CONFLICT DO NOTHING", key, project, liveSessionId, createdBy);
        const t = threadRow(h.get("SELECT * FROM project_thread WHERE project_slug = ?", project));
        if (t.key === key) bump(h, key);
        return t;
      });
    },
    setLiveSession(key, sessionId) {
      mutate((h) => {
        const r = h.run("UPDATE project_thread SET live_session_id = ? WHERE key = ? AND live_session_id IS NOT ?", sessionId, key, sessionId);
        if (Number(r.changes) > 0) bump(h, key);
      });
    },
    /**
     * The person wrote in another chat of the project: `sessionId` is the project chat now, and it starts a conversation of its own (`rootSessionId`:
     * the chats before it are no part of it). `key` stays, so the topics stored under it keep opening. A chat that was a topic's history is a plain chat.
     */
    switchMain(key, sessionId) {
      mutate((h) => {
        h.run("UPDATE project_thread SET live_session_id = ? WHERE key = ?", sessionId, key);
        h.run("INSERT INTO thread_main (key, root_session_id) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET root_session_id = excluded.root_session_id", key, sessionId);
        h.run("DELETE FROM topic_role WHERE session_id = ?", sessionId);
        bump(h, key);
      });
    },
    /** `last_seen_at = max(stored, at)`; the named topics' outcomes are seen `seenAt` (only when unset). */
    markSeen(key, at, outcomeTopicIds = [], seenAt = now()) {
      mutate((h) => {
        // a later "last seen" can end a failed task's wait (status.mjs), so it is a change a cached read of the thread must not outlive
        if (Number.isFinite(at) && Number(h.run("UPDATE project_thread SET last_seen_at = ? WHERE key = ? AND (last_seen_at IS NULL OR last_seen_at < ?)", at, key, at).changes) > 0) bump(h, key);
        for (const id of outcomeTopicIds) {
          const r = h.run("UPDATE topic SET outcome_seen_at = ? WHERE id = ? AND thread_key = ? AND done_at IS NOT NULL AND outcome_seen_at IS NULL", seenAt, id, key);
          if (Number(r.changes) > 0) bump(h, key);
        }
      });
    },

    // ---------- topics ----------
    topic: (id) => rd((h) => topicRow(h.get("SELECT * FROM topic WHERE id = ?", id))),
    /**
     * A topic id a re-sort replaced follows to the topic that now holds its first message (one hop), so a chip selected in a window before the re-sort still
     * sends into the right place. An id that exists, or was never replaced, is returned as it is.
     */
    follow: (id) => rd((h) => (typeof id !== "string" || h.get("SELECT 1 AS x FROM topic WHERE id = ?", id) ? id : h.get("SELECT new_id FROM topic_replaced WHERE old_id = ?", id)?.new_id ?? id)),
    topicsOfThread: (key) => rd((h) => h.all("SELECT * FROM topic WHERE thread_key = ? ORDER BY updated_at DESC, id", key).map(topicRow)),
    createTopic({ id = newTopicId(), project, threadKey, title, createdBy, startedFrom = null, at = now(), asked = null }) {
      return mutate((h) => {
        h.run(
          "INSERT INTO topic (id, project_slug, thread_key, title, title_source, created_at, updated_at, created_by, started_from, done_at, done_kind, outcome_seen_at, run_id) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL) ON CONFLICT(id) DO NOTHING",
          id, project, threadKey, clip(title, 80) || "Untitled", createdBy === "user" ? "user" : createdBy, at, at, createdBy, startedFrom,
        );
        if (asked) h.run("INSERT INTO topic_note (topic_id, asked, where_it_stood) VALUES (?,?,NULL) ON CONFLICT(topic_id) DO NOTHING", id, clip(asked, 240));
        bump(h, threadKey);
        return topicRow(h.get("SELECT * FROM topic WHERE id = ?", id));
      });
    },
    setTitle(id, title, source = "manta") {
      mutate((h) => {
        h.run("UPDATE topic SET title = ?, title_source = ? WHERE id = ?", clip(title, 80) || "Untitled", source, id);
        bump(h, keyOfTopic(h, id));
      });
    },
    /** Record a change that makes the topic newer (a member message, new work): never moves `updated_at` backwards. */
    touch(id, at = now()) {
      mutate((h) => {
        h.run("UPDATE topic SET updated_at = ? WHERE id = ? AND (updated_at IS NULL OR updated_at < ?)", at, id, at);
        bump(h, keyOfTopic(h, id));
      });
    },
    setDone({ id, at = now(), kind }) {
      mutate((h) => {
        h.run("UPDATE topic SET done_at = ?, done_kind = ?, outcome_seen_at = NULL, updated_at = MAX(COALESCE(updated_at,0), ?) WHERE id = ?", at, kind, at, id);
        bump(h, keyOfTopic(h, id));
      });
    },
    outcome: (id) => rd((h) => h.get("SELECT * FROM topic_outcome WHERE topic_id = ?", id) ?? null),
    saveOutcome({ id, asked, conclusion, startedAt, endedAt, links = [], source = "box" }) {
      mutate((h) => {
        h.run(
          `INSERT INTO topic_outcome (topic_id, asked, conclusion, started_at, ended_at, links, posted_message_id, source) VALUES (?,?,?,?,?,?,NULL,?)
           ON CONFLICT(topic_id) DO UPDATE SET asked=excluded.asked, conclusion=excluded.conclusion, started_at=excluded.started_at, ended_at=excluded.ended_at, links=excluded.links, posted_message_id=NULL, source=excluded.source`,
          id, clip(asked, 240), clip(conclusion, 600), startedAt, endedAt, JSON.stringify(links), source,
        );
        bump(h, keyOfTopic(h, id));
      });
    },
    note: (id) => rd((h) => h.get("SELECT * FROM topic_note WHERE topic_id = ?", id) ?? null),
    saveNote(id, { asked, whereItStood }) {
      mutate((h) => {
        h.run("INSERT INTO topic_note (topic_id, asked, where_it_stood) VALUES (?,?,?) ON CONFLICT(topic_id) DO UPDATE SET asked = COALESCE(excluded.asked, asked), where_it_stood = COALESCE(excluded.where_it_stood, where_it_stood)", id, asked ? clip(asked, 240) : null, whereItStood ? clip(whereItStood, 600) : null);
        bump(h, keyOfTopic(h, id));
      });
    },

    // ---------- membership ----------
    row: (sessionId, messageId) => rd((h) => h.get("SELECT topic_id, reason, at, run_id FROM topic_message WHERE session_id = ? AND message_id = ?", sessionId, messageId) ?? null),
    rowsOfSession: (sessionId) => rd((h) => h.all("SELECT message_id, topic_id, reason, at FROM topic_message WHERE session_id = ?", sessionId)),
    /** One row per topic of a thread: how many member messages, the newest, and the first (oldest). */
    statsOfThread: (key) =>
      rd((h) =>
        h.all(
          "SELECT m.topic_id AS id, count(*) AS n, max(m.at) AS newest FROM topic_message m JOIN topic t ON t.id = m.topic_id WHERE t.thread_key = ? GROUP BY m.topic_id",
          key,
        ),
      ),
    membersOfTopic: (id, limit = 200) => rd((h) => h.all("SELECT session_id, message_id, at, reason FROM topic_message WHERE topic_id = ? ORDER BY at, message_id LIMIT ?", id, limit)),
    /** Write (or replace) one message's row. Reopens a Done topic by fact (the row is newer than `done_at`), so the outcome is unseen again. */
    setRow({ sessionId, messageId, topicId, reason, at = now() }) {
      return mutate((h) => {
        const prev = h.get("SELECT topic_id, reason, at, run_id FROM topic_message WHERE session_id = ? AND message_id = ?", sessionId, messageId) ?? null;
        h.run(
          "INSERT INTO topic_message (session_id, message_id, topic_id, reason, at, run_id) VALUES (?,?,?,?,?,NULL) ON CONFLICT(session_id, message_id) DO UPDATE SET topic_id=excluded.topic_id, reason=excluded.reason, at=excluded.at, run_id=NULL",
          sessionId, messageId, topicId, reason, at,
        );
        if (topicId !== PLAIN) {
          h.run("UPDATE topic SET updated_at = ? WHERE id = ? AND (updated_at IS NULL OR updated_at < ?)", at, topicId, at);
          const t = h.get("SELECT thread_key, done_at, outcome_seen_at FROM topic WHERE id = ?", topicId);
          if (t?.done_at != null && at > t.done_at) h.run("UPDATE topic SET outcome_seen_at = NULL WHERE id = ?", topicId);
          bump(h, t?.thread_key);
        }
        if (prev?.topic_id && prev.topic_id !== topicId) bump(h, keyOfTopic(h, prev.topic_id));
        return prev;
      });
    },
    sourceOfSession: (sessionId) => rd((h) => h.get("SELECT topic_id, run_id FROM topic_source WHERE session_id = ?", sessionId) ?? null),
    sourcesOfTopic: (id) => rd((h) => h.all("SELECT session_id FROM topic_source WHERE topic_id = ? ORDER BY rowid", id).map((r) => r.session_id)),
    deleteSource(sessionId) {
      mutate((h) => {
        const prev = h.get("SELECT topic_id FROM topic_source WHERE session_id = ?", sessionId);
        h.run("DELETE FROM topic_source WHERE session_id = ?", sessionId);
        if (prev) bump(h, keyOfTopic(h, prev.topic_id));
      });
    },

    // ---------- one-pass readers for a whole thread (a page of topics is a handful of queries, never one per topic) ----------
    jobLinksOfThread: (key) => rd((h) => h.all("SELECT j.job_id, j.topic_id, j.at FROM topic_job j JOIN topic t ON t.id = j.topic_id WHERE t.thread_key = ?", key)),
    outcomesOfThread: (key) => rd((h) => h.all("SELECT o.* FROM topic_outcome o JOIN topic t ON t.id = o.topic_id WHERE t.thread_key = ?", key)),
    linksOfThread: (key) => rd((h) => h.all("SELECT l.topic_id, l.kind, l.url, l.label, l.source FROM topic_link l JOIN topic t ON t.id = l.topic_id WHERE t.thread_key = ? ORDER BY l.observed_at, l.url", key)),
    notesOfThread: (key) => rd((h) => h.all("SELECT n.* FROM topic_note n JOIN topic t ON t.id = n.topic_id WHERE t.thread_key = ?", key)),
    holdsOfThread: (key) => rd((h) => h.all("SELECT hd.topic_id, hd.kind, hd.text, hd.at FROM topic_hold hd JOIN topic t ON t.id = hd.topic_id WHERE t.thread_key = ? ORDER BY hd.at", key)),
    sourcesOfThread: (key) => rd((h) => h.all("SELECT s.session_id, s.topic_id FROM topic_source s JOIN topic t ON t.id = s.topic_id WHERE t.thread_key = ? ORDER BY s.rowid", key)),

    // ---------- move journal and undo ----------
    /** Journal a move and mint its one-shot token. `prev` is the exact previous row (or null) and the target's outcome-seen mark. */
    journalMove({ sessionId, messageId, from, to, prev, at = now(), by = "user" }) {
      return mutate((h) => {
        const seq = Number(h.run("INSERT INTO topic_move (session_id, message_id, from_topic, to_topic, at, by) VALUES (?,?,?,?,?,?)", sessionId, messageId, from, to, at, by).lastInsertRowid);
        const token = `undo_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
        h.run("INSERT INTO topic_undo (token, seq, at, used_at, prev) VALUES (?,?,?,NULL,?)", token, seq, at, JSON.stringify({ sessionId, messageId, row: prev?.row ?? null, outcomeSeen: prev?.outcomeSeen ?? null, toTopic: to }));
        h.run("DELETE FROM topic_undo WHERE at < ?", at - 7 * 24 * 3600_000);
        return token;
      });
    },
    undoEntry: (token) => rd((h) => { const r = h.get("SELECT * FROM topic_undo WHERE token = ?", token); return r ? { token: r.token, at: r.at, usedAt: r.used_at ?? null, prev: JSON.parse(r.prev) } : null; }),
    /** Take a move back exactly once: the previous row (or none) comes back, the target's outcome-seen mark too. */
    applyUndo(token, at = now()) {
      return mutate((h) => {
        const r = h.get("SELECT * FROM topic_undo WHERE token = ? AND used_at IS NULL", token);
        if (!r) return false;
        const p = JSON.parse(r.prev);
        // the topic the message is in NOW loses it, also when it moved on since the move being taken back
        const current = h.get("SELECT topic_id FROM topic_message WHERE session_id = ? AND message_id = ?", p.sessionId, p.messageId)?.topic_id;
        if (current) bump(h, keyOfTopic(h, current));
        if (p.row) {
          h.run(
            "INSERT INTO topic_message (session_id, message_id, topic_id, reason, at, run_id) VALUES (?,?,?,?,?,?) ON CONFLICT(session_id, message_id) DO UPDATE SET topic_id=excluded.topic_id, reason=excluded.reason, at=excluded.at, run_id=excluded.run_id",
            p.sessionId, p.messageId, p.row.topic_id, p.row.reason, p.row.at, p.row.run_id ?? null,
          );
          bump(h, keyOfTopic(h, p.row.topic_id));
        } else h.run("DELETE FROM topic_message WHERE session_id = ? AND message_id = ?", p.sessionId, p.messageId);
        if (p.toTopic) {
          if (p.outcomeSeen != null) h.run("UPDATE topic SET outcome_seen_at = ? WHERE id = ?", p.outcomeSeen, p.toTopic);
          bump(h, keyOfTopic(h, p.toTopic));
        }
        h.run("UPDATE topic_undo SET used_at = ? WHERE token = ?", at, token);
        return true;
      });
    },

    // ---------- holds (stage 4a) ----------
    addHold({ topicId, kind, text, sourceRef, at = now() }) {
      mutate((h) => {
        h.run("INSERT INTO topic_hold (topic_id, source_ref, kind, text, at) VALUES (?,?,?,?,?) ON CONFLICT(topic_id, source_ref) DO UPDATE SET kind=excluded.kind, text=excluded.text", topicId, sourceRef, kind, clip(text, 160), at);
        bump(h, keyOfTopic(h, topicId));
      });
    },
    clearHold({ topicId, sourceRef }) {
      mutate((h) => {
        const r = h.run("DELETE FROM topic_hold WHERE topic_id = ? AND source_ref = ?", topicId, sourceRef);
        if (Number(r.changes) > 0) bump(h, keyOfTopic(h, topicId));
      });
    },

    // ---------- cards, suggestions, promotions ----------
    cardsOf: (sessionId) => rd((h) => ({
      suggestions: h.all("SELECT * FROM topic_suggestion WHERE session_id = ?", sessionId),
      promotions: h.all("SELECT * FROM topic_promotion WHERE session_id = ?", sessionId),
      cards: h.all("SELECT * FROM topic_card WHERE session_id = ?", sessionId),
    })),
    addSuggestion({ assistantMessageId, sessionId, userMessageId, topicId, at = now() }) {
      mutate((h) => {
        h.run("INSERT INTO topic_suggestion (assistant_message_id, session_id, user_message_id, topic_id, at) VALUES (?,?,?,?,?) ON CONFLICT(assistant_message_id) DO UPDATE SET topic_id=excluded.topic_id, user_message_id=excluded.user_message_id", assistantMessageId, sessionId, userMessageId ?? null, topicId, at);
        bump(h, keyOfTopic(h, topicId));
      });
    },
    addCard({ assistantMessageId, sessionId, topicId, movedCount = 0, at = now() }) {
      mutate((h) => {
        h.run("INSERT INTO topic_card (assistant_message_id, session_id, topic_id) VALUES (?,?,?) ON CONFLICT(assistant_message_id) DO UPDATE SET topic_id=excluded.topic_id", assistantMessageId, sessionId, topicId);
        if (movedCount > 0) h.run("INSERT INTO topic_promotion (assistant_message_id, session_id, topic_id, moved_count, at) VALUES (?,?,?,?,?) ON CONFLICT(assistant_message_id) DO UPDATE SET topic_id=excluded.topic_id, moved_count=excluded.moved_count", assistantMessageId, sessionId, topicId, movedCount, at);
        bump(h, keyOfTopic(h, topicId));
      });
    },

    // ---------- work: jobs and schedules ----------
    jobTopic: (jobId) => rd((h) => h.get("SELECT topic_id FROM topic_job WHERE job_id = ?", jobId)?.topic_id ?? null),
    jobsOfTopic: (id) => rd((h) => h.all("SELECT job_id, at FROM topic_job WHERE topic_id = ? ORDER BY at, job_id", id)),
    knownJobs: (ids) => rd((h) => { const s = new Set(); for (const id of ids) if (h.get("SELECT 1 AS x FROM topic_job WHERE job_id = ?", id)) s.add(id); return s; }),
    linkJob(jobId, topicId, at = now()) {
      mutate((h) => {
        h.run("INSERT INTO topic_job (job_id, topic_id, at) VALUES (?,?,?) ON CONFLICT(job_id) DO NOTHING", jobId, topicId, at);
        h.run("UPDATE topic SET updated_at = ? WHERE id = ? AND (updated_at IS NULL OR updated_at < ?)", at, topicId, at);
        bump(h, keyOfTopic(h, topicId));
      });
    },
    scheduleTopic: (id) => rd((h) => h.get("SELECT topic_id FROM topic_schedule WHERE schedule_job_id = ?", id)?.topic_id ?? null),
    linkSchedule(scheduleJobId, topicId) {
      mutate((h) => {
        h.run("INSERT INTO topic_schedule (topic_id, schedule_job_id) VALUES (?,?) ON CONFLICT(schedule_job_id) DO NOTHING", topicId, scheduleJobId);
        bump(h, keyOfTopic(h, topicId));
      });
    },
    scheduleIdsOf: (id) => rd((h) => h.all("SELECT schedule_job_id FROM topic_schedule WHERE topic_id = ?", id).map((r) => r.schedule_job_id)),

    // ---------- the post queue (outcome cards) ----------
    /** Begin a post: the message id is minted and stored BEFORE anything is sent. A repeat for the same kind (a later Done) replaces the row. */
    beginPost({ topicId, kind, messageId, at = now() }) {
      wr((h) => h.run("INSERT INTO topic_post (topic_id, kind, message_id, state, attempts, next_at) VALUES (?,?,?,'pending',0,?) ON CONFLICT(topic_id, kind) DO UPDATE SET message_id=excluded.message_id, state='pending', attempts=0, next_at=excluded.next_at", topicId, kind, messageId, at));
    },
    post: (topicId, kind) => rd((h) => h.get("SELECT * FROM topic_post WHERE topic_id = ? AND kind = ?", topicId, kind) ?? null),
    duePosts: (at = now(), limit = 10) => rd((h) => h.all("SELECT * FROM topic_post WHERE state = 'pending' AND next_at <= ? ORDER BY next_at LIMIT ?", at, limit)),
    settlePost({ topicId, kind, state, nextAt = null, attempts }) {
      mutate((h) => {
        h.run("UPDATE topic_post SET state = ?, next_at = ?, attempts = ? WHERE topic_id = ? AND kind = ?", state, nextAt, attempts, topicId, kind);
        if (state === "posted") {
          const p = h.get("SELECT message_id FROM topic_post WHERE topic_id = ? AND kind = ?", topicId, kind);
          if (kind === "outcome" && p) h.run("UPDATE topic_outcome SET posted_message_id = ? WHERE topic_id = ?", p.message_id, topicId);
          bump(h, keyOfTopic(h, topicId));
        }
      });
    },

    // ---------- links ----------
    linksOf: (id) => rd((h) => h.all("SELECT kind, url, label, source FROM topic_link WHERE topic_id = ? ORDER BY observed_at, url", id)),
    replaceLinks(id, source, links, at = now()) {
      mutate((h) => {
        h.run("DELETE FROM topic_link WHERE topic_id = ? AND source = ?", id, source);
        for (const l of links) h.run("INSERT INTO topic_link (topic_id, kind, url, label, source, observed_at) VALUES (?,?,?,?,?,?) ON CONFLICT(topic_id, url) DO NOTHING", id, l.kind, l.url, clip(l.label, 120), source, at);
        bump(h, keyOfTopic(h, id));
      });
    },
    linkCheck: (id) => rd((h) => h.get("SELECT checked_at, final FROM topic_link_check WHERE topic_id = ?", id) ?? null),
    setLinkCheck(id, at, final) {
      wr((h) => h.run("INSERT INTO topic_link_check (topic_id, checked_at, final) VALUES (?,?,?) ON CONFLICT(topic_id) DO UPDATE SET checked_at=excluded.checked_at, final=excluded.final", id, at, final ? 1 : 0));
    },

    // ---------- quiet close budget ----------
    quietToday: (day) => rd((h) => Number(h.get("SELECT n FROM topic_quiet_day WHERE day = ?", day)?.n ?? 0)),
    addQuiet(day) {
      wr((h) => {
        h.run("INSERT INTO topic_quiet_day (day, n) VALUES (?,1) ON CONFLICT(day) DO UPDATE SET n = n + 1", day);
        h.run("DELETE FROM topic_quiet_day WHERE day < date(?, '-14 days')", day);
      });
    },

    // ---------- roles and the apply ledger ----------
    roleSessions: () => rd((h) => h.all("SELECT session_id, project_slug FROM topic_role")),
    replaceRoles(rows, runId) {
      wr((h) => {
        for (const r of rows) h.run("INSERT INTO topic_role (session_id, project_slug, run_id) VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET project_slug=excluded.project_slug, run_id=excluded.run_id", r.sessionId, r.project, runId);
      });
    },
    applied: (runId) => rd((h) => h.get("SELECT at FROM topic_applied WHERE run_id = ?", runId) ?? null),
    markApplied: (runId, at = now()) => wr((h) => h.run("INSERT INTO topic_applied (run_id, at) VALUES (?,?) ON CONFLICT(run_id) DO UPDATE SET at=excluded.at", runId, at)),
    /** Bump the named threads after an apply. */
    touchThreads(keys) {
      mutate((h) => { for (const k of keys) bump(h, k); });
    },
    /** Insert a membership row of the migration's own (never over a row a person wrote). */
    addMigrationRow({ sessionId, messageId, topicId, at, runId }) {
      mutate((h) => {
        const r = h.run("INSERT INTO topic_message (session_id, message_id, topic_id, reason, at, run_id) VALUES (?,?,?,'migration',?,?) ON CONFLICT(session_id, message_id) DO NOTHING", sessionId, messageId, topicId, at, runId);
        if (Number(r.changes) > 0) bump(h, keyOfTopic(h, topicId));
      });
    },
  };
}
