import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildJobPrompt,
  buildCompletionText,
  deriveName,
  resolveOwner,
  resolveForgeOwner,
  startJob as startJobEngine,
  observeEvent,
  listJobs,
  sweepDelegateJobs,
  slimJobRecord,
  deleteJob,
  cleanupTerminalJob,
  stopJob,
  buildPermissionRuleset,
  createApprovalState,
  MAX_RUNNING_JOBS,
  createDelegateEngine,
  adoptSubagentJob,
  effectiveModelFromMessages,
  tickActivity,
  chooseSubagentModel,
  resolveNamedModel,
  pauseJob,
  resumeJob,
  runningJobCount,
  reconcileJobsOnBoot,
  isToolStepBoundary,
  finishV2Job,
} from "./delegate.mjs";
import { familyKey } from "../shared/modelGuide.mjs";
import { createJobLiveness } from "./jobLiveness.mjs";

// Every job — the CTO's workers included — runs on the V2 engine. This file covers
// the engine's shared plumbing (model routing at spawn, the cap, retention, cleanup,
// approvals, the activity poller …) through a harness whose V2 launch calls are
// fakes; the launch itself, completion and the CTO's own jobs are in
// delegateV2Jobs.test.mjs. These inputs say who they are.
const startJob = (input, deps) => startJobEngine({ actor: "cto", ...input }, deps);

// Shared routing-test fixtures (BET-1535 Block 3: one factory, no per-file
// re-derivations for the duplication gate to flag).
import { rawProviderModel, normalize, routingServicesFor } from "./fixtures/routingTestFixtures.mjs";
// Per standing rule 9: a routing test may not hand-write a candidate literal.
// Build every candidate through the REAL normaliser so the fixtures can never
// drift from what production produces (that drift is how this epic's defects
// survived a fully green suite).
import { _normalizeProviderModel } from "./opencode.mjs";
import { chooseModel } from "../shared/modelRouter.mjs";

// ----------------------------------------------------------------------------
// Harness: in-memory load/save on a closure-held array, recorded publish +
// deliver. Mirrors the harness style of capabilities.test.mjs / schedule.test.
// No real tmux, no real opencode, no real git.
// ----------------------------------------------------------------------------

// The shared in-memory job-store core both harnesses build (BET-1535 Block 3:
// one definition — the duplication gate flags the repeated dep block).
function jobStoreCore({ jobs, published, deliver, now }) {
  return {
    load: async () => jobs.map((j) => ({ ...j })),
    save: async (next) => {
      jobs.splice(0, jobs.length, ...next.map((j) => ({ ...j })));
    },
    publish: (evt) => published.push(evt),
    deliver,
    listMessages: async () => [],
    getWindowOption: async () => "job", // fixtures below model job-owned launch windows
    gitRun: async () => ({ stdout: "" }),
    now: typeof now === "function" ? now : () => 1_700_000_000_000,
  };
}

function harness(initialJobs = [], fixedNow = 1_700_000_000_000) {
  const jobs = initialJobs.map((j) => ({ ...j }));
  const published = [];
  // Everything sent TO a session, in order: a job's opening prompt (sendChildPrompt)
  // and a completion notice delivered through admission (deliver).
  const delivered = [];
  let nowMs = fixedNow;
  const deps = jobStoreCore({
    jobs,
    published,
    deliver: async (args) => {
      delivered.push(args);
      return { delivered: true, queued: false };
    },
    now: () => nowMs,
  });
  deps.setNow = (n) => { nowMs = n; };
  // The V2 launch, as fakes: a child is created at its parent's location (/repo) and
  // a move changes where it is; nothing is ever running.
  const where = new Map(jobs.filter((j) => j.childSessionID).map((j) => [j.childSessionID, j.worktree ?? "/repo"]));
  deps.listProjects = async () => [];
  deps.createChildSession = async (i) => { where.set(i.id, "/repo"); return { id: i.id }; };
  deps.moveSession = async (sid, directory) => { where.set(sid, directory); };
  deps.sendChildPrompt = async (args) => { delivered.push(args); };
  // …and a finished job's one result posted to its parent (N7), recorded the same way
  deps.postSynthetic = async (sessionId, body) => { delivered.push({ sessionId, text: body.text, synthetic: body }); };
  deps.readSession = async (sid) => (where.has(sid) ? { state: "found", session: { id: sid, directory: where.get(sid) } } : { state: "missing" });
  deps.listActiveIds = async () => [];
  deps.newWindow = async (i) => ({ sessionId: i.existingSessionId, windowIndex: 1 });
  deps.sleep = async () => {};
  return {
    deps,
    published,
    delivered,
    setNow: (n) => { nowMs = n; },
    get jobs() { return jobs; },
  };
}

const CAP_ERROR =
  "too many background jobs running (10). Do not retry — either wait for one to finish, or do this work yourself.";

// BET-1236: the router gated a candidate on description completeness
// (autoEligibility). The routing-era tests must feed it the routing context
// (identity matcher + quality entry + declared price/caching) so the bare
// {providerID, id, status} fixtures are eligible, exactly as the box's wiring
// will when it lands. Without these the router honestly reports "no usable
// endpoint" and returns the incumbent. The factory lives in
// fixtures/routingTestFixtures.mjs (shared with ctoSessions.test.mjs).

// ----------------------------------------------------------------------------
// 1. buildJobPrompt — with and without a worktree
// ----------------------------------------------------------------------------

test("buildJobPrompt includes the git paragraph when a worktree is present", () => {
  const out = buildJobPrompt({
    prompt: "Fix the login bug",
    worktree: "/repo/wt-login",
    branch: "fix-login",
  });
  assert.match(out, /^Fix the login bug\n\n---\n/);
  assert.ok(out.includes("You are running as a background job."));
  assert.ok(out.includes("/repo/wt-login"));
  assert.ok(out.includes("branch fix-login"));
  assert.ok(out.includes("Commit your work to that branch before you finish."));
  // BET-794: a background job MAY open a draft pull request, but may NEVER merge
  // or force-push — the prohibition stays explicit in the prompt contract.
  assert.ok(out.includes("You may open a draft pull"));
  assert.ok(out.includes("never merge"));
  assert.ok(!out.includes("Do not push, do not open a"));
  assert.ok(out.includes("When you are done, end with a short summary"));
});

test("buildJobPrompt omits the git paragraph when there is no worktree", () => {
  const out = buildJobPrompt({ prompt: "Summarize the docs", worktree: null, branch: null });
  assert.match(out, /^Summarize the docs\n\n---\n/);
  assert.ok(out.includes("You are running as a background job."));
  assert.ok(!out.includes("git worktree"));
  assert.ok(!out.includes("Commit your work to that branch"));
  assert.ok(out.includes("When you are done, end with a short summary"));
});

test("buildJobPrompt is unchanged-by-default (no facts injected)", () => {
  const base = buildJobPrompt({ prompt: "Fix it", worktree: "/wt", branch: "b" });
  const noFacts = buildJobPrompt({ prompt: "Fix it", worktree: "/wt", branch: "b", facts: undefined });
  const emptyFacts = buildJobPrompt({ prompt: "Fix it", worktree: "/wt", branch: "b", facts: "" });
  assert.equal(noFacts, base);
  assert.equal(emptyFacts, base);
  assert.ok(!base.includes("CTO blackboard"));
});

test("buildJobPrompt appends the facts section when the caller supplies one", () => {
  const expected = "- [blocker] build is red (2h)\n- [decision] moved to postgres (5h)";
  const out = buildJobPrompt({
    prompt: "Investigate the deploy",
    worktree: "/wt",
    branch: "b",
    facts: expected,
  });
  assert.ok(out.includes("Relevant project context (from the CTO blackboard):"));
  assert.ok(out.includes(expected));
  // the git/background contract paragraph is untouched
  assert.ok(out.includes("never merge"));
  assert.ok(out.includes("When you are done, end with a short summary"));
});

// ----------------------------------------------------------------------------
// 2. buildCompletionText — done, failed, stopped, no-worktree
// ----------------------------------------------------------------------------

test("buildCompletionText done with a worktree", () => {
  const text = buildCompletionText({
    name: "fix-login", status: "done", branch: "fix-login",
    worktree: "/repo/wt-login", filesChanged: 3, result: "fixed it",
  });
  assert.equal(text, [
    '[background job "fix-login" done]',
    "Branch: fix-login (3 files changed)",
    "Worktree: /repo/wt-login",
    "",
    "fixed it",
  ].join("\n"));
});

test("buildCompletionText appends the Architect's outcome lines after the result", () => {
  const done = buildCompletionText({ name: "t", status: "done", result: "proposed it", architectOutcome: ["Outcome: @cro was created and is live (your setting: Tell me). Undo is on the card."] });
  assert.equal(done, ['[background job "t" done]', "", "proposed it", "", "Outcome: @cro was created and is live (your setting: Tell me). Undo is on the card."].join("\n"));
  const stopped = buildCompletionText({ name: "t", status: "stopped", error: "stopped by user", architectOutcome: ["Outcome: a", "Outcome: b"] });
  assert.ok(stopped.endsWith("Error: stopped by user\n\nOutcome: a\nOutcome: b"));
  assert.equal(buildCompletionText({ name: "t", status: "done", result: "x", architectOutcome: [] }), buildCompletionText({ name: "t", status: "done", result: "x" }));
});

test("buildCompletionText failed replaces result with Error", () => {
  const text = buildCompletionText({
    name: "fix-login", status: "failed", branch: "b", worktree: "/w",
    filesChanged: 0, error: "boom",
  });
  assert.ok(text.startsWith('[background job "fix-login" failed]'));
  assert.ok(text.includes("Error: boom"));
  assert.ok(!text.includes("undefined"));
});

test("buildCompletionText stopped uses Error too", () => {
  const text = buildCompletionText({
    name: "bg", status: "stopped", worktree: null, error: "stopped by user",
  });
  assert.ok(text.startsWith('[background job "bg" stopped]'));
  assert.ok(text.includes("Error: stopped by user"));
  // no worktree → no Branch/Worktree lines
  assert.ok(!text.includes("Branch:"));
  assert.ok(!text.includes("Worktree:"));
});

test("buildCompletionText no-worktree done omits Branch/Worktree lines", () => {
  const text = buildCompletionText({
    name: "sum", status: "done", worktree: null, result: "done summary",
  });
  assert.equal(text, [
    '[background job "sum" done]',
    "",
    "done summary",
  ].join("\n"));
});

test("buildCompletionText timeout status is failed with the timeout error", () => {
  const text = buildCompletionText({
    name: "bg", status: "failed", worktree: "/w", branch: "b", filesChanged: 0,
    error: "timed out after 30 minutes",
  });
  assert.ok(text.startsWith('[background job "bg" failed]'));
  assert.ok(text.includes("Error: timed out after 30 minutes"));
});

// ----------------------------------------------------------------------------
// 8. Name derivation from a long prompt (placed early, pure)
// ----------------------------------------------------------------------------

test("deriveName takes the first four words and slugifies", () => {
  assert.equal(
    deriveName("Fix the login bug by updating auth.ts and the session store"),
    "fix-the-login-bug",
  );
});

test("deriveName falls back to a slug for symbol-heavy prompts", () => {
  assert.equal(deriveName("!!! ??? @@@ something"), "something");
  assert.equal(deriveName("   "), "background");
});

// ----------------------------------------------------------------------------
// resolveOwner helper
// ----------------------------------------------------------------------------

test("resolveForgeOwner finds the project that owns the repo checkout (BET-844)", () => {
  const projects = [
    { tmuxSession: "other", defaultCwd: "/other" },
    {
      tmuxSession: "forge-work",
      defaultCwd: "/repo",
      windows: [{ index: 1, name: "p", opencodeSessionId: "ses_parent", paneCurrentPath: "/repo" }],
    },
  ];
  assert.deepEqual(resolveForgeOwner(projects, "/repo"), {
    parentSessionID: "ses_parent",
    tmuxSession: "forge-work",
    defaultCwd: "/repo",
  });
});

test("resolveForgeOwner matches a window whose cwd is nested inside the checkout", () => {
  const projects = [
    {
      tmuxSession: "repo-project",
      defaultCwd: "/",
      windows: [{ index: 2, name: "w", opencodeSessionId: "ses_par", paneCurrentPath: "/repo/sub" }],
    },
  ];
  const owner = resolveForgeOwner(projects, "/repo");
  assert.equal(owner.parentSessionID, "ses_par");
  assert.equal(owner.tmuxSession, "repo-project");
  assert.equal(owner.defaultCwd, "/");
});

test("resolveForgeOwner returns null when no project wraps the directory", () => {
  assert.equal(resolveForgeOwner([{ tmuxSession: "a", defaultCwd: "/x", windows: [] }], "/repo"), null);
  assert.equal(resolveForgeOwner([], "/repo"), null);
});

test("resolveOwner finds the tmux session owning a session id", () => {
  const projects = [
    { tmuxSession: "proj-a", windows: [{ index: 0, opencodeSessionId: "ses_x", paneCurrentPath: "/a" }] },
    { tmuxSession: "proj-b", windows: [{ index: 1, opencodeSessionId: "ses_parent", paneCurrentPath: "/b" }] },
  ];
  assert.deepEqual(resolveOwner(projects, "ses_parent"), {
    tmuxSession: "proj-b", windowIndex: 1, cwd: "/b",
  });
  assert.equal(resolveOwner(projects, "ses_missing"), null);
});

// ----------------------------------------------------------------------------
// 3. The cap: a sixth concurrent start is refused with the exact error string
// ----------------------------------------------------------------------------

function runningJob(i) {
  return {
    ...runningObserverJob(),
    id: `r${i}`, name: `job${i}`,
    parentSessionID: `parent${i}`,
    childSessionID: `child${i}`, windowIndex: i,
  };
}

