// migration.mjs — the planner that sorts every conversation a person can see into topics, in PLAN mode (consolidated work, spec §7 and the
// stage-2 brief). It reads facts, makes a plan per unit (one conversation lineage), saves the plans and a report in the topic store, and APPLIES
// NOTHING: no message is posted, no session, window or record of anyone else's is touched. `applyRun` / `undoRun` exist on the store and are
// called by tests and the corpus script, not from here.
//
// Every I/O is injected (see `createTopicPlanner`); the planner holds no module state.
import { randomUUID } from "node:crypto";
import { isAgentHomeDir, sessionRole } from "../../shared/sessionRail.mjs";
import { createBackgroundClassifier, scheduledTexts } from "./background.mjs";
import { createModelPass, estimateTokens } from "./modelPass.mjs";
import { buildReport, reportMarkdown } from "./report.mjs";
import { requestProjects } from "./requestProject.mjs";
import { TopicStoreError } from "./store.mjs";
import { clipTitle, isPlaceholderTitle } from "./titles.mjs";
import { assembleChatPlan, contentHashOf, PLANNER_VERSION, prepareChatUnit, sha, unitKeyOf, WAITING_GIVE_UP_MS } from "./unitPlan.mjs";

export { PLANNER_VERSION };
/** Work records and requests older than this are not units (spec §7.2). */
export const SCOPE_WINDOW_MS = 90 * 24 * 3600_000;
/** A new full run at most this often, unless the planner version changed. */
export const REPLAN_EVERY_MS = 24 * 3600_000;
/** A conversation that is waiting for the model is tried again at most this often, one per tick. */
export const WAITING_RETRY_MS = 30 * 60_000;
/** After boot the first plan waits this long (not during startup). */
export const FIRST_PLAN_DELAY_MS = 2 * 60_000;
/** One tick of the 60 s sweep works at most this long before it hands over to the next. */
export const TICK_BUDGET_MS = 40_000;
/**
 * Reading one unit's messages gives up after this (a unit is then `failed`, never planned from a part). The planning is one-time background work in a worker, so
 * the budget is generous: a project chat that is a chain of 55 handoffs and 3,000 messages needs 15 s cold, and a unit that always timed out would keep its
 * first-sorting topics for good.
 */
export const READ_BUDGET_MS = 60_000;
const TERMINAL = new Set(["done", "failed", "stopped"]);
const isPseudoProject = (slug) => typeof slug !== "string" || slug === "" || slug.startsWith("box-");
/** No project to place work in: not a slug, a pseudo project (a bare box folder), or a workspace root that only holds other projects. */
const noProject = (slug, c) => isPseudoProject(slug) || c.containers.has(slug);
const jobProjectOf = (j) => (typeof j?.project === "string" ? j.project : j?.project?.slug) || null;
/** What a request counts as when it is evidence for a project: its jobs' projects, else its label (`requestProject.mjs`). */
const projectsOfRequest = (r, c) => requestProjects(r, { projectOfChild: (sid) => jobProjectOf(c.jobByChild.get(sid)), usable: (p) => !noProject(p, c) });
/** Is `directory` the home of the lead (Manta's own conversations): `<root>/<lead>/home`. */
function isLeadHomeDir(directory, where) {
  const dir = String(directory ?? "").replace(/\/+$/, "");
  return (where?.roots ?? []).some((root) => (where?.leads ?? []).some((lead) => dir === `${String(root).replace(/\/+$/, "")}/${lead}/home`));
}

