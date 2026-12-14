// The Fleet page's read model (docs/superpowers/specs/2026-11-28-fleet-redesign.md §2.2): what is in progress or paused by the user,
// and what ended today with one plain sentence each. Pure shaping over task records — the I/O (stores, git, the registry) is the
// caller's (agents.mjs `fleetTasks`). Nothing here invents a status: a task is running, paused by the user, or ended one of four ways.

import { ARCHITECT_SLUG, LEAD_SLUG } from "../shared/agentsShared.mjs";
import { AGENT_PACKAGE_PREFIX } from "../shared/subagentSync.mjs";
import { displayTitle } from "./jobTitle.mjs";
import { jobModelOf, workedInPlace } from "./jobModel.mjs";
import { stillRunningText } from "../shared/jobEndFacts.mjs";
import { waitingWords } from "../shared/jobQueue.mjs";

/** Ended today holds at most this many rows (newest first). */
export const FLEET_ENDED_MAX = 50;

const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;
const firstLine = (text) => String(text ?? "").split("\n")[0].trim();

/** The start of the box's calendar day that `ms` falls in (box-local time). */
export function localMidnight(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** A task an agent started from its own conversation (agent chat tasks): it is its own row, in its own project. */
const isChatTask = (job) => job?.startedFrom === "agent-chat";
/** A task placed in its own project, away from the chat that asked (an agent's own start, or the lead's handoff naming a project): its own row there. */
const hasOwnPlace = (job) => isChatTask(job) || job?.startedFrom === "lead-handoff";

/** Who asked: a refresh / check-up task is a routine, an agent's own conversation asked for its task, a handoff is Manta (with its chat), anything else is the user. */
export function askedByOf(job) {
  if (job?.deliverResult === false) return { by: "routine" };
  if (isChatTask(job)) {
    const agent = typeof job.agent === "string" && job.agent.startsWith(AGENT_PACKAGE_PREFIX) ? job.agent.slice(AGENT_PACKAGE_PREFIX.length) : "";
    return { by: "agent-chat", agentSlug: agent, sessionId: typeof job.parentSessionID === "string" && job.parentSessionID ? job.parentSessionID : null };
  }
  if (job?.requestedBy === "manta") return { by: "manta", sessionId: typeof job.parentSessionID === "string" && job.parentSessionID ? job.parentSessionID : null };
  return { by: "you" };
}

const hasBranchWork = (job) => typeof job?.branch === "string" && job.branch !== "" && Number(job.filesChanged) > 0;
const INTERRUPTED_RE = /^interrupted|cut off|upgrade/i;

/** The technical record shown in Details: the reason, the files, the branch. */
function factsOf(job, verdict) {
  const parts = [];
  if (job.status === "stopped") parts.push(job.error === "stopped by user" ? "Stopped by you" : firstLine(job.error) || "Stopped");
  else if (job.status === "failed") {
    if (job.endReason === "time-limit") parts.push("Hit its time limit");
    else if (job.endReason === "stalled") parts.push("Stalled: no progress for 15 minutes");
    else parts.push(`Failed: ${firstLine(job.error).slice(0, 160) || "no reason recorded"}`);
  } else if (job.endedBlocked === true) parts.push("Ended on a decision for you");
  const files = Number(job.filesChanged) > 0 ? `${plural(Number(job.filesChanged), "file")} changed` : job.status === "done" && !workedInPlace(job) ? "No files changed" : null;
  if (files) parts.push(files);
  if (typeof job.branch === "string" && job.branch) parts.push(`branch ${job.branch}${verdict === "landed" ? " (in the project)" : verdict === "unmerged" ? " (not in the project yet)" : ""}`);
  return parts.join(" · ") || "No details recorded";
}

/**
 * The badge and the one sentence of an ended task, from what the box recorded only.
 * @param {object} ctx `verdict`: "landed" | "unmerged" | "unknown" | null for its branch; `proposalWaiting`: a change it proposed waits for a click;
 *   `stillNeedsYou`: it is still an item in Needs you.
 * @returns {{ outcome: "done"|"didnt-finish"|"interrupted"|"stopped", sentence: string, facts: string, stillRunning?: string }}
 */
export function endedOutcome(job, { verdict = null, proposalWaiting = false, stillNeedsYou = false } = {}) {
  const facts = factsOf(job, verdict);
  // what the box saw still running when it ended (a fact, shown under the sentence wherever the sentence is)
  const stillRunning = stillRunningText(job.commandsAtEnd, job.finishedAt);
  const out = (outcome, sentence) => ({ outcome, sentence, facts, ...(stillRunning ? { stillRunning } : {}) });
  // an ordinary end is described in the agent's own words (its last report's label, else the first line of its final message); the box's
  // sentence is only what is left when there are none
  const own = typeof job.endLine === "string" && job.endLine ? job.endLine : null;
  const ended = (boxSentence) => out("done", own ?? boxSentence);
  if (job.status === "stopped") {
    if (job.error === "stopped by user") return out("stopped", "You stopped it. What it had done so far is kept.");
    return out("interrupted", "It was paused for over 7 days, so Manta stopped it.");
  }
  if (job.status === "failed") {
    if (job.endReason === "time-limit") return out("didnt-finish", "It ran out of time.");
    if (job.endReason === "stalled") return out("didnt-finish", "It stopped making progress.");
    if (INTERRUPTED_RE.test(String(job.error ?? ""))) return out("interrupted", "It was cut off when the box restarted.");
    return out("didnt-finish", "It hit a problem and stopped.");
  }
  if (job.endedBlocked === true) return out("didnt-finish", stillNeedsYou ? "It stopped to ask for your decision. It's in Needs you." : "It stopped to ask for a decision.");
  if (proposalWaiting) return out("done", "It suggests a change that needs your approval.");
  if (hasBranchWork(job)) {
    if (verdict === "landed") return ended("Its changes are in the project.");
    if (verdict === "unmerged") return ended("Its changes are on a branch, not in the project yet.");
    return ended(`It finished and changed ${plural(Number(job.filesChanged), "file")}.`);
  }
  if (job.deliverResult === false) return ended("It finished its scheduled work.");
  return ended("Its report is in the chat that asked.");
}

const startedOf = (job) => job.startedAt ?? job.createdAt ?? 0;
/** A time the box recorded for when work began: a real past instant, else null (0, missing, NaN and the future are not start times). */
const validStart = (ms, now) => (Number.isFinite(ms) && ms > 0 && ms <= now ? ms : null);
const UNTITLED_SESSION = "Untitled session";
const isEnded = (j) => j.status === "done" || j.status === "failed" || j.status === "stopped";

/** A tree node's descendants, pre-order; a node `skip` names is left out with everything beneath it. */
function descendantsOf(node, skip = () => false) {
  const out = [];
  const walk = (n) => {
    for (const c of n.children ?? []) {
      if (skip(c)) continue;
      out.push(c);
      walk(c);
    }
  };
  walk(node);
  return out;
}

/** Where a tree root's work happens: its window's folder, else its job's folder, else the workspace's default folder. */
function rootDirectory(project, root, job) {
  const win = root.windowIndex != null ? (project.windows ?? []).find((w) => w.index === root.windowIndex) : null;
  return win?.paneCurrentPath || job?.parentDirectory || project.defaultCwd || null;
}

/**
 * @param {object} a
 * @param {object[]} a.rounds the newest round of every task (specialist tasks only)
 * @param {(job) => string|null} a.slugOfJob
 * @param {(job) => {slug: string, name: string}|null} a.projectOf the registry project owning the task's folder
 * @param {(job) => "landed"|"unmerged"|"unknown"|null} a.verdictOf the branch verdict (null: not asked)
 * @param {(job) => boolean} a.proposalWaiting
 * @param {(job) => boolean} a.stillNeedsYou
 * @param {number} a.boxRunning running jobs box-wide, of every kind (what the cap counts)
 * @param {number} a.cap
 * @param {string[]} [a.queueOrder] the ids of every queued task on the box, oldest first: a queued task is a row of its own whose one-liner says its place in line
 * @param {(target: {sessionId: string|null, jobProgress: object|null, job: object|null}) => string} [a.lineOf] the one-liner of a row
 * @param {object|null} [a.sessions] the session tree (spec §5b): rows are working top-level sessions, jobs beneath one are its `subs`.
 *   `{ projects, statusOf(sid) → {running, busy, startedAt}, agentOfSession(sid) → slug|null, projectOfDir(dir) → {slug, name}|null, lineOf? }`
 *   `projects` is the annotated session list (each with its `tree`). Absent (an older tree, not hydrated): every job is a row.
 */
export function shapeFleetTasks({ rounds, now, slugOfJob, projectOf, verdictOf, proposalWaiting, stillNeedsYou, boxRunning, cap, lineOf: lineOfDep, sessions = null, queueOrder = [] }) {
  const lineOf = sessions?.lineOf ?? lineOfDep ?? (() => "");
  rounds = rounds.filter((j) => j?.specialist === true);
  const jobById = new Map(rounds.map((j) => [j.id, j]));
  const statusOf = (sid) => (sid ? (sessions?.statusOf?.(sid) ?? {}) : {});
  /** When a session's work began: its running turn's start, else a start recorded elsewhere (a routine run's own); null when the box has none. */
  const sessionStart = (sid) => validStart(statusOf(sid).startedAt, now) ?? validStart(sid ? sessions?.startedAtOf?.(sid) : null, now);
  // An agent's task that is running or paused (a handoff from the lead, a task from an agent's own conversation) is its OWN row — the
  // agent doing the work — so the row of the session that started it never lists it (nor anything beneath it). A finished one is not
  // lifted: it stays a "finished" item in its parent's subs.
  const isLiveJobNode = (n) => {
    const j = n?.job ? jobById.get(n.job.id) : null;
    return !!j && (j.status === "running" || j.status === "paused");
  };
  const isLiftedNode = (n) => !!n?.job && (hasOwnPlace(jobById.get(n.job.id)) || isLiveJobNode(n));
  const jobNodes = new Map(); // job id → its tree node (its subagents are that row's subs)
  const collectJobNodes = (n) => {
    for (const c of n.children ?? []) {
      if (isLiftedNode(c)) jobNodes.set(c.job.id, c);
      collectJobNodes(c);
    }
  };
  /** An Architect task is team maintenance: in no project, even when it was started with one (so its trials copy that project). */
  const isMaintenance = (j) => slugOfJob(j) === ARCHITECT_SLUG;
  /** The project a row shows: the task's own (an agent-chat task names it), else the one owning its folder; none for the Architect's. */
  const projectFor = (j) => (isMaintenance(j) ? null : hasOwnPlace(j) && j.project?.slug && j.project?.name ? { slug: j.project.slug, name: j.project.name } : projectOf(j));

  // ---- the session tree: every root with what is beneath it ----
  const entries = []; // { key, project, root, below: [node], lifted: Set<job id> }
  const rootOf = new Map(); // session id → entry
  for (const p of sessions?.projects ?? []) {
    for (const root of p.tree ?? []) {
      if (!root?.sessionId) continue; // a terminal window has no session: never a row
      collectJobNodes(root);
      const below = descendantsOf(root, isLiftedNode);
      // agent tasks lifted out beneath this root: whatever busy it reports is theirs, not the root's own work
      const lifted = new Set(descendantsOf(root).filter(isLiveJobNode).map((n) => n.job.id));
      const entry = { key: root.sessionId, project: p, root, below, lifted };
      for (const n of [root, ...below]) if (n.sessionId) rootOf.set(n.sessionId, entry);
      entries.push(entry);
    }
  }
  const entryOfJob = (j) => (sessions ? (rootOf.get(j.childSessionID) ?? rootOf.get(j.parentSessionID) ?? null) : null);
  const ownRootJobIds = new Set(entries.map((e) => e.root.job?.id).filter(Boolean));

  const askedFor = (j) => askedByOf(j);
  const jobBase = (job) => {
    const project = projectFor(job);
    return {
      jobId: job.id,
      rootJobId: job.rootJobId ?? job.id,
      title: displayTitle(job),
      agentSlug: slugOfJob(job) ?? "",
      project: project?.slug ?? null,
      projectName: project?.name ?? null,
      startedAt: startedOf(job),
      branch: typeof job.branch === "string" && job.branch ? job.branch : null,
      askedBy: askedFor(job),
      model: jobModelOf(job),
    };
  };

  /** A job beneath a session: title and where it stands. */
  const subOfJob = (j) => ({
    key: j.id,
    title: displayTitle(j),
    status: j.status === "paused" ? "paused-by-you" : j.status === "running" ? "in-progress" : j.status === "done" ? "finished" : "didnt-finish",
    jobId: j.id,
    agentSlug: slugOfJob(j),
  });
  /** A tree node beneath a session (a subagent, a job's session, a linked session). */
  const subOfNode = (n) => {
    const j = n.job ? jobById.get(n.job.id) : null;
    const js = n.job?.status ?? j?.status ?? null;
    const st = statusOf(n.sessionId);
    const status = js === "paused" ? "paused-by-you" : js === "running" || (!js && (st.running || st.busy)) ? "in-progress" : js === "failed" || js === "stopped" ? "didnt-finish" : "finished";
    return {
      key: n.job?.id ?? n.sessionId ?? n.key,
      title: (j ? displayTitle(j) : String(n.title ?? "").trim()) || UNTITLED_SESSION,
      status,
      jobId: n.job?.id ?? null,
      agentSlug: j ? slugOfJob(j) : null,
    };
  };

  // ---- every running or paused agent task is a row: its own tree root, else a row of its own (never folded under the session that started it) ----
  const orphans = [];
  // (a queued task has no session yet: it is a row of its own, working in the sense that it is in line)
  const live = rounds.filter((j) => j.status === "running" || j.status === "paused" || j.status === "queued");
  for (const j of live) {
    if (ownRootJobIds.has(j.id)) continue;
    orphans.push(j);
    const parent = entryOfJob(j);
    if (parent) parent.lifted.add(j.id);
  }

  const oldestStart = (list) => list.filter((x) => x != null).reduce((a, b) => (a == null || b < a ? b : a), null);
  const running = [];
  for (const entry of entries) {
    const { root, project: p } = entry;
    const rootJob = root.job ? (jobById.get(root.job.id) ?? null) : null;
    const rootJobStatus = root.job?.status ?? rootJob?.status ?? null;
    const subs = entry.below.map(subOfNode);
    const own = statusOf(root.sessionId);
    // `busy` also counts what runs beneath: when that is agent tasks, they are rows of their own and the root is not working
    const anyRunning = own.running === true || (own.busy === true && entry.lifted.size === 0) || rootJobStatus === "running" || subs.some((s) => s.status === "in-progress");
    const anyPaused = rootJobStatus === "paused" || subs.some((s) => s.status === "paused-by-you");
    if (!anyRunning && !anyPaused) continue;
    const paused = !anyRunning;
    const isTask = root.job != null;
    const dir = rootDirectory(p, root, rootJob);
    const proj = rootJob && isMaintenance(rootJob) ? null : ((rootJob ? projectFor(rootJob) : null) ?? sessions.projectOfDir?.(dir) ?? null);
    // when it was paused: the row's own job, else the newest pause among the jobs beneath it
    const pausedBeneath = entry.below.map((n) => (n.job ? jobById.get(n.job.id) : null)).filter((j) => j?.status === "paused");
    const pausedAt = paused ? (rootJob?.pausedAt ?? pausedBeneath.map((j) => j.pausedAt ?? 0).sort((a, b) => b - a)[0] ?? null) : null;
    running.push({
      key: isTask ? root.job.id : root.sessionId,
      kind: isTask ? "task" : "chat",
      sessionId: root.sessionId,
      window: root.kind === "window" && root.windowIndex != null ? { tmuxSession: p.tmuxSession, index: root.windowIndex } : null,
      jobId: isTask ? root.job.id : "",
      rootJobId: isTask ? (rootJob?.rootJobId ?? root.job.id) : "",
      title: isTask ? (rootJob ? displayTitle(rootJob) : String(root.title ?? "").trim() || UNTITLED_SESSION) : String(root.title ?? "").trim() || UNTITLED_SESSION,
      oneLiner: lineOf({ sessionId: root.sessionId, jobProgress: rootJob?.jobProgress ?? null, job: rootJob }) || "",
      agentSlug: (rootJob ? slugOfJob(rootJob) : null) ?? sessions.agentOfSession?.(root.sessionId) ?? LEAD_SLUG,
      project: proj?.slug ?? null,
      projectName: proj?.name ?? (rootJob && isMaintenance(rootJob) ? null : p.tmuxSession),
      // a chat row: its own turn's start; else (busy only through what runs beneath it) the oldest start beneath; else none — never 0
      startedAt: rootJob ? startedOf(rootJob) : (sessionStart(root.sessionId) ?? oldestStart(entry.below.filter((n) => statusOf(n.sessionId).running === true).map((n) => sessionStart(n.sessionId)))),
      branch: typeof rootJob?.branch === "string" && rootJob.branch ? rootJob.branch : null,
      model: rootJob ? jobModelOf(rootJob) : null,
      askedBy: rootJob ? askedFor(rootJob) : { by: "you" },
      status: paused ? "paused-by-you" : "in-progress",
      pausedAt: paused ? pausedAt : null,
      subs,
    });
  }
  for (const j of orphans) {
    running.push({
      ...jobBase(j),
      key: j.id,
      kind: "task",
      sessionId: j.status === "queued" ? null : (j.childSessionID ?? null),
      window: null,
      oneLiner: j.status === "queued" ? waitingWords({ position: queueOrder.indexOf(j.id) + 1 || null, waitReason: j.waitReason }) : lineOf({ sessionId: j.childSessionID ?? null, jobProgress: j.jobProgress ?? null, job: j }) || "",
      status: j.status === "paused" ? "paused-by-you" : "in-progress",
      pausedAt: j.status === "paused" ? (j.pausedAt ?? null) : null,
      subs: jobNodes.has(j.id) ? descendantsOf(jobNodes.get(j.id), isLiftedNode).map(subOfNode) : [],
    });
  }
  running.sort((a, b) => (a.status === b.status ? (b.startedAt ?? 0) - (a.startedAt ?? 0) : a.status === "in-progress" ? -1 : 1));

  // ---- Ended today: one row per top-level session (its ended jobs beneath it); a job without a placed session is its own row ----
  const since = localMidnight(now);
  const endedJobs = rounds.filter((j) => isEnded(j) && (j.finishedAt ?? 0) >= since).sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  const groups = new Map(); // group key → { entry|null, jobs: newest first }
  for (const j of endedJobs) {
    const entry = entryOfJob(j);
    const own = entry && !hasOwnPlace(j) && entry.root.job?.id !== j.id ? entry : null;
    const key = own ? `s:${own.key}` : `j:${j.id}`;
    const g = groups.get(key) ?? { entry: own, jobs: [] };
    g.jobs.push(j);
    groups.set(key, g);
  }
  const ended = [...groups.values()].slice(0, FLEET_ENDED_MAX).map(({ entry, jobs }) => {
    const newest = jobs[0];
    const outcome = endedOutcome(newest, { verdict: verdictOf(newest), proposalWaiting: proposalWaiting(newest), stillNeedsYou: stillNeedsYou(newest) });
    const base = jobBase(newest);
    const common = { ...base, endedAt: newest.finishedAt ?? 0, startedAt: Math.min(...jobs.map(startedOf)), ...outcome };
    if (!sessions) return { ...common, key: newest.id, kind: "task", sessionId: newest.childSessionID ?? null, window: null, subs: [] };
    if (!entry) return { ...common, key: newest.id, kind: "task", sessionId: newest.childSessionID ?? null, window: null, subs: [] };
    const { root, project: p } = entry;
    const proj = sessions.projectOfDir?.(rootDirectory(p, root, null)) ?? null;
    return {
      ...common,
      key: root.sessionId,
      kind: "chat",
      sessionId: root.sessionId,
      window: root.kind === "window" && root.windowIndex != null ? { tmuxSession: p.tmuxSession, index: root.windowIndex } : null,
      title: String(root.title ?? "").trim() || UNTITLED_SESSION,
      agentSlug: sessions.agentOfSession?.(root.sessionId) ?? LEAD_SLUG,
      project: proj?.slug ?? base.project,
      projectName: proj?.name ?? base.projectName ?? p.tmuxSession,
      subs: jobs.map(subOfJob),
    };
  });
  ended.sort((a, b) => b.endedAt - a.endedAt);

  return { asOf: now, running, ended, cap, full: boxRunning >= cap };
}

/**
 * The task events of every project for the summary writer's timeline (relevance spec 2026-11-30 §5.1): for each agent task a "started" event and,
 * once it is over, an "ended" one, newest first inside each project, only what falls inside the window. `by` is who started it, from what the record
 * itself says and nothing else: `manta-handoff` (a handoff the record says Manta requested), `agent-chat` (an agent from its own conversation) or
 * `routine`; a task with no such record has NO `by` — it is never presented as the owner's (what the owner wrote is on the timeline as the owner's
 * own recorded messages). An ended event carries its outcome word only; its "in the project" word is asked of git by the writer for the tasks it reads
 * (`recentEndedOf`), never here. Titles and times only — no error text, result or branch.
 * @param {object} a
 * @param {object[]} a.rounds the newest round of every task
 * @param {number} a.since
 * @param {(job) => string|null} a.slugOfJob
 * @param {(job) => {slug: string}|null} a.projectOf
 * @returns {Record<string, object[]>} by project slug
 */
export function jobEventsOf({ rounds, since, slugOfJob, projectOf }) {
  const out = {};
  for (const job of rounds ?? []) {
    if (job?.specialist !== true) continue;
    const slug = projectOf(job)?.slug;
    if (!slug) continue;
    const asked = askedByOf(job).by;
    const by = asked === "routine" || asked === "agent-chat" ? asked : asked === "manta" ? "manta-handoff" : null;
    const title = displayTitle(job);
    const list = (out[slug] ??= []);
    const startedAt = startedOf(job);
    if (startedAt > 0 && startedAt >= since) list.push({ kind: "task-started", at: startedAt, ...(by ? { by } : {}), title, agentSlug: slugOfJob(job) ?? "", jobId: job.id });
    if (isEnded(job) && Number.isFinite(job.finishedAt) && job.finishedAt >= since) list.push({ kind: "task-ended", at: job.finishedAt, title, outcome: endedOutcome(job).outcome, inProject: "unknown", jobId: job.id });
  }
  for (const [slug, list] of Object.entries(out)) {
    if (list.length === 0) delete out[slug];
    else list.sort((a, b) => b.at - a.at);
  }
  return out;
}

const PROJECT_RECENT_MS = 7 * 86_400_000;

/**
 * The Projects overview's `projects` list (spec 2026-11-29-fleet-projects-overview.md §6.6): every project with a running or paused
 * row, a task started or ended in the last 7 days, or a decision waiting (`decisionProjects`: slug → name). The renderer works the
 * status, order and sections out from it; the summary text comes from `summaryOf` (the writer's store — never waited for).
 * @param {object} a
 * @param {object[]} a.rounds the newest round of every task
 * @param {object[]} a.running the `running` rows of `shapeFleetTasks`
 * @param {(job) => {slug: string, name: string}|null} a.projectOf
 * @param {Map<string, string>} a.decisionProjects
 * @param {Map<string, string>} [a.scheduledProjects] slug → name of every project with an enabled routine or scheduled task (§13.4): listed,
 *   flagged `scheduled`, so the page can show it under Quiet and the writer can write it
 * @param {(slug: string) => object|null} a.summaryOf
 */
export function shapeFleetProjects({ rounds, now, running, projectOf, verdictOf, proposalWaiting, stillNeedsYou, decisionProjects, scheduledProjects, itemProjects, summaryOf }) {
  const since = now - PROJECT_RECENT_MS;
  const found = new Map(); // slug → { name, activeWithin7d, scheduled, last: job|null }
  const entry = (slug, name) => {
    const e = found.get(slug) ?? { name, activeWithin7d: false, scheduled: false, last: null };
    if (name && (!e.name || e.name === slug)) e.name = name;
    found.set(slug, e);
    return e;
  };
  for (const row of running ?? []) if (row.project) entry(row.project, row.projectName ?? row.project);
  for (const [slug, name] of decisionProjects ?? []) entry(slug, name);
  for (const [slug, name] of scheduledProjects ?? []) entry(slug, name).scheduled = true;
  for (const [slug, name] of itemProjects ?? []) entry(slug, name); // a project with work in the tracker is listed whatever else is going on
  for (const job of (rounds ?? []).filter((j) => j?.specialist === true)) {
    const project = projectOf(job);
    if (!project?.slug) continue;
    const ended = isEnded(job);
    const recentStart = startedOf(job) >= since;
    const recentEnd = ended && (job.finishedAt ?? 0) >= since;
    const live = job.status === "running" || job.status === "paused";
    if (!live && !recentStart && !recentEnd && !found.has(project.slug)) continue;
    const e = entry(project.slug, project.name);
    if (recentStart || recentEnd) e.activeWithin7d = true;
    if (recentEnd && (!e.last || (job.finishedAt ?? 0) > (e.last.finishedAt ?? 0))) e.last = job;
  }
  return [...found.entries()]
    .map(([slug, e]) => ({
      slug,
      name: e.name || slug,
      summary: summaryOf?.(slug) ?? null,
      lastEnded: e.last
        ? { title: displayTitle(e.last), sentence: endedOutcome(e.last, { verdict: verdictOf?.(e.last) ?? null, proposalWaiting: proposalWaiting?.(e.last) ?? false, stillNeedsYou: stillNeedsYou?.(e.last) ?? false }).sentence, endedAt: e.last.finishedAt ?? 0, endedOnDecision: e.last.endedBlocked === true }
        : null,
      activeWithin7d: e.activeWithin7d,
      scheduled: e.scheduled,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * One project's tasks that ended in the last 7 days, newest first (the summary writer's "what landed" input): id, title, outcome, the one
 * outcome sentence of each, and `inProject` (§13.2) — whether its changes are in the project: "yes" for a task that ended Done whose branch
 * has landed, "no" for a branch still waiting, "unknown" for anything else (no branch work, not Done, git couldn't say). The only "merged"
 * fact the writer is given.
 * @param {object} a
 * @param {string} a.slug
 * @param {number} [a.limit]
 */
export function recentEndedOf({ rounds, now, slug, projectOf, verdictOf, proposalWaiting, stillNeedsYou, limit = 15 }) {
  const since = now - PROJECT_RECENT_MS;
  return (rounds ?? [])
    .filter((j) => j?.specialist === true && isEnded(j) && (j.finishedAt ?? 0) >= since && projectOf(j)?.slug === slug)
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    .slice(0, limit)
    .map((job) => {
      const verdict = verdictOf?.(job) ?? null;
      const o = endedOutcome(job, { verdict, proposalWaiting: proposalWaiting?.(job) ?? false, stillNeedsYou: stillNeedsYou?.(job) ?? false });
      const inProject = o.outcome === "done" && verdict === "landed" ? "yes" : verdict === "unmerged" ? "no" : "unknown";
      // the page's own sentence for a task that stopped on a decision nobody is waiting on any more ("It stopped to ask for a decision.")
      // reads, to a writer, as a decision still open; here it says what is true — nothing is waiting on the owner for it
      const stoppedForNothing = job.status !== "stopped" && job.status !== "failed" && job.endedBlocked === true && !(stillNeedsYou?.(job) ?? false);
      const sentence = stoppedForNothing ? "It stopped to ask for a decision; nothing is waiting on you for it now." : o.sentence;
      return { id: job.id, title: displayTitle(job), outcome: o.outcome, sentence, endedAt: job.finishedAt ?? 0, inProject };
    });
}