test("startJob refuses a sixth concurrent job with the exact cap error", async () => {
  const h = harness(Array.from({ length: MAX_RUNNING_JOBS }, (_, i) => runningJob(i)));
  const res = await startJob(
    { prompt: "extra work", parentSessionID: "parentX", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, CAP_ERROR);
  // nothing persisted
  assert.equal(h.jobs.length, MAX_RUNNING_JOBS);
  assert.equal(h.delivered.length, 0);
});

// ----------------------------------------------------------------------------
// cleanupTerminalJob + finishV2Job/stopJob terminal cleanup (BET-418 §B)
// ----------------------------------------------------------------------------

// `owned`: jobs whose window tmux still shows stamped with their child session —
// the window close only targets a window that still belongs to the job.
function cleanupHarness(owned) {
  const killWindowCalls = [];
  const removeCalls = [];
  return {
    killWindowCalls,
    removeCalls,
    getWindowOption: async () => "job",
    ...(owned
      ? {
          listProjects: async () =>
            owned.map((j) => ({ tmuxSession: j.tmuxSession, windows: [{ index: j.windowIndex, opencodeSessionId: j.childSessionID }] })),
        }
      : {}),
    killWindow: async (input) => { killWindowCalls.push(input); },
    gitRemoveWorktree: async (input) => { removeCalls.push(input); return { removed: true }; },
  };
}

function terminalJob(overrides = {}) {
  return {
    id: "jx",
    name: "fix",
    parentSessionID: "ses_p",
    childSessionID: "ses_c",
    tmuxSession: "proj",
    windowIndex: 3,
    worktree: "/tmp/wt",
    branch: "fix",
    baseSha: "abc",
    status: "done",
    finishedAt: 100,
    ...overrides,
  };
}

test("cleanupTerminalJob removes worktree then window on a clean worktree", async () => {
  const c = cleanupHarness();
  const res = await cleanupTerminalJob(terminalJob(), c);
  assert.equal(res.cleanedUp, true);
  assert.equal(c.removeCalls.length, 1);
  assert.deepEqual(c.removeCalls[0], { path: "/tmp/wt", force: false });
  assert.equal(c.killWindowCalls.length, 1);
  assert.deepEqual(c.killWindowCalls[0], { sessionName: "proj", windowIndex: 3 });
});

test("cleanupTerminalJob keeps both window + worktree on a dirty worktree", async () => {
  const c = cleanupHarness();
  c.gitRemoveWorktree = async (input) => { c.removeCalls.push(input); return { removed: false, reason: "dirty" }; };
  const res = await cleanupTerminalJob(terminalJob(), c);
  assert.equal(res.cleanedUp, false);
  assert.equal(res.reason, "dirty");
  assert.equal(c.removeCalls.length, 1, "worktree removal attempted (force:false)");
  assert.equal(c.killWindowCalls.length, 0, "window is NOT killed when the worktree is dirty");
});

test("cleanupTerminalJob with no worktree just kills the window", async () => {
  const c = cleanupHarness();
  const res = await cleanupTerminalJob(terminalJob({ worktree: null, branch: null }), c);
  assert.equal(res.cleanedUp, true);
  assert.equal(c.removeCalls.length, 0);
  assert.equal(c.killWindowCalls.length, 1);
});

test("finishV2Job runs terminal cleanup and stamps cleanedUp true on a clean worktree", async () => {
  const job = { ...runningObserverJob(), id: "fin-clean", worktree: "/tmp/wt", branch: "fix", baseSha: "abc", tmuxSession: "proj", windowIndex: 2 };
  const c = cleanupHarness([job]);
  const h = harness([job], 1_700_000_000_000);
  const deps = { ...h.deps, ...c };
  await finishV2Job(job, "done", null, deps);
  const stored = h.jobs.find((j) => j.id === "fin-clean");
  assert.equal(stored.status, "done");
  assert.equal(stored.cleanedUp, true);
  assert.equal(c.killWindowCalls.length, 1);
  assert.equal(c.removeCalls.length, 1);
});

test("finishV2Job keeps the record (cleanedUp false) on a dirty worktree", async () => {
  const c = cleanupHarness();
  c.gitRemoveWorktree = async () => ({ removed: false, reason: "dirty" });
  const job = { ...runningObserverJob(), id: "fin-dirty", worktree: "/tmp/wt", branch: "fix", baseSha: "abc", tmuxSession: "proj", windowIndex: 2 };
  const h = harness([job], 1_700_000_000_000);
  const deps = { ...h.deps, ...c };
  await finishV2Job(job, "done", null, deps);
  const stored = h.jobs.find((j) => j.id === "fin-dirty");
  assert.equal(stored.cleanedUp, false);
  assert.equal(c.killWindowCalls.length, 0, "dirty worktree keeps the window");
});

test("stopJob runs terminal cleanup and stamps cleanedUp", async () => {
  const job = { ...runningObserverJob(), id: "stop-clean", worktree: "/tmp/wt", branch: "fix", baseSha: "abc", tmuxSession: "proj", windowIndex: 2 };
  const c = cleanupHarness([job]);
  const h = harness([job], 1_700_000_000_000);
  const deps = { ...h.deps, ...c };
  const res = await stopJob("stop-clean", deps);
  assert.equal(res.ok, true);
  const stored = h.jobs.find((j) => j.id === "stop-clean");
  assert.equal(stored.status, "stopped");
  assert.equal(stored.cleanedUp, true);
  assert.equal(c.killWindowCalls.length, 1);
});

test("stopJob stops a PAUSED job: no abort, no completion notice, clean-up as usual", async () => {
  const c = cleanupHarness();
  const job = { ...runningObserverJob(), status: "paused", id: "stop-paused", worktree: "/tmp/wt", branch: "fix", baseSha: "abc", tmuxSession: "proj", windowIndex: 2 };
  const h = harness([job], 1_700_000_000_000);
  const aborts = [];
  const delivered = [];
  const deps = { ...h.deps, ...c, abortSession: async (sid) => aborts.push(sid), deliver: async (d) => delivered.push(d) };
  const res = await stopJob("stop-paused", deps);
  assert.equal(res.ok, true);
  const stored = h.jobs.find((j) => j.id === "stop-paused");
  assert.equal(stored.status, "stopped");
  assert.equal(stored.cleanedUp, true);
  assert.deepEqual(aborts, [], "nothing in flight to abort");
  assert.deepEqual(delivered, [], "no completion notice for a job the caller is ending");
});

test("stopJob still refuses a terminal job", async () => {
  const h = harness([{ ...runningObserverJob(), status: "done", id: "stop-done" }], 1_700_000_000_000);
  const res = await stopJob("stop-done", h.deps);
  assert.equal(res.ok, false);
});

// ----------------------------------------------------------------------------
// Retention skips dirty-kept terminal jobs (BET-418 §B)
// ----------------------------------------------------------------------------

test("sweep does not prune a terminal dirty-kept job (cleanedUp false)", async () => {
  const old = 1_700_000_000_000;
  const cutoff = old - 8 * 24 * 60 * 60_000; // older than the 7-day retention
  const dirty = terminalJob({ id: "dirty", status: "done", finishedAt: cutoff, cleanedUp: false, worktree: "/tmp/wt" });
  const clean = terminalJob({ id: "clean", status: "done", finishedAt: cutoff, cleanedUp: true, worktree: "/tmp/wt" });
  const h = harness([dirty, clean], old);
  // No timed-out, no orphaned jobs → retention only.
  await sweepDelegateJobs(h.deps);
  const ids = h.jobs.map((j) => j.id);
  assert.ok(ids.includes("dirty"), "dirty-kept record is retained so its window stays a job");
  assert.ok(!ids.includes("clean"), "cleaned-up record is pruned normally");
});

// A chain of rounds of one session as the store keeps it: `prefix-0 … prefix-(n-1)` superseded one by the next, and the live round last.
function roundChain(prefix, childSessionID, n, finishedAt, over = {}) {
  const rec = (i, extra) => terminalJob({ worktree: null, windowIndex: null, cleanedUp: true, id: `${prefix}-${i}`, childSessionID, status: "done", launchState: "running", finishedAt: finishedAt + i, ...over, ...extra });
  const out = [];
  for (let i = 0; i < n; i++) out.push(rec(i, { supersededBy: `${prefix}-${i + 1}` }));
  out.push(rec(n, { supersededBy: undefined }));
  return out;
}

test("retention: superseded records don't count toward the 50-record cap, and one survives per session", async () => {
  const now = 1_700_000_000_000;
  const jobs = [];
  for (let i = 0; i < 49; i++) jobs.push(terminalJob({ worktree: null, windowIndex: null, cleanedUp: true, id: `live-${i}`, childSessionID: `ses_c${i}`, status: "done", finishedAt: now - 1000 - i }));
  // One long-lived session with many resumed turns, all newer than every other record: 40 superseded rounds and its live one.
  jobs.push(...roundChain("old", "ses_long", 40, now - 500));
  const h = harness(jobs, now);
  await sweepDelegateJobs(h.deps);
  const ids = new Set(h.jobs.map((j) => j.id));
  for (let i = 0; i < 49; i++) assert.ok(ids.has(`live-${i}`), `live-${i} kept: the superseded records are not part of the cap`);
  assert.deepEqual(h.jobs.filter((j) => j.childSessionID === "ses_long").map((j) => j.id).sort(), ["old-39", "old-40"], "the live round and the one superseded round before it");
});

test("retention: one superseded record per session survives, and a pending delivery is never pruned", async () => {
  const now = 1_700_000_000_000;
  const jobs = [...roundChain("a", "ses_a", 6, now - 100), ...roundChain("b", "ses_b", 3, now - 100)];
  jobs.push(terminalJob({ worktree: null, windowIndex: null, cleanedUp: true, id: "a-pending", childSessionID: "ses_a", status: "done", finishedAt: now - 5000, supersededBy: "a-6", completionDelivery: "pending", completionMessageId: "msg_pending" }));
  const h = harness(jobs, now);
  h.deps.postSynthetic = async () => { throw new Error("parent unreachable"); };
  await sweepDelegateJobs(h.deps);
  assert.deepEqual(h.jobs.map((j) => j.id).sort(), ["a-5", "a-6", "a-pending", "b-2", "b-3"]);
});

test("retention: a superseded record whose successor is gone is pruned with it in the SAME pass, so a second sweep changes nothing", async () => {
  const now = 1_700_000_000_000;
  // 51 live records: the cap prunes the oldest, which is the successor of `chain-0`
  const jobs = [];
  for (let i = 0; i < 50; i++) jobs.push(terminalJob({ worktree: null, windowIndex: null, cleanedUp: true, id: `live-${i}`, childSessionID: `ses_c${i}`, status: "done", launchState: "running", finishedAt: now - 1000 + i }));
  jobs.push(terminalJob({ worktree: null, windowIndex: null, cleanedUp: true, id: "chain-0", childSessionID: "ses_chain", status: "done", launchState: "running", finishedAt: now - 5000, supersededBy: "chain-1" }));
  jobs.push(terminalJob({ worktree: null, windowIndex: null, cleanedUp: true, id: "chain-1", childSessionID: "ses_chain", status: "done", launchState: "running", finishedAt: now - 4000 }));
  const h = harness(jobs, now);
  await sweepDelegateJobs(h.deps);
  assert.ok(!h.jobs.some((j) => j.id === "chain-1"), "the cap pruned the oldest live record");
  assert.ok(!h.jobs.some((j) => j.id === "chain-0"), "its predecessor is a leftover nothing links to");
  const after = JSON.stringify(h.jobs);
  await sweepDelegateJobs(h.deps);
  assert.equal(JSON.stringify(h.jobs), after, "idempotent");
});

test("retention: one pass settles the whole store — a chain whose live end is gone goes entirely, and the kept predecessor is the live round's whatever order the rounds finished in", async () => {
  const now = 1_700_000_000_000;
  const mk = (id, session, over) => terminalJob({ worktree: null, windowIndex: null, cleanedUp: true, id, childSessionID: session, status: "done", launchState: "running", ...over });
  const jobs = [
    // `gone`: three superseded rounds whose live round was pruned long ago — each one's successor is itself a leftover
    mk("g0", "ses_gone", { finishedAt: now - 300, supersededBy: "g1" }),
    mk("g1", "ses_gone", { finishedAt: now - 200, supersededBy: "g2" }),
    mk("g2", "ses_gone", { finishedAt: now - 100, supersededBy: "g-live" }),
    // `odd`: the FIRST round finished last (an adopted record can carry any time) — the one to keep is still the live round's predecessor
    mk("o0", "ses_odd", { finishedAt: now - 10, supersededBy: "o1" }),
    mk("o1", "ses_odd", { finishedAt: now - 500, supersededBy: "o-live" }),
    mk("o-live", "ses_odd", { finishedAt: now - 400 }),
  ];
  const h = harness(jobs, now);
  await sweepDelegateJobs(h.deps);
  assert.deepEqual(h.jobs.map((j) => j.id).sort(), ["o-live", "o1"]);
  const after = JSON.stringify(h.jobs);
  await sweepDelegateJobs(h.deps);
  assert.equal(JSON.stringify(h.jobs), after, "a second sweep changes nothing");
});

// What a finished record no longer needs (the store kept ~11 KB of rules and the opening prompt on every one of them).
const heavy = () => ({
  permission: [{ permission: "bash", pattern: "*", action: "allow" }],
  basePermission: [{ permission: "bash", pattern: "*", action: "allow" }],
  projectPatterns: ["/home/dev/projects/x/**"],
  autonomyPolicy: { edit_code: "auto" },
  autonomyKey: "k",
  activity: "reading",
  prompt: "Fix the bug",
  result: "all done",
  launch: { text: "Fix the bug\n\n---\nfooter", messageId: "msg_1", model: { providerID: "anthropic", modelID: "m" }, continuation: true },
});

test("slimJobRecord: a finished, confirmed record drops the child's creation rules and the opening prompt; the rest of what a continuation or a resume reads stays", () => {
  const rec = terminalJob({ launchState: "running", ...heavy() });
  const slim = slimJobRecord(rec);
  assert.equal(slim.permission, undefined);
  assert.deepEqual(slim.launch, { messageId: "msg_1", model: { providerID: "anthropic", modelID: "m" }, continuation: true }, "which message belongs to which round stays");
  for (const k of ["basePermission", "projectPatterns", "autonomyPolicy", "autonomyKey", "activity", "prompt", "result"]) assert.deepEqual(slim[k], rec[k], `${k} stays on a record a continuation can still start from`);
  assert.equal(slimJobRecord(slim), slim, "nothing left to drop: the same object");
  assert.equal(rec.permission.length, 1, "the input is not changed");
});

test("slimJobRecord: a record that is not finished and confirmed is never touched; a superseded one also drops what only its own round could use", () => {
  for (const over of [{ status: "running" }, { status: "paused" }, { launchState: "creating" }, { launchState: "uncertain" }, { launchState: "submitting" }]) {
    const rec = terminalJob({ ...heavy(), launchState: "running", ...over });
    assert.equal(slimJobRecord(rec), rec, JSON.stringify(over));
    assert.equal(slimJobRecord(rec, true), rec, `${JSON.stringify(over)} (superseded)`);
  }
  const old = slimJobRecord(terminalJob({ launchState: "running", ...heavy() }), true);
  for (const k of ["permission", "basePermission", "projectPatterns", "autonomyPolicy", "activity"]) assert.equal(old[k], undefined, k);
  assert.equal(old.prompt, "Fix the bug");
  assert.equal(old.result, "all done");
  assert.equal(old.autonomyKey, "k");
  assert.equal(old.launch.text, undefined);
  assert.equal(old.launch.messageId, "msg_1");
});

test("the sweep slims finished records; a superseded one drops the rest only once its successor has confirmed its launch", async () => {
  const now = 1_700_000_000_000;
  const mk = (id, extra) => terminalJob({ worktree: null, windowIndex: null, cleanedUp: true, id, childSessionID: "ses_s", status: "done", launchState: "running", finishedAt: now - 100, ...heavy(), ...extra });
  const h = harness([mk("r1", { supersededBy: "r2" }), mk("r2", { launchState: "submitting" })], now);
  await sweepDelegateJobs(h.deps);
  const r1 = () => h.jobs.find((j) => j.id === "r1");
  assert.equal(r1().permission, undefined, "a finished record drops the creation rules at once");
  assert.ok(r1().basePermission && r1().projectPatterns && r1().autonomyPolicy, "its successor's launch is unconfirmed: a rollback would hand r1 back to be continued, so it keeps what a continuation reads");
  assert.ok(h.jobs.find((j) => j.id === "r2").permission, "an unconfirmed record is not touched");
  h.jobs.find((j) => j.id === "r2").launchState = "running"; // the launch is confirmed
  await sweepDelegateJobs(h.deps);
  assert.equal(r1().basePermission, undefined);
  assert.equal(r1().projectPatterns, undefined);
  assert.equal(h.jobs.find((j) => j.id === "r2").permission, undefined, "the confirmed successor is slimmed too");
  assert.ok(h.jobs.find((j) => j.id === "r2").basePermission, "…but keeps what ITS continuation or resume reads");
});

// ----------------------------------------------------------------------------
// Parent-gone detection in the sweeper (BET-418 §B)
// ----------------------------------------------------------------------------

test("sweep stops a running job whose parent session is gone", async () => {
  const job = { ...runningObserverJob(), id: "orphan", parentSessionID: "ses_gone", worktree: "/tmp/wt", branch: "fix", baseSha: "abc", tmuxSession: "proj", windowIndex: 2, startedAt: 1_700_000_000_000 };
  const c = cleanupHarness([job]);
  const h = harness([job], 1_700_000_000_000);
  const deps = {
    ...h.deps,
    ...c,
    sessionExists: async (sid) => sid !== "ses_gone",
    abortSession: async () => {},
  };
  await sweepDelegateJobs(deps);
  const stored = h.jobs.find((j) => j.id === "orphan");
  assert.equal(stored.status, "stopped", "orphaned job is stopped");
  assert.equal(stored.cleanedUp, true, "terminal cleanup ran on the orphaned job");
  assert.equal(c.killWindowCalls.length, 1);
});

test("sweep leaves a running job whose parent session is alive", async () => {
  const c = cleanupHarness();
  const job = { ...runningObserverJob(), id: "alive", parentSessionID: "ses_alive", worktree: "/tmp/wt", startedAt: 1_700_000_000_000 };
  const h = harness([job], 1_700_000_000_000);
  const deps = {
    ...h.deps,
    ...c,
    sessionExists: async () => true,
    abortSession: async () => {},
  };
  await sweepDelegateJobs(deps);
  const stored = h.jobs.find((j) => j.id === "alive");
  assert.equal(stored.status, "running", "alive-parent job is left running");
  assert.equal(c.killWindowCalls.length, 0);
});


// ----------------------------------------------------------------------------
// 4. Nesting: a start whose parentSessionID is a live job's childSessionID
// ----------------------------------------------------------------------------

test("startJob persists the session link on the job record (BET-844)", async () => {
  const h = harness([]);
  h.deps.gitAddWorktree = async ({ name }) => ({ path: `/repo/wt-${name}`, branch: name });
  const parentWin = { index: 1, name: "p", opencodeSessionId: "parent", paneCurrentPath: "/repo" };
  h.deps.listProjects = async () => [{ tmuxSession: "forge-work", windows: [parentWin] }];
  h.deps.newWindow = async (input) => ({
    sessionId: "child_link",
    windowIndex: 5,
    projects: [{ tmuxSession: input.sessionName, windows: [parentWin] }],
  });
  const res = await startJob(
    {
      prompt: "complete the issue",
      parentSessionID: "parent",
      parentDirectory: "/repo",
      link: { issue: { repoKey: "github.com/owner/repo", number: 42 } },
    },
    h.deps,
  );
  assert.equal(res.ok, true);
  const job = h.jobs[0];
  assert.ok(job, "job persisted");
  assert.deepEqual(job.link, { issue: { repoKey: "github.com/owner/repo", number: 42 } });
});

test("startJob leaves the link null when none is provided", async () => {
  const h = startHarness("child_nolink");
  const res = await startJob(
    { prompt: "plain delegate", parentSessionID: "parent", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, true);
  const job = h.jobs[0];
  assert.equal(job.link, null);
});

// BET-1377: @manta-owner. startJob stamps the created window's owner as "job"
// (absent ⇒ "user"), so listProjects can tell a delegate job's window from a
// user's window for the CTO digest. Best-effort — a stamp failure must not
// fail the job start.
test("startJob stamps the new window's owner as job (BET-1377)", async () => {
  const h = startHarness("child_owner", 4);
  const stamps = [];
  h.deps.stampOwner = async (sessionName, windowIndex, owner) => {
    stamps.push({ sessionName, windowIndex, owner });
  };
  const res = await startJob(
    { prompt: "delegate work", parentSessionID: "parent", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, true);
  assert.deepEqual(stamps, [{ sessionName: "s", windowIndex: 4, owner: "job" }]);
});

test("startJob pins the child to its WORKTREE (forced) after the move and before the opening prompt; a failing pin never fails the launch (shared-knowledge §3.1)", async () => {
  const h = startHarness("child_pin", 3);
  h.deps.gitAddWorktree = async ({ name }) => ({ path: `/repo/wt-${name}`, branch: name });
  const order = [];
  const pins = [];
  const move = h.deps.moveSession;
  h.deps.moveSession = async (sid, directory) => { order.push(`move:${directory}`); return move(sid, directory); };
  const send = h.deps.sendChildPrompt;
  h.deps.sendChildPrompt = async (a) => { order.push("prompt"); return send(a); };
  h.deps.pinKnowledgeSession = async (a) => { order.push("pin"); pins.push(a); };
  const res = await startJob({ prompt: "delegate work", parentSessionID: "parent", parentDirectory: "/repo" }, h.deps);
  assert.equal(res.ok, true);
  assert.equal(pins.length, 1);
  assert.equal(pins[0].sessionID, res.job.childSessionID);
  assert.equal(pins[0].force, true);
  assert.match(pins[0].directory, /^\/repo\/wt-/, "the worktree the child was moved into, not the parent's directory");
  assert.deepEqual(order.map((x) => x.split(":")[0]), ["move", "pin", "prompt"]);

  const bad = startHarness("child_pin_bad", 3);
  bad.deps.pinKnowledgeSession = async () => { throw new Error("knowledge exploded"); };
  const r2 = await startJob({ prompt: "delegate work", parentSessionID: "parent", parentDirectory: "/repo" }, bad.deps);
  assert.equal(r2.ok, true);
  const sync = startHarness("child_pin_sync", 3);
  sync.deps.pinKnowledgeSession = () => { throw new Error("sync throw"); };
  assert.equal((await startJob({ prompt: "delegate work", parentSessionID: "parent", parentDirectory: "/repo" }, sync.deps)).ok, true);
});

test("startJob still succeeds when the owner stamp fails (best-effort)", async () => {
  const h = startHarness("child_owner_fail", 2);
  h.deps.stampOwner = async () => { throw new Error("tmux exploded"); };
  const res = await startJob(
    { prompt: "delegate work", parentSessionID: "parent", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, true);
  assert.equal(h.jobs.length, 1, "job persisted");
});

// ----------------------------------------------------------------------------
// BET-947 — startJob model threading (structured, free text, no-match, none)
// ----------------------------------------------------------------------------

function mockModels() {
  return [
    { providerID: "anthropic", id: "claude-opus-4-5", name: "Claude Opus 4.5" },
    { providerID: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { providerID: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" },
  ];
}

// BET-1535 Block 3: the shared delegate startJob input (over = per-test knobs).
function delegateInput(over = {}) {
  return { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo", ...over };
}

// The shared routed-spawn: wire models + routing services, start the job,
// expect a delivered decision.
async function routedSpawn(h, models, input = delegateInput()) {
  h.deps.listModels = async () => models;
  h.deps.routingServices = routingServicesFor(models);
  const res = await startJob(input, h.deps);
  assert.equal(res.ok, true);
  assert.equal(h.delivered.length, 1);
  return res;
}

// The shared LIVE-READER spawn harness (BET-1252/1354): box-style readers
// (catalogue + health + ledger) on a routing-activated spawn — NOT a pre-built
// routingServices injection.
function liveReaderHarness(childId, { preset, models, familyOf = familyKey, health, summary, cfg = {} }) {
  const h = startHarness(childId);
  h.deps.configGet = async () => ({ modelRouting: { preset }, ...cfg });
  h.deps.listSnapshots = () => [];
  h.deps.listModels = async () => models;
  const cat = (id) => ({ id, family: familyOf(id) });
  h.deps.catalogIndex = {
    lookupModel: (id) => cat(id),
    matchModel: (id) => ({ kind: "exact", candidates: [cat(id)] }),
    allModels: () => [],
  };
  h.deps.providerHealthState = health;
  h.deps.endpointSummary = summary;
  return h;
}

// The shared routed-spawn harness for the [router]-line tests (balanced preset,
// the three-tier roster, RoutingServices injection).
function routingLinesHarness(childId) {
  const h = startHarness(childId);
  h.deps.configGet = async () => ({ modelRouting: { preset: "balanced" } });
  h.deps.listSnapshots = () => [];
  const models = threeTierAnthropicModels();
  h.deps.listModels = async () => models;
  h.deps.routingServices = routingServicesFor(models);
  return h;
}

// The standard three-model anthropic roster at default fixture prices
// (BET-1535 Block 3: one roster literal, not one per test).
function anthropicTrio() {
  return [
    normalize("anthropic", "claude-opus-4", rawProviderModel({ id: "claude-opus-4" })),   // deep
    normalize("anthropic", "claude-sonnet-4", rawProviderModel({ id: "claude-sonnet-4" })), // balanced
    normalize("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4" })),  // fast
  ];
}

// BET-1535 Block 3: start the job with an EXPLICIT model and assert it is
// delivered verbatim (the off-switch path — routing never runs).
async function startWithModel(h, model) {
  const res = await startJob(delegateInput({ model }), h.deps);
  assert.equal(res.ok, true);
  assert.equal(h.delivered.length, 1);
  assert.deepEqual(h.delivered[0].model, model);
  return res;
}

// BET-1535 Block 3: assert the [router] line's BET-1301 shape for the agent
// the spawn routed as (the intent — not which model won).
function assertRouterLine(lines, agent) {
  const line = lines.find((l) => l.includes("[router]"));
  assert.ok(line, `expected a [router] line; got: ${lines.join(" | ")}`);
  assert.ok(
    line.startsWith(`[router] sub/${agent} → `),
    `expected the BET-1301 sub/${agent} format; got: ${line}`,
  );
  assert.ok(line.includes("ctx=0 needs=tools"), `expected the turn's inputs; got: ${line}`);
}

function startHarness(childSessionId, windowIndex = 1) {
  const h = harness([]);
  h.deps.gitAddWorktree = async () => { throw new Error("not a git repository"); };
  h.deps.listProjects = async () => [
    { tmuxSession: "s", windows: [{ index: 1, opencodeSessionId: "parent", paneCurrentPath: "/repo" }] },
  ];
  h.deps.newWindow = async (i) => ({ sessionId: i.existingSessionId, windowIndex });
  return h;
}

test("startJob with a structured model passes it to deliver and records requestedModel (BET-947)", async () => {
  const h = startHarness("child_struct");
  const opus = { providerID: "anthropic", modelID: "claude-opus-4-5" };
  const res = await startWithModel(h, opus);
  const job = h.jobs[0];
  assert.equal(job.requestedModel, "anthropic/claude-opus-4-5");
});

test("startJob resolves free text matching a known model and passes it (BET-947)", async () => {
  const h = startHarness("child_freetext");
  h.deps.listModels = async () => mockModels();
  const res = await startJob(delegateInput({ model: "opus" }), h.deps);
  assert.equal(res.ok, true);
  assert.equal(h.delivered.length, 1);
  assert.deepEqual(h.delivered[0].model, { providerID: "anthropic", modelID: "claude-opus-4-5" });
  const job = h.jobs[0];
  assert.equal(job.requestedModel, "anthropic/claude-opus-4-5");
});

test("startJob with unmatchable free text rejects and names candidates (BET-947)", async () => {
  const h = harness([]);
  h.deps.listModels = async () => mockModels();
  const res = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo", model: "claude zzz" },
    h.deps,
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /No model matched "claude zzz"/);
  assert.match(res.error, /Closest models: /);
  assert.match(res.error, /anthropic\/claude-/);
  assert.equal(h.delivered.length, 0, "no prompt delivered on a bad model");
  assert.equal(h.jobs.length, 0, "no job persisted on a bad model");
});

test("startJob with no model calls deliver without a model key (BET-947 regression)", async () => {
  const h = startHarness("child_default");
  const res = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, true);
  assert.equal(h.delivered.length, 1);
  assert.equal("model" in h.delivered[0], false, "no model key on the default path");
  const job = h.jobs[0];
  assert.equal(job.requestedModel, null);
});

// ----------------------------------------------------------------------------
// BET-1220 — subagent model routing at spawn
// ----------------------------------------------------------------------------

test("startJob with routing off delivers the incumbent model byte-identical (BET-1220)", async () => {
  const h = startHarness("child_route_off");
  h.deps.configGet = async () => ({}); // no routing config → not activated
  h.deps.listSnapshots = () => [];
  h.deps.listModels = async () => mockModels();
  // routing off → the requested model passes through exactly as before BET-1220
  await startWithModel(h, { providerID: "anthropic", modelID: "claude-opus-4-5" });
});

test("startJob survives a throwing listSnapshots and delivers the incumbent (BET-1220)", async () => {
  const h = startHarness("child_quota_throw");
  h.deps.listSnapshots = () => { throw new Error("usage dead"); };
  const res = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo",
      model: { providerID: "anthropic", modelID: "claude-opus-4-5" } },
    h.deps,
  );
  assert.equal(res.ok, true);
  assert.equal(h.delivered.length, 1, "a throwing quota must never fail the spawn");
  assert.deepEqual(h.delivered[0].model, { providerID: "anthropic", modelID: "claude-opus-4-5" });
});

test("chooseSubagentModel routes an explore agent to a fast-tier model when the conversation activates routing (BET-1220)", () => {
  const catalog = [
    normalize("anthropic", "claude-opus-4", rawProviderModel({ id: "claude-opus-4" })),   // deep
    normalize("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4" })), // fast
  ];
  const chosen = chooseSubagentModel({
    incumbent: { providerID: "anthropic", modelID: "claude-opus-4" },
    catalog,
    policy: { preset: "economy" }, // economy + explore → fast tier
    quota: [],
    agent: "explore",
    nowMs: 1_700_000_000_000,
    services: routingServicesFor(catalog),
  });
  // NOTE: this asserts the ROUTER WRAPPER's per-agent contract (the reusable
  // chooseSubagentModel — what any future explore-routing spawn would call).
  // It is not asserting end-to-end coverage: today every MANTA-controlled
  // delegate spawn is a general-purpose background job, so startJob routes with
  // `agent: "general"` — explore/build/plan subagents are spawned by opencode's
  // own task tool, which Manta never dispatches. The end-to-end wiring for a
  // general spawn is covered by the "startJob with routing on normalises the
  // winner to a deliver shape" test below.
  assert.equal(chosen?.providerID, "anthropic");
  assert.equal(chosen?.modelID, "claude-haiku-4", "explore under economy must land on the fast-tier model");
});

