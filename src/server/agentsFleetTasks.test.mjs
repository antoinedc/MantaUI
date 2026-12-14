// The Fleet page's read model (docs/superpowers/specs/2026-11-28-fleet-redesign.md §2.2): what is in progress or paused by the
// user, and what ended today with one plain sentence each. Pure shaping over task records; no stores, no git.
import { test } from "node:test";
import assert from "node:assert/strict";
import { askedByOf, endedOutcome, jobEventsOf, localMidnight, shapeFleetProjects, shapeFleetTasks, FLEET_ENDED_MAX } from "./agentsFleetTasks.mjs";

const NOW = new Date(2026, 10, 28, 15, 30).getTime(); // a Saturday afternoon, box-local
const MIN = 60_000;
const HOUR = 60 * MIN;

let n = 0;
const job = (over = {}) => {
  const id = over.id ?? `job_${++n}`;
  return {
    id,
    rootJobId: id,
    name: "fix the build",
    agent: "agent-dev",
    specialist: true,
    parentSessionID: "ses_chat",
    parentDirectory: "/repo/site",
    status: "done",
    isolation: "worktree",
    branch: null,
    filesChanged: null,
    createdAt: NOW - 3 * HOUR,
    startedAt: NOW - 3 * HOUR,
    finishedAt: NOW - HOUR,
    result: "Done.",
    error: null,
    ...over,
  };
};

const slugOf = (j) => (typeof j.agent === "string" ? j.agent.replace(/^agent-/, "") : null);
const shape = (jobs, over = {}) =>
  shapeFleetTasks({
    rounds: jobs,
    now: NOW,
    slugOfJob: slugOf,
    projectOf: () => ({ slug: "site-aaaaaaaaaa", name: "Site" }),
    verdictOf: () => null,
    proposalWaiting: () => false,
    stillNeedsYou: () => false,
    boxRunning: 0,
    cap: 10,
    ...over,
  });

test("localMidnight: the start of the box's calendar day", () => {
  assert.equal(localMidnight(NOW), new Date(2026, 10, 28).getTime());
});

test("askedByOf: a refresh / check-up task is a routine, a handoff is Manta (with its chat), the rest is the user", () => {
  assert.deepEqual(askedByOf(job({ deliverResult: false })), { by: "routine" });
  assert.deepEqual(askedByOf(job({ requestedBy: "manta" })), { by: "manta", sessionId: "ses_chat" });
  assert.deepEqual(askedByOf(job({ requestedBy: "manta", parentSessionID: "" })), { by: "manta", sessionId: null });
  assert.deepEqual(askedByOf(job()), { by: "you" });
});

test("shapeFleetTasks: running and paused tasks only; paused is 'paused by you'; newest first within a status", () => {
  const out = shape([
    job({ id: "r1", status: "running", finishedAt: null, startedAt: NOW - 10 * MIN, branch: "agent/dev/a" }),
    job({ id: "p1", status: "paused", finishedAt: null, pausedAt: NOW - 2 * HOUR }),
    job({ id: "r2", status: "running", finishedAt: null, startedAt: NOW - 5 * MIN }),
    job({ id: "d1" }),
    job({ id: "x", status: "running", specialist: false, finishedAt: null }),
  ]);
  assert.deepEqual(out.running.map((t) => [t.jobId, t.status]), [["r2", "in-progress"], ["r1", "in-progress"], ["p1", "paused-by-you"]]);
  const p = out.running.find((t) => t.jobId === "p1");
  assert.equal(p.pausedAt, NOW - 2 * HOUR);
  const r1 = out.running.find((t) => t.jobId === "r1");
  assert.deepEqual(
    { title: r1.title, agentSlug: r1.agentSlug, project: r1.project, projectName: r1.projectName, branch: r1.branch, startedAt: r1.startedAt },
    { title: "fix the build", agentSlug: "dev", project: "site-aaaaaaaaaa", projectName: "Site", branch: "agent/dev/a", startedAt: NOW - 10 * MIN },
  );
  assert.deepEqual(out.running.map((t) => t.jobId).includes("x"), false, "not a specialist task");
});

