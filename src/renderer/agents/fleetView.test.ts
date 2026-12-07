// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import type { AgentChange, FleetEnded, FleetProject, FleetTask, FleetTasks, NeedsYou, NeedsYouReview, TaskQuestion } from "../../shared/types";
import {
  askedByText,
  buildProjectsOverview,
  projectFactualLine,
  askedByWho,
  changeRecommendation,
  changeTodo,
  decisionReviews,
  decisionsCard,
  DECISIONS_VISIBLE,
  endedBadge,
  factsWithoutBranch,
  fleetHeaderCounts,
  groupNeedsByProject,
  groupSummary,
  groupTasks,
  rowKey,
  inProgressCount,
  lastUpdateLabel,
  needsCounts,
  needsTop,
  questionAssumption,
  readBanner,
  readFleetBy,
  reportedLabel,
  runningFor,
  updatedLabel,
  resumeBlockedReason,
  saveFleetBy,
  sidebarNeeds,
  statusView,
} from "./fleetView";

const task = (over: Partial<FleetTask> = {}): FleetTask => ({
  jobId: "j1",
  rootJobId: "j1",
  title: "Fix the build",
  agentSlug: "dev",
  project: "site",
  projectName: "Site",
  startedAt: 1,
  branch: null,
  askedBy: { by: "you" },
  status: "in-progress",
  pausedAt: null,
  ...over,
});

const review = (over: Partial<NeedsYouReview> = {}): NeedsYouReview => ({
  jobId: "r1",
  agentSlug: "dev",
  project: "site",
  name: "Test exports",
  finishedAt: 5,
  filesChanged: 0,
  branch: null,
  resultText: "",
  reason: "Needs a decision",
  endedBlocked: true,
  ...over,
});

const question = (over: Partial<TaskQuestion> = {}): TaskQuestion => ({
  id: "tq_1",
  rootJobId: "j1",
  jobId: "j1",
  parentSessionID: "ses",
  agentSlug: "dev",
  agentName: "Dev",
  project: "site",
  taskName: "Upgrade the tree",
  questions: [{ question: "Rebuild search?", options: [{ label: "Rebuild it (Recommended)", description: "" }, { label: "Skip", description: "" }], multiple: false }],
  state: "open",
  askedAt: 1,
  answeredAt: null,
  answer: null,
  delivery: null,
  delivering: null,
  error: null,
  ...over,
});

const change = (over: Partial<AgentChange> = {}): AgentChange =>
  ({ id: "c1", kind: "update", slug: "dev", agentName: "Dev", state: "pending", origin: { kind: "job" }, createdAt: 1, ...over }) as AgentChange;

const needs = (over: Partial<NeedsYou> = {}): NeedsYou => ({ questions: [], changes: [], reviews: [], count: 0, ...over });

describe("which view: remembered per device", () => {
  beforeEach(() => localStorage.clear());
  it("defaults to Projects and remembers the last choice", () => {
    expect(readFleetBy()).toBe("projects");
    saveFleetBy("agents");
    expect(readFleetBy()).toBe("agents");
    localStorage.setItem("manta:fleet:view", "nonsense");
    expect(readFleetBy()).toBe("projects");
  });
});

describe("groupTasks", () => {
  const names = (slug: string) => ({ dev: "Dev", pd: "Product Designer" })[slug] ?? slug;
  const tasks = [
    task({ jobId: "a", project: "capo", projectName: "Capo", status: "paused-by-you", pausedAt: 1 }),
    task({ jobId: "b", project: "site", projectName: "Site" }),
    task({ jobId: "c", project: "capo", projectName: "Capo", agentSlug: "pd" }),
    task({ jobId: "d", project: null, projectName: null, agentSlug: "pd" }),
  ];
  it("by project: groups with something in progress come first, then paused-only ones; in-progress rows first inside a group", () => {
    const g = groupTasks(tasks, "projects", names);
    expect(g.map((x) => [x.label, x.tasks.map((t) => t.jobId)])).toEqual([
      ["Capo", ["c", "a"]],
      ["Site", ["b"]],
      ["No project", ["d"]],
    ]);
  });
  it("by agent: one group per agent, named by the team", () => {
    const g = groupTasks(tasks, "agents", names);
    expect(g.map((x) => [x.label, x.key, x.tasks.map((t) => t.jobId)])).toEqual([
      ["Dev", "dev", ["b", "a"]],
      ["Product Designer", "pd", ["c", "d"]],
    ]);
  });
  it("a chat in a workspace the registry doesn't know is grouped under the workspace's name, apart from rows with no project at all", () => {
    const g = groupTasks(
      [task({ jobId: "", key: "s1", kind: "chat", project: null, projectName: "mantaui-box" }), task({ jobId: "", key: "s2", kind: "chat", project: null, projectName: "mantaui-box" }), task({ jobId: "x", project: null, projectName: null })],
      "projects",
      names,
    );
    expect(g.map((x) => [x.label, x.tasks.map((t) => t.key ?? t.jobId)])).toEqual([
      ["mantaui-box", ["s1", "s2"]],
      ["No project", ["x"]],
    ]);
  });
  it("a group that is only paused goes last", () => {
    const g = groupTasks([task({ jobId: "p", project: "z", projectName: "Z", status: "paused-by-you" }), task({ jobId: "r" })], "projects", names);
    expect(g.map((x) => x.label)).toEqual(["Site", "Z"]);
  });
});