test("startJob with routing on normalises the catalog winner to a {providerID, modelID} deliver shape (BET-1220)", async () => {
  const h = startHarness("child_route_on");
  // PINS THE CONFIG KEY BY NAME (BET-1227): routing reads `modelRouting`, the
  // key Settings writes. A rename here fails by construction, so this asserts
  // the key, not just the behaviour.
  h.deps.configGet = async () => ({ modelRouting: { preset: "economy" } });
  h.deps.listSnapshots = () => [];
  const res = await routedSpawn(h, anthropicTrio());
  assert.ok(h.delivered[0].model, "routing on should deliver a decided model");
  assert.equal(h.delivered[0].model.providerID, "anthropic");
  // economy + general → the balanced floor wins; the winner is NORMALISED from
  // the catalog's {providerID, id} into sendPrompt's {providerID, modelID}.
  assert.equal(h.delivered[0].model.modelID, "claude-sonnet-4");
  assert.equal("id" in h.delivered[0].model, false, "deliver must receive modelID, not the catalog's id field");
});

// BET-1252 — the EXIT-CRITERIA path: startJob builds its RoutingServices from
// LIVE-style readers (catalogue + health + ledger) rather than a hand-built
// `routingServices` injection, and under a configured preset picks a real,
// non-incumbent model. A provider the reader reports as out-of-credit /
// rate-limited is excluded from the outcome.
test("startJob routes to a non-incumbent model from live routing readers (BET-1252)", async () => {
  const models = [
    // openai/gpt-5 is the CHEAPEST — but the health reader reports it
    // rate-limited, so it must be excluded from the decision.
    normalize("openai", "gpt-5", rawProviderModel({ id: "gpt-5", cost: { input: 0.1, output: 0.4, cache: { read: 0.05, write: 0.15 } }, capabilities: { toolcall: true } })),
    normalize("anthropic", "claude-opus-4", rawProviderModel({ id: "claude-opus-4", cost: { input: 15, output: 75, cache: { read: 1.5, write: 22.5 } }, capabilities: { reasoning: true, toolcall: true } })),
    normalize("anthropic", "claude-sonnet-4", rawProviderModel({ id: "claude-sonnet-4", cost: { input: 3, output: 15, cache: { read: 0.3, write: 4.5 } }, capabilities: { reasoning: true, toolcall: true } })),
    normalize("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4", cost: { input: 1, output: 5, cache: { read: 0.1, write: 1.5 } }, capabilities: { toolcall: true } })),
  ];
  // Live-style readers (NOT a pre-built routingServices).
  const h = liveReaderHarness("child_live_routing", {
    preset: "economy",
    models,
    health: (pid) => (pid === "openai" ? "rate-limited" : "ok"),
    summary: async () => ({ supported: true, endpoints: {} }),
  });

  const res = await startJob(delegateInput(), h.deps);
  assert.equal(res.ok, true);
  assert.equal(h.delivered.length, 1);
  // A decided, non-incumbent model — never the rate-limited openai/gpt-5.
  assert.ok(h.delivered[0].model, "live routing should decide a model");
  assert.notEqual(h.delivered[0].model.providerID, "openai", "rate-limited provider must be excluded");
  // economy + general → the cheapest survivor that MEETS the general agent's
  // balanced floor. gpt-5 (cheapest but rate-limited) and haiku-4 (below the
  // floor) are both excluded → sonnet-4 wins.
  assert.deepEqual(h.delivered[0].model, { providerID: "anthropic", modelID: "claude-sonnet-4" });
});

// BET-1252 (reviewer nit): end-to-end through startJob — a reliability-DERANKED
// endpoint (bad tool-call rate vs the SAME model's baseline) sorts last, so the
// routed winner is the sibling endpoint serving the same model at the same
// price, never the broken one. Proves the ledger wiring actually reaches the
// router's derank and influences the outcome.
test("startJob routes to the non-deranked sibling when an endpoint is reliability-penalised (BET-1252)", async () => {
  const models = [
    // Same model served by two endpoints at the SAME price — only reliability
    // can separate them. anthropic/claude-sonnet-4 is the alphabetical
    // tie-break winner, but its endpoint has a bad tool-call rate → it must be
    // reliability-penalised and lose to openai's clean copy. This pins that the
    // ledger's derank actually swings the outcome, not the model-id tie-break.
    normalize("anthropic", "claude-sonnet-4", rawProviderModel({ id: "claude-sonnet-4", cost: { input: 3, output: 15, cache: { read: 0.3, write: 4.5 } }, capabilities: { reasoning: true, toolcall: true } })),
    normalize("openai", "claude-sonnet-4", rawProviderModel({ id: "claude-sonnet-4", cost: { input: 3, output: 15, cache: { read: 0.3, write: 4.5 } }, capabilities: { reasoning: true, toolcall: true } })),
  ];
  const h = liveReaderHarness("child_derank", {
    preset: "balanced",
    models,
    familyOf: () => "sonnet",
    health: () => "ok",
    summary: async () => ({
      supported: true,
      endpoints: {
        "anthropic/claude-sonnet-4": { reliability: { requests: 25, errored: 12, rate: 0.48 }, speed: {}, latency: {}, mix: {} },
        "openai/claude-sonnet-4": { reliability: { requests: 25, errored: 0, rate: 0 }, speed: {}, latency: {}, mix: {} },
      },
    }),
  });

  const res = await startJob(delegateInput(), h.deps);
  assert.equal(res.ok, true);
  assert.equal(h.delivered.length, 1);
  // The deranked (anthropic, alphabetical winner) endpoint must NOT win the
  // same-model contest — the clean openai copy does.
  assert.deepEqual(h.delivered[0].model, { providerID: "openai", modelID: "claude-sonnet-4" });
});

// BET-1354 — the pacing reader passed via `deps.pacing` reaches
// buildRoutingServices and actually influences the subagent decision: with the
// optimizer switch on, an ecoLevel >= 2 forces the effective preset to economy,
// moving the build agent's TARGET tier from deep (opus-4) down to balanced
// (sonnet-4) — the floor, which eco may move the target toward but never below.
// Without a pacing reader (or with the switch off) the subagent routes exactly
// as today. This is the subagent side of the main-panel routing:choose pacing
// wiring (BET-1345).
test("startJob applies optimizer pacing pressure to the subagent decision (BET-1354)", async () => {
  const liveReaders = () =>
    liveReaderHarness("child_pacing", {
      preset: "balanced",
      cfg: { optimizerEnabled: true },
      models: [
        normalize("anthropic", "claude-opus-4", rawProviderModel({ id: "claude-opus-4", cost: { input: 15, output: 75, cache: { read: 1.5, write: 22.5 } }, capabilities: { reasoning: true, toolcall: true } })),
        normalize("anthropic", "claude-sonnet-4", rawProviderModel({ id: "claude-sonnet-4", cost: { input: 3, output: 15, cache: { read: 0.3, write: 4.5 } }, capabilities: { reasoning: true, toolcall: true } })),
        normalize("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4", cost: { input: 1, output: 5, cache: { read: 0.1, write: 1.5 } }, capabilities: { toolcall: true } })),
      ],
      health: () => "ok",
      summary: async () => ({ supported: true, endpoints: {} }),
    });

  // No pacing reader: optimizer is on but pressure is absent -> eco 0 -> the
  // balanced preset stands, build targets "deep" -> opus-4 wins.
  const noPacing = liveReaders();
  const balanced = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo", subagent_type: "build" },
    noPacing.deps,
  );
  assert.equal(balanced.ok, true);
  assert.deepEqual(noPacing.delivered[0].model, { providerID: "anthropic", modelID: "claude-opus-4" });

  // With pacing pressure at ecoLevel 2 the effective preset becomes economy ->
  // build targets "balanced" (its floor) -> sonnet-4 wins. This proves
  // deps.pacing reached the router and moved the decision, not just that the
  // builder was called.
  const withPacing = liveReaders();
  withPacing.deps.pacing = {
    pressureFor: async () => ({ lambda: 1, tokensPerPct: 100, deficit: 30, ecoLevel: 2, protection: false }),
  };
  const eco = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo", subagent_type: "build" },
    withPacing.deps,
  );
  assert.equal(eco.ok, true);
  assert.deepEqual(withPacing.delivered[0].model, { providerID: "anthropic", modelID: "claude-sonnet-4" });
});

test("startJob ignores the stale modelRouter key and delivers the incumbent (BET-1227)", async () => {
  const h = startHarness("child_stale_key");
  // The wrong, never-written key must NOT activate routing — a preset under
  // `modelRouter` is inert (the wire key is `modelRouting`), exactly as it has
  // been on every box since shipping.
  h.deps.configGet = async () => ({ modelRouter: { preset: "economy" } });
  const res = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo",
      model: { providerID: "anthropic", modelID: "claude-opus-4" } },
    h.deps,
  );
  assert.equal(res.ok, true);
  assert.equal(h.delivered.length, 1);
  // routing not activated → the requested model passes through byte-identical,
  // proving we are NOT reading the stale `modelRouter` name.
  assert.deepEqual(h.delivered[0].model, { providerID: "anthropic", modelID: "claude-opus-4" });
});