test("shapeFleetTasks: a queued task is a row of its own that says its place in line; it has no session to read", () => {
  const first = job({ id: "job_q1", status: "queued", queuedAt: NOW - 2 * MIN, createdAt: NOW - 2 * MIN, startedAt: null, finishedAt: null, childSessionID: "ses_never" });
  const second = job({ id: "job_q2", status: "queued", queuedAt: NOW - MIN, createdAt: NOW - MIN, startedAt: null, finishedAt: null, childSessionID: "ses_never2", waitReason: "budget" });
  const asked = [];
  const { running } = shape([first, second, job({ status: "running", finishedAt: null })], { queueOrder: ["job_q1", "job_q2"], lineOf: (t) => (asked.push(t.sessionId), "reading the spec") });
  const rows = Object.fromEntries(running.map((r) => [r.jobId, r]));
  assert.equal(rows.job_q1.oneLiner, "Waiting for a slot · 1st in line");
  assert.equal(rows.job_q2.oneLiner, "Waiting for the background budget");
  assert.deepEqual([rows.job_q1.status, rows.job_q1.kind, rows.job_q1.sessionId, rows.job_q1.startedAt], ["in-progress", "task", null, NOW - 2 * MIN]);
  assert.equal(asked.includes("ses_never") || asked.includes("ses_never2"), false, "the line of a session that doesn't exist yet is never read");
  assert.equal(running.length, 3);
});

test("shapeFleetTasks: a row's title is plain words — the stored title, a handoff's own title, or the first sentence of the prompt — never the slug", () => {
  const out = shape([
    job({ id: "t1", status: "running", finishedAt: null, name: "build-the-fleet-needs-you-redesign", request: "Build the Fleet / Needs you redesign", requestedBy: "manta" }),
    job({ id: "t2", status: "running", finishedAt: null, name: "you-are-implementing-pr", title: "Implement the Fleet redesign", request: undefined }),
    job({ id: "t3", status: "running", finishedAt: null, name: "mantaui-repo-github-com-antoined", prompt: "MantaUI repo (github.com/antoinedc/MantaUI). The Fleet redesign is merged." }),
  ]);
  const title = (id) => out.running.find((t) => t.jobId === id).title;
  assert.equal(title("t1"), "Build the Fleet / Needs you redesign");
  assert.equal(title("t2"), "Implement the Fleet redesign");
  assert.equal(title("t3"), "MantaUI repo (github.com/antoinedc/MantaUI)");
  const endedOne = shape([job({ id: "e1", name: "audit-the-head-tags-on", request: "Audit the head tags on the pricing page. Then the blog." })]);
  assert.equal(endedOne.ended[0].title, "Audit the head tags on the pricing page");
});

test("shapeFleetTasks: a task with no registry project is listed with a null project", () => {
  const out = shape([job({ status: "running", finishedAt: null })], { projectOf: () => null });
  assert.equal(out.running[0].project, null);
  assert.equal(out.running[0].projectName, null);
});

test("shapeFleetTasks: Ended today = finished since local midnight, newest first; yesterday and running ones are not in it", () => {
  const out = shape([
    job({ id: "old", finishedAt: new Date(2026, 10, 27, 23, 59).getTime() }),
    job({ id: "early", finishedAt: new Date(2026, 10, 28, 0, 1).getTime() }),
    job({ id: "late", finishedAt: NOW - 5 * MIN }),
    job({ id: "run", status: "running", finishedAt: null }),
  ]);
  assert.deepEqual(out.ended.map((e) => e.jobId), ["late", "early"]);
  assert.equal(out.ended[0].endedAt, NOW - 5 * MIN);
});

test("shapeFleetTasks: Ended today holds at most the cap, and the box-full flag follows the box-wide running count", () => {
  const many = Array.from({ length: FLEET_ENDED_MAX + 5 }, (_, i) => job({ id: `e${i}`, finishedAt: NOW - (i + 1) * MIN }));
  assert.equal(shape(many).ended.length, FLEET_ENDED_MAX);
  assert.deepEqual([shape([], { boxRunning: 9 }).full, shape([], { boxRunning: 10 }).full], [false, true]);
  assert.equal(shape([], { cap: 7 }).cap, 7);
});

