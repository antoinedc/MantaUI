// engine.mjs — the live topics engine (consolidated work, stage 3a). Topics are live: the box records which topic each message belongs to, answers the
// `topics:*` channels, makes a topic when work starts with none (the floor), posts outcome cards, finds PR links, closes quiet topics and applies the
// migration on update. The interface Manta's tools (3c) and background routing (4a) code against is `stage-3-4-contract.md` §7/§7a.
//
// Facts, not workflow: a topic's status is computed on read (core.mjs); nothing here stores a status word.
//
// Every dependency is injected (see `createTopicsEngine` in wiring.mjs for the real ones); nothing here touches OpenCode, tmux or the network by itself.
import { createLiveStore, PLAIN } from "./liveStore.mjs";
import { createCore } from "./core.mjs";
import { createFloor } from "./floor.mjs";
import { createLinks } from "./links.mjs";
import { createOutcome } from "./outcome.mjs";
import { createApply } from "./apply.mjs";
import { createLead } from "./lead.mjs";

export const BAD_TOPIC_SENTENCE = "That topic isn't in this chat any more";
export const NOT_UNDOABLE_SENTENCE = "This move can't be undone any more";
export const UNDO_WINDOW_MS = 24 * 3600_000;
const THREAD_CACHE_MS = 1500;
const HINT_EVERY_MS = 1000;
const SINCE_CACHE_MS = 30_000;
const LIVE_DEBOUNCE_MS = 800;

/** An error whose message is safe to show a person (class-1 routes put it on screen). */
export class TopicsError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "TopicsError";
    this.rpcStatus = status;
    this.safe = true;
  }
}

/**
 * @param {object} d
 * @param {ReturnType<import("./store.mjs").createTopicStore>} d.store
 * @param {() => number} [d.now]
 * @param {{ chainOf: (sid: string) => string[], successorOf: (sid: string) => string|null }} [d.handoff]
 * @param {() => Promise<object[]>} [d.loadJobs]            the delegate job snapshot (shared, frozen)
 * @param {() => Promise<(job: object) => boolean>} [d.openDecision]   the one "a finished task waits on you for a decision" test, bound to the tasks marked Done (`openDecision.mjs`); absent = the same rule with none marked
 * @param {() => Promise<object[]>} [d.loadScheduleJobs]
 * @param {() => { running: Set<string>, asks: Map<string, string> }} [d.liveFactsFresh]   the same, read now (the cached `liveFacts` may be a few seconds old): what posting a card and closing a topic read
 * @param {() => { running: Set<string>, asks: Map<string, string> }} [d.liveFacts]   running sessions; pending asks (session → "question" | "permission")
 * @param {(sessionId: string) => Promise<{ slug: string }|null>} [d.projectOfSession]   a led chat of a registered project (the first-send and project-chat rule); `undefined` = the box doesn't list the chat yet
 * @param {() => Promise<unknown>|unknown} [d.onMainChanged]   a project chat moved to another chat: the session list reads it again
 * @param {(sessionId: string) => { home_session: string }|null} [d.lineOf]   the line whose side chat this is (its working conversation through handoffs, or a chat made by clearing it), ended lines included; throws when that can't be told
 * @param {(sessionId: string) => Promise<string|null|undefined>} [d.projectOfMain]   the project of an existing conversation a project chat can go back to; null = none or gone, undefined = couldn't be read
 * @param {(slug: string) => string|null} [d.projectName]
 * @param {(sessionId: string) => string|null} [d.sessionTitle]
 * @param {(sessionId: string, messageId: string) => Promise<boolean>} [d.isUserMessage]
 * @param {(args: object) => Promise<any>} [d.history]        the bounded `topicHistory` db task
 * @param {(sessionId: string) => Promise<{ complete: boolean, sessions: Record<string, object[]> }>} [d.messagesOf]
 * @param {(messageId: string) => { origin?: string }|null} [d.originOf]
 * @param {(messageId: string) => object|null} [d.commandOf]  the slash command record of a message a person ran (the founder test's)
 * @param {() => number|null|Promise<number|null>} [d.coverageStart]  when the box began recording who sent each prompt (the founder test's)
 * @param {(sessionId: string, body: object) => Promise<unknown>} [d.postSynthetic]
 * @param {(a: { cwd: string, branch: string }) => Promise<object>} [d.forgePulls]
 * @param {(childSessionId: string) => Promise<string|null>|string|null} [d.sourceMessageOfChild]
 * @param {(childSessionId: string) => Promise<string|null>|string|null} [d.requestTitleOfChild]
 * @param {(messageId: string) => Promise<string|null>|string|null} [d.requestTitleOfMessage]   the title of the request whose source message this is (by message id alone)
 * @param {(a: { title: string, input: string, sessionId: string|null }) => Promise<string>} [d.writer]
 * @param {{ running?: (topicId: string) => boolean, ids?: (topicId: string) => string[] }} [d.liveCards]
 * @param {(evt: object) => void} [d.publish]
 */
