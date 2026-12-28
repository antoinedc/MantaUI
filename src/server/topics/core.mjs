// core.mjs — what every part of the live topics engine shares (consolidated work, stage 3a): which thread a session belongs to, the facts a topic's
// status is computed from, and the `TopicSummary` of the contract (§2). Status is NEVER stored: it is computed on read from facts the box already holds
// in memory or in shared snapshots (running set, pending asks, the jobs snapshot, holds, `done_at`, the newest member message). No OpenCode history
// is read here.
import { displayTitle } from "../jobTitle.mjs";
import { jobModelOf } from "../jobModel.mjs";
import { isOlder, topicStatus } from "./status.mjs";
import { workOutcome } from "./unitPlan.mjs";
import { decisionQuestionsOf, isOpenDecision } from "../openDecision.mjs";
import { PLAIN } from "./liveStore.mjs";
import { createBackgroundClassifier, scheduledTexts } from "./background.mjs";

const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
/** A waiting line is one plain line of at most this many characters (contract §2). */
const LINE_MAX = 160;
/** The first line of a task's error, as one short clause. */
const firstLine = (s) => clip(String(s ?? "").split("\n").find((l) => l.trim() !== "") ?? "", 100);
const noDefaultTest = (job) => isOpenDecision(job, new Set());
const CREATED_BY = new Set(["manta", "handoff", "promotion", "user", "migration"]);
const WORKING_JOB = new Set(["running", "paused", "queued", "pending"]);
const UNDELIVERED = new Set(["pending", "deferred", "not-needed", "withheld"]);
export const MAX_WORK = 20;

/** A short phrase for what a topic waits on, when nothing more specific was recorded. */
export const WAITING_TEXT = Object.freeze({
  question: "A question is waiting on you",
  permission: "A request is waiting on you",
  tracker: "Something is waiting on you",
  ask: "A background check needs you",
  failed: "The last piece of work didn't finish",
});

/** `"<title>" needs your decision: <question>` / `… didn't finish: <error>` / `… never started — nothing ran` / `… was stopped`: the task the topic waits on, and what it needs. */
export function endedWorkText(job, isDecision) {
  const name = `"${clip(displayTitle(job), 70)}"`;
  const line = (rest) => clip(`${name} ${rest}`, LINE_MAX);
  if (isDecision) return line(`needs your decision: ${clip(decisionQuestionsOf(job)[0]?.question, 100)}`);
  if (job.endReason === "never-started") return line("never started — nothing ran");
  if (job.status === "stopped") return line("was stopped");
  const why = firstLine(job.error);
  return line(why ? `didn't finish: ${why}` : "didn't finish");
}
const taskAskText = (job, kind) => clip(`"${clip(displayTitle(job), 70)}" ${kind === "permission" ? "needs your OK" : "is asking you something"}`, LINE_MAX);

/**
 * @param {object} d  see engine.mjs for the dependency list
 */