// BET-1229 — a routed subagent spawn can only ever produce one of the models
// the user's ticks consent to. startJob hands the router listRoutableModels
// ("sub", cfg) instead of the raw connected catalogue, so models the user
// deactivated for subagents are excluded before the router ever sees them.
test("startJob routes only within the consent (sub) catalogue (BET-1229)", async () => {
  const h = startHarness("child_consent");
  // Routing on, and the user has deactivated every subagent model except
  // claude-opus-4 and gpt-5 (the "ticked" set).
  h.deps.configGet = async () => ({
    modelRouting: { preset: "economy" },
    deactivatedSubagents: ["anthropic/claude-sonnet-4", "anthropic/claude-haiku-4"],
  });
  h.deps.listSnapshots = () => [];
  const models = [...anthropicTrio(), normalize("openai", "gpt-5", rawProviderModel({ id: "gpt-5" }))];
  const res = await routedSpawn(h, models);
  assert.ok(h.delivered[0].model, "routing should decide a model");
  const key = `${h.delivered[0].model.providerID}/${h.delivered[0].model.modelID}`;
  // The winner must be within the consented set — never a deactivated model.
  assert.ok(
    key === "anthropic/claude-opus-4" || key === "openai/gpt-5",
    `routed subagent landed on deactivated model ${key}`,
  );
});

// BET-1535 (S3): the router's typed health verdict is a typed failure, not a
// model. chooseSubagentModel must PROPAGATE it (code + excluded list) so its
// callers can refuse the operation, while a routing EXCEPTION still falls back
// to the incumbent (the never-throw contract, unchanged).
test("chooseSubagentModel throws the typed no-healthy-endpoint error when every candidate is excluded (BET-1535)", () => {
  const catalog = [normalize("anthropic", "claude-sonnet-4", rawProviderModel({ id: "claude-sonnet-4" }))];
  assert.throws(
    () =>
      chooseSubagentModel({
        incumbent: { providerID: "anthropic", modelID: "claude-sonnet-4" },
        catalog,
        policy: { preset: "balanced" },
        quota: [],
        agent: "general",
        nowMs: 1_700_000_000_000,
        services: routingServicesFor(catalog, { health: { anthropic: "out-of-credit" } }),
      }),
    (e) => e?.code === "no-healthy-endpoint" && Array.isArray(e?.excluded) && e.excluded.includes("anthropic/claude-sonnet-4"),
    "the verdict must carry the code and the excluded endpoint keys",
  );
});

test("chooseSubagentModel still returns the incumbent on a routing exception (never-throw contract, BET-1535)", () => {
  const catalog = [normalize("anthropic", "claude-sonnet-4", rawProviderModel({ id: "claude-sonnet-4" }))];
  const services = routingServicesFor(catalog);
  // A poisoned reader throws INSIDE chooseModel's assessment pass — a routing
  // exception, not a health verdict.
  Object.defineProperty(services, "health", { get() { throw new Error("health reader down"); } });
  const chosen = chooseSubagentModel({
    incumbent: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    catalog,
    policy: { preset: "balanced" },
    agent: "general",
    nowMs: 1_700_000_000_000,
    services,
  });
  assert.deepEqual(chosen, { providerID: "anthropic", modelID: "claude-sonnet-4" });
});

test("chooseSubagentModel withTrace returns { model, trace }; without it the bare model (shared knowledge §6.2)", () => {
  const catalog = [normalize("anthropic", "claude-opus-4", rawProviderModel({ id: "claude-opus-4" }))];
  const args = {
    incumbent: null,
    catalog,
    policy: { perAgent: { "cto:t": "deep" } },
    agent: "cto:t",
    nowMs: 1_700_000_000_000,
    services: routingServicesFor(catalog),
  };
  const bare = chooseSubagentModel(args);
  assert.deepEqual(bare, { providerID: "anthropic", modelID: "claude-opus-4" });
  const traced = chooseSubagentModel({ ...args, withTrace: true });
  assert.deepEqual(traced.model, bare);
  assert.equal(traced.trace.target.tier, "deep");
  assert.equal(traced.trace.target.widened, false);
  assert.equal(traced.trace.winner.quality.known, true);
});

test("chooseSubagentModel withTrace: an empty target band widens and says so; a routing exception yields a null trace", () => {
  const catalog = [normalize("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4" }))];
  const widened = chooseSubagentModel({
    incumbent: null,
    catalog,
    policy: { perAgent: { "cto:t": "deep" } },
    agent: "cto:t",
    nowMs: 1_700_000_000_000,
    services: routingServicesFor(catalog),
    withTrace: true,
  });
  assert.equal(widened.model.modelID, "claude-haiku-4");
  assert.equal(widened.trace.target.widened, true);

  const services = routingServicesFor(catalog);
  Object.defineProperty(services, "health", { get() { throw new Error("health reader down"); } });
  const broke = chooseSubagentModel({
    incumbent: null, catalog, policy: { preset: "balanced" }, agent: "general", nowMs: 1_700_000_000_000, services, withTrace: true,
  });
  assert.deepEqual(broke, { model: null, trace: null });
});

// BET-1535 (S3): a no-healthy-endpoint verdict FAILS the spawn with the typed
// reason — before any window, worktree, or job record exists (a rejection must
// orphan nothing) — instead of delivering the opening prompt on a model the
// router knows is dead.
test("startJob refuses the spawn on a no-healthy-endpoint verdict, creating nothing (BET-1535)", async () => {
  const h = startHarness("child_no_healthy");
  h.deps.configGet = async () => ({ modelRouting: { preset: "balanced" } });
  h.deps.listSnapshots = () => [];
  const models = [
    normalize("anthropic", "claude-sonnet-4", rawProviderModel({ id: "claude-sonnet-4" })),
    normalize("openai", "gpt-5", rawProviderModel({ id: "gpt-5" })),
  ];
  h.deps.listModels = async () => models;
  h.deps.routingServices = routingServicesFor(models, { health: { anthropic: "out-of-credit", openai: "rate-limited" } });
  const res = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, "no-healthy-endpoint");
  assert.match(res.error, /no healthy general endpoint available/);
  assert.match(res.error, /anthropic\/claude-sonnet-4/, "the excluded endpoints are named");
  assert.equal(h.delivered.length, 0, "no prompt delivered on the verdict");
  assert.equal(h.jobs.length, 0, "no job persisted on the verdict");
});

// BET-1535 (S3): the verdict only fires when routing was ACTIVE and health
// killed everything. An ordinary routing exception degrades to the box default
// exactly as before — the spawn proceeds.
test("startJob still spawns when routing throws an ordinary exception (BET-1535)", async () => {
  const h = startHarness("child_route_throw");
  h.deps.configGet = async () => ({ modelRouting: { preset: "balanced" } });
  h.deps.listSnapshots = () => [];
  h.deps.listModels = async () => [];
  h.deps.chooseSubagentModel = () => {
    throw new Error("router exploded");
  };
  const res = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, true, "a routing exception must never break a spawn");
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].model, undefined, "degraded to the box default, no model pin");
});

// ----------------------------------------------------------------------------
// BET-1275 — delegate model precedence: an explicit model wins, silence routes
// on the subagent's own intent (11a), a named model is never routed over and
// must respect the Sub ticks (11b / rule 3).
// ----------------------------------------------------------------------------

function threeTierAnthropicModels() {
  return [
    { providerID: "anthropic", id: "claude-opus-4", status: "active" },    // deep
    { providerID: "anthropic", id: "claude-sonnet-4", status: "active" },  // balanced
    { providerID: "anthropic", id: "claude-haiku-4", status: "active" },   // fast
  ];
}

// Capture the `[router]` log lines chooseSubagentModel emits — the observable
// record that routing ran AND with which agent. Asserting on this (the intent)
// rather than the specific winner is what the issue asks for.
async function captureRouterLines(fn, ...args) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  let out;
  try {
    out = await fn(...args);
  } finally {
    console.log = orig;
  }
  return { out, lines };
}

test("BET-1275 11b: a named Sub-ticked model runs on it, skip routing, and emits NO [router] line", async () => {
  const h = startHarness("child_named_ticked");
  h.deps.configGet = async () => ({ modelRouting: { preset: "economy" } }); // routing ON
  h.deps.listSnapshots = () => [];
  h.deps.listModels = async () => mockModels();
  // A throwing router stub: if routing ever runs for a NAMED model, this throws
  // (the named path skips routing entirely and never calls it). On main this
  // seam doesn't exist, so the [router]-line assertion below is the load-bearing
  // on-main failure — main ALWAYS routes a named model and logs a decision.
  h.deps.chooseSubagentModel = () => {
    throw new Error("router must not run for a named model");
  };
  const { out, lines } = await captureRouterLines((input) => startJob(input, h.deps), {
    prompt: "do it",
    parentSessionID: "parent",
    parentDirectory: "/repo",
    model: "opus",
  });
  assert.equal(out.ok, true);
  assert.equal(h.delivered.length, 1);
  // Named, ticked model is honoured verbatim — never routed over.
  assert.deepEqual(h.delivered[0].model, { providerID: "anthropic", modelID: "claude-opus-4-5" });
  // Routing is SKIPPED: no [router] decision line may be emitted for the spawn.
  assert.ok(
    !lines.some((l) => l.includes("[router]")),
    `a named model must not route; got [router] lines: ${lines.join(" | ")}`,
  );
});

test("model hint: routing is NOT switched off — the hint is the router's incumbent and the router's pick runs", async () => {
  const h = startHarness("child_hint_routed");
  h.deps.configGet = async () => ({ modelRouting: { preset: "economy" } }); // routing ON
  h.deps.listSnapshots = () => [];
  h.deps.listModels = async () => mockModels();
  let seenIncumbent;
  h.deps.chooseSubagentModel = ({ incumbent }) => {
    seenIncumbent = incumbent;
    return { providerID: "deepseek", modelID: "deepseek-chat" }; // the router overrides the hint
  };
  const out = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo", modelHint: "opus" },
    h.deps,
  );
  assert.equal(out.ok, true);
  assert.deepEqual(seenIncumbent, { providerID: "anthropic", modelID: "claude-opus-4-5" }, "the hint reaches the router as its incumbent");
  assert.deepEqual(h.delivered[0].model, { providerID: "deepseek", modelID: "deepseek-chat" }, "the router's choice wins over a hint");
  assert.equal(out.job.requestedModel, null, "a hint is not a named (pinned) request");
});

test("model hint: with routing OFF the job runs on the hint, exactly like a named model", async () => {
  const h = startHarness("child_hint_off");
  h.deps.configGet = async () => ({}); // no preset → routing off
  h.deps.listSnapshots = () => [];
  h.deps.listModels = async () => mockModels();
  const out = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo", modelHint: "opus" },
    h.deps,
  );
  assert.equal(out.ok, true);
  assert.deepEqual(h.delivered[0].model, { providerID: "anthropic", modelID: "claude-opus-4-5" });
});

test("model hint: an unmatchable hint is dropped (routing proceeds), never fails the spawn", async () => {
  const h = startHarness("child_hint_bad");
  h.deps.configGet = async () => ({ modelRouting: { preset: "economy" } });
  h.deps.listSnapshots = () => [];
  h.deps.listModels = async () => mockModels();
  let seenIncumbent = "unset";
  h.deps.chooseSubagentModel = ({ incumbent }) => {
    seenIncumbent = incumbent;
    return { providerID: "deepseek", modelID: "deepseek-chat" };
  };
  const out = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo", modelHint: "zzz-no-such-model" },
    h.deps,
  );
  assert.equal(out.ok, true);
  assert.equal(seenIncumbent, null);
  assert.deepEqual(h.delivered[0].model, { providerID: "deepseek", modelID: "deepseek-chat" });
});

test("model hint: a routing exception falls back to the hint, not the box default", async () => {
  const h = startHarness("child_hint_throw");
  h.deps.configGet = async () => ({ modelRouting: { preset: "economy" } });
  h.deps.listSnapshots = () => [];
  h.deps.listModels = async () => mockModels();
  h.deps.chooseSubagentModel = () => {
    throw new Error("router exploded");
  };
  const origErr = console.error;
  console.error = () => {};
  let out;
  try {
    out = await startJob(
      { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo", modelHint: "opus" },
      h.deps,
    );
  } finally {
    console.error = origErr;
  }
  assert.equal(out.ok, true);
  assert.deepEqual(h.delivered[0].model, { providerID: "anthropic", modelID: "claude-opus-4-5" });
});

test("BET-1275 rule 3: a named UN-ticked model fails loudly naming close candidates", async () => {
  const h = harness([]);
  h.deps.listModels = async () => mockModels();
  // The user unticked (deactivated for subagents) claude-sonnet-4-6; only
  // claude-opus-4-5 and deepseek-chat stay routable — so naming the unticked
  // sonnet must fail loudly, naming the closest routable sibling (opus).
  h.deps.configGet = async () => ({
    modelRouting: { preset: "balanced" },
    deactivatedSubagents: ["anthropic/claude-sonnet-4-6"],
  });
  const res = await startJob(
    { prompt: "do it", parentSessionID: "parent", parentDirectory: "/repo",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4-6" } },
    h.deps,
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /not routable/);
  assert.equal(h.delivered.length, 0, "no prompt delivered on an un-ticked model");
  assert.equal(h.jobs.length, 0, "no job persisted on an un-ticked model");
});

// resolveNamedModel reuses the SHARED suggestModels matcher for its retry hint
// (the issue forbids a second matcher). Assert the hint names a routable
// candidate when one shares tokens with the query — the "fails loudly, naming
// close candidates" contract at the unit level.
test("BET-1275 11b: resolveNamedModel names the closest routable candidate on no-match", () => {
  const routable = [{ providerID: "anthropic", id: "claude-opus-4-5" }];
  assert.throws(
    () => resolveNamedModel("opus 9", routable),
    /No model matched "opus 9".*Closest models: anthropic\/claude-opus-4-5/,
  );
});

test("BET-1275 11b: resolveNamedModel rejects a structured model missing from the routable (sub) catalogue", () => {
  const routable = [
    { providerID: "anthropic", id: "claude-opus-4-5" },
    { providerID: "deepseek", id: "deepseek-chat" },
  ];
  assert.throws(
    () => resolveNamedModel({ providerID: "anthropic", modelID: "claude-sonnet-4-6" }, routable),
    /"anthropic\/claude-sonnet-4-6" is not routable on this box/,
  );
});

test("BET-1275 11a: delegate({}) with subagent_type 'explore' routes with agent=explore (intent, not the winner)", async () => {
  const h = routingLinesHarness("child_explore");
  const { out, lines } = await captureRouterLines((input) => startJob(input, h.deps), delegateInput({ subagent_type: "explore" }));
  assert.equal(out.ok, true);
  assert.equal(h.delivered.length, 1);
  // The requested subagent type IS the intent — the [router] line names the
  // agent the spawn routed as. Assert the intent, not which model won.
  assertRouterLine(lines, "explore");
});

test("BET-1275 11a: an absent/blank subagent_type routes with agent=general", async () => {
  const h = routingLinesHarness("child_blank_agent");
  const { out, lines } = await captureRouterLines((input) => startJob(input, h.deps), delegateInput({ subagent_type: "   " }));
  assert.equal(out.ok, true);
  // A blank subagent_type (unknown) must map to the general agent, not leak
  // through as an empty agent and not crash.
  assert.equal(h.delivered.length, 1);
  assertRouterLine(lines, "general");
});

test("BET-1275: a background job routes from the box config even with no parent-Auto input", async () => {
  const h = startHarness("child_routes_unaauto");
  h.deps.configGet = async () => ({ modelRouting: { preset: "economy" }, deactivatedSubagents: [] });
  // No `model`, no subagent_type, no composer, NO path where the parent
  // conversation's Auto state could be consulted — the delegate has no
  // per-conversation auto choice to inherit (rule 4). Routing must still fire
  // from the box config's preset and decide a model.
  const res = await routedSpawn(h, threeTierAnthropicModels());
  assert.ok(h.delivered[0].model, "routing decided a model with no parent-Auto input");
});

test("chooseSubagentModel returns the incumbent on an off-path and is load-bearing (BET-1220)", () => {
  const incumbent = { providerID: "anthropic", modelID: "claude-opus-4" };
  const catalog = [
    normalize("anthropic", "claude-opus-4", rawProviderModel({ id: "claude-opus-4" })),
    normalize("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4" })),
  ];
  // routing not activated (no preset) → incumbent unchanged even though a cheaper fast model exists
  assert.deepEqual(
    chooseSubagentModel({ incumbent, catalog, policy: {}, agent: "explore", nowMs: 0 }),
    incumbent,
  );
  // an activated router with no survivors (all dead) still falls back to incumbent
  assert.deepEqual(
    chooseSubagentModel({
      incumbent,
      catalog: [normalize("anthropic", "claude-opus-4", rawProviderModel({ id: "claude-opus-4", status: "retired" }))],
      policy: { preset: "economy" },
      agent: "explore",
      nowMs: 0,
    }),
    incumbent,
  );
});

// ----------------------------------------------------------------------------
// BET-1267 — the hard filters must receive the turn's real facts. Every
// candidate here is built through _normalizeProviderModel (standing rule 9),
// and each case FAILS on main (the fixture feeds production's real shape, so a
// green suite can no longer hide the defect).
// ----------------------------------------------------------------------------

test("BET-1267 3a: an image turn against a real-normalised model that DECLARES image input survives", () => {
  const imageCapable = normalize("p", "imgm", rawProviderModel({ id: "imgm", capabilities: { toolcall: true, input: { text: true, image: true } } }));
  const decision = chooseModel({
    intent: { kind: "start", agent: "general", incumbent: null, contextTokens: 0, needs: { image: true } },
    catalog: [imageCapable],
    policy: { preset: "balanced" },
    nowMs: 0,
    services: routingServicesFor([imageCapable]),
  });
  assert.ok(decision.model, "an image-capable model must survive an image turn");
  assert.equal(decision.model?.id, "imgm");
  assert.ok(
    !decision.trace.dropped.some((d) => d.reason === "image input"),
    "must not be dropped for image input",
  );
});