export function createTopicsLive(d) {
  const now = d.now ?? Date.now;
  const publish = d.publish ?? (() => {});
  const log = d.log ?? console.warn;
  const timers = new Map();
  const lastHint = new Map();
  let core;

  // ---------- the coalesced hint (contract §4): at most one per second per thread ----------
  function hintSessions(key) {
    const thread = live.threadByKey(key);
    if (!thread) return [];
    return [...new Set([...core.lineageOf(thread), ...live.sourcesOfThread(key).map((s) => s.session_id)])];
  }
  function sendHint(key) {
    lastHint.set(key, now());
    try {
      const sessionIds = hintSessions(key);
      if (sessionIds.length) publish({ kind: "topics.updated", payload: { sessionIds } });
    } catch (e) {
      log("[topics] a change couldn't be announced:", e?.message ?? e);
    }
  }
  function hint(keys) {
    for (const key of keys) {
      if (timers.has(key)) continue;
      const wait = Math.max(0, (lastHint.get(key) ?? -Infinity) + (d.hintEveryMs ?? HINT_EVERY_MS) - now());
      const t = setTimeout(() => {
        timers.delete(key);
        sendHint(key);
      }, wait);
      t.unref?.();
      timers.set(key, t);
    }
  }

  const live = d.live ?? createLiveStore({ store: d.store, now, onChange: hint });
  core = createCore({ ...d, live });
  const links = createLinks({ core, d });
  const outcome = createOutcome({ core, d, links });
  const floor = createFloor({ core, d });
  /** What each project chat's topics are doing, as the live check (`checkLive`) last read it: thread key → { waiting, inProgress }. The sidebar's dot reads it. */
  const threadStatus = new Map();
  const apply = createApply({ core, d: { ...d, store: d.store, threadStatus: (key) => threadStatus.get(key) ?? null } });
  const lead = createLead({ core, d, outcome });

  // ---------- reading ----------

  const threadCache = new Map();
  const sinceCache = new Map();

  async function sinceYouWereHere(thread) {
    if (!Number.isFinite(thread.lastSeenAt)) return null;
    const cacheKey = `${thread.key}|${thread.lastSeenAt}`;
    const hit = sinceCache.get(cacheKey);
    if (hit && now() - hit.at < SINCE_CACHE_MS && hit.rev === live.revisionOf(thread.key)) return hit.value;
    let value = null;
    try {
      const r = await d.history?.({ op: "firstAfter", sessionIds: [...core.lineageOf(thread)], at: thread.lastSeenAt });
      if (r?.first) value = { at: thread.lastSeenAt, firstMessageId: r.first.id };
    } catch (e) {
      core.warnOnce("since", "[topics] what is new since the last visit couldn't be read:", e?.message ?? e);
    }
    sinceCache.set(cacheKey, { at: now(), rev: live.revisionOf(thread.key), value });
    if (sinceCache.size > 100) sinceCache.delete(sinceCache.keys().next().value);
    return value;
  }

  async function threadBase(thread) {
    const revision = live.revisionOf(thread.key);
    const hit = threadCache.get(thread.key);
    if (hit && hit.revision === revision && now() - hit.at < THREAD_CACHE_MS) return hit.value;
    const { list } = await core.summaries(thread);
    const older = list.filter((s) => s.older);
    const value = { revision, topics: list.filter((s) => !s.older), olderCount: older.length, older };
    threadCache.set(thread.key, { revision, at: now(), value });
    return value;
  }

  const names = new Map();
  /** A project's display name (cached for a minute: the registry is read from disk). */
  async function projectName(slug) {
    const hit = names.get(slug);
    if (hit && now() - hit.at < 60_000) return hit.name;
    let name = null;
    try {
      name = (await d.projectName?.(slug)) || null;
    } catch (e) {
      core.warnOnce("name", "[topics] a project's name couldn't be read:", e?.message ?? e);
    }
    names.set(slug, { at: now(), name });
    return name;
  }

  /** `topics:thread {sessionId}` */
  async function thread({ sessionId } = {}) {
    const where = core.threadOfSession(sessionId);
    if (!where) return { supported: false };
    const base = await threadBase(where.thread);
    return {
      supported: true,
      revision: base.revision,
      project: { slug: where.thread.project, name: (await projectName(where.thread.project)) || where.thread.project },
      isProjectChat: where.role === "lineage",
      liveSessionId: core.effectiveLive(where.thread),
      topics: base.topics,
      olderCount: base.olderCount,
      sinceYouWereHere: await sinceYouWereHere(where.thread),
    };
  }

  /** `topics:list {sessionId, include: "older"}` */
  async function list({ sessionId, include } = {}) {
    const where = core.threadOfSession(sessionId);
    if (!where) return { supported: false };
    const base = await threadBase(where.thread);
    return { supported: true, topics: include === "older" ? base.older : [] };
  }

  /** `topics:membership {sessionId}` */
  function membership({ sessionId } = {}) {
    const where = core.threadOfSession(sessionId);
    if (!where) return { supported: false };
    const messages = {};
    for (const r of live.rowsOfSession(sessionId)) if (r.topic_id !== PLAIN) messages[r.message_id] = r.topic_id;
    const cards = live.cardsOf(sessionId);
    return {
      supported: true,
      revision: live.revisionOf(where.thread.key),
      sessionTopic: where.role === "source" ? where.topicId : null,
      messages,
      suggestions: Object.fromEntries(cards.suggestions.map((s) => [s.assistant_message_id, { topicId: s.topic_id, userMessageId: s.user_message_id ?? "" }])),
      promotions: Object.fromEntries(cards.promotions.map((p) => [p.assistant_message_id, { topicId: p.topic_id, movedCount: p.moved_count }])),
      cards: Object.fromEntries(cards.cards.map((c) => [c.assistant_message_id, c.topic_id])),
    };
  }

  // ---------- moving a message ----------

  /** `topics:move {sessionId, messageId, toTopicId}` */
  async function move({ sessionId, messageId, toTopicId } = {}) {
    const where = core.threadOfSession(sessionId);
    if (!where) return { ok: false, error: "This chat isn't sorted into topics." };
    if (typeof messageId !== "string" || !messageId) return { ok: false, error: "Say which message to move." };
    let target = null;
    if (toTopicId !== null && toTopicId !== undefined) {
      target = typeof toTopicId === "string" ? live.topic(live.follow(toTopicId)) : null; // a topic the re-sort replaced follows to its successor
      if (!target || target.threadKey !== where.thread.key) return { ok: false, error: BAD_TOPIC_SENTENCE };
    }
    if ((await d.isUserMessage?.(sessionId, messageId)) === false) return { ok: false, error: "Only your own messages can be moved." };
    const prevRow = live.row(sessionId, messageId);
    const from = prevRow ? (prevRow.topic_id === PLAIN ? null : prevRow.topic_id) : where.role === "source" ? where.topicId : null;
    const at = now();
    const token = live.journalMove({ sessionId, messageId, from, to: target?.id ?? null, prev: { row: prevRow, outcomeSeen: target?.outcomeSeenAt ?? null }, at });
    live.setRow({ sessionId, messageId, topicId: target?.id ?? PLAIN, reason: "moved", at });
    return { ok: true, undoToken: token, fromTopicId: from, toTopicId: target?.id ?? null };
  }

  /** `topics:undo-move {undoToken}` */
  function undoMove({ undoToken } = {}) {
    const entry = typeof undoToken === "string" ? live.undoEntry(undoToken) : null;
    if (!entry || entry.usedAt != null || now() - entry.at > UNDO_WINDOW_MS) return { ok: false, error: NOT_UNDOABLE_SENTENCE };
    return live.applyUndo(undoToken, now()) ? { ok: true } : { ok: false, error: NOT_UNDOABLE_SENTENCE };
  }

  /** `topics:seen {sessionId, at, outcomeTopicIds}` */
  function seen({ sessionId, at, outcomeTopicIds } = {}) {
    const where = core.threadOfSession(sessionId);
    if (where) live.markSeen(where.thread.key, Number.isFinite(at) ? at : NaN, Array.isArray(outcomeTopicIds) ? outcomeTopicIds.filter((x) => typeof x === "string").slice(0, 50) : [], now());
    return { ok: true };
  }

  // ---------- the send path (contract §3) ----------

  /** Refuse a send into a topic that is not in the chat's project, BEFORE anything else happens (nothing is posted). */
  function validateSend({ sessionId, topicId } = {}) {
    if (!topicId) return;
    const where = core.threadOfSession(sessionId);
    const topic = typeof topicId === "string" ? live.topic(live.follow(topicId)) : null;
    if (!where || !topic || topic.threadKey !== where.thread.key) throw new TopicsError(BAD_TOPIC_SENTENCE);
  }

  const candidates = new Map();
  /** Is this chat the first chat of a registered project? Asked at most once a minute per session (it reads the session and the registry). */
  async function projectCandidate(sessionId) {
    const hit = candidates.get(sessionId);
    if (hit && now() - hit.at < 60_000) return hit.value;
    const found = await d.projectOfSession?.(sessionId);
    if (found === undefined && d.projectOfSession) return null; // not listed yet: ask again on the next message
    const value = found ?? null;
    candidates.set(sessionId, { at: now(), value });
    if (candidates.size > 200) candidates.delete(candidates.keys().next().value);
    return value;
  }

  let sends = 0;
  /** Per project, the newest of the person's sends that decided its project chat: a slower lookup for an earlier send never overrides a later one. */
  const decided = new Map();
  const isMainChat = (thread, sessionId) => core.chainOf(core.effectiveLive(thread)).includes(sessionId);

  // ---------- a side chat is never a project's chat ----------

  /** Throws when it can't be told. */
  const isSideChat = (sessionId) => !!d.lineOf?.(sessionId);
  /** `isSideChat`, but true (with a log) when it can't be told: the project chat then stays where it is. */
  function maybeSideChat(sessionId) {
    try {
      return isSideChat(sessionId);
    } catch (e) {
      log("[topics] couldn't tell whether this is a side chat, so the project chat stays where it is:", e?.message ?? e);
      return true;
    }
  }

  /**
   * A box that moved a project chat to a side chat goes back to the conversation that line was opened from (through handoffs, and through a home that
   * is itself a side chat). Only rows pointing at a side chat are written; one with nowhere to go is left as it is. Never throws.
   */
  async function repairMainChats() {
    try {
      for (const t of live.threads()) {
        const at = core.effectiveLive(t);
        const seen = new Set();
        let to = at;
        for (let line = d.lineOf?.(to); line && !seen.has(to); line = d.lineOf(to)) {
          seen.add(to);
          to = core.endOfChain(line.home_session);
        }
        if (!seen.size) continue;
        const project = seen.has(to) ? null : await d.projectOfMain?.(to);
        if (project !== t.project) {
          core.warnOnce(`repair:${at}:${project}`, `[topics] the main chat of ${t.project} is the side chat ${at} and there is no conversation to go back to; left as it is`);
          continue;
        }
        if (core.effectiveLive(live.threadByKey(t.key)) !== at) continue; // moved while we looked
        live.switchMain(t.key, to);
        log(`[topics] the main chat of ${t.project} was the side chat ${at}; it is ${to} again`);
        await d.onMainChanged?.();
      }
    } catch (e) {
      core.warnOnce(`repair:${e?.message}`, "[topics] a project chat pointing at a side chat couldn't be repaired:", e?.message ?? e);
    }
  }

  /** The project chat is the chat the person last wrote in. `seq` is the send's place in line. */
  async function followUser(sessionId, seq) {
    let thread = live.threads().find((t) => isMainChat(t, sessionId));
    const slug = thread?.project ?? (await projectCandidate(sessionId))?.slug;
    thread = slug ? live.threads().find((t) => t.project === slug) : null;
    if (!thread || (decided.get(slug) ?? 0) > seq) return;
    decided.set(slug, seq);
    if (isMainChat(thread, sessionId)) return;
    live.switchMain(thread.key, sessionId);
    Promise.resolve(d.onMainChanged?.()).catch((e) => log("[topics] the session list couldn't be told about the new project chat:", e?.message ?? e));
  }

  /**
   * The chokepoint hook (`opencode.mjs` postPrompt, before the message is posted): record the message's topic. With a `topicId` a failure is the send's
   * failure (nothing posted); without one it is bookkeeping (the first send of a project chat, moving the project chat to the chat written in, a message in a topic's old conversation). An answer to (or dismissal of) a question card
   * (`cardAnswer`) is not a message the person wrote: it never moves the project chat.
   */
  async function beforeSend({ sessionId, messageId, topicId = null, origin, cardAnswer } = {}) {
    if (origin !== "user" || !sessionId) return;
    const seq = ++sends; // taken before anything is awaited: the order the person sent in
    if (topicId) topicId = live.follow(topicId); // a topic the re-sort replaced: the send lands in the topic that now holds its first message
    let where = core.threadOfSession(sessionId);
    const aside = maybeSideChat(sessionId);
    if (!where && !topicId && !aside) {
      const cand = await projectCandidate(sessionId);
      if (cand?.slug) {
        live.createThread({ project: cand.slug, key: core.rootOfChain(sessionId), liveSessionId: sessionId, createdBy: "first-send" });
        where = core.threadOfSession(sessionId);
      }
    }
    if (topicId) validateSend({ sessionId, topicId });
    if (!cardAnswer && !aside) {
      try {
        await followUser(sessionId, seq);
      } catch (e) {
        log("[topics] the project chat couldn't be moved to the chat just written in; the message is still sent:", e?.message ?? e);
      }
    }
    if (!where) return;
    const liveSid = core.effectiveLive(live.threadByKey(where.thread.key));
    if (topicId) {
      live.setRow({ sessionId, messageId, topicId, reason: "chip", at: now() });
      core.noteSend(liveSid, topicId);
    } else if (where.role === "source" && messageId) {
      live.setRow({ sessionId, messageId, topicId: where.topicId, reason: "source", at: now() });
      core.noteSend(liveSid, null);
    } else core.noteSend(liveSid, null);
  }

  // ---------- following the box ----------

  /** A conversation continued in a successor (handoff, /clear): the project chat follows when the replaced conversation is the project chat now. */
  function onConversationReplaced(pred, succ) {
    if (maybeSideChat(succ)) return; // a project chat stuck on a side chat that is cleared doesn't move to the new one
    for (const t of live.threads()) if (isMainChat(t, pred) || isMainChat(t, succ)) live.setLiveSession(t.key, core.endOfChain(succ));
  }

  let lastSignature = "";
  let liveTimer = null;
  /** Did a status of any topic change since last looked at? Announce it (once; the hint is already coalesced). */
  async function checkLive() {
    try {
      const parts = [];
      const keys = [];
      for (const t of live.threads()) {
        const { list: l } = await core.summaries(t);
        threadStatus.set(t.key, { waiting: l.some((s) => s.status === "waiting"), inProgress: l.some((s) => s.status === "inProgress") });
        parts.push(`${t.key}:${l.map((s) => `${s.id}=${s.status}${s.work.map((w) => w.state[0]).join("")}`).join(",")}`);
        keys.push(t.key);
      }
      const sig = parts.join("|");
      if (sig !== lastSignature) {
        const first = lastSignature === "";
        lastSignature = sig;
        if (!first) hint(keys);
      }
    } catch (e) {
      core.warnOnce(`live:${e?.message}`, "[topics] a status change couldn't be checked:", e?.message ?? e);
    }
  }
  /** Bus events: only job, schedule and status ones can change a topic's facts; everything else returns at once. */
  function noteLiveChange(evt) {
    const kind = evt?.kind;
    const askOrRun = kind === "stream" && (evt.sub === "running" || evt.sub === "attention" || evt.sub === "questions" || evt.sub === "permissions");
    if (kind !== "delegate.updated" && kind !== "schedule.updated" && kind !== "status" && !askOrRun) return;
    if (kind === "delegate.updated" || kind === "schedule.updated") floor.soon();
    if (liveTimer) return;
    liveTimer = setTimeout(() => {
      liveTimer = null;
      void checkLive();
    }, LIVE_DEBOUNCE_MS);
    liveTimer.unref?.();
  }

  let sweeping = null;
  /** The 60 s sweep: apply, place work, deliver cards, close quiet topics, look up links, follow handoffs. Never throws; never overlaps itself. */
  function sweep() {
    if (sweeping) return sweeping;
    sweeping = (async () => {
      await null; // the guard is set before this body can finish
      try {
        await repairMainChats();
        await apply.applyLatest();
        await floor.sweep();
        await outcome.pump();
        await links.sweep();
        await outcome.quietSweep();
        await checkLive();
      } catch (e) {
        core.warnOnce(`sweep:${e?.message}`, "[topics] the topic sweep failed:", e?.message ?? e);
      } finally {
        sweeping = null;
      }
    })();
    return sweeping;
  }

  // ---------- the interface other box tasks code against (contract §7) ----------

  const topicOfJob = (jobId) => live.jobTopic(jobId);
  const topicOfScheduleJob = (id) => live.scheduleTopic(id);
  const projectChatOf = (sessionId) => {
    const where = core.threadOfSession(sessionId);
    if (!where || isSideChat(sessionId)) return null;
    const liveSessionId = core.effectiveLive(where.thread);
    return isSideChat(liveSessionId) ? null : { slug: where.thread.project, liveSessionId };
  };
  /** Every session of the project chat that `sessionId` is part of (its parts after a handoff, the sessions a clear left behind), the session itself included; `[]` for any other session (another chat, a topic's old source, no project chat). */
  const lineageOf = (sessionId) => {
    const where = core.threadOfSession(sessionId);
    const chat = where?.role === "lineage" ? core.chatOf(where.thread) : null;
    return chat?.has(sessionId) ? [...chat] : [];
  };
  /** The live session of a project's chat (its newest part after a handoff), or null when the project has no project chat. */
  const liveChatOf = (slug) => {
    const thread = live.threads().find((t) => t.project === slug);
    const sid = thread ? core.effectiveLive(thread) : null;
    return sid && !isSideChat(sid) ? sid : null;
  };
  /** `apply.roleFacts()` without a project chat that is a side chat (one the repair couldn't move). */
  function roleFacts() {
    const facts = apply.roleFacts();
    const threads = facts.threads.filter((t) => !maybeSideChat(t.liveSessionId));
    return { ...facts, threads, projectChats: new Set(threads.map((t) => t.liveSessionId)) };
  }
  /** A short text about a topic for a background prompt: ≤ 2 KB in all. */
  async function topicBrief(topicId) {
    const topic = live.topic(topicId);
    const thread = topic && live.threadByKey(topic.threadKey);
    if (!thread) return null;
    const { list: all } = await core.summaries(thread);
    const s = all.find((x) => x.id === topicId);
    if (!s) return null;
    const note = live.note(topicId);
    const brief = {
      title: s.title,
      status: s.status,
      asked: s.outcome?.asked ?? note?.asked ?? s.title,
      whereItStood: note?.where_it_stood ?? s.outcome?.conclusion ?? null,
      openWork: s.work.filter((w) => ["running", "paused", "queued"].includes(w.state)).slice(0, 5).map((w) => `${w.agent ? `${w.agent}: ` : ""}${w.title}`),
      links: (s.outcome?.links ?? live.linksOf(topicId)).slice(0, 5).map((l) => ({ kind: l.kind, url: l.url, label: l.label })),
    };
    const fit = (b) => JSON.stringify(b).length <= 2048;
    for (const k of ["links", "openWork"]) while (!fit(brief) && brief[k].length) brief[k].pop();
    if (!fit(brief)) {
      brief.asked = String(brief.asked).slice(0, 240);
      brief.whereItStood = brief.whereItStood ? String(brief.whereItStood).slice(0, 400) : null;
    }
    return brief;
  }

  function onLiveCardChange({ topicId } = {}) {
    if (topicId && live.topic(topicId)) live.touch(topicId, now());
  }

  function stop() {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    if (liveTimer) clearTimeout(liveTimer);
    liveTimer = null;
    floor.stop();
  }

  return {
    // channels
    thread, list, membership, move, undoMove, seen,
    // send path
    validateSend, beforeSend,
    // contract §7
    ensureTopicForWork: floor.ensureTopicForWork,
    topicOfMessage: core.topicOfMessage,
    topicOfJob, topicOfScheduleJob, topicBrief, projectChatOf, liveChatOf, lineageOf,
    lead,
    addHold: (a) => live.addHold(a),
    clearHold: (a) => live.clearHold(a),
    onLiveCardChange,
    // the box's own use
    onConversationReplaced, noteLiveChange, sweep, stop, repairMainChats,
    roleFacts,
    /** `roleFacts()` once every project chat has a status: the first read runs the live check (the same pass the sweep runs), later reads are in memory. */
    roleFactsNow: async () => {
      if (live.threads().some((t) => !threadStatus.has(t.key))) await checkLive();
      return roleFacts();
    },
    applyLatest: () => apply.applyLatest(),
    /** A verified copy of the store, made before a re-sort writes anything (resort.mjs). */
    backup: (a) => apply.resort.backup(a),
    floorSweep: () => floor.sweep(),
    pumpPosts: () => outcome.pump(),
    quietSweep: () => outcome.quietSweep(),
    linkSweep: () => links.sweep(),
    refreshLinks: (id, o) => links.refresh(id, o),
    checkLive,
    live,
    core,
  };
}