describe("rowKey", () => {
  it("is the row's own key, else its job id (an older box sends no key)", () => {
    expect(rowKey(task({ jobId: "j", key: "ses_1" }))).toBe("ses_1");
    expect(rowKey(task({ jobId: "j" }))).toBe("j");
  });
});

describe("counts and summaries", () => {
  it("summarises a group: n in progress · n paused (the words of the mockup)", () => {
    expect(groupSummary([task(), task({ jobId: "2" }), task({ jobId: "3", status: "paused-by-you" })])).toBe("2 in progress · 1 paused");
    expect(groupSummary([task()])).toBe("1 in progress");
    expect(groupSummary([task({ status: "paused-by-you" })])).toBe("1 paused");
  });
  it("the header and the sidebar count the same thing: tasks in progress", () => {
    const t = [task(), task({ jobId: "2", status: "paused-by-you" })];
    expect(inProgressCount(t)).toBe(1);
    expect(fleetHeaderCounts(t)).toBe("1 in progress · 1 paused");
    expect(fleetHeaderCounts([])).toBe("");
  });
});

describe("statusView: only what the box records", () => {
  it("In progress, or Paused by you with how long ago", () => {
    expect(statusView(task(), 100)).toEqual({ label: "In progress", tone: "ok", sub: null });
    expect(statusView(task({ status: "paused-by-you", pausedAt: 100 - 3 * 3_600_000 }), 100)).toEqual({ label: "Paused by you", tone: "idle", sub: "3h ago" });
    expect(statusView(task({ status: "paused-by-you", pausedAt: null }), 100).sub).toBeNull();
  });
  it("the four outcome badges", () => {
    expect(endedBadge("done")).toEqual({ label: "Ended", tone: "ok" });
    expect(endedBadge("didnt-finish")).toEqual({ label: "Didn’t finish", tone: "bad" });
    expect(endedBadge("interrupted")).toEqual({ label: "Interrupted", tone: "cut" });
    expect(endedBadge("stopped")).toEqual({ label: "Stopped by you", tone: "neutral" });
  });
  it("Resume says why it can't while the box is full", () => {
    expect(resumeBlockedReason(false, 10)).toBeNull();
    expect(resumeBlockedReason(true, 10)).toBe("Can’t resume yet: 10 tasks are already running. It can start when one finishes.");
  });
  it("who asked", () => {
    expect(askedByText({ by: "you" }, null)).toBe("asked by you");
    expect(askedByText({ by: "manta", sessionId: "s" }, "Limits cleanup")).toBe("asked by Manta in Limits cleanup");
    expect(askedByText({ by: "manta", sessionId: null }, null)).toBe("asked by Manta");
    expect(askedByText({ by: "routine" }, null)).toBe("a routine");
    expect(askedByWho({ by: "you" }, null)).toBe("You");
    expect(askedByWho({ by: "manta", sessionId: "s" }, "Limits cleanup")).toBe("Manta in Limits cleanup");
    expect(askedByWho({ by: "manta", sessionId: null }, null)).toBe("Manta");
    expect(askedByWho({ by: "routine" }, null)).toBe("A routine");
  });
});

describe("Needs you counts: decisions block, questions never do", () => {
  it("decisions = pending changes + reviews that ended on a decision; a branch review from an older box is dropped", () => {
    const d = needs({ changes: [change()], reviews: [review(), review({ jobId: "old", endedBlocked: false, reason: "Branch ready to merge · 3 files" }), review({ jobId: "old2", endedBlocked: undefined })], questions: [question()] });
    expect(decisionReviews(d).map((r) => r.jobId)).toEqual(["r1"]);
    expect(needsCounts(d)).toEqual({ decisions: 2, questions: 1 });
    expect(needsCounts(null)).toEqual({ decisions: 0, questions: 0 });
  });
  it("sidebar: a red number for decisions only; a blue dot when only questions are open; nothing when empty or unread", () => {
    expect(sidebarNeeds(needs({ changes: [change()], questions: [question()] }))).toEqual({ decisions: 1, questionDot: false });
    expect(sidebarNeeds(needs({ questions: [question()] }))).toEqual({ decisions: 0, questionDot: true });
    expect(sidebarNeeds(needs())).toEqual({ decisions: 0, questionDot: false });
    expect(sidebarNeeds(null)).toEqual({ decisions: 0, questionDot: false });
  });
  it("the top of Fleet: a card for decisions with the first one named; no line for optional questions", () => {
    const name = (slug: string) => (slug === "architect" ? "Architect" : slug);
    expect(needsTop(needs({ questions: [question()] }), name)).toBeNull();
    expect(needsTop(needs(), name)).toBeNull();
    const one = needsTop(needs({ changes: [change({ slug: "dev", agentName: "Dev" })] }), name);
    expect(one?.heading).toBe("1 decision is waiting for you");
    expect(one?.detail).toMatch(/^Approve the change to Dev/);
    const many = needsTop(needs({ changes: [change()], reviews: [review()] }), name);
    expect(many?.heading).toBe("2 decisions are waiting for you");
    expect(many?.detail).toMatch(/and 1 other$/);
  });
});

