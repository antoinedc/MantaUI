// floor.mjs — the handoff floor (consolidated work, spec §4): work that starts in a project chat always belongs to a topic. A delegate job (a handoff, an
// agent's own task, a plain background job) and a recurring schedule made from a turn of the project chat get the topic of the message that turn answers;
// a message with no topic gets one (created_by "handoff"), a message already in one just gains the work. Deterministic: no model.
//
// The floor is driven by facts the box already keeps, not by a hook inside the delegate engine: the sweep (and a debounced nudge on `delegate.updated`
// / `schedule.updated`) lists jobs and schedules made in the last day, and a durable link row (`topic_job`, `topic_schedule`) says which ones are done.
import { createBackgroundClassifier } from "./background.mjs";
import { newTopicId } from "./liveStore.mjs";
import { displayTitle } from "../jobTitle.mjs";
import { sha } from "./unitPlan.mjs";

const DAY_MS = 24 * 3600_000;
const PER_SWEEP = 10;
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const looksLikeSlug = (s) => /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(String(s ?? "").trim());
/** The first sentence of a text, as a topic title (≤ 80 characters, never a slug). */
export function titleFromText(text, fallback = "New topic") {
  const first = clip(String(text ?? "").split(/(?<=[.!?])\s|\n/)[0], 80);
  return first && !looksLikeSlug(first) ? first : fallback;
}

export function createFloor({ core, d }) {
  const { live } = core;
  /** Jobs and schedules the floor looked at and could not place (not in a project chat): not asked again until the box restarts. */
  const skipped = new Set();
  let busy = null;
  let nudge = null;

  /**
   * The contract's `engine.ensureTopicForWork` (§7).
   * @returns {{ topicId: string|null }}
   */
  function ensureTopicForWork({ sessionId, messageId = null, kind = "delegate", title, jobId = null, scheduleJobId = null, at = core.now() }) {
    const where = core.threadOfSession(sessionId);
    if (!where) return { topicId: null };
    const { thread } = where;
    let topicId = messageId ? core.topicOfMessage(sessionId, messageId) : null;
    if (!topicId && where.role === "source") topicId = where.topicId;
    if (!topicId) {
      topicId = messageId ? `top_${sha("floor", thread.key, sessionId, messageId).slice(0, 24)}` : newTopicId();
      const clean = title && !looksLikeSlug(title) ? titleFromText(title) : "New topic";
      if (!live.topic(topicId)) live.createTopic({ id: topicId, project: thread.project, threadKey: thread.key, title: clean, createdBy: "handoff", at });
      if (messageId) live.setRow({ sessionId, messageId, topicId, reason: "handoff", at });
    }
    if (jobId) live.linkJob(jobId, topicId, at);
    if (scheduleJobId) live.linkSchedule(scheduleJobId, topicId);
    return { topicId };
  }

  /** The human message a launch came from: the request the work ran for names it; else the newest message a person typed before the launch. */
  async function messageForLaunch({ sessionId, childSessionId, at }) {
    try {
      const fromRequest = childSessionId ? await d.sourceMessageOfChild?.(childSessionId) : null;
      if (fromRequest) return fromRequest;
    } catch (e) {
      core.warnOnce("floor:request", "[topics] the request record of a launch couldn't be read:", e?.message ?? e);
    }
    try {
      const r = await d.history?.({ op: "humansBefore", sessionId, at, limit: 8, maxChars: 600 });
      const rows = r?.rows ?? [];
      const why = createBackgroundClassifier({ originOf: d.originOf ?? (() => null) })([...rows].reverse());
      return rows.find((m) => !why.get(m.id))?.id ?? null;
    } catch (e) {
      core.warnOnce("floor:history", "[topics] the message a launch came from couldn't be read:", e?.message ?? e);
      return null;
    }
  }

  const kindOfJob = (j) => (j.startedFrom === "agent-chat" ? "task" : j.agentName || j.specialist === true ? "handoff" : "delegate");

  async function floorJobs() {
    const idx = await core.jobIndex();
    const cutoff = core.now() - DAY_MS;
    const fresh = idx.list.filter((j) => !j.supersededBy && j.parentSessionID && (j.createdAt ?? 0) >= cutoff && !skipped.has(j.id));
    if (!fresh.length) return 0;
    const known = live.knownJobs(fresh.map((j) => j.id));
    let done = 0;
    for (const j of fresh) {
      if (known.has(j.id)) continue;
      if (done >= PER_SWEEP) break;
      const where = core.threadOfSession(j.parentSessionID);
      if (!where) {
        skipped.add(j.id);
        continue;
      }
      const messageId = where.role === "source" ? null : await messageForLaunch({ sessionId: j.parentSessionID, childSessionId: j.childSessionID, at: j.createdAt ?? core.now() });
      ensureTopicForWork({ sessionId: j.parentSessionID, messageId, kind: kindOfJob(j), title: displayTitle(j), jobId: j.id, at: j.createdAt ?? core.now() });
      done++;
    }
    return done;
  }

  async function floorSchedules() {
    let jobs = [];
    try {
      jobs = (await d.loadScheduleJobs?.()) ?? [];
    } catch (e) {
      core.warnOnce("floor:schedules", "[topics] the scheduled prompts couldn't be read:", e?.message ?? e);
      return 0;
    }
    const cutoff = core.now() - DAY_MS;
    let done = 0;
    for (const j of jobs) {
      if (!j?.recurring || j.kind === "notify" || typeof j.sessionID !== "string" || (j.createdAt ?? 0) < cutoff || skipped.has(`sch:${j.id}`)) continue;
      if (live.scheduleTopic(j.id)) continue;
      if (done >= PER_SWEEP) break;
      const where = core.threadOfSession(j.sessionID);
      if (!where) {
        skipped.add(`sch:${j.id}`);
        continue;
      }
      const messageId = where.role === "source" ? null : await messageForLaunch({ sessionId: j.sessionID, childSessionId: null, at: j.createdAt });
      ensureTopicForWork({ sessionId: j.sessionID, messageId, kind: "schedule", title: titleFromText(j.label || j.prompt), scheduleJobId: j.id, at: j.createdAt });
      done++;
    }
    return done;
  }

  /** One pass over the last day's jobs and schedules. Never throws; never overlaps itself. */
  function sweep() {
    if (busy) return busy;
    busy = (async () => {
      await null; // the guard is set before this body can finish
      try {
        if (!live.threads().length) return 0;
        return (await floorJobs()) + (await floorSchedules());
      } catch (e) {
        core.warnOnce(`floor:${e?.message}`, "[topics] work couldn't be placed in topics:", e?.message ?? e);
        return 0;
      } finally {
        busy = null;
      }
    })();
    return busy;
  }
  /** A job or schedule event: look again in a moment (one pass however many events arrive). */
  function soon(ms = 1500) {
    if (nudge) return;
    nudge = setTimeout(() => {
      nudge = null;
      void sweep();
    }, ms);
    nudge.unref?.();
  }
  const stop = () => {
    if (nudge) clearTimeout(nudge);
    nudge = null;
  };

  return { ensureTopicForWork, sweep, soon, stop, messageForLaunch };
}
