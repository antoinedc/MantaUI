// Fleet rows are working SESSIONS, not jobs (docs/superpowers/specs/2026-11-28-fleet-redesign.md §5b): a chat that is running, or a
// top-level background task. A subagent / helper job started from a session is never a row; it is listed in that row's Details.
// Pure shaping over the session tree + job records; no stores.
import { test } from "node:test";
import assert from "node:assert/strict";
import { shapeFleetTasks } from "./agentsFleetTasks.mjs";

const NOW = new Date(2026, 10, 28, 15, 30).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

const job = (over = {}) => {
  const id = over.id ?? "job_x";
  return {
    id,
    rootJobId: id,
    name: "you-are-implementing-pr",
    title: "Build the Fleet fixes",
    agent: "agent-dev",
    specialist: true,
    parentSessionID: "ses_chat",
    childSessionID: `ses_${id}`,
    parentDirectory: "/repo/site",
    status: "running",
    createdAt: NOW - HOUR,
    startedAt: NOW - HOUR,
    finishedAt: null,
    ...over,
  };
};

const node = (sessionId, over = {}) => ({ key: sessionId, sessionId, kind: "window", windowIndex: 1, title: "Fleet fix", job: null, outside: false, children: [], ...over });
const project = (tree, over = {}) => ({ tmuxSession: "manta", defaultCwd: "/repo/site", windows: [{ index: 1, name: "Fleet fix", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_chat" }], tree, ...over });

const slugOf = (j) => (typeof j.agent === "string" ? j.agent.replace(/^agent-/, "") : null);
const STATUS = {
  ses_chat: { running: true, busy: true },
  ses_idle: { running: false, busy: false },
};

const shape = ({ rounds = [], projects = [], status = STATUS, agentOfSession = () => null, lineOf = () => "", ...over } = {}) =>
  shapeFleetTasks({
    rounds,
    now: NOW,
    slugOfJob: slugOf,
    projectOf: () => ({ slug: "site-aaaaaaaaaa", name: "Site" }),
    verdictOf: () => null,
    proposalWaiting: () => false,
    stillNeedsYou: () => false,
    boxRunning: 0,
    cap: 10,
    sessions: { projects, statusOf: (sid) => status[sid] ?? { running: false, busy: false }, agentOfSession, projectOfDir: () => ({ slug: "site-aaaaaaaaaa", name: "Site" }), lineOf },
    ...over,
  });

test("a handed-off agent task under a chat is its OWN task row; the chat that started it is a row too, and does not list it", () => {
  const j = job({ id: "j1", title: "Build the Fleet fixes" });
  const projects = [project([node("ses_chat", { children: [node("ses_j1", { kind: "virtual", windowIndex: null, title: "Session", job: { id: "j1", status: "running", origin: "delegate" } })] })])];
  const out = shape({ rounds: [j], projects });
  assert.equal(out.running.length, 2);
  const task = out.running.find((r) => r.kind === "task");
  assert.deepEqual([task.key, task.jobId, task.title, task.agentSlug, task.sessionId, task.window], ["j1", "j1", "Build the Fleet fixes", "dev", "ses_j1", null]);
  const row = out.running.find((r) => r.kind === "chat");
  assert.equal(row.kind, "chat");
  assert.equal(row.key, "ses_chat");
  assert.equal(row.sessionId, "ses_chat");
  assert.equal(row.jobId, "", "a chat row has no job of its own");
  assert.equal(row.title, "Fleet fix", "the session's own title, as the sidebar shows it");
  assert.equal(row.status, "in-progress");
  assert.deepEqual(row.window, { tmuxSession: "manta", index: 1 });
  assert.deepEqual(row.subs, [], "the task is a row, not a sub");
});

test("a chat that is running is a row, with the agent that runs it ('manta' for a plain chat) and the project's name", () => {
  const projects = [project([node("ses_chat")])];
  assert.equal(shape({ projects, sessions: undefined }).running.length, 0, "without a session read, only jobs are rows");
  const [row] = shape({ projects, agentOfSession: () => null }).running;
  assert.equal(row.agentSlug, "manta");
  assert.equal(row.project, "site-aaaaaaaaaa");
  assert.equal(row.projectName, "Site");
  assert.deepEqual(row.subs, []);
});

test("a chat in a workspace the registry doesn't know falls back to the workspace's own name", () => {
  const projects = [project([node("ses_chat")])];
  const out = shape({ projects, sessions: { projects, statusOf: (s) => STATUS[s], agentOfSession: () => null, projectOfDir: () => null, lineOf: () => "" } });
  assert.deepEqual([out.running[0].project, out.running[0].projectName], [null, "manta"]);
});

test("an agent's own conversation is a row of that agent", () => {
  const projects = [project([node("ses_chat")])];
  const [row] = shape({ projects, agentOfSession: (sid) => (sid === "ses_chat" ? "seo" : null) }).running;
  assert.equal(row.agentSlug, "seo");
});

test("an idle chat with nothing running or paused beneath it is not a row", () => {
  const projects = [project([node("ses_idle", { windowIndex: 2, title: "Old chat" })], { windows: [{ index: 2, name: "Old chat", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_idle" }] })];
  assert.deepEqual(shape({ projects }).running, []);
});

test("a terminal window (no session) is never a row", () => {
  const projects = [project([node(null, { sessionId: null, key: "window:manta:3", windowIndex: 3 })])];
  assert.deepEqual(shape({ projects, status: { null: { running: true, busy: true } } }).running, []);
});

test("an idle chat whose only agent task was paused by the user has no row; the task is a 'paused by you' task row with its own Resume", () => {
  const j = job({ id: "jp", status: "paused", pausedAt: NOW - 2 * HOUR, finishedAt: null });
  const projects = [project([node("ses_idle", { windowIndex: 2, title: "Old chat", children: [node("ses_jp", { kind: "virtual", windowIndex: null, job: { id: "jp", status: "paused", origin: "delegate" } })] })])];
  const out = shape({ rounds: [j], projects });
  assert.equal(out.running.length, 1);
  const [row] = out.running;
  assert.equal(row.status, "paused-by-you");
  assert.equal(row.kind, "task");
  assert.equal(row.jobId, "jp");
  assert.equal(row.pausedAt, NOW - 2 * HOUR);
});

test("a job that is itself a top-level session is a task row: its job title, its specialist, Stop and Resume apply to it", () => {
  const j = job({ id: "jt", parentSessionID: "", requestedBy: "manta", branch: "agent/dev/x" });
  const projects = [project([node("ses_jt", { windowIndex: 4, title: "you-are-implementing-pr", job: { id: "jt", status: "running", origin: "delegate" } })], { windows: [{ index: 4, name: "you-are-implementing-pr", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_jt" }] })];
  const out = shape({ rounds: [j], projects, status: { ses_jt: { running: true, busy: true } } });
  assert.equal(out.running.length, 1);
  const [row] = out.running;
  assert.equal(row.kind, "task");
  assert.equal(row.jobId, "jt");
  assert.equal(row.title, "Build the Fleet fixes", "a job row never shows the slug of its window");
  assert.equal(row.agentSlug, "dev");
  assert.equal(row.branch, "agent/dev/x");
  assert.deepEqual(row.window, { tmuxSession: "manta", index: 4 });
});

test("title fallbacks: a job's own title rules, the session title, then 'Untitled session'; never a slug", () => {
  const untitled = project([node("ses_chat", { title: "   " })]);
  assert.equal(shape({ projects: [untitled] }).running[0].title, "Untitled session");
  const j = job({ id: "j2", title: undefined, name: "build-the-fleet-needs-you-redesign", request: "Build the Fleet / Needs you redesign" });
  const projects = [project([node("ses_chat", { children: [node("ses_j2", { kind: "virtual", windowIndex: null, title: "Session", job: { id: "j2", status: "running", origin: "delegate" } })] })])];
  assert.equal(shape({ rounds: [j], projects }).running.find((r) => r.jobId === "j2").title, "Build the Fleet / Needs you redesign");
  // a subagent session that is not a job record: its own session title
  const sub = project([node("ses_chat", { children: [node("ses_sub", { kind: "virtual", windowIndex: null, title: "Find the pump code", job: null })] })]);
  const status = { ses_chat: { running: true, busy: true }, ses_sub: { running: true, busy: true } };
  assert.deepEqual(shape({ projects: [sub], status }).running[0].subs, [{ key: "ses_sub", title: "Find the pump code", status: "in-progress", jobId: null, agentSlug: null }]);
});

test("a running specialist job whose session isn't in any tree (a routine run) is a task row, whether or not its parent chat is in the tree", () => {
  const orphan = job({ id: "ro", parentSessionID: "ses_gone", deliverResult: false, name: "refresh-seo", title: "Refresh @seo" });
  const out = shape({ rounds: [orphan], projects: [project([node("ses_idle", { windowIndex: 2 })], { windows: [{ index: 2, name: "x", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_idle" }] })] });
  assert.equal(out.running.length, 1);
  assert.deepEqual([out.running[0].kind, out.running[0].jobId, out.running[0].title, out.running[0].window, out.running[0].sessionId], ["task", "ro", "Refresh @seo", null, "ses_ro"]);
  const folded = job({ id: "rf", parentSessionID: "ses_chat" });
  const projects = [project([node("ses_chat")])];
  const out2 = shape({ rounds: [folded], projects });
  assert.equal(out2.running.length, 2);
  assert.deepEqual(out2.running.map((r) => [r.kind, r.jobId]).sort(), [["chat", ""], ["task", "rf"]]);
  assert.deepEqual(out2.running.find((r) => r.kind === "chat").subs, []);
});

test("the one-liner comes from the reader, per session, for chats and job rows alike; none means an empty string", () => {
  const j = job({ id: "jt", parentSessionID: "" });
  const projects = [project([node("ses_chat"), node("ses_jt", { windowIndex: 4, title: "x", job: { id: "jt", status: "running", origin: "delegate" } })], { windows: [{ index: 1, name: "Fleet fix", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_chat" }, { index: 4, name: "x", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_jt" }] })];
  const seen = [];
  const out = shape({
    rounds: [j],
    projects,
    status: { ses_chat: { running: true, busy: true }, ses_jt: { running: true, busy: true } },
    lineOf: (target) => {
      seen.push(target.sessionId);
      return target.sessionId === "ses_chat" ? "Building the Fleet fixes" : "";
    },
  });
  assert.deepEqual(out.running.map((r) => [r.key, r.oneLiner]).sort(), [["jt", ""], ["ses_chat", "Building the Fleet fixes"]]);
  assert.deepEqual(seen.sort(), ["ses_chat", "ses_jt"]);
});

test("Ended today: one row per top-level session — its ended jobs are in the row's subs, the title is the session's", () => {
  const a = job({ id: "ea", status: "done", finishedAt: NOW - 30 * MIN, title: "Audit the pricing page", filesChanged: 0 });
  const b = job({ id: "eb", status: "failed", endReason: "time-limit", finishedAt: NOW - 10 * MIN, title: "Fix the footer", error: "x" });
  const c = job({ id: "ec", status: "done", finishedAt: NOW - 5 * MIN, title: "Refresh @seo", parentSessionID: "ses_closed", deliverResult: false });
  const projects = [project([node("ses_chat")])];
  const out = shape({ rounds: [a, b, c], projects, status: {} });
  assert.equal(out.ended.length, 2);
  const [first, second] = out.ended;
  assert.deepEqual([first.kind, first.jobId, first.title], ["task", "ec", "Refresh @seo"], "a job whose session isn't in the tree stays its own row, newest first");
  assert.deepEqual([second.kind, second.key, second.sessionId, second.title, second.outcome], ["chat", "ses_chat", "ses_chat", "Fleet fix", "didnt-finish"], "the newest ended job decides the badge");
  assert.equal(second.sentence, "It ran out of time.");
  assert.deepEqual(second.subs.map((s) => [s.jobId, s.title, s.status, s.agentSlug]), [["eb", "Fix the footer", "didnt-finish", "dev"], ["ea", "Audit the pricing page", "finished", "dev"]]);
  assert.equal(second.endedAt, NOW - 10 * MIN);
  assert.equal(second.agentSlug, "manta");
});

test("Ended today without a session read is one row per job, as before", () => {
  const a = job({ id: "ea", status: "done", finishedAt: NOW - 30 * MIN });
  const out = shapeFleetTasks({ rounds: [a], now: NOW, slugOfJob: slugOf, projectOf: () => null, verdictOf: () => null, proposalWaiting: () => false, stillNeedsYou: () => false, boxRunning: 0, cap: 10 });
  assert.deepEqual(out.ended.map((e) => [e.jobId, e.kind ?? "task"]), [["ea", "task"]]);
});

test("a descendant that finished is listed 'finished' in the row's subs; only the row's own state decides its status", () => {
  const done = job({ id: "dn", status: "done", finishedAt: NOW - 20 * MIN });
  const projects = [project([node("ses_chat", { children: [node("ses_dn", { kind: "virtual", windowIndex: null, job: { id: "dn", status: "done", origin: "delegate" } })] })])];
  const [row] = shape({ rounds: [done], projects }).running;
  assert.deepEqual(row.subs.map((s) => [s.jobId, s.status]), [["dn", "finished"]]);
  assert.equal(row.status, "in-progress");
});

// ---------------------------------------------------------------------------
// Tasks an agent started from its own conversation (docs/superpowers/specs/2026-11-28-agent-chat-tasks.md §6.8, AC-10.1a–d):
// each is its OWN `task` row in its project — never folded into the conversation's row as a sub, never under "Box", exactly once.
// ---------------------------------------------------------------------------

const RONDA = { slug: "ronda-0f9e8d7c6b", name: "Ronda" };
const SITE = { slug: "site-aaaaaaaaaa", name: "Site" };
const chatTask = (over = {}) =>
  job({ id: "jc", title: "Fix the flaky upload test", parentSessionID: "ses_conv", childSessionID: "ses_jc", parentDirectory: "/home/dev/projects/ronda", startedFrom: "agent-chat", project: RONDA, branch: "agent/dev/fix-flaky", ...over });
const conv = (children = []) => node("ses_conv", { title: "Dev", windowIndex: 2, children });
const taskNode = (id = "jc") => node(`ses_${id}`, { kind: "virtual", windowIndex: null, title: "Session", job: { id, status: "running", origin: "delegate" } });
const convProject = (tree) => project(tree, { tmuxSession: "manta-agents", defaultCwd: "/home/dev/.manta/agents/dev/home", windows: [{ index: 2, name: "Dev", paneCurrentPath: "/home/dev/.manta/agents/dev/home", opencodeSessionId: "ses_conv" }] });
const chatShape = (over) => shape({ projectOf: () => SITE, agentOfSession: (sid) => (sid === "ses_conv" ? "dev" : null), ...over });
const allRows = (out) => [...out.running, ...out.ended];
const timesShown = (out, jobId) => allRows(out).filter((r) => r.jobId === jobId || r.subs.some((s) => s.jobId === jobId)).length;

for (const [label, tree] of [
  ["AC-10.1a running, its session placed in the tree under the conversation", () => [conv([taskNode()])]],
  ["AC-10.1b running, its session not placed in any tree (an orphan)", () => [conv([])]],
]) {
  test(`${label}: its own task row in its project, once; the conversation row is neither duplicated nor listing it`, () => {
    const out = chatShape({ rounds: [chatTask()], projects: [convProject(tree())] });
    assert.equal(out.running.length, 1, "the idle conversation has no row of its own; the task has");
    const [row] = out.running;
    assert.equal(row.kind, "task");
    assert.equal(row.key, "jc");
    assert.equal(row.jobId, "jc");
    assert.equal(row.title, "Fix the flaky upload test");
    assert.deepEqual([row.project, row.projectName], [RONDA.slug, "Ronda"], "job.project, never the folder's registry lookup and never the workspace ('Box')");
    assert.equal(row.branch, "agent/dev/fix-flaky");
    assert.deepEqual(row.askedBy, { by: "agent-chat", agentSlug: "dev", sessionId: "ses_conv" });
    assert.equal(timesShown(out, "jc"), 1);
    // the conversation itself busy: ONE row for it (with no subs), and the task's own row
    const busy = chatShape({ rounds: [chatTask()], projects: [convProject(tree())], status: { ses_conv: { running: true, busy: true } } });
    assert.equal(busy.running.length, 2);
    const chat = busy.running.find((r) => r.kind === "chat");
    assert.equal(chat.key, "ses_conv");
    assert.deepEqual(chat.subs, [], "its subs never list the task");
    assert.equal(busy.running.filter((r) => r.key === "ses_conv").length, 1, "never duplicated");
    assert.equal(timesShown(busy, "jc"), 1);
  });
}

test("a lead handoff placed in a project (startedFrom lead-handoff): its own task row in THAT project, asked by Manta in the asking chat, once", () => {
  const task = chatTask({ startedFrom: "lead-handoff", requestedBy: "manta", parentSessionID: "ses_conv" });
  for (const tree of [[conv([taskNode()])], [conv([])]]) {
    const out = chatShape({ rounds: [task], projects: [convProject(tree)] });
    assert.equal(out.running.length, 1);
    const [row] = out.running;
    assert.deepEqual([row.kind, row.jobId, row.project, row.projectName], ["task", "jc", RONDA.slug, "Ronda"]);
    assert.deepEqual(row.askedBy, { by: "manta", sessionId: "ses_conv" });
    assert.equal(timesShown(out, "jc"), 1);
  }
  const done = chatShape({ rounds: [chatTask({ startedFrom: "lead-handoff", requestedBy: "manta", status: "done", finishedAt: NOW - HOUR })], projects: [convProject([conv([])])] });
  assert.deepEqual([done.ended[0].project, done.ended[0].askedBy.by], [RONDA.slug, "manta"]);
});

for (const [label, tree] of [
  ["AC-10.1c ended today, placed in the tree", () => [conv([node("ses_jc", { kind: "virtual", windowIndex: null, job: { id: "jc", status: "done", origin: "delegate" } })])]],
  ["AC-10.1d ended today, an orphan", () => [conv([])]],
]) {
  test(`${label}: grouped by itself in Ended today (never under the conversation's session), once, with its project`, () => {
    const done = chatTask({ status: "done", finishedAt: NOW - HOUR });
    const other = job({ id: "jo", title: "Mention task", parentSessionID: "ses_conv", childSessionID: "ses_jo", status: "done", finishedAt: NOW - 2 * HOUR });
    const out = chatShape({ rounds: [done, other], projects: [convProject(tree())] });
    const row = out.ended.find((r) => r.jobId === "jc");
    assert.ok(row);
    assert.equal(row.kind, "task");
    assert.equal(row.key, "jc");
    assert.deepEqual([row.project, row.projectName], [RONDA.slug, "Ronda"]);
    assert.deepEqual(row.subs, []);
    assert.equal(timesShown(out, "jc"), 1);
    // the conversation's OTHER ended job is grouped under it as before, without the task
    const group = out.ended.find((r) => r.kind === "chat");
    assert.ok(group, "the ordinary job still groups under its chat");
    assert.deepEqual(group.subs.map((s) => s.jobId), ["jo"]);
  });
}

test("a chat task whose own session is a tree root keeps ONE row; a chat task with no tree at all is a job row with its project", () => {
  const out = chatShape({ rounds: [chatTask()], projects: [convProject([node("ses_jc", { kind: "window", windowIndex: 4, title: "Fix the flaky upload test", job: { id: "jc", status: "running" } }), conv([])])] });
  assert.equal(out.running.filter((r) => r.jobId === "jc").length, 1);
  assert.equal(out.running.find((r) => r.jobId === "jc").projectName, "Ronda");
  const flat = shape({ rounds: [chatTask()], sessions: null, projectOf: () => SITE });
  assert.equal(flat.running.length, 1);
  assert.equal(flat.running[0].projectName, "Ronda");
});

// ---------------------------------------------------------------------------
// Manta hands work to Dev and the Architect (2026-11-28 report: "it's just showing Manta"): each handoff is the AGENT's row, with the
// task's own title and line, under its project — never folded into Manta's chat row.
// ---------------------------------------------------------------------------

const handoff = (id, agent, title, over = {}) => job({ id, agent: `agent-${agent}`, title, requestedBy: "manta", parentSessionID: "ses_manta", childSessionID: `ses_${id}`, ...over });
const virt = (id) => node(`ses_${id}`, { kind: "virtual", windowIndex: null, title: "Session", job: { id, status: "running", origin: "delegate" } });
const mantaTree = (children) => [node("ses_manta", { title: "Fleet fixes", children })];
const mantaProject = (tree) => project(tree, { windows: [{ index: 1, name: "Fleet fixes", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_manta" }] });

test("Manta's handoffs to Dev and the Architect are one row each, by their own agent and task title, with their own one-liner — never Manta's text", () => {
  const dev = handoff("jd", "dev", "Research layer slice 3");
  const arch = handoff("ja", "architect", "Rework Reviewer and Manta");
  const projects = [mantaProject(mantaTree([virt("jd"), virt("ja")]))];
  const lines = { ses_manta: "Handing that to Dev", ses_jd: "Wiring the sources page", ses_ja: "Testing sample reviews" };
  const out = shape({ rounds: [dev, arch], projects, status: { ses_manta: { running: true, busy: true } }, lineOf: (t) => lines[t.sessionId] ?? "" });
  assert.equal(out.running.length, 3);
  const byJob = Object.fromEntries(out.running.filter((r) => r.kind === "task").map((r) => [r.jobId, r]));
  assert.deepEqual([byJob.jd.agentSlug, byJob.jd.title, byJob.jd.oneLiner, byJob.jd.status], ["dev", "Research layer slice 3", "Wiring the sources page", "in-progress"]);
  assert.deepEqual([byJob.ja.agentSlug, byJob.ja.title, byJob.ja.oneLiner], ["architect", "Rework Reviewer and Manta", "Testing sample reviews"]);
  assert.deepEqual([byJob.jd.project, byJob.jd.projectName], ["site-aaaaaaaaaa", "Site"]);
  assert.deepEqual(byJob.jd.askedBy, { by: "manta", sessionId: "ses_manta" });
  const manta = out.running.find((r) => r.kind === "chat");
  assert.deepEqual([manta.agentSlug, manta.subs], ["manta", []]);
});

test("Manta's own row is there only while Manta itself works: busy only because of a handoff beneath it is not Manta working", () => {
  const dev = handoff("jd", "dev", "Research layer slice 3");
  const projects = [mantaProject(mantaTree([virt("jd")]))];
  const out = shape({ rounds: [dev], projects, status: { ses_manta: { running: false, busy: true }, ses_jd: { running: true, busy: true } } });
  assert.deepEqual(out.running.map((r) => [r.kind, r.agentSlug, r.jobId]), [["task", "dev", "jd"]]);
  // a subagent that is not an agent task still keeps its chat's row alive
  const sub = mantaProject(mantaTree([node("ses_sub", { kind: "virtual", windowIndex: null, title: "Find the pump", job: null })]));
  const out2 = shape({ rounds: [], projects: [sub], status: { ses_manta: { running: false, busy: true }, ses_sub: { running: true, busy: true } } });
  assert.deepEqual(out2.running.map((r) => [r.kind, r.key]), [["chat", "ses_manta"]]);
  assert.equal(out2.running[0].subs.length, 1);
});

test("a handoff's own subagents are the task row's subs, not rows and not the chat's subs", () => {
  const dev = handoff("jd", "dev", "Research layer slice 3");
  const child = node("ses_helper", { kind: "virtual", windowIndex: null, title: "Read the schema", job: null });
  const tree = mantaTree([{ ...virt("jd"), children: [child] }]);
  const out = shape({ rounds: [dev], projects: [mantaProject(tree)], status: { ses_manta: { running: true, busy: true }, ses_jd: { running: true, busy: true }, ses_helper: { running: true, busy: true } } });
  const task = out.running.find((r) => r.jobId === "jd");
  assert.deepEqual(task.subs.map((s) => [s.title, s.status]), [["Read the schema", "in-progress"]]);
  assert.deepEqual(out.running.find((r) => r.kind === "chat").subs, []);
});

// ---- when a row's work started: a real time or none, never 0 / a future time (Fleet → Projects "Working now" timer) ----
const startedOfRow = (status, over = {}) => {
  const projects = [project([node("ses_chat")])];
  const [row] = shape({ projects, status: { ses_chat: { running: true, busy: true, ...status } }, ...over }).running;
  return row.startedAt;
};

test("a chat row's start is when the box says its running turn began", () => {
  assert.equal(startedOfRow({ startedAt: NOW - 9 * MIN }), NOW - 9 * MIN);
});

test("a chat row the box has no start for (null / 0 / missing) says null — never 0, which the page showed as 498897h", () => {
  assert.equal(startedOfRow({ startedAt: null }), null);
  assert.equal(startedOfRow({ startedAt: 0 }), null);
  assert.equal(startedOfRow({}), null);
});

test("a start in the future, or not a number, is not a start", () => {
  assert.equal(startedOfRow({ startedAt: NOW + 5 * MIN }), null);
  assert.equal(startedOfRow({ startedAt: Number.NaN }), null);
});

test("a row with no start of its own takes the one the box records elsewhere (a routine run's own start)", () => {
  const sessions = { startedAtOf: (sid) => (sid === "ses_chat" ? NOW - 4 * MIN : null) };
  const projects = [project([node("ses_chat")])];
  const [row] = shapeFleetTasks({
    rounds: [], now: NOW, slugOfJob: slugOf, projectOf: () => null, verdictOf: () => null, proposalWaiting: () => false, stillNeedsYou: () => false, boxRunning: 0, cap: 10,
    sessions: { projects, statusOf: () => ({ running: true, busy: true }), agentOfSession: () => null, projectOfDir: () => null, lineOf: () => "", ...sessions },
  }).running;
  assert.equal(row.startedAt, NOW - 4 * MIN);
});

test("a row that is busy only through a subagent beneath it starts when that subagent's work did (the oldest running one)", () => {
  const projects = [project([node("ses_chat", { children: [node("ses_a", { kind: "virtual", windowIndex: null }), node("ses_b", { kind: "virtual", windowIndex: null })] })])];
  const status = { ses_chat: { running: false, busy: true }, ses_a: { running: true, busy: true, startedAt: NOW - 3 * MIN }, ses_b: { running: true, busy: true, startedAt: NOW - 20 * MIN } };
  const [row] = shape({ projects, status }).running;
  assert.equal(row.startedAt, NOW - 20 * MIN);
});

test("task rows keep their job's start", () => {
  const j = job({ id: "jt", parentSessionID: "", startedAt: NOW - 2 * HOUR });
  const projects = [project([node("ses_jt", { windowIndex: 4, job: { id: "jt", status: "running", origin: "delegate" } })], { windows: [{ index: 4, name: "x", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_jt" }] })];
  const [row] = shape({ rounds: [j], projects, status: { ses_jt: { running: true, busy: true } } }).running;
  assert.equal(row.startedAt, NOW - 2 * HOUR);
});