describe("what a card says", () => {
  it("the question's fallback line names the agent, and only claims the recommended option when there is one", () => {
    expect(questionAssumption(question(), "Dev")).toBe("If no one answers, Dev goes with the recommended option, so it’s fine to ignore this.");
    const plain = question({ questions: [{ question: "q", options: [{ label: "A", description: "" }], multiple: false }] });
    expect(questionAssumption(plain, "Dev")).toBeNull();
    const multi = question({ questions: [{ question: "q", options: [{ label: "A (Recommended)", description: "" }], multiple: true }] });
    expect(questionAssumption(multi, "Dev")).toBeNull();
  });
  it("Manta recommends approving a clean change, and reading it first when a review or a trial flagged something", () => {
    expect(changeRecommendation(change())).toBe("Manta recommends approving it.");
    expect(changeRecommendation(change({ scriptReview: { verdict: "flagged", reasons: ["x"], model: "m", at: 1 } }))).toBe("Manta recommends reading it first: an independent check flagged a script.");
    expect(changeRecommendation(change({ contentReview: { verdict: "error", reasons: [], carried: [], model: "m", at: 1 } }))).toBe("Manta recommends reading it first: an independent check couldn’t run.");
    expect(changeRecommendation(change({ trial: { id: "t", verdicts: [{ case: "a", pass: true, quote: "", note: "" }, { case: "b", pass: false, quote: "", note: "" }] } }))).toBe("Manta recommends reading it first: 1 of 2 test cases didn’t pass.");
  });
  it("the title of a change item says what is being decided", () => {
    expect(changeTodo(change({ kind: "update", agentName: "Dev" }))).toBe("Approve the change to Dev?");
    expect(changeTodo(change({ kind: "create", agentName: "Scout" }))).toBe("Approve creating Scout?");
    expect(changeTodo(change({ origin: { kind: "template-update", templateHash: "h" } as never, agentName: "Dev" }))).toBe("Approve the built-in update to Dev?");
    expect(changeTodo(change({ origin: { kind: "learned" } as never, agentName: "Dev" }))).toBe("Approve what Dev learned?");
  });
  it("items group under their project, decisions before questions, projects in first-seen order", () => {
    const g = groupNeedsByProject(
      [
        { id: "q1", urgency: "question", project: "site" },
        { id: "d1", urgency: "decision", project: "capo" },
        { id: "d2", urgency: "decision", project: "site" },
        { id: "d3", urgency: "decision", project: null },
      ],
      (slug) => (slug ? slug.toUpperCase() : "Other"),
    );
    expect(g.map((x) => [x.label, x.items.map((i) => i.id)])).toEqual([
      ["CAPO", ["d1"]],
      ["SITE", ["d2", "q1"]],
      ["Other", ["d3"]],
    ]);
  });
});

describe("banners: a stale read says so, with the last update's time", () => {
  const at = new Date(2026, 10, 28, 14, 2).getTime();
  it("formats the time of the last update", () => {
    expect(lastUpdateLabel(at)).toBe("14:02");
    expect(lastUpdateLabel(null)).toBeNull();
  });
  it("nothing to say while the read is fine", () => {
    expect(readBanner({ connected: true, hasData: true, error: null, refreshError: null, updatedAt: at }, "Fleet")).toBeNull();
  });
  it("unreachable box beats a failed read: warn, last update, Try now", () => {
    expect(readBanner({ connected: false, hasData: true, error: null, refreshError: "x", updatedAt: at }, "Fleet")).toEqual({
      tone: "warn",
      title: "Can’t reach your box right now.",
      text: "This is the last update, from 14:02. It will reconnect on its own.",
      action: "Try now",
    });
  });
  it("a failed refresh keeps the data: bad banner naming the page and the last update", () => {
    expect(readBanner({ connected: true, hasData: true, error: null, refreshError: "busy", updatedAt: at }, "Needs you")).toEqual({
      tone: "bad",
      title: "Couldn’t refresh Needs you.",
      text: "Nothing was changed. Below is the last update, from 14:02.",
      action: "Try again",
    });
  });
  it("a first read that failed has nothing to show below", () => {
    expect(readBanner({ connected: true, hasData: false, error: "busy", refreshError: null, updatedAt: null }, "Fleet")).toEqual({
      tone: "bad",
      title: "Couldn’t load Fleet.",
      text: "busy",
      action: "Try again",
    });
  });
});

describe("an agent's own conversation asked for the task (agent chat tasks)", () => {
  const by = { by: "agent-chat" as const, agentSlug: "dev", sessionId: "ses_conv" };
  it("Details' Asked by reads '<Agent>, in your conversation'", () => {
    expect(askedByWho(by, null, "Dev")).toBe("Dev, in your conversation");
    expect(askedByText(by, null, "Dev")).toBe("asked by Dev in your conversation");
    expect(askedByWho(by, null)).toBe("Your agent, in your conversation");
  });
  it("a question in a conversation is a decision: it counts, and tops Fleet's card", () => {
    const data = { questions: [], changes: [], reviews: [], count: 1, chatQuestions: [{ id: "f", slug: "dev", agentName: "Dev", sessionId: "s", question: "Which project?", options: [], askedAt: 1 }] } as never;
    expect(needsCounts(data)).toEqual({ decisions: 1, questions: 0 });
    expect(sidebarNeeds(data)).toEqual({ decisions: 1, questionDot: false });
    expect(needsTop(data, (s) => s)).toEqual({ heading: "1 decision is waiting for you", detail: "Dev is waiting for your answer" });
    expect(needsCounts({ questions: [], changes: [], reviews: [], count: 0 } as never)).toEqual({ decisions: 0, questions: 0 });
  });
});


