// resort.mjs — the one-time re-sort of a box that applied an older planner's run (consolidated work, the live-feedback re-sort). The planner (migration.mjs)
// makes the new run; this file makes a verified copy of the topic store before anything is written, and then applies the run onto the live store:
// topic by topic, in one transaction per conversation, replacing only the topics nobody has touched.
//
// Writes only to the topic store (`topics/state.sqlite`) and to its copy beside it. It makes no model call, posts nothing, and touches no session, message,
// window, request, job, routine, schedule or handoff record.
//
// What "touched" means (decided per topic, not per conversation): a deliberate act by the founder or Manta on a sorted topic after the first apply: a message
// moved into or out of it, a message the founder sent into it, Manta naming, starting, finishing, promoting or suggesting it, a title that differs from the
// applied plan's. A quiet close by the box, a seen mark and the links the box made by its own rules (a job, a schedule, a hold) are NOT touched: those are
// carried over to the new topic.
import { chmodSync, existsSync, renameSync, rmSync, statSync, statfsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { applyUnitRows, journalWriter, bumpThreads } from "./store.mjs";
import { topicIdOf } from "./unitPlan.mjs";

/** The undo journal of a re-sort is kept this long; after that the copy made before it is the last resort. */
export const JOURNAL_KEEP_MS = 30 * 24 * 3600_000;
const MIB = 1024 * 1024;
/** A copy needs room for the file itself, twice over, and this much more. */
const BACKUP_SLACK_BYTES = 64 * MIB;
const key = (sid, mid) => `${sid}\u0000${mid}`;
const marks = (n) => Array.from({ length: n }, () => "?").join(",");

/**
 * @param {{ store: ReturnType<import("./store.mjs").createTopicStore>, live: ReturnType<import("./liveStore.mjs").createLiveStore>, now?: () => number }} d
 */
export function createResort({ store, live, now = Date.now }) {
  // ---------- the copy ----------

  /**
   * A copy of the store beside it, `state.sqlite.pre-resort-v<version>-<YYYY-MM-DD>`, made with VACUUM INTO and checked table by table against the source
   * before it gets its name. A copy that exists was verified when it was made: it is never overwritten; migrationCopyGc.mjs deletes it once its date is over 60 days old. Returns `{ ok, path }` or
   * `{ ok: false, reason }` (no room, a copy that does not match, any error): the re-sort then does not start.
   */
  async function backup({ toVersion }) {
    const day = new Date(now()).toISOString().slice(0, 10);
    const dest = `${store.path}.pre-resort-v${toVersion}-${day}`;
    if (existsSync(dest)) return { ok: true, path: dest, existed: true };
    const tmp = `${dest}.tmp-${process.pid}`;
    let copy = null;
    try {
      store.ensure();
      live.ensure();
      const size = statSync(store.path).size;
      const fs = statfsSync(dirname(dest));
      const free = Number(fs.bavail) * Number(fs.bsize);
      if (free < size * 2 + BACKUP_SLACK_BYTES) return { ok: false, reason: `not enough disk space for a copy (${Math.round(free / MIB)} MiB free, ${Math.round((size * 2 + BACKUP_SLACK_BYTES) / MIB)} MiB needed)` };
      rmSync(tmp, { force: true });
      // one synchronous stretch: nothing can write between the counts and the copy
      const before = store.countAllTables();
      store.read((h) => h.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`));
      copy = new DatabaseSync(tmp, { readOnly: true });
      const names = Object.keys(before);
      for (const t of names) {
        const n = Number(copy.prepare(`SELECT count(*) AS n FROM "${t}"`).get().n);
        if (n !== before[t]) throw new Error(`the copy has ${n} row(s) in ${t}, the store has ${before[t]}`);
      }
      copy.close();
      copy = null;
      chmodSync(tmp, 0o600);
      renameSync(tmp, dest);
      return { ok: true, path: dest, existed: false };
    } catch (e) {
      try { copy?.close(); } catch { /* the copy is thrown away anyway */ }
      rmSync(tmp, { force: true });
      return { ok: false, reason: String(e?.message ?? e).slice(0, 200) };
    }
  }

  // ---------- one conversation ----------

  /** What is derived from a unit's plan: the job links, the notes, and which of the conversation's sessions leave the sidebar (the same facts `apply.mjs` derives for a first apply). */
  function derive(h, j, { runId, plan, topics, at }) {
    for (const t of topics) {
      for (const w of t.work ?? []) {
        if (!w.jobId || h.get("SELECT 1 AS x FROM topic_job WHERE job_id = ?", w.jobId)) continue;
        j("was", "topic_job", { key: { job_id: w.jobId }, prior: null });
        h.run("INSERT INTO topic_job (job_id, topic_id, at) VALUES (?,?,?)", w.jobId, t.id, w.endedAt ?? t.startedAt ?? at);
      }
      const asked = t.outcome?.asked ? String(t.outcome.asked).replace(/\s+/g, " ").trim().slice(0, 240) : null;
      const where = t.conclusion || t.whereItStood ? String(t.conclusion || t.whereItStood).replace(/\s+/g, " ").trim().slice(0, 600) : null;
      if (!h.get("SELECT 1 AS x FROM topic_note WHERE topic_id = ?", t.id)) {
        j("was", "topic_note", { key: { topic_id: t.id }, prior: null });
        h.run("INSERT INTO topic_note (topic_id, asked, where_it_stood) VALUES (?,?,?)", t.id, asked, where);
      }
    }
    const thread = plan.project ? h.get("SELECT key FROM project_thread WHERE project_slug = ?", plan.project) : null;
    if (thread && plan.disposition === "sorted" && topics.length > 0 && (plan.projects?.length ?? 1) <= 1 && plan.root !== thread.key) {
      for (const sid of plan.sessions ?? []) {
        const prior = h.get("SELECT * FROM topic_role WHERE session_id = ?", sid);
        j("was", "topic_role", { key: { session_id: sid }, prior: prior ? { ...prior } : null });
        h.run("INSERT INTO topic_role (session_id, project_slug, run_id) VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET project_slug=excluded.project_slug, run_id=excluded.run_id", sid, plan.project, runId);
      }
    }
  }


  /**
   * The rows a plain `applyUnitRows` is about to overwrite (a topic, a membership or a source an earlier run made and that the upsert would change) go into the
   * journal with their prior state first, so an undo restores them exactly. This is the backstop for a conversation no older unit could be matched to.
   */
  function journalOverwrites(h, j, plan) {
    for (const t of plan?.topics ?? []) {
      const prior = h.get("SELECT * FROM topic WHERE id = ? AND created_by = 'migration'", t.id);
      if (prior) j("was", "topic", { key: { id: t.id }, prior: { ...prior } });
      for (const m of t.members ?? []) {
        const row = h.get("SELECT * FROM topic_message WHERE session_id = ? AND message_id = ? AND reason = 'migration'", m.sessionId, m.messageId);
        if (row) j("was", "topic_message", { key: { session_id: m.sessionId, message_id: m.messageId }, prior: { ...row } });
      }
      for (const sid of t.sourceSessions ?? []) {
        const row = h.get("SELECT * FROM topic_source WHERE session_id = ? AND run_id IS NOT NULL", sid);
        if (row) j("was", "topic_source", { key: { session_id: sid }, prior: { ...row } });
      }
    }
  }

  /** Is this topic one the founder or Manta did something to after the first apply? (decision 2) */
  function touched(h, topic, planned, firstApplyAt) {
    if (topic.title !== planned.title || (topic.title_source ?? "migration") !== (planned.titleSource ?? "migration")) return "renamed";
    if (Number.isFinite(topic.done_at) && Number.isFinite(firstApplyAt) && topic.done_at > firstApplyAt && topic.done_kind !== "quiet") return "finished";
    if (h.get("SELECT 1 AS x FROM topic_move WHERE from_topic = ? OR to_topic = ? LIMIT 1", topic.id, topic.id)) return "moved";
    if (h.get("SELECT 1 AS x FROM topic_message WHERE topic_id = ? AND reason <> 'migration' LIMIT 1", topic.id)) return "sent into";
    for (const t of ["topic_promotion", "topic_suggestion", "topic_card", "topic_post"]) if (h.get(`SELECT 1 AS x FROM ${t} WHERE topic_id = ? LIMIT 1`, topic.id)) return t.slice(6);
    return null;
  }

  /**
   * Replace one conversation's untouched topics of the older run by the new run's, in ONE transaction (the touched check and every write together: a chip
   * sent meanwhile cannot be lost, it either is seen by the check or waits for the next one).
   * @returns {{ replaced: number, kept: number, dropped: number }}
   */
  function replaceUnit(h, { runId, unitKey, plan, fromRunId, fromPlan, firstApplyAt, at }) {
    const j = journalWriter(h, runId, unitKey);
    const planned = new Map((fromPlan.topics ?? []).map((t) => [t.id, t]));
    const old = [...planned.keys()].length ? h.all(`SELECT * FROM topic WHERE id IN (${marks(planned.size)}) AND created_by = 'migration'`, ...planned.keys()) : [];
    const keptIds = new Set();
    const doomedRows = [];
    for (const t of old) (touched(h, t, planned.get(t.id), firstApplyAt) ? keptIds.add(t.id) : doomedRows.push(t));

    // what the kept topics hold: their rows, and (a whole-conversation topic) every message of its conversation as the old plan saw it
    const taken = new Set();
    if (keptIds.size) for (const r of h.all(`SELECT session_id, message_id FROM topic_message WHERE topic_id IN (${marks(keptIds.size)})`, ...keptIds)) taken.add(key(r.session_id, r.message_id));
    const keptWhole = [...keptIds].map((id) => planned.get(id)).filter((t) => t?.kind === "whole");
    const heldByKeptWhole = (m) => keptWhole.some((t) => (t.sourceSessions ?? []).includes(m.sessionId) && m.at <= (t.lastMessageAt ?? -Infinity));
    const heldElsewhere = (m) => {
      const row = h.get("SELECT reason FROM topic_message WHERE session_id = ? AND message_id = ?", m.sessionId, m.messageId);
      return !!row && row.reason !== "migration"; // a row the founder or Manta wrote (a move to plain chat too) stays as it is
    };

    // the new run's topics, without what the kept ones hold; a topic's id is recomputed from its remaining first message
    const adjusted = [];
    const idMap = new Map(); // the new plan's topic id -> the id it got after the kept topics' messages were taken out
    let dropped = 0;
    const idOfMessage = new Map(); // key(session, message) -> the new topic holding it
    for (const t of plan.topics ?? []) {
      if (t.kind === "whole") {
        const sources = t.sourceSessions ?? [];
        const sameWhole = keptIds.has(t.id) && sources.every((s) => h.get("SELECT 1 AS x FROM topic_source WHERE session_id = ? AND topic_id = ?", s, t.id));
        if (sameWhole) continue;
        const id = keptIds.has(t.id) ? topicIdOf(t.project, plan.root, `${t.firstMessageId}:whole`) : t.id;
        adjusted.push({ ...t, id });
        idMap.set(t.id, id);
        continue;
      }
      const members = (t.members ?? []).filter((m) => !taken.has(key(m.sessionId, m.messageId)) && !heldByKeptWhole(m) && !heldElsewhere(m));
      if (!members.length) {
        dropped++;
        continue;
      }
      const first = members[0];
      const id = first.messageId === t.firstMessageId ? t.id : topicIdOf(t.project, plan.root, first.messageId);
      adjusted.push({ ...t, id, members, firstMessageId: first.messageId, startedAt: first.at ?? t.startedAt, humanMessages: members.length, lastMessageAt: members.at(-1).at ?? t.lastMessageAt });
      idMap.set(t.id, id);
      for (const m of members) idOfMessage.set(key(m.sessionId, m.messageId), id);
    }
    const wholeId = adjusted.find((t) => t.kind === "whole")?.id ?? null;

    // where a replaced topic's id leads: the topic holding its first message, else the nearest topic of the conversation in time
    const keptTopics = [...keptIds].map((id) => ({ id, startedAt: planned.get(id)?.startedAt ?? 0 }));
    const candidates = [...adjusted.map((t) => ({ id: t.id, startedAt: t.startedAt ?? 0 })), ...keptTopics].sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));
    const successorOf = (o) => {
      const p = planned.get(o.id);
      const sid = p?.members?.find((m) => m.messageId === p.firstMessageId)?.sessionId ?? (p?.sourceSessions ?? [])[0] ?? null;
      if (sid && p?.firstMessageId) {
        const k = key(sid, p.firstMessageId);
        if (taken.has(k)) {
          const row = h.get("SELECT topic_id FROM topic_message WHERE session_id = ? AND message_id = ?", sid, p.firstMessageId);
          if (row?.topic_id) return row.topic_id;
        }
        if (idOfMessage.has(k)) return idOfMessage.get(k);
      }
      if (wholeId) return wholeId;
      const at = p?.startedAt ?? o.created_at ?? 0;
      return ([...candidates].reverse().find((c) => c.startedAt <= at) ?? candidates[0])?.id ?? null;
    };
    const target = new Map();
    for (const o of doomedRows) target.set(o.id, successorOf(o));
    // a topic with nowhere to go stays (never a link or a send into nothing)
    for (const o of [...doomedRows]) if (!target.get(o.id)) { keptIds.add(o.id); doomedRows.splice(doomedRows.indexOf(o), 1); }

    // links the box made move to the topic holding the message they came from
    // The new plan already says where each piece of work belongs (the planner's rule: the request that names its message, else the message before it
    // started). A new topic that lost its messages to a kept one hands its work to the topic that now holds the message the work came from.
    const jobTopic = new Map();
    for (const t of plan.topics ?? []) {
      for (const w of t.work ?? []) {
        if (!w.jobId || jobTopic.has(w.jobId)) continue;
        const kept = w.messageId ? h.get("SELECT topic_id FROM topic_message WHERE message_id = ? AND topic_id <> ''", w.messageId)?.topic_id : null;
        const to = idMap.get(t.id) ?? (kept && keptIds.has(kept) ? kept : null);
        if (to) jobTopic.set(w.jobId, to);
      }
    }
    const move = (tbl, keyCol, r, to) => {
      j("was", tbl, { key: { [keyCol]: r[keyCol] }, prior: { ...r } });
      h.run(`UPDATE ${tbl} SET topic_id = ? WHERE ${keyCol} = ?`, to, r[keyCol]);
    };
    const moveHolds = (rows, to) => {
      for (const r of rows) {
        j("row", "topic_hold", { ...r });
        h.run("DELETE FROM topic_hold WHERE topic_id = ? AND source_ref = ?", r.topic_id, r.source_ref);
        if (h.get("SELECT 1 AS x FROM topic_hold WHERE topic_id = ? AND source_ref = ?", to, r.source_ref)) continue;
        h.run("INSERT INTO topic_hold (topic_id, source_ref, kind, text, at) VALUES (?,?,?,?,?)", to, r.source_ref, r.kind, r.text, r.at);
        j("was", "topic_hold", { key: { topic_id: to, source_ref: r.source_ref }, prior: null });
      }
    };
    for (const o of doomedRows) {
      const to = target.get(o.id);
      for (const r of h.all("SELECT * FROM topic_job WHERE topic_id = ?", o.id)) move("topic_job", "job_id", r, jobTopic.get(r.job_id) ?? to);
      for (const r of h.all("SELECT * FROM topic_schedule WHERE topic_id = ?", o.id)) move("topic_schedule", "schedule_job_id", r, to);
      moveHolds(h.all("SELECT * FROM topic_hold WHERE topic_id = ?", o.id), to);
    }

    // the old topics go (their rows are kept in the journal), the id of each leads on
    for (const o of doomedRows) {
      j("row", "topic", { ...o });
      for (const r of h.all("SELECT * FROM topic_message WHERE topic_id = ? AND reason = 'migration'", o.id)) j("row", "topic_message", { ...r });
      for (const r of h.all("SELECT * FROM topic_source WHERE topic_id = ?", o.id)) j("row", "topic_source", { ...r });
      for (const t of ["topic_outcome", "topic_note", "topic_link", "topic_link_check"]) for (const r of h.all(`SELECT * FROM ${t} WHERE topic_id = ?`, o.id)) j("row", t, { ...r });
      h.run("DELETE FROM topic_message WHERE topic_id = ? AND reason = 'migration'", o.id);
      for (const t of ["topic_source", "topic_outcome", "topic_note", "topic_link", "topic_link_check", "topic"]) h.run(`DELETE FROM ${t} WHERE ${t === "topic" ? "id" : "topic_id"} = ?`, o.id);
    }
    // the new topics come in (a topic whose id the old plan also had is simply the new one now)
    journalOverwrites(h, j, { ...plan, topics: adjusted });
    applyUnitRows(h, runId, { ...plan, topics: adjusted }, at);
    for (const o of doomedRows) {
      const to = target.get(o.id);
      if (to && to !== o.id) h.run("INSERT INTO topic_replaced (old_id, new_id, run_id, at) VALUES (?,?,?,?) ON CONFLICT(old_id) DO UPDATE SET new_id=excluded.new_id, run_id=excluded.run_id, at=excluded.at", o.id, to, runId, at);
    }

    derive(h, j, { runId, plan, topics: adjusted, at });
    return { replaced: doomedRows.length, kept: keptIds.size, dropped, plan: { ...plan, topics: adjusted } };
  }

  /**
   * Apply a finished re-sort run onto the box that applied `from`. Each conversation of the new run whose key the old run applied is replaced topic by topic;
   * one the old run did not know is applied as it is; a conversation still waiting for the model writes nothing. A unit already applied is not touched
   * again, so a second call (or a restart in the middle) changes nothing that is done.
   * @returns {{ applied: number, replaced: number, kept: number, failed: { unitKey: string, error: string }[], threadKeys: string[] }}
   */
  function applyRun(run, from) {
    live.ensure();
    const at = now();
    const firstApplyAt = live.applied(from.runId)?.at ?? null;
    const oldUnits = new Map(store.unitsOfRun(from.runId).map((u) => [u.unitKey, u]));
    const swappable = (o) => o?.state === "applied" && o.plan?.kind === "chat" && o.plan.disposition === "sorted" && (o.plan.topics?.length ?? 0) > 0;
    const units = store.unitsOfRun(run.runId, { state: "planned" }).sort((a, b) => (a.plan?.kind === "thread" ? 0 : 1) - (b.plan?.kind === "thread" ? 0 : 1));
    const out = { applied: 0, replaced: 0, kept: 0, failed: [], threadKeys: [] };
    const swapped = new Set(); // older units already replaced in this pass (the map above is a snapshot)
    // the older unit of a conversation: the one with the new unit's key, else (the conversation gained or lost a project, so its key changed) the one applied
    // for the same conversation (the same root), when there is exactly one
    const oldUnitOf = (u) => {
      if (u.plan?.kind !== "chat" || !u.plan.root) return null;
      const same = oldUnits.get(u.unitKey);
      if (same) return swappable(same) && !swapped.has(u.unitKey) ? { unitKey: u.unitKey, ...same } : null;
      const byRoot = [...oldUnits].filter(([k, o]) => o.plan?.kind === "chat" && o.plan.root === u.plan.root && !swapped.has(k));
      return byRoot.length === 1 && swappable(byRoot[0][1]) ? { unitKey: byRoot[0][0], ...byRoot[0][1] } : null;
    };
    for (const u of units) {
      try {
        const old = u.plan?.kind === "chat" && u.plan.disposition === "sorted" && (u.plan.topics?.length ?? 0) > 0 ? oldUnitOf(u) : null;
        const r = store.write((h) => {
          let res = { replaced: 0, kept: 0, plan: u.plan };
          if (old) {
            res = replaceUnit(h, { runId: run.runId, unitKey: u.unitKey, plan: u.plan, fromRunId: from.runId, fromPlan: old.plan, firstApplyAt, at });
            journalWriter(h, run.runId, u.unitKey)("unit", "topic_migration_unit", { run_id: from.runId, unit_key: old.unitKey, state: "applied" });
            h.run("UPDATE topic_migration_unit SET state = 'replaced' WHERE run_id = ? AND unit_key = ?", from.runId, old.unitKey);
          } else {
            const j = journalWriter(h, run.runId, u.unitKey);
            journalOverwrites(h, j, u.plan);
            applyUnitRows(h, run.runId, u.plan, at);
            derive(h, j, { runId: run.runId, plan: u.plan, topics: u.plan?.topics ?? [], at });
          }
          h.run("UPDATE topic_migration_unit SET state = 'applied', error = NULL, plan = ? WHERE run_id = ? AND unit_key = ?", JSON.stringify(res.plan), run.runId, u.unitKey);
          bumpThreads(h);
          return res;
        });
        if (old) swapped.add(old.unitKey);
        out.applied++;
        out.replaced += r.replaced;
        out.kept += r.kept;
      } catch (e) {
        const error = String(e?.message ?? e);
        out.failed.push({ unitKey: u.unitKey, error });
        store.write((h) => h.run("UPDATE topic_migration_unit SET state = 'failed', error = ? WHERE run_id = ? AND unit_key = ?", error, run.runId, u.unitKey));
      }
    }
    store.write((h) => h.run("UPDATE topic_migration SET mode = 'apply' WHERE run_id = ?", run.runId));
    return out;
  }

  return { backup, applyRun, touched, pruneJournal: () => store.pruneResortJournal({ keepMs: JOURNAL_KEEP_MS, at: now() }) };
}
