// unitPlan.mjs — the plan for ONE conversation (a unit): which messages form which topics, where its agent work belongs, and each topic's status.
// Pure: every fact comes in as an argument, nothing is read or written here. The model's answer, when one is needed, is fetched by the caller between
// `prepareChatUnit` (what to ask) and `assembleChatPlan` (what the answer, or its absence, makes of the conversation).
import { createHash } from "node:crypto";
import { groupRequests, assignMessages } from "./grouping.mjs";
import { topicStatus, QUIET_AFTER_MS, OLDER_AFTER_MS } from "./status.mjs";
import { chooseTitle, isPlaceholderTitle } from "./titles.mjs";

/** Bumped whenever a rule here changes what a plan says: every unit is then planned again (and a box that applied an older one re-sorts, once: resort.mjs). */
export const PLANNER_VERSION = 2;
/**
 * Bumped only when the model's prompt or the way its answer is read changes meaning. The answer cache is keyed by it, NOT by `PLANNER_VERSION`: a later
 * rule change (a status rule, a title rule) re-uses the answers already paid for instead of asking again.
 */
export const ANSWER_VERSION = 2;
/** A conversation with this few messages typed by a person is wholly one topic, titled by the conversation. */
export const WHOLE_CONVERSATION_MAX = 10;
/** A conversation that needs the model and has had no answer for this long becomes one closed "Earlier in …" topic. */
export const WAITING_GIVE_UP_MS = 7 * 24 * 3600_000;
const WHERE_MAX = 200;

export const sha = (...parts) => createHash("sha256").update(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join("\u0000")).digest("hex");
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
export const topicIdOf = (project, root, firstMessageId) => `top_${sha(project ?? "-", root, firstMessageId).slice(0, 24)}`;
export const unitKeyOf = (project, root) => sha(project ?? "-", root);

/**
 * What the model needs to be asked, and what the records alone already say.
 * @param {{ humans: { id: string, sessionId: string, at: number, text: string, answer?: string, bg: string|null, origin?: string }[],
 *   requests: import("./grouping.mjs").RequestFacts[], jobsByChild: Map<string, object> }} a
 */
export function prepareChatUnit({ humans, requests, jobsByChild }) {
  const people = humans.filter((h) => !h.bg);
  const background = humans.filter((h) => h.bg);
  const rById = new Map(requests.map((r) => [r.id, r]));
  const groups = groupRequests(requests, jobsByChild);
  const { assignment } = assignMessages(groups, rById, people);
  const uncovered = people.filter((h) => assignment.get(h.id) === null);
  const whole = people.length <= WHOLE_CONVERSATION_MAX;
  // The records only hint at the model; they never make topics by themselves: a conversation above the whole-conversation size needs the model's answer.
  const needModel = !whole;
  const memberIdsOf = (i) => people.filter((h) => assignment.get(h.id) === i).map((h) => h.id);
  const groupHints = groups.map((g, i) => {
    const jobs = g.requestIds.flatMap((id) => (rById.get(id)?.childSessions ?? []).map((c) => jobsByChild.get(c)).filter(Boolean));
    return {
      requests: g.requestIds.map((id) => clip(rById.get(id)?.title, 90)),
      jobs: [...new Set(jobs.map((j) => clip(j.title || j.name || "", 70)).filter(Boolean))],
      branches: [...new Set(jobs.map((j) => j.branch).filter(Boolean))],
      messageIds: memberIdsOf(i),
    };
  });
  return { people, background, rById, groups, assignment, uncovered, whole, needModel, groupHints };
}

/** The content a plan was made from: the key of the model answer cache. Excludes everything about work and time. */
export function contentHashOf(unit, prep) {
  return sha(
    ANSWER_VERSION, unit.project ?? "-", unit.root, unit.sessions,
    prep.people.map((h) => h.id), prep.background.map((h) => [h.id, h.bg]),
    prep.groups.map((g) => g.requestIds), [...prep.rById.values()].map((r) => [r.id, r.revision, r.title]),
  );
}