// ===== Projects overview (spec 2026-11-29-fleet-projects-overview.md §4) =====
describe("buildProjectsOverview", () => {
  const NOW = 1_800_000_000_000;
  const MIN = 60_000;
  const DAY = 86_400_000;
  const name = (slug: string) => (slug === "dev" ? "Dev" : slug === "pd" ? "Product Designer" : slug);
  const run = (over: Partial<FleetTask> = {}): FleetTask => task({ project: "mantaui", projectName: "MantaUI", startedAt: NOW - 10 * MIN, ...over });
  const proj = (slug: string, over: Partial<FleetProject> = {}): FleetProject => ({ slug, name: slug[0].toUpperCase() + slug.slice(1), summary: null, lastEnded: null, activeWithin7d: false, ...over });
  const tasks = (running: FleetTask[], projects: FleetProject[], ended: FleetEnded[] = []): FleetTasks => ({ asOf: NOW, running, ended, cap: 10, full: false, projects });
  const needsOf = (over: Partial<NeedsYou> = {}): NeedsYou => ({ questions: [], changes: [], reviews: [], count: 0, ...over });
  const build = (t: FleetTasks, n: NeedsYou | null = needsOf()) => buildProjectsOverview({ tasks: t, needs: n, agentName: name })!;
  const endedRow = (over: Partial<FleetEnded> = {}): FleetEnded => ({
    jobId: "e1", rootJobId: "e1", title: "Done thing", agentSlug: "dev", project: "mantaui", projectName: "MantaUI", startedAt: 1, branch: null, askedBy: { by: "you" },
    endedAt: NOW - MIN, outcome: "done", sentence: "Its report is in the chat that asked.", facts: "", ...over,
  });
  const decision = (project: string | null, over: Partial<NeedsYouReview> = {}) => review({ jobId: `r_${project}`, project, name: "Give the audio test more time, or drop it?", finishedAt: NOW - 2 * 60 * MIN, ...over });

  it("AC-1: a project with a decision is Waiting on you and is listed before In progress projects, running or not", () => {
    const t = tasks([run({ jobId: "a", project: "alpha", projectName: "Alpha" }), run({ jobId: "b", project: "beta", projectName: "Beta" })], [proj("alpha"), proj("beta"), proj("capo")]);
    const o = build(t, needsOf({ reviews: [decision("capo")] }));
    expect(o.sections.map((s) => [s.slug, s.status])).toEqual([["capo", "waiting"], ["alpha", "in-progress"], ["beta", "in-progress"]]);
  });

  it("AC-2: a running row and no decision is In progress", () => {
    const o = build(tasks([run()], [proj("mantaui")]));
    expect(o.sections[0]).toMatchObject({ slug: "mantaui", status: "in-progress" });
  });

  it("AC-3: only paused rows (or only recent activity) and no decision: no section, one line under Quiet", () => {
    const paused = run({ project: "poly", projectName: "Poly", status: "paused-by-you", pausedAt: NOW - DAY, title: "Split trading settings" });
    const o = build(tasks([paused], [proj("poly"), proj("old", { activeWithin7d: true, lastEnded: { title: "Pricing page", sentence: "Its report is in the chat that asked.", endedAt: NOW - 8 * 60 * MIN } })]));
    expect(o.sections).toEqual([]);
    expect(o.quiet.map((q) => q.slug)).toEqual(expect.arrayContaining(["poly", "old"]));
    expect(o.empty).toBe(true);
  });

  it("AC-4: an open question never changes the status; its line shows in the section, and nowhere when the project has no section", () => {
    const q = question({ id: "tq_9", project: "mantaui", questions: [{ question: "Should Dev rebuild search?", options: [], multiple: false }], askedAt: NOW - 6 * MIN });
    const withSection = build(tasks([run()], [proj("mantaui")]), needsOf({ questions: [q] }));
    expect(withSection.sections[0].status).toBe("in-progress");
    expect(withSection.sections[0].question).toEqual({ text: "Should Dev rebuild search?" });
    const none = build(tasks([], [proj("mantaui", { activeWithin7d: true })]), needsOf({ questions: [q] }));
    expect(none.sections).toEqual([]);
    expect(JSON.stringify(none)).not.toContain("Should Dev rebuild search?");
  });

  it("AC-5: inside a group the most running tasks first, then by name; Quiet is newest activity first", () => {
    const t = tasks(
      [run({ jobId: "1", project: "zed", projectName: "Zed" }), run({ jobId: "2", project: "alpha", projectName: "Alpha" }), run({ jobId: "3", project: "busy", projectName: "Busy" }), run({ jobId: "4", project: "busy", projectName: "Busy" })],
      [proj("zed"), proj("alpha"), proj("busy"), proj("q1", { activeWithin7d: true, lastEnded: { title: "A", sentence: "s", endedAt: NOW - 5 * 60 * MIN } }), proj("q2", { activeWithin7d: true, lastEnded: { title: "B", sentence: "s", endedAt: NOW - 1 * 60 * MIN } })],
    );
    const o = build(t);
    expect(o.sections.map((s) => s.slug)).toEqual(["busy", "alpha", "zed"]);
    expect(o.quiet.map((q) => q.slug)).toEqual(["q2", "q1"]);
  });

  it("AC-6: a project with nothing running, paused, waiting or recent is not shown at all", () => {
    const o = build(tasks([], [proj("idle")]));
    expect(o.sections).toEqual([]);
    expect(o.quiet).toEqual([]);
  });

  it("AC-7: header 'N active projects · A agents on T tasks'; counts agents and tasks separately; empty header with no section", () => {
    const t = tasks(
      [run({ jobId: "1", agentSlug: "dev" }), run({ jobId: "2", agentSlug: "dev" }), run({ jobId: "3", agentSlug: "pd" }), run({ jobId: "4", agentSlug: "dev", project: "other", projectName: "Other" })],
      [proj("mantaui"), proj("other")],
    );
    const o = build(t);
    expect(o.counts).toEqual({ projects: 2, agents: 2, tasks: 4 });
    expect(o.header).toBe("2 active projects · 2 agents on 4 tasks");
    expect(build(tasks([run({ agentSlug: "dev" })], [proj("mantaui")])).header).toBe("1 active project · 1 agent on 1 task");
    expect(build(tasks([], [])).header).toBe("");
  });

  it("AC-8: 'Nothing needs you right now' only when no decision waits anywhere", () => {
    expect(build(tasks([run()], [proj("mantaui")])).anyDecision).toBe(false);
    expect(build(tasks([run()], [proj("mantaui")]), needsOf({ reviews: [decision("mantaui")] })).anyDecision).toBe(true);
    expect(build(tasks([run()], [proj("mantaui")]), needsOf({ chatQuestions: [{ id: "c", slug: "dev", agentName: "Dev", sessionId: "s", question: "Which?", options: [], askedAt: 1 }] })).anyDecision).toBe(true);
  });

  it("AC-23: Working now lists each agent once with one line per running row (newest first), phrase else title; paused rows never appear", () => {
    const rows = [
      run({ jobId: "old", agentSlug: "dev", title: "Older task", startedAt: NOW - 30 * MIN }),
      run({ jobId: "new", agentSlug: "dev", title: "Newer task", startedAt: NOW - 5 * MIN }),
      run({ jobId: "pdj", agentSlug: "pd", title: "Draft the page" }),
      run({ jobId: "pz", agentSlug: "dev", status: "paused-by-you", pausedAt: NOW - MIN, title: "Paused one" }),
    ];
    const summary = { state: "ready" as const, text: "x", writtenAt: NOW, phrases: { new: "Upgrading the file browser" } };
    const o = build(tasks(rows, [proj("mantaui", { summary })]));
    const s = o.sections[0];
    expect(s.working.map((a) => a.agentSlug).sort()).toEqual(["dev", "pd"]);
    const dev = s.working.find((a) => a.agentSlug === "dev")!;
    expect(dev.lines.map((l) => [l.key, l.text])).toEqual([["new", "Upgrading the file browser"], ["old", "Older task"]]);
    expect(JSON.stringify(s.working)).not.toContain("Paused one");
  });

  it("Working now: a line's start is the row's real start; 0 / null is null, so no duration can be drawn from it", () => {
    const rows = [run({ jobId: "ok", startedAt: NOW - 5 * MIN }), run({ jobId: "zero", startedAt: 0 }), run({ jobId: "nul", startedAt: null })];
    const lines = build(tasks(rows, [proj("mantaui")])).sections[0].working.flatMap((a) => a.lines);
    expect(Object.fromEntries(lines.map((l) => [l.key, l.startedAt]))).toEqual({ ok: NOW - 5 * MIN, zero: null, nul: null });
  });

  it("Working now: a trailing separator is dropped from a line's text; one with something after it stays", () => {
    const rows = [run({ jobId: "a", title: "Routine · Daily ronda pulse ·" }), run({ jobId: "b", title: "Routine · Daily ronda pulse · 30 Nov 09:00" }), run({ jobId: "c", title: "Fix it - " })];
    const lines = build(tasks(rows, [proj("mantaui")])).sections[0].working.flatMap((a) => a.lines);
    expect(Object.fromEntries(lines.map((l) => [l.key, l.text]))).toEqual({ a: "Routine · Daily ronda pulse", b: "Routine · Daily ronda pulse · 30 Nov 09:00", c: "Fix it" });
  });

  it("AC-24: the decision card names the newest decision, who waits and how many more", () => {
    const r1 = decision("capo", { jobId: "r1", name: "Older ask", finishedAt: NOW - 5 * 60 * MIN });
    const r2 = decision("capo", { jobId: "r2", name: "Newest ask", finishedAt: NOW - 1 * 60 * MIN, agentSlug: "pd" });
    const o = build(tasks([], [proj("capo")]), needsOf({ reviews: [r1, r2] }));
    expect(o.sections[0].decision).toEqual({ title: "Newest ask", who: "Product Designer", at: NOW - 60 * MIN, more: 1, ask: "decision" });
    const one = build(tasks([], [proj("capo")]), needsOf({ reviews: [r1] }));
    expect(one.sections[0].decision?.more).toBe(0);
  });

  it("AC-24: a pending change is a decision of its task's project (changeProjects)", () => {
    const change = { id: "c1", kind: "update", slug: "dev", agentName: "Dev", createdAt: NOW - MIN, origin: { kind: "job" } } as unknown as AgentChange;
    const o = build(tasks([], [proj("mantaui")]), needsOf({ changes: [change], changeProjects: { c1: "mantaui" } }));
    expect(o.sections[0]).toMatchObject({ slug: "mantaui", status: "waiting" });
    expect(o.sections[0].decision).toMatchObject({ title: "Approve the change to Dev?", who: "Dev" });
  });

  it("AC-26: rows with no project go under 'Not in a project': working only, no summary, no Quiet line", () => {
    const loose = run({ jobId: "l1", project: null, projectName: null, title: "Loose task" });
    const o = build(tasks([loose], []));
    expect(o.sections).toEqual([]);
    expect(o.unassigned?.working[0].lines[0].text).toBe("Loose task");
    expect(o.empty).toBe(false);
    expect(o.quiet).toEqual([]);
  });

  it("AC-27: decisions with no project become one 'Not tied to a project' card", () => {
    const change = { id: "c2", kind: "update", slug: "dev", agentName: "Dev", createdAt: NOW - 10 * MIN, origin: { kind: "chat" } } as unknown as AgentChange;
    const ask = { id: "q", slug: "pd", agentName: "Product Designer", sessionId: "s", question: "Which colour?", options: [], askedAt: NOW - 3 * MIN };
    const o = build(tasks([], []), needsOf({ changes: [change], changeProjects: { c2: null }, chatQuestions: [ask] }));
    expect(o.loose).toEqual({ title: "Which colour?", who: "Product Designer", at: NOW - 3 * MIN, more: 1, ask: "decision" });
    expect(o.empty).toBe(false);
  });

  it("AC-28: the Quiet line is 'Paused by you: <title>', else the newer of the stored summary and the last ended task", () => {
    const paused = run({ project: "poly", projectName: "Poly", status: "paused-by-you", pausedAt: NOW - DAY, title: "Split trading settings" });
    const stored = { state: "ready" as const, text: "Nothing is moving.", writtenAt: NOW - 3 * DAY, phrases: {} };
    const ended = { title: "Pricing page", sentence: "Its report is in the chat that asked.", endedAt: NOW - 2 * DAY };
    const o = build(tasks([paused], [proj("poly"), proj("a", { summary: stored, lastEnded: ended, activeWithin7d: true }), proj("b", { summary: { ...stored, writtenAt: NOW - DAY }, lastEnded: ended, activeWithin7d: true })]));
    const by = Object.fromEntries(o.quiet.map((q) => [q.slug, q]));
    expect(by.poly).toMatchObject({ kind: "paused", text: "Paused by you: Split trading settings", at: NOW - DAY });
    expect(by.a).toMatchObject({ kind: "ended", text: "Pricing page: its report is in the chat that asked.", at: NOW - 2 * DAY });
    expect(by.b).toMatchObject({ kind: "summary", text: "Nothing is moving.", at: NOW - DAY });
  });

  it("AC-42: a v2 summary's Quiet line is its TITLE (time: written); the newer of that and the last ended task wins; a v1 entry (no title) still shows its text", () => {
    const v2 = { state: "ready" as const, text: "Short summary.", title: "Audio check waits for a slot", short: "Short summary.", details: ["A bullet."], writtenAt: NOW - DAY, phrases: {} };
    const v1 = { state: "ready" as const, text: "Nothing is moving.", writtenAt: NOW - DAY, phrases: {} };
    const ended = { title: "Pricing page", sentence: "Its report is in the chat that asked.", endedAt: NOW - 2 * DAY };
    const o = build(tasks([], [
      proj("a", { summary: v2, lastEnded: ended, activeWithin7d: true }),
      proj("b", { summary: { ...v2, writtenAt: NOW - 3 * DAY }, lastEnded: ended, activeWithin7d: true }),
      proj("c", { summary: v1, lastEnded: null, activeWithin7d: true }),
      proj("d", { summary: { ...v2, title: null }, lastEnded: null, activeWithin7d: true }),
    ]));
    const by = Object.fromEntries(o.quiet.map((q) => [q.slug, q]));
    expect(by.a).toMatchObject({ kind: "summary", text: "Audio check waits for a slot", at: NOW - DAY });
    expect(by.b).toMatchObject({ kind: "ended", text: "Pricing page: its report is in the chat that asked." });
    expect(by.c).toMatchObject({ kind: "summary", text: "Nothing is moving." });
    expect(by.d).toMatchObject({ kind: "summary", text: "Short summary." });
  });

  it("AC-41: a project with an enabled routine or scheduled task and no other activity is shown under Quiet (never a section); one without is not shown", () => {
    const v2 = { state: "ready" as const, text: "s", title: "A check runs tonight", short: "s", details: [], writtenAt: NOW - 5 * MIN, phrases: {} };
    const o = build(tasks([], [
      proj("sched", { activeWithin7d: false, scheduled: true, summary: v2 }),
      proj("sched2", { activeWithin7d: false, scheduled: true }),
      proj("idle", { activeWithin7d: false }),
    ]));
    expect(o.sections).toEqual([]);
    expect(o.quiet.map((q) => q.slug).sort()).toEqual(["sched", "sched2"]);
    expect(o.quiet.find((q) => q.slug === "sched")).toMatchObject({ kind: "summary", text: "A check runs tonight" });
    expect(o.quiet.find((q) => q.slug === "sched2")).toMatchObject({ kind: "none", text: "Scheduled work is set up for this project." });
    // no scheduled work and nothing else to say keeps the old words
    const idle = build(tasks([], [proj("idle2", { activeWithin7d: true })]));
    expect(idle.quiet[0]).toMatchObject({ kind: "none", text: "Nothing is running." });
    expect(o.empty).toBe(true);
  });

  it("fix 1 (AC-7): the header counts come from project sections only — unassigned running tasks are not counted", () => {
    const loose = run({ jobId: "l1", project: null, projectName: null, agentSlug: "pd" });
    const only = build(tasks([loose], []));
    expect(only.counts).toEqual({ projects: 0, agents: 0, tasks: 0 });
    expect(only.header).toBe("");
    expect(only.unassigned).not.toBeNull(); // still listed on the page
    const mixed = build(tasks([run({ jobId: "a", agentSlug: "dev" }), loose], [proj("mantaui")]));
    expect(mixed.counts).toEqual({ projects: 1, agents: 1, tasks: 1 });
    expect(mixed.header).toBe("1 active project · 1 agent on 1 task");
  });

  it("fix 2 (AC-5): Quiet sorts by the project's latest activity — a pause does not hide a newer completion; the paused wording stays", () => {
    const paused = run({ project: "pa", projectName: "Pa", status: "paused-by-you", pausedAt: NOW - 2 * DAY, title: "Split settings" });
    const o = build(tasks([paused], [
      proj("pa", { activeWithin7d: true, lastEnded: { title: "Finished today", sentence: "Its report is in the chat that asked.", endedAt: NOW - 60 * MIN } }),
      proj("pb", { activeWithin7d: true, lastEnded: { title: "Older", sentence: "Its report is in the chat that asked.", endedAt: NOW - 1.5 * DAY } }),
    ]));
    expect(o.quiet.map((q) => q.slug)).toEqual(["pa", "pb"]);
    expect(o.quiet[0]).toMatchObject({ kind: "paused", text: "Paused by you: Split settings", at: NOW - 2 * DAY });
  });

  it("fix 3: a Quiet line whose last task stopped on a decision (none waits now) says 'Last work: <title>', not the outcome sentence", () => {
    const stopped = { title: "Test transcript exports with real audio", sentence: "It stopped to ask for a decision.", endedAt: NOW - 2 * 60 * MIN, endedOnDecision: true };
    const o = build(tasks([], [proj("capo", { activeWithin7d: true, lastEnded: stopped }), proj("other", { activeWithin7d: true, lastEnded: { ...stopped, endedOnDecision: false, sentence: "It ran out of time." } })]));
    const by = Object.fromEntries(o.quiet.map((q) => [q.slug, q.text]));
    expect(by.capo).toBe("Last work: Test transcript exports with real audio");
    expect(by.other).toBe("Test transcript exports with real audio: it ran out of time.");
  });

  it("fix 4: the box's fixed outcome sentence starts lower-case after the colon; a task title is left as it is", () => {
    const o = build(tasks([], [proj("a", { activeWithin7d: true, lastEnded: { title: "Review the Pricing page", sentence: "Its report is in the chat that asked.", endedAt: NOW - MIN } })]));
    expect(o.quiet[0].text).toBe("Review the Pricing page: its report is in the chat that asked.");
  });

  it("round 3: no ended or paused rows anywhere in a section (no Ended today)", () => {
    const rows = [run({ jobId: "r" }), run({ jobId: "p", status: "paused-by-you", pausedAt: NOW - MIN, title: "Paused" })];
    const o = build(tasks(rows, [proj("mantaui")], [endedRow({ title: "Ended earlier" })]));
    const text = JSON.stringify(o.sections);
    expect(text).not.toContain("Ended earlier");
    expect(text).not.toContain("Paused");
    expect(o.sections[0]).not.toHaveProperty("ended");
  });

  it("an older box (no `projects`) builds nothing: the page falls back to today's rows", () => {
    expect(buildProjectsOverview({ tasks: { asOf: NOW, running: [run()], ended: [], cap: 10, full: false }, needs: needsOf(), agentName: name })).toBeNull();
  });
});

