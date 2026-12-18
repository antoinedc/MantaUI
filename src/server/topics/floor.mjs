// floor.mjs — the handoff floor (consolidated work, spec §4): work that starts in a project chat always belongs to a topic. A delegate job (a handoff, an
// agent's own task, a plain background job) made from a turn of the project chat joins the topic its launch named (`topicId`, checked by the lead guard), else
// the topic of earlier work, else the topic of the message that turn answers; a message with no topic gets one (created_by "handoff"), a message already in
// one just gains the work. A recurring schedule never makes a topic: it is linked to the topic its message already has, else it stays with the chat.
// Deterministic: no model.
//
// One exception to "no model": when a hand-off's launching message has no topic and no rule above finds one, ONE cheap check (`joinCheck.mjs`) may place the work in
// an open topic of the same thread that it belongs to. It runs in the background (never inside the sweep's await), at most two at a time, once per launching
// message; every failure is a new topic, as before.
//
// The floor is driven by facts the box already keeps, not by a hook inside the delegate engine: the sweep (and a debounced nudge on `delegate.updated`
// / `schedule.updated`) lists jobs and schedules made in the last day, and a durable link row (`topic_job`, `topic_schedule`) says which ones are done.
import { newTopicId } from "./liveStore.mjs";
import { displayTitle, briefHead } from "../jobTitle.mjs";
import { sha } from "./unitPlan.mjs";
import { isPlaceholderTitle } from "./titles.mjs";
import { buildJoinPrompt, readJoinAnswer, JOIN_MAX_CANDIDATES, JOIN_TIMEOUT_MS } from "./joinCheck.mjs";

const DAY_MS = 24 * 3600_000;
const PER_SWEEP = 10;
const RETITLE_RETRY_MS = 3600_000;
const NO_TOPIC_RETRY_MS = 10 * 60_000;
const FALLBACK_TITLE = "New topic";
/** What `messageForLaunch` answers when the launching turn is a program's (a scheduled prompt, a peer, a webhook): no message of the founder's started this work. */
export const BACKGROUND_TURN = Symbol("background-turn");
/** At most this many join checks run at once, box-wide. */
const JOIN_MAX_IN_FLIGHT = 2;
/** An answer waits in memory this long for the next pass to place the work. */
const JOIN_ANSWER_KEEP_MS = 5 * 60_000;
const HOUR_MS = 3600_000;
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const looksLikeSlug = (s) => /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(String(s ?? "").trim());
/** The first sentence of a text, as a topic title (≤ 80 characters, never a slug). */
export function titleFromText(text, fallback = "New topic") {
  const first = clip(String(text ?? "").split(/(?<=[.!?])\s|\n/)[0], 80);
  return first && !looksLikeSlug(first) ? first : fallback;
}

/** A title that says nothing about the work: OpenCode's / Manta's placeholders ("Untitled task"), a slug, or this file's own last-resort name. */
const isPlaceholder = (t) => isPlaceholderTitle(t) || String(t ?? "").trim().toLowerCase() === FALLBACK_TITLE.toLowerCase();