test("endedOutcome: what the box recorded decides the badge and the sentence", () => {
  const ctx = { verdict: null, proposalWaiting: false, stillNeedsYou: false };
  const o = (j, c = {}) => {
    const r = endedOutcome(j, { ...ctx, ...c });
    return [r.outcome, r.sentence];
  };
  assert.deepEqual(o(job({ status: "stopped", error: "stopped by user" })), ["stopped", "You stopped it. What it had done so far is kept."]);
  assert.deepEqual(o(job({ status: "stopped", error: "paused for over 7 days, stopped" })), ["interrupted", "It was paused for over 7 days, so Manta stopped it."]);
  assert.deepEqual(o(job({ status: "failed", endReason: "time-limit", error: "x" })), ["didnt-finish", "It ran out of time."]);
  assert.deepEqual(o(job({ status: "failed", endReason: "stalled", error: "x" })), ["didnt-finish", "It stopped making progress."]);
  assert.deepEqual(o(job({ status: "failed", error: "interrupted by upgrade" })), ["interrupted", "It was cut off when the box restarted."]);
  assert.deepEqual(o(job({ status: "failed", error: "the run was cut off — opencode stopped before it finished" })), ["interrupted", "It was cut off when the box restarted."]);
  assert.deepEqual(o(job({ status: "failed", error: "boom" })), ["didnt-finish", "It hit a problem and stopped."]);
  assert.deepEqual(o(job({ endedBlocked: true })), ["didnt-finish", "It stopped to ask for a decision."]);
  assert.deepEqual(o(job({ endedBlocked: true }), { stillNeedsYou: true }), ["didnt-finish", "It stopped to ask for your decision. It's in Needs you."]);
  assert.deepEqual(o(job(), { proposalWaiting: true }), ["done", "It suggests a change that needs your approval."]);
  assert.deepEqual(o(job({ branch: "b", filesChanged: 3 }), { verdict: "landed" }), ["done", "Its changes are in the project."]);
  assert.deepEqual(o(job({ branch: "b", filesChanged: 3 }), { verdict: "unmerged" }), ["done", "Its changes are on a branch, not in the project yet."]);
  assert.deepEqual(o(job({ branch: "b", filesChanged: 3 }), { verdict: "unknown" }), ["done", "It finished and changed 3 files."]);
  assert.deepEqual(o(job({ branch: "b", filesChanged: 1 }), { verdict: "unknown" }), ["done", "It finished and changed 1 file."]);
  assert.deepEqual(o(job({ deliverResult: false })), ["done", "It finished its scheduled work."]);
  assert.deepEqual(o(job()), ["done", "Its report is in the chat that asked."]);
  // a branch with no changed files is no branch work
  assert.deepEqual(o(job({ branch: "b", filesChanged: 0 }), { verdict: "unmerged" }), ["done", "Its report is in the chat that asked."]);
});

test("endedOutcome: an ordinary end shows the agent's own line instead of the box's sentence; what the box knows stays", () => {
  const ctx = { verdict: null, proposalWaiting: false, stillNeedsYou: false };
  const line = "draft sent to Ana for review";
  assert.equal(endedOutcome(job({ endLine: line }), ctx).sentence, line);
  assert.equal(endedOutcome(job({ endLine: line, branch: "b", filesChanged: 3 }), { ...ctx, verdict: "landed" }).sentence, line);
  assert.equal(endedOutcome(job({ endLine: line, deliverResult: false }), ctx).sentence, line);
  // facts the box knows keep their own words: the user's stop, a failure, a decision waiting, a proposal waiting
  assert.equal(endedOutcome(job({ endLine: line, status: "stopped", error: "stopped by user" }), ctx).sentence, "You stopped it. What it had done so far is kept.");
  assert.equal(endedOutcome(job({ endLine: line, status: "failed", error: "boom" }), ctx).sentence, "It hit a problem and stopped.");
  assert.equal(endedOutcome(job({ endLine: line, endedBlocked: true }), ctx).sentence, "It stopped to ask for a decision.");
  assert.equal(endedOutcome(job({ endLine: line }), { ...ctx, proposalWaiting: true }).sentence, "It suggests a change that needs your approval.");
  // no line recorded (an older record): the box's sentence, as before
  assert.equal(endedOutcome(job(), ctx).sentence, "Its report is in the chat that asked.");
});

test("endedOutcome: commands still running at the end are a short extra line, on any kind of end", () => {
  const ctx = { verdict: null, proposalWaiting: false, stillNeedsYou: false };
  const commandsAtEnd = { checked: true, running: [{ command: "npm test", startedAt: NOW - 12 * MIN }] };
  const done = endedOutcome(job({ commandsAtEnd, finishedAt: NOW }), ctx);
  assert.equal(done.stillRunning, "Still running when it ended: `npm test` (started 12 min before it ended)");
  assert.equal(endedOutcome(job({ commandsAtEnd, finishedAt: NOW, status: "failed", error: "boom" }), ctx).stillRunning, done.stillRunning);
  assert.equal("stillRunning" in endedOutcome(job(), ctx), false);
  assert.equal("stillRunning" in endedOutcome(job({ commandsAtEnd: { checked: false, running: [] } }), ctx), false, "'couldn't check' is the result's line, not a row's");
});