describe("projectFactualLine (§6.5)", () => {
  it("joins the parts in order and leaves zero parts out", () => {
    expect(projectFactualLine({ agents: 1, waiting: false, doneToday: 0 })).toBe("1 agent is working on this project.");
    expect(projectFactualLine({ agents: 3, waiting: true, doneToday: 2 })).toBe("3 agents are working on this project. It’s waiting on your decision. 2 tasks finished today.");
    expect(projectFactualLine({ agents: 0, waiting: true, doneToday: 1 })).toBe("It’s waiting on your decision. 1 task finished today.");
    expect(projectFactualLine({ agents: 0, waiting: false, doneToday: 0 })).toBe("Nothing is running right now.");
  });
});

describe("factsWithoutBranch", () => {
  it("drops the branch clause and keeps the other facts, in order", () => {
    expect(factsWithoutBranch("Hit its time limit · 1 file changed · branch agent/dev/x (in the project)")).toBe("Hit its time limit · 1 file changed");
    expect(factsWithoutBranch("6 files changed · branch agent/dev/x (not in the project yet)")).toBe("6 files changed");
    expect(factsWithoutBranch("Stopped by you")).toBe("Stopped by you");
  });
  it("is empty when the branch was all there was, or nothing was recorded", () => {
    expect(factsWithoutBranch("branch agent/dev/x")).toBe("");
    expect(factsWithoutBranch("No details recorded")).toBe("");
  });
});