/**
 * @param {object} d  every dependency is injected; none is optional unless marked.
 * @param {ReturnType<import("./store.mjs").createTopicStore>} d.store
 * @param {() => number} [d.now]
 * @param {() => Promise<{ workspace: string, sessionId: string|null, name: string }[]>} d.windows   tmux windows (a window with no session id is a terminal)
 * @param {() => Promise<object[]>} d.jobs               every delegate record
 * @param {() => Promise<object[]>} d.routineRuns        every routine run record
 * @param {() => Promise<object[]>} d.scheduleJobs       the scheduled prompts (`prompt`, optional `preamble`)
 * @param {() => Promise<{ requests: object[] }>|{ requests: object[] }} d.requestFacts  read-only (requestFacts.mjs)
 * @param {(a: { ids: string[], scanHomes: boolean }) => Promise<{ sessions: Record<string, object>, homeIds: string[], totals: { sessions: number, topLevel: number } }>} d.sessionFacts  db worker
 * @param {(ids: string[]) => Promise<{ sessions: Record<string, object[]>, complete: boolean }>} d.messages  db worker, bounded; throws on a timeout
 * @param {(sid: string) => string[]} d.chainOf  every session of a handoff chain (any order)
 * @param {(sid: string) => string|null} d.successorOf
 * @param {(messageId: string) => { origin?: string, sourceRef?: string|null } | null} d.originOf
 * @param {(messageId: string) => object|null} [d.commandOf]  the slash command record of a message a person ran (command origins), else null
 * @param {() => Promise<number|null>|number|null} [d.coverageStart]  when the box began recording who sent each prompt (the oldest origin record, ms); absent/null = no record, so every message is judged by its text alone. Throws when the record can't be read (the run fails: "nobody typed anywhere" would be wrong)
 * @param {(directory: string) => Promise<string|null>} d.projectOf  READ-ONLY registry lookup: the project's slug, or null
 * @param {() => Promise<Set<string>>} [d.containers]  the slugs of registered folders that hold other registered projects (workspace roots, `container.mjs`): never a project, so a chat, job or request that points at one has no project
 * @param {() => Promise<{ roots: string[], leads: string[] }>} d.homes  where agents' homes are (`<root>/<slug>/home`) and who leads
 * @param {() => { running: Set<string>, asks: Map<string, number> }} d.live
 * @param {{ resolveWriter: Function, generate: Function, budget?: object|null, summary?: () => { total: number, byReason: Record<string, number> }|null }} [d.model]  absent → every conversation that needs the model waits (it is never planned from the records)
 * @param {(a: { toVersion: number }) => Promise<{ ok: boolean, path?: string, reason?: string }>} [d.backup]  a verified copy of the topic store, made before a re-sort writes anything; absent → no re-sort (no copy, no re-sort)
 * @param {{ get: (key: string) => Promise<object|null>|object|null, put: (key: string, value: object) => Promise<void>|void }} [d.answerCache]
 * @param {(markdown: string) => Promise<void>|void} [d.writeReport]
 * @param {(...a: any[]) => void} [d.log]
 */