export function createCore(d) {
  const now = d.now ?? Date.now;
  const live = d.live;
  const warned = new Set();
  const warnOnce = (key, ...a) => {
    if (warned.has(key)) return;
    warned.add(key);
    (d.log ?? console.warn)(...a);
  };
  /** What the box saw each session's person send last: the turn that follows answers that message, so the running turn / open question belongs to its topic. */
  const lastSend = new Map();

  /**
   * The founder test, THE one rule (`createBackgroundClassifier` over `originVerdict`, background.mjs), built with the same facts the migration reads: the origin
   * records, the slash commands a person ran, when recording began, and the scheduled prompts. Used by the floor and the apply; never a second rule.
   * @returns {Promise<(messages: { id: string, at?: number, text: string }[]) => Map<string, string|null>>}
   */
  async function personTest() {
    let coverageStart = null;
    let scheduled = new Set();
    try {
      coverageStart = (await d.coverageStart?.()) ?? null;
    } catch (e) {
      warnOnce("coverage", "[topics] when prompt origins began couldn't be read:", e?.message ?? e);
    }
    try {
      scheduled = scheduledTexts((await d.loadScheduleJobs?.()) ?? []);
    } catch (e) {
      warnOnce("scheduled", "[topics] the scheduled prompts couldn't be read for the founder test:", e?.message ?? e);
    }
    return createBackgroundClassifier({ originOf: d.originOf ?? (() => null), commandOf: d.commandOf ?? (() => null), coverageStart, scheduled });
  }

  // ---------- threads and lineages ----------

  const chainOf = (sid) => [...new Set([sid, ...(d.handoff?.chainOf?.(sid) ?? [])])];
  /** The newest session of a handoff chain that starts at `sid`. */
  function endOfChain(sid) {
    let at = sid;
    for (let i = 0; i < 50; i++) {
      const next = d.handoff?.successorOf?.(at) ?? null;
      if (!next || next === at) break;
      at = next;
    }
    return at;
  }
  /** The oldest session of the chain `sid` belongs to. */
  function rootOfChain(sid) {
    const members = chainOf(sid);
    if (members.length <= 1) return sid;
    const hasPred = new Set(members.map((m) => d.handoff?.successorOf?.(m)).filter((x) => x && members.includes(x)));
    return members.filter((m) => !hasPred.has(m)).sort()[0] ?? sid;
  }
  const effectiveLive = (t) => endOfChain(t.liveSessionId);
  /** The project chat as a conversation: where it started (the key, until the person moves the project chat to another chat), its live session and every part of both handoff chains. */
  const chatOf = (t) => new Set([...chainOf(t.rootSessionId ?? t.key), ...chainOf(effectiveLive(t))]);
  /** Every session the thread's topics can be opened from: the project chat, plus the chat they are stored under (an earlier project chat keeps opening them). */
  const lineageOf = (t) => new Set([...chainOf(t.key), ...chatOf(t)]);

  /**
   * Where a session sits: in a project chat's lineage, or as the history of one of its topics. Null = the box can't place it (`supported:false`).
   * @returns {{ thread: object, role: "lineage"|"source", topicId: string|null }|null}
   */
  function threadOfSession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const threads = live.threads();
    for (const thread of threads) if (lineageOf(thread).has(sessionId)) return { thread, role: "lineage", topicId: null };
    const src = live.sourceOfSession(sessionId);
    if (src) {
      const topic = live.topic(src.topic_id);
      const thread = topic && threads.find((t) => t.key === topic.threadKey);
      if (thread) return { thread, role: "source", topicId: topic.id };
    }
    return null;
  }

  const noteSend = (sessionId, topicId, at = now()) => {
    lastSend.set(sessionId, { at, topicId: topicId || null });
    if (lastSend.size > 500) lastSend.delete(lastSend.keys().next().value);
  };

  /** The topic, if any, of a message: its own row (an empty one says plain chat), else the topic the whole session is the history of. */
  function topicOfMessage(sessionId, messageId) {
    if (!sessionId || !messageId) return null;
    const row = live.row(sessionId, messageId);
    if (row) return row.topic_id === PLAIN ? null : row.topic_id;
    const where = threadOfSession(sessionId);
    return where?.role === "source" ? where.topicId : null;
  }

  // ---------- facts ----------

  let jobsWarned = false;
  async function jobIndex() {
    let list = [];
    try {
      list = (await d.loadJobs?.()) ?? [];
      jobsWarned = false;
    } catch (e) {
      if (!jobsWarned) (d.log ?? console.warn)("[topics] the jobs couldn't be read:", e?.message ?? e);
      jobsWarned = true;
    }
    const byId = new Map(list.filter((j) => j && typeof j === "object" && j.id).map((j) => [j.id, j]));
    /** A job id as the record that stands for it now (a follow-up round supersedes the earlier one). */
    const resolve = (id) => {
      let j = byId.get(id);
      for (let i = 0; j?.supersededBy && i < 20; i++) j = byId.get(j.supersededBy) ?? j;
      return j ?? null;
    };
    return { byId, list, resolve };
  }

  const isWorking = (j) => WORKING_JOB.has(j.status);
  const toWork = (j) => ({
    key: j.id,
    sessionId: j.childSessionID ?? null,
    title: displayTitle(j),
    agent: j.agentName ?? null,
    model: jobModelOf(j),
    state: ["running", "paused", "queued", "done", "failed", "stopped"].includes(j.status) ? j.status : j.status === "pending" ? "queued" : "done",
    startedAt: Number.isFinite(j.startedAt) ? j.startedAt : Number.isFinite(j.createdAt) ? j.createdAt : null,
    endedAt: Number.isFinite(j.finishedAt) ? j.finishedAt : null,
    resultMessageId: j.completionMessageId && j.completionDelivery && !UNDELIVERED.has(j.completionDelivery) ? j.completionMessageId : null,
  });

  /** Each thread's stored part of the facts, kept until its revision changes (or another process writes the store). */
  const keptStored = new Map(); // thread key → { stamp, part }
  function storedFacts(key, liveSid) {
    // (read before the rows: a write that lands meanwhile leaves the stamp behind, so the next call reads again)
    const stamp = `${live.revisionOf(key)}|${live.dataVersion()}|${liveSid}`;
    const hit = keptStored.get(key);
    if (hit?.stamp === stamp) return hit.part;
    const stats = new Map(live.statsOfThread(key).map((r) => [r.id, { n: Number(r.n), newest: r.newest ?? 0 }]));
    const group = (rows, f = (r) => r.topic_id) => {
      const m = new Map();
      for (const r of rows) {
        const k = f(r);
        const list = m.get(k);
        if (list) list.push(r);
        else m.set(k, [r]);
      }
      return m;
    };
    const sessionRows = live.rowsOfSession(liveSid);
    const anchors = new Map();
    for (const r of [...sessionRows].sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || (a.message_id < b.message_id ? -1 : 1))) if (r.topic_id !== PLAIN && !anchors.has(r.topic_id)) anchors.set(r.topic_id, r.message_id);
    const part = {
      stats, anchors,
      newestRow: [...sessionRows].filter((r) => r.topic_id !== PLAIN).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0] ?? null,
      topics: live.topicsOfThread(key),
      jobLinks: group(live.jobLinksOfThread(key)),
      holds: group(live.holdsOfThread(key)),
      outcomes: new Map(live.outcomesOfThread(key).map((o) => [o.topic_id, o])),
      links: group(live.linksOfThread(key)),
      notes: new Map(live.notesOfThread(key).map((n) => [n.topic_id, n])),
      sources: new Map(live.sourcesOfThread(key).reverse().map((s) => [s.topic_id, s.session_id])),
    };
    keptStored.set(key, { stamp, part });
    return part;
  }

  /**
   * Everything the summaries of one thread are built from, read once. The running/asking state may be a second or two old (`d.liveFacts` is shared);
   * a caller that acts on it (closing a topic, posting a card) passes `fresh` and gets it read now (`d.liveFactsFresh`).
   */
  async function threadFacts(thread, { fresh = false } = {}) {
    const read = (fresh ? d.liveFactsFresh : null) ?? d.liveFacts;
    const [jobs, lf] = [await jobIndex(), read?.() ?? { running: new Set(), asks: new Map() }];
    // THE rule Needs you uses for "a finished task waits on you for a decision"; a task that ended blocked without asking anything is an ordinary end
    let isDecision = noDefaultTest;
    try {
      isDecision = (await d.openDecision?.()) ?? noDefaultTest;
    } catch (e) {
      warnOnce("openDecision", "[topics] which tasks wait on a decision couldn't be read; using the rule without the tasks marked Done:", e?.message ?? e);
    }
    const liveSid = effectiveLive(thread);
    const { newestRow, ...stored } = storedFacts(thread.key, liveSid);
    // the turn running in the project chat belongs to the topic of the message the person sent last
    const sent = lastSend.get(liveSid);
    const attributed = sent ? sent.topicId : newestRow?.topic_id ?? null;
    return { thread, liveSid, jobs, lf, isDecision, attributed, ...stored };
  }

  function summarize(topic, f) {
    const links = f.jobLinks.get(topic.id) ?? [];
    const jobs = links.map((l) => f.jobs.resolve(l.job_id)).filter(Boolean);
    const uniq = [...new Map(jobs.map((j) => [j.id, j])).values()];
    const working = uniq.filter(isWorking);
    const ended = uniq.filter((j) => !working.includes(j) && Number.isFinite(j.finishedAt)).sort((a, b) => b.finishedAt - a.finishedAt);
    const lastJob = ended[0] ?? null;
    const lastWork = lastJob ? { outcome: workOutcome({ status: lastJob.status, blocked: f.isDecision(lastJob) }), endedAt: lastJob.finishedAt } : null;
    const holds = f.holds.get(topic.id) ?? [];
    const asking = [...uniq.map((j) => j.childSessionID), ...(f.attributed === topic.id ? [f.liveSid] : [])].filter((sid) => sid && f.lf.asks.has(sid));
    const stat = f.stats.get(topic.id);
    const newestMessageAt = Math.max(stat?.newest ?? 0, ...links.map((l) => l.at ?? 0), 0) || null;
    const liveCard = d.liveCards?.running?.(topic.id) === true;
    const status = topicStatus(
      { openAsks: asking.length, holds: holds.length, lastWork, seenAt: f.thread.lastSeenAt, runningWork: working.length, turnRunning: f.attributed === topic.id && f.lf.running.has(f.liveSid), liveCard, doneAt: topic.doneAt, newestMessageAt },
      now(),
    );
    let waiting = null;
    if (status === "waiting") {
      if (asking.length) {
        const kind = f.lf.asks.get(asking[0]) === "permission" ? "permission" : "question";
        const asker = uniq.find((j) => j.childSessionID === asking[0]); // a task's own session asks: name the task
        waiting = { kind, sessionId: asking[0], text: asker ? taskAskText(asker, kind) : WAITING_TEXT[kind], ...(asker ? { workKey: asker.id } : {}) };
      } else if (holds.length) {
        const h = holds[0];
        const kind = h.kind === "ask" ? "ask" : "tracker";
        waiting = { kind, text: clip(h.text, 160) || WAITING_TEXT[kind] };
      } else {
        const decision = lastJob ? f.isDecision(lastJob) : false; // an open decision question: the only `failed` the person can answer
        waiting = { kind: "failed", text: lastJob ? endedWorkText(lastJob, decision) : WAITING_TEXT.failed, ...(lastJob ? { workKey: lastJob.id } : {}), ...(decision ? { decision: true } : {}) };
      }
    }
    const done = status === "done";
    const out = done ? f.outcomes.get(topic.id) : null;
    const note = f.notes.get(topic.id);
    const sourceSid = f.sources.get(topic.id) ?? null;
    const work = [...uniq.map(toWork)]
      .sort((a, b) => Number(b.state === "running" || b.state === "paused" || b.state === "queued") - Number(a.state === "running" || a.state === "paused" || a.state === "queued") || (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0))
      .slice(0, MAX_WORK);
    return {
      id: topic.id,
      title: topic.title,
      status,
      older: done && isOlder(topic, now()),
      doneKind: done ? topic.doneKind : null,
      createdAt: topic.createdAt,
      updatedAt: Math.max(topic.updatedAt, newestMessageAt ?? 0),
      doneAt: done ? topic.doneAt : null,
      createdBy: CREATED_BY.has(topic.createdBy) ? topic.createdBy : "manta",
      anchorMessageId: f.anchors.get(topic.id) ?? null,
      source: sourceSid ? { sessionId: sourceSid, title: d.sessionTitle?.(sourceSid) || "an earlier conversation" } : null,
      startedFrom: topic.startedFrom,
      waiting,
      work,
      messageCount: stat?.n ?? 0,
      outcome: out
        ? {
            asked: out.asked ?? note?.asked ?? topic.title,
            conclusion: out.conclusion ?? "",
            startedAt: out.started_at ?? topic.createdAt,
            endedAt: out.ended_at ?? topic.doneAt,
            links: (f.links.get(topic.id) ?? []).map((l) => ({ kind: l.kind, url: l.url, label: l.label ?? l.url, source: l.source })),
            messageId: out.posted_message_id ?? null,
          }
        : null,
      liveCardIds: d.liveCards?.ids?.(topic.id) ?? [],
    };
  }

  /** The summaries of a thread's topics, newest first. */
  async function summaries(thread, opts) {
    const f = await threadFacts(thread, opts);
    return { facts: f, list: f.topics.map((t) => summarize(t, f)).sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1)) };
  }

  return { now, live, personTest, chainOf, endOfChain, rootOfChain, effectiveLive, chatOf, lineageOf, threadOfSession, noteSend, lastSend, topicOfMessage, jobIndex, threadFacts, summarize, summaries, warnOnce, isWorking };
}