export function createFloor({ core, d }) {
  const { live } = core;
  /** Jobs and schedules the floor looked at and could not place (not in a project chat): not asked again until the box restarts. */
  const skipped = new Set();
  /** Placeholder topics whose launching message gave no title: when it was last tried (in memory; a restart tries again). */
  const noTitleAt = new Map();
  /** Recurring schedules whose message had no topic: when each was last tried (in memory; a restart tries again). */
  const noTopicAt = new Map();
  let busy = null;
  let nudge = null;
  /** Join checks by launching message (`session|message`): `{ state: "running" }` or `{ state: "done", outcome, at }`. In memory only: a restart asks again, nothing was written. */
  const checks = new Map();
  let checksInFlight = 0;
  /** The launching message of a job that is waiting for its check (so a pass doesn't read the history again). */
  const launchOf = new Map();

  /**
   * The contract's `engine.ensureTopicForWork` (§7).
   * @returns {{ topicId: string|null }}
   */
  function ensureTopicForWork({ sessionId, messageId = null, kind = "delegate", title, jobId = null, scheduleJobId = null, namedTopicId = null, at = core.now(), reason = "handoff" }) {
    const where = core.threadOfSession(sessionId);
    if (!where) return { topicId: null };
    const { thread } = where;
    const ofMessage = messageId ? core.topicOfMessage(sessionId, messageId) : null;
    let topicId = namedTopicId ?? ofMessage;
    // the work was named to a topic: the message it answers joins that topic too, unless it already has one
    if (namedTopicId && messageId && !ofMessage) live.setRow({ sessionId, messageId, topicId: namedTopicId, reason: "handoff", at });
    if (!topicId && where.role === "source") topicId = where.topicId;
    if (!topicId) {
      topicId = messageId ? `top_${sha("floor", thread.key, sessionId, messageId).slice(0, 24)}` : newTopicId();
      const first = titleFromText(title, "");
      const clean = first && !isPlaceholder(first) ? first : FALLBACK_TITLE;
      if (!live.topic(topicId)) live.createTopic({ id: topicId, project: thread.project, threadKey: thread.key, title: clean, createdBy: "handoff", at });
      if (messageId) live.setRow({ sessionId, messageId, topicId, reason, at });
    }
    if (jobId) live.linkJob(jobId, topicId, at, messageId ? { sessionId, messageId } : null);
    if (scheduleJobId) live.linkSchedule(scheduleJobId, topicId);
    return { topicId };
  }

  /**
   * The message the launching turn answers (the parent of the assistant message that made the call): its id when a person typed it, `BACKGROUND_TURN` when it is a
   * message of this session that a program sent, else null (not a user message of that session, or unreadable).
   */
  async function turnMessage({ sessionId, turnMessageId, at }) {
    try {
      const text = (await d.history?.({ op: "texts", sessionId, ids: [turnMessageId], maxChars: 600 }))?.texts?.[turnMessageId];
      if (typeof text !== "string") return null; // not a user message of that session
      const why = (await core.personTest())([{ id: turnMessageId, at, text }]);
      return why.get(turnMessageId) ? BACKGROUND_TURN : turnMessageId;
    } catch (e) {
      core.warnOnce("floor:turn", "[topics] the message a handoff's turn answers couldn't be read:", e?.message ?? e);
      return null;
    }
  }

  /**
   * The human message a launch came from, and the session it lives in: the request the work ran for names both (after a hand-off the message is often in an
   * EARLIER part of the chain than `sessionId`, the session the work was started from; reading it there finds nothing); else the message the launching turn answers;
   * else the newest message a person typed in `sessionId` before the launch. The request's session is used only when it belongs to the same project chat as
   * `sessionId` (a row can't be placed anywhere else); otherwise the message is paired with `sessionId`. A launch made in a turn a PROGRAM started
   * (`BACKGROUND_TURN`) has no such message: no founder message started it, and the request record's source and the newest human message are only guesses (the
   * tracker falls back to the newest human message when the turn is not one), so neither is used.
   * `guessed` (see `sourceOfChild`): the caller did not name the message when the work launched; the intake took "the latest ask", so it can be another ask than
   * the job's own. The floor then never reads it to the join check, places the work through its row, or puts it in the job's topic. A guessed source is used only
   * when no person's message is known to have launched the work (the message the launching turn answers then comes first, and is not a guess).
   * @returns {Promise<{ messageId: string, sessionId: string, guessed?: boolean }|typeof BACKGROUND_TURN|null>}
   */
  async function messageForLaunch({ sessionId, childSessionId, turnMessageId = null, at }) {
    const turn = turnMessageId ? await turnMessage({ sessionId, turnMessageId, at }) : null;
    if (turn === BACKGROUND_TURN) return BACKGROUND_TURN;
    try {
      const fromRequest = childSessionId ? await d.sourceOfChild?.(childSessionId) : null;
      // a guessed source loses to the message the launching turn answers (a person typed it, and the turn is what launched the work): that one is not a guess
      if (fromRequest?.messageId && !(fromRequest.guessed && turn)) {
        const theirs = fromRequest.sessionId && fromRequest.sessionId !== sessionId ? core.threadOfSession(fromRequest.sessionId) : null;
        const sameChat = theirs && theirs.thread.key === core.threadOfSession(sessionId)?.thread.key;
        return { messageId: fromRequest.messageId, sessionId: sameChat ? fromRequest.sessionId : sessionId, ...(fromRequest.guessed ? { guessed: true } : {}) };
      }
    } catch (e) {
      core.warnOnce("floor:request", "[topics] the request record of a launch couldn't be read:", e?.message ?? e);
    }
    if (turn) return { messageId: turn, sessionId };
    try {
      const r = await d.history?.({ op: "humansBefore", sessionId, at, limit: 8, maxChars: 600 });
      const rows = r?.rows ?? [];
      const why = (await core.personTest())([...rows].reverse());
      const id = rows.find((m) => !why.get(m.id))?.id ?? null;
      return id ? { messageId: id, sessionId } : null;
    } catch (e) {
      core.warnOnce("floor:history", "[topics] the message a launch came from couldn't be read:", e?.message ?? e);
      return null;
    }
  }

  /**
   * The title a handoff's topic is given, in this order: the request the work ran for (found through the job's child session), the job's own real title (never
   * "Untitled task" or a slug), the request whose source message is the one that launched the work (matched on the message id alone), then the first sentence of
   * that message. Null when none of them says anything yet (the topic then waits for the job's title: `renamePlaceholders`).
   */
  async function realTitle(j, { sessionId = null, messageId = null } = {}) {
    const pick = (candidate) => {
      const t = titleFromText(candidate, "");
      return t && !isPlaceholder(t) ? t : null;
    };
    let fromRequest = null;
    try {
      fromRequest = j.childSessionID ? await d.requestTitleOfChild?.(j.childSessionID) : null;
    } catch (e) {
      core.warnOnce("floor:request-title", "[topics] the title of a request couldn't be read:", e?.message ?? e);
    }
    const first = pick(fromRequest) ?? pick(displayTitle(j));
    if (first) return first;
    if (messageId) {
      try {
        const byMessage = pick(await d.requestTitleOfMessage?.(messageId));
        if (byMessage) return byMessage;
      } catch (e) {
        core.warnOnce("floor:message-request-title", "[topics] the title of the request a launching message started couldn't be read:", e?.message ?? e);
      }
    }
    if (sessionId && messageId) {
      try {
        const r = await d.history?.({ op: "texts", sessionId, ids: [messageId], maxChars: 300 });
        const t = pick(r?.texts?.[messageId]);
        if (t) return t;
      } catch (e) {
        core.warnOnce("floor:message-title", "[topics] the message a launch came from couldn't be read for a title:", e?.message ?? e);
      }
    }
    return null;
  }

  /**
   * Earlier work of the same thread that this job belongs with, in this order: the job it continues (a follow-up round), a job on the same branch, a job on
   * the same tracker item.
   * (The third rule, the same request record, is the message lookup: a request has one source message and a message has one topic.)
   * @returns {string|null} a topic id
   */
  async function topicOfEarlierWork(j, thread, idx) {
    const inThread = (topicId) => {
      const t = topicId ? live.topic(topicId) : null;
      return t && t.threadKey === thread.key ? t.id : null;
    };
    const seen = new Set();
    for (let id = j.continues; id && !seen.has(id) && seen.size < 20; id = idx.byId.get(id)?.continues ?? null) {
      seen.add(id);
      const t = inThread(live.jobTopic(id));
      if (t) return t;
    }
    if (typeof j.branch === "string" && j.branch) {
      let best = null;
      for (const l of live.jobLinksOfThread(thread.key)) {
        if (idx.byId.get(l.job_id)?.branch !== j.branch) continue;
        if (!best || (l.at ?? 0) > (best.at ?? 0)) best = l;
      }
      if (best) return best.topic_id;
    }
    // the item the launch named (stamped on the job at launch: the tracker's own link to it is written a moment after the job starts)
    if (j.itemRef?.item) {
      try {
        for (const id of (await d.jobsOnItem?.(j.itemRef)) ?? []) {
          if (id === j.id) continue;
          const t = inThread(live.jobTopic(id));
          if (t) return t;
        }
      } catch (e) {
        core.warnOnce("floor:item", "[topics] the tasks on a tracker item couldn't be read:", e?.message ?? e);
      }
    }
    return null;
  }

  /**
   * Topics a handoff made before its job had a real title: give them one as soon as a job of theirs has it. When no job of theirs has one (the box deletes a
   * finished job's record after a while, so its title can never come), the request title and then the first sentence of the message that launched the work
   * name it: the same chain a new handoff topic is titled by. A title a person set is never touched. At most PER_SWEEP a pass.
   */
  async function renamePlaceholders() {
    let renamed = 0;
    const idx = await core.jobIndex();
    for (const thread of live.threads()) {
      for (const topic of live.topicsOfThread(thread.key)) {
        if (renamed >= PER_SWEEP) return renamed;
        if (topic.createdBy !== "handoff" || topic.titleSource !== "handoff" || !isPlaceholder(topic.title)) continue;
        const launch = live.membersOfTopic(topic.id).find((m) => String(m.reason).startsWith("handoff"));
        const via = launch ? { sessionId: launch.session_id, messageId: launch.message_id } : {};
        let title = null;
        for (const { job_id } of live.jobsOfTopic(topic.id)) {
          const j = idx.resolve(job_id);
          title = j ? await realTitle(j, via) : null;
          if (title) break;
        }
        // nothing a job can say: the launching message (retried only now and then, so a topic with nothing to go on costs one history read an hour)
        if (!title && launch && (core.now() - (noTitleAt.get(topic.id) ?? -Infinity) >= RETITLE_RETRY_MS)) {
          title = await realTitle({}, via);
          if (!title) noTitleAt.set(topic.id, core.now());
        }
        if (!title) continue;
        live.setTitle(topic.id, title, "handoff");
        noTitleAt.delete(topic.id);
        renamed++;
      }
    }
    return renamed;
  }

  // ---------- the join check ----------

  // One check per launching message, so every job it started lands together. A guessed message is not their common ask: each job is judged on its own brief, so each has its own check.
  const checkKey = (sessionId, messageId, jobId = null) => (jobId ? `${sessionId}|${messageId}|${jobId}` : `${sessionId}|${messageId}`);
  /** What a job is, in words, for a check whose message is only a guess: the job's own brief (never the project brief the server appends). */
  const briefOf = (j) => clip(briefHead(j.prompt), 600);
  const warnJoin = (cause, e) => core.warnOnce(`join:${cause}:${Math.floor(core.now() / HOUR_MS)}`, `[topics] a hand-off's join check wasn't used (${cause}); a new topic is made:`, e?.message ?? e ?? "");

  /** The open topics of a thread a hand-off could join: not done, newest activity first, at most JOIN_MAX_CANDIDATES. */
  async function joinCandidates(thread) {
    const { list } = await core.summaries(thread);
    return list
      .filter((s) => s.status !== "done")
      .slice(0, JOIN_MAX_CANDIDATES)
      .map((s) => ({ id: s.id, title: s.title, asked: live.note(s.id)?.asked ?? "" }));
  }

  /**
   * Ask the model, in the background, which open topic of the thread (if any) one launching message's work belongs to. Never rejects, never blocks: the answer
   * is kept for the next pass. The outcome is `join` (a candidate id), `new` (the model said so), `none` (no open topic: no call made) or `unchecked` (the
   * check couldn't run or its answer wasn't usable).
   */
  async function startCheck(key, { messageSessionId, messageId, thread, j, guessed = false }) {
    let outcome = { kind: "unchecked" };
    try {
      const candidates = await joinCandidates(thread);
      if (!candidates.length) outcome = { kind: "none" };
      else {
        // What the work is, in words: the launching message, unless the request store only guessed it; then only the job's own brief (never the guessed message).
        let message = guessed ? briefOf(j) : "";
        if (!message && !guessed) {
          try {
            const r = await d.history?.({ op: "texts", sessionId: messageSessionId, ids: [messageId], maxChars: 600 });
            message = String(r?.texts?.[messageId] ?? "");
          } catch (e) {
            warnJoin("the launching message couldn't be read", e);
          }
        }
        if (message) {
          let requestTitle = null;
          try {
            requestTitle = j.childSessionID ? await d.requestTitleOfChild?.(j.childSessionID) : null;
          } catch (e) {
            core.warnOnce("floor:request-title", "[topics] the title of a request couldn't be read:", e?.message ?? e);
          }
          const prompt = buildJoinPrompt({ message, requestTitle, candidates });
          const controller = new AbortController();
          let timer = null;
          try {
            const text = await Promise.race([
              d.joinCheck({ instruction: prompt, sessionId: j.parentSessionID, signal: controller.signal }),
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`no answer within ${(d.joinTimeoutMs ?? JOIN_TIMEOUT_MS) / 1000} s`)), d.joinTimeoutMs ?? JOIN_TIMEOUT_MS);
                timer.unref?.();
              }),
            ]);
            const answer = readJoinAnswer(text, candidates);
            if (answer === null) warnJoin("the answer couldn't be read", String(text ?? "").slice(0, 80));
            else outcome = answer === "new" ? { kind: "new" } : { kind: "join", topicId: answer };
          } catch (e) {
            controller.abort();
            warnJoin(String(e?.message ?? e).slice(0, 60), e);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
      }
    } catch (e) {
      warnJoin("the open topics couldn't be read", e);
    } finally {
      checksInFlight--;
      checks.set(key, { state: "done", outcome, at: core.now() });
    }
    soon(200);
  }

  /**
   * What to do with a hand-off whose launching message no rule has placed: wait for its check, or place it by the outcome. `null` = no check applies (today's
   * placement). Starts a check when none exists and there is room; the job then waits for a later pass.
   * @returns {{ wait: true }|{ outcome: object }|null}
   */
  function joinDecision(j, thread, { sessionId, messageId, guessed = false }) {
    if (typeof d.joinCheck !== "function") return null;
    // A guessed message says nothing about this job, so whether it already has a row says nothing either: the job is judged on its own brief, or not at all.
    if (guessed && !briefOf(j)) return { outcome: { kind: "unchecked" } };
    if (!guessed && live.row(sessionId, messageId)) return null; // the message is in a topic (or was moved out of one on purpose): the existing rules decide
    const key = checkKey(sessionId, messageId, guessed ? j.id : null);
    const c = checks.get(key);
    if (c?.state === "running") return { wait: true };
    if (c) return { outcome: c.outcome };
    if (checksInFlight >= JOIN_MAX_IN_FLIGHT) return { wait: true };
    checksInFlight++;
    checks.set(key, { state: "running" });
    void startCheck(key, { messageSessionId: sessionId, messageId, thread, j, guessed }); // background on purpose: the sweep must not wait for a model
    return { wait: true };
  }
  const pruneChecks = () => {
    for (const [k, c] of checks) if (c.state === "done" && core.now() - c.at > JOIN_ANSWER_KEEP_MS) checks.delete(k);
  };

  const kindOfJob = (j) => (j.startedFrom === "agent-chat" ? "task" : j.agentName || j.specialist === true ? "handoff" : "delegate");

  async function floorJobs() {
    const idx = await core.jobIndex();
    const cutoff = core.now() - DAY_MS;
    const fresh = idx.list.filter((j) => !j.supersededBy && j.parentSessionID && (j.createdAt ?? 0) >= cutoff && !skipped.has(j.id));
    if (!fresh.length) return 0;
    pruneChecks();
    const freshIds = new Set(fresh.map((j) => j.id));
    for (const id of launchOf.keys()) if (!freshIds.has(id)) launchOf.delete(id);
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
      const at = j.createdAt ?? core.now();
      // the topic the launch named (the lead guard checked it was this chat's when the call was made) comes before every other rule
      const named = typeof j.topicId === "string" ? live.follow(j.topicId) : null;
      const namedTopicId = named && live.topic(named)?.threadKey === where.thread.key ? named : null;
      const earlier = where.role === "source" || namedTopicId ? null : await topicOfEarlierWork(j, where.thread, idx);
      if (earlier) {
        live.linkJob(j.id, earlier, at);
        done++;
        continue;
      }
      /** The launching message and the session it lives in (not always the job's parent: see `messageForLaunch`). */
      let launch = null;
      if (where.role !== "source") {
        launch = launchOf.has(j.id) ? launchOf.get(j.id) : await messageForLaunch({ sessionId: j.parentSessionID, childSessionId: j.childSessionID, turnMessageId: j.turnMessageId, at });
      }
      if (launch === BACKGROUND_TURN) {
        // a program's turn started this work (a retry schedule, a peer, a webhook): with no topic named and none continued it belongs to no topic, as a schedule's work does
        if (!namedTopicId) {
          skipped.add(j.id);
          continue;
        }
        launch = null;
      }
      // A guessed launching message is not this job's ask (see `messageForLaunch`): it is never a row, an anchor or a source of the job's topic, so the job is
      // placed without a message: by the topic its own check names, else in a topic of its own.
      const guessed = launch?.guessed === true;
      const messageId = guessed ? null : launch?.messageId ?? null;
      const messageSessionId = guessed ? j.parentSessionID : launch?.sessionId ?? j.parentSessionID;
      let reason = "handoff";
      // the topic the launch named comes before every other rule, the check too
      const decision = launch && !namedTopicId ? joinDecision(j, where.thread, launch) : null;
      if (decision?.wait) {
        launchOf.set(j.id, launch);
        continue;
      }
      launchOf.delete(j.id);
      const outcome = decision?.outcome;
      if (outcome?.kind === "join") {
        // everything the check couldn't know is re-read in the one write: the message (if any), the job, and whether the topic is still open in this thread
        const r = guessed
          ? live.joinJob({ jobId: j.id, topicId: outcome.topicId, threadKey: where.thread.key, at })
          : live.joinWork({ sessionId: messageSessionId, messageId, jobId: j.id, topicId: outcome.topicId, threadKey: where.thread.key, at });
        if (r === "joined" || r === "job-placed") {
          if (r === "joined") done++;
          continue;
        }
      } else if (outcome?.kind === "new") reason = "handoff-new";
      const title = namedTopicId ? null : await realTitle(j, { sessionId: messageSessionId, messageId });
      ensureTopicForWork({ sessionId: messageSessionId, messageId, kind: kindOfJob(j), title, jobId: j.id, namedTopicId, at, reason });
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
      // a schedule never makes a topic: it joins the one its message already has, else it stays with the chat (looked at again after a few minutes, in case the lead names one meanwhile)
      if (core.now() - (noTopicAt.get(j.id) ?? -Infinity) < NO_TOPIC_RETRY_MS) continue;
      const messageId = where.role === "source" ? null : (await messageForLaunch({ sessionId: j.sessionID, childSessionId: null, at: j.createdAt }))?.messageId ?? null;
      const topicId = where.role === "source" ? where.topicId : messageId ? core.topicOfMessage(j.sessionID, messageId) : null;
      if (!topicId) {
        noTopicAt.set(j.id, core.now());
        continue;
      }
      live.linkSchedule(j.id, topicId);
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
        const placed = (await floorJobs()) + (await floorSchedules());
        await renamePlaceholders();
        return placed;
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