test("BET-1267 3a: an image turn drops a text-only model (image input) and keeps the image-capable control", () => {
  const textOnly = normalize("p", "textm", rawProviderModel({ id: "textm", capabilities: { toolcall: true, input: ["text"] } }));
  const imageCapable = normalize("p", "imgm", rawProviderModel({ id: "imgm", capabilities: { toolcall: true, input: ["text", "image"] } }));
  const decision = chooseModel({
    intent: { kind: "start", agent: "general", incumbent: null, contextTokens: 0, needs: { image: true } },
    catalog: [textOnly, imageCapable],
    policy: { preset: "balanced" },
    nowMs: 0,
    services: routingServicesFor([textOnly, imageCapable]),
  });
  assert.ok(
    decision.trace.dropped.some((d) => d.stage === "capable" && d.reason === "image input"),
    "the text-only model must be dropped with 'image input'",
  );
  assert.equal(decision.model?.id, "imgm", "the image-capable control must win");
});

test("BET-1267 3a: an image turn against a model with NO declared modalities survives (unknown = allow)", () => {
  const noMods = normalize("p", "nomo", rawProviderModel({ id: "nomo", capabilities: { toolcall: true } }));
  const decision = chooseModel({
    intent: { kind: "start", agent: "general", incumbent: null, contextTokens: 0, needs: { image: true } },
    catalog: [noMods],
    policy: { preset: "balanced" },
    nowMs: 0,
    services: routingServicesFor([noMods]),
  });
  assert.ok(decision.model, "a model with no declared modalities must survive an image turn");
  assert.equal(decision.model?.id, "nomo");
  assert.ok(
    !decision.trace.dropped.some((d) => d.reason === "image input"),
    "must not be dropped for image input",
  );
});

test("BET-1267 3b: a 150k-token conversation drops a 32k-context model for context headroom — the real size reaches the decision", () => {
  const small = normalize("p", "ctx-32k", rawProviderModel({ id: "ctx-32k", limit: { context: 32000 }, capabilities: { toolcall: true } }));
  // The incumbent is a DIFFERENT model, absent from the catalog: whether the
  // 32k candidate is dropped (context headroom, real 150k size) is the only
  // thing separating "falls back to the incumbent" from "routes onto the 32k".
  const incumbent = { providerID: "p", modelID: "elsewhere" };
  const chosen = chooseSubagentModel({
    incumbent,
    catalog: [small],
    policy: { preset: "balanced" },
    quota: [],
    agent: "general",
    nowMs: 0,
    contextTokens: 150000,
    services: routingServicesFor([small]),
  });
  assert.deepEqual(
    chosen,
    incumbent,
    "a 32k model cannot hold a 150k conversation (1.25x headroom) and must drop, falling back to the incumbent",
  );
});

test("BET-1267 3d: an opted-in deprecated model survives the router (status is not re-litigated at the decision core)", () => {
  const deprecated = normalize("p", "legacy", rawProviderModel({ id: "legacy", status: "deprecated" }));
  const decision = chooseModel({
    intent: { kind: "start", agent: "general", incumbent: null, contextTokens: 0, needs: {} },
    catalog: [deprecated],
    policy: { preset: "balanced" },
    nowMs: 0,
    services: routingServicesFor([deprecated]),
  });
  assert.ok(decision.model, "an opted-in deprecated model must survive the router");
  assert.equal(decision.model?.id, "legacy");
  assert.ok(
    !decision.trace.dropped.some((d) => d.reason === "no active model"),
    "must not be dropped for status",
  );
});

test("requestedModel survives a tickActivity that rewrites job.model (BET-947)", async () => {
  const running = runningJob(0);
  running.requestedModel = "anthropic/claude-opus-4-5";
  running.model = "anthropic/claude-opus-4-5";
  running.activity = null;
  const h = harness([running]);
  h.deps.listMessages = async () => [
    modelMessage("anthropic", "claude-sonnet-4-6"), // observed differs from requested
  ];
  await tickActivity(h.deps);
  const job = h.jobs[0];
  assert.equal(job.model, "anthropic/claude-sonnet-4-6", "job.model reflects the OBSERVED model");
  assert.equal(job.requestedModel, "anthropic/claude-opus-4-5", "requestedModel is never overwritten");
});

test("startJob refuses nesting when parentSessionID is a live job's childSessionID", async () => {
  const live = { ...runningJob(0), childSessionID: "child_live", status: "running" };
  const h = harness([live]);
  const res = await startJob(
    { prompt: "nested work", parentSessionID: "child_live", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, "a background job cannot start another background job");
  assert.equal(h.jobs.length, 1);
  assert.equal(h.delivered.length, 0);
});

test("startJob allows nesting when the blocking job is terminal", async () => {
  const done = { ...runningJob(0), childSessionID: "child_done", status: "done", finishedAt: 2 };
  const h = harness([done]);
  h.deps.gitAddWorktree = async () => { throw new Error("not a git repository"); };
  const parentWin = { index: 1, name: "p", opencodeSessionId: "child_done", paneCurrentPath: "/repo" };
  const childWin = { index: 5, name: "nested-work", opencodeSessionId: "c2", paneCurrentPath: "/repo" };
  h.deps.listProjects = async () => [{ tmuxSession: "s", windows: [parentWin] }];
  h.deps.newWindow = async (input) => ({
    sessionId: input.existingSessionId,
    windowIndex: 5,
    projects: [{ tmuxSession: input.sessionName, windows: [parentWin, childWin] }],
  });
  const res = await startJob(
    { prompt: "nested work", parentSessionID: "child_done", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, true);
});

// ----------------------------------------------------------------------------
// 7. Rollback: a throw at the window-creation step removes the worktree
// ----------------------------------------------------------------------------

test("startJob rolls back the worktree when window creation throws", async () => {
  const h = harness([]);
  let worktreeCreated = null;
  h.deps.gitAddWorktree = async ({ cwd, name }) => {
    worktreeCreated = { path: `/repo/wt-${name}`, branch: name };
    return worktreeCreated;
  };
  h.deps.gitRun = async (args) => ({ stdout: "abc123\n" }); // baseSha
  const parentWin = { index: 0, name: "parent", opencodeSessionId: "parent", paneCurrentPath: "/repo" };
  h.deps.listProjects = async () => [{ tmuxSession: "s", windows: [parentWin] }];
  h.deps.newWindow = async () => { throw new Error("tmux new-window exploded"); };
  const removed = [];
  h.deps.gitRemoveWorktree = async (input) => { removed.push(input); return { removed: true }; };

  const res = await startJob(
    { prompt: "do work", parentSessionID: "parent", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /tmux new-window exploded/);
  // worktree was created then removed on rollback
  assert.ok(worktreeCreated, "worktree was created");
  assert.equal(removed.length, 1);
  assert.equal(removed[0].path, worktreeCreated.path);
  assert.equal(removed[0].force, false);
  // no job persisted
  assert.equal(h.jobs.length, 0);
  assert.equal(h.delivered.length, 0);
});

// ----------------------------------------------------------------------------
// 5. observeEvent never completes a job — completion is the raw execution
//    outcome (observeRaw → settleV2Job), tested in delegateV2*.test.mjs
// ----------------------------------------------------------------------------

function runningObserverJob() {
  return {
    id: "j1", name: "bg", prompt: "p", model: null,
    parentSessionID: "parent", parentDirectory: "/repo",
    childSessionID: "child", tmuxSession: "s", windowIndex: 1,
    worktree: null, branch: null, baseSha: null,
    status: "running", activity: null,
    createdAt: 1, startedAt: 1, finishedAt: null,
    result: null, error: null, filesChanged: null,
    engine: "v2", completionOwner: "manta", attempt: 1, launchState: "running", submittedAt: 1,
    completionMessageId: "msg_fixture", completionDelivery: null,
  };
}

test("observeEvent: the lifecycle adapter's busy → idle / error events no longer complete or fail a job", async () => {
  const h = harness([runningObserverJob()]);
  const events = [
    { type: "session.status", properties: { sessionID: "child", status: { type: "busy" } } },
    { type: "session.status", properties: { sessionID: "child", status: { type: "idle" } } },
    { type: "session.idle", properties: { sessionID: "child" } },
    { type: "session.error", properties: { sessionID: "child", error: { name: "ProviderAuthError", message: "bad key" } } },
    { type: "session.error", properties: { sessionID: "child", error: { name: "MessageAbortedError", message: "aborted" } } },
  ];
  for (const e of events) await observeEvent(e, h.deps);
  assert.equal(h.jobs[0].status, "running");
  assert.equal(h.delivered.length, 0);
});

test("observeEvent ignores events for untracked sessions", async () => {
  const h = harness([runningObserverJob()]);
  await observeEvent({ type: "session.idle", properties: { sessionID: "other" } }, h.deps);
  assert.equal(h.jobs[0].status, "running");
});

// ----------------------------------------------------------------------------
// BET-721: background subagent → delegate job adoption
// ----------------------------------------------------------------------------

function adoptHarness(initialJobs = []) {
  const h = harness(initialJobs);
  const newWindowCalls = [];
  let gitAddWorktree = 0;
  h.deps.listProjects = async () => [
    { tmuxSession: "proj", windows: [{ index: 0, opencodeSessionId: "ses_parent", paneCurrentPath: "/repo" }] },
  ];
  h.deps.newWindow = async (input) => {
    newWindowCalls.push(input);
    return {
      sessionId: input.existingSessionId ?? `ses_created_${newWindowCalls.length}`,
      windowIndex: 3,
      projects: [],
    };
  };
  // An adopted session exists in opencode (adoption settles it against what opencode says).
  h.deps.readSession = async (sid) => ({ state: "found", session: { id: sid, directory: "/repo", time: {} } });
  h.deps.gitAddWorktree = async () => {
    gitAddWorktree += 1;
    throw new Error("adoptSubagentJob must never create a worktree");
  };
  h.newWindowCalls = newWindowCalls;
  Object.defineProperty(h, "gitAddWorktreeCalls", {
    get: () => gitAddWorktree,
    enumerable: true,
  });
  return h;
}

const ADOPT_INPUT = {
  parentSessionID: "ses_parent",
  parentDirectory: "/repo",
  childSessionID: "ses_child",
  name: "explore",
  prompt: "go explore",
  model: { providerID: "anthropic", modelID: "claude-sonnet-4-6" },
};

test("adoptSubagentJob records a window-less child, no worktree, origin subagent", async () => {
  const a = adoptHarness();
  const res = await adoptSubagentJob(ADOPT_INPUT, a.deps);
  assert.equal(res.ok, true);
  assert.equal(a.newWindowCalls.length, 0);
  assert.equal(res.job.windowIndex, null);
  assert.equal(a.gitAddWorktreeCalls, 0, "no worktree is created");
  const stored = a.jobs[0];
  assert.equal(stored.childSessionID, "ses_child");
  assert.equal(stored.worktree, null);
  assert.equal(stored.branch, null);
  assert.equal(stored.baseSha, null);
  assert.equal(stored.origin, "subagent");
  assert.equal(stored.status, "running");
});

test("adoptSubagentJob never delivers the opening prompt", async () => {
  const a = adoptHarness();
  await adoptSubagentJob(ADOPT_INPUT, a.deps);
  assert.equal(a.delivered.length, 0);
});

test("adoptSubagentJob is idempotent for the same childSessionID", async () => {
  const a = adoptHarness();
  const first = await adoptSubagentJob(ADOPT_INPUT, a.deps);
  assert.equal(first.ok, true);
  const second = await adoptSubagentJob(ADOPT_INPUT, a.deps);
  assert.equal(second.ok, true);
  assert.equal(second.alreadyAdopted, true);
  assert.equal(a.newWindowCalls.length, 0, "adoption creates no windows");
  assert.equal(a.jobs.length, 1);
});

test("adoptSubagentJob ignores the running cap and the no-nesting rule", async () => {
  const atCap = adoptHarness(Array.from({ length: MAX_RUNNING_JOBS }, (_, i) => runningJob(i)));
  const resCap = await adoptSubagentJob(
    { ...ADOPT_INPUT, childSessionID: "ses_capchild" },
    atCap.deps,
  );
  assert.equal(resCap.ok, true, "adopts even at the running cap");
  assert.equal(
    atCap.jobs.filter((j) => j.status === "running").length,
    MAX_RUNNING_JOBS + 1,
  );

  // Parent is itself a running job's child → startJob would refuse nesting, but adoption allows it.
  const nestedParent = runningJob(0).childSessionID; // e.g. "child0"
  const nested = adoptHarness([runningJob(0)]);
  nested.deps.listProjects = async () => [
    { tmuxSession: "proj", windows: [{ index: 0, opencodeSessionId: nestedParent, paneCurrentPath: "/repo" }] },
  ];
  const resNested = await adoptSubagentJob(
    { ...ADOPT_INPUT, parentSessionID: nestedParent, childSessionID: "ses_nestedchild" },
    nested.deps,
  );
  assert.equal(resNested.ok, true, "adopts even when the parent is a running job's child");
});

function backgroundPart(overrides = {}) {
  return {
    type: "tool",
    tool: "task",
    state: {
      status: "running",
      input: { subagent_type: "explore", description: "go explore", prompt: "go explore" },
      metadata: { sessionId: "ses_child", background: true },
    },
    ...overrides,
  };
}

test("observeEvent adopts a running background:true subagent from a message.part.updated", async () => {
  const a = adoptHarness();
  const part = backgroundPart({
    state: {
      ...backgroundPart().state,
      metadata: {
        sessionId: "ses_child",
        background: true,
        model: { providerID: "anthropic", modelID: "claude-haiku-4-5" },
      },
    },
  });
  const evt = { type: "message.part.updated", properties: { sessionID: "ses_parent", part } };
  await observeEvent(evt, a.deps);
  assert.equal(a.jobs.length, 1);
  assert.equal(a.jobs[0].childSessionID, "ses_child");
  assert.equal(a.jobs[0].origin, "subagent");
  assert.equal(a.jobs[0].status, "running");
  assert.equal(a.newWindowCalls.length, 0);
  assert.equal(
    a.jobs[0].model,
    "anthropic/claude-haiku-4-5",
    "adoption persists model as the canonical string, never an object",
  );
});

test("observeEvent adopts nothing when background is absent from the part", async () => {
  const a = adoptHarness();
  const part = backgroundPart();
  delete part.state.metadata.background;
  const evt = { type: "message.part.updated", properties: { sessionID: "ses_parent", part } };
  await observeEvent(evt, a.deps);
  assert.equal(a.jobs.length, 0);
  assert.equal(a.newWindowCalls.length, 0);
});

test("observeEvent adopts nothing for a completed background task", async () => {
  const a = adoptHarness();
  const evt = { type: "message.part.updated", properties: { sessionID: "ses_parent", part: backgroundPart({ state: { ...backgroundPart().state, status: "completed" } }) } };
  await observeEvent(evt, a.deps);
  assert.equal(a.jobs.length, 0);
  assert.equal(a.newWindowCalls.length, 0);
});

// ----------------------------------------------------------------------------
// effectiveModelFromMessages + tickActivity model stamping (BET-801)
// ----------------------------------------------------------------------------

function modelMessage(providerID, modelID) {
  return { info: { providerID, modelID }, parts: [] };
}

test("effectiveModelFromMessages returns the LAST model-bearing message's providerID/modelID", () => {
  const messages = [
    modelMessage("anthropic", "claude-opus-5"),
    { info: {}, parts: [] },
    modelMessage("anthropic", "claude-sonnet-4-6"),
    modelMessage("deepseek", "deepseek-chat"),
  ];
  assert.equal(effectiveModelFromMessages(messages), "deepseek/deepseek-chat");
});

test("effectiveModelFromMessages returns null for [], non-array, and messages without a model", () => {
  assert.equal(effectiveModelFromMessages([]), null);
  assert.equal(effectiveModelFromMessages(undefined), null);
  assert.equal(effectiveModelFromMessages("nope"), null);
  assert.equal(effectiveModelFromMessages(null), null);
  const noModel = [
    { info: { role: "user" }, parts: [] },
    { info: { providerID: "anthropic" }, parts: [] }, // only providerID
  ];
  assert.equal(effectiveModelFromMessages(noModel), null);
});

test("tickActivity stamps job.model from the transcript and publishes delegate.updated exactly once", async () => {
  const running = runningJob(0);
  running.model = null;
  running.activity = null;
  const h = harness([running]);
  h.deps.listMessages = async () => [
    modelMessage("anthropic", "claude-opus-5"),
    modelMessage("anthropic", "claude-sonnet-4-6"), // last → stripes model
  ];
  await tickActivity(h.deps);
  assert.equal(h.jobs[0].model, "anthropic/claude-sonnet-4-6");
  const modelPublishes = h.published.filter((p) => p.kind === "delegate.updated");
  assert.equal(modelPublishes.length, 1, "single delegate.updated for a both-changed tick");
  assert.equal(modelPublishes[0].payload.id, running.id);
  assert.equal(modelPublishes[0].payload.status, "running");
  assert.notEqual(h.jobs[0].activity, null, "activity changed too in this tick");
});

test("tickActivity does NOT publish when neither activity nor model changed", async () => {
  const running = runningJob(0);
  running.model = null;
  running.activity = null;
  const h = harness([running]);
  h.deps.listMessages = async () => [modelMessage("anthropic", "claude-sonnet-4-6")];
  await tickActivity(h.deps);
  assert.equal(h.published.length, 1, "first tick stamps model + activity");
  h.published.length = 0;
  await tickActivity(h.deps);
  assert.equal(h.published.length, 0, "second tick with nothing changed does not publish");
  assert.equal(h.jobs[0].model, "anthropic/claude-sonnet-4-6");
});


// several events per turn boundary and the pump calls observeEvent without
// awaiting it, so two invocations are in flight at once. Without per-session
// serialisation each read-store -> decide -> write-store sequence interleaves
// with itself: one subagent is adopted twice (two windows + two records) and
// one job reports completion twice. These tests go through createDelegateEngine
// so they exercise the serialising wrapper, not the raw observeEvent.
// ----------------------------------------------------------------------------

test("BET-773: two identical adoption events produce no window and exactly one record", async () => {
  const a = adoptHarness();
  const engine = createDelegateEngine(a.deps);
  const evt = { type: "message.part.updated", properties: { sessionID: "ses_parent", part: backgroundPart() } };
  // Fire both without awaiting the first — the overlapping case.
  await Promise.all([engine.observeEvent(evt), engine.observeEvent(evt)]);
  assert.equal(a.newWindowCalls.length, 0, "adoption creates no windows");
  assert.equal(a.jobs.length, 1, "store holds exactly one record");
  assert.equal(a.jobs[0].origin, "subagent");
});

test("BET-773: events for different sessions are not serialised behind each other", async () => {
  const h = harness();
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  let loadCalls = 0;
  h.deps.load = async () => {
    loadCalls += 1;
    if (loadCalls === 1) {
      // The first event (session A) blocks on a gate until explicitly released.
      await gateA;
    }
    return [];
  };
  const engine = createDelegateEngine(h.deps);
  const textPart = (sessionID) => ({ type: "message.part.updated", properties: { sessionID, part: { type: "text", text: "x" } } });
  const a = engine.observeEvent(textPart("A"));
  // Give A time to enter its blocking load before B arrives.
  await new Promise((r) => setTimeout(r, 10));
  let bResolved = false;
  const b = engine.observeEvent(textPart("B")).then(() => {
    bResolved = true;
  });
  // If B were queued behind A (a global chain), it could not resolve until A is
  // released. Per-session serialisation lets B run immediately.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bResolved, true, "session B processes without waiting for session A");
  releaseA();
  await Promise.all([a, b]);
});


test("finishV2Job does not report a job opencode owns (an adopted subagent), but does for one Manta started", async () => {
  const sub = harness([{ ...runningObserverJob(), id: "sub", worktree: null, origin: "subagent", completionOwner: "opencode" }]);
  await finishV2Job(sub.jobs[0], "done", null, sub.deps);
  assert.equal(sub.delivered.length, 0, "opencode already injects the <task> result for adopted subagents");
  assert.equal(sub.jobs[0].status, "done");

  const del = harness([{ ...runningObserverJob(), id: "del", worktree: null, origin: "delegate" }]);
  await finishV2Job(del.jobs[0], "done", null, del.deps);
  assert.equal(del.delivered.length, 1, "delivers for a delegate job");
});

// ----------------------------------------------------------------------------
// 9. Sweeper marks a 31-minute-old running job failed, leaves worktree intact
// ----------------------------------------------------------------------------

test("sweeper leaves a 31-minute-old running job running: the old fixed 30-minute timeout is gone", async () => {
  const started = 1_700_000_000_000;
  const h = harness([{ ...runningObserverJob(), id: "old", startedAt: started }], started + 31 * 60_000);
  await sweepDelegateJobs(h.deps);
  assert.equal(h.jobs[0].status, "running");
  assert.equal(h.delivered.length, 0);
});

test("sweeper ends a running job past its 4 hour default ceiling: failed, endReason time-limit, one result", async () => {
  const started = 1_700_000_000_000;
  const h = harness([{
    ...runningObserverJob(),
    id: "old", startedAt: started, worktree: "/repo/wt-old", branch: "old",
    baseSha: "abc",
  }], started + 4 * 60 * 60_000 + 1000);
  h.deps.gitRun = async () => ({ stdout: "" });
  await sweepDelegateJobs(h.deps);
  assert.equal(h.jobs[0].status, "failed");
  assert.equal(h.jobs[0].error, "reached its time limit of 4 hours");
  assert.equal(h.jobs[0].endReason, "time-limit");
  // worktree field left intact (sweeper NEVER removes the worktree)
  assert.equal(h.jobs[0].worktree, "/repo/wt-old");
  assert.equal(h.jobs[0].branch, "old");
  // completion delivered to parent
  assert.equal(h.delivered.length, 1);
  assert.match(h.delivered[0].text, /Reason: reached its time limit of 4 hours/);
});

test("sweeper leaves a job younger than its ceiling running", async () => {
  const started = 1_700_000_000_000;
  const h = harness([{
    ...runningObserverJob(), id: "young", startedAt: started,
  }], started + 10 * 60_000);
  await sweepDelegateJobs(h.deps);
  assert.equal(h.jobs[0].status, "running");
  assert.equal(h.delivered.length, 0);
});

// ----------------------------------------------------------------------------
// 10. deleteJob on a dirty worktree keeps worktree + record, reports dirty
// ----------------------------------------------------------------------------

test("deleteJob on a dirty worktree keeps the worktree and the record", async () => {
  const job = {
    ...runningObserverJob(), id: "d1", status: "done",
    worktree: "/repo/wt-dirty", branch: "dirty", finishedAt: 2,
    tmuxSession: "s", windowIndex: 3,
  };
  const h = harness([job]);
  const killed = [];
  h.deps.killWindow = async (input) => { killed.push(input); };
  h.deps.gitRemoveWorktree = async () => ({ removed: false, reason: "dirty" });

  const res = await deleteJob("d1", h.deps);
  assert.equal(res.ok, false);
  assert.equal(res.reason, "dirty");
  // window was killed (best-effort) ...
  assert.equal(killed.length, 1);
  // ... but the worktree removal refused, so the record MUST be kept
  assert.equal(h.jobs.length, 1);
  assert.equal(h.jobs[0].id, "d1");
  assert.equal(h.jobs[0].worktree, "/repo/wt-dirty");
});

test("deleteJob removes the record when the worktree removes cleanly", async () => {
  const job = {
    ...runningObserverJob(), id: "d2", status: "done",
    worktree: "/repo/wt-clean", branch: "clean", finishedAt: 2,
    tmuxSession: "s", windowIndex: 4,
  };
  const h = harness([job]);
  h.deps.killWindow = async () => {};
  h.deps.gitRemoveWorktree = async () => ({ removed: true });
  const res = await deleteJob("d2", h.deps);
  assert.equal(res.ok, true);
  assert.equal(h.jobs.length, 0);
  assert.ok(h.published.some((e) => e.payload?.id === "d2" && e.payload?.status === "deleted"));
});

test("deleteJob on a job with no worktree just drops the record", async () => {
  const job = { ...runningObserverJob(), id: "d3", status: "done", worktree: null, finishedAt: 2 };
  const h = harness([job]);
  h.deps.killWindow = async () => {};
  const res = await deleteJob("d3", h.deps);
  assert.equal(res.ok, true);
  assert.equal(h.jobs.length, 0);
});

test("deleteJob returns not-found for an unknown id", async () => {
  const h = harness([]);
  h.deps.killWindow = async () => {};
  const res = await deleteJob("nope", h.deps);
  assert.equal(res.ok, false);
  assert.equal(res.error, "not found");
});

// ----------------------------------------------------------------------------
// startJob happy path (no worktree) persists + delivers the opening prompt
// ----------------------------------------------------------------------------

test("startJob happy path (non-git cwd) persists a running job and delivers the prompt", async () => {
  const h = harness([]);
  h.deps.gitAddWorktree = async () => { throw new Error("not a git repository"); };
  const parentWin = { index: 1, name: "parent-h", opencodeSessionId: "parent-h", paneCurrentPath: "/repo" };
  const childWin = { index: 2, name: "fix-the-login-bug", opencodeSessionId: "child-h", paneCurrentPath: "/repo" };
  h.deps.listProjects = async () => [{ tmuxSession: "proj", windows: [parentWin] }];
  h.deps.newWindow = async (input) => ({
    sessionId: input.existingSessionId,
    windowIndex: 2,
    projects: [{ tmuxSession: input.sessionName, windows: [parentWin, childWin] }],
  });
  const res = await startJob(
    { prompt: "Fix the login bug please", parentSessionID: "parent-h", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, true);
  assert.equal(res.job.name, "fix-the-login-bug");
  assert.equal(res.job.worktree, null);
  assert.equal(res.job.branch, null);
  assert.equal(res.job.baseSha, null);
  assert.match(res.job.childSessionID, /^ses_[0-9a-f]{32}$/, "a client-minted V2 child");
  assert.equal(res.job.status, "running");
  assert.equal(h.jobs.length, 1);
  // opening prompt sent to the child session
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].sessionId, res.job.childSessionID);
  assert.match(h.delivered[0].text, /Fix the login bug please/);
  assert.doesNotMatch(h.delivered[0].text, /git worktree/);
});

// ----------------------------------------------------------------------------
// finishV2Job filesChanged counts committed + uncommitted (with a worktree)
// ----------------------------------------------------------------------------

test("finishV2Job counts the unique changed paths (base diff + untracked) when a worktree exists", async () => {
  const job = {
    ...runningObserverJob(), id: "fc", worktree: "/repo/wt", branch: "b", baseSha: "sha1",
  };
  const h = harness([job]);
  h.deps.listMessages = async () => [
    { info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] },
  ];
  h.deps.gitRun = async (args) => {
    if (args.includes("diff")) return { stdout: "a.ts\nb.ts\n" }; // 2 committed
    if (args.includes("status")) return { stdout: " M c.ts\n?? d.ts\n" }; // 2 uncommitted
    return { stdout: "" };
  };
  await finishV2Job(job, "done", null, h.deps);
  assert.equal(h.jobs[0].status, "done");
  assert.equal(h.jobs[0].result, "done");
  // unique paths against the base: the committed a.ts, b.ts and the untracked d.ts (the tracked c.ts edit is part of the base diff)
  assert.equal(h.jobs[0].filesChanged, 3);
});

test("finishV2Job records the branch head at the end of each round (endHead); no worktree or a failing git leaves it out and never fails the job", async () => {
  const job = { ...runningObserverJob(), id: "eh", worktree: "/repo/wt", branch: "b", baseSha: "sha1" };
  const h = harness([job]);
  h.deps.listMessages = async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] }];
  const seen = [];
  h.deps.gitRun = async (args) => {
    seen.push(args);
    if (args.includes("rev-parse")) return { stdout: "0123456789abcdef0123456789abcdef01234567\n" };
    return { stdout: "" };
  };
  await finishV2Job(job, "done", null, h.deps);
  assert.equal(h.jobs[0].endHead, "0123456789abcdef0123456789abcdef01234567");
  assert.deepEqual(seen.find((a) => a.includes("rev-parse")), ["-C", "/repo/wt", "rev-parse", "HEAD"]);
  // a failed round has a head too; a second round overwrites the first's
  const second = { ...runningObserverJob(), id: "eh2", worktree: "/repo/wt", branch: "b", baseSha: "sha1", endHead: "old" };
  const h2 = harness([second]);
  h2.deps.listMessages = async () => [];
  h2.deps.gitRun = async (args) => (args.includes("rev-parse") ? { stdout: "fedcba9876543210fedcba9876543210fedcba98\n" } : { stdout: "" });
  await finishV2Job(second, "failed", "boom", h2.deps);
  assert.equal(h2.jobs[0].endHead, "fedcba9876543210fedcba9876543210fedcba98");
  const plain = { ...runningObserverJob(), id: "eh3" };
  const h3 = harness([plain]);
  h3.deps.listMessages = async () => [];
  h3.deps.gitRun = async () => {
    throw new Error("git is gone");
  };
  await finishV2Job(plain, "done", null, h3.deps);
  assert.equal(h3.jobs[0].status, "done");
  assert.equal(h3.jobs[0].endHead, undefined);
  const broken = { ...runningObserverJob(), id: "eh4", worktree: "/repo/wt", branch: "b", baseSha: "sha1" };
  const h4 = harness([broken]);
  h4.deps.listMessages = async () => [];
  h4.deps.gitRun = async (args) => (args.includes("rev-parse") ? { stdout: "not a sha" } : { stdout: "" });
  await finishV2Job(broken, "done", null, h4.deps);
  assert.equal(h4.jobs[0].endHead, undefined, "only a real commit id is kept");
});