test("endedOutcome: the technical record keeps the facts the sentence leaves out", () => {
  const ctx = { verdict: "landed", proposalWaiting: false, stillNeedsYou: false };
  assert.equal(endedOutcome(job({ status: "failed", endReason: "time-limit", error: "x", filesChanged: 1, branch: "agent/dev/x" }), ctx).facts, "Hit its time limit · 1 file changed · branch agent/dev/x (in the project)");
  assert.equal(endedOutcome(job({ status: "failed", error: "boom\nsecond line" }), ctx).facts, "Failed: boom");
  assert.equal(endedOutcome(job({ status: "stopped", error: "stopped by user" }), ctx).facts, "Stopped by you");
  assert.equal(endedOutcome(job({ worktree: "/wt/x", branch: "agent/dev/x", filesChanged: 0 }), ctx).facts, "No files changed · branch agent/dev/x (in the project)");
  assert.equal(endedOutcome(job({ isolation: "none" }), ctx).facts, "No files changed", "a read-only task changed nothing");
});

test("endedOutcome: a task that worked in the folder itself (no checkout of its own) is never said to have changed no files", () => {
  const inPlace = endedOutcome(job({ isolation: "worktree", worktree: null, branch: null, filesChanged: null }), { verdict: null });
  assert.doesNotMatch(inPlace.facts, /files? changed/i);
  assert.equal(inPlace.outcome, "done");
});

test("shapeFleetTasks: an ended row carries who asked, the project and the branch", () => {
  const [e] = shape([job({ id: "e1", requestedBy: "manta", branch: "agent/dev/x", filesChanged: 2 })], { verdictOf: () => "landed" }).ended;
  assert.deepEqual(
    { askedBy: e.askedBy, project: e.project, projectName: e.projectName, branch: e.branch, outcome: e.outcome, sentence: e.sentence, title: e.title, agentSlug: e.agentSlug },
    { askedBy: { by: "manta", sessionId: "ses_chat" }, project: "site-aaaaaaaaaa", projectName: "Site", branch: "agent/dev/x", outcome: "done", sentence: "Its changes are in the project.", title: "fix the build", agentSlug: "dev" },
  );
});