/**
 * Which topic a piece of work belongs to: the topic of the message that launched it. The records first (the request the work ran for names its
 * source message); else the human message that came last before the launch in the conversation it was launched from.
 */
function attachChild(child, ctx) {
  for (const r of ctx.requests) {
    if (r.childSessions.includes(child.sessionId)) {
      const t = ctx.topicOfMessage.get(r.sourceMessageId);
      if (t) return { topic: t, via: "request", messageId: r.sourceMessageId };
      break; // the request's own message is plain chat: fall through to the launch time
    }
  }
  if (!Number.isFinite(child.launchedAt)) return { topic: null, reason: "launch time unknown" };
  let before = null;
  for (const h of ctx.people) {
    if (h.at <= child.launchedAt) before = h;
    else break;
  }
  if (!before) return { topic: null, reason: "no message of a person before it started" };
  const t = ctx.topicOfMessage.get(before.id);
  return t ? { topic: t, via: "parent+time", messageId: before.id } : { topic: null, reason: "launched from a message that is plain chat", messageId: before.id };
}

const OUTCOME_OF = { failed: "failed", stopped: "stopped" };
/** How a piece of work ended, in the words status.mjs knows. */
export const workOutcome = (w) => (w.blocked ? "blocked" : OUTCOME_OF[w.status] ?? "ok");
const WORKING = new Set(["running", "paused", "queued", "pending"]);

/**
 * Turn the prepared conversation and the model's answer into the unit's plan. A conversation that needs the model (`prep.needModel`) is never planned
 * without its answer: there is no rougher plan to fall back to (the caller keeps such a unit `waiting`, and after `WAITING_GIVE_UP_MS` hands in the
 * answer "everything is earlier"). A topic's title comes from the model, else the conversation, else a job's real title, else the first sentence of the
 * person's own message; never from a request record.
 *
 * @param {{ unit: { key: string, root: string, sessions: string[], liveEnd: string, title: string, project: string|null, fromHome?: boolean },
 *   prep: ReturnType<typeof prepareChatUnit>, model: { ok: true, topics: object[], plainChat: string[], earlier: string[], windows: number }|null,
 *   perGroupProject?: (string|null)[]|null, children: object[], requests: object[],
 *   live: { running: Set<string>, asks: Map<string, number> }, now: number }} a
 */
