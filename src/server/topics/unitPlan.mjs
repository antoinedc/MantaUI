// unitPlan.mjs — the plan for ONE conversation (a unit): which messages form which topics, where its agent work belongs, and each topic's status.
// Pure: every fact comes in as an argument, nothing is read or written here. The model's answer, when one is needed, is fetched by the caller between
// `prepareChatUnit` (what to ask) and `assembleChatPlan` (what the answer, or its absence, makes of the conversation).
import { createHash } from "node:crypto";
import { groupRequests, assignMessages } from "./grouping.mjs";
import { topicStatus, QUIET_AFTER_MS, OLDER_AFTER_MS } from "./status.mjs";
import { chooseTitle, isPlaceholderTitle } from "./titles.mjs";

/** Bumped whenever a rule here changes what a plan says: every unit is then planned again. */
export const PLANNER_VERSION = 1;
/** A conversation with this few messages typed by a person is wholly one topic. */
export const WHOLE_CONVERSATION_MAX = 3;
/** Messages no request covers become a topic of their own only above this many; fewer stay plain chat. */
export const REST_TOPIC_MIN = 4;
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
  const needModel = !whole && (groups.length !== 1 || uncovered.length >= REST_TOPIC_MIN);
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
    PLANNER_VERSION, unit.project ?? "-", unit.root, unit.sessions,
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
 * Turn the prepared conversation and the model's answer (or its absence) into the unit's plan.
 *
 * @param {{ unit: { key: string, root: string, sessions: string[], liveEnd: string, title: string, project: string|null, fromHome?: boolean },
 *   prep: ReturnType<typeof prepareChatUnit>, model: { ok: true, topics: object[], plainChat: string[], earlier: string[], windows: number }|null,
 *   fallback: string|null, perGroupProject?: (string|null)[]|null, children: object[], requests: object[],
 *   live: { running: Set<string>, asks: Map<string, number> }, now: number }} a
 */