test("shapeFleetTasks: every row says the model its task ran on — the one the last round was sent on, else the one asked for, else none", () => {
  const out = shape([
    job({ id: "m1", status: "running", finishedAt: null, requestedModel: "openai/gpt-6-sol", model: "openai/gpt-6-sol", launch: { model: { providerID: "openai", modelID: "gpt-6-sol" } } }),
    job({ id: "m2", status: "running", finishedAt: null, model: null, requestedModel: null, launch: { model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" } } }), // Auto picked it
    job({ id: "m3", status: "running", finishedAt: null, model: "anthropic/claude-opus-5-5", requestedModel: "anthropic/claude-opus-5-5" }), // no launch record
    job({ id: "m4", status: "running", finishedAt: null }),
  ]);
  const model = (id) => out.running.find((t) => t.jobId === id).model;
  assert.equal(model("m1"), "openai/gpt-6-sol");
  assert.equal(model("m2"), "anthropic/claude-sonnet-5-5");
  assert.equal(model("m3"), "anthropic/claude-opus-5-5");
  assert.equal(model("m4"), null);
  const ended = shape([job({ id: "e1", model: "openai/gpt-6-sol", requestedModel: "openai/gpt-6-sol", launch: { model: { providerID: "openai", modelID: "gpt-6-sol" } } })]);
  assert.equal(ended.ended[0].model, "openai/gpt-6-sol");
});

test("the chat cards and Fleet share ONE outcome mapping: outcomeOfJob agrees with endedOutcome for every way a task can end", async () => {
  const { outcomeOfJob } = await import("../shared/fleetOutcome.mjs");
  const table = [
    { status: "done" },
    { status: "done", branch: "b", filesChanged: 2 },
    { status: "done", endedBlocked: true },
    { status: "done", deliverResult: false },
    { status: "failed", error: "boom" },
    { status: "failed", endReason: "time-limit" },
    { status: "failed", endReason: "stalled" },
    { status: "failed", error: "interrupted by upgrade" },
    { status: "failed", error: "the run was cut off — opencode stopped before it finished" },
    { status: "stopped", error: "stopped by user" },
    { status: "stopped", error: "paused for over 7 days" },
  ];
  for (const j of table) assert.equal(outcomeOfJob(job(j)), endedOutcome(job(j)).outcome, JSON.stringify(j));
});

// ---- Projects overview: the `projects` list of agents:tasks (docs/superpowers/specs/2026-11-29-fleet-projects-overview.md §6.6) ----
const DAY = 24 * HOUR;
const projectsOf = (jobs, over = {}) => {
  const projectOf = over.projectOf ?? ((j) => (j.parentDirectory === "/repo/api" ? { slug: "api-bbbbbbbbbb", name: "API" } : { slug: "site-aaaaaaaaaa", name: "Site" }));
  const out = shape(jobs, { projectOf });
  return shapeFleetProjects({
    rounds: jobs,
    now: NOW,
    running: out.running,
    projectOf,
    verdictOf: () => null,
    proposalWaiting: () => false,
    stillNeedsYou: () => false,
    decisionProjects: new Map(),
    summaryOf: () => null,
    ...over,
  });
};

test("shapeFleetProjects: lists a project with a running or paused row, a task started or ended in the last 7 days, or a decision; not one with only older work", () => {
  const list = projectsOf([
    job({ id: "r", status: "running", finishedAt: null, startedAt: NOW - 10 * MIN }),
    job({ id: "p", status: "paused", finishedAt: null, pausedAt: NOW - HOUR, parentDirectory: "/repo/api" }),
    job({ id: "recent", parentDirectory: "/repo/web", finishedAt: NOW - 3 * DAY, startedAt: NOW - 3 * DAY - HOUR }),
    job({ id: "old", parentDirectory: "/repo/old", finishedAt: NOW - 9 * DAY, startedAt: NOW - 9 * DAY - HOUR }),
  ], {
    projectOf: (j) => ({ "/repo/site": { slug: "site", name: "Site" }, "/repo/api": { slug: "api", name: "API" }, "/repo/web": { slug: "web", name: "Web" }, "/repo/old": { slug: "old", name: "Old" } })[j.parentDirectory] ?? null,
    decisionProjects: new Map([["capo", "Capo"]]),
  });
  assert.deepEqual(list.map((p) => [p.slug, p.name, p.activeWithin7d]), [["api", "API", true], ["capo", "Capo", false], ["site", "Site", true], ["web", "Web", true]]);
});

test("shapeFleetProjects: lastEnded is the newest task that ended in the last 7 days, with its outcome sentence", () => {
  const [p] = projectsOf([
    job({ id: "a", title: "Older one", finishedAt: NOW - 4 * DAY, startedAt: NOW - 4 * DAY - HOUR }),
    job({ id: "b", title: "Newest one", finishedAt: NOW - 2 * DAY, startedAt: NOW - 2 * DAY - HOUR }),
    job({ id: "c", title: "Too old", finishedAt: NOW - 8 * DAY, startedAt: NOW - 8 * DAY - HOUR }),
  ]);
  assert.deepEqual(p.lastEnded, { title: "Newest one", sentence: "Its report is in the chat that asked.", endedAt: NOW - 2 * DAY, endedOnDecision: false });
});

test("shapeFleetProjects: a project that only has older work is absent; one with no ended task has lastEnded null; the summary is passed through", () => {
  assert.deepEqual(projectsOf([job({ id: "old", finishedAt: NOW - 9 * DAY, startedAt: NOW - 9 * DAY - HOUR })]), []);
  const summary = { state: "ready", text: "Doing fine.", writtenAt: NOW - MIN, phrases: {} };
  const [p] = projectsOf([job({ id: "r", status: "running", finishedAt: null, startedAt: NOW - MIN })], { summaryOf: (slug) => (slug === "site-aaaaaaaaaa" ? summary : null) });
  assert.equal(p.lastEnded, null);
  assert.deepEqual(p.summary, summary);
});

test("shapeFleetProjects (fix 3): lastEnded says when the task ended on a decision", () => {
  const [p] = projectsOf([job({ id: "b", title: "Blocked one", endedBlocked: true, finishedAt: NOW - HOUR, startedAt: NOW - 2 * HOUR })]);
  assert.equal(p.lastEnded.endedOnDecision, true);
  const [q] = projectsOf([job({ id: "c", title: "Plain one", finishedAt: NOW - HOUR, startedAt: NOW - 2 * HOUR })]);
  assert.equal(q.lastEnded.endedOnDecision, false);
});

// ---- the project timeline's task events (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5.1) ----
test("jobEventsOf: each task is a 'started' event and, once over, an 'ended' one — by project, with who asked (only what the record says), only inside the window, only agent tasks; never a claim that the owner asked", () => {
  const DAY = 24 * HOUR;
  const byProject = { site: { slug: "site-aaaaaaaaaa", name: "Site" }, other: { slug: "other-bbbbbbbbbb", name: "Other" } };
  const jobs = [
    job({ id: "a", title: "Speaker names", status: "done", startedAt: NOW - 3 * HOUR, finishedAt: NOW - HOUR }),
    job({ id: "b", title: "Audio check", status: "running", startedAt: NOW - 10 * MIN, finishedAt: null, requestedBy: "manta" }),
    job({ id: "c", title: "Logging refactor", status: "running", startedAt: NOW - 2 * HOUR, finishedAt: null, requestedBy: "manta", actor: "cto" }),
    job({ id: "j", title: "Recorded as nobody's", status: "running", startedAt: NOW - 90 * MIN, finishedAt: null, actor: "cto" }),
    job({ id: "d", title: "Refresh", status: "failed", startedAt: NOW - 5 * HOUR, finishedAt: NOW - 4 * HOUR, deliverResult: false, error: "boom with a secret" }),
    job({ id: "e", title: "From chat", status: "done", startedAt: NOW - 6 * HOUR, finishedAt: NOW - 5 * HOUR + 30 * MIN, startedFrom: "agent-chat", parentSessionID: "ses_dev" }),
    job({ id: "f", title: "Way back", status: "done", startedAt: NOW - 20 * DAY, finishedAt: NOW - 20 * DAY + HOUR }),
    job({ id: "g", title: "A subagent", specialist: false, status: "running", startedAt: NOW - HOUR, finishedAt: null }),
    job({ id: "h", title: "Elsewhere", status: "done", startedAt: NOW - HOUR, finishedAt: NOW - 30 * MIN, parentDirectory: "/repo/other" }),
    job({ id: "i", title: "Nowhere", status: "done", startedAt: NOW - HOUR, finishedAt: NOW - 30 * MIN, parentDirectory: "/not/a/project" }),
  ];
  const projectOf = (j) => (j.parentDirectory === "/repo/other" ? byProject.other : j.parentDirectory === "/repo/site" ? byProject.site : null);
  const out = jobEventsOf({ rounds: jobs, since: NOW - 14 * DAY, slugOfJob: slugOf, projectOf, });
  const site = out["site-aaaaaaaaaa"];
  const find = (kind, id) => site.find((e) => e.kind === kind && e.jobId === id);
  assert.deepEqual(find("task-started", "a"), { kind: "task-started", at: NOW - 3 * HOUR, title: "Speaker names", agentSlug: "dev", jobId: "a" }, "no record of who asked: no `by` — never the owner");
  assert.equal(find("task-ended", "a").at, NOW - HOUR);
  assert.equal(find("task-ended", "a").outcome, "done");
  assert.equal(find("task-ended", "a").inProject, "unknown", "git is asked only by the writer's own ended-task read");
  assert.equal(find("task-ended", "b"), undefined, "a running task has not ended");
  assert.equal(find("task-started", "b").by, "manta-handoff");
  assert.equal(find("task-started", "c").by, "manta-handoff", "the retired CTO role (`actor: cto`) is no longer read: only the recorded request counts");
  assert.equal("by" in find("task-started", "j"), false, "a task whose record says nothing about who asked has no `by`");
  assert.equal(find("task-started", "d").by, "routine");
  assert.equal(find("task-ended", "d").outcome, "didnt-finish");
  assert.equal(find("task-started", "e").by, "agent-chat");
  assert.equal(find("task-started", "f"), undefined, "outside the window");
  assert.equal(find("task-ended", "f"), undefined);
  assert.equal(site.some((e) => e.jobId === "g"), false, "not an agent task");
  assert.equal(site.some((e) => e.jobId === "h" || e.jobId === "i"), false, "other projects' and no project's tasks are not in this one");
  assert.deepEqual(out["other-bbbbbbbbbb"].map((e) => e.jobId).sort(), ["h", "h"]);
  assert.doesNotMatch(JSON.stringify(out), /secret/, "an error text is never an event field");
  // a task that began before the window but ended inside it still has its end
  const edge = jobEventsOf({ rounds: [job({ id: "z", status: "done", startedAt: NOW - 15 * DAY, finishedAt: NOW - 13 * DAY })], since: NOW - 14 * DAY, slugOfJob: slugOf, projectOf: () => byProject.site });
  assert.deepEqual(edge["site-aaaaaaaaaa"].map((e) => e.kind), ["task-ended"]);
});