export function createTopicPlanner(d) {
  const now = d.now ?? Date.now;
  const log = d.log ?? console.warn;
  const tickBudgetMs = d.tickBudgetMs ?? TICK_BUDGET_MS;
  const delayMs = d.delayMs ?? FIRST_PLAN_DELAY_MS;
  let timer = null;
  let bootDueAt = null;
  let inFlight = null;
  let disabled = false;
  let ctx = null; // the facts of the run in progress (re-read after a restart)
  const warned = new Set();
  const warnOnce = (key, ...a) => {
    if (warned.has(key)) return;
    warned.add(key);
    log(...a);
  };
  let abort = new AbortController();

  // ---------- facts ----------

  /** The project of a folder, asked once per run per folder (the lookup may run git). */
  async function projectOfFolder(directory, c) {
    if (!directory) return null;
    if (c.projectCache.has(directory)) return c.projectCache.get(directory);
    let slug = null;
    try {
      slug = (await d.projectOf(directory)) ?? null;
    } catch (e) {
      warnOnce(`project:${directory}`, "[topics] a folder's project couldn't be read:", e?.message ?? e);
    }
    if (slug && c.containers.has(slug)) slug = null;
    c.projectCache.set(directory, slug);
    return slug;
  }

  async function gather(runId) {
    const t = now();
    const since = t - SCOPE_WINDOW_MS;
    const [windows, allJobs, runs, sched, req, homes, coverageStart, containers] = await Promise.all([d.windows(), d.jobs(), d.routineRuns(), d.scheduleJobs(), d.requestFacts(), d.homes(), d.coverageStart ? d.coverageStart() : null, d.containers ? d.containers() : new Set()]);
    const requests = req.requests;
    const jobs = allJobs.filter((j) => j && typeof j === "object");
    const jobByChild = new Map();
    const jobChildren = new Set();
    for (const j of jobs) {
      if (!j.childSessionID) continue;
      jobChildren.add(j.childSessionID);
      if (!j.supersededBy) jobByChild.set(j.childSessionID, j);
    }
    const recentRuns = runs.filter((r) => r?.sessionID && ((r.queuedAt === undefined && r.startedAt === undefined) || Math.max(r.queuedAt ?? 0, r.startedAt ?? 0) >= since));
    const routineSessions = new Set(runs.map((r) => r?.sessionID).filter(Boolean));
    const ids = new Set();
    for (const w of windows) if (w.sessionId) ids.add(w.sessionId);
    for (const j of jobs) if (Math.max(j.createdAt ?? 0, j.startedAt ?? 0) >= since) [j.childSessionID, j.parentSessionID].filter(Boolean).forEach((x) => ids.add(x));
    for (const r of recentRuns) ids.add(r.sessionID);
    for (const r of requests) [r.sourceSession, ...r.childSessions].filter(Boolean).forEach((x) => ids.add(x));
    for (const id of [...ids]) for (const m of d.chainOf(id)) ids.add(m);
    const facts = await d.sessionFacts({ ids: [...ids], scanHomes: true });
    for (const id of facts.homeIds) for (const m of d.chainOf(id)) ids.add(m);
    const missing = [...ids].filter((id) => !facts.sessions[id]);
    if (missing.length) Object.assign(facts.sessions, (await d.sessionFacts({ ids: missing, scanHomes: false })).sessions);
    const sessions = facts.sessions;
    const present = [...ids].filter((id) => sessions[id]);
    const out = { runId, now: t, projectCache: new Map(), containers, homes, windows, jobs, jobByChild, jobChildren, routineSessions, routineRuns: runs, requests, sessions, present, totals: facts.totals, scheduled: scheduledTexts(sched), coverageStart: Number.isFinite(coverageStart) ? coverageStart : null };
    out.units = await discover(out);
    out.unitKindOf = new Map(out.units.flatMap((u) => u.sessions.map((x) => [x, u.kind])));
    return out;
  }

  /** The session lineage a session belongs to, oldest first, only sessions that exist. */
  function orderedChain(sid, sessions) {
    const members = [...new Set([sid, ...d.chainOf(sid)])].filter((m) => sessions[m]);
    if (members.length <= 1) return members.length ? members : [sid];
    const succ = new Map(members.map((m) => [m, d.successorOf(m)]));
    const hasPred = new Set([...succ.values()].filter((v) => v && members.includes(v)));
    const roots = members.filter((m) => !hasPred.has(m)).sort();
    const out = [];
    for (let at = roots[0]; at && members.includes(at) && !out.includes(at); at = succ.get(at)) out.push(at);
    for (const m of members.sort((a, b) => (sessions[a].createdAt ?? 0) - (sessions[b].createdAt ?? 0))) if (!out.includes(m)) out.push(m);
    return out;
  }

  async function discover(c) {
    const seen = new Set();
    const units = [];
    const windowed = new Set(c.windows.map((w) => w.sessionId).filter(Boolean));
    for (const sid of c.present) {
      if (seen.has(sid)) continue;
      const sessions = orderedChain(sid, c.sessions);
      sessions.forEach((s) => seen.add(s));
      const root = sessions[0];
      const liveEnd = sessions[sessions.length - 1];
      const rf = c.sessions[root];
      const role = sessionRole({
        sessionId: root,
        jobRecord: sessions.some((s) => c.jobChildren.has(s)),
        parentID: rf.parentID,
        routineRun: sessions.some((s) => c.routineSessions.has(s)) || !!rf.routineId,
        agentHome: isAgentHomeDir(rf.directory, c.homes),
      });
      const titles = [rf.title, ...sessions.map((s) => c.sessions[s].title)];
      const title = titles.find((t) => !isPlaceholderTitle(t)) ?? titles.find((t) => t) ?? "";
      const base = { root, sessions, liveEnd, role, title, directory: c.sessions[liveEnd].directory || rf.directory, windowed: sessions.some((s) => windowed.has(s)), createdAt: rf.createdAt ?? null };
      const allEmpty = sessions.every((s) => c.sessions[s].empty);
      if (role === "routineRun") units.push({ ...base, kind: role, project: await projectOfFolder(base.directory, c), stage: 1, key: unitKeyOf(null, root) });
      else if (role !== "chat") units.push({ ...base, kind: role, project: null, stage: 1, key: unitKeyOf(null, root) });
      else if (rf.internal) units.push({ ...base, kind: "internal", project: null, stage: 1, key: unitKeyOf(null, root) });
      else if (allEmpty) units.push({ ...base, kind: "empty", project: null, stage: 1, key: unitKeyOf(null, root) });
      else units.push(await classifyChat({ ...base, kind: "chat", stage: 0 }, c));
    }
    // the conversations changed most recently first: when a cost cap bites, it is the oldest that go without the model
    const touched = (u) => c.sessions[u.liveEnd]?.updatedAt ?? 0;
    units.sort((a, b) => a.stage - b.stage || touched(b) - touched(a) || (a.root < b.root ? -1 : 1));
    return units;
  }

  /** The project of a conversation and what that makes of it: placed, split across projects, or left alone. */
  async function classifyChat(u, c) {
    if (isLeadHomeDir(u.directory, c.homes)) {
      const chain = new Set(u.sessions);
      const projects = new Set();
      for (const j of c.jobs) if (chain.has(j.parentSessionID) && !noProject(jobProjectOf(j), c)) projects.add(jobProjectOf(j));
      for (const r of c.requests) if (chain.has(r.sourceSession)) for (const p of projectsOfRequest(r, c)) projects.add(p);
      const list = [...projects].sort();
      if (list.length === 0) return { ...u, project: null, projects: [], fromHome: true, key: unitKeyOf(null, u.root), leftReason: "a conversation of Manta's own with no project work" };
      return { ...u, project: list.length === 1 ? list[0] : null, projects: list, multi: list.length > 1, fromHome: true, key: unitKeyOf(list.length === 1 ? list[0] : null, u.root) };
    }
    const slug = await projectOfFolder(u.directory, c);
    if (!slug) return { ...u, project: null, projects: [], key: unitKeyOf(null, u.root), leftReason: "its folder is not in a project" };
    return { ...u, project: slug, projects: [slug], key: unitKeyOf(slug, u.root) };
  }

  // ---------- one unit ----------

  const liveFacts = () => d.live?.() ?? { running: new Set(), asks: new Map() };

  function childrenOf(u, c) {
    const chain = new Set(u.sessions);
    const out = new Map();
    const add = (sessionId, info) => !out.has(sessionId) && out.set(sessionId, { sessionId, ...info });
    for (const j of c.jobs) {
      if (!j.childSessionID || j.supersededBy || !chain.has(j.parentSessionID)) continue;
      add(j.childSessionID, jobChild(j));
    }
    for (const [sid, s] of Object.entries(c.sessions)) if (s.parentID && chain.has(s.parentID) && !c.jobChildren.has(sid)) add(sid, subagentChild(sid, s));
    for (const r of c.requests) {
      if (!chain.has(r.sourceSession)) continue;
      for (const sid of r.childSessions) {
        const j = c.jobByChild.get(sid);
        if (j) add(sid, jobChild(j));
        else if (c.sessions[sid]) add(sid, subagentChild(sid, c.sessions[sid]));
      }
    }
    return [...out.values()].sort((a, b) => (a.launchedAt ?? 0) - (b.launchedAt ?? 0) || (a.sessionId < b.sessionId ? -1 : 1));
  }
  const jobChild = (j) => ({ jobId: j.id, kind: "job", launchedAt: j.createdAt ?? j.startedAt ?? null, status: j.status ?? "unknown", endedAt: j.finishedAt ?? null, blocked: j.endedBlocked === true, title: j.title ?? j.name ?? "" });
  const subagentChild = (sid, s) => {
    const running = liveFacts().running.has(sid);
    return { jobId: null, kind: "subagent", launchedAt: s.createdAt ?? null, status: running ? "running" : "done", endedAt: running ? null : s.updatedAt ?? null, blocked: false, title: s.title ?? "" };
  };

  /** Read, classify and plan one conversation. Returns `{ state, plan, inputHash, error }` for the store. */
  async function planChat(u, c, run, existing = null) {
    const isLeadMulti = u.multi === true;
    if (u.leftReason) return saved({ ...stub(u, "leftAsIs", u.leftReason) });
    // One read, and one more if the first ran out of time: the first pass leaves what it read in the disk cache, so the second is usually quick.
    // A conversation that still can't be read in time is failed (no partial plan) and tried again by the next run.
    let read = null;
    let readError = "read budget";
    for (let attempt = 0; attempt < 2 && !read?.complete; attempt++) {
      try {
        read = await d.messages(u.sessions);
      } catch (e) {
        read = null;
        readError = e?.code === "timeout" || e?.code === "busy" ? "read budget" : `read failed: ${String(e?.message ?? e).slice(0, 160)}`;
        if (readError !== "read budget") break;
      }
    }
    if (!read?.complete) return { state: "failed", plan: null, inputHash: null, error: readError };
    const messages = u.sessions.flatMap((sid) => (read.sessions[sid] ?? []).map((m) => ({ ...m, sessionId: sid })));
    messages.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    const classify = createBackgroundClassifier({ originOf: d.originOf, commandOf: d.commandOf, coverageStart: c.coverageStart, scheduled: c.scheduled });
    const why = classify(messages);
    const humans = messages.map((m) => ({ ...m, bg: why.get(m.id) ?? null, origin: d.originOf(m.id)?.origin }));
    const chain = new Set(u.sessions);
    const requests = c.requests.filter((r) => chain.has(r.sourceSession));
    const prep = prepareChatUnit({ humans, requests, jobsByChild: c.jobByChild });
    if (prep.people.length === 0) return saved({ ...stub(u, "nothing", humans.length ? "no message typed by a person" : "no message at all"), background: { count: prep.background.length } });

    const children = childrenOf(u, c);
    const live = liveFacts();
    const unit = { key: u.key, root: u.root, sessions: u.sessions, liveEnd: u.liveEnd, title: u.title, project: u.project, fromHome: u.fromHome === true };
    const perGroupProject = isLeadMulti ? groupProjects(prep, c) : null;
    const contentHash = contentHashOf(unit, prep);
    const quietBucket = prep.people.length ? Math.floor((c.now - prep.people.at(-1).at) / 3_600_000 / 24) : 0;
    const inputHash = sha(contentHash, children.map((x) => [x.sessionId, x.status, x.endedAt]), [...live.asks].filter(([s]) => chain.has(s) || children.some((x) => x.sessionId === s)), [...live.running].filter((s) => chain.has(s) || children.some((x) => x.sessionId === s)), perGroupProject, Math.min(quietBucket, 3));
    const prev = d.store.previousUnit(u.key, { exceptRunId: run.runId });
    if (prev && prev.version === PLANNER_VERSION && prev.inputHash === inputHash && prev.plan) {
      return { state: "planned", plan: { ...prev.plan, model: { ...prev.plan.model, fresh: { calls: 0, inTokens: 0, outTokens: 0 } } }, inputHash };
    }

    // The model's answer, from the saved answers or (within the caps) from a call. A conversation that needs it and has none WAITS: it is saved with no
    // plan, its old rows stay as they are, and the sweep asks again. After WAITING_GIVE_UP_MS of waiting it becomes one closed "Earlier in …" topic.
    let model = null;
    let waitReason = null;
    const zero = { calls: 0, inTokens: 0, outTokens: 0 };
    const before = existing?.model?.fresh ?? zero;
    let fresh = { ...zero };
    const needs = prep.needModel || isLeadMulti;
    const waitedSince = existing?.waiting?.firstWaitAt ?? null;
    if (needs) {
      if (Number.isFinite(waitedSince) && c.now >= waitedSince + WAITING_GIVE_UP_MS) {
        model = { ok: true, topics: [], plainChat: [], earlier: prep.people.map((h) => h.id), windows: 0, gaveUp: true };
      } else {
        const cached = (await d.answerCache?.get(contentHash)) ?? (prev?.plan?.contentHash === contentHash ? prev.plan.modelResult : null);
        if (cached) model = cached;
        else if (!d.model) waitReason = "no writer";
        else {
          const r = await run.pass.runUnit({
            title: u.title,
            messages: prep.people.map((h) => ({ id: h.id, text: h.text, answer: h.answer, origin: h.origin })),
            groups: prep.groupHints,
            backgroundCount: prep.background.length,
            signal: abort.signal,
          });
          fresh = r.usage;
          if (r.ok) {
            model = { ok: true, topics: r.topics, plainChat: r.plainChat, earlier: r.earlier, windows: r.windows, usage: r.usage };
            await d.answerCache?.put(contentHash, model);
          } else if (r.reason === "stopped") return { state: "stopped" };
          else waitReason = r.reason; // a cap, the setting, a failed call: the next try asks again
        }
      }
    }
    const spent = { calls: before.calls + fresh.calls, inTokens: before.inTokens + fresh.inTokens, outTokens: before.outTokens + fresh.outTokens };
    if (needs && !model) {
      const at = c.now;
      const waiting = { reason: waitReason, attempts: (existing?.waiting?.attempts ?? 0) + 1, firstWaitAt: waitedSince ?? at, lastTryAt: at };
      return { state: "waiting", plan: { ...stub(u, "waiting", waitReason), waiting, contentHash, model: { fresh: spent } }, inputHash, error: waitReason };
    }
    const plan = assembleChatPlan({ unit, prep, model, perGroupProject, children, live, now: c.now });
    plan.model = { ...plan.model, fresh: spent, calls: model?.usage?.calls ?? 0, inTokens: model?.usage?.inTokens ?? 0, outTokens: model?.usage?.outTokens ?? 0, ...(model?.gaveUp ? { gaveUp: true } : {}) };
    const out = {
      ...stub(u, "sorted", plan.topics.length ? null : "every message is plain chat"),
      ...plan,
      model: plan.model,
      contentHash,
      modelResult: model?.ok && !model.gaveUp ? model : undefined,
      lastHumanAt: prep.people.at(-1).at,
      projects: u.projects,
    };
    return saved(out, inputHash);
  }

  /** The project of each group of a conversation whose work spans projects: the one most of its requests count as (a request counts as where its jobs ran, else its label). */
  function groupProjects(prep, c) {
    return prep.groups.map((g) => {
      const votes = {};
      for (const id of g.requestIds) {
        for (const p of projectsOfRequest(prep.rById.get(id), c)) votes[p] = (votes[p] ?? 0) + 1;
      }
      const best = Object.entries(votes).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
      return best ? best[0] : null;
    });
  }

  const stub = (u, disposition, reason) => ({ v: 1, kind: u.kind, disposition, reason: reason ?? null, unitKey: u.key, root: u.root, sessions: u.sessions, liveEnd: u.liveEnd, title: clipTitle(u.title, 120), project: u.project ?? null, projects: u.projects ?? [], directory: u.directory, fromHome: u.fromHome === true, windowed: u.windowed === true });
  const saved = (plan, inputHash = null) => ({ state: "planned", plan, inputHash: inputHash ?? sha(plan) });

  /** The units that need no message reading: jobs and subagents (attached from the chat plans), routine runs, agents' conversations, internal and empty ones. */
  function planOther(u, c, index) {
    if (u.kind === "routineRun") return saved(stub(u, "staysWithRoutine", "a routine run: it stays with its routine"));
    if (u.kind === "agentConversation") return saved(stub(u, "leftAsIs", "a specialist agent's conversation, readable from the agent's profile"));
    if (u.kind === "internal") return saved(stub(u, "nothing", "an internal session"));
    if (u.kind === "empty") return saved(stub(u, "nothing", "an empty conversation"));
    const sid = u.liveEnd;
    const job = u.sessions.map((s) => c.jobByChild.get(s)).find(Boolean);
    const parent = job?.parentSessionID ?? c.sessions[u.root]?.parentID ?? null;
    let at = index.attached.get(sid) ?? u.sessions.map((s) => index.attached.get(s)).find(Boolean) ?? null;
    let via = at?.via;
    if (!at && parent && index.attached.has(parent)) {
      at = index.attached.get(parent);
      via = "parent task";
    }
    const base = { ...stub(u, at ? "attached" : "unattached", null), parent, jobId: job?.id ?? null, jobProject: jobProjectOf(job) };
    if (at) return saved({ ...base, topicId: at.topicId, topicProject: at.project, via });
    // work started from a routine run belongs to its routine; work started by a Manta-internal conversation (the tracker's own) has no message of a person behind it
    const starterKind = parent ? c.unitKindOf.get(parent) : null;
    if (starterKind === "routineRun") return saved(stub(u, "staysWithRoutine", "work of a routine run: it stays with its routine"));
    if (starterKind === "internal") return saved({ ...base, reason: "started by one of Manta's own conversations (the tracker's), with no message of a person behind it" });
    const why = index.unattached.get(sid) ?? (parent ? (index.unitOfSession.get(parent) ? `its starter's conversation was not sorted (${index.unitOfSession.get(parent)})` : "its starter is not a conversation that gets sorted") : "no record of what started it");
    return saved({ ...base, reason: why });
  }

  /** Where each piece of agent work sits, from the chat plans of this run. */
  function attachIndex(runId) {
    const attached = new Map();
    const unattached = new Map();
    const unitOfSession = new Map();
    for (const u of d.store.unitsOfRun(runId, { state: "planned" })) {
      const p = u.plan;
      if (!p?.sessions) continue;
      if (p.kind === "chat" || p.kind === undefined) for (const s of p.sessions) unitOfSession.set(s, p.disposition === "sorted" ? "sorted" : `${p.disposition}: ${p.reason ?? ""}`.trim());
      for (const t of p.topics ?? []) for (const w of t.work ?? []) attached.set(w.sessionId, { topicId: t.id, project: t.project, via: w.via, messageId: w.messageId });
      for (const x of p.unattached ?? []) unattached.set(x.sessionId, x.reason);
    }
    return { attached, unattached, unitOfSession };
  }

  // ---------- project chats ----------

  /** Per project, the conversation with the most recent message typed by a person becomes the project chat; the runner-up is recorded. */
  function chooseThreads(runId) {
    const byProject = new Map();
    for (const u of d.store.unitsOfRun(runId, { state: "planned" })) {
      const p = u.plan;
      if (p?.kind !== "chat" || p.disposition !== "sorted" || p.fromHome || !p.project || !Number.isFinite(p.lastHumanAt)) continue;
      byProject.set(p.project, [...(byProject.get(p.project) ?? []), p]);
    }
    const threads = [];
    for (const [project, list] of [...byProject].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      list.sort((a, b) => b.lastHumanAt - a.lastHumanAt || (a.root < b.root ? -1 : 1));
      const pick = (p) => (p ? { unitKey: p.unitKey, root: p.root, liveEnd: p.liveEnd, title: p.title, lastHumanAt: p.lastHumanAt, humanMessages: p.humanMessages } : null);
      threads.push({ v: 1, kind: "thread", project, key: list[0].root, liveSessionId: list[0].liveEnd, chosen: pick(list[0]), runnerUp: pick(list[1]), candidates: list.length });
    }
    return threads;
  }

  // ---------- a run ----------

  function newPass(runId) {
    if (!d.model) return null;
    const used = d.store.unitsOfRun(runId).reduce((a, u) => {
      const f = u.plan?.model?.fresh;
      return f ? { calls: a.calls + f.calls, inTokens: a.inTokens + f.inTokens, outTokens: a.outTokens + f.outTokens } : a;
    }, { calls: 0, inTokens: 0, outTokens: 0 });
    return createModelPass({
      resolveWriter: d.model.resolveWriter,
      generate: d.model.generate,
      budget: d.model.budget ?? null,
      resort: d.store.resortOf?.(runId) != null,
      ledger: { usage: (day) => d.store.modelUsage(day), add: (day, u) => d.store.addModelUsage(day, u) },
      caps: d.model.caps,
      now,
      initial: used,
      log,
    });
  }

  async function continueRun(runRow, budgetMs) {
    const t0 = Date.now();
    if (!ctx || ctx.runId !== runRow.runId) ctx = await gather(runRow.runId);
    const c = ctx;
    const run = { runId: runRow.runId, pass: newPass(runRow.runId) };
    const have = new Set(d.store.unitsOfRun(runRow.runId).map((u) => u.unitKey));
    let index = null;
    for (const u of c.units) {
      if (have.has(u.key)) continue;
      if (Date.now() - t0 > budgetMs) return { finished: false };
      if (abort.signal.aborted) return { finished: false };
      let r;
      try {
        if (u.stage === 0) r = await planChat(u, c, run);
        else r = planOther(u, c, (index ??= attachIndex(runRow.runId)));
      } catch (e) {
        r = { state: "failed", plan: null, inputHash: null, error: String(e?.message ?? e).slice(0, 200) };
        log("[topics] a conversation couldn't be planned:", u.root, e?.message ?? e);
      }
      if (r.state === "stopped") return { finished: false };
      d.store.savePlanUnit({ runId: runRow.runId, unitKey: u.key, state: r.state, plan: r.plan, inputHash: r.inputHash, error: r.error ?? null });
    }
    // every unit has a row: choose the project chats, then close the run with its report
    for (const t of chooseThreads(runRow.runId)) d.store.savePlanUnit({ runId: runRow.runId, unitKey: `thread:${t.project}`, state: "planned", plan: t, inputHash: sha(t) });
    const finishedAt = now();
    const report = buildReport({ run: runRow, units: d.store.unitsOfRun(runRow.runId), context: c, finishedAt, caps: d.model?.caps, overLimit: overLimit() });
    d.store.finishRun(runRow.runId, report, finishedAt);
    d.store.pruneRuns();
    await writeReport(report);
    ctx = null;
    return { finished: true, report };
  }

  async function writeReport(report) {
    try {
      await d.writeReport?.(reportMarkdown(report));
    } catch (e) {
      log("[topics] the sorting report couldn't be written:", e?.message ?? e);
    }
  }

  /** What the budget gate let through over the plan's limits in a re-sort, logged once per run and carried in the report. */
  function overLimit() {
    const s = d.model?.summary?.() ?? null;
    if (s?.total > 0) log(`[topics] re-sort: ${s.total} model call(s) went ahead over a background-limit refusal (${Object.entries(s.byReason).map(([k, n]) => `${k}: ${n}`).join(", ")})`);
    return s?.total > 0 ? s : null;
  }

  // ---------- conversations that are waiting ----------

  /** A unit of a finished run that must be tried again: one waiting for the model (its plan stub says since when and how often it was tried). */
  const retryable = (u) => u.state === "waiting";
  const attempted = new Map(); // unit key -> when it was last tried in this process (a try that threw or could not read leaves nothing in the plan)
  const lastTried = (u) => Math.max(u.plan?.waiting?.lastTryAt ?? 0, attempted.get(u.unitKey) ?? 0);

  /**
   * One tick's work on a finished run that still has units waiting: the one tried longest ago, at most every `WAITING_RETRY_MS`, inside the same run's
   * caps. Returns null when nothing is waiting (the caller goes on to ask whether a new run is due).
   */
  async function retryWaiting(runRow) {
    const open = d.store.unitsOfRun(runRow.runId).filter(retryable);
    if (!open.length) return null;
    const due = open.filter((u) => lastTried(u) + WAITING_RETRY_MS <= now()).sort((a, b) => lastTried(a) - lastTried(b))[0];
    if (!due) return { skipped: "waiting" };
    if (abort.signal.aborted) return { finished: false };
    if (!ctx || ctx.runId !== runRow.runId || now() - ctx.now > 10 * 60_000) ctx = await gather(runRow.runId);
    const c = ctx;
    const u = c.units.find((x) => x.key === due.unitKey);
    if (!u || u.stage !== 0) {
      // the conversation is gone or is not a chat any more: its old rows stay as they are, and it is not asked about again
      d.store.savePlanUnit({ runId: runRow.runId, unitKey: due.unitKey, state: "failed", plan: null, inputHash: null, error: "the conversation is no longer there" });
      return { skipped: "waiting" };
    }
    attempted.set(due.unitKey, now());
    let r;
    try {
      r = await planChat(u, c, { runId: runRow.runId, pass: newPass(runRow.runId) }, due.plan);
    } catch (e) {
      log("[topics] a waiting conversation couldn't be planned:", u.root, e?.message ?? e);
      return { skipped: "waiting" };
    }
    if (r.state === "stopped") return { finished: false };
    if (r.state === "failed") return { skipped: "waiting" }; // its messages couldn't be read this time: it keeps waiting, with its first-wait time
    d.store.savePlanUnit({ runId: runRow.runId, unitKey: due.unitKey, state: r.state, plan: r.plan, inputHash: r.inputHash, error: r.error ?? null });
    // the report is rebuilt: the calls that went ahead over a refusal stay counted (the run's own, plus this retry's)
    const over = overLimit();
    const was = runRow.report?.run?.overLimit ?? null;
    const overAll = was || over ? { total: (was?.total ?? 0) + (over?.total ?? 0), byReason: Object.fromEntries([...Object.keys(was?.byReason ?? {}), ...Object.keys(over?.byReason ?? {})].map((k) => [k, (was?.byReason?.[k] ?? 0) + (over?.byReason?.[k] ?? 0)])) } : null;
    const report = buildReport({ run: runRow, units: d.store.unitsOfRun(runRow.runId), context: c, finishedAt: runRow.finishedAt ?? now(), caps: d.model?.caps, overLimit: overAll });
    d.store.setRunReport?.(runRow.runId, report);
    await writeReport(report);
    return { retried: due.unitKey, state: r.state };
  }

  const isDue = () => {
    const last = d.store.latestRun();
    return !last || last.version !== PLANNER_VERSION || now() - last.startedAt >= REPLAN_EVERY_MS;
  };

  async function tickInner(budgetMs) {
    try {
      d.store.ensure();
    } catch (e) {
      if (e instanceof TopicStoreError) {
        disabled = true;
        warnOnce("store", `[topics] the topic store can't be used (${e.code}); sorting is off until the box restarts:`, e.message);
        return { skipped: "store" };
      }
      throw e;
    }
    let runRow = d.store.unfinishedRun();
    if (runRow && runRow.version !== PLANNER_VERSION) {
      d.store.finishRun(runRow.runId, { superseded: true }); // an older planner's unfinished run is closed, not continued
      runRow = null;
    }
    if (!runRow) {
      const last = d.store.latestRun();
      if (last && last.version === PLANNER_VERSION && last.mode !== "undone" && last.finishedAt != null) {
        const retried = await retryWaiting(last);
        if (retried) return retried;
      }
      if (!isDue()) return { skipped: "not due" };
      // A box that applied an older planner's run re-sorts. Nothing is written, not even the run's own row, until a verified copy of the store exists.
      const applied = d.store.appliedRun();
      const resortFrom = applied && applied.version < PLANNER_VERSION ? applied : null;
      let backup = null;
      if (resortFrom) {
        backup = d.backup ? await d.backup({ toVersion: PLANNER_VERSION }) : { ok: false, reason: "no way to make a copy" };
        if (!backup.ok) {
          warnOnce(`backup:${backup.reason}`, `[topics] the re-sort waits: a copy of the topic store couldn't be made (${backup.reason}); it is tried again at the next sweep`);
          return { skipped: "no backup", reason: backup.reason };
        }
      }
      runRow = { runId: `run_${randomUUID().slice(0, 12)}`, version: PLANNER_VERSION, startedAt: now() };
      d.store.startRun(runRow);
      if (resortFrom) d.store.markResort({ runId: runRow.runId, fromRunId: resortFrom.runId, backup: backup.path ?? null, at: runRow.startedAt });
      ctx = null;
    }
    return continueRun(runRow, budgetMs);
  }

  /** One slice of work: start a run when one is due, or carry the unfinished one on. Never throws; never overlaps itself. */
  function tick({ budgetMs = tickBudgetMs, force = false } = {}) {
    if (disabled) return Promise.resolve({ skipped: "disabled" });
    if (inFlight) return inFlight.then(() => ({ skipped: "running" }));
    if (!force && bootDueAt !== null && now() < bootDueAt) return Promise.resolve({ skipped: "boot delay" });
    inFlight = (async () => {
      try {
        return await tickInner(budgetMs);
      } catch (e) {
        warnOnce(`tick:${e?.message}`, "[topics] sorting couldn't continue:", e?.message ?? e);
        return { error: String(e?.message ?? e) };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  return {
    /** Arm the first plan `delayMs` after now (not during startup). */
    start() {
      bootDueAt = now() + delayMs;
      abort = new AbortController();
      timer = setTimeout(() => void tick(), delayMs);
      timer.unref?.();
    },
    /** For the 60 s sweep: carries on an unfinished run, or starts one that is due, once the boot delay has passed. */
    sweep: () => tick(),
    tick,
    /** Plan one full run to the end now (the corpus script, tests). Resumes an unfinished run first. */
    async runToCompletion() {
      for (;;) {
        const r = await tick({ budgetMs: Infinity, force: true });
        if (r.finished || r.skipped || r.error) return r;
      }
    },
    /** Stop: in-flight model calls are aborted and the unit stays unplanned, so the next start resumes it. */
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      abort.abort();
    },
    isDisabled: () => disabled,
    /** Test seam: the estimate the report and the caps share. */
    estimateTokens,
  };
}