export function assembleChatPlan({ unit, prep, model, perGroupProject = null, children, live, now }) {
  const { people, background, rById, groups, assignment, whole } = prep;
  const byId = new Map(people.map((h) => [h.id, h]));
  const convTitle = unit.title;
  const draft = []; // { title, titleSource, ids, requestIds, sourceSessions?, project, kind }
  const firstText = people[0]?.text ?? "";

  const requestsOf = (ids) => [...rById.values()].filter((r) => ids.has(r.sourceMessageId)).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const titleFor = (ids, modelTitle) => {
    const set = new Set(ids);
    const first = people.find((h) => set.has(h.id));
    return chooseTitle(modelTitle ? [{ text: modelTitle, source: "generated" }] : [], first?.text ?? firstText);
  };

  // A conversation of Manta's own whose work spans projects has no project of its own: each topic goes to the project most of its messages point to, a tie to
  // the project of the topic's first message that has one. A message points to a project ONLY when it started one of its group's requests (it is a request's
  // source message): it then points to that group's project. A message that merely follows a request (`assignMessages` still groups it, as a hint to the model)
  // is time proximity, not evidence, and points nowhere. A topic none of whose messages point anywhere is not made: its messages stay plain chat.
  const sourceMessageIds = new Set([...rById.values()].map((r) => r.sourceMessageId));
  const projectOfMessage = (id) => {
    if (!sourceMessageIds.has(id)) return null;
    const i = assignment.get(id);
    return i == null ? null : perGroupProject?.[i] ?? null;
  };
  const projectOfTopic = (ids) => {
    if (!perGroupProject) return unit.project;
    const inOrder = ids.map((id) => byId.get(id)).sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1));
    const votes = new Map();
    for (const m of inOrder) {
      const p = projectOfMessage(m.id);
      if (p) votes.set(p, (votes.get(p) ?? 0) + 1);
    }
    let best = null;
    for (const [p, n] of votes) if (!best || n > best.n) best = { p, n }; // Map order is first-seen order: a tie keeps the project of the earliest message
    return best?.p ?? null;
  };

  if (whole && !perGroupProject) {
    const ids = people.map((h) => h.id);
    if (ids.length) draft.push({ ...chooseTitle([{ text: convTitle, source: "migration" }], firstText), ids, project: unit.project, kind: "whole", sourceSessions: [...unit.sessions] });
  } else if (model?.ok) {
    for (const t of model.topics) {
      const ids = t.messageIds.filter((id) => byId.has(id));
      const project = ids.length ? projectOfTopic(ids) : null;
      if (project) draft.push({ ...titleFor(ids, t.title), ids, project, kind: "model", whereItStood: t.whereItStood, conclusion: t.conclusion });
    }
    if (model.earlier?.length) {
      const ids = model.earlier.filter((id) => byId.has(id));
      const t = chooseTitle([{ text: `Earlier in ${isPlaceholderTitle(convTitle) ? "this conversation" : convTitle}`, source: "migration" }], firstText);
      const project = ids.length ? projectOfTopic(ids) : null;
      if (project) draft.push({ ...t, ids, project, kind: "earlier" });
    }
  } else {
    throw new Error("a conversation that needs the model was planned without its answer");
  }

  // one message, one topic: the first topic that holds it keeps it
  const taken = new Set();
  const topics = [];
  for (const d of draft) {
    const ids = d.ids.filter((id) => (d.kind === "whole" ? true : !taken.has(id)));
    ids.forEach((id) => taken.add(id));
    if (!ids.length) continue;
    const members = ids.map((id) => byId.get(id)).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    topics.push({ d, members });
  }
  topics.sort((a, b) => a.members[0].at - b.members[0].at || (a.members[0].id < b.members[0].id ? -1 : 1));

  const topicOfMessage = new Map();
  const planTopics = topics.map(({ d, members }) => {
    const id = topicIdOf(d.project, unit.root, members[0].id);
    for (const m of members) topicOfMessage.set(m.id, id);
    const ids = new Set(members.map((m) => m.id));
    const last = members[members.length - 1];
    return {
      id,
      title: d.title,
      titleSource: d.source,
      project: d.project,
      kind: d.kind,
      firstMessageId: members[0].id,
      startedAt: members[0].at,
      lastMessageAt: last.at,
      humanMessages: members.length,
      backgroundMessages: 0,
      requestIds: requestsOf(ids).map((r) => r.id),
      members: d.kind === "whole" ? [] : members.map((m) => ({ sessionId: m.sessionId, messageId: m.id, at: m.at })),
      ...(d.sourceSessions ? { sourceSessions: d.sourceSessions, coveredMessageIds: members.map((m) => m.id) } : {}),
      whereItStood: clip(d.whereItStood || firstParagraph(last.answer) || "", WHERE_MAX),
      conclusion: d.conclusion ? clip(d.conclusion, WHERE_MAX) : null,
      lastAnswer: clip(last.answer, 240),
      work: [],
      status: "open",
      doneKind: null,
      doneAt: null,
      outcomeSeenAt: null,
    };
  });
  const byTopic = new Map(planTopics.map((t) => [t.id, t]));
  // a background message is counted under the topic of the person's message that came last before it (only for the report)
  for (const b of background) {
    let before = null;
    for (const h of people) {
      if (h.at <= b.at) before = h;
      else break;
    }
    const t = before ? byTopic.get(topicOfMessage.get(before.id)) : null;
    if (t) t.backgroundMessages++;
  }

  // agent work: under the topic of the message that launched it. A wholly-one-topic conversation holds every message of its people.
  const unattached = [];
  const topicObjOfMessage = new Map(people.map((h) => [h.id, byTopic.get(topicOfMessage.get(h.id))]).filter(([, t]) => t));
  const wholeTopic = planTopics.find((t) => t.kind === "whole");
  if (wholeTopic) for (const h of people) topicObjOfMessage.set(h.id, wholeTopic);
  const ctx = { requests: [...rById.values()], people, topicOfMessage: topicObjOfMessage };
  const placed = children.map((c) => ({ c, r: attachChild(c, ctx) }));
  // A message that launched work is not plain chat: the work is what makes it worth keeping (the same floor the live box applies when it hands a task over).
  // It joins the topic of the nearest earlier message of the person that is in one; only with none before it does it become a topic of its own, titled by
  // the work it launched (a real title, never a placeholder), else by the conversation, else by its own first sentence.
  const sortedTopicOf = new Map(topicObjOfMessage); // the topics the sorting made: a launch topic of this fallback is never one to join
  const launchers = new Map();
  for (const { c, r } of placed) if (!r.topic && r.messageId && byId.has(r.messageId)) launchers.set(r.messageId, [...(launchers.get(r.messageId) ?? []), c]);
  for (const [messageId, works] of launchers) {
    const m = byId.get(messageId);
    let into = null;
    for (let i = people.indexOf(m) - 1; i >= 0 && !into; i--) into = sortedTopicOf.get(people[i].id) ?? null;
    if (into) {
      into.members.push({ sessionId: m.sessionId, messageId, at: m.at });
      into.members.sort((a, b) => a.at - b.at || (a.messageId < b.messageId ? -1 : 1));
      into.humanMessages++;
      into.lastMessageAt = Math.max(into.lastMessageAt, m.at);
      into.lastAnswer = clip(m.answer, 240) || into.lastAnswer;
      topicOfMessage.set(messageId, into.id);
      topicObjOfMessage.set(messageId, into);
      continue;
    }
    const project = unit.project ?? projectOfMessage(messageId);
    if (!project) continue; // a conversation across projects: a message that points to no project stays plain chat (a topic needs a project)
    const t = chooseTitle([...works.map((w) => ({ text: w.title, source: "migration" })), { text: convTitle, source: "migration" }], m.text);
    const id = topicIdOf(project, unit.root, messageId);
    const obj = {
      id, title: t.title, titleSource: t.source, project, kind: "launch", firstMessageId: messageId, startedAt: m.at, lastMessageAt: m.at, humanMessages: 1, backgroundMessages: 0,
      requestIds: requestsOf(new Set([messageId])).map((q) => q.id), members: [{ sessionId: m.sessionId, messageId, at: m.at }], whereItStood: clip(firstParagraph(m.answer), WHERE_MAX), conclusion: null,
      lastAnswer: clip(m.answer, 240), work: [], status: "open", doneKind: null, doneAt: null, outcomeSeenAt: null,
    };
    planTopics.push(obj);
    byTopic.set(id, obj);
    topicOfMessage.set(messageId, id);
    topicObjOfMessage.set(messageId, obj);
  }
  planTopics.sort((a, b) => a.startedAt - b.startedAt || (a.firstMessageId < b.firstMessageId ? -1 : 1));
  for (const { c, r: first } of placed) {
    const r = first.topic ? first : attachChild(c, ctx);
    if (r.topic) r.topic.work.push({ sessionId: c.sessionId, jobId: c.jobId ?? null, kind: c.kind, status: c.status, endedAt: c.endedAt ?? null, blocked: c.blocked === true, via: r.via, messageId: r.messageId });
    else unattached.push({ sessionId: c.sessionId, jobId: c.jobId ?? null, reason: r.reason });
  }

  // status, from facts; the quiet rule applied backwards (spec §7.3 step 7)
  const liveEnd = unit.liveEnd;
  for (const t of planTopics) {
    t.work.sort((a, b) => (a.endedAt ?? Infinity) - (b.endedAt ?? Infinity) || (a.sessionId < b.sessionId ? -1 : 1));
    const working = t.work.filter((w) => WORKING.has(w.status) || (w.kind === "subagent" && live.running.has(w.sessionId))).length;
    const ended = t.work.filter((w) => Number.isFinite(w.endedAt) && !WORKING.has(w.status));
    const lastWork = ended.length ? ended[ended.length - 1] : null;
    const newestOfLive = people.filter((h) => h.sessionId === liveEnd).at(-1);
    const holdsNewestOfLive = !!newestOfLive && topicObjOfMessage.get(newestOfLive.id) === t;
    const asks = (holdsNewestOfLive ? live.asks.get(liveEnd) ?? 0 : 0) + t.work.reduce((n, w) => n + (live.asks.get(w.sessionId) ?? 0), 0);
    const facts = {
      openAsks: asks,
      lastWork: lastWork ? { outcome: workOutcome(lastWork), endedAt: lastWork.endedAt } : null,
      runningWork: working,
      turnRunning: holdsNewestOfLive && live.running.has(liveEnd),
    };
    const base = topicStatus(facts, now);
    const workEnd = Math.max(0, ...t.work.map((w) => w.endedAt ?? 0));
    // `keepStatus`: the topic is closed (it has a `done_at`), but something running or waiting on the person still shows it as it is until that clears
    const close = (kind, at, keepStatus = false) => {
      t.doneAt = at;
      t.doneKind = kind;
      if (!keepStatus) t.status = "done";
      if (t.doneAt <= now - OLDER_AFTER_MS) t.outcomeSeenAt = t.doneAt; // ended long ago: it arrives already in Older
      t.outcome = { asked: clip(byId.get(t.firstMessageId)?.text, 200), conclusion: t.conclusion ?? (t.whereItStood || null), startedAt: t.startedAt, endedAt: t.doneAt };
    };
    if (t.kind === "earlier") {
      // the part of a conversation the model never read, or the whole of one that waited too long for it: closed, with no card
      close("quiet", t.lastMessageAt, base !== "open");
      if (base !== "open") t.status = base;
    } else if (base === "open") {
      // A sorted topic is active only with a reason now: running work or something waiting on the person (the status above), or a message the person
      // wrote in it within QUIET_AFTER_MS. Finished work does not hold it open.
      // The model said the topic had ended, or it exists only because its message launched work and all of that finished well: it ended when its last
      // message or work did. A later message reopens it, as for any done topic (spec §2).
      const endedByModel = t.kind === "model" && !!t.conclusion;
      const launchOnlyDone = t.kind === "launch" && t.work.length > 0 && t.work.every((w) => Number.isFinite(w.endedAt) && !WORKING.has(w.status) && workOutcome(w) === "ok");
      if (launchOnlyDone && !t.conclusion) t.conclusion = t.whereItStood || null; // the first paragraph of the answer to the launching message
      if (endedByModel || launchOnlyDone) close("done", Math.max(t.lastMessageAt, workEnd));
      else if (now - t.lastMessageAt >= QUIET_AFTER_MS) close("quiet", t.lastMessageAt + QUIET_AFTER_MS);
      else t.status = "open";
    } else t.status = base;
  }

  const plainIds = people.filter((h) => !topicOfMessage.has(h.id)).map((h) => h.id);
  return {
    topics: planTopics,
    plainChat: plainIds,
    background: { count: background.length, byReason: countBy(background.map((b) => b.bg)), ids: background.slice(0, 5000).map((b) => b.id) },
    unattached,
    humanMessages: people.length,
    requests: rById.size,
    groups: groups.length,
    model: { used: model?.ok === true, windows: model?.windows ?? 0, earlierCollapsed: model?.earlier?.length ?? 0 },
  };
}

const countBy = (xs) => xs.reduce((o, x) => ((o[x] = (o[x] ?? 0) + 1), o), {});
/** The first paragraph of an answer excerpt, cut. */
export function firstParagraph(text) {
  return clip(String(text ?? "").split(/\n\s*\n/)[0], WHERE_MAX);
}