test("finishV2Job is idempotent for an already-terminal job", async () => {
  const job = { ...runningObserverJob(), id: "idem", status: "done", finishedAt: 9 };
  const h = harness([job]);
  const res = await finishV2Job(job, "done", null, h.deps);
  assert.equal(res.ok, true);
  assert.equal(res.alreadyTerminal, true);
  assert.equal(h.delivered.length, 0);
});


// ----------------------------------------------------------------------------
// buildPermissionRuleset (BET-418 §A)
// ----------------------------------------------------------------------------

// REGRESSION (verified against live opencode v1.15.12): opencode resolves this
// list LAST-MATCH-WINS. The catch-all deny therefore has to sit FIRST, under
// the grants. When it was appended last it matched every call and beat every
// allow, so a delegated job could not run a single tool it had been granted:
//   [bash ** allow, * ** deny] → bash DENIED
//   [* ** deny, bash ** allow] → bash COMPLETED
test("buildPermissionRuleset puts the catch-all deny FIRST, under the grants", () => {
  const rs = buildPermissionRuleset(
    [
      { permission: "bash", pattern: "pytest *" },
      { permission: "write", pattern: "**/*.ts" },
    ],
    { home: "/h" },
  );
  assert.deepEqual(rs, [
    { permission: "*", pattern: "**", action: "deny" },
    { permission: "todowrite", pattern: "*", action: "allow" },
    { permission: "external_directory", pattern: "/h/.local/share/opencode/tool-output/*", action: "allow" },
    { permission: "external_directory", pattern: "/tmp/opencode/*", action: "allow" },
    { permission: "bash", pattern: "pytest *", action: "allow" },
    { permission: "edit", pattern: "**/*.ts", action: "allow" },
  ]);
  assert.equal(rs[0].action, "deny", "catch-all deny MUST be FIRST (last-match-wins)");
  assert.ok(
    rs.slice(1).every((r) => r.action === "allow"),
    "every grant must come AFTER the catch-all so it can override it",
  );
});

test("buildPermissionRuleset with no tools still applies the catch-all deny (job asks nothing, denies everything)", () => {
  const rs = buildPermissionRuleset([]);
  assert.deepEqual(rs, [{ permission: "*", pattern: "**", action: "deny" }]);
});

test("buildPermissionRuleset de-dups identical rules and defaults action to allow", () => {
  const rs = buildPermissionRuleset([
    { permission: "bash", pattern: "pytest *" },
    { permission: "bash", pattern: "pytest *" },
    { permission: "bash", pattern: "rm *", action: "deny" },
  ]);
  const bash = rs.filter((r) => r.permission === "bash");
  assert.equal(bash.length, 2, "one de-duped allow + one explicit deny");
  assert.equal(rs[0].action, "deny", "catch-all first");
  assert.equal(bash[0].action, "allow");
  assert.equal(bash[1].action, "deny");
  assert.deepEqual(rs.at(-1), { permission: "bash", pattern: "rm *", action: "deny" }, "declared rules come last so they win");
});

// Resolve a call the way opencode does: last matching rule wins, `*` in a
// pattern matches any run of characters (including "/").
function resolvePermission(rules, permission, target) {
  const re = (p) => new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, ".*").replace(/\?/g, ".") + "$");
  let action = "allow"; // opencode's own prepended default
  for (const r of rules) if (re(r.permission).test(permission) && re(r.pattern).test(target)) action = r.action;
  return action;
}

// REGRESSION (live denials, Oct 2026): opencode's write / edit / apply_patch
// tools all ask under the key "edit" — there is no "write" key — so a job
// granted only "write" had every file write refused.
test("buildPermissionRuleset maps write/apply_patch grants onto the edit key", () => {
  for (const granted of ["write", "apply_patch", "edit"]) {
    const rs = buildPermissionRuleset([{ permission: granted, pattern: "**" }]);
    assert.equal(resolvePermission(rs, "edit", "src/a.ts"), "allow", `${granted} → edit allowed`);
  }
});

test("buildPermissionRuleset: a read grant also covers glob/grep/lsp (separate opencode keys)", () => {
  const rs = buildPermissionRuleset([{ permission: "read", pattern: "**" }]);
  for (const k of ["read", "glob", "grep", "lsp", "skill"]) assert.equal(resolvePermission(rs, k, "x"), "allow", k);
  assert.equal(resolvePermission(rs, "edit", "x"), "deny", "read does not imply edit");
});

// REGRESSION: the job runs in its own worktree, but reads the source repo,
// writes /tmp/opencode scratch files and re-reads truncated tool output — all
// gated by external_directory, which the catch-all deny shadowed.
test("buildPermissionRuleset: broad file grants reach outside the worktree", () => {
  const rs = buildPermissionRuleset(
    [
      { permission: "bash", pattern: "**" },
      { permission: "edit", pattern: "**" },
    ],
    { home: "/h" },
  );
  assert.equal(resolvePermission(rs, "external_directory", "/home/dev/projects/other/*"), "allow");
  assert.equal(resolvePermission(rs, "todowrite", "*"), "allow");
  assert.equal(resolvePermission(rs, "task", "*"), "deny", "ungranted tools still denied");
  assert.equal(resolvePermission(rs, "question", "*"), "deny", "never asks");
});

test("buildPermissionRuleset: narrow grants keep the worktree boundary, minus opencode's own scratch dirs", () => {
  const rs = buildPermissionRuleset([{ permission: "bash", pattern: "pytest *" }], { home: "/h" });
  assert.equal(resolvePermission(rs, "external_directory", "/home/dev/projects/other/*"), "deny");
  assert.equal(resolvePermission(rs, "external_directory", "/tmp/opencode/*"), "allow");
  assert.equal(resolvePermission(rs, "external_directory", "/h/.local/share/opencode/tool-output/*"), "allow");
});

// REGRESSION (review): de-dup must keep the LAST copy of a repeated rule, or
// a later rule that overrides an intervening one is silently dropped.
test("buildPermissionRuleset de-dup preserves last-match-wins", () => {
  const a = buildPermissionRuleset([
    { permission: "write", pattern: "**", action: "deny" },
    { permission: "edit", pattern: "/secret/*" },
    { permission: "edit", pattern: "**", action: "deny" },
  ]);
  assert.equal(resolvePermission(a, "edit", "/secret/a"), "deny", "the final deny wins");
  const b = buildPermissionRuleset([
    { permission: "bash", pattern: "**" },
    { permission: "external_directory", pattern: "/etc/*", action: "deny" },
    { permission: "external_directory", pattern: "*" },
  ]);
  assert.equal(resolvePermission(b, "external_directory", "/etc/a"), "allow", "the final allow (duplicate of an implied one) wins");
});