export function assembleChatPlan({ unit, prep, model, fallback, perGroupProject = null, children, live, now }) {
  const { people, background, rById, groups, assignment, uncovered, whole } = prep;
  const byId = new Map(people.map((h) => [h.id, h]));
  const convTitle = unit.title;
  const draft = []; // { title, titleSource, ids, requestIds, sourceSessions?, project, kind }
  const firstText = people[0]?.text ?? "";

  const requestsOf = (ids) => [...rById.values()].filter((r) => ids.has(r.sourceMessageId)).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const titleFor = (ids, modelTitle) => {
    const set = new Set(ids);
    const reqs = requestsOf(set);
    const first = people.find((h) => set.has(h.id));
    return chooseTitle([...(modelTitle ? [{ text: modelTitle, source: "generated" }] : []), ...reqs.map((r) => ({ text: r.title, source: "request" }))], first?.text ?? firstText);
  };

  if (perGroupProject) {
    // a conversation of Manta's own whose work spans projects: only what the records place is placed, each piece in its own project
    groups.forEach((g, i) => {
      const ids = people.filter((h) => assignment.get(h.id) === i).map((h) => h.id);
      if (ids.length && perGroupProject[i]) draft.push({ ...titleFor(ids), ids, project: perGroupProject[i], kind: "group" });
    });
  } else if (whole) {
    const ids = people.map((h) => h.id);
    if (ids.length) {
      const reqTitle = groups.length === 1 ? [{ text: rById.get(groups[0].requestIds[0])?.title, source: "request" }] : [];
      draft.push({ ...chooseTitle([...reqTitle, { text: convTitle, source: "migration" }], firstText), ids, project: unit.project, kind: "whole", sourceSessions: [...unit.sessions] });
    }
  } else if (model?.ok) {
    for (const t of model.topics) {
      const ids = t.messageIds.filter((id) => byId.has(id));
      if (ids.length) draft.push({ ...titleFor(ids, t.title), ids, project: unit.project, kind: "model", whereItStood: t.whereItStood, conclusion: t.conclusion });
    }
    if (model.earlier?.length) {
      const ids = model.earlier.filter((id) => byId.has(id));
      const t = chooseTitle([{ text: `Earlier in ${isPlaceholderTitle(convTitle) ? "this conversation" : convTitle}`, source: "migration" }], firstText);
      if (ids.length) draft.push({ ...t, ids, project: unit.project, kind: "earlier" });
    }
  } else {
    groups.forEach((g, i) => {
      const ids = people.filter((h) => assignment.get(h.id) === i).map((h) => h.id);
      if (ids.length) draft.push({ ...titleFor(ids), ids, project: unit.project, kind: "group" });
    });
    if (groups.length === 0 || uncovered.length >= REST_TOPIC_MIN) {
      const ids = uncovered.map((h) => h.id);
      if (ids.length) draft.push({ ...chooseTitle([{ text: convTitle, source: "migration" }], uncovered[0]?.text ?? firstText), ids, project: unit.project, kind: "rest" });
    }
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
      ...(d.sourceSessions ? { sourceSessions: d.sourceSessions } : {}),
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
  // Each such message becomes a topic of its own, titled by its request, else by the work it launched, else by its own first sentence.
  const launchers = new Map();
  for (const { c, r } of placed) if (!r.topic && r.messageId && byId.has(r.messageId)) launchers.set(r.messageId, [...(launchers.get(r.messageId) ?? []), c]);
  for (const [messageId, works] of launchers) {
    const m = byId.get(messageId);
    const t = chooseTitle([...requestsOf(new Set([messageId])).map((q) => ({ text: q.title, source: "request" })), ...works.map((w) => ({ text: w.title, source: "migration" }))], m.text);
    const id = topicIdOf(unit.project, unit.root, messageId);
    const obj = {
      id, title: t.title, titleSource: t.source, project: unit.project, kind: "launch", firstMessageId: messageId, startedAt: m.at, lastMessageAt: m.at, humanMessages: 1, backgroundMessages: 0,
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
    if (base === "open") {
      const quietSince = Math.max(t.lastMessageAt, ...t.work.map((w) => w.endedAt ?? 0));
      const close = (kind, at) => {
        t.doneAt = at;
        t.doneKind = kind;
        t.status = "done";
        if (t.doneAt <= now - OLDER_AFTER_MS) t.outcomeSeenAt = t.doneAt; // ended long ago: it arrives already in Older
        t.outcome = { asked: clip(byId.get(t.firstMessageId)?.text, 200), conclusion: t.conclusion ?? (t.whereItStood || null), startedAt: t.startedAt, endedAt: t.doneAt };
      };
      // Nothing is running, nothing waits on the person and no work failed (that is what "open" means here). The model said the topic had ended, or it
      // exists only because its message launched work and all of that finished well: it ended when its last message or work did. A later message
      // reopens it, as for any done topic (spec §2).
      const endedByModel = t.kind === "model" && !!t.conclusion;
      const launchOnlyDone = t.kind === "launch" && t.work.length > 0 && t.work.every((w) => Number.isFinite(w.endedAt) && !WORKING.has(w.status) && workOutcome(w) === "ok");
      if (launchOnlyDone && !t.conclusion) t.conclusion = t.whereItStood || null; // the first paragraph of the answer to the launching message
      if (endedByModel || launchOnlyDone) close("done", quietSince);
      else if (now - quietSince >= QUIET_AFTER_MS) close("quiet", quietSince + QUIET_AFTER_MS);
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
    model: { used: model?.ok === true, windows: model?.windows ?? 0, earlierCollapsed: model?.earlier?.length ?? 0, fallback: model?.ok ? null : fallback },
  };
}

const countBy = (xs) => xs.reduce((o, x) => ((o[x] = (o[x] ?? 0) + 1), o), {});
/** The first paragraph of an answer excerpt, cut. */
export function firstParagraph(text) {
  return clip(String(text ?? "").split(/\n\s*\n/)[0], WHERE_MAX);
}