describe("runningFor / updatedLabel (Fleet → Projects)", () => {
  const NOW = 1_800_000_000_000;
  const MIN = 60_000;
  it("runningFor: a duration from a real past start; null for a missing, zero, non-finite or future start", () => {
    expect(runningFor(NOW - 18 * MIN, NOW)).toBe("18m");
    expect(runningFor(NOW - 90 * MIN, NOW)).toBe("1h30m");
    for (const bad of [null, undefined, 0, -5, Number.NaN, NOW + MIN]) expect(runningFor(bad as number | null, NOW)).toBeNull();
  });
  it("updatedLabel: full words, capital U, 'just now' under a minute", () => {
    expect(updatedLabel(NOW - 5_000, NOW)).toBe("Updated just now");
    expect(updatedLabel(NOW - 59_000, NOW)).toBe("Updated just now");
    expect(updatedLabel(NOW - MIN, NOW)).toBe("Updated 1 minute ago");
    expect(updatedLabel(NOW - 9 * MIN, NOW)).toBe("Updated 9 minutes ago");
    expect(updatedLabel(NOW - 59 * MIN, NOW)).toBe("Updated 59 minutes ago");
    expect(updatedLabel(NOW - 60 * MIN, NOW)).toBe("Updated 1 hour ago");
    expect(updatedLabel(NOW - 2 * 60 * MIN - 20 * MIN, NOW)).toBe("Updated 2 hours ago");
    expect(updatedLabel(NOW - 24 * 60 * MIN, NOW)).toBe("Updated 1 day ago");
    expect(updatedLabel(NOW - 3 * 24 * 60 * MIN, NOW)).toBe("Updated 3 days ago");
  });
  it("updatedLabel: a future or invalid time reads 'just now', never a negative age", () => {
    expect(updatedLabel(NOW + 5 * MIN, NOW)).toBe("Updated just now");
    expect(updatedLabel(Number.NaN, NOW)).toBe("Updated just now");
  });
});