test("buildPermissionRuleset: an explicit deny still beats an implied allow", () => {
  const rs = buildPermissionRuleset([
    { permission: "bash", pattern: "**" },
    { permission: "external_directory", pattern: "/etc/*", action: "deny" },
  ]);
  assert.equal(resolvePermission(rs, "external_directory", "/etc/*"), "deny");
  assert.equal(resolvePermission(rs, "external_directory", "/srv/*"), "allow");
});

// BET-418 §A acceptance: a job whose ruleset omits `bash` must FAIL its first
// command, not stall. The ruleset has no bash-allow rule, so opencode resolves
// the bash tool against the catch-all deny and rejects it immediately — there
// is no `ask` path to hang on. This test pins the ruleset shape that produces
// that behavior (the live opencode denial is an integration concern).
test("a ruleset omitting bash has no bash-allow rule (command fails, no hang)", () => {
  const rs = buildPermissionRuleset([
    { permission: "write", pattern: "**/*.ts" },
  ]);
  const bashAllow = rs.find((r) => r.permission === "bash" && r.action === "allow");
  assert.equal(bashAllow, undefined, "no bash-allow rule — bash hits the catch-all deny");
  assert.equal(rs[0].action, "deny", "catch-all deny is the floor, and nothing lifts bash off it");
});

// ----------------------------------------------------------------------------
// createApprovalState (BET-418 §A)
// ----------------------------------------------------------------------------

test("approval awaitDecision resolves on approve with edited tools", async () => {
  const state = createApprovalState({ now: () => 1000 });
  const a = state.create({ parentSessionID: "ses_p", name: "fix", prompt: "do it", tools: [{ permission: "bash", pattern: "pytest *" }] });
  const p = state.awaitDecision(a.id, 10_000);
  assert.ok(state.resolve(a.id, "approve", [{ permission: "bash", pattern: "pytest * -x" }]));
  const res = await p;
  assert.equal(res.decision, "approve");
  assert.deepEqual(res.tools, [{ permission: "bash", pattern: "pytest * -x" }]);
  assert.equal(state.list().length, 0, "approval cleared after resolve");
});

test("approval awaitDecision resolves as declined on decline", async () => {
  const state = createApprovalState({ now: () => 1000 });
  const a = state.create({ parentSessionID: "ses_p", name: "fix", prompt: "do it", tools: [] });
  const p = state.awaitDecision(a.id, 10_000);
  state.resolve(a.id, "declined");
  const res = await p;
  assert.equal(res.decision, "declined");
});

test("approval awaitDecision resolves as timeout when nobody answers", async () => {
  const state = createApprovalState({ now: () => 1000 });
  const a = state.create({ parentSessionID: "ses_p", name: "fix", prompt: "do it", tools: [] });
  const res = await state.awaitDecision(a.id, 50);
  assert.equal(res.decision, "timeout");
  assert.equal(state.list().length, 0, "approval cleared after timeout");
});

test("approval list filters by parent session", () => {
  const state = createApprovalState({ now: () => 1000 });
  state.create({ parentSessionID: "ses_a", name: "a", prompt: "a", tools: [] });
  state.create({ parentSessionID: "ses_b", name: "b", prompt: "b", tools: [] });
  assert.equal(state.list("ses_a").length, 1);
  assert.equal(state.list("ses_a")[0].name, "a");
  assert.equal(state.list().length, 2);
});

// ----------------------------------------------------------------------------
// createDelegateEngine.startJobWithApproval (BET-418 §A)
// ----------------------------------------------------------------------------

function approvalEngineHarness(initialJobs = []) {
  let jobs = initialJobs.map((j) => ({ ...j }));
  const published = [];
  const newWindowCalls = [];
  const createCalls = [];
  const parentWin = { index: 1, name: "parent", opencodeSessionId: "ses_p", paneCurrentPath: "/proj" };
  // the child session as opencode would report it
  const child = { outcome: null };
  const deps = {
    ...jobStoreCore({
      jobs,
      published,
      deliver: async () => ({ delivered: true, queued: false }),
    }),
    gitAddWorktree: async () => { throw new Error("not a git repository"); },
    gitRemoveWorktree: async () => ({ removed: true }),
    killWindow: async () => {},
    listProjects: async () => [{ tmuxSession: "proj", windows: [parentWin] }],
    newWindow: async (input) => {
      newWindowCalls.push(input);
      return { sessionId: input.existingSessionId, windowIndex: 2 };
    },
    createChildSession: async (input) => {
      createCalls.push(input);
      return { id: input.id, directory: input.directory };
    },
    moveSession: async () => {},
    sendChildPrompt: async () => {},
    readSession: async (sid) => ({ state: "found", session: { id: sid, directory: "/proj", outcome: child.outcome, time: { idle: 1_700_000_000_001 } } }),
    listActiveIds: async () => [],
    listRawTimeline: async () => [{ type: "user" }],
    postSynthetic: async () => {},
    sleep: async () => {},
    now: () => 1_700_000_000_000,
  };
  const engine = createDelegateEngine(deps);
  return { engine, published, get jobs() { return jobs; }, newWindowCalls, createCalls, child };
}

// BET-1535 Block 3: the shared startJobWithApproval input (over = per-test knobs).
function approvalInput(over = {}) {
  return {
    prompt: "run the tests",
    parentSessionID: "ses_p",
    parentDirectory: "/proj",
    tools: [{ permission: "bash", pattern: "pytest *" }],
    actor: "cto",
    ...over,
  };
}

test("startJobWithApproval auto-approves (no card) when trust mode is on", async () => {
  const h = approvalEngineHarness([]);
  const res = await h.engine.startJobWithApproval({ ...approvalInput(), trustMode: true });
  assert.equal(res.ok, true);
  assert.equal(h.published.find((e) => e.kind === "delegate.approval.requested"), undefined, "no approval requested in trust mode");
});

test("startJobWithApproval requests approval + declines when the user says Not now", async () => {
  const h = approvalEngineHarness([]);
  const p = h.engine.startJobWithApproval({ ...approvalInput(), trustMode: false });
  // The approval request was published.
  const req = h.published.find((e) => e.kind === "delegate.approval.requested");
  assert.ok(req, "approval requested");
  // User declines.
  assert.ok(h.engine.decline(req.payload.id));
  const res = await p;
  assert.equal(res.ok, false);
  assert.equal(res.error, "declined");
});

test("startJobWithApproval starts the job on approve and forwards the ruleset", async () => {
  const h = approvalEngineHarness([]);
  const p = h.engine.startJobWithApproval({ ...approvalInput(), trustMode: false });
  const req = h.published.find((e) => e.kind === "delegate.approval.requested");
  // User approves with edited tools.
  assert.ok(h.engine.approve(req.payload.id, [{ permission: "bash", pattern: "pytest * -x" }]));
  const res = await p;
  assert.equal(res.ok, true);
  // the child session was created with the ruleset: catch-all deny FIRST, then
  // the approved grant — the order that actually lets the grant take effect
  // (last-match-wins).
  const perm = h.createCalls[0]?.permission;
  assert.ok(Array.isArray(perm));
  assert.deepEqual(perm[0], { permission: "*", pattern: "**", action: "deny" });
  assert.deepEqual(perm.at(-2), { permission: "bash", pattern: "pytest * -x", action: "allow" }, "the EDITED grant is forwarded");
  assert.deepEqual(perm.at(-1), { permission: "question", pattern: "*", action: "deny" }, "a job can never wait on a person");
});

// ----------------------------------------------------------------------------
// §A4 deeper test — a job whose ruleset omits bash FAILS its first command,
// not stalls. Simulates the deny→fail path through the mocked oc layer:
//   1. start a job with tools that omit bash (ruleset has no bash-allow).
//   2. assert the catch-all deny reached the child's session creation (opencode
//      WILL deny an unmatched bash tool, never resolve it to `ask`).
//   3. simulate the denial as opencode would surface it — the child's execution
//      FAILS (a raw `session.execution.failed`) — and assert the engine ends the
//      job as `failed` immediately (no hang, no 30-min timeout).
// This bridges the gap the reviewer flagged: it observes the OUTCOME (job
// fails fast), not just the ruleset SHAPE.
// ----------------------------------------------------------------------------

test("§A4: a job omitting bash receives the catch-all deny at the session-creation boundary and fails fast on a denied command", async () => {
  const h = approvalEngineHarness([]);
  const res = await h.engine.startJobWithApproval({
    prompt: "edit the docs",
    parentSessionID: "ses_p",
    parentDirectory: "/proj",
    tools: [{ permission: "write", pattern: "**/*.md" }], // NO bash-allow
    actor: "cto",
    trustMode: true, // skip the card; we are testing the ruleset, not approval
  });
  assert.equal(res.ok, true);

  // 1. The ruleset reached the child's session creation.
  assert.equal(h.createCalls.length, 1);
  const perm = h.createCalls[0].permission;
  assert.ok(Array.isArray(perm), "the permission ruleset was forwarded to session creation");
  const bashAllow = perm.find((r) => r.permission === "bash" && r.action === "allow");
  assert.equal(bashAllow, undefined, "no bash-allow rule — bash hits the catch-all deny");
  assert.deepEqual(perm[0], { permission: "*", pattern: "**", action: "deny" });

  // 2. Simulate opencode denying the job's first bash command: the child's run
  //    fails, which the pump hands over as a RAW execution outcome.
  assert.equal(h.jobs[0].status, "running");
  h.child.outcome = "failed";
  await h.engine.observeRaw({
    type: "session.execution.failed",
    data: { sessionID: h.jobs[0].childSessionID, error: { message: "bash denied by ruleset" } },
  });
  const after = h.jobs[0];
  assert.equal(after.status, "failed", "job fails fast — does NOT stall for the 30-min timeout");
  assert.match(after.error ?? "", /denied|bash/i, "failure reason reflects the denial");
});

// ----------------------------------------------------------------------------
// Progress exposure (BET-790 §5): a job's list/get carries the child's live
// progress record, from the SAME progress store delegate reads — no second
// store/event.
// ----------------------------------------------------------------------------

test("listJobs attaches the child's progress record to the job (BET-790)", async () => {
  const h = harness([
    {
      id: "job1",
      name: "Job one",
      parentSessionID: "parent1",
      childSessionID: "child1",
      status: "running",
      activity: null,
    },
    {
      id: "job2",
      name: "Job two",
      parentSessionID: "parent1",
      childSessionID: "child2",
      status: "running",
      activity: null,
    },
  ]);
  // Injected progress reader: child2 reported step 3/5; child1 never reported.
  const readProgress = async (sid) =>
    sid === "child2" ? { sessionID: "child2", label: "step 3 of 5", step: 3, total: 5, state: "working", detail: "", updatedAt: 1 } : null;

  const scoped = await listJobs({ sessionID: "parent1" }, { load: h.deps.load, readProgress });
  assert.equal(scoped.length, 2);
  const job2 = scoped.find((j) => j.id === "job2");
  assert.equal(job2.progress.label, "step 3 of 5");
  const job1 = scoped.find((j) => j.id === "job1");
  assert.equal(job1.progress, null);
});

test("finishV2Job clears the child's progress record (BET-790)", async () => {
  const h = harness([
    {
      id: "job1",
      name: "Job one",
      parentSessionID: "parent1",
      childSessionID: "child1",
      status: "running",
      activity: null,
    },
  ]);
  const cleared = [];
  h.deps.clearProgress = async (sid) => { cleared.push(sid); return { ok: true, deleted: true }; };
  await finishV2Job(h.jobs[0], "done", null, h.deps);
  assert.deepEqual(cleared, ["child1"]);
});

// ----------------------------------------------------------------------------
// 11. Pause / resume / reconciliation (spec §11.6)
// ----------------------------------------------------------------------------

test("isToolStepBoundary: true only for tool parts at completed/error", () => {
  assert.equal(isToolStepBoundary({ type: "tool", state: { status: "completed" } }), true);
  assert.equal(isToolStepBoundary({ type: "tool", state: { status: "error" } }), true);
  assert.equal(isToolStepBoundary({ type: "tool", state: { status: "running" } }), false);
  assert.equal(isToolStepBoundary({ type: "tool", state: { status: "pending" } }), false);
  assert.equal(isToolStepBoundary({ type: "text", state: { status: "completed" } }), false);
  assert.equal(isToolStepBoundary({ type: "reasoning", state: { status: "completed" } }), false);
  assert.equal(isToolStepBoundary(null), false);
});

test("pauseJob flags a running job but leaves status running (transition at boundary)", async () => {
  const h = harness([runningObserverJob()]);
  const res = await pauseJob("j1", h.deps);
  assert.equal(res.ok, true);
  assert.equal(h.jobs[0].status, "running");
  assert.equal(h.jobs[0].pauseRequested, true);
  const evt = h.published.find((e) => e.kind === "delegate.updated");
  assert.equal(evt.payload.pauseRequested, true);
});

test("pauseJob refuses a non-running or missing job", async () => {
  const h = harness([{ ...runningObserverJob(), id: "done-job", status: "done" }]);
  const notRunning = await pauseJob("done-job", h.deps);
  assert.equal(notRunning.ok, false);
  assert.equal(notRunning.status, "done");
  assert.equal((await pauseJob("nope", h.deps)).ok, false);
});

test("pauseJob then a completed-tool-part boundary aborts + pauses, worktree kept", async () => {
  const h = harness([{
    ...runningObserverJob(), id: "p1", worktree: "/repo/wt-p", branch: "fix-p",
  }]);
  const aborted = [];
  h.deps.abortSession = async (sid) => { aborted.push(sid); };
  await pauseJob("p1", h.deps);
  await observeEvent({
    type: "message.part.updated",
    properties: { sessionID: "child", part: { type: "tool", state: { status: "completed" } } },
  }, h.deps);
  assert.deepEqual(aborted, ["child"], "the child is interrupted at the tool boundary");
  assert.equal(h.jobs[0].status, "running", "the interrupt itself parks nothing");
  // the child's raw `interrupted` outcome is what parks the job
  await finishV2Job(h.jobs[0], "failed", "interrupted", h.deps, { interrupted: true });
  assert.equal(h.jobs[0].status, "paused");
  assert.equal(h.jobs[0].pauseRequested, false);
  assert.equal(h.jobs[0].pausedAt, 1_700_000_000_000);
  // worktree + branch kept for a later resume
  assert.equal(h.jobs[0].worktree, "/repo/wt-p");
  assert.equal(h.jobs[0].branch, "fix-p");
});

test("a non-boundary tool part does NOT pause a pauseRequested job", async () => {
  const h = harness([{ ...runningObserverJob(), id: "p2", pauseRequested: true }]);
  h.deps.abortSession = async () => {};
  await observeEvent({
    type: "message.part.updated",
    properties: { sessionID: "child", part: { type: "tool", state: { status: "running" } } },
  }, h.deps);
  assert.equal(h.jobs[0].status, "running");
  assert.equal(h.jobs[0].pauseRequested, true);
});

test("paused jobs do not count against the running cap (runningJobCount)", async () => {
  const h = harness([
    { ...runningObserverJob(), id: "a" },
    { ...runningObserverJob(), id: "b" },
    { ...runningObserverJob(), id: "p", status: "paused", pausedAt: 1 },
  ]);
  assert.equal(await runningJobCount(h.deps), 2);
});

test("resumeJob at cap: stays paused, returns retriable CAP_ERROR", async () => {
  const running = Array.from({ length: MAX_RUNNING_JOBS }, (_, i) =>
    ({ ...runningObserverJob(), id: `r${i}` }));
  const paused = {
    ...runningObserverJob(), id: "paused1", status: "paused", pausedAt: 1,
    worktree: "/wt", branch: "b",
  };
  const h = harness([...running, paused]);
  h.deps.listProjects = async () => [];
  const res = await resumeJob("paused1", h.deps);
  assert.equal(res.ok, false);
  assert.equal(res.retriable, true);
  assert.equal(res.error, CAP_ERROR);
  assert.equal(h.jobs.find((j) => j.id === "paused1").status, "paused");
});

test("resumeJob refuses to resume a non-paused job", async () => {
  const h = harness([{ ...runningObserverJob(), id: "running1" }]);
  const res = await resumeJob("running1", h.deps);
  assert.equal(res.ok, false);
  assert.equal(res.error, "job not paused");
});

test("resumeJob starts a fresh session in the SAME worktree with resume context", async () => {
  const job = {
    ...runningObserverJob(), id: "paused1", status: "paused", pausedAt: 1,
    worktree: "/repo/wt-r", branch: "fix-r", parentSessionID: "parent",
  };
  const h = harness([job]);
  const projects = [{ tmuxSession: "s", windows: [{ index: 0, opencodeSessionId: "parent" }, { index: 1, opencodeSessionId: "child" }] }];
  h.deps.listProjects = async () => projects;
  const newWindows = [];
  h.deps.newWindow = async (input) => {
    newWindows.push(input);
    projects[0].windows.push({ index: 9, opencodeSessionId: input.existingSessionId });
    return { sessionId: input.existingSessionId, windowIndex: 9 };
  };
  const killed = [];
  h.deps.killWindow = async (input) => { killed.push(input); };
  const stamps = [];
  h.deps.stampOwner = async (s, i, o) => { stamps.push({ s, i, o }); };
  h.deps.readProgress = async () => ({ label: "wiring the handler", step: 3, total: 5 });
  h.deps.gitRun = async (args) => {
    if (args.includes("log")) return { stdout: "abc123 fix thing\n" };
    if (args.includes("status")) return { stdout: " M src/x.js\n" };
    return { stdout: "" };
  };

  const res = await resumeJob("paused1", h.deps);
  assert.equal(res.ok, true);
  assert.equal(res.job.status, "running");
  assert.match(res.job.childSessionID, /^ses_[0-9a-f]{32}$/, "a fresh child");
  assert.notEqual(res.job.childSessionID, "child");
  assert.equal(res.job.attempt, 2);
  assert.equal(res.job.windowIndex, 9);
  assert.equal(res.job.pauseRequested, false);
  assert.equal(res.job.pausedAt, null);
  // fresh startedAt resets the running-timeout window ("like a fresh start")
  assert.equal(res.job.startedAt, 1_700_000_000_000);

  // SAME worktree reused (no new gitAddWorktree), old window killed, owner stamped
  assert.equal(newWindows[0].cwd, "/repo/wt-r");
  assert.equal(newWindows[0].worktreePath, "/repo/wt-r");
  assert.equal(newWindows[0].existingSessionId, res.job.childSessionID);
  assert.deepEqual(killed, [{ sessionName: "s", windowIndex: 1 }]);
  assert.deepEqual(stamps, [{ s: "s", i: 9, o: "job" }]);

  // sent resume context: original prompt + git log + status + progress
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].sessionId, res.job.childSessionID);
  assert.match(h.delivered[0].text, /^p/); // original prompt leads
  assert.ok(h.delivered[0].text.includes("abc123 fix thing"));
  assert.ok(h.delivered[0].text.includes(" M src/x.js"));
  assert.ok(h.delivered[0].text.includes("step 3 of 5"));
});