describe("reportedLabel (the time of a project's outcome sentence)", () => {
  const NOW = 1_800_000_000_000;
  const MIN = 60_000;
  it("is lowercase relative words, 'just now' under a minute, never negative", () => {
    expect(reportedLabel(NOW - 5_000, NOW)).toBe("reported just now");
    expect(reportedLabel(NOW - 3 * MIN, NOW)).toBe("reported 3 minutes ago");
    expect(reportedLabel(NOW - MIN, NOW)).toBe("reported 1 minute ago");
    expect(reportedLabel(NOW - 2 * 60 * MIN, NOW)).toBe("reported 2 hours ago");
    expect(reportedLabel(NOW - 3 * 24 * 60 * MIN, NOW)).toBe("reported 3 days ago");
    expect(reportedLabel(NOW + 5 * MIN, NOW)).toBe("reported just now");
  });
});

describe("decisionsCard (the first block of Projects: only what the Needs you read says, never requests)", () => {
  const NOW = 1_800_000_000_000;
  const MIN = 60_000;
  const agentName = (slug: string) => (slug === "dev" ? "Dev" : slug);
  const projectName = (slug: string | null) => (slug === "alder" ? "Alder" : slug === "birch" ? "Birch" : null);
  const ask = (id: string, at: number) => ({ id, slug: "pd", agentName: "Analyst", sessionId: "s", question: `Question ${id}?`, options: [], askedAt: at });

  it("is null without a decision (an open question is not one)", () => {
    expect(decisionsCard(needs(), agentName, projectName, NOW)).toBeNull();
    expect(decisionsCard(needs({ questions: [question()] }), agentName, projectName, NOW)).toBeNull();
  });

  it("counts like the sidebar, lists newest first with who, how long and the project's name, and says 1 decision in the singular", () => {
    const n = needs({
      changes: [change({ id: "c1", createdAt: NOW - 12 * MIN })],
      changeProjects: { c1: "alder" },
      reviews: [review({ jobId: "r1", name: "Pricing copy: billed annually or pay yearly?", project: "birch", agentSlug: "dev", finishedAt: NOW - 2 * MIN })],
    });
    const card = decisionsCard(n, agentName, projectName, NOW)!;
    expect(card.heading).toBe("2 decisions are waiting for you");
    expect(card.items.map((i) => i.title)).toEqual(["Pricing copy: billed annually or pay yearly?", "Approve the change to Dev?"]);
    expect(card.items.map((i) => i.meta)).toEqual(["Dev · 2 minutes ago · Birch", "Dev · 12 minutes ago · Alder"]);
    expect(card.more).toBe(0);
    const one = decisionsCard(needs({ chatQuestions: [ask("q1", NOW - 3 * MIN)] }), agentName, projectName, NOW)!;
    expect(one.heading).toBe("1 decision is waiting for you");
    expect(one.items[0].meta).toBe("Analyst · 3 minutes ago"); // not tied to a project: no project name
  });

  it("shows at most DECISIONS_VISIBLE and counts the rest, however many wait", () => {
    expect(DECISIONS_VISIBLE).toBe(5);
    const many = needs({ chatQuestions: Array.from({ length: 30 }, (_, i) => ask(`q${i}`, NOW - (i + 1) * MIN)) });
    const card = decisionsCard(many, agentName, projectName, NOW)!;
    expect(card.heading).toBe("30 decisions are waiting for you");
    expect(card.items).toHaveLength(5);
    expect(card.items[0].title).toBe("Question q0?"); // newest first
    expect(card.more).toBe(25);
  });
});