test("resumeJob reuses the persisted target workspace when the parent CTO session is windowless", async () => {
  const job = {
    ...runningObserverJob(), id: "paused-cto", status: "paused", pausedAt: 1,
    parentSessionID: "windowless-cto", tmuxSession: "target-project",
    worktree: "/repo/tracked-work", branch: "tracked-work",
  };
  const h = harness([job]);
  // no window anywhere belongs to the CTO conversation
  h.deps.listProjects = async () => [{ tmuxSession: "target-project", windows: [{ index: 1, opencodeSessionId: "child" }] }];
  const newWindows = [];
  h.deps.newWindow = async (input) => {
    newWindows.push(input);
    return { sessionId: input.existingSessionId, windowIndex: 7 };
  };

  const res = await resumeJob("paused-cto", h.deps);

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(newWindows[0].sessionName, "target-project", "the workspace the job was dispatched into, not a lookup of the CTO's own window");
  assert.equal(newWindows[0].cwd, "/repo/tracked-work");
  assert.equal(res.job.tmuxSession, "target-project");
  assert.equal(res.job.status, "running");
});

test("sweeper uses the job's sweepAllowanceMs (CTO overnight), not the 30-min default", async () => {
  const started = 1_700_000_000_000;
  const h = harness([{
    ...runningObserverJob(), id: "cto", startedAt: started, actor: "cto",
    sweepAllowanceMs: 24 * 60 * 60_000,
  }], started + 31 * 60_000);
  h.deps.gitRun = async () => ({ stdout: "" });
  await sweepDelegateJobs(h.deps);
  assert.equal(h.jobs[0].status, "running");
  assert.equal(h.delivered.length, 0);
});

test("sweeper fails a job past its sweepAllowanceMs with an allowance-accurate message", async () => {
  const started = 1_700_000_000_000;
  const h = harness([{
    ...runningObserverJob(), id: "cto2", startedAt: started, actor: "cto",
    sweepAllowanceMs: 5 * 60_000,
  }], started + 10 * 60_000);
  h.deps.gitRun = async () => ({ stdout: "" });
  await sweepDelegateJobs(h.deps);
  assert.equal(h.jobs[0].status, "failed");
  assert.equal(h.jobs[0].error, "reached its time limit of 5 minutes");
});

test("sweeper stops a paused job older than 7 days", async () => {
  const pausedAt = 1_700_000_000_000;
  const h = harness([{
    ...runningObserverJob(), id: "oldpaused", status: "paused", pausedAt,
    worktree: "/wt-old", branch: "b", tmuxSession: "s", windowIndex: 3,
  }], pausedAt + 7 * 24 * 60 * 60_000 + 1);
  h.deps.gitRemoveWorktree = async () => ({ removed: true });
  await sweepDelegateJobs(h.deps);
  const j = h.jobs[0];
  assert.equal(j.status, "stopped");
  assert.equal(j.error, "paused for over 7 days, stopped");
  assert.equal(j.cleanedUp, true);
});

test("sweeper leaves a young paused job paused", async () => {
  const pausedAt = 1_700_000_000_000;
  const h = harness([{ ...runningObserverJob(), id: "youngpa", status: "paused", pausedAt }],
    pausedAt + 60_000);
  await sweepDelegateJobs(h.deps);
  assert.equal(h.jobs[0].status, "paused");
});

test("reconcileJobsOnBoot leaves V2 jobs alone, whatever their session looks like (reconcileV2Jobs reads opencode instead)", async () => {
  const h = harness([
    { ...runningObserverJob(), id: "gone", childSessionID: "dead" },
    { ...runningObserverJob(), id: "parked", status: "paused", pausedAt: 5 },
  ]);
  h.deps.sessionExists = async (sid) => sid !== "dead";
  const before = structuredClone(h.jobs);
  const res = await reconcileJobsOnBoot(h.deps);
  assert.equal(res.reconciled, 0);
  assert.deepEqual(h.jobs, before);
});

test("startJob uses an explicit name (the work objective) instead of the prompt's first words", async () => {
  const h = startHarness("child_named");
  const res = await startJob(
    { prompt: "You are the implementation worker for …", name: "Restore GitHub Actions CI on airtranscript today", parentSessionID: "parent", parentDirectory: "/repo" },
    h.deps,
  );
  assert.equal(res.ok, true);
  const job = h.jobs[0];
  assert.match(job.name, /^restore-github-actions-ci/);
  const h2 = startHarness("child_unnamed");
  await startJob({ prompt: "You are the implementation worker", parentSessionID: "parent", parentDirectory: "/repo" }, h2.deps);
  assert.match(h2.jobs[0].name, /^you-are-the/);
});

test("observeEvent: token-stream events return before loading the job store", async () => {
  let loads = 0;
  const load = async () => { loads++; return []; };
  for (const type of ["message.part.delta", "message.updated", "session.updated", "session.diff"]) {
    await observeEvent({ type, properties: { sessionID: "ses_x" } }, { load });
  }
  assert.equal(loads, 0);
  // the lifecycle adapter's idle / status / error events complete nothing any more
  for (const type of ["session.idle", "session.status", "session.error"]) {
    await observeEvent({ type, properties: { sessionID: "ses_x" } }, { load });
  }
  assert.equal(loads, 0);
  // a streamed part that is not a finished tool can never be a pause boundary: no read either
  await observeEvent({ type: "message.part.updated", properties: { sessionID: "ses_x", part: { type: "text", text: "x" } } }, { load });
  await observeEvent({ type: "message.part.updated", properties: { sessionID: "ses_x", part: { type: "tool", state: { status: "running" } } } }, { load });
  assert.equal(loads, 0);
});

test("a raw execution event is decided from the live indexes: a session no running job owns costs no store read", async () => {
  let loads = 0;
  const h = harness([{ ...runningObserverJob(), id: "jx", childSessionID: "ses_job" }]);
  const load = async () => { loads++; return h.jobs.map((j) => ({ ...j })); };
  const engine = createDelegateEngine({ ...h.deps, load, listRawTimeline: async () => [] });
  await new Promise((r) => setImmediate(r)); // the engine's own start-up read primes the live index
  loads = 0;
  for (let i = 0; i < 30; i++) await engine.observeRaw({ type: "session.execution.succeeded", data: { sessionID: `ses_other${i}` } });
  await engine.observeRaw({ type: "session.execution.started", data: { sessionID: "ses_other" } });
  assert.equal(loads, 0, "thirty-one events of sessions that are no job's: not one read");
  await engine.observeRaw({ type: "session.execution.started", data: { sessionID: "ses_job" } });
  assert.ok(loads >= 1, "the running job's own session is looked up");
});

test("observeEvent: a finished tool of a session no running job owns is decided from the live index, with no store read", async () => {
  const done = { type: "tool", tool: "bash", state: { status: "completed" } };
  let loads = 0;
  const load = async () => { loads++; return [{ ...runningObserverJob(), id: "p3", childSessionID: "ses_job", pauseRequested: true }]; };
  const liveness = createJobLiveness();
  liveness.syncRoots([{ ...runningObserverJob(), id: "p3", childSessionID: "ses_job" }]);
  const aborts = [];
  const deps = { load, liveness, abortSession: async (sid) => aborts.push(sid) };
  for (let i = 0; i < 50; i++) await observeEvent({ type: "message.part.updated", properties: { sessionID: "ses_chat", part: done } }, deps);
  assert.equal(loads, 0, "fifty tool results of an ordinary chat: not one store read");
  await observeEvent({ type: "message.part.updated", properties: { sessionID: "ses_job", part: done } }, deps);
  assert.equal(loads, 1, "the running job's own session still looks the job up");
  assert.deepEqual(aborts, ["ses_job"], "and a pausing job is still interrupted at its tool boundary");
});

// ----------------------------------------------------------------------------
// Background work budget (spec 2026-11-17 §17.14): overnight jobs are booked INCREMENTALLY against the shared budget
// ----------------------------------------------------------------------------

const BUDGET_T0 = 1_700_000_000_000;

function budgetedJob(over = {}) {
  return {
    ...runningObserverJob(),
    id: "jb",
    childSessionID: "child-b",
    startedAt: BUDGET_T0 - 1000,
    createdAt: BUDGET_T0 - 1000,
    budgetWorkType: "cto-overnight",
    requestedModel: "anthropic/claude-opus-4",
    jobProgress: { label: "", modelState: null, checklist: null, reported: null, planRevision: 0, milestones: [], files: null, usage: { tokens: 0, costUsd: null, costPartial: false } },
    ...over,
  };
}

// The REAL liveness engine, reconstructed, so a sweep folds exactly what the activity tap saw.
function budgetLiveness(h) {
  const lv = createJobLiveness({ now: () => BUDGET_T0 });
  lv.syncRoots(h.jobs);
  for (const j of h.jobs) if (lv.get(j.id)) lv.applyReconstruction(j.id, lv.get(j.id).generation, {});
  let n = 0;
  lv.step = (sessionId, tokens, cost) => lv.observe({ type: "step", sessionId, eventId: `e${++n}`, tokens, ...(cost === undefined ? {} : { cost }) });
  return lv;
}

test("overnight budget: a sweep books the usage delta past the cursor and advances it; a restart does not double count", async () => {
  const job = budgetedJob();
  const h = harness([job]);
  const booked = [];
  const recordBackgroundUsage = async (c) => { booked.push(c); };
  const liveness = budgetLiveness(h);
  const deps = { ...h.deps, liveness, recordBackgroundUsage };

  liveness.step("child-b", { input: 700, output: 300 }, 0.5);
  await sweepDelegateJobs(deps);
  assert.equal(booked.length, 1);
  assert.deepEqual(booked[0], { workType: "cto-overnight", model: "anthropic/claude-opus-4", usage: 1000, usd: 0.5, inLedger: true });
  assert.deepEqual(h.jobs[0].budgetRecorded, { tokens: 1000, usd: 0.5 });

  liveness.step("child-b", { input: 300, output: 100 }, 0.2);
  await sweepDelegateJobs(deps);
  assert.equal(booked.length, 2, "only the new delta");
  assert.equal(booked[1].usage, 400);
  assert.ok(Math.abs(booked[1].usd - 0.2) < 1e-9);

  // "restart": a fresh engine over the SAME store, nothing new folded → nothing is booked again
  const after = { ...h.deps, liveness: budgetLiveness(h), recordBackgroundUsage };
  await sweepDelegateJobs(after);
  assert.equal(booked.length, 2, "the persisted cursor survives a restart: no double count");
});

test("overnight budget: the terminal transition books the rest once; a second finish books nothing", async () => {
  const job = budgetedJob({ jobProgress: { ...budgetedJob().jobProgress, usage: { tokens: 500, costUsd: 0.1, costPartial: false } }, budgetRecorded: { tokens: 300, usd: 0.06 } });
  const h = harness([job]);
  const booked = [];
  const liveness = budgetLiveness(h);
  liveness.step("child-b", { input: 150, output: 50 }, 0.05);
  const deps = { ...h.deps, liveness, recordBackgroundUsage: async (c) => { booked.push(c); }, clearProgress: async () => {} };
  await finishV2Job(job, "failed", "stopped", deps);
  assert.equal(booked.length, 1);
  // usage 500 + 200 folded = 700 tokens; cursor 300 → 400 booked. cost 0.15 − 0.06 = 0.09.
  assert.equal(booked[0].usage, 400);
  assert.ok(Math.abs(booked[0].usd - 0.09) < 1e-9);
  assert.equal(h.jobs[0].budgetRecorded.tokens, 700);
  const again = await finishV2Job(job, "failed", "again", deps);
  assert.equal(again.alreadyTerminal, true);
  assert.equal(booked.length, 1);
});

test("overnight budget: a partial cost is not booked as usd (the budget prices the tokens, cache-read weighted); a job without a budget work type is never booked", async () => {
  const partial = budgetedJob({ id: "jp", childSessionID: "child-p" });
  const plain = { ...runningObserverJob(), id: "jn", childSessionID: "child-n", startedAt: BUDGET_T0 - 1000 };
  const h = harness([partial, plain]);
  const booked = [];
  const liveness = budgetLiveness(h);
  liveness.step("child-p", { input: 900 }); // no cost on the record: partial
  liveness.observe({ type: "step", sessionId: "child-n", eventId: "z", tokens: { input: 900 }, cost: 1 });
  const deps = { ...h.deps, liveness, recordBackgroundUsage: async (c) => { booked.push(c); } };
  await sweepDelegateJobs(deps);
  assert.equal(booked.length, 1);
  assert.equal(booked[0].usd, undefined);
  const kinds = booked[0].usage;
  assert.equal(kinds.input + kinds.output + kinds.cacheRead + kinds.cacheWrite, 900, "the window side still counts every token");
  assert.ok(kinds.cacheRead > 0.8 * 900, "cache reads dominate the estimated split — not a bare 90/10 input/output");
  assert.deepEqual(h.jobs[0].budgetRecorded, { tokens: 900, usd: 0 }, "the usd cursor does not move for an unknown cost");
  assert.equal(h.jobs[1].budgetRecorded ?? null, null);
});

test("overnight budget: a known complete cost is booked as usd once; tokens never re-price it (no double count, cost 0 included)", async () => {
  const job = budgetedJob();
  const h = harness([job]);
  const booked = [];
  const liveness = budgetLiveness(h);
  const deps = { ...h.deps, liveness, recordBackgroundUsage: async (c) => { booked.push(c); } };
  liveness.step("child-b", { input: 500, cacheRead: 5000 }, 0); // a free step: cost 0, tokens still count against windows
  await sweepDelegateJobs(deps);
  assert.equal(booked.length, 1);
  assert.deepEqual([booked[0].usd, booked[0].usage], [0, 5500]);
  liveness.step("child-b", { input: 100 }, 0.3);
  await sweepDelegateJobs(deps);
  assert.equal(booked.length, 2);
  assert.ok(Math.abs(booked[1].usd - 0.3) < 1e-9, "only the new cost, not the whole first cost again");
  assert.equal(booked[1].usage, 100);
  assert.deepEqual(h.jobs[0].budgetRecorded.tokens, 5600);
});

test("overnight budget: the cursor advances only AFTER the record; a record that never lands leaves the delta for the next sweep", async () => {
  const job = budgetedJob();
  const h = harness([job]);
  const liveness = budgetLiveness(h);
  let seenCursorDuringRecord = "unset";
  const recordBackgroundUsage = async () => { seenCursorDuringRecord = h.jobs[0].budgetRecorded ?? null; };
  const deps = { ...h.deps, liveness, recordBackgroundUsage };
  liveness.step("child-b", { input: 70 }, 0.1);
  await sweepDelegateJobs(deps);
  assert.equal(seenCursorDuringRecord, null, "not advanced while the record is being made");
  assert.deepEqual(h.jobs[0].budgetRecorded, { tokens: 70, usd: 0.1 });

  liveness.step("child-b", { input: 30 }, 0.05);
  await sweepDelegateJobs({ ...deps, recordBackgroundUsage: async () => { throw new Error("budget not ready"); } });
  assert.deepEqual(h.jobs[0].budgetRecorded, { tokens: 70, usd: 0.1 }, "a failed record does not consume the delta");
  const booked = [];
  await sweepDelegateJobs({ ...deps, recordBackgroundUsage: async (c) => { booked.push(c); } });
  assert.equal(booked.length, 1);
  assert.equal(booked[0].usage, 30);
});

test("overnight budget: a job with no budget work type never touches the jobs store for booking", async () => {
  const plain = { ...runningObserverJob(), id: "jn2", childSessionID: "child-n2", startedAt: BUDGET_T0 - 1000 };
  const h = harness([plain]);
  const liveness = budgetLiveness(h);
  liveness.step("child-n2", { input: 5 }, 1);
  let loads = 0;
  const load = async () => { loads += 1; return h.deps.load(); };
  await sweepDelegateJobs({ ...h.deps, load, liveness, recordBackgroundUsage: async () => { throw new Error("must not be called"); } });
  const loadsWith = loads;
  loads = 0;
  const h2 = harness([{ ...plain, budgetWorkType: "cto-overnight" }]);
  const lv2 = budgetLiveness(h2);
  lv2.step("child-n2", { input: 5 }, 1);
  const load2 = async () => { loads += 1; return h2.deps.load(); };
  await sweepDelegateJobs({ ...h2.deps, load: load2, liveness: lv2, recordBackgroundUsage: async () => {} });
  assert.ok(loadsWith < loads, `an unbudgeted job loads the store less (${loadsWith} vs ${loads})`);
});

test("overnight budget: a failing record never breaks the sweep, and startJob stamps budgetWorkType + an empty cursor", async () => {
  const job = budgetedJob();
  const h = harness([job]);
  const liveness = budgetLiveness(h);
  liveness.step("child-b", { input: 10 });
  const deps = { ...h.deps, liveness, recordBackgroundUsage: async () => { throw new Error("down"); } };
  await sweepDelegateJobs(deps);
  assert.equal(h.jobs[0].status, "running");

  const s = startHarness("child_budget");
  const res = await startJobEngine({ actor: "cto", prompt: "p", parentSessionID: "parent", parentDirectory: "/repo", budgetWorkType: "cto-overnight" }, s.deps);
  assert.equal(res.ok, true);
  assert.equal(res.job.budgetWorkType, "cto-overnight");
  assert.equal(res.job.budgetRecorded, null);
});
