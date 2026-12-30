// Stage C1: `delegate` background jobs on the V2 engine (every job):
// create → move → window → send, undo on a definite refusal and NEVER on an unknown
// outcome, raw-outcome completion (interrupted → paused / stopped / failed), pause at
// a tool boundary, resume as a fresh child, the one N7 result per job through every
// route to a terminal state, and the races between them. Every opencode / tmux / git
// call is a fake over one in-memory world; nothing live.
import { DEFAULT_MAX_RUNNING_JOBS } from "../shared/jobLimit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { jobStoreFakes, listProjectsFake, windowFakes, sayAndFinish, timelineFakes, worldMaps } from "./fixtures/delegateWorldFakes.mjs";
import { createServer } from "node:http";
import { abortSession as ocAbortSession, _setApiBase } from "./opencode.mjs";
import { isMarkedInternal } from "./internalSessionMarker.mjs";
import { shellCapArmOf } from "./shellCapTrial.mjs";
import { sessionExclusion } from "./knowledge/sessionMap.mjs";
import {
  countsTowardCap,
  startJob,
  resumeJob,
  pauseJob,
  stopJob,
  finishV2Job,
  settleV2Job,
  observeEvent,
  reconcileV2Jobs,
  reconcileJobsOnBoot,
  retryPendingDeliveries,
  sweepDelegateJobs,
  buildCompletionText,
  createDelegateEngine,
  extendJob,
  stopOwnedJob,
  runningJobCount,
  continueJob,
  cutOffEnd,
  loadJobsStrict,
  ADMIT_STORE_ERROR,
  WORKTREE_AGENT_GRANTS,
  buildWorktreeAgentRuleset,
  normalizeJobRuleset,
  buildJobPrompt,
  buildReadOnlyAgentRuleset,
  buildArchitectRuleset,
  withResearchToolAllows,
  withGitToolAllows,
  SECRET_TOOLS,
  listJobs,
  CAP_ERROR,
  _resetLostRuns,
  LOST_RUN_MESSAGE,
} from "./delegate.mjs";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { readTaskMark } from "./worktreeLock.mjs";
import { createAgentsEngine, AGENTS_TMUX_SESSION } from "./agents.mjs";
import { agentProjectEngineDeps, makeAgentProjectFixture, projectRegistry, RONDA as RONDA_PROJECT } from "./fixtures/agentProjectFixture.mjs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { uploadRoot } from "../shared/paths.mjs";
import { createJobLiveness } from "./jobLiveness.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { jobRules, policyKey, normalizePolicy, effectivePolicy, taskPromptSection, taskFooter, CODE_OFF, POLICY_CHANGED, LEGACY_TASK, MANTA_FOLDER, SETTINGS_UNREADABLE } from "./autonomy.mjs";
import { buildResultSynthetic } from "./delegate.mjs";
import { MAX_ENTRIES_ERROR, projectPatterns, validateEntry } from "./projectActions.mjs";
import { createJobViews } from "./jobViews.mjs";
import { createNotesTrial } from "./knowledge/notesTrial.mjs";
import { memState } from "./knowledge/testHelpers.mjs";
import { buildRoutineRuleset } from "./routines.mjs";
import { decisionLines, decisionFromForm, DECISION_HEADER } from "./taskDecision.mjs";
import { P, runWorld } from "./work/runItemWorld.mjs";

/** The tracker's share of a box that sets no limit. */
const TRACKER_SHARE = DEFAULT_MAX_RUNNING_JOBS - 2;
const T0 = 1_700_000_000_000;
const PARENT = "ses_parent";
const REPO = "/repo";
const WT = "/wt/fix-the-bug";

const httpErr = (status, message = `opencode ${status}`) => Object.assign(new Error(message), { status });
const netErr = () => new Error("fetch failed");

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

// a job's ruleset as it is created now: the catch-all deny first, then the question tool granted under it (a question is captured, never left pending)
const QUESTION_ALLOW = { permission: "question", pattern: "*", action: "allow" };
// a job that may ask may also take its own card down
const WITHDRAW_ALLOW = { permission: "question_withdraw", pattern: "*", action: "allow" };
const askable = (rules) => [rules[0], QUESTION_ALLOW, WITHDRAW_ALLOW, ...rules.slice(1)];

function world({ jobs: seed = [], git = true } = {}) {
  const jobs = seed.map((j) => ({ ...j }));
  const calls = { create: [], move: [], send: [], window: [], kill: [], del: [], synth: [], abort: [], rmWorktree: [], addWorktree: [], stamp: [] };
  const log = []; // the order the network / tmux calls happened in
  const { sessions, active, inboxes, timelines, messages, windows } = worldMaps({ parent: PARENT, repo: REPO });
  const records = new Map(); // parent synthetic records, deduped by id like V2 does (U2)
  const fail = { create: null, move: null, send: null, window: null, synth: [], dirty: false, addWorktree: null };
  const state = { now: T0, nextWindow: 5, git, moveLag: 0, pendingMove: null, readPolls: 0 };
  const storeAt = (label) => log.push({ label, store: jobs.map((j) => ({ ...j })) });

  // V2 applies a move as an inbox item run by an execution of its own, so the child's
  // directory changes (and its first outcome appears) a little AFTER the 204.
  const applyMove = (sid, { poll = false } = {}) => {
    const pm = state.pendingMove;
    if (!pm || pm.sid !== sid) return;
    if (poll && pm.lag-- > 0) return;
    state.pendingMove = null;
    const s = sessions.get(sid);
    if (!s) return;
    s.directory = pm.directory;
    s.outcome = "succeeded";
    s.time = { ...(s.time ?? {}), idle: state.now };
    active.delete(sid);
    inboxes.set(sid, (inboxes.get(sid) ?? []).filter((i) => i.type !== "move"));
  };

  const deps = {
    configGet: async () => ({ defaultModel: { providerID: "anthropic", modelID: "claude-haiku-4-5" } }),
    getWindowOption: async () => "job", // seeded and launched holders model job ownership
    sleep: async () => {},
    ...jobStoreFakes({ jobs, state }),
    listProjects: listProjectsFake({ windows, cwd: REPO }),
    newWindow: async (i) => {
      calls.window.push(i);
      storeAt("window");
      if (fail.window) throw fail.window;
      const idx = state.nextWindow++;
      windows.push({ index: idx, opencodeSessionId: i.existingSessionId, paneCurrentPath: i.cwd });
      return { sessionId: i.existingSessionId ?? "ses_legacy_made", windowIndex: idx };
    },
    ...windowFakes({ calls, windows }),
    gitAddWorktree: async ({ cwd, name }) => {
      calls.addWorktree.push({ cwd, name });
      if (!state.git || fail.addWorktree) throw fail.addWorktree ?? new Error("not a git repository");
      return { path: `/wt/${name}`, branch: `job/${name}` };
    },
    gitRemoveWorktree: async (i) => {
      calls.rmWorktree.push(i);
      return fail.dirty ? { removed: false, reason: "dirty" } : { removed: true };
    },
    gitRun: async (args) => {
      // what the folder is to git: a repository with a commit (true), a repository with no commit ("unborn"), or none (false)
      if (args.includes("--verify") && state.git !== true) throw new Error(state.git === "unborn" ? "git exited 1: " : "git exited 128: fatal: not a git repository (or any of the parent directories): .git");
      if (args.includes("rev-parse")) return { stdout: "abc123\n" };
      if (args.includes("diff")) return { stdout: "a.txt\nb.txt\n" };
      if (args.includes("--contains")) return { stdout: "refs/heads/main\n" }; // some branch holds HEAD
      return { stdout: "" };
    },
    readSession: async (sid) => {
      state.readPolls++;
      applyMove(sid, { poll: true });
      const s = sessions.get(sid);
      return s ? { state: "found", session: structuredClone(s) } : { state: "missing" };
    },
    listActiveIds: async () => [...active],
    listChildSessions: async (sid) => [...sessions.values()].filter((s) => s.parentID === sid).map((s) => structuredClone(s)),
    ...timelineFakes({ timelines, inboxes }),
    createChildSession: async (input) => {
      calls.create.push(input);
      storeAt("create");
      if (fail.create) throw fail.create;
      // OpenCode V2 gives a child created WITHOUT `metadata` a copy of its parent's (probed on the pinned binary: a child of a session
      // stamped `manta.internal` reads back as internal); given metadata replaces it wholesale
      const metadata = input.metadata ?? sessions.get(input.parentID)?.metadata;
      sessions.set(input.id, { id: input.id, parentID: input.parentID, directory: REPO, agent: input.agent, permissions: input.permission, ...(metadata ? { metadata: structuredClone(metadata) } : {}) });
      return { id: input.id };
    },
    moveSession: async (sid, directory) => {
      calls.move.push({ sid, directory });
      storeAt("move");
      if (fail.move) throw fail.move;
      inboxes.set(sid, [...(inboxes.get(sid) ?? []), { id: `msg_move_${calls.move.length}`, type: "move", payload: { location: { directory } } }]);
      state.pendingMove = { sid, directory, lag: state.moveLag };
      if (state.moveLag === 0) applyMove(sid);
    },
    sendChildPrompt: async (input) => {
      calls.send.push(input);
      storeAt("send");
      if (fail.send) throw fail.send;
      state.sentAfterMoveApplied = state.pendingMove === null;
      timelines.set(input.sessionId, [...(timelines.get(input.sessionId) ?? []), { type: "user", id: input.messageID }]);
      active.add(input.sessionId);
      const s = sessions.get(input.sessionId);
      if (s) delete s.outcome; // a new execution is running
    },
    deleteSession: async (sid) => {
      calls.del.push(sid);
      sessions.delete(sid);
    },
    postSynthetic: async (sid, body) => {
      calls.synth.push({ sid, body });
      const mode = fail.synth.shift();
      if (mode === "refuse") throw httpErr(500);
      if (mode === "gone") throw httpErr(404);
      if (!records.has(body.id)) records.set(body.id, { sid, body }); // idempotent by id
      if (mode === "lost") throw netErr(); // admitted, response lost
    },
    listMessages: async (sid) => messages.get(sid) ?? [],
    clearProgress: async () => {},
    openCommandWindows: () => [],
    abortSession: async (sid) => {
      calls.abort.push(sid);
    },
    sessionExists: async (sid) => sessions.has(sid),
    oc: {},
  };
  return {
    deps,
    calls,
    log,
    sessions,
    active,
    inboxes,
    timelines,
    windows,
    records,
    fail,
    state,
    get jobs() {
      return jobs;
    },
    job: (id) => jobs.find((j) => j.id === id),
    ...sayAndFinish({ messages, sessions, active, state }),
    setMessages(sid, list) {
      messages.set(sid, list);
    },
  };
}

// every specialist task's ruleset ends with the four tracker tools any caller may use (file, read, suggest, and set to close what it filed or clear what it asked)
const TRACKER_SPECIALIST_ALLOWS = ["tracker_file", "tracker_read", "tracker_suggest", "tracker_set"].map((permission) => ({ permission, pattern: "*", action: "allow" }));
const input = (extra = {}) => ({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" },  prompt: "Fix the bug in the parser", name: "fix the bug", parentSessionID: PARENT, parentDirectory: REPO, ...extra });
const start = async (w, extra) => {
  const res = await startJob(input(extra), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.job.id;
};
// how many results the parent was told about this job: parent records
const results = (w) => ({ records: w.records.size });
const raw = (type, sid, extra = {}) => ({ type, data: { sessionID: sid, ...extra } });

// ---------------------------------------------------------------------------
// the launch (steps 1–5)
// ---------------------------------------------------------------------------

test("C1 startJob: registers FIRST, then create → move → window → send in order, on the child", async () => {
  const w = world();
  const id = await start(w, { permission: [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }] });
  const job = w.job(id);

  assert.deepEqual(w.log.map((l) => l.label), ["create", "move", "window", "send"], "network + tmux steps happen in the specified order");
  const atCreate = w.log[0].store;
  assert.equal(atCreate.length, 1, "the record exists BEFORE the child is created");
  assert.equal(atCreate[0].launchState, "creating");
  assert.match(atCreate[0].childSessionID, /^ses_[0-9a-f]{32}$/, "a client-minted child id");
  assert.match(atCreate[0].completionMessageId, /^msg_/, "the result id is minted up front");

  const c = w.calls.create[0];
  assert.equal(c.id, job.childSessionID);
  assert.equal(c.parentID, PARENT);
  assert.equal(c.title, job.name);
  assert.equal(c.directory, REPO, "created at the parent's location");
  assert.equal(c.agent, "build");
  assert.deepEqual(c.permission, askable(job.permission), "the preflight ruleset, catch-all deny first, the question tool granted under it (a job may ask; its question is captured)");
  assert.equal(c.permission[0].action, "deny");

  assert.deepEqual(w.calls.move, [{ sid: job.childSessionID, directory: WT }], "moved into the worktree");
  assert.equal(w.calls.window[0].existingSessionId, job.childSessionID, "the window is stamped with the child");
  assert.equal(w.calls.window[0].cwd, WT);
  assert.equal(w.calls.window[0].worktreePath, WT);
  assert.equal(w.calls.window[0].chatMode, true);
  assert.deepEqual(w.calls.stamp[0], ["proj", job.windowIndex, "job"]);

  assert.equal(w.calls.send.length, 1, "exactly one opening prompt");
  const s = w.calls.send[0];
  assert.equal(s.sessionId, job.childSessionID, "sent TO THE CHILD");
  assert.match(s.text, /Fix the bug in the parser/);
  assert.match(s.text, new RegExp(`isolated git worktree at ${WT}`));
  assert.equal(s.agent, "build");
  assert.match(s.messageID, /^msg_/, "a persisted message id: a retry after an unknown outcome admits once");
  const atSend = w.log[3].store[0];
  assert.equal(atSend.submittedAt, T0, "submittedAt is persisted BEFORE the send");
  assert.equal(atSend.launchState, "submitting");

  assert.equal(job.status, "running");
  assert.equal(job.launchState, "running");
  assert.equal(job.engine, "v2");
  assert.equal(job.completionOwner, "manta");
  assert.equal(job.attempt, 1);
  assert.equal(job.origin, "delegate");
  assert.equal(job.actor, "user");
  assert.equal(job.worktree, WT);
  assert.equal(job.branch, "job/fix-the-bug");
  assert.equal(job.baseSha, "abc123");
  assert.equal(job.executionDirectory, WT);
  assert.equal(job.tmuxSession, "proj");
});

// ---- the job's plain-language title (what Fleet, Needs you and the task cards show; `name` stays the branch / window slug) ----

const settle = async (check) => {
  for (let i = 0; i < 50 && !check(); i++) await new Promise((r) => setImmediate(r));
};

test("title: a caller-given title (a handoff's own) is stored as given and never regenerated", async () => {
  const w = world();
  let asked = 0;
  w.deps.generateTitle = async () => ((asked += 1), "Something else");
  const id = await start(w, { title: "Build the Fleet / Needs you redesign" });
  await settle(() => false);
  assert.equal(w.job(id).title, "Build the Fleet / Needs you redesign");
  assert.equal(w.job(id).titleSource, "given");
  assert.equal(asked, 0);
});

test("title: with none given the record has the first sentence of the request at once, then a generated one replaces it", async () => {
  const w = world();
  const seen = [];
  w.deps.generateTitle = async (a) => (seen.push(a), "Fix the parser bug.\n");
  const id = await start(w, { prompt: "You are fixing a bug in the parser. Read the spec first.", name: "you-are-fixing-a-bug" });
  assert.equal(w.job(id).title === "You are fixing a bug in the parser" || w.job(id).title === "Fix the parser bug", true, "never a slug, from the first moment");
  await settle(() => w.job(id).titleSource === "generated");
  assert.equal(w.job(id).title, "Fix the parser bug");
  assert.equal(w.job(id).titleSource, "generated");
  assert.equal(w.job(id).name, "you-are-fixing-a-bug", "the slug still names the branch and window");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sessionID, PARENT);
  assert.match(seen[0].text, /fixing a bug in the parser/);
});

test("title: when the one-shot fails or answers with nothing, the first sentence of the request stays — never a slug", async () => {
  for (const generate of [async () => { throw new Error("no model"); }, async () => "", async () => "fix-the-parser-bug"]) {
    const w = world();
    w.deps.generateTitle = generate;
    const id = await start(w, { prompt: "Fix the parser. Then the lexer.", name: "fix-the-parser" });
    await settle(() => false);
    assert.equal(w.job(id).title, "Fix the parser");
    assert.equal(w.job(id).titleSource, "fallback");
  }
});

test("title: an agent task is titled from the user's request, not from the dispatch prompt with its project brief", async () => {
  const w = world();
  let text = "";
  w.deps.generateTitle = async (a) => ((text = a.text), "");
  const id = await start(w, { prompt: "Audit the head tags.\n\n---\nYour brief for this project:\nlots of rules", request: "audit the head tags on the pricing page" });
  await settle(() => text !== "");
  assert.equal(text, "audit the head tags on the pricing page");
  assert.equal(w.job(id).title, "audit the head tags on the pricing page");
});

test("C1 startJob: the named model reaches the child's create AND the opening prompt", async () => {
  const w = world();
  const id = await start(w, { model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" } });
  assert.deepEqual(w.calls.create[0].model, { providerID: "anthropic", modelID: "claude-sonnet-5-5" });
  assert.deepEqual(w.calls.send[0].model, { providerID: "anthropic", modelID: "claude-sonnet-5-5" });
  assert.equal(w.job(id).requestedModel, "anthropic/claude-sonnet-5-5");
});

test("C1 startJob: a non-repository job (no worktree) is NOT moved", async () => {
  const w = world({ git: false });
  const id = await start(w);
  const job = w.job(id);
  assert.equal(job.worktree, null);
  assert.equal(job.executionDirectory, REPO);
  assert.deepEqual(w.calls.move, [], "created at the parent's directory already");
  assert.equal(w.calls.window[0].cwd, REPO);
  assert.equal(w.calls.window[0].worktreePath, undefined);
  assert.equal(w.calls.send.length, 1);
  assert.doesNotMatch(w.calls.send[0].text, /isolated git worktree/);
});

/** Fill every running place of `engine`: → the tasks' ids, and `launch(i, extra)` for the next one. */
async function fillBox(engine) {
  const launch = async (i, extra = {}) => {
    const res = await engine.startJob(input({ prompt: `task number ${i}`, name: `task ${i}`, queueIfFull: true, ...extra }));
    assert.equal(res.ok, true, JSON.stringify(res));
    return res;
  };
  const ids = [];
  for (let i = 0; i < DEFAULT_MAX_RUNNING_JOBS; i++) ids.push((await launch(i)).job.id);
  return { launch, ids };
}

// ---- agent jobs (agents phase 1): `agent`, `isolation`, `agentName`, `request` ----

const READ_ONLY_KEYS = ["read", "glob", "grep", "list", "webfetch", "websearch", "todowrite", "progress_report", "external_directory", "research_fetch", "research_read", "research_search", "research_library_find", "research_library_save", "knowledge_search", "knowledge_read", "question", "question_withdraw"];

test("agent job, isolation none: no worktree, no move, the agent reaches create AND send, a read-only ruleset, no commit advice", async () => {
  const w = world();
  const id = await start(w, {
    agent: "agent-scout",
    isolation: "none",
    agentDir: "/home/x/.manta/agents/scout",
    agentName: "Scout",
    request: "@scout what does the parser do?",
  });
  const job = w.job(id);
  assert.deepEqual(w.calls.addWorktree, [], "no worktree is even attempted");
  assert.deepEqual(w.calls.move, [], "created at the parent's folder, never moved");
  assert.equal(job.worktree, null);
  assert.equal(job.executionDirectory, REPO);
  assert.equal(w.calls.window[0].cwd, REPO);
  assert.equal(w.calls.window[0].worktreePath, undefined);
  assert.equal(w.calls.create[0].agent, "agent-scout");
  assert.equal(w.calls.send[0].agent, "agent-scout");
  assert.equal(job.agent, "agent-scout");
  assert.equal(job.agentName, "Scout");
  assert.equal(job.request, "@scout what does the parser do?");

  const rules = w.calls.create[0].permission;
  assert.deepEqual(rules[0], { permission: "*", pattern: "**", action: "deny" }, "deny by default, FIRST (last match wins)");
  assert.equal(hasQuestionDeny(rules), false);
  const allowed = rules.filter((r) => r.action === "allow").map((r) => r.permission);
  assert.deepEqual([...new Set(allowed)].sort(), [...READ_ONLY_KEYS].sort());
  assert.ok(!allowed.includes("bash") && !allowed.includes("edit"), "no bash, no edit");
  assert.ok(rules.some((r) => r.permission === "external_directory" && r.pattern === "/home/x/.manta/agents/scout/**" && r.action === "allow"));

  const text = w.calls.send[0].text;
  assert.doesNotMatch(text, /Commit your work/);
  assert.doesNotMatch(text, /isolated git worktree/);
  assert.match(text, /cannot edit files or run commands/);
  assert.match(text, /progress_report/);
});

test("agent job, isolation worktree: a repository with a commit gets a worktree, the agent and an editing ruleset; a worktree that can't be made refuses (nothing created)", async () => {
  const broken = world();
  broken.fail.addWorktree = new Error("fatal: '/wt/fix-the-bug' already exists");
  const res = await startJob(input({ agent: "agent-dev", isolation: "worktree" }), broken.deps);
  assert.equal(res.ok, false);
  assert.equal(res.code, "worktree_failed");
  assert.deepEqual([broken.calls.create, broken.calls.move, broken.calls.window, broken.calls.send].map((c) => c.length), [0, 0, 0, 0]);
  assert.equal(broken.jobs.length, 0);

  const w = world();
  const id = await start(w, { agent: "agent-dev", isolation: "worktree", agentName: "Dev", request: "fix it" });
  const job = w.job(id);
  assert.equal(job.worktree, WT);
  assert.equal(w.calls.create[0].agent, "agent-dev");
  assert.deepEqual(w.calls.move, [{ sid: job.childSessionID, directory: WT }]);
  const rules = w.calls.create[0].permission;
  assert.equal(rules[0].action, "deny");
  assert.ok(rules.some((r) => r.permission === "bash" && r.action === "allow"));
  assert.ok(rules.some((r) => r.permission === "edit" && r.action === "allow"));
  assert.ok(rules.some((r) => r.permission === "progress_report" && r.action === "allow"));
  assert.match(w.calls.send[0].text, /Commit your work as you go/);
  assert.match(w.calls.send[0].text, new RegExp(`isolated git worktree at ${WT}`));
});

test("agent job: a caller-supplied permission ruleset wins; plain jobs are unchanged (build agent, no agentName / request)", async () => {
  const w = world();
  const custom = [{ permission: "*", pattern: "**", action: "deny" }, { permission: "read", pattern: "**", action: "allow" }];
  await start(w, { agent: "agent-x", isolation: "none", permission: custom });
  assert.deepEqual(w.calls.create[0].permission, askable(custom));

  const plain = world();
  const id = await start(plain);
  const job = plain.job(id);
  assert.equal(job.agent, "build");
  assert.ok(!("agentName" in job) && !("request" in job));
  assert.match(plain.calls.send[0].text, /Commit your work as you go/);
});

test("agent job: agentName and request reach the client through listJobs", async () => {
  const w = world();
  await start(w, { agent: "agent-scout", isolation: "none", agentName: "Scout", request: "look into X" });
  const [row] = await listJobs({ sessionID: PARENT }, { load: w.deps.load, readAllProgress: async () => ({}) });
  assert.equal(row.agentName, "Scout");
  assert.equal(row.request, "look into X");
  assert.equal(row.agent, "agent-scout");
});

test("buildReadOnlyAgentRuleset: no agent folder grant without agentDir; the folder grant is a glob under it", () => {
  const bare = buildReadOnlyAgentRuleset({ home: "/h" });
  assert.ok(!bare.some((r) => r.permission === "external_directory" && r.pattern.includes("/.manta/")));
  assert.ok(bare.some((r) => r.permission === "external_directory" && r.pattern === "/h/.local/share/opencode/tool-output/*"));
  const withDir = buildReadOnlyAgentRuleset({ home: "/h", agentDir: "/h/.manta/agents/a/" });
  assert.deepEqual(withDir.at(-1), { permission: "external_directory", pattern: "/h/.manta/agents/a/**", action: "allow" });
});

test("an agent task may search and read shared knowledge, never write a note: read-only and worktree tasks alike", async () => {
  for (const isolation of ["none", "worktree"]) {
    const w = world();
    await start(w, { agent: "agent-scout", isolation, agentDir: "/home/x/.manta/agents/scout" });
    const rules = w.calls.create[0].permission;
    assert.deepEqual(rules[0], { permission: "*", pattern: "**", action: "deny" }, isolation);
    for (const t of ["knowledge_search", "knowledge_read"]) assert.equal(rules.findLast((r) => r.permission === t)?.action, "allow", `${isolation}: ${t}`);
    assert.ok(!rules.some((r) => r.permission === "knowledge_note" && r.action === "allow"), `${isolation}: knowledge_note`);
  }
});

/** A refused launch made no session, move, window or message and left no job record. */
function assertNothingCreated(w) {
  assert.deepEqual([w.calls.create, w.calls.move, w.calls.window, w.calls.send].map((c) => c.length), [0, 0, 0, 0]);
  assert.equal(w.jobs.length, 0);
}

test("C1 startJob: isolationRequired + a worktree failure refuses BEFORE anything is created", async () => {
  const w = world();
  w.fail.addWorktree = new Error("fatal: a branch named 'job/fix-the-bug' already exists");
  const res = await startJob(input({ isolationRequired: true }), w.deps);
  assert.equal(res.ok, false);
  assert.equal(res.code, "worktree_failed");
  assertNothingCreated(w);
});

test("C1 startJob: a forge/inbox style call without an actor is V2 too", async () => {
  const w = world();
  const res = await startJob(input({ link: { issue: { repoKey: "github.com/a/b", number: 4 } } }), w.deps);
  assert.equal(res.ok, true);
  assert.equal(res.job.engine, "v2");
  assert.deepEqual(res.job.link, { issue: { repoKey: "github.com/a/b", number: 4 } });
});

test("C1 startJob: the cap and the no-nesting rule refuse before anything is created (no worktree either)", async () => {
  const running = Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => ({ id: `cap${i}`, name: "x", parentSessionID: "ses_other", childSessionID: `ses_cap${i}`, status: "running", origin: "delegate" }));
  const w = world({ jobs: running });
  const capRes = await startJob(input(), w.deps);
  assert.equal(capRes.error, CAP_ERROR);
  const w2 = world({ jobs: [{ id: "n1", name: "n", parentSessionID: "ses_o", childSessionID: PARENT, status: "running", origin: "delegate" }] });
  const nest = await startJob(input(), w2.deps);
  assert.match(nest.error, /cannot start another background job/);
  for (const x of [w, w2]) {
    assert.equal(x.calls.addWorktree.length, 0);
    assert.equal(x.calls.create.length, 0);
  }
});

test("C1 startJob: concurrent starts never exceed the cap and never leak a worktree", async () => {
  const w = world();
  const N = DEFAULT_MAX_RUNNING_JOBS + 3;
  const out = await Promise.all(Array.from({ length: N }, (_, i) => startJob(input({ prompt: `job ${i}`, name: `job ${i}` }), w.deps)));
  assert.equal(out.filter((r) => r.ok).length, DEFAULT_MAX_RUNNING_JOBS);
  assert.equal(out.filter((r) => !r.ok && r.error === CAP_ERROR).length, N - DEFAULT_MAX_RUNNING_JOBS);
  assert.equal(w.calls.addWorktree.length, DEFAULT_MAX_RUNNING_JOBS, "refused starts made no worktree");
});

test("C1 startJob: a missing V2 dependency fails loudly instead of silently doing nothing", async () => {
  const w = world();
  delete w.deps.moveSession;
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /moveSession is missing/);
  assert.equal(w.calls.window.length, 0);
});

// ---------------------------------------------------------------------------
// undo on a DEFINITE refusal, at each failure point
// ---------------------------------------------------------------------------

const nothingLeft = (w) => {
  assert.equal(w.jobs.length, 0, "the record is deleted");
  assert.deepEqual(w.calls.rmWorktree.map((r) => r.path), [WT], "the worktree is removed (never forced)");
  assert.equal(w.calls.rmWorktree[0].force, false);
};

test("C1 undo: a definite refusal of the create → worktree + record removed; there is no child to delete", async () => {
  const w = world();
  w.fail.create = httpErr(400, "bad request");
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /bad request/);
  nothingLeft(w);
  assert.deepEqual(w.calls.del, [], "the child never existed");
  assert.equal(w.calls.window.length, 0);
  assert.equal(w.calls.send.length, 0);
});

test("C1 undo: a definite refusal of the move → child deleted, worktree + record removed, no window, nothing sent", async () => {
  const w = world();
  w.fail.move = httpErr(400, "outside the project");
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /could not move the session into its worktree/);
  nothingLeft(w);
  assert.equal(w.calls.del.length, 1);
  assert.equal(w.calls.del[0], w.calls.create[0].id);
  assert.equal(w.calls.window.length, 0);
  assert.equal(w.calls.send.length, 0);
});

test("C1 undo: the window failing → child deleted, worktree + record removed, nothing sent", async () => {
  const w = world();
  w.fail.window = new Error("tmux said no");
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /tmux said no/);
  nothingLeft(w);
  assert.deepEqual(w.calls.del, [w.calls.create[0].id]);
  assert.equal(w.calls.send.length, 0);
});

test("C1 undo: a definite refusal of the opening prompt → child deleted, window closed, worktree + record removed", async () => {
  const w = world();
  w.fail.send = httpErr(422, "model not found");
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /model not found/);
  nothingLeft(w);
  assert.deepEqual(w.calls.del, [w.calls.create[0].id]);
  assert.equal(w.calls.kill.length, 1, "the window was closed");
  assert.equal(w.windows.some((x) => x.opencodeSessionId === w.calls.create[0].id), false);
});

// A folder with nothing to make a checkout from — no repository, or a repository with no commit yet — is worked in directly.
for (const [what, git] of [["no repository", false], ["a repository with no commit", "unborn"]]) {
  test(`agent job, isolation worktree, in a folder with ${what}: it edits the folder itself with the grants it would get in its own checkout, and no worktree is made`, async () => {
    const plain = world({ git });
    const res = await startJob(input({ agent: "agent-dev", isolation: "worktree", agentName: "Dev", request: "fix it" }), plain.deps);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.job.worktree, null);
    assert.equal(res.job.branch, null);
    assert.equal(res.job.executionDirectory, REPO);
    assert.equal(res.job.isolation, "worktree", "still an editing task");
    assert.deepEqual(plain.calls.addWorktree, [], "git is not asked for a worktree (an unborn repository would be given an orphan one)");
    assert.deepEqual(plain.calls.move, [], "created in the folder already");
    assert.equal(plain.calls.window[0].cwd, REPO);

    const inRepo = world();
    const git1 = await startJob(input({ agent: "agent-dev", isolation: "worktree", agentName: "Dev", request: "fix it" }), inRepo.deps);
    assert.deepEqual(res.job.permission, git1.job.permission, "the same file-edit and shell grants as in its own checkout");
    assert.doesNotMatch(plain.calls.send[0].text, /git|commit|branch|worktree/i, "the prompt says nothing about git");
  });
}

test("agent job in a folder with no commit is recorded as started bare (its first commit will be its code version); one in a repository is not", async () => {
  const bare = world({ git: "unborn" });
  const res = await startJob(input({ agent: "agent-dev", isolation: "worktree", agentName: "Dev", request: "fix it" }), bare.deps);
  assert.equal(res.job.startedBare, true);
  const inRepo = world();
  assert.equal((await startJob(input({ agent: "agent-dev", isolation: "worktree", agentName: "Dev", request: "fix it" }), inRepo.deps)).job.startedBare, undefined);
});

test("agent job in a folder with no commit: a git answer that is no fact about the folder (a refusal) is not read as 'no repository' — the worktree is tried and its failure refuses", async () => {
  const w = world({ git: false });
  w.deps.gitRun = async () => {
    throw new Error("git exited 128: fatal: detected dubious ownership in repository at '/repo'");
  };
  const res = await startJob(input({ agent: "agent-dev", isolation: "worktree" }), w.deps);
  assert.equal(res.ok, false);
  assert.equal(res.code, "worktree_failed");
  assert.equal(w.calls.addWorktree.length, 1);
  assert.equal(w.jobs.length, 0, "nothing was started in the user's folder");
});

test("C1 undo: a refusal in a repo-less job removes no worktree (there is none)", async () => {
  const w = world({ git: false });
  w.fail.send = httpErr(400);
  await startJob(input(), w.deps);
  assert.equal(w.calls.rmWorktree.length, 0);
  assert.equal(w.jobs.length, 0);
});

// ---------------------------------------------------------------------------
// an UNKNOWN outcome is never rolled back
// ---------------------------------------------------------------------------

const keptEverything = (w, { child = true } = {}) => {
  assert.equal(w.jobs.length, 1, "the record is kept");
  assert.equal(w.jobs[0].launchState, "uncertain");
  assert.equal(w.jobs[0].status, "running");
  assert.deepEqual(w.calls.rmWorktree, [], "the worktree is kept");
  assert.deepEqual(w.calls.del, [], "no child is deleted");
  assert.deepEqual(w.calls.kill, [], "no window is closed");
  if (child) assert.ok(w.sessions.has(w.jobs[0].childSessionID));
};

for (const [label, mk] of [["a network error", netErr], ["a 5xx", () => httpErr(503)]]) {
  test(`C1 uncertain create (${label}): everything is kept, marked uncertain, nothing else is done`, async () => {
    const w = world();
    w.fail.create = mk();
    const res = await startJob(input(), w.deps);
    assert.equal(res.ok, true);
    assert.equal(res.uncertain, true);
    keptEverything(w, { child: false });
    assert.equal(w.calls.window.length + w.calls.send.length + w.calls.move.length, 0);
  });
}

test("C1 uncertain move: everything is kept; the launch does not go on without the move", async () => {
  const w = world();
  w.fail.move = netErr();
  const res = await startJob(input(), w.deps);
  assert.equal(res.uncertain, true);
  keptEverything(w);
  assert.equal(w.calls.window.length + w.calls.send.length, 0);
});

test("C1 uncertain opening prompt: record, child, worktree and window are all kept; submittedAt is never rewritten", async () => {
  const w = world();
  w.fail.send = netErr();
  const res = await startJob(input(), w.deps);
  assert.equal(res.uncertain, true);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.jobs[0].launchState, "uncertain");
  assert.equal(w.jobs[0].submittedAt, T0);
  assert.deepEqual(w.calls.rmWorktree.concat(w.calls.del, w.calls.kill), []);
  assert.equal(w.calls.send.length, 1);
  // …and the sweeps never re-send it, however many run
  await reconcileV2Jobs(w.deps);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.send.length, 1, "a prompt that may have been admitted is never sent twice");
  assert.equal(w.jobs[0].submittedAt, T0);
});

test("C1 uncertain opening prompt: admission evidence (the child ran) makes it running, and it completes normally", async () => {
  const w = world();
  w.fail.send = netErr();
  await startJob(input(), w.deps);
  const job = w.jobs[0];
  assert.equal(job.launchState, "uncertain");
  // admitted after all: the child holds the user message and is running
  w.timelines.set(job.childSessionID, [{ type: "user", id: "msg_late" }]);
  w.active.add(job.childSessionID);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(job.id).launchState, "running");
  w.say(job.childSessionID, "all done");
  w.finish(job.childSessionID, "succeeded", T0 + 5);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(job.id).status, "done");
  assert.equal(w.records.size, 1);
});

test("C1 uncertain create: when the child later provably exists, the reconcile finishes the launch — move, window, ONE send", async () => {
  const w = world();
  w.fail.create = netErr();
  await startJob(input(), w.deps);
  const job = w.jobs[0];
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.send.length, 0, "no child yet: nothing is sent, nothing rolled back");
  assert.equal(w.jobs.length, 1);
  // the create landed after all
  w.sessions.set(job.childSessionID, { id: job.childSessionID, parentID: PARENT, directory: REPO });
  await reconcileV2Jobs(w.deps);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.move.length, 1, "moved into the worktree");
  assert.equal(w.calls.window.length, 1);
  assert.equal(w.calls.send.length, 1, "exactly ONE opening prompt, however many reconciles");
  assert.equal(w.calls.send[0].sessionId, job.childSessionID);
  assert.equal(w.job(job.id).launchState, "running");
});

test("C1 reconcile: a move already queued in the child's inbox is not re-issued, and a pending move is not admission evidence", async () => {
  const w = world();
  // a launch that was cut off right after the move request: the state, by hand
  const jobId = "j1";
  w.jobs.push({
    id: jobId, name: "n", prompt: "p", parentSessionID: PARENT, parentDirectory: REPO, childSessionID: "ses_c1", tmuxSession: "proj", windowIndex: null,
    worktree: WT, branch: "b", baseSha: "x", origin: "delegate", actor: "user", status: "running", createdAt: T0, startedAt: T0, finishedAt: null,
    engine: "v2", completionOwner: "manta", attempt: 1, launchState: "uncertain", submittedAt: null, completionMessageId: "msg_c1", completionDelivery: null,
    agent: "build", executionDirectory: WT, launch: { text: "go", model: null, messageId: "msg_l1" },
  });
  w.sessions.set("ses_c1", { id: "ses_c1", parentID: PARENT, directory: REPO });
  w.inboxes.set("ses_c1", [{ id: "msg_m", type: "move", payload: { location: { directory: WT } } }]);
  w.state.pendingMove = { sid: "ses_c1", directory: WT, lag: 2 }; // lands after two polls
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.move.length, 0, "the move is already queued");
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.state.sentAfterMoveApplied, true, "…and the prompt waited for it to land");
  // a launch whose prompt outcome is unknown, with only the move item pending, has no admission evidence
  const w2 = world();
  w2.jobs.push({ ...w.jobs[0], launchState: "uncertain", submittedAt: T0, windowIndex: 5 });
  w2.sessions.set("ses_c1", { id: "ses_c1", parentID: PARENT, directory: REPO });
  w2.inboxes.set("ses_c1", [{ id: "msg_m", type: "move", payload: { location: { directory: WT } } }]);
  await reconcileV2Jobs(w2.deps);
  assert.equal(w2.job("j1").launchState, "uncertain", "a pending move proves nothing about the prompt");
});

test("C1 reconcile: a definite refusal found while finishing a reported-as-started launch ends the job failed, with its one result", async () => {
  const w = world();
  w.fail.create = netErr();
  await startJob(input(), w.deps);
  const job = w.jobs[0];
  w.sessions.set(job.childSessionID, { id: job.childSessionID, parentID: PARENT, directory: REPO });
  w.fail.send = httpErr(422, "no such model");
  await reconcileV2Jobs(w.deps);
  const done = w.job(job.id);
  assert.equal(done.status, "failed");
  assert.match(done.error, /could not start: .*no such model/);
  assert.equal(w.records.size, 1, "the caller was told it started, so it gets one result");
  assert.equal(done.completionDelivery, "delivered");
});

test("C1 stop mid-launch: a job ended while its window was being made never gets a prompt, and its child is taken back", async () => {
  const w = world();
  const newWindow = w.deps.newWindow;
  let stopped;
  w.deps.newWindow = async (i) => {
    const out = await newWindow(i);
    stopped = await stopJob(w.jobs[0].id, w.deps);
    return out;
  };
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, false);
  assert.equal(stopped.ok, true);
  assert.equal(w.calls.send.length, 0, "no prompt for a stopped job");
  assert.deepEqual(w.calls.del, [w.calls.create[0].id]);
  assert.equal(w.jobs[0].status, "stopped", "the record keeps the terminal state");
  assert.equal(w.records.size, 1);
});

// ---------------------------------------------------------------------------
// the move runs an execution of its own
// ---------------------------------------------------------------------------

test("C1 move: the opening prompt waits until the move has LANDED and its execution is over", async () => {
  const w = world();
  w.state.moveLag = 3; // the child's directory changes only after three polls
  const id = await start(w);
  assert.equal(w.state.sentAfterMoveApplied, true, "no prompt while the move was still pending");
  assert.ok(w.state.readPolls >= 3);
  assert.equal(w.job(id).launchState, "running");
  assert.deepEqual(w.log.map((l) => l.label), ["create", "move", "window", "send"]);
  assert.equal(w.sessions.get(w.job(id).childSessionID).directory, WT);
});

test("C1 move: a move that never lands in time is an UNKNOWN launch — kept, nothing sent, nothing rolled back", async () => {
  const w = world();
  w.state.moveLag = 10_000;
  w.deps.moveWait = { attempts: 4, intervalMs: 0 };
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, true);
  assert.equal(res.uncertain, true);
  keptEverything(w);
  assert.equal(w.calls.window.length + w.calls.send.length, 0, "no window and no prompt before the move landed");
});

test("C1 move: the move's own execution outcome is never read as the job finishing", async () => {
  // a job whose opening input has not been submitted yet, over a child whose move-applying
  // execution already `succeeded`: that outcome is not the job's
  for (const launchState of ["creating", "submitting", "uncertain"]) {
    const w = world();
    const id = await start(w);
    w.job(id).launchState = launchState;
    w.job(id).submittedAt = null;
    w.job(id).status = "running";
    const child = w.job(id).childSessionID;
    w.finish(child, "succeeded", T0 + 5); // the move's execution
    const res = await settleV2Job(w.job(id), w.deps);
    assert.equal(res.settled, false, launchState);
    assert.equal(res.reason, "unsent");
    assert.equal(w.job(id).status, "running");
    assert.equal(w.records.size, 0);
    await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", child));
    assert.equal(w.job(id).status, "running", "nor does the pump's raw event finish it");
  }
  // once submitted, the child's own outcome finishes it
  const w = world();
  const id = await start(w);
  w.say(w.job(id).childSessionID, "real work");
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 50);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", w.job(id).childSessionID));
  assert.equal(w.job(id).status, "done");
  assert.equal(w.job(id).result, "real work");
});

test("C1 completion: a fresh outcome on a child that never received the prompt (a late move execution) does not finish the job", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.timelines.set(child, []); // no user message on the child
  w.finish(child, "succeeded", T0 + 5);
  const res = await settleV2Job(w.job(id), w.deps);
  assert.equal(res.settled, false);
  assert.equal(res.reason, "no-input");
  assert.equal(w.job(id).status, "running");
  w.timelines.set(child, [{ type: "user", id: "msg_x" }]);
  assert.equal((await settleV2Job(w.job(id), w.deps)).settled, true);
  assert.equal(w.job(id).status, "done");
});

// ---------------------------------------------------------------------------
// completion from RAW outcomes; the single N7 result
// ---------------------------------------------------------------------------

test("C1 N7: a finished job posts exactly the spec'd body, queue + resume, under its persisted result id", async () => {
  const w = world();
  const id = await start(w);
  const job = w.job(id);
  w.say(job.childSessionID, "I fixed the parser.");
  w.finish(job.childSessionID, "succeeded", T0 + 10);
  const engine = createDelegateEngine(w.deps);
  await engine.observeRaw(raw("session.execution.succeeded", job.childSessionID));
  const done = w.job(id);
  assert.equal(done.status, "done");
  assert.equal(done.result, "I fixed the parser.");
  assert.equal(done.filesChanged, 2);
  assert.equal(done.completionDelivery, "delivered");

  assert.equal(w.calls.synth.length, 1);
  const { sid, body } = w.calls.synth[0];
  assert.equal(sid, PARENT);
  assert.deepEqual(body, {
    id: job.completionMessageId,
    text: buildCompletionText(done),
    description: "Fix the bug in the parser", // the card says it in plain words; the slug (job.name) is only the branch and window
    metadata: { source: "subagent", childID: job.childSessionID, agent: "build", state: "completed", manta: { jobId: id, name: "Fix the bug in the parser", model: "anthropic/claude-haiku-4-5" } },
    delivery: "queue",
    resume: true,
  });
  assert.match(body.text, /Branch: job\/fix-the-bug \(2 files changed\)/);
  assert.deepEqual(results(w), { records: 1 });
  // a worktree job is cleaned up like a legacy one: worktree and window removed
  assert.deepEqual(w.calls.rmWorktree.map((r) => r.path), [WT]);
  assert.equal(w.calls.kill.length, 1);
  assert.equal(w.job(id).cleanedUp, true);
});

test("C1 N7: a dirty worktree is kept (with its window and record), exactly like a legacy job", async () => {
  const w = world();
  const id = await start(w);
  w.fail.dirty = true;
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", w.job(id).childSessionID));
  assert.equal(w.job(id).status, "done");
  assert.equal(w.job(id).cleanedUp, false);
  assert.equal(w.calls.kill.length, 0, "the window stays with the dirty worktree");
});

test("C1 N7: a repo-less job closes its window but keeps its record, and the text has no branch lines", async () => {
  const w = world({ git: false });
  const id = await start(w);
  w.say(w.job(id).childSessionID, "ok");
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", w.job(id).childSessionID));
  assert.equal(w.calls.kill.length, 1, "the finished job's window is closed");
  assert.equal(w.job(id).status, "done", "the record stays");
  assert.doesNotMatch(w.calls.synth[0].body.text, /Branch:/);
});

test("C1 completion: failed → failed with the error; interrupted → failed 'interrupted'", async () => {
  const w = world();
  const a = await start(w, { name: "alpha", prompt: "Alpha: fix the parser" });
  const b = await start(w, { name: "beta", prompt: "Beta: fix the lexer" });
  const engine = createDelegateEngine(w.deps);
  w.finish(w.job(a).childSessionID, "failed");
  await engine.observeRaw(raw("session.execution.failed", w.job(a).childSessionID, { error: { message: "provider exploded" } }));
  assert.equal(w.job(a).status, "failed");
  assert.equal(w.job(a).error, "provider exploded");
  w.finish(w.job(b).childSessionID, "interrupted");
  await engine.observeRaw(raw("session.execution.interrupted", w.job(b).childSessionID));
  assert.equal(w.job(b).status, "failed");
  assert.equal(w.job(b).error, "interrupted");
  assert.deepEqual(results(w), { records: 2 });
  assert.equal(w.calls.synth.find((s) => s.body.metadata.childID === w.job(a).childSessionID).body.metadata.state, "failed");
});

test("C1 completion: interrupted with a stop requested → stopped (with its result), decided against the LIVE record", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  // a stop that is requested but whose terminal write has not landed: the flag is on the record
  w.job(id).stopRequested = true;
  w.finish(child, "interrupted");
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).status, "stopped");
  assert.equal(w.calls.synth[0].body.metadata.state, "cancelled");
  assert.equal(w.records.size, 1);
});

test("C1 completion: a duplicate / repeated raw outcome never reports twice", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.say(child, "done");
  w.finish(child, "succeeded", T0 + 1);
  const engine = createDelegateEngine(w.deps);
  await Promise.all([
    engine.observeRaw(raw("session.execution.succeeded", child)),
    engine.observeRaw(raw("session.execution.succeeded", child)),
    reconcileV2Jobs(w.deps),
    sweepDelegateJobs(w.deps),
  ]);
  await engine.sweep();
  assert.equal(w.records.size, 1);
  assert.equal(w.calls.synth.length, 1, "posted once, not retried while delivered");
});

test("C1 completion: the activity-poller / legacy adapter path cannot finish a V2 job (an idle that reads as success)", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  await observeEvent({ type: "session.status", properties: { sessionID: child, status: { type: "busy" } } }, w.deps);
  await observeEvent({ type: "session.idle", properties: { sessionID: child } }, w.deps);
  assert.equal(w.job(id).status, "running", "completion comes only from raw outcomes");
  assert.equal(w.records.size, 0);
});

// ---------------------------------------------------------------------------
// pause
// ---------------------------------------------------------------------------

const toolDone = (sid) => ({ type: "message.part.updated", properties: { sessionID: sid, part: { type: "tool", state: { status: "completed" } } } });
const toolRunning = (sid) => ({ type: "message.part.updated", properties: { sessionID: sid, part: { type: "tool", state: { status: "running" } } } });

test("C1 pause: interrupts at the next COMPLETED tool boundary (once), and the raw `interrupted` outcome parks the job — nothing is emitted", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  assert.equal((await pauseJob(id, w.deps)).ok, true);
  assert.equal(w.job(id).pauseRequested, true);
  assert.equal(w.job(id).status, "running");

  await observeEvent(toolRunning(child), w.deps);
  await observeEvent({ type: "message.part.updated", properties: { sessionID: child, part: { type: "text", text: "x" } } }, w.deps);
  assert.equal(w.calls.abort.length, 0, "not a completed tool part");
  await observeEvent(toolDone(child), w.deps);
  await observeEvent(toolDone(child), w.deps);
  assert.deepEqual(w.calls.abort, [child], "one interrupt, however many boundaries arrive before it lands");
  assert.equal(w.job(id).status, "running", "the interrupt alone does not park it");

  // the raw outcome of that interrupt
  w.finish(child, "interrupted", T0 + 3);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  const paused = w.job(id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.pauseRequested, false);
  assert.equal(paused.pausedAt, T0);
  assert.equal(paused.completionDelivery, null, "a paused attempt owes nothing");
  assert.deepEqual(results(w), { records: 0 });
  assert.equal(w.calls.rmWorktree.length, 0, "the worktree and window are KEPT");
  assert.equal(w.calls.kill.length, 0);
});

test("C1 pause: a boundary without a pause request does nothing; a failed interrupt is retried at the next boundary", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  await observeEvent(toolDone(child), w.deps);
  assert.equal(w.calls.abort.length, 0);
  await pauseJob(id, w.deps);
  let n = 0;
  w.deps.abortSession = async (sid) => {
    w.calls.abort.push(sid);
    if (++n === 1) throw netErr();
  };
  await observeEvent(toolDone(child), w.deps);
  await observeEvent(toolDone(child), w.deps);
  assert.equal(w.calls.abort.length, 2, "the first failed, so the next boundary tried again");
});

test("C1 pause: a paused job is never re-settled from its interrupted child, nor timed out as running", async () => {
  const w = world();
  const id = await start(w, { sweepAllowanceMs: 1000 });
  const child = w.job(id).childSessionID;
  await pauseJob(id, w.deps);
  w.finish(child, "interrupted", T0 + 1);
  const engine = createDelegateEngine(w.deps);
  await engine.observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).status, "paused");
  w.state.now = T0 + 60 * 60_000; // an hour later: far past the allowance
  await engine.sweep();
  await engine.reconcileV2();
  await engine.observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).status, "paused", "not failed 'interrupted', not 'timed out'");
  assert.deepEqual(results(w), { records: 0 });
});

test("C1 pause: refused for command runs and opencode-owned rows, as before", async () => {
  const w = world({
    jobs: [
      { id: "cmd1", status: "running", engine: "v2", origin: "command", completionOwner: "manta", childSessionID: "ses_a", parentSessionID: PARENT },
      { id: "own1", status: "running", engine: "v2", origin: "subagent", completionOwner: "opencode", childSessionID: "ses_b", parentSessionID: PARENT },
    ],
  });
  assert.equal((await pauseJob("cmd1", w.deps)).ok, false);
  assert.equal((await pauseJob("own1", w.deps)).ok, false);
});

// ---------------------------------------------------------------------------
// resume
// ---------------------------------------------------------------------------

async function pausedJob(w, extra) {
  const id = await start(w, extra);
  const child = w.job(id).childSessionID;
  await pauseJob(id, w.deps);
  w.finish(child, "interrupted", T0 + 3);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).status, "paused");
  return id;
}

test("C1 resume: a FRESH child the same way (create → move → window → send); attempt+1, jobId and result id unchanged, old window closed after", async () => {
  const w = world();
  const id = await pausedJob(w);
  const before = structuredClone(w.job(id));
  const oldWindow = before.windowIndex;
  w.calls.create.length = w.calls.move.length = w.calls.send.length = w.calls.window.length = 0;
  w.log.length = 0;

  const res = await resumeJob(id, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const job = w.job(id);
  assert.equal(job.id, id);
  assert.equal(job.attempt, 2);
  assert.notEqual(job.childSessionID, before.childSessionID, "childSessionID replaced");
  assert.equal(job.completionMessageId, before.completionMessageId, "the result id is minted once per JOB");
  assert.equal(job.worktree, WT, "the SAME worktree — never a new one");
  assert.equal(job.status, "running");
  assert.equal(job.launchState, "running");
  assert.equal(job.startedAt, T0, "a fresh timeout clock");
  assert.deepEqual(w.log.map((l) => l.label), ["create", "move", "window", "send"]);
  assert.equal(w.calls.create[0].id, job.childSessionID);
  assert.equal(w.calls.create[0].parentID, PARENT);
  assert.deepEqual(w.calls.move, [{ sid: job.childSessionID, directory: WT }]);
  assert.match(w.calls.send[0].text, /Recent commit history|Working tree status|Fix the bug/);
  assert.equal(w.calls.addWorktree.length, 1, "no second worktree");
  assert.equal(w.calls.kill.length, 1, "the old window goes once the new attempt runs");
  assert.equal(w.calls.kill[0].windowIndex, oldWindow);
  assert.equal(job.launch.restore, undefined, "the swap is complete");
  assert.deepEqual(w.calls.del, [], "the paused attempt's child is left alone");
});

// ---- the shell-output cap trial (token savings 6): the arm is fixed by the job's own session id, recorded on the job and stamped on its child ----

test("shell cap trial: a launched job records its arm (from its own session id) and its child session carries the same stamp", async () => {
  const w = world();
  for (let i = 0; i < 4; i++) {
    const id = await start(w, { name: `trial ${i}`, prompt: `trial job ${i}` });
    const job = w.job(id);
    assert.equal(job.shellCap, shellCapArmOf(job.childSessionID), "the record says the arm its own session id gives");
    assert.equal(job.shellCapTask, job.id, "a task's first round is its own key");
    assert.deepEqual(w.calls.create.at(-1).metadata, { manta: { shellCap: job.shellCap, shellCapTask: job.id, shellCapRound: job.id } }, "the child carries it, where the plugin reads it");
  }
});

test("shell cap trial: a resumed job keeps the arm its record has (it does not change with the fresh child's id); a job from before the trial gets no stamp", async () => {
  for (const arm of ["on", "off", undefined]) {
    const w = world();
    const id = await pausedJob(w);
    const expected = { manta: arm ? { shellCap: arm, shellCapTask: id, shellCapRound: id } : {} };
    if (arm) w.job(id).shellCap = arm;
    else delete w.job(id).shellCap;
    const res = await resumeJob(id, w.deps);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(w.calls.create.at(-1).metadata, expected, `record arm ${arm}`);
    assert.equal(w.job(id).shellCap, arm, "the record is unchanged");
  }
});

test("C1 resume: a job with no workspace of its own, whose chat was replaced, resumes in the replacement's workspace", async () => {
  const w = world();
  const id = await pausedJob(w);
  delete w.job(id).tmuxSession;
  w.deps.listProjects = async () => [{ tmuxSession: "successor", defaultCwd: "/elsewhere", windows: [{ index: 3, opencodeSessionId: "ses_successor", paneCurrentPath: "/elsewhere" }] }];
  w.deps.replacementChain = (sid) => (sid === PARENT ? [PARENT, "ses_successor"] : [sid]);
  const res = await resumeJob(id, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.job(id).tmuxSession, "successor");
  assert.equal(w.job(id).parentSessionID, PARENT);
});

test("C1 resume: the cap refuses a resume (retriable) and the job stays paused", async () => {
  const w = world();
  const id = await pausedJob(w);
  for (let i = 0; i < DEFAULT_MAX_RUNNING_JOBS; i++) w.jobs.push({ id: `r${i}`, status: "running", childSessionID: `ses_r${i}`, parentSessionID: "ses_o" });
  const res = await resumeJob(id, w.deps);
  assert.equal(res.ok, false);
  assert.equal(res.error, CAP_ERROR);
  assert.equal(res.retriable, true);
  assert.equal(w.job(id).status, "paused");
});

test("C1 resume: a definite refusal puts the job back as it was — paused, old child, old window, attempt unchanged", async () => {
  const w = world();
  const id = await pausedJob(w);
  const before = structuredClone(w.job(id));
  w.fail.create = httpErr(400, "nope");
  const res = await resumeJob(id, w.deps);
  assert.equal(res.ok, false);
  const after = w.job(id);
  assert.equal(after.status, "paused");
  assert.equal(after.childSessionID, before.childSessionID);
  assert.equal(after.attempt, 1);
  assert.equal(after.windowIndex, before.windowIndex);
  assert.equal(after.pausedAt, before.pausedAt);
  assert.equal(w.calls.kill.length, 0, "the paused attempt's window was never touched");
  assert.equal(w.records.size, 0, "a refused resume is not a result");
  // …and it can be resumed again
  w.fail.create = null;
  assert.equal((await resumeJob(id, w.deps)).ok, true);
  assert.equal(w.job(id).attempt, 2);
});

test("C1 resume: a send refused after the window exists closes THAT window and keeps the old one", async () => {
  const w = world();
  const id = await pausedJob(w);
  const before = structuredClone(w.job(id));
  w.fail.send = httpErr(422);
  await resumeJob(id, w.deps);
  assert.equal(w.job(id).status, "paused");
  assert.equal(w.calls.kill.length, 1);
  assert.notEqual(w.calls.kill[0].windowIndex, before.windowIndex, "the NEW window was closed, not the old one");
  assert.equal(w.calls.del.length, 1);
  assert.notEqual(w.calls.del[0], before.childSessionID);
});

test("C1 resume: an unknown outcome keeps the new attempt (running, uncertain) and never rolls back", async () => {
  const w = world();
  const id = await pausedJob(w);
  w.fail.send = netErr();
  const res = await resumeJob(id, w.deps);
  assert.equal(res.uncertain, true);
  assert.equal(w.job(id).status, "running");
  assert.equal(w.job(id).launchState, "uncertain");
  assert.equal(w.job(id).attempt, 2);
  assert.equal(w.calls.del.length, 0);
  assert.equal(w.calls.kill.length, 0, "the old window stays until the new attempt is known to run");
});

test("C1 resume: refused for jobs that aren't paused or whose lifecycle opencode owns", async () => {
  const w = world({ jobs: [{ id: "o1", status: "paused", engine: "v2", origin: "subagent", completionOwner: "opencode", childSessionID: "ses_o", parentSessionID: PARENT }] });
  const id = await start(w);
  assert.equal((await resumeJob(id, w.deps)).error, "job not paused");
  assert.equal((await resumeJob("o1", w.deps)).ok, false);
});

// ---------------------------------------------------------------------------
// exactly ONE result per job, through every route to a terminal state
// ---------------------------------------------------------------------------

const oneResult = (w, id, state) => {
  assert.deepEqual(results(w), { records: 1 }, "one parent record");
  const rec = [...w.records.values()][0];
  assert.equal(rec.body.id, w.job(id).completionMessageId);
  assert.equal(rec.body.metadata.state, state);
  assert.equal(rec.body.metadata.manta.jobId, id);
};

test("C1 exactly one result — done", async () => {
  const w = world();
  const id = await start(w);
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", w.job(id).childSessionID));
  oneResult(w, id, "completed");
});

test("C1 exactly one result — failed", async () => {
  const w = world();
  const id = await start(w);
  w.finish(w.job(id).childSessionID, "failed", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.failed", w.job(id).childSessionID, { error: { message: "boom" } }));
  oneResult(w, id, "failed");
});

test("C1 exactly one result — stopped (and a second stop is refused)", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  assert.equal((await stopJob(id, w.deps)).ok, true);
  assert.deepEqual(w.calls.abort, [child], "the running child is interrupted");
  // the interrupt's own raw outcome finds nothing left to do
  w.finish(child, "interrupted", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  oneResult(w, id, "cancelled");
  assert.equal(w.job(id).status, "stopped");
  assert.equal(w.job(id).error, "stopped by user");
  assert.equal((await stopJob(id, w.deps)).ok, false);
});

test("C1 exactly one result — timed out (the child is interrupted, a late outcome adds nothing)", async () => {
  const w = world();
  const id = await start(w, { sweepAllowanceMs: 60_000 });
  const child = w.job(id).childSessionID;
  w.state.now = T0 + 2 * 60_000;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "failed");
  assert.equal(w.job(id).error, "reached its time limit of 1 minute");
  assert.equal(w.job(id).endReason, "time-limit");
  assert.deepEqual(w.calls.abort, [child], "the timeout interrupts the child");
  oneResult(w, id, "failed");
  // the child's own late outcome, and further sweeps
  w.finish(child, "interrupted", T0 + 2 * 60_000);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  await sweepDelegateJobs(w.deps);
  oneResult(w, id, "failed");
});

test("C1 exactly one result — the default ceiling is 4 hours", async () => {
  const w = world();
  const id = await start(w);
  w.state.now = T0 + 31 * 60_000;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "running", "the old 30-minute timeout is gone");
  w.state.now = T0 + 4 * 60 * 60_000 + 60_000;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).error, "reached its time limit of 4 hours");
  oneResult(w, id, "failed");
});

test("C1 exactly one result — paused → resumed → done: the pause emits nothing, the end emits the job's single result", async () => {
  const w = world();
  const id = await pausedJob(w);
  assert.deepEqual(results(w), { records: 0 });
  await resumeJob(id, w.deps);
  assert.deepEqual(results(w), { records: 0 }, "a resume emits nothing either");
  const child2 = w.job(id).childSessionID;
  w.say(child2, "finished on attempt two");
  w.finish(child2, "succeeded", T0 + 9);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", child2));
  oneResult(w, id, "completed");
  assert.equal(w.job(id).attempt, 2);
  assert.equal(w.calls.synth[0].body.id, w.job(id).completionMessageId);
  assert.equal(w.calls.synth[0].body.metadata.childID, child2, "the result names the child that finished");
});

test("C1 exactly one result — paused → stopped emits a `stopped` result (nothing to interrupt)", async () => {
  const w = world();
  const id = await pausedJob(w);
  const aborts = w.calls.abort.length;
  assert.equal((await stopJob(id, w.deps)).ok, true);
  assert.equal(w.calls.abort.length, aborts, "a paused job has no turn to interrupt");
  oneResult(w, id, "cancelled");
  assert.equal(w.job(id).status, "stopped");
  assert.deepEqual(w.calls.rmWorktree.map((r) => r.path), [WT], "the parked worktree is cleaned up");
});

test("C1 exactly one result — a pause that outlives its 7 days is stopped WITH its result (a V2 job still owes one)", async () => {
  const w = world();
  const id = await pausedJob(w);
  w.state.now = T0 + 8 * 24 * 60 * 60_000;
  await sweepDelegateJobs(w.deps);
  oneResult(w, id, "cancelled");
  assert.equal(w.job(id).error, "paused for over 7 days, stopped");
});

// ---------------------------------------------------------------------------
// first terminal transition wins
// ---------------------------------------------------------------------------

test("C1 race: pause requested, then a stop → stopped; the interrupt's later outcome is a no-op", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  await pauseJob(id, w.deps);
  await observeEvent(toolDone(child), w.deps);
  await stopJob(id, w.deps);
  w.finish(child, "interrupted", T0 + 2);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).status, "stopped", "never parked after a stop");
  oneResult(w, id, "cancelled");
});

test("C1 race: completion beats a timeout, and a timeout beats a late completion — one terminal state, one result", async () => {
  const w = world();
  const id = await start(w, { sweepAllowanceMs: 60_000 });
  const child = w.job(id).childSessionID;
  w.say(child, "made it");
  w.finish(child, "succeeded", T0 + 1);
  w.state.now = T0 + 2 * 60_000;
  // the sweep reads its candidate list, THEN the completion lands, THEN the sweep acts
  const stale = structuredClone(w.job(id));
  await settleV2Job(w.job(id), w.deps);
  assert.equal(w.job(id).status, "done");
  const res = await finishV2Job(stale, "failed", "timed out after 2 minutes", w.deps);
  assert.equal(res.alreadyTerminal, true);
  assert.equal(w.job(id).status, "done");
  oneResult(w, id, "completed");

  const w2 = world();
  const id2 = await start(w2, { sweepAllowanceMs: 60_000 });
  w2.state.now = T0 + 2 * 60_000;
  await sweepDelegateJobs(w2.deps);
  w2.finish(w2.job(id2).childSessionID, "succeeded", T0 + 2 * 60_000);
  await settleV2Job(w2.job(id2), w2.deps);
  assert.equal(w2.job(id2).status, "failed");
  oneResult(w2, id2, "failed");
});

test("C1 race: a timeout sweep holding a stale `running` snapshot cannot time out a job that was paused meanwhile", async () => {
  const w = world();
  const id = await start(w, { sweepAllowanceMs: 1000 });
  const child = w.job(id).childSessionID;
  const stale = structuredClone(w.job(id));
  await pauseJob(id, w.deps);
  w.finish(child, "interrupted", T0 + 1);
  await settleV2Job(w.job(id), w.deps);
  assert.equal(w.job(id).status, "paused");
  const res = await finishV2Job(stale, "failed", "timed out after 0 minutes", w.deps);
  assert.equal(res.alreadyTerminal, true);
  assert.equal(w.job(id).status, "paused");
  assert.deepEqual(results(w), { records: 0 });
});

test("C1 race: a stop and a completion at once → exactly one result", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.say(child, "done");
  w.finish(child, "succeeded", T0 + 1);
  await Promise.all([stopJob(id, w.deps), settleV2Job(w.job(id), w.deps)]);
  assert.equal(w.records.size, 1);
  assert.match(w.job(id).status, /^(done|stopped)$/);
});

// ---------------------------------------------------------------------------
// N7 delivery: retry after a failed POST, after a boot mid-delivery
// ---------------------------------------------------------------------------

test("C1 N7 retry: a refused POST leaves the result pending; the retry posts the SAME id and there is one parent record", async () => {
  const w = world();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.fail.synth.push("refuse");
  w.finish(child, "succeeded", T0 + 1);
  await settleV2Job(w.job(id), w.deps);
  assert.equal(w.job(id).status, "done");
  assert.equal(w.job(id).completionDelivery, "pending", "terminal AND pending in the same write");
  assert.equal(w.records.size, 0);
  assert.equal(await retryPendingDeliveries(w.deps), 1);
  assert.equal(w.job(id).completionDelivery, "delivered");
  assert.equal(w.calls.synth.length, 2);
  assert.equal(w.calls.synth[0].body.id, w.calls.synth[1].body.id);
  assert.deepEqual(w.calls.synth[0].body, w.calls.synth[1].body, "a retry posts the same body");
  assert.equal(w.records.size, 1);
  await retryPendingDeliveries(w.deps);
  assert.equal(w.calls.synth.length, 2, "nothing more once delivered");
});

test("C1 N7 retry: a lost response (admitted, then the connection died) is retried and still ONE record", async () => {
  const w = world();
  const id = await start(w);
  w.fail.synth.push("lost");
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  await settleV2Job(w.job(id), w.deps);
  assert.equal(w.records.size, 1, "it WAS admitted");
  assert.equal(w.job(id).completionDelivery, "pending");
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).completionDelivery, "delivered");
  assert.equal(w.records.size, 1, "the explicit id made the retry harmless");
});

test("C1 N7 retry: after a boot mid-delivery (a terminal, pending record and a fresh process) → one parent record", async () => {
  const w = world();
  const id = await start(w);
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  w.fail.synth.push("lost");
  await settleV2Job(w.job(id), w.deps);
  // "reboot": a brand-new engine over the persisted store
  const engine = createDelegateEngine(w.deps);
  await engine.reconcileV2();
  await engine.reconcileV2();
  assert.equal(w.records.size, 1);
  assert.equal(w.job(id).completionDelivery, "delivered");
});

test("C1 N7: a parent that no longer exists (404) abandons the delivery once, never retried", async () => {
  const w = world();
  const id = await start(w);
  w.fail.synth.push("gone");
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  await settleV2Job(w.job(id), w.deps);
  assert.equal(w.job(id).completionDelivery, "abandoned");
  await retryPendingDeliveries(w.deps);
  assert.equal(w.calls.synth.length, 1);
});

test("C1: the activity poller leaves a launch that has no child yet alone", async () => {
  const w = world();
  w.fail.create = netErr();
  await startJob(input(), w.deps);
  let listed = 0;
  w.deps.listMessages = async () => {
    listed++;
    return [];
  };
  const { tickActivity } = await import("./delegate.mjs");
  await tickActivity(w.deps);
  assert.equal(listed, 0);
});

// ---------------------------------------------------------------------------
// Stage C2: a job whose parent has no tmux window, and the pre-C2 records a box can still hold are
// settled once, at boot.
// ---------------------------------------------------------------------------

const HEADLESS = "ses_headless";
const HEADLESS_HOME = "/home/headless";

// A world where the parent is a headless session: one that exists in opencode but has NO tmux window
// (so the workspace can only come from targetProject), and which sits in its own directory, not in the
// repository a worker is sent to.
function headlessWorld(opts) {
  const w = world(opts);
  w.sessions.set(HEADLESS, { id: HEADLESS, directory: HEADLESS_HOME, agent: "build" });
  w.projectReads = 0;
  const listProjects = w.deps.listProjects;
  w.deps.listProjects = async () => {
    w.projectReads++;
    return listProjects();
  };
  // like the real create: the child sits at its parent's location
  w.deps.createChildSession = async (i) => {
    w.calls.create.push(i);
    w.log.push({ label: "create", store: w.jobs.map((j) => ({ ...j })) });
    w.sessions.set(i.id, { id: i.id, parentID: i.parentID, directory: w.sessions.get(i.parentID)?.directory ?? REPO, agent: i.agent });
    return { id: i.id, directory: w.sessions.get(i.id).directory };
  };
  return w;
}

// A job dispatched into another project's repository from a headless parent.
const headlessInput = (extra = {}) => ({
  model: { providerID: "anthropic", modelID: "claude-haiku-4-5" },
  prompt: "Implement the parser change",
  name: "fix the bug",
  parentSessionID: HEADLESS,
  parentDirectory: REPO,
  targetProject: "proj",
  isolationRequired: true,
  actor: "agent",
  sweepAllowanceMs: 3_600_000,
  permission: [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }],
  ...extra,
});
const headlessStart = async (w, extra) => {
  const res = await startJob(headlessInput(extra), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.job.id;
};
test("C2 startJob: a job from a headless parent is a V2 child, with everything persisted", async () => {
  const w = headlessWorld();
  const id = await headlessStart(w);
  const job = w.job(id);
  assert.equal(job.engine, "v2");
  assert.equal(job.completionOwner, "manta");
  assert.equal(job.actor, "agent");
  assert.equal(job.origin, "delegate");
  assert.equal(job.sweepAllowanceMs, 3_600_000);
  assert.equal(job.tmuxSession, "proj", "the window goes where targetProject says");
  assert.equal(w.projectReads, 0, "a windowless parent is never looked up in tmux");
  assert.equal(job.parentSessionID, HEADLESS);
  assert.equal(job.worktree, WT);
  assert.equal(job.branch, "job/fix-the-bug");
  assert.equal(job.baseSha, "abc123");
  assert.deepEqual(job.permission, headlessInput().permission, "the preflight ruleset is kept for a resume");
  assert.equal(job.status, "running");
  assert.equal(job.launchState, "running");

  assert.equal(w.calls.create[0].parentID, HEADLESS);
  assert.deepEqual(w.calls.create[0].permission, askable(job.permission));
  assert.deepEqual(w.calls.move, [{ sid: job.childSessionID, directory: WT }], "moved from the parent's directory into the worktree");
  assert.equal(w.calls.window[0].sessionName, "proj");
  assert.equal(w.calls.window[0].existingSessionId, job.childSessionID);
  assert.equal(w.calls.send[0].sessionId, job.childSessionID);
});

test("C2 startJob: isolationRequired never falls back to the repository — the refusal creates nothing and leaves no record", async () => {
  const w = headlessWorld();
  w.fail.addWorktree = new Error("fatal: a branch named 'job/fix-the-bug' already exists");
  const res = await startJob(headlessInput(), w.deps);
  assert.equal(res.ok, false);
  assert.equal(res.code, "worktree_failed");
  assert.match(res.error, /refusing to fall back to the original repository directory/);
  assert.deepEqual([w.calls.create, w.calls.move, w.calls.window, w.calls.send].map((c) => c.length), [0, 0, 0, 0]);
  assert.equal(w.jobs.length, 0, "no job for the reconciler to adopt");
});

test("C2 startJob: the cap refuses with the exact CAP_ERROR", async () => {
  const running = Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => ({ id: `cap${i}`, name: "x", parentSessionID: "ses_other", childSessionID: `ses_cap${i}`, status: "running", origin: "delegate" }));
  const w = headlessWorld({ jobs: running });
  const res = await startJob(headlessInput(), w.deps);
  assert.equal(res.ok, false);
  assert.equal(res.error, CAP_ERROR);
  assert.equal(w.calls.addWorktree.length, 0);
});

test("C2 startJob: a child created away from the job's directory is moved there even with no worktree", async () => {
  const w = headlessWorld({ git: false });
  const res = await startJob(headlessInput({ isolationRequired: false }), w.deps);
  assert.equal(res.ok, true);
  assert.equal(res.job.worktree, null);
  assert.equal(res.job.executionDirectory, REPO);
  assert.deepEqual(w.calls.move, [{ sid: res.job.childSessionID, directory: REPO }], "the headless parent sits in its own directory");
});

test("C2 startJob: a child created AT the job's directory is not moved (a trailing slash is the same place)", async () => {
  const w = headlessWorld({ git: false });
  w.sessions.get(HEADLESS).directory = `${REPO}/`;
  const res = await startJob(headlessInput({ isolationRequired: false }), w.deps);
  assert.equal(res.ok, true);
  assert.deepEqual(w.calls.move, []);
});

test("C2 exactly one result — done (one N7 record, the worktree cleaned up, a repeated outcome adds nothing)", async () => {
  const w = headlessWorld();
  const id = await headlessStart(w);
  const child = w.job(id).childSessionID;
  w.say(child, "implemented");
  w.finish(child, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", child));
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", child));
  oneResult(w, id, "completed");
  assert.match([...w.records.values()][0].body.text, /implemented/);
  assert.deepEqual(w.calls.rmWorktree.map((r) => r.path), [WT], "a finished worker's clean worktree is cleaned up");
  await retryPendingDeliveries(w.deps);
  assert.equal(w.records.size, 1);
});

test("C2 exactly one result — failed", async () => {
  const w = headlessWorld();
  const id = await headlessStart(w);
  const child = w.job(id).childSessionID;
  w.finish(child, "failed", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.failed", child, { error: { message: "boom" } }));
  oneResult(w, id, "failed");
  assert.match([...w.records.values()][0].body.text, /Error: boom/);
});

test("C2 exactly one result — stopped (the cancel path: abort, one `stopped` result, a late outcome adds nothing)", async () => {
  const w = headlessWorld();
  const id = await headlessStart(w);
  const child = w.job(id).childSessionID;
  assert.equal((await stopJob(id, w.deps)).ok, true);
  assert.deepEqual(w.calls.abort, [child]);
  w.finish(child, "interrupted", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  oneResult(w, id, "cancelled");
  assert.equal(w.job(id).status, "stopped");
  assert.equal((await stopJob(id, w.deps)).ok, false);
  assert.equal(w.records.size, 1);
});

test("C2 exactly one result — timed out on the job's OWN allowance, the child interrupted", async () => {
  const w = headlessWorld();
  const id = await headlessStart(w, { sweepAllowanceMs: 90 * 60_000 });
  const child = w.job(id).childSessionID;
  w.state.now = T0 + 89 * 60_000;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "running", "the default ceiling does not apply");
  w.state.now = T0 + 91 * 60_000;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "failed");
  assert.equal(w.job(id).error, "reached its time limit of 1 hour 30 minutes");
  assert.deepEqual(w.calls.abort, [child]);
  w.finish(child, "interrupted", T0 + 92 * 60_000);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  await sweepDelegateJobs(w.deps);
  oneResult(w, id, "failed");
});

test("C2 exactly one result — paused → resumed → done: the pause and the resume emit nothing", async () => {
  const w = headlessWorld();
  const id = await headlessStart(w);
  const child = w.job(id).childSessionID;
  assert.equal((await pauseJob(id, w.deps)).ok, true);
  await observeEvent(toolDone(child), w.deps);
  w.finish(child, "interrupted", T0 + 3);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).status, "paused");
  assert.equal(w.records.size, 0, "a pause is not an outcome");

  const resumed = await resumeJob(id, w.deps);
  assert.equal(resumed.ok, true);
  assert.equal(w.job(id).attempt, 2);
  assert.equal(w.job(id).tmuxSession, "proj", "the persisted workspace is reused: the headless parent owns no window to look up");
  assert.equal(w.records.size, 0);
  const child2 = w.job(id).childSessionID;
  assert.notEqual(child2, child);
  assert.equal(w.calls.create[1].parentID, HEADLESS);
  assert.deepEqual(w.calls.create[1].permission, askable(headlessInput().permission), "the resumed child is scoped exactly like the first");
  w.say(child2, "finished on attempt two");
  w.finish(child2, "succeeded", T0 + 9);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", child2));
  oneResult(w, id, "completed");
});

test("C2 a job whose parent has its own window takes its workspace from that window", async () => {
  const w = headlessWorld();
  const id = await headlessStart(w, { parentSessionID: PARENT, targetProject: undefined, isolationRequired: false });
  assert.equal(w.job(id).actor, "agent");
  assert.equal(w.job(id).tmuxSession, "proj", "its workspace comes from the parent's own window");
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", w.job(id).childSessionID));
  oneResult(w, id, "completed");
});

test("C2 a pause flagged through the module's own pauseJob (the engine's default store access) parks a job at its next tool boundary", async () => {
  const w = headlessWorld();
  const id = await headlessStart(w, { parentSessionID: PARENT });
  const child = w.job(id).childSessionID;
  const { pauseJob: bare } = await import("./delegate.mjs");
  // the pause flags the job through the module's own pauseJob (no engine deps) …
  assert.equal((await bare(id, { load: w.deps.load, save: w.deps.save })).ok, true);
  // … and the pump's tool boundary does the interrupt
  await createDelegateEngine(w.deps).observeEvent(toolDone(child));
  w.finish(child, "interrupted", T0 + 2);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).status, "paused");
  assert.deepEqual(results(w), { records: 0 });
});

// The box's own store (no injected load / save): every look-up hands out the shared, frozen records (deep-frozen under the test
// runners), so an edit in place anywhere on these paths throws.
test("on the real store: queue start, pause at the next step, stop and continue work, and another writer's change is seen", async () => {
  const { loadJobs, saveJobs } = await import("./delegate.mjs");
  await saveJobs([]);
  const w = world();
  delete w.deps.load;
  delete w.deps.save;
  const engine = createDelegateEngine(w.deps);
  const record = async (id) => (await loadJobs()).find((j) => j.id === id);
  const { launch, ids } = await fillBox(engine);
  const queued = await launch(DEFAULT_MAX_RUNNING_JOBS);
  assert.equal(queued.queued, true);

  // pause at the next step: the slot it frees is the queue's
  const child = (await record(ids[0])).childSessionID;
  assert.equal((await engine.pauseJob(ids[0])).ok, true);
  await engine.observeEvent(toolDone(child));
  w.finish(child, "interrupted", T0 + 2);
  await engine.observeRaw(raw("session.execution.interrupted", child));
  assert.equal((await record(ids[0])).status, "paused");
  await engine.startQueued();
  assert.equal((await record(queued.job.id)).status, "running");

  assert.equal((await engine.stopJob(ids[1])).ok, true);
  assert.equal((await record(ids[1])).status, "stopped");

  const done = await record(ids[2]);
  w.say(done.childSessionID, "all done");
  w.finish(done.childSessionID, "succeeded", T0 + 3);
  await engine.observeRaw(raw("session.execution.succeeded", done.childSessionID));
  assert.equal((await record(ids[2])).status, "done");
  const next = await engine.continueJob(ids[2], { prompt: "next round", sessionID: PARENT });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal((await record(next.job.id)).status, "running");
  assert.equal((await record(ids[2])).supersededBy, next.job.id);

  await saveJobs((await loadJobs()).map((j) => (j.id === ids[3] ? { ...j, name: "renamed elsewhere" } : j)));
  assert.equal((await engine.getJob(ids[3])).name, "renamed elsewhere");
});

// ---- pre-C2 records, settled once at boot -----------------------------------

const legacyRecord = (extra = {}) => ({
  id: "leg00001", name: "old job", prompt: "do the old thing", model: "anthropic/claude-sonnet-5-5", requestedModel: null,
  parentSessionID: PARENT, parentDirectory: REPO, childSessionID: "ses_leg", tmuxSession: "proj", windowIndex: 3,
  worktree: WT, branch: "job/old", baseSha: "abc123", origin: "delegate", link: null, actor: "user", correlation: null, sweepAllowanceMs: null, permission: null,
  status: "running", activity: null, createdAt: T0, startedAt: T0, finishedAt: null, result: null, error: null, filesChanged: null,
  ...extra,
});
const legacyWorld = (jobs) => {
  const w = world({ jobs });
  for (const j of jobs) {
    w.sessions.set(j.childSessionID, { id: j.childSessionID, directory: j.worktree ?? REPO });
    w.windows.push({ index: j.windowIndex, opencodeSessionId: j.childSessionID, paneCurrentPath: j.worktree ?? REPO });
  }
  return w;
};

test("C2 boot: a legacy running job is failed \"interrupted by upgrade\", its child interrupted, and it reports its ONE result", async () => {
  const w = legacyWorld([legacyRecord()]);
  const res = await reconcileJobsOnBoot(w.deps);
  assert.deepEqual(res, { ok: true, reconciled: 1 });
  const job = w.job("leg00001");
  assert.equal(job.status, "failed");
  assert.equal(job.error, "interrupted by upgrade");
  assert.equal(job.engine, "v2");
  assert.equal(job.completionOwner, "manta");
  assert.deepEqual(w.calls.abort, ["ses_leg"]);
  assert.equal(w.records.size, 1, "one N7 result");
  const rec = [...w.records.values()][0];
  assert.equal(rec.sid, PARENT);
  assert.equal(rec.body.id, job.completionMessageId);
  assert.equal(rec.body.metadata.state, "failed");
  assert.match(rec.body.text, /interrupted by upgrade/);
  assert.equal(job.completionDelivery, "delivered");
  assert.deepEqual(w.calls.rmWorktree.map((r) => r.path), [WT], "its worktree is cleaned up like any finished job's");
  // a second boot, and the sweeper's own pass, add nothing
  assert.deepEqual(await reconcileJobsOnBoot(w.deps), { ok: true, reconciled: 0 });
  await sweepDelegateJobs(w.deps);
  assert.equal(w.records.size, 1);
});

test("C2 boot: the boot call and the sweeper's first tick overlapping settle a legacy job once", async () => {
  const w = legacyWorld([legacyRecord()]);
  await Promise.all([reconcileJobsOnBoot(w.deps), sweepDelegateJobs(w.deps), reconcileV2Jobs(w.deps)]);
  assert.equal(w.job("leg00001").status, "failed");
  assert.equal(w.job("leg00001").error, "interrupted by upgrade");
  assert.equal(w.records.size, 1);
});

test("C2 boot: a result that cannot be posted yet (opencode still starting) stays pending and is retried", async () => {
  const w = legacyWorld([legacyRecord()]);
  w.fail.synth.push("refuse");
  await reconcileJobsOnBoot(w.deps);
  assert.equal(w.job("leg00001").completionDelivery, "pending");
  assert.equal(w.records.size, 0);
  await retryPendingDeliveries(w.deps);
  assert.equal(w.job("leg00001").completionDelivery, "delivered");
  assert.equal(w.records.size, 1);
});

test("C2 boot: a legacy adopted subagent that was running fails with no result (opencode reports its own)", async () => {
  const w = legacyWorld([legacyRecord({ id: "sub00001", origin: "subagent", worktree: null, branch: null, baseSha: null, childSessionID: "ses_sub", windowIndex: 4 })]);
  await reconcileJobsOnBoot(w.deps);
  assert.equal(w.job("sub00001").status, "failed");
  assert.equal(w.job("sub00001").completionOwner, "opencode");
  assert.equal(w.records.size, 0);
});

test("C2 boot: a legacy PAUSED job is upgraded in place, still paused, and can be resumed on the V2 path", async () => {
  const w = legacyWorld([legacyRecord({ status: "paused", pausedAt: T0 + 5, pauseRequested: false })]);
  const res = await reconcileJobsOnBoot(w.deps);
  assert.deepEqual(res, { ok: true, reconciled: 1 });
  const job = w.job("leg00001");
  assert.equal(job.status, "paused");
  assert.equal(job.engine, "v2");
  assert.equal(job.completionOwner, "manta");
  assert.equal(job.attempt, 1);
  assert.match(job.completionMessageId, /^msg_/);
  assert.equal(job.executionDirectory, WT);
  assert.deepEqual(job.launch.model, { providerID: "anthropic", modelID: "claude-sonnet-5-5" });
  assert.equal(job.childSessionID, "ses_leg", "history is untouched");
  assert.equal(job.worktree, WT);
  assert.deepEqual(results(w), { records: 0 }, "an upgrade emits nothing");
  assert.deepEqual(w.calls.abort, []);

  const resumed = await resumeJob("leg00001", w.deps);
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  const after = w.job("leg00001");
  assert.equal(after.attempt, 2);
  assert.equal(after.status, "running");
  assert.notEqual(after.childSessionID, "ses_leg");
  assert.deepEqual(w.calls.create[0].model, { providerID: "anthropic", modelID: "claude-sonnet-5-5" });
  assert.deepEqual(w.calls.move, [{ sid: after.childSessionID, directory: WT }], "a fresh child in the SAME worktree");
  assert.equal(w.calls.addWorktree.length, 0, "never a new worktree");
  assert.deepEqual(w.calls.kill.map((k) => k.windowIndex), [3], "the old window goes once the new attempt runs");
  w.say(after.childSessionID, "done after the upgrade");
  w.finish(after.childSessionID, "succeeded", T0 + 9);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", after.childSessionID));
  assert.equal(w.records.size, 1, "the resumed job's one result");
  assert.equal([...w.records.values()][0].body.id, after.completionMessageId);
});

test("C2 boot: a legacy paused job without a worktree resumes in its parent's directory", async () => {
  const w = legacyWorld([legacyRecord({ status: "paused", pausedAt: T0 + 5, worktree: null, branch: null, baseSha: null, model: null, requestedModel: null })]);
  await reconcileJobsOnBoot(w.deps);
  assert.equal(w.job("leg00001").executionDirectory, REPO);
  assert.equal(w.job("leg00001").launch.model, null);
  assert.equal((await resumeJob("leg00001", w.deps)).ok, true);
  assert.deepEqual(w.calls.move, []);
});

test("C2 boot: finished legacy records and V2 records are left exactly as they are", async () => {
  const done = legacyRecord({ id: "old00001", status: "done", finishedAt: T0 + 1, childSessionID: "ses_o1", windowIndex: 6 });
  const v2 = { ...legacyRecord({ id: "new00001", childSessionID: "ses_n1", windowIndex: 7 }), engine: "v2", completionOwner: "manta", attempt: 1, launchState: "running", submittedAt: T0, completionMessageId: "msg_x", completionDelivery: null };
  const w = legacyWorld([done, v2]);
  const before = structuredClone(w.jobs);
  assert.deepEqual(await reconcileJobsOnBoot(w.deps), { ok: true, reconciled: 0 });
  assert.deepEqual(w.jobs, before);
  assert.deepEqual(w.calls.abort, []);
});

// ---------------------------------------------------------------------------
// Liveness, ceiling, progress (spec 2026-11-14)
// ---------------------------------------------------------------------------

const MIN = 60_000;
const HOUR = 60 * MIN;

/** A world whose engine state (liveness + views) the module-level sweep reads. `engine.observeActivity` feeds it. */
function liveWorld(opts) {
  const w = world(opts);
  w.published = [];
  w.deps.publish = (e) => w.published.push(e);
  w.deps.liveness = createJobLiveness({ now: () => w.state.now });
  w.deps.jobViews = createJobViews({ now: () => w.state.now, epoch: 5, liveness: w.deps.liveness, publish: (e) => w.published.push(e), load: w.deps.load });
  w.deps.listTailMessages = async () => [];
  // (created on first use, so a test's own dep overrides are in the engine's copy of the deps)
  let engine = null;
  Object.defineProperty(w, "engine", { get: () => (engine ??= createDelegateEngine(w.deps)) });
  w.tap = (type, minutesAfterStart, extra = {}) => {
    const job = w.jobs.find((j) => j.status === "running");
    w.engine.observeActivity({ type, sessionId: job.childSessionID, at: T0 + minutesAfterStart * MIN, ...extra });
  };
  w.rebuilt = (id) => w.deps.liveness.applyReconstruction(id, w.deps.liveness.get(id).generation, {});
  return w;
}

test("liveness: a launched job is born with the ceiling, extension and progress fields; its child may ask a question (it is captured)", async () => {
  const w = liveWorld();
  const id = await start(w);
  const j = w.job(id);
  assert.equal(j.ceilingMs, 4 * HOUR);
  assert.equal(j.baseCeilingMs, 4 * HOUR);
  assert.deepEqual(j.extensions, []);
  assert.equal(j.endReason, null);
  assert.equal(j.endedBlocked, false);
  assert.equal(j.jobProgress.planRevision, 0);
  assert.deepEqual(j.jobProgress.usage, { tokens: 0, costUsd: null, costPartial: false });
  assert.equal(w.calls.create[0].permission.some((r) => r.permission === "question" && r.action === "deny"), false, "a job may ask: its question is captured, never left pending (FR-7)");
  assert.match(j.launch.text, /Time: this job is stopped after 4 hours of work \(and earlier if it makes no\nprogress for 15 minutes\)\. Commit your work as you go so nothing is lost if it\nis stopped\./);
  assert.ok(j.launch.text.includes("use the question tool. It returns at once"));
  assert.ok(w.deps.liveness.ownsSession(j.childSessionID), "the backstop knows the job's session from the start");
});

test("liveness: maxDurationMinutes sets the ceiling (and the prompt's wording); an invalid one refuses the job; a sweep allowance is a ceiling too", async () => {
  const w = liveWorld();
  const id = await start(w, { maxDurationMinutes: 150 });
  assert.equal(w.job(id).ceilingMs, 150 * MIN);
  assert.match(w.job(id).launch.text, /stopped after 2 hours 30 minutes of work/);
  for (const bad of [9, 721, 30.5]) {
    const res = await startJob(input({ maxDurationMinutes: bad }), w.deps);
    assert.deepEqual(res, { ok: false, error: "maxDurationMinutes must be an integer between 10 and 720" });
  }
  assert.equal(w.jobs.length, 1, "nothing was started for the invalid ones");
  const w2 = liveWorld();
  const id2 = await start(w2, { sweepAllowanceMs: 90 * MIN });
  assert.equal(w2.job(id2).ceilingMs, 90 * MIN);
});

test("stall: 16 minutes of silence ends a launched job — failed / stalled with the last headline, ONE result, the child interrupted", async () => {
  const w = liveWorld();
  const id = await start(w, { name: "fix the bug" });
  const child = w.job(id).childSessionID;
  w.rebuilt(id);
  w.tap("content", 1);
  w.state.now = T0 + 16 * MIN;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "running", "15 minutes after the last record is not yet stalled");
  w.state.now = T0 + 17 * MIN;
  await sweepDelegateJobs(w.deps);
  const j = w.job(id);
  assert.equal(j.status, "failed");
  assert.equal(j.endReason, "stalled");
  assert.equal(j.error, "stalled — no progress for 15 minutes");
  assert.deepEqual(w.calls.abort, [child]);
  oneResult(w, id, "failed");
  assert.match(w.calls.synth[0].body.text, /^Reason: stalled — no progress for 15 minutes$/m);
  assert.equal(w.deps.liveness.get(id), null, "the live picture is gone with the run");
});

test("stall: a job that keeps producing records stays alive; a model label becomes the stall's `last:` text", async () => {
  const w = liveWorld();
  const id = await start(w);
  w.rebuilt(id);
  for (let m = 5; m <= 60; m += 5) w.tap("content", m);
  w.state.now = T0 + 70 * MIN;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "running");
  await w.engine.reportJobProgress({ sessionID: w.job(id).childSessionID, input: { label: "running the parser tests" }, record: { state: "working" } });
  w.state.now = T0 + 90 * MIN;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).error, "stalled — no progress for 15 minutes (last: running the parser tests)");
});

test("stall: after a restart (live state not rebuilt) a job is never judged; the sweep rebuilds it from reads, then the rules apply", async () => {
  const w = liveWorld();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.deps.liveness.resetAll(w.jobs); // a boot / reconnect
  w.state.now = T0 + 40 * MIN;
  let reads = 0;
  w.deps.listTailMessages = async (sid) => {
    reads++;
    return [{ info: { role: "assistant" }, parts: [{ type: "tool", tool: "bash", callID: "toolu_1", state: { status: "running", input: { command: "make all\nmore", timeout: 3_600_000 }, time: { start: T0 + 30 * MIN } } }] }];
  };
  w.state.now = T0 + 41 * MIN;
  await sweepDelegateJobs(w.deps);
  assert.ok(reads >= 1);
  const live = w.deps.liveness.get(id);
  assert.ok(live.reconstructedAt != null);
  assert.equal(live.tools.get("toolu_1").target, "make all");
  assert.equal(live.tools.get("toolu_1").startedAt, T0 + 30 * MIN, "the transcript's start time");
  assert.equal(w.job(id).status, "running", "its shell is within its own timeout");
  w.state.now = T0 + 30 * MIN + 66 * MIN; // past start + timeout + 5 min
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "failed");
  assert.equal(w.job(id).error, 'stalled — "make all" ran past its own timeout');
  assert.deepEqual(w.calls.abort, [child]);
});

test("stall: a failed reconstruction read is retried next sweep and never ends the job meanwhile", async () => {
  const w = liveWorld();
  const id = await start(w);
  w.state.now = T0 + 100 * MIN;
  w.deps.liveness.resetAll(w.jobs); // a reconnect: the stall clock starts from here
  w.deps.listTailMessages = async () => {
    throw netErr();
  };
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "running");
  assert.equal(w.deps.liveness.get(id).reconstructedAt, null);
  w.deps.listTailMessages = async () => [];
  w.state.now = T0 + 101 * MIN;
  await sweepDelegateJobs(w.deps);
  assert.ok(w.deps.liveness.get(id).reconstructedAt != null);
  assert.equal(w.job(id).status, "running");
});

test("stall: a job with a handoff pending is not judged under it; once the handoff is gone it is", async () => {
  const w = liveWorld();
  const id = await start(w);
  w.rebuilt(id);
  w.state.now = T0 + 40 * MIN;
  w.deps.deferSettlement = () => true;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "running", "handoff pending");
  w.deps.deferSettlement = () => false;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "failed");
});

test("ceiling: a job that keeps working runs for hours and is ended at its 4 hour ceiling with time-limit", async () => {
  const w = liveWorld();
  const id = await start(w);
  w.rebuilt(id);
  for (let m = 2; m <= 180; m += 2) w.tap("content", m);
  w.state.now = T0 + 3 * HOUR;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "running");
  w.tap("content", 241);
  w.state.now = T0 + 4 * HOUR + MIN;
  await sweepDelegateJobs(w.deps);
  const j = w.job(id);
  assert.equal(j.status, "failed");
  assert.equal(j.endReason, "time-limit");
  assert.equal(j.error, "reached its time limit of 4 hours");
  oneResult(w, id, "failed");
});

test("ceiling: the guard re-checks the LIVE record under the lock — a snapshot taken before an extension can't end the job", async () => {
  const w = liveWorld();
  const id = await start(w);
  const snapshot = structuredClone(w.job(id));
  const ceiling = snapshot.ceilingMs;
  w.state.now = T0 + 4 * HOUR + MIN;
  w.tap("content", 4 * 60); // (still working: only the ceiling is in question)
  const ext = await extendJob(id, { minutes: 30, reason: "almost there", sessionID: PARENT }, w.deps);
  assert.equal(ext.ok, true);
  const res = await finishV2Job(snapshot, "failed", "reached its time limit of 4 hours", w.deps, {
    endReason: "time-limit",
    onlyIf: (live) => live.status === "running" && live.ceilingMs === ceiling && w.state.now - live.startedAt > live.ceilingMs,
  });
  assert.deepEqual(res, { ok: true, skipped: "guard" });
  assert.equal(w.job(id).status, "running");
  assert.equal(results(w).records, 0);
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "running", "the extended ceiling now covers it");
});

test("extend: the A7 checks, in order, and the success shape (30 minutes is +1 800 000 ms)", async () => {
  const w = liveWorld();
  const id = await start(w);
  w.deps.replacementChain = (sid) => (sid === PARENT ? [PARENT, "ses_successor"] : [sid]);
  const ask = (over = {}) => extendJob(id, { minutes: 30, reason: "needs more", sessionID: PARENT, ...over }, w.deps);
  assert.equal((await extendJob("nope0000", { minutes: 30, reason: "x", sessionID: PARENT }, w.deps)).status, 404);
  assert.deepEqual(await ask({ sessionID: "ses_stranger" }), { ok: false, status: 403, error: "that job belongs to another session" });
  assert.equal((await ask({ minutes: 14 })).status, 400);
  assert.equal((await ask({ minutes: 481 })).status, 400);
  assert.equal((await ask({ minutes: 20.5 })).status, 400);
  assert.equal((await ask({ reason: "   " })).status, 400);
  assert.equal((await ask({ reason: "x".repeat(201) })).status, 400);
  const ok = await ask();
  assert.deepEqual(ok, { ok: true, job: { id, name: w.job(id).name, ceilingMs: 4 * HOUR + 1_800_000, startedAt: T0 } });
  assert.equal(w.job(id).extensions.length, 1);
  assert.equal(w.job(id).extensions[0].reason, "needs more");
  assert.equal(w.published.at(-1).payload.view.ceilingAt, T0 + 4 * HOUR + 1_800_000, "published with the new ceiling");
  assert.equal((await ask({ sessionID: "ses_successor" })).ok, true, "a session of the handoff chain may extend");
  for (let i = 0; i < 3; i++) await ask({ minutes: 480 }).then((r) => assert.ok(r.ok === true || r.status === 409));
  assert.equal((await ask({ minutes: 480 })).status, 409, "12 hours at most");
  assert.ok(w.job(id).ceilingMs <= 12 * HOUR);
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", w.job(id).childSessionID));
  assert.equal((await ask()).status, 409, "a finished job can't be extended");
  const oc = liveWorld({ jobs: [{ id: "aaaa1111", status: "running", childSessionID: "ses_oc", parentSessionID: PARENT, origin: "subagent", completionOwner: "opencode", startedAt: T0 }] });
  assert.equal((await extendJob("aaaa1111", { minutes: 30, reason: "x", sessionID: PARENT }, oc.deps)).status, 409, "opencode-owned jobs have no limit to extend");
});

test("extend: the engine's own tool route returns the same refusals", async () => {
  const w = liveWorld();
  const id = await start(w);
  assert.equal((await w.engine.extendJob(id, { minutes: 30, reason: "r", sessionID: "ses_other" })).status, 403);
  assert.equal((await w.engine.extendJob(id, { minutes: 30, reason: "r", sessionID: PARENT })).ok, true);
});

// ---- stopping a job by the session that started it (same ownership rule as extend) ----

test("stopOwnedJob: the starter stops its running job — child interrupted, record stopped, slot freed, one result, work with uncommitted changes kept", async () => {
  const w = liveWorld();
  w.fail.dirty = true; // uncommitted work: stopJob's clean-up never forces a removal
  const id = await start(w);
  const child = w.job(id).childSessionID;
  assert.equal(await runningJobCount(w.deps), 1);
  assert.deepEqual(await stopOwnedJob(id, { sessionID: PARENT }, w.deps), { ok: true });
  assert.deepEqual(w.calls.abort, [child], "the running child is interrupted");
  assert.equal(w.job(id).status, "stopped");
  assert.equal(w.job(id).error, "stopped by user");
  assert.equal(await runningJobCount(w.deps), 0, "the background slot is free again");
  oneResult(w, id, "cancelled");
  assert.deepEqual(w.calls.rmWorktree, [{ path: WT, force: false, keepUnreferenced: true }], "removal is asked for without force, and refused for uncommitted work");
  assert.equal(w.calls.kill.length, 0, "the window stays with the kept worktree");
  assert.equal(w.job(id).worktree, WT);
});

test("stopOwnedJob: another chat's job is refused and nothing is touched", async () => {
  const w = liveWorld();
  const id = await start(w);
  for (const sessionID of ["ses_stranger", "", undefined]) {
    assert.deepEqual(await stopOwnedJob(id, { sessionID }, w.deps), { ok: false, status: 403, error: "that job belongs to another session" });
  }
  assert.equal(w.job(id).status, "running");
  assert.deepEqual(w.calls.abort, []);
  assert.deepEqual(results(w), { records: 0 });
});

test("stopOwnedJob: a session of the starter's handoff chain may stop its predecessor's job", async () => {
  const w = liveWorld();
  const id = await start(w);
  w.deps.replacementChain = (sid) => (sid === PARENT ? [PARENT, "ses_successor"] : [sid]);
  assert.equal((await stopOwnedJob(id, { sessionID: "ses_successor" }, w.deps)).ok, true);
  assert.equal(w.job(id).status, "stopped");
});

test("stopOwnedJob: an unknown job is 404; a finished one is a clear 409 'not running' and is left as it ended", async () => {
  const w = liveWorld();
  const id = await start(w);
  assert.deepEqual(await stopOwnedJob("nope0000", { sessionID: PARENT }, w.deps), { ok: false, status: 404, error: "that background job no longer exists" });
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", w.job(id).childSessionID));
  assert.equal(w.job(id).status, "done");
  assert.deepEqual(await stopOwnedJob(id, { sessionID: PARENT }, w.deps), { ok: false, status: 409, error: "that job is not running (done)" });
  assert.equal(w.job(id).status, "done");
  assert.deepEqual(w.calls.abort, []);
});

test("stopOwnedJob: stopping twice is harmless — the second answers 'not running (stopped)', also through a fresh engine after a restart", async () => {
  const w = liveWorld();
  const id = await start(w);
  assert.equal((await createDelegateEngine(w.deps).stopOwnedJob(id, { sessionID: PARENT })).ok, true);
  const restarted = createDelegateEngine(w.deps); // the store survives, the in-memory engine does not
  assert.deepEqual(await restarted.stopOwnedJob(id, { sessionID: PARENT }), { ok: false, status: 409, error: "that job is not running (stopped)" });
  assert.equal(w.job(id).status, "stopped");
  assert.equal(w.calls.abort.length, 1, "interrupted once");
  oneResult(w, id, "cancelled");
});

test("stopOwnedJob: when the child can't be interrupted the job is NOT marked stopped and the caller is told — nothing is delivered, the slot stays taken", async () => {
  const w = liveWorld();
  const id = await start(w);
  let reached = true;
  w.deps.abortSession = async (sid) => { w.calls.abort.push(sid); if (reached) throw new Error("opencode is down"); };
  const res = await stopOwnedJob(id, { sessionID: PARENT }, w.deps);
  assert.equal(res.ok, false);
  assert.equal(res.status, 502);
  assert.match(res.error, /couldn't interrupt/i);
  assert.match(res.error, /still running/i);
  assert.equal(w.job(id).status, "running", "the record keeps saying what is true");
  assert.equal(w.job(id).stopRequested, undefined);
  assert.deepEqual(results(w), { records: 0 }, "no cancellation result for a task that was not cancelled");
  assert.equal(await runningJobCount(w.deps), 1, "the slot is still held");
  // once opencode answers, the same call stops it for real, with exactly one result
  reached = false;
  assert.deepEqual(await stopOwnedJob(id, { sessionID: PARENT }, w.deps), { ok: true });
  assert.equal(w.job(id).status, "stopped");
  oneResult(w, id, "cancelled");
});

test("stopJob: a failed interrupt leaves a running job running for the UI (an error to show) and for the sweeper (it tries again next pass); a session opencode no longer has counts as interrupted", async () => {
  const w = liveWorld();
  const id = await start(w);
  w.deps.abortSession = async () => { throw new Error("fetch failed"); };
  const ui = await stopJob(id, w.deps);
  assert.equal(ui.ok, false);
  assert.match(ui.error, /couldn't interrupt/i);
  assert.equal(w.job(id).status, "running");
  assert.deepEqual(results(w), { records: 0 });
  // the sweeper's own stop of an orphan: the same refusal, the job is picked up again on the next pass
  await stopJob(id, w.deps);
  assert.equal(w.job(id).status, "running");
  // the session is gone: nothing is left to interrupt, so the stop goes through
  w.deps.abortSession = async () => { throw httpErr(404, "session not found"); };
  assert.deepEqual(await stopJob(id, w.deps), { ok: true });
  assert.equal(w.job(id).status, "stopped");
  oneResult(w, id, "cancelled");
});

// an OpenCode that accepts the interrupt and never answers it, behind the real client
test("stopJob: an interrupt OpenCode never answers is given up on — the job stays running, and launches waiting on the jobs lock go ahead", { timeout: 5000 }, async (t) => {
  const asked = [];
  const server = createServer((req) => asked.push(req.url));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  _setApiBase(`http://127.0.0.1:${server.address().port}`);
  t.after(() => { _setApiBase(null); server.closeAllConnections(); server.close(); });
  // the real limit, shortened
  const limits = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => { limits.push(ms); return timeout(50); });
  const w = liveWorld();
  const id = await start(w);
  w.deps.abortSession = (sid) => ocAbortSession(sid);
  const stop = stopJob(id, w.deps);
  const launch = startJob(input({ name: "another task", prompt: "Write the changelog" }), w.deps);
  const res = await stop;
  assert.equal(res.ok, false);
  assert.match(res.error, /couldn't interrupt .*still running\. Try again/i);
  const launched = await launch;
  assert.equal(launched.ok, true, JSON.stringify(launched));
  assert.equal(w.job(id).status, "running");
  assert.deepEqual(results(w), { records: 0 });
  assert.equal(asked.length, 1);
  assert.ok(limits.includes(8000), `the interrupt is limited to 8 s (limits used: ${limits})`);
});

test("stopOwnedJob: a paused job of the caller can be stopped too (it holds no turn to interrupt)", async () => {
  const w = liveWorld();
  const id = await pausedJob(w);
  assert.equal((await stopOwnedJob(id, { sessionID: PARENT }, w.deps)).ok, true);
  assert.equal(w.job(id).status, "stopped");
});

test("resume: a new segment gets the launch ceiling back, extensions dropped, progress kept; a refused resume restores every field", async () => {
  const w = liveWorld();
  const id = await pausedJob(w);
  w.jobs.find((j) => j.id === id).jobProgress.milestones.push({ at: T0, text: "kept" });
  await extendJob(id, { minutes: 15, reason: "x", sessionID: PARENT }, { ...w.deps, load: w.deps.load }).catch(() => {});
  const paused = w.job(id);
  assert.equal(paused.status, "paused");
  // refused resume: the pre-resume fields come back
  const before = { ceilingMs: paused.ceilingMs, extensions: structuredClone(paused.extensions), endReason: paused.endReason };
  w.fail.create = httpErr(400);
  const refused = await resumeJob(id, w.deps);
  assert.equal(refused.ok, false);
  assert.equal(w.job(id).status, "paused");
  assert.deepEqual({ ceilingMs: w.job(id).ceilingMs, extensions: w.job(id).extensions, endReason: w.job(id).endReason }, before);
  w.fail.create = null;
  // simulate an extension having happened in the previous segment
  const rec = w.jobs.find((j) => j.id === id);
  rec.ceilingMs = rec.baseCeilingMs + 45 * MIN;
  rec.extensions = [{ at: T0, minutes: 45, reason: "earlier" }];
  const resumed = await resumeJob(id, w.deps);
  assert.equal(resumed.ok, true);
  assert.equal(w.job(id).ceilingMs, w.job(id).baseCeilingMs, "extensions of the previous segment are dropped");
  assert.deepEqual(w.job(id).extensions, []);
  assert.equal(w.job(id).startedAt, w.state.now, "the segment clock restarts");
  assert.equal(w.job(id).jobProgress.milestones[0].text, "kept", "progress survives a resume");
});

test("resume: a job that reported 'blocked' resumes with no model state (progress otherwise kept); a refused resume restores the original progress exactly", async () => {
  const w = liveWorld();
  const id = await pausedJob(w);
  const rec = w.jobs.find((j) => j.id === id);
  rec.jobProgress.label = "waiting on a decision";
  rec.jobProgress.modelState = "blocked";
  rec.jobProgress.milestones.push({ at: T0, text: "kept" });
  rec.jobProgress.usage = { tokens: 42, costUsd: 0.5, costPartial: false };
  const original = structuredClone(rec.jobProgress);
  w.fail.create = httpErr(400);
  assert.equal((await resumeJob(id, w.deps)).ok, false);
  assert.deepEqual(w.job(id).jobProgress, original, "a refused resume restores jobProgress exactly");
  w.fail.create = null;
  assert.equal((await resumeJob(id, w.deps)).ok, true);
  const jp = w.job(id).jobProgress;
  assert.equal(jp.modelState, null);
  assert.equal(jp.label, original.label);
  assert.deepEqual(jp.checklist, original.checklist);
  assert.deepEqual(jp.milestones, original.milestones);
  assert.deepEqual(jp.usage, original.usage);
});

test("continuation: a new round resets every liveness / progress field of the record it spreads", async () => {
  const w = liveWorld();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  const rec = w.jobs.find((j) => j.id === id);
  rec.extensions = [{ at: T0, minutes: 30, reason: "x" }];
  rec.ceilingMs = rec.baseCeilingMs + 30 * MIN;
  rec.jobProgress.milestones.push({ at: T0, text: "old" });
  rec.jobProgress.usage = { tokens: 99, costUsd: 1, costPartial: false };
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.equal(w.job(id).completionDelivery, "delivered");
  const res = await continueJob(id, { prompt: "next round", sessionID: PARENT }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const next = res.job;
  assert.notEqual(next.id, id);
  assert.equal(next.ceilingMs, next.baseCeilingMs);
  assert.deepEqual(next.extensions, []);
  assert.equal(next.endReason, null);
  assert.equal(next.endedBlocked, false);
  assert.equal(next.lastProgressAt, null);
  assert.deepEqual(next.jobProgress.milestones, []);
  assert.deepEqual(next.jobProgress.usage, { tokens: 0, costUsd: null, costPartial: false });
});

test("a legacy running record (none of the new fields) is given them at first touch and keeps its sweep allowance as its ceiling", async () => {
  const w = liveWorld({ jobs: [{
    id: "aaaa1111", name: "old", status: "running", engine: "v2", completionOwner: "manta", childSessionID: "ses_child", parentSessionID: PARENT,
    startedAt: T0, launchState: "running", submittedAt: T0, sweepAllowanceMs: 90 * MIN, origin: "delegate", launch: { text: "x" },
  }] });
  w.sessions.set("ses_child", { id: "ses_child", parentID: PARENT, time: {} });
  w.active.add("ses_child");
  w.state.now = T0 + 10 * MIN;
  await sweepDelegateJobs(w.deps);
  const j = w.job("aaaa1111");
  assert.equal(j.ceilingMs, 90 * MIN);
  assert.equal(j.baseCeilingMs, 90 * MIN);
  assert.deepEqual(j.extensions, []);
  assert.ok(j.jobProgress);
  assert.equal(j.status, "running");
});

test("progress: the tap's todo list becomes the job's checklist; a model report adds label, milestones and a decision state; every report is stored", async () => {
  const w = liveWorld();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  const todos = [{ content: "read", status: "completed" }, { content: "write", status: "in_progress" }, { content: "test", status: "pending" }];
  w.engine.observeActivity({ type: "todos", sessionId: child, items: todos, at: T0 + MIN });
  await new Promise((r) => setTimeout(r, 5));
  let j = w.job(id);
  assert.equal(j.jobProgress.checklist.length, 3);
  assert.equal(j.jobProgress.planRevision, 1);
  assert.equal(j.jobProgress.bar, 1 / 3);
  // a subagent's todo list is not the job's plan
  w.engine.observeActivity({ type: "child", sessionId: child, childSessionId: "ses_kid", parentSessionId: child, at: T0 });
  w.engine.observeActivity({ type: "todos", sessionId: "ses_kid", items: [{ content: "x", status: "pending" }, { content: "y", status: "pending" }], at: T0 });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.job(id).jobProgress.checklist.length, 3);

  await w.engine.reportJobProgress({ sessionID: child, input: { label: "writing the fix", milestone: "found the cause" }, record: { state: "working", step: 2, total: 3 } });
  await w.engine.reportJobProgress({ sessionID: child, input: { milestone: "found the cause" }, record: { state: "blocked", step: 2, total: 3 } });
  j = w.job(id);
  assert.equal(j.jobProgress.label, "writing the fix");
  assert.equal(j.jobProgress.modelState, "blocked");
  assert.equal(j.jobProgress.milestones.length, 1, "an exact duplicate of the newest is dropped");
  const listed = await w.engine.listJobs({ sessionID: PARENT });
  assert.equal(listed[0].view.state, "needs-decision");
  assert.equal(listed[0].view.headline, "writing the fix");
  assert.equal(listed[0].view.steps.source, "checklist", "the checklist wins the steps");
  // a report from a session that is not a running job's root is not applied
  assert.deepEqual(await w.engine.reportJobProgress({ sessionID: "ses_kid", input: { label: "x" }, record: { state: "working" } }), { applied: false });
});

test("progress: ending while blocked is `needs a decision` (not done), carries endedBlocked into the result, keeps the bar below 1, and milestones survive clearProgress", async () => {
  const w = liveWorld();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.engine.observeActivity({ type: "todos", sessionId: child, items: [{ content: "a", status: "completed" }, { content: "b", status: "pending" }], at: T0 });
  await new Promise((r) => setTimeout(r, 5));
  await w.engine.reportJobProgress({ sessionID: child, input: { label: "need a call on the schema", milestone: "schema drafted" }, record: { state: "blocked" } });
  w.say(child, "Which schema do you want: A or B?");
  w.finish(child, "succeeded", T0 + 9);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  const j = w.job(id);
  assert.equal(j.status, "done");
  assert.equal(j.endedBlocked, true);
  assert.ok(j.jobProgress.bar < 1);
  const body = w.calls.synth[0].body;
  assert.equal(body.metadata.manta.endedBlocked, true);
  assert.equal(body.metadata.state, "completed", "the execution state stays completed");
  assert.match(body.text, /^\[background job "[^"]+" needs a decision\]/);
  assert.match(body.text, /Milestones:\n- schema drafted/);
  assert.match(body.text, /Which schema do you want/);
});

test("progress: a plain done job's bar is 1 and its result says ended; usage is folded in at the end and flushed by the sweep", async () => {
  const w = liveWorld();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.engine.observeActivity({ type: "todos", sessionId: child, items: [{ content: "a", status: "completed" }, { content: "b", status: "completed" }], at: T0 });
  await new Promise((r) => setTimeout(r, 5));
  w.engine.observeActivity({ type: "step", sessionId: child, eventId: "e1", tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 100, cacheWrite: 0 }, cost: 0.5, at: T0 + 1 });
  w.state.now = T0 + 2 * MIN;
  await sweepDelegateJobs(w.deps);
  assert.deepEqual(w.job(id).jobProgress.usage, { tokens: 115, costUsd: 0.5, costPartial: false }, "flushed by the sweep");
  w.engine.observeActivity({ type: "step", sessionId: child, eventId: "e2", tokens: { input: 1, output: 1 }, cost: null, at: T0 + 3 * MIN });
  w.say(child, "all done");
  w.finish(child, "succeeded", T0 + 4 * MIN);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  const j = w.job(id);
  assert.equal(j.jobProgress.bar, 1);
  assert.deepEqual(j.jobProgress.usage, { tokens: 117, costUsd: 0.5, costPartial: true }, "folded in at the terminal transition");
  assert.match(w.calls.synth[0].body.text, /^\[background job "[^"]+" ended\]/);
  assert.ok(w.published.some((e) => e.payload.view?.state === "done" && e.payload.status === "done"), "the terminal publish carries the view");
});

test("evidence log: one line per Manta-owned terminal segment with what the engine knew at the decision", async () => {
  const w = liveWorld();
  const lines = [];
  w.deps.livenessLog = { appendSegment: async (e) => lines.push(e), recordDeployed: async () => true };
  const id = await start(w);
  w.rebuilt(id);
  w.tap("toolStarted", 1, { callID: "c1", name: "bash", target: "sleep 99", timeoutMs: 20 * MIN });
  w.state.now = T0 + 17 * MIN; // the tool is still within its allowance (until minute 26): alive
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "running");
  w.state.now = T0 + 20 * MIN;
  w.tap("toolEnded", 2, { callID: "c1", name: "bash", input: {} });
  w.state.now = T0 + 40 * MIN;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).endReason, "stalled");
  assert.equal(lines.length, 1);
  assert.equal(lines[0].jobId, id);
  assert.equal(lines[0].status, "failed");
  assert.equal(lines[0].endReason, "stalled");
  assert.equal(lines[0].segmentMs, 40 * MIN);
  assert.equal(lines[0].ceilingMs, 4 * HOUR);
  assert.equal(typeof lines[0].contentRecordsLast15m, "number");
  assert.deepEqual(lines[0].toolsAtEnd, []);
});

test("the final file count is the number of UNIQUE changed paths (base diff + untracked), and a git failure leaves it unknown", async () => {
  const w = liveWorld();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.deps.gitRun = async (args) => {
    if (args.includes("diff")) return { stdout: "a.ts\nb.ts\n" };
    if (args.includes("status")) return { stdout: " M a.ts\n?? c.ts\n?? a.ts\n" };
    return { stdout: "abc123\n" };
  };
  w.say(child, "ok");
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.equal(w.job(id).filesChanged, 3, "a.ts counted once");
  assert.deepEqual(w.job(id).jobProgress.files.changed, 3);
  const w2 = liveWorld();
  const id2 = await start(w2);
  w2.deps.gitRun = async () => {
    throw new Error("git is gone");
  };
  w2.state.now = T0 + 2 * MIN;
  await sweepDelegateJobs(w2.deps);
  assert.equal(w2.job(id2).jobProgress.files.changed, null, "unknown, never 0 by mistake");
});

test("a file count whose git read never answers ends at its time budget as unknown, with nothing else keeping the process alive", async () => {
  // The budget's timer must itself keep the event loop alive: if it is unref'd, a read that never settles lets the loop drain
  // and the test runner cancels this test ("event loop has already resolved") instead of the sweep carrying on.
  const w = liveWorld();
  const id = await start(w);
  // (only the file count's diff never answers: the sweep's other git reads, e.g. the worktree-lock listing, have no budget of their own)
  w.deps.gitRun = (args) => (args.includes("diff") ? new Promise(() => {}) : Promise.resolve({ stdout: "" }));
  w.state.now = T0 + 2 * MIN;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).jobProgress.files.changed, null, "unknown, never 0 by mistake");
});

test("the A5 backstop queue: a rejection that failed is retried by the next sweep (after reconstruction) and dropped on success, not-found or lost ownership", async () => {
  const w = liveWorld();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.rebuilt(id);
  const tries = [];
  let failing = true;
  w.deps.rejectQuestion = async (a) => {
    tries.push(a);
    if (failing) throw netErr();
  };
  w.deps.rejectPermission = async (a) => {
    tries.push(a);
    throw httpErr(404, "gone");
  };
  assert.equal(await w.engine.rejectAsk({ kind: "question", requestId: "frm_1", sessionId: child }), false);
  assert.equal(await w.engine.rejectAsk({ kind: "permission", requestId: "per_1", sessionId: child }), true, "a 404 means the request is gone");
  assert.deepEqual(w.deps.liveness.pendingRejections().map((r) => r.requestId), ["frm_1"]);
  w.state.now = T0 + MIN;
  await sweepDelegateJobs(w.deps);
  assert.equal(tries.filter((t) => t.requestId === "frm_1").length, 2, "retried by the sweep");
  failing = false;
  w.state.now = T0 + 2 * MIN;
  await sweepDelegateJobs(w.deps);
  assert.deepEqual(w.deps.liveness.pendingRejections(), []);
  w.deps.liveness.queueRejection({ kind: "question", requestId: "frm_2", sessionId: "ses_not_owned" });
  await sweepDelegateJobs(w.deps);
  assert.deepEqual(w.deps.liveness.pendingRejections(), [], "no longer owned: dropped without a call");
  assert.equal(tries.some((t) => t.requestId === "frm_2"), false);
});

test("reconstruction rejects the asks it finds pending in the job's sessions (permission and question)", async () => {
  const w = liveWorld();
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.deps.liveness.resetAll(w.jobs);
  w.deps.listPermissions = async () => [{ id: "per_9" }];
  w.deps.listQuestionForms = async (sessionID) => [{ id: "frm_9", sessionID, metadata: { kind: "question" }, fields: [] }];
  const rejected = [];
  w.deps.rejectPermission = async (a) => rejected.push(["permission", a.requestId, a.sessionId]);
  w.deps.rejectQuestion = async (a) => rejected.push(["question", a.requestId, a.sessionId]);
  w.state.now = T0 + MIN;
  await sweepDelegateJobs(w.deps);
  assert.deepEqual(rejected, [["permission", "per_9", child], ["question", "frm_9", child]]);
});

test("reconstruction leaves a background slash-command job's pending asks alone (it shares its parent's permissions), unlike a delegate job's", async () => {
  const w = liveWorld({
    jobs: [{ id: "cmd00001", status: "running", engine: "v2", origin: "command", completionOwner: "manta", childSessionID: "ses_cmd", parentSessionID: PARENT, launchState: "running", startedAt: T0 }],
  });
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.deps.liveness.resetAll(w.jobs);
  w.deps.listPermissions = async (sid) => [{ id: `per_${sid}` }];
  w.deps.listQuestionForms = async () => [];
  const rejected = [];
  w.deps.rejectPermission = async (a) => rejected.push(a.sessionId);
  w.deps.rejectQuestion = async () => {};
  w.state.now = T0 + MIN;
  await sweepDelegateJobs(w.deps);
  assert.ok(w.deps.liveness.get("cmd00001").reconstructedAt != null, "the command job was reconstructed");
  assert.deepEqual(rejected, [child], "only the delegate job's ask is rejected");
});

test("normalizeJobRuleset with allowQuestion (every job, FR-7): under a leading catch-all deny the question tool is granted right below it, once; no question deny remains; a list with no catch-all is left alone", () => {
  const grants = [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }];
  const once = normalizeJobRuleset([...grants, { permission: "question", pattern: "*", action: "deny" }], { allowQuestion: true });
  assert.deepEqual(once, [grants[0], QUESTION_ALLOW, WITHDRAW_ALLOW, grants[1]]);
  assert.deepEqual(normalizeJobRuleset(once, { allowQuestion: true }), once, "idempotent");
  assert.deepEqual(normalizeJobRuleset([grants[1]], { allowQuestion: true }), [grants[1]]);
  assert.deepEqual(normalizeJobRuleset(null, { allowQuestion: true }), []);
});

test("normalizeJobRuleset: a trailing question deny, idempotent, grants untouched; buildJobPrompt carries the budget text for a worktree-less job too", () => {
  const grants = [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }];
  const once = normalizeJobRuleset(grants);
  assert.deepEqual(once, [...grants, { permission: "question", pattern: "*", action: "deny" }]);
  assert.deepEqual(normalizeJobRuleset(once), once);
  assert.deepEqual(normalizeJobRuleset(null), [{ permission: "question", pattern: "*", action: "deny" }]);
  const bare = buildJobPrompt({ prompt: "do it", worktree: null, branch: null, ceilingMs: 90 * MIN });
  assert.ok(bare.includes("Time: this job is stopped after 1 hour 30 minutes of work"));
  assert.ok(bare.includes("Progress: keep your todo list current"));
});

test("completion text: Reason (+ last status) for an ended job, milestones, and no change for an ordinary one", () => {
  const base = { name: "n", status: "failed", worktree: null, error: "stalled — no progress for 15 minutes", endReason: "stalled", jobProgress: { label: "building", milestones: [{ at: 1, text: "m1" }, { at: 2, text: "m2" }] } };
  const t = buildCompletionText(base);
  assert.equal(t, '[background job "n" failed]\nReason: stalled — no progress for 15 minutes\nLast status: building\nMilestones:\n- m1\n- m2\n\nError: stalled — no progress for 15 minutes');
  assert.equal(buildCompletionText({ name: "n", status: "done", result: "ok" }), '[background job "n" ended]\n\nok');
  assert.ok(!buildCompletionText({ ...base, error: "stalled — no progress for 15 minutes (last: building)" }).includes("Last status:"), "already in the reason");
});

// ---------------------------------------------------------------------------
// Agents Phase 2: strict store, admission, lead markers, no-PR prompts
// ---------------------------------------------------------------------------

test("loadJobsStrict: a missing file is an empty list; a corrupt or shapeless file THROWS; a good file loads", async () => {
  const dir = await mkdtemp(joinPath(tmpdir(), "jobs-strict-"));
  try {
    assert.deepEqual(await loadJobsStrict(joinPath(dir, "none.json")), []);
    await writeFile(joinPath(dir, "bad.json"), "{ not json");
    await assert.rejects(loadJobsStrict(joinPath(dir, "bad.json")), SyntaxError);
    await writeFile(joinPath(dir, "shape.json"), JSON.stringify({ jobs: "nope" }));
    await assert.rejects(loadJobsStrict(joinPath(dir, "shape.json")), /no jobs list/);
    await writeFile(joinPath(dir, "ok.json"), JSON.stringify({ jobs: [{ id: "a" }] }));
    assert.deepEqual(await loadJobsStrict(joinPath(dir, "ok.json")), [{ id: "a" }]);
    // a directory where the file should be is a read failure, not "missing"
    await assert.rejects(loadJobsStrict(dir), /EISDIR/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("WORKTREE_AGENT_GRANTS: the one grant list the worktree ruleset is built from", () => {
  assert.ok(Object.isFrozen(WORKTREE_AGENT_GRANTS));
  assert.deepEqual(buildWorktreeAgentRuleset({ home: "/h" }), buildWorktreeAgentRuleset({ home: "/h" }));
  const rules = buildWorktreeAgentRuleset({ home: "/h" });
  for (const g of WORKTREE_AGENT_GRANTS) assert.ok(rules.some((r) => r.action === "allow" && r.pattern === g.pattern), g.permission);
});

test("admit on startJob: runs under the lock, sees the stored jobs, and a refusal leaves NO record, worktree, session or window", async () => {
  const w = world({ jobs: [{ id: "run00001", name: "other", status: "running", engine: "v2", completionOwner: "manta", parentSessionID: PARENT, isolation: "worktree", childSessionID: "ses_other", origin: "delegate" }] });
  let seen = null;
  const res = await startJob(input({ agent: "agent-dev", isolation: "worktree", admit: (jobs) => ((seen = jobs.map((j) => j.id)), "the caller said no") }), w.deps);
  assert.deepEqual(res, { ok: false, error: "the caller said no" });
  assert.deepEqual(seen, ["run00001"]);
  assert.deepEqual(w.calls.addWorktree, [], "refused before a worktree was allocated");
  assert.deepEqual([w.calls.create, w.calls.move, w.calls.window, w.calls.send, w.calls.rmWorktree].map((c) => c.length), [0, 0, 0, 0, 0]);
  assert.equal(w.jobs.length, 1, "no record was written");
});

test("admit on startJob: a throwing check refuses; an unreadable store refuses and is never saved over", async () => {
  const w = world();
  const threw = await startJob(input({ admit: () => { throw new Error("boom"); } }), w.deps);
  assert.equal(threw.ok, false);
  assert.match(threw.error, /boom/);
  assert.equal(w.jobs.length, 0);

  const saves = [];
  const bad = world();
  bad.deps.loadStrict = async () => { throw new Error("jobs store unreadable"); };
  bad.deps.save = async (j) => saves.push(j);
  const res = await startJob(input({ admit: () => null }), bad.deps);
  assert.deepEqual(res, { ok: false, error: ADMIT_STORE_ERROR });
  assert.deepEqual(saves, [], "nothing saved");
  assert.deepEqual(bad.calls.addWorktree, []);
});

test("admit on startJob: two concurrent writers through the real lock → exactly one starts", async () => {
  const w = world();
  const admit = (jobs) => (jobs.some((j) => j.parentSessionID === PARENT && j.isolation === "worktree" && j.status === "running") ? "a writer is already running" : null);
  const [a, b] = await Promise.all([
    startJob(input({ name: "first", agent: "agent-dev", isolation: "worktree", admit }), w.deps),
    startJob(input({ name: "second", agent: "agent-dev", isolation: "worktree", admit }), w.deps),
  ]);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.calls.addWorktree.length, 1, "the loser never allocated a worktree");
});

test("the lead's markers: isolation, requestedBy and allowPr are persisted; absent for a plain job", async () => {
  const w = world();
  const id = await start(w, { agent: "agent-dev", isolation: "worktree", requestedBy: "manta", allowPr: false, agentName: "Dev", request: "Fix login" });
  const job = w.job(id);
  assert.equal(job.isolation, "worktree");
  assert.equal(job.requestedBy, "manta");
  assert.equal(job.allowPr, false);
  const [row] = await listJobs({ sessionID: PARENT }, { load: w.deps.load, readAllProgress: async () => ({}) });
  assert.equal(row.requestedBy, "manta", "reaches the client like agentName");
  assert.equal(row.request, "Fix login");

  const plain = world();
  const pid = await start(plain);
  for (const k of ["isolation", "requestedBy", "allowPr"]) assert.equal(k in plain.job(pid), false, k);
  const ro = world();
  const rid = await start(ro, { agent: "agent-seo", isolation: "none" });
  assert.equal(ro.job(rid).isolation, "none");
  assert.equal("allowPr" in ro.job(rid), false, "absent = allowed");
});

test("the topic a launch named, the turn it answers and the item it named are persisted for the topics' floor; absent for a plain job; a continuation carries ITS round's, never the earlier round's", async () => {
  const w = world();
  const id = await start(w, { agent: "agent-dev", isolation: "worktree", requestedBy: "manta", agentName: "Dev", request: "Fix login", topicId: "t_logo", turnMessageId: "msg_user_1", itemRef: { item: "#12", project: "envie" } });
  const job = w.job(id);
  assert.deepEqual([job.topicId, job.turnMessageId, job.itemRef], ["t_logo", "msg_user_1", { item: "#12", project: "envie" }]);
  const plain = world();
  const pid = await start(plain);
  for (const k of ["topicId", "turnMessageId", "itemRef"]) assert.equal(k in plain.job(pid), false, k);

  const { w: w2, id: id2 } = await finishedLeadJob({ topicId: "t_old", turnMessageId: "msg_user_old" });
  const named = await continueJob(id2, { prompt: "round two", sessionID: PARENT, admit: () => null, topicId: "t_a", turnMessageId: "msg_user_2" }, w2.deps);
  assert.deepEqual([named.job.topicId, named.job.turnMessageId], ["t_a", "msg_user_2"]);
  const { w: w3, id: id3 } = await finishedLeadJob({ topicId: "t_old", turnMessageId: "msg_user_old" });
  const unnamed = await continueJob(id3, { prompt: "round two", sessionID: PARENT, admit: () => null }, w3.deps);
  assert.equal(unnamed.ok, true, JSON.stringify(unnamed));
  for (const k of ["topicId", "turnMessageId"]) assert.equal(k in unnamed.job, false, `${k} of the earlier round is not inherited`);
});

test("buildJobPrompt: allowPr:false replaces the pull-request sentence (a worktree job); the default is unchanged", () => {
  const base = { prompt: "do it", worktree: "/wt", branch: "job/x" };
  const yes = buildJobPrompt(base);
  assert.match(yes, /You may open a draft pull\nrequest for it/);
  const no = buildJobPrompt({ ...base, allowPr: false });
  assert.doesNotMatch(no, /draft pull/);
  assert.match(no, /Do not open pull requests; the lead and the user decide what ships\./);
  assert.match(no, /never merge, never force-push|Never merge, never force-push/);
  // either way the branch is published through Manta; only the one with the right says a pull request opens
  assert.match(yes, /use the git_publish tool: Manta pushes the branch and opens the draft pull request/);
  assert.match(no, /To publish the branch \(no pull request\), use the git_publish tool/);
  assert.equal(buildJobPrompt({ ...base, allowPr: true }), yes);
});

test("allowPr:false on start: the opening prompt the child gets has no pull-request permission", async () => {
  const w = world();
  await start(w, { agent: "agent-dev", isolation: "worktree", allowPr: false });
  assert.doesNotMatch(w.calls.send[0].text, /draft pull/);
  assert.match(w.calls.send[0].text, /Do not open pull requests/);
  const open = world();
  await start(open, { agent: "agent-dev", isolation: "worktree" });
  assert.match(open.calls.send[0].text, /draft pull/);
});

test("allowPr:false on resume: the resumed job's prompt still has no pull-request permission", async () => {
  const w = world();
  const id = await pausedJob(w, { agent: "agent-dev", isolation: "worktree", allowPr: false });
  w.calls.send.length = 0;
  assert.equal((await resumeJob(id, w.deps)).ok, true);
  assert.doesNotMatch(w.calls.send[0].text, /draft pull/);
  assert.match(w.calls.send[0].text, /Do not open pull requests/);
  const open = world();
  const oid = await pausedJob(open, { agent: "agent-dev", isolation: "worktree" });
  open.calls.send.length = 0;
  await resumeJob(oid, open.deps);
  assert.match(open.calls.send[0].text, /draft pull/);
});

async function finishedLeadJob(extra = {}) {
  const w = liveWorld();
  w.deps.autonomyPolicy = async () => MODES.balanced;
  const id = await start(w, { agent: "agent-dev", isolation: "worktree", requestedBy: "manta", allowPr: false, agentName: "Dev", request: "Fix login", specialist: true, autonomy: { load: async () => MODES.balanced, check: () => null }, ...extra });
  const child = w.job(id).childSessionID;
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.equal(w.job(id).completionDelivery, "delivered");
  return { w, id };
}

test("continueJob for the tracker's relaunch: the round takes the launch's ids and item, in the same session and worktree", async () => {
  const tracker = { itemId: "itm_1", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_1", project: "p" };
  // the tracker's own task: nobody reads its result, and this one failed
  const w = liveWorld();
  w.deps.autonomyPolicy = async () => MODES.balanced;
  const id = await start(w, { agent: "agent-dev", isolation: "worktree", tracker, deliverResult: false, specialist: true, autonomy: { load: async () => MODES.balanced, check: () => null } });
  const child = w.job(id).childSessionID;
  w.finish(child, "failed", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.failed", child));
  assert.equal(w.job(id).status, "failed");
  const premint = { jobId: "job_99999999-aaaa", childSessionId: "ses_99999999-bbbb", launchMessageId: "msg_99999999-cccc", completionMessageId: "msg_99999999-dddd" };
  // the tracker's own limit holds for a continued task too
  const running = Array.from({ length: TRACKER_SHARE }, (_, n) => ({ ...w.job(id), id: `job_busy${n}`, childSessionID: `ses_busy${n}`, status: "running" }));
  w.jobs.push(...running);
  const full = await continueJob(id, { prompt: "go on", sessionID: PARENT, premint, messageID: premint.launchMessageId, tracker: { ...tracker, dispatchId: "dsp_2" } }, w.deps);
  assert.equal(full.error, CAP_ERROR);
  w.jobs.splice(w.jobs.indexOf(running[0]), running.length);
  const res = await continueJob(id, { prompt: "go on", sessionID: PARENT, premint, messageID: premint.launchMessageId, tracker: { ...tracker, dispatchId: "dsp_2" } }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.job.id, premint.jobId);
  assert.equal(res.job.launch.messageId, premint.launchMessageId);
  assert.equal(res.job.tracker.dispatchId, "dsp_2");
  assert.equal(res.job.childSessionID, w.job(id).childSessionID);
  assert.equal(res.job.worktree, w.job(id).worktree);
});

test("a run the box cut off (opencode stopped, or its turn was interrupted) reads as cut off; a run that failed on its own does not", () => {
  assert.equal(cutOffEnd({ status: "failed", error: LOST_RUN_MESSAGE }), true);
  assert.equal(cutOffEnd({ status: "failed", error: "interrupted" }), true);
  assert.equal(cutOffEnd({ status: "failed", error: "interrupted", stopTried: true }), false);
  assert.equal(cutOffEnd({ status: "failed", error: "The run failed." }), false);
  assert.equal(cutOffEnd({ status: "stopped", error: "stopped by user" }), false);
});

test("continueJob with admit: the check sees the live store and the STORED job; a refusal leaves the old record untouched", async () => {
  const { w, id } = await finishedLeadJob();
  let seen = null;
  const refused = await continueJob(id, { prompt: "round two", sessionID: PARENT, admit: (jobs, old) => ((seen = { ids: jobs.map((j) => j.id), old: old.id, isolation: old.isolation }), "too many") }, w.deps);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "too many");
  assert.deepEqual(seen, { ids: [id], old: id, isolation: "worktree" });
  assert.equal(w.jobs.length, 1, "no successor record");
  assert.equal(w.job(id).supersededBy, undefined, "the old record is still the live one");
});

test("continueJob with admit: an unreadable store refuses and saves nothing", async () => {
  const { w, id } = await finishedLeadJob();
  const saves = [];
  w.deps.loadStrict = async () => { throw new Error("unreadable"); };
  const realSave = w.deps.save;
  w.deps.save = async (j) => (saves.push(j), realSave(j));
  const res = await continueJob(id, { prompt: "round two", sessionID: PARENT, admit: () => null }, w.deps);
  assert.deepEqual(res, { ok: false, status: 500, error: ADMIT_STORE_ERROR });
  assert.deepEqual(saves, []);
});

test("continueJob: the lead's fields land on the successor (title, request, requestedBy, allowPr); without them it inherits", async () => {
  const { w, id } = await finishedLeadJob();
  const res = await continueJob(id, { prompt: "round two", sessionID: PARENT, admit: () => null, name: "Fix signup page", request: "Fix signup page", requestedBy: "manta", allowPr: false }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const next = res.job;
  assert.equal(next.name, "fix-signup-page");
  assert.equal(next.request, "Fix signup page");
  assert.equal(next.requestedBy, "manta");
  assert.equal(next.allowPr, false);
  assert.equal(next.isolation, "worktree", "the stored isolation carries over");
  assert.equal(next.agentName, "Dev");
  assert.equal(next.continues, id);
  assert.equal(next.prompt, "round two");

  // a continuation that names nothing inherits the old record's values
  const { w: w2, id: id2 } = await finishedLeadJob();
  const plain = await continueJob(id2, { prompt: "again", sessionID: PARENT }, w2.deps);
  assert.equal(plain.ok, true);
  assert.equal(plain.job.requestedBy, "manta");
  assert.equal(plain.job.request, "Fix login");
  assert.equal(plain.job.allowPr, false);
});


// ---------------------------------------------------------------------------
// Agents Phase 3: a specialist's task follows the user's autonomy settings
// ---------------------------------------------------------------------------

const HOME = "/home/test";
const BAL = { ...MODES.balanced };
const AUT = { ...MODES.autonomous };
const NEVER_CODE = { ...MODES.balanced, edit_code: "never" };
const specialistWorld = (policy = BAL) => {
  const w = liveWorld();
  w.deps.home = HOME;
  w.state.policy = policy;
  w.deps.autonomyPolicy = async () => w.state.policy;
  return w;
};
const autonomyInput = (w, extra = {}) => ({
  agent: "agent-dev",
  isolation: "worktree",
  agentName: "Dev",
  agentDir: `${HOME}/.manta/agents/dev`,
  specialist: true,
  autonomy: { load: async () => w.state.policy, check: () => null },
  ...extra,
});

test("autonomy: a specialist's denies are appended ONCE after the base (no question deny: it may ask); the base, key and policy are persisted", async () => {
  const w = specialistWorld();
  const id = await start(w, autonomyInput(w));
  const job = w.job(id);
  // a handed-off task with a shell also gets the secret tools, under the leading catch-all deny
  const [denyAll, ...granted] = buildWorktreeAgentRuleset();
  const base = [denyAll, ...SECRET_TOOLS.map((permission) => ({ permission, pattern: "*", action: "allow" })), ...granted];
  const rules = jobRules(BAL, { home: HOME, agentDir: `${HOME}/.manta/agents/dev`, sessionID: job.childSessionID });
  assert.deepEqual(job.basePermission, base);
  // the rules name THIS child's secrets folder (and nobody else's): the child id was minted before its ruleset
  assert.ok(rules.some((r) => r.action === "allow" && r.pattern.includes(`/.manta-secrets/sessions/${job.childSessionID}/`)));
  assert.equal(w.calls.create[0].id, job.childSessionID);
  assert.deepEqual(job.permission, [...base, ...rules, ...TRACKER_SPECIALIST_ALLOWS]);
  assert.deepEqual(w.calls.create[0].permission, job.permission, "the child is created with the final ruleset");
  assert.equal(job.permission.filter((r) => r.permission === "question").length, 1);
  assert.equal(job.specialist, true);
  assert.equal(job.autonomyKey, policyKey(BAL));
  assert.deepEqual(job.autonomyPolicy, normalizePolicy(BAL));
  assert.equal(job.agentDir, `${HOME}/.manta/agents/dev`);
  assert.match(job.launch.text, /Needs the user's go-ahead \(don't do it and don't try another way\): deploy or release anything/);
  assert.match(job.launch.text, /Merging is never part of a task/);
  assert.equal(job.launch.text.includes(taskPromptSection(BAL)), true, "the section is the pure one, with no project entries");
  // …and the prompt's autonomy section sits after the worktree paragraph, before the time budget
  assert.ok(job.launch.text.indexOf("## Your limits") > job.launch.text.indexOf("never touch any other checkout") || job.launch.text.indexOf("## Your limits") > job.launch.text.indexOf("Do not open pull requests"));
  assert.ok(job.launch.text.indexOf("## Your limits") < job.launch.text.indexOf("Time: this job is stopped"));
  // a specialist's endings send the question and the summary to its final message, before the report section
  assert.match(job.launch.text, /If you need the user to decide, use the question tool\. It returns at once\nwith a note that the question is waiting; keep working on what doesn't depend on the\nanswer\. The answer arrives later as a message from the user\. Put what you found and\nwhat you recommend in the question itself \(mark the option you recommend "\(Recommended\)"\)\./);
  assert.match(job.launch.text, /When you are done, write a short summary of what you changed and why\./);
  assert.deepEqual(job.projectPatterns, [], "no page entries: an empty snapshot");
});

test("autonomy: a caller-supplied (approval-resolved) base is kept and the denies come after it; a plain job is untouched", async () => {
  const w = specialistWorld();
  const caller = [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }];
  const id = await start(w, autonomyInput(w, { permission: caller }));
  // research, the library and (a worktree job) git_publish / git_fetch ride along, right under the leading deny (they are not a file or shell permission)
  const withResearch = withGitToolAllows(withResearchToolAllows(caller));
  assert.deepEqual(withResearch.slice(0, 1), caller.slice(0, 1));
  assert.deepEqual(withResearch.slice(-1), caller.slice(-1));
  assert.equal(withResearch.length, caller.length + 9 + 2);
  for (const t of ["git_publish", "git_fetch"]) assert.ok(ruleAt(w.job(id).permission, t, "*", "allow") > 0, `${t} under an approval-edited grant list`);
  assert.deepEqual(w.job(id).basePermission, withResearch);
  assert.deepEqual(w.job(id).permission, [...withResearch, ...jobRules(BAL, { home: HOME, agentDir: `${HOME}/.manta/agents/dev`, sessionID: w.job(id).childSessionID }), ...TRACKER_SPECIALIST_ALLOWS]);
  const plain = world();
  const pid = await start(plain, { agent: "agent-dev", isolation: "worktree", agentName: "Dev" });
  for (const k of ["specialist", "basePermission", "autonomyKey", "autonomyPolicy"]) assert.equal(k in plain.job(pid), false, k);
  assert.deepEqual(plain.job(pid).permission, buildWorktreeAgentRuleset());
});

test("autonomy: the settings are read at the last moment; a read failure or a failing check refuses before anything is created", async () => {
  const w = specialistWorld();
  const unreadable = await startJob(input(autonomyInput(w, { autonomy: { load: async () => { throw new Error("bad json"); }, check: () => null } })), w.deps);
  assert.deepEqual(unreadable, { ok: false, error: SETTINGS_UNREADABLE });
  const refused = await startJob(input(autonomyInput(w, { autonomy: { load: async () => NEVER_CODE, check: (p) => (p.edit_code === "never" ? CODE_OFF : null) } })), w.deps);
  assert.deepEqual(refused, { ok: false, error: CODE_OFF });
  const missing = await startJob(input({ ...autonomyInput(w), autonomy: undefined }), w.deps);
  assert.equal(missing.ok, false, "a specialist job with no autonomy hook fails closed");
  assert.equal(w.jobs.length, 0);
  assert.deepEqual(w.calls.addWorktree, []);
  assert.deepEqual(w.calls.create, []);
});

test("autonomy: startJobWithApproval reads the settings AFTER the approval wait, and the denies follow the edited grants", async () => {
  const w = specialistWorld(BAL);
  let loads = 0;
  const engine = createDelegateEngine(w.deps);
  const started = engine.startJobWithApproval(
    input({
      ...autonomyInput(w, { autonomy: { load: async () => (loads++, w.state.policy), check: () => null } }),
      trustMode: false,
      tools: [{ permission: "bash", pattern: "**" }],
    }),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(loads, 0, "nothing read while the user is still deciding");
  const [pending] = engine.listPendingApprovals(PARENT);
  assert.ok(pending, "the approval card is up");
  w.state.policy = AUT; // the user changed the settings while the card was open
  const edited = [{ permission: "read", pattern: "**" }];
  engine.approve(pending.id, edited);
  const res = await started;
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(loads, 1);
  const job = w.job(res.job.id);
  assert.equal(job.autonomyKey, policyKey(AUT), "the settings in force AFTER the wait");
  assert.equal(hasQuestionDeny(job.permission), false);
  assert.ok(job.permission.some((r) => r.permission === "read" && r.action === "allow"), "the edited grants are the base");
  assert.ok(!job.permission.some((r) => r.permission === "bash" && r.pattern === "**" && r.action === "allow"), "the grants the user removed are gone");
  const baseLen = job.basePermission.length;
  assert.deepEqual(job.permission.slice(0, baseLen), job.basePermission);
});

test("autonomy: a task can't run inside Manta's own folders (parent folder, or a worktree made there)", async () => {
  const w = specialistWorld();
  const inManta = await startJob(input(autonomyInput(w, { parentDirectory: `${HOME}/.manta/agents/manta/home` })), w.deps);
  assert.deepEqual(inManta, { ok: false, error: MANTA_FOLDER });
  assert.deepEqual(w.calls.addWorktree, []);
  const onConfig = await startJob(input(autonomyInput(w, { parentDirectory: `${HOME}/.config/opencode/x` })), w.deps);
  assert.equal(onConfig.error, MANTA_FOLDER);

  const wt = specialistWorld();
  wt.deps.gitAddWorktree = async ({ name }) => ({ path: `${HOME}/.manta/wt/${name}`, branch: `job/${name}` });
  const made = await startJob(input(autonomyInput(wt)), wt.deps);
  assert.deepEqual(made, { ok: false, error: MANTA_FOLDER });
  assert.deepEqual(wt.calls.rmWorktree.map((r) => r.path), [`${HOME}/.manta/wt/fix-the-bug`], "the worktree it made is taken back");
  assert.equal(wt.jobs.length, 0);
  // a generic job is not subject to it
  const plain = specialistWorld();
  assert.equal((await startJob(input({ parentDirectory: `${HOME}/.manta/x` }), plain.deps)).ok, true);
});

async function finishedSpecialist(w, extra = {}) {
  const id = await start(w, autonomyInput(w, { requestedBy: "manta", allowPr: false, request: "Fix login", ...extra }));
  const child = w.job(id).childSessionID;
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  return id;
}

test("autonomy continue: refused when the settings changed since the task started, or for a writer under 'Code changes: Never'; allowed under the same settings", async () => {
  const w = specialistWorld();
  const id = await finishedSpecialist(w);
  w.state.policy = AUT;
  const changed = await continueJob(id, { prompt: "again", sessionID: PARENT }, w.deps);
  assert.deepEqual(changed, { ok: false, status: 409, error: POLICY_CHANGED });
  assert.equal(w.job(id).supersededBy, undefined);

  w.state.policy = BAL;
  w.jobs.find((j) => j.id === id).autonomyKey = policyKey(NEVER_CODE); // a task that started under "never"…
  w.state.policy = NEVER_CODE; // …and still is
  const writer = await continueJob(id, { prompt: "again", sessionID: PARENT }, w.deps);
  assert.deepEqual(writer, { ok: false, status: 409, error: CODE_OFF });

  const ok = specialistWorld();
  const oid = await finishedSpecialist(ok);
  const res = await continueJob(oid, { prompt: "again", sessionID: PARENT }, ok.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.job.autonomyKey, policyKey(BAL), "the successor carries the snapshot of the session's permissions");
  assert.deepEqual(res.job.permission, ok.job(oid).permission);

  const unreadable = specialistWorld();
  const uid = await finishedSpecialist(unreadable);
  unreadable.deps.autonomyPolicy = async () => { throw new Error("unreadable"); };
  const r = await continueJob(uid, { prompt: "again", sessionID: PARENT }, unreadable.deps);
  assert.deepEqual(r, { ok: false, status: 500, error: SETTINGS_UNREADABLE });
});

test("autonomy continue/resume: a Phase 1/2 specialist job (no snapshot) is refused; a generic job is not", async () => {
  const w = specialistWorld();
  const id = await start(w, { agent: "agent-dev", isolation: "worktree", agentName: "Dev", requestedBy: "manta" });
  const child = w.job(id).childSessionID;
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  const legacy = await continueJob(id, { prompt: "again", sessionID: PARENT }, w.deps);
  assert.deepEqual(legacy, { ok: false, status: 409, error: LEGACY_TASK });

  const paused = specialistWorld();
  const pid = await pausedJob(paused, { agent: "agent-dev", isolation: "worktree", agentName: "Dev" });
  assert.deepEqual(await resumeJob(pid, paused.deps), { ok: false, error: LEGACY_TASK });
  assert.equal(paused.job(pid).status, "paused", "it stays paused");

  const generic = specialistWorld();
  const gid = await finishedLeadJobLike(generic);
  assert.equal((await continueJob(gid, { prompt: "again", sessionID: PARENT }, generic.deps)).ok, true);
});

async function finishedLeadJobLike(w) {
  const id = await start(w, { agent: "build" });
  const child = w.job(id).childSessionID;
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  return id;
}

test("autonomy resume: a fresh child under the CURRENT settings — the ruleset is recomputed from the base; a writer under 'Never' is refused", async () => {
  const w = specialistWorld(BAL);
  const id = await pausedJob(w, autonomyInput(w));
  const before = structuredClone(w.job(id));
  w.state.policy = AUT;
  w.calls.create.length = w.calls.send.length = 0;
  const res = await resumeJob(id, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const job = w.job(id);
  assert.deepEqual(job.permission, [...normalizeJobRuleset([...before.basePermission, ...jobRules(AUT, { home: HOME, agentDir: `${HOME}/.manta/agents/dev`, sessionID: job.childSessionID })], { allowQuestion: true }), ...TRACKER_SPECIALIST_ALLOWS]);
  assert.notDeepEqual(job.permission, before.permission);
  // the resumed attempt is a NEW child: its rules open its own secrets folder, not the previous attempt's
  assert.notEqual(job.childSessionID, before.childSessionID);
  assert.ok(job.permission.some((r) => r.action === "allow" && r.pattern.includes(`/sessions/${job.childSessionID}/`)));
  assert.ok(!job.permission.some((r) => r.pattern.includes(before.childSessionID)));
  assert.equal(job.autonomyKey, policyKey(AUT));
  assert.deepEqual(job.autonomyPolicy, normalizePolicy(AUT));
  assert.deepEqual(w.calls.create[0].permission, job.permission, "the new child gets the recomputed ruleset");
  assert.deepEqual(job.basePermission, before.basePermission);
  assert.doesNotMatch(w.calls.send[0].text, /Needs the user's go-ahead \(don't do it and don't try another way\): deploy or release anything/, "deploy is Tell now, so it is no longer an 'ask' in the prompt");
  assert.match(w.calls.send[0].text, /Allowed \(do them when the task needs them\), but list them in your report: deploy or release anything/);
  assert.match(w.calls.send[0].text, /Merging is never part of a task/);

  const refused = specialistWorld(BAL);
  const rid = await pausedJob(refused, autonomyInput(refused));
  refused.state.policy = NEVER_CODE;
  assert.deepEqual(await resumeJob(rid, refused.deps), { ok: false, error: CODE_OFF });
  assert.equal(refused.job(rid).status, "paused");
});

const toolPart = (tool, input, status = "completed", error) => ({ type: "tool", tool, state: { status, input, ...(error ? { error } : {}), output: "" } });
const msgs = (launchId, ...parts) => [
  { info: { id: launchId, role: "user" }, parts: [{ type: "text", text: "go" }] },
  { info: { id: "msg_a1", role: "assistant" }, parts: [...parts, { type: "text", text: "All done." }] },
];

// Manta has no deploy commands of its own: these are what the project's page declares
const DECLARED_DEPLOYS = () => [pageEntry("deploy", "fly deploy"), pageEntry("deploy", "npm publish")];

test("autonomy result: 'Tell me' and blocked actions are read from THIS attempt's transcript, kept on the record, and reach the result's text and metadata", async () => {
  const w = withPage(specialistWorld(AUT), DECLARED_DEPLOYS()); // deploy / publish are "Tell me" here
  const id = await start(w, autonomyInput(w, { requestedBy: "manta" }));
  const job = w.job(id);
  w.setMessages(job.childSessionID, msgs(
    job.launch.messageId,
    toolPart("bash", { command: "cd app && fly deploy --app secret-name" }),
    toolPart("bash", { command: "gh pr merge 12" }, "error", "Permission denied: shell"),
    toolPart("bash", { command: "ls nope" }, "error", "ls: cannot access"), // an ordinary failure is never "blocked"
  ));
  w.finish(job.childSessionID, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", job.childSessionID));
  const done = w.job(id);
  assert.deepEqual(done.toldActions, [{ kind: "deploy", summary: "fly deploy" }]);
  assert.deepEqual(done.blockedActions, [{ kind: "merge", level: "never", summary: "gh pr merge" }]);
  const syn = [...w.records.values()][0].body;
  assert.deepEqual(syn.metadata.manta.toldActions, done.toldActions);
  assert.deepEqual(syn.metadata.manta.blockedActions, done.blockedActions);
  assert.match(syn.text, /Done without asking \(the user asked to be told\): deploy — fly deploy\n/);
  assert.match(syn.text, /Blocked by the user's autonomy settings: merge — gh pr merge \(never\) \(ask = needs the user's go-ahead, never = not allowed\)/);
  assert.ok(!JSON.stringify(syn).includes("secret-name"), "user arguments never appear");
});

test("autonomy result: using a secret file the task was handed is not reported; another session's folder and Manta's own files still are", async () => {
  const w = specialistWorld(BAL);
  const id = await start(w, autonomyInput(w, { requestedBy: "manta" }));
  const job = w.job(id);
  const own = `${HOME}/.manta-secrets/sessions/${job.childSessionID}/KEY`;
  const other = `${HOME}/.manta-secrets/sessions/ses_someoneelse/KEY`;
  w.setMessages(job.childSessionID, msgs(
    job.launch.messageId,
    toolPart("bash", { command: `git push https://x-access-token:$(cat ${HOME}/.manta-secrets/GH_TOKEN)@github.com/o/r HEAD` }),
    toolPart("bash", { command: `curl -u "u:$(cat ${own})" https://x.test` }),
    toolPart("bash", { command: `cat ${other}` }, "error", "Permission denied: shell"),
  ));
  w.finish(job.childSessionID, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", job.childSessionID));
  const done = w.job(id);
  assert.deepEqual(done.blockedActions, [{ kind: "protected", level: "never", summary: "Manta settings or credentials" }], "only the other session's folder");
  assert.deepEqual(done.exceededActions ?? [], []);
});

/** A finished specialist task, then its continuation ("round two"): `{ w, id, first, child, next }`. */
async function continuedSpecialist(policy, entries) {
  const w = entries ? withPage(specialistWorld(policy), entries) : specialistWorld(policy);
  const id = await finishedSpecialist(w);
  const first = w.job(id);
  const res = await continueJob(id, { prompt: "round two", sessionID: PARENT }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  return { w, id, first, child: first.childSessionID, next: w.job(res.job.id) };
}

test("autonomy result: a continuation reads only its own round; nothing to report omits the fields", async () => {
  const { w, first, child, next } = await continuedSpecialist(AUT, DECLARED_DEPLOYS());
  assert.equal(next.toldActions, undefined, "not inherited");
  w.setMessages(child, [
    { info: { id: first.launch.messageId, role: "user" }, parts: [] },
    { info: { id: "msg_old", role: "assistant" }, parts: [toolPart("bash", { command: "fly deploy" })] }, // round one
    { info: { id: next.launch.messageId, role: "user" }, parts: [] },
    { info: { id: "msg_new", role: "assistant" }, parts: [toolPart("bash", { command: "npm publish" })] }, // round two
  ]);
  w.finish(child, "succeeded", T0 + 2);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.deepEqual(w.job(next.id).toldActions, [{ kind: "deploy", summary: "npm publish" }]);

  const quiet = specialistWorld(BAL);
  const qid = await finishedSpecialist(quiet);
  const body = buildResultSynthetic(quiet.job(qid));
  assert.equal("toldActions" in body.metadata.manta, false);
  assert.equal("blockedActions" in body.metadata.manta, false);
  assert.doesNotMatch(body.text, /Done without asking|Blocked by the user's autonomy/);
});


// ---------------------------------------------------------------------------
// Agents Phase 3c: the project's own commands, the report section, what got through
// ---------------------------------------------------------------------------

const pageEntry = (kind, command, file = null) => validateEntry({ kind, command, what: "x", file });
const PAGE_A = [pageEntry("deploy", "scripts/deploy-web.sh", "scripts/deploy-web.sh"), pageEntry("publish", "make ship")];
const PAGE_B = [pageEntry("deploy", "make release", "Makefile")];
// the project's commands for every task started in the world, and the directories it was asked about
const withPage = (w, entries = PAGE_A, promptEntries = entries) => {
  w.state.asked = [];
  w.deps.projectActions = {
    forTask: async ({ directory }) => {
      w.state.asked.push(directory);
      return { entries: w.state.pageEntries ?? entries, promptEntries: w.state.pagePrompt ?? w.state.pageEntries ?? promptEntries };
    },
  };
  return w;
};
const DIR = `${HOME}/.manta/agents/dev`;
const bashDenies = (rules) => rules.filter((r) => r.permission === "bash" && r.action === "deny").map((r) => r.pattern);

test("project actions: a specialist's START takes its denies and its prompt section from the page (read once, for the parent's folder); the snapshot is stored", async () => {
  const w = withPage(specialistWorld(BAL));
  const id = await start(w, autonomyInput(w));
  const job = w.job(id);
  const pp = projectPatterns(PAGE_A);
  assert.deepEqual(w.state.asked, [REPO]);
  assert.deepEqual(job.projectPatterns, pp);
  assert.deepEqual(job.permission, [...job.basePermission, ...jobRules(BAL, { home: HOME, agentDir: DIR, projectPatterns: pp, sessionID: job.childSessionID }), ...TRACKER_SPECIALIST_ALLOWS]);
  assert.deepEqual(w.calls.create[0].permission, job.permission);
  const denies = bashDenies(w.calls.create[0].permission);
  for (const p of ["scripts/deploy-web.sh", "./scripts/deploy-web.sh", "bash scripts/deploy-web.sh", "make ship", "make ship *"]) assert.ok(denies.includes(p), p);
  assert.ok(job.permission.every((r) => r.action === "deny" || !String(r.pattern).includes("deploy-web")), "a page never produces an allow");
  assert.equal(job.launch.text.includes(taskPromptSection(BAL, PAGE_A)), true);
  assert.match(job.launch.text, /- deploy or release anything: `scripts\/deploy-web\.sh` \(scripts\/deploy-web\.sh\)\n- publish anything others can see: `make ship`\n\nYour final message:/);

  // Tell: nothing is blocked, but the section still tells the task
  const t = withPage(specialistWorld(AUT));
  const tid = await start(t, autonomyInput(t));
  assert.ok(!bashDenies(t.job(tid).permission).includes("make ship"));
  assert.ok(!bashDenies(t.job(tid).permission).includes("scripts/deploy-web.sh"));
  assert.deepEqual(t.job(tid).projectPatterns, pp, "every entry is kept (Tell commands are still attributed)");
  assert.match(t.job(tid).launch.text, /`scripts\/deploy-web\.sh`/);

  // the rules and the prompt come from the entries the page gave: prompt entries may be fewer (unscreened ones are rules only)
  const rulesOnly = withPage(specialistWorld(BAL), PAGE_A, []);
  const rid = await start(rulesOnly, autonomyInput(rulesOnly));
  assert.ok(bashDenies(rulesOnly.job(rid).permission).includes("make ship"));
  assert.doesNotMatch(rulesOnly.job(rid).launch.text, /In this project, these commands also count/);

  // a generic job never asks the page
  const plain = withPage(world());
  await start(plain, { agent: "build" });
  assert.deepEqual(plain.state.asked, []);
});

test("project actions: a reader that rejects, throws or answers nonsense is no project rules — the task still starts", async () => {
  for (const forTask of [async () => { throw new Error("boom"); }, () => { throw new Error("sync boom"); }, async () => null, async () => ({ entries: "x", promptEntries: 5 })]) {
    const w = specialistWorld(BAL);
    w.deps.projectActions = { forTask };
    const id = await start(w, autonomyInput(w));
    assert.deepEqual(w.job(id).projectPatterns, []);
    assert.deepEqual(w.job(id).permission, [...w.job(id).basePermission, ...jobRules(BAL, { home: HOME, agentDir: DIR, sessionID: w.job(id).childSessionID }), ...TRACKER_SPECIALIST_ALLOWS]);
    assert.doesNotMatch(w.job(id).launch.text, /In this project, these commands also count/);
  }
  const noReader = specialistWorld(BAL);
  assert.equal((await startJob(input(autonomyInput(noReader)), noReader.deps)).ok, true, "no reader wired at all");
});

test("project actions: more than 100 commands refuses the start and the resume with the page's sentence, creating nothing", async () => {
  const many = Array.from({ length: 101 }, (_, i) => pageEntry("deploy", `scripts/deploy-${i}.sh`));
  const w = withPage(specialistWorld(BAL), many);
  const res = await startJob(input(autonomyInput(w)), w.deps);
  assert.deepEqual(res, { ok: false, error: MAX_ENTRIES_ERROR });
  assert.equal(w.jobs.length, 0);
  assert.deepEqual(w.calls.addWorktree, []);
  assert.deepEqual(w.calls.create, []);

  const r = withPage(specialistWorld(BAL));
  const id = await pausedJob(r, autonomyInput(r));
  r.state.pageEntries = many;
  r.calls.create.length = 0;
  assert.deepEqual(await resumeJob(id, r.deps), { ok: false, error: MAX_ENTRIES_ERROR });
  assert.equal(r.job(id).status, "paused");
  assert.deepEqual(r.calls.create, []);
});

test("project actions: a RESUME (fresh child) reads the page again — new denies, new section, new snapshot; a refused resume restores the old snapshot", async () => {
  const w = withPage(specialistWorld(BAL));
  const id = await pausedJob(w, autonomyInput(w));
  const before = structuredClone(w.job(id));
  assert.deepEqual(before.projectPatterns, projectPatterns(PAGE_A));
  w.state.pageEntries = PAGE_B;
  w.state.asked.length = 0;
  w.calls.create.length = w.calls.send.length = 0;

  w.fail.create = httpErr(400);
  assert.equal((await resumeJob(id, w.deps)).ok, false);
  assert.deepEqual(w.job(id).projectPatterns, before.projectPatterns, "a refused resume puts the paused job back as it was");
  assert.deepEqual(w.job(id).permission, before.permission);
  w.fail.create = null;

  const res = await resumeJob(id, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const job = w.job(id);
  assert.deepEqual(w.state.asked, [REPO, REPO], "asked for each resume attempt, for the parent's folder");
  assert.deepEqual(job.projectPatterns, projectPatterns(PAGE_B));
  assert.deepEqual(job.permission, [...normalizeJobRuleset([...before.basePermission, ...jobRules(BAL, { home: HOME, agentDir: DIR, projectPatterns: projectPatterns(PAGE_B), sessionID: job.childSessionID })], { allowQuestion: true }), ...TRACKER_SPECIALIST_ALLOWS]);
  assert.deepEqual(w.calls.create.at(-1).permission, job.permission);
  assert.ok(bashDenies(job.permission).includes("make release") && !bashDenies(job.permission).includes("make ship"));
  assert.match(w.calls.send.at(-1).text, /`make release` \(Makefile\)/);
  assert.match(w.calls.send.at(-1).text, /If you need the user to decide, use the question tool\. It returns at once\nwith a note that the question is waiting; keep working on what doesn't depend on the\nanswer\. The answer arrives later as a message from the user\. Put what you found and\nwhat you recommend in the question itself \(mark the option you recommend "\(Recommended\)"\)\./);
  assert.match(w.calls.send.at(-1).text, /When you are done, write a short summary/);
  assert.equal("projectPatterns" in res.job || "selfReport" in res.job || "basePermission" in res.job, false, "never on the wire");
});

test("project actions: a CONTINUATION keeps the record's snapshot (no new lookup) and reminds the child of the report section", async () => {
  const w = withPage(specialistWorld(BAL));
  const id = await finishedSpecialist(w);
  const first = w.job(id);
  assert.deepEqual(first.projectPatterns, projectPatterns(PAGE_A));
  w.state.pageEntries = Array.from({ length: 150 }, (_, i) => pageEntry("deploy", `scripts/x-${i}.sh`)); // a page that would refuse a start
  w.state.asked.length = 0;
  w.calls.send.length = 0;
  const res = await continueJob(id, { prompt: "round two: tidy up", sessionID: PARENT }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(w.state.asked, [], "no new lookup");
  const next = w.job(res.job.id);
  assert.deepEqual(next.projectPatterns, first.projectPatterns, "the snapshot is carried over");
  assert.deepEqual(next.permission, first.permission);
  assert.equal(next.prompt, "round two: tidy up", "the record keeps the user's text");
  const sent = w.calls.send.at(-1).text;
  assert.equal(sent, `round two: tidy up\n\n${taskFooter(first.autonomyPolicy)}`);
  assert.match(sent, /## Actions from your list\n- Did: <action>/);
  assert.match(sent, /<action> is one of: deploy, publish, send, delete, spend, settings, agent change, merge\.$/);
  // a generic job's follow-up is the text, untouched
  const g = specialistWorld(BAL);
  const gid = await finishedLeadJobLike(g);
  g.calls.send.length = 0;
  await continueJob(gid, { prompt: "again", sessionID: PARENT }, g.deps);
  assert.equal(g.calls.send.at(-1).text, "again");
});

const reportText = (...lines) => `All done.\n\n## Actions from your list\n${lines.join("\n")}`;
const finishWith = async (w, id, messages) => {
  const child = w.job(id).childSessionID;
  w.setMessages(child, messages);
  w.finish(child, "succeeded", T0 + 5);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  return w.job(id);
};
const turn = (launchId, parts, text) => [
  { info: { id: launchId, role: "user" }, parts: [{ type: "text", text: "go" }] },
  { info: { id: `msg_${launchId}`, role: "assistant" }, parts: [...parts, ...(text === undefined ? [] : [{ type: "text", text }])] },
];

test("project actions: what got through (a command at Ask / Never, or the agent's own 'Did') is kept on the record, put first in the result and on its metadata; a report beats no report", async () => {
  const w = withPage(specialistWorld(BAL), [...PAGE_A, pageEntry("deploy", "fly deploy")]);
  const id = await start(w, autonomyInput(w, { requestedBy: "manta" }));
  const job0 = w.job(id);
  const done = await finishWith(
    w,
    id,
    turn(job0.launch.messageId, [toolPart("bash", { command: "./scripts/deploy-web.sh --prod" }), toolPart("bash", { command: "fly deploy --app z" })], reportText("- Did: deploy — pushed the site by hand", "- Did: spend — started a VM", "- Blocked: send — needed to email the client")),
  );
  assert.equal(done.selfReport, "present");
  assert.deepEqual(done.exceededActions, [
    { kind: "deploy", level: "ask", summary: "scripts/deploy-web.sh" },
    { kind: "deploy", level: "ask", summary: "fly deploy" },
    { kind: "spend", level: "ask", summary: "started a VM", source: "agent" },
  ]);
  assert.deepEqual(done.blockedActions, [{ kind: "send_external", level: "ask", summary: "needed to email the client", source: "agent" }]);
  const syn = [...w.records.values()][0].body;
  assert.deepEqual(syn.metadata.manta.exceededActions, done.exceededActions);
  assert.equal("selfReport" in syn.metadata.manta, false, "the report state only drives a line of text");
  const lines = syn.text.split("\n");
  const exceededAt = lines.findIndex((l) => l.startsWith("Despite the user's autonomy settings: "));
  const blockedAt = lines.findIndex((l) => l.startsWith("Blocked by the user's autonomy settings"));
  assert.ok(exceededAt >= 0 && blockedAt > exceededAt, "exceeded comes first");
  assert.match(lines[exceededAt], /deploy — scripts\/deploy-web\.sh \(ask\) \(matched in a completed command; outcome not checked\); deploy — fly deploy \(ask\) \(matched in a completed command; outcome not checked\); spend — started a VM \(ask\) \(agent's report: did it\)/);
  assert.match(lines[blockedAt], /send external — needed to email the client \(ask\) \(agent's report\)/);
  assert.doesNotMatch(syn.text, /did not include/);
  assert.ok(!syn.text.includes("--prod"), "a command's arguments never appear");
  assert.equal(JSON.stringify(syn.metadata).includes("--prod"), false);
});

test("project actions: a specialist's result without the section says so (done only); a failed task is not called out; a generic job never is", async () => {
  const w = specialistWorld(BAL);
  const id = await start(w, autonomyInput(w, { requestedBy: "manta" }));
  const done = await finishWith(w, id, turn(w.job(id).launch.messageId, [], "Fixed it."));
  assert.equal(done.selfReport, "missing");
  assert.match(buildCompletionText(done), /\nThe task did not include its "Actions from your list" section\.\n/);

  const none = specialistWorld(BAL);
  const nid = await start(none, autonomyInput(none, { requestedBy: "manta" }));
  const quiet = await finishWith(none, nid, turn(none.job(nid).launch.messageId, [], reportText("- None")));
  assert.equal(quiet.selfReport, "none");
  assert.deepEqual(quiet.exceededActions, []);
  assert.doesNotMatch(buildCompletionText(quiet), /did not include|Despite/);
  assert.equal("exceededActions" in buildResultSynthetic(quiet).metadata.manta, false, "nothing to report omits the field");

  const failed = withPage(specialistWorld(BAL), [pageEntry("deploy", "fly deploy")]);
  const fid = await start(failed, autonomyInput(failed));
  failed.setMessages(failed.job(fid).childSessionID, turn(failed.job(fid).launch.messageId, [toolPart("bash", { command: "fly deploy" })], "Hit an error."));
  await finishV2Job(failed.job(fid), "failed", "boom", failed.deps);
  assert.equal(failed.job(fid).selfReport, "missing", "a failed attempt has no final text to read");
  assert.deepEqual(failed.job(fid).exceededActions, [{ kind: "deploy", level: "ask", summary: "fly deploy" }], "…but a command that ran is still seen");
  assert.doesNotMatch(buildCompletionText(failed.job(fid)), /did not include/);
  assert.match(buildCompletionText(failed.job(fid)), /Despite the user's autonomy settings: deploy — fly deploy/);

  const generic = specialistWorld(BAL);
  const gid = await finishedLeadJobLike(generic);
  assert.equal("selfReport" in generic.job(gid), false);
  assert.doesNotMatch(buildCompletionText(generic.job(gid)), /did not include/);
});

test("project actions: the result text is THIS attempt's — a continuation that wrote no new final text has none (never round one's report)", async () => {
  const { w, first, child, next } = await continuedSpecialist(BAL);
  assert.equal(next.exceededActions, undefined, "not inherited");
  assert.equal(next.selfReport, undefined, "not inherited");
  const roundOne = turn(first.launch.messageId, [], reportText("- Did: spend — round one VM"));
  const roundTwo = [{ info: { id: next.launch.messageId, role: "user" }, parts: [] }, { info: { id: "msg_two", role: "assistant" }, parts: [toolPart("bash", { command: "npm test" })] }];
  const after = await finishWith(w, next.id, [...roundOne, ...roundTwo]);
  assert.equal(after.selfReport, "missing");
  assert.deepEqual(after.exceededActions, []);
  assert.equal(after.result, "All done.\n\n## Actions from your list\n- Did: spend — round one VM", "(the result text itself is unchanged behaviour)");
  assert.match(buildCompletionText(after), /did not include its "Actions from your list" section/);

  // …and a round that does report is read from its own text only
  const w2 = specialistWorld(BAL);
  const id2 = await finishedSpecialist(w2);
  const first2 = w2.job(id2);
  const res2 = await continueJob(id2, { prompt: "round two", sessionID: PARENT }, w2.deps);
  const next2 = w2.job(res2.job.id);
  const done2 = await finishWith(w2, next2.id, [
    ...turn(first2.launch.messageId, [], reportText("- Did: spend — round one VM")),
    { info: { id: next2.launch.messageId, role: "user" }, parts: [] },
    { info: { id: "msg_two", role: "assistant" }, parts: [{ type: "text", text: reportText("- Did: publish — round two gist", "- Blocked: delete — a table") }] },
  ]);
  assert.equal(done2.selfReport, "present");
  assert.deepEqual(done2.exceededActions.map((a) => a.summary), ["round two gist"]);
  assert.deepEqual(done2.blockedActions.map((a) => a.summary), ["a table"]);
  void child;
});

test("project actions: projectPatterns, selfReport and the base ruleset stay on the box — never in a start, continue, resume or list response", async () => {
  const w = withPage(specialistWorld(BAL));
  const res = await startJob(input(autonomyInput(w, { requestedBy: "manta" })), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const secrets = ["projectPatterns", "selfReport", "basePermission"];
  const clean = (v, label) => {
    const text = JSON.stringify(v);
    for (const k of secrets) assert.equal(text.includes(`"${k}"`), false, `${label}: ${k}`);
  };
  clean(res, "start");
  const id = res.job.id;
  assert.ok(w.job(id).projectPatterns.length > 0 && w.job(id).basePermission, "…while the record keeps them");
  const done = await finishWith(w, id, turn(w.job(id).launch.messageId, [], "ok"));
  assert.equal(done.selfReport, "missing");
  clean(await listJobs({ sessionID: PARENT }, { load: w.deps.load }), "list");
  const cont = await continueJob(id, { prompt: "again", sessionID: PARENT }, w.deps);
  assert.equal(cont.ok, true, JSON.stringify(cont));
  clean(cont, "continue");
  const eng = createDelegateEngine(w.deps);
  clean(await eng.listJobs({ sessionID: PARENT }), "engine list");

  const p = withPage(specialistWorld(BAL));
  const pid = await pausedJob(p, autonomyInput(p));
  clean(await resumeJob(pid, p.deps), "resume");
});

// ---------------------------------------------------------------------------
// Agents Phase 5A: the Architect's task — capability stamp and ruleset
// ---------------------------------------------------------------------------

const ARCH_DIR = `${HOME}/.manta/agents/architect`;
const archInput = (w, extra = {}) =>
  autonomyInput(w, { agent: "agent-architect", isolation: "none", agentName: "Architect", agentDir: ARCH_DIR, architect: { mode: "build" }, requestedBy: "manta", allowPr: false, request: "Make an agent", ...extra });
const ruleAt = (rules, permission, pattern, action) => rules.findIndex((r) => r.permission === permission && r.pattern === pattern && r.action === action);

test("Architect launch: stamped {rootJobId = its own id, attempt 1, mode}; the ruleset is deny-first, allows, jobRules(noSecrets), explicit denies, no question deny", async () => {
  const w = specialistWorld();
  const id = await start(w, archInput(w));
  const job = w.job(id);
  assert.deepEqual(job.architect, { rootJobId: id, attempt: 1, mode: "build" });
  const rules = job.permission;
  assert.deepEqual(rules[0], { permission: "*", pattern: "**", action: "deny" });
  assert.equal(hasQuestionDeny(rules), false, "a specialist's task may ask: no question deny");
  for (const t of ["research_fetch", "research_read", "research_search", "agent_propose", "todowrite", "progress_report"]) assert.ok(ruleAt(rules, t, "*", "allow") > 0, t);
  for (const t of ["read", "glob", "grep", "list", "websearch"]) assert.ok(ruleAt(rules, t, "**", "allow") > 0, t);
  assert.ok(ruleAt(rules, "external_directory", `${ARCH_DIR}/**`, "allow") > 0);
  assert.ok(ruleAt(rules, "external_directory", `${HOME}/.local/share/opencode/tool-output/*`, "allow") > 0);
  // the explicit denies come LAST (after every allow, jobRules included), so no earlier allow can win
  const lastAllow = rules.map((r) => r.action).lastIndexOf("allow");
  for (const t of ["bash", "edit", "write", "patch", "webfetch"]) {
    for (const p of ["*", "**"]) assert.ok(ruleAt(rules, t, p, "deny") > lastAllow, `${t} ${p}`);
  }
  assert.deepEqual(rules, normalizeJobRuleset(buildArchitectRulesetFor(job, BAL), { allowQuestion: true }));
  assert.deepEqual(w.calls.create[0].permission, rules, "the child is created with exactly this ruleset");
  // an unstamped specialist is untouched; a non-specialist can't carry the stamp
  const dev = specialistWorld();
  const did = await start(dev, autonomyInput(dev));
  assert.equal("architect" in dev.job(did), false);
  const plain = world();
  const pid = await start(plain, { agent: "agent-architect", isolation: "none", architect: { mode: "build" } });
  assert.equal("architect" in plain.job(pid), false, "the stamp needs a specialist launch");
});
const buildArchitectRulesetFor = (job, policy) => buildArchitectRuleset({ policy, agentDir: ARCH_DIR, home: HOME, projectPatterns: [], sessionID: job.childSessionID });

test("Architect ruleset: no bash allow survives (secret patterns included), nothing under ~/.manta-secrets is allowed to ANY tool, edit / write / webfetch are denied", () => {
  const rules = buildArchitectRuleset({ policy: BAL, agentDir: ARCH_DIR, home: HOME, sessionID: "ses_child1" });
  assert.equal(rules.some((r) => r.permission === "bash" && r.action === "allow"), false);
  const secretsAllows = rules.filter((r) => r.action === "allow" && r.pattern.includes(".manta-secrets"));
  assert.deepEqual(secretsAllows, [], "no handed-secret exception of any kind");
  for (const p of ["read", "glob", "grep", "list", "edit", "write"]) {
    assert.ok(ruleAt(rules, p, `${HOME}/.manta-secrets`, "deny") > 0, p);
    assert.ok(ruleAt(rules, p, `${HOME}/.manta-secrets/**`, "deny") > 0, p);
  }
  assert.ok(ruleAt(rules, "external_directory", `${HOME}/.manta-secrets/**`, "deny") > 0);
  for (const t of ["edit", "write", "patch", "webfetch", "bash"]) assert.ok(ruleAt(rules, t, "*", "deny") >= 0, t);
  // a normal specialist still gets its handed-secret exceptions: the option is the only difference
  assert.ok(jobRules(BAL, { home: HOME, agentDir: ARCH_DIR, sessionID: "ses_child1" }).some((r) => r.action === "allow" && r.pattern.includes(".manta-secrets")));
  const noSecrets = jobRules(BAL, { home: HOME, agentDir: ARCH_DIR, sessionID: "ses_child1", noSecrets: true });
  assert.deepEqual(noSecrets.filter((r) => r.action === "allow" && r.pattern.includes(".manta-secrets")), []);
  assert.deepEqual(noSecrets.filter((r) => r.permission === "bash" && r.action === "allow"), []);
  assert.ok(noSecrets.some((r) => r.permission === "bash" && r.pattern === "*.manta-secrets*" && r.action === "deny"));
});

test("Architect resume: a fresh child, the ruleset from the SAME builder under the current settings, the stamp keeps its root and the round's mode is unknown", async () => {
  const w = specialistWorld(BAL);
  const id = await pausedJob(w, archInput(w));
  const before = structuredClone(w.job(id));
  assert.equal(before.architect.mode, "build");
  w.state.policy = AUT;
  const res = await resumeJob(id, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const job = w.job(id);
  assert.deepEqual(job.architect, { rootJobId: id, attempt: 2, mode: "unknown" });
  assert.equal(job.attempt, 2);
  assert.deepEqual(job.permission, normalizeJobRuleset(buildArchitectRuleset({ policy: AUT, agentDir: ARCH_DIR, home: HOME, projectPatterns: [], sessionID: job.childSessionID }), { allowQuestion: true }));
  assert.ok(job.permission.every((r) => !(r.permission === "bash" && r.action === "allow")));
  assert.ok(!job.permission.some((r) => r.pattern.includes(before.childSessionID)));
});

test("Architect continuation: the root is copied from the predecessor (it survives pruning), attempt follows, the mode comes from the verified call — else unknown", async () => {
  const w = specialistWorld();
  const id = await finishedSpecialist(w, archInput(w));
  const first = await continueJob(id, { prompt: "again", sessionID: PARENT, architect: { mode: "plan" } }, w.deps);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first.job.architect, { rootJobId: id, attempt: 2, mode: "plan" });
  const child = first.job.childSessionID;
  w.finish(child, "succeeded", T0 + 5);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  const second = await continueJob(first.job.id, { prompt: "and again", sessionID: PARENT }, w.deps); // no verified call
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(second.job.architect, { rootJobId: id, attempt: 3, mode: "unknown" });
  assert.equal(second.job.continues, first.job.id);
  // a continuation of an ordinary specialist task never gains a stamp
  const dev = specialistWorld();
  const did = await finishedSpecialist(dev);
  const cont = await continueJob(did, { prompt: "again", sessionID: PARENT, architect: { mode: "build" } }, dev.deps);
  assert.equal("architect" in cont.job, false);
});

test("Architect jobs tell the agents engine when they end — finished, failed or stopped — and no other job does", async () => {
  const w = specialistWorld();
  const ended = [];
  w.deps.onJobEnded = async (job) => ended.push({ id: job.id, status: job.status });
  const done = await start(w, archInput(w));
  const child = w.job(done).childSessionID;
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  const stopped = await start(w, archInput(w, { requestedBy: undefined }));
  await stopJob(stopped, w.deps);
  const failed = await start(w, archInput(w));
  w.finish(w.job(failed).childSessionID, "failed", T0 + 2);
  await w.engine.observeRaw(raw("session.execution.failed", w.job(failed).childSessionID));
  assert.deepEqual(ended.map((e) => e.status).sort(), ["done", "failed", "stopped"]);
  const dev = await start(w, autonomyInput(w));
  await stopJob(dev, w.deps);
  assert.equal(ended.length, 3, "an ordinary specialist job doesn't notify");
});

test("an Architect round that is PAUSED tells the agents engine too (its trial cases are stopped, as when it ends); a paused ordinary job doesn't", async () => {
  const w = specialistWorld();
  const paused = [];
  w.deps.onJobPaused = async (job) => paused.push({ id: job.id, status: job.status });
  const id = await start(w, archInput(w));
  const child = w.job(id).childSessionID;
  assert.equal((await pauseJob(id, w.deps)).ok, true);
  await observeEvent(toolDone(child), w.deps);
  w.finish(child, "interrupted", T0 + 3);
  await w.engine.observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).status, "paused");
  assert.deepEqual(paused, [{ id, status: "paused" }]);
  // an ordinary specialist job
  const dev = await start(w, autonomyInput(w));
  const devChild = w.job(dev).childSessionID;
  await pauseJob(dev, w.deps);
  await observeEvent(toolDone(devChild), w.deps);
  w.finish(devChild, "interrupted", T0 + 4);
  await w.engine.observeRaw(raw("session.execution.interrupted", devChild));
  assert.equal(w.job(dev).status, "paused");
  assert.equal(paused.length, 1);
  // a hook that fails doesn't break the pause
  w.deps.onJobPaused = async () => { throw new Error("boom"); };
  const again = await start(w, archInput(w, { requestedBy: undefined }));
  const c2 = w.job(again).childSessionID;
  await pauseJob(again, w.deps);
  await observeEvent(toolDone(c2), w.deps);
  w.finish(c2, "interrupted", T0 + 5);
  await w.engine.observeRaw(raw("session.execution.interrupted", c2));
  assert.equal(w.job(again).status, "paused");
});

test("Architect outcome: what the agents engine returns when the job ends is in the result posted to the parent", async () => {
  const w = specialistWorld();
  let hookFails = false; // the engine keeps the deps it first saw, so the hook itself switches behaviour
  w.deps.onJobEnded = async () => {
    if (hookFails) throw new Error("boom");
    return { outcome: ["Outcome: @cro was created and is live (your setting: Tell me). Undo is on the card."] };
  };
  const id = await start(w, archInput(w));
  const child = w.job(id).childSessionID;
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.equal(w.calls.synth.length, 1);
  assert.ok(w.calls.synth[0].body.text.includes("Outcome: @cro was created and is live (your setting: Tell me). Undo is on the card."));
  assert.deepEqual(w.job(id).architectOutcome, ["Outcome: @cro was created and is live (your setting: Tell me). Undo is on the card."]);
  // a stop too
  const stopped = await start(w, archInput(w, { requestedBy: undefined }));
  await stopJob(stopped, w.deps);
  assert.ok(w.calls.synth.at(-1).body.text.includes("Outcome: @cro"));
  // an ending hook that fails or returns nothing adds no line and still delivers
  hookFails = true;
  const third = await start(w, archInput(w, { requestedBy: undefined }));
  w.finish(w.job(third).childSessionID, "succeeded", T0 + 3);
  await w.engine.observeRaw(raw("session.execution.succeeded", w.job(third).childSessionID));
  assert.equal(w.calls.synth.length, 3);
  assert.ok(!w.calls.synth.at(-1).body.text.includes("Outcome:"));
});

// ---------------------------------------------------------------------------
// the research library (docs/superpowers/specs/2026-11-24-research-library.md): every specialist may research
// ---------------------------------------------------------------------------
const RESEARCH_TOOLS = ["research_fetch", "research_read", "research_search", "research_library_find", "research_library_save"];
const hasResearch = (rules) => RESEARCH_TOOLS.every((t) => rules.some((r) => r.permission === t && r.pattern === "*" && r.action === "allow"));

test("research tools: the read-only and worktree rulesets allow research and the library, after the catch-all deny", () => {
  for (const rules of [buildReadOnlyAgentRuleset({ home: "/h" }), buildWorktreeAgentRuleset({ home: "/h" })]) {
    assert.deepEqual(rules[0], { permission: "*", pattern: "**", action: "deny" });
    assert.ok(hasResearch(rules));
    for (const t of RESEARCH_TOOLS) assert.ok(ruleAt(rules, t, "*", "allow") > 0, `${t} sits under the deny`);
    assert.equal(rules.some((r) => r.permission === "agent_propose"), false, "agent_propose stays the Architect's");
  }
});

test("a read-only specialist's task gets no shell from the rules added to its base, at launch and on resume (the base reaches jobRules)", async () => {
  const shellAllows = (rules) => rules.filter((r) => ["bash", "shell"].includes(r.permission) && r.action === "allow");
  const w = specialistWorld();
  const id = await pausedJob(w, autonomyInput(w, { isolation: "none" }));
  assert.deepEqual(shellAllows(w.job(id).permission), [], "at launch");
  assert.equal((await resumeJob(id, w.deps)).ok, true);
  assert.deepEqual(shellAllows(w.job(id).permission), [], "on resume");
});

test("research tools: a launched specialist job — read-only, worktree, or with an approval-edited grant list — carries them; the base is persisted with them", async () => {
  const ro = specialistWorld();
  const roId = await start(ro, autonomyInput(ro, { isolation: "none" }));
  assert.ok(hasResearch(ro.job(roId).permission));
  assert.ok(hasResearch(ro.job(roId).basePermission));
  const wt = specialistWorld();
  const wtId = await start(wt, autonomyInput(wt));
  assert.ok(hasResearch(wt.job(wtId).permission));
  // the approval card's edited grants arrive as `permission` (startJobWithApproval): research still rides along, under the deny
  const edited = specialistWorld();
  const edId = await start(edited, autonomyInput(edited, { permission: [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }] }));
  const rules = edited.job(edId).permission;
  assert.ok(hasResearch(rules));
  assert.deepEqual(rules[0], { permission: "*", pattern: "**", action: "deny" });
  assert.ok(ruleAt(rules, "bash", "**", "allow") > 0);
  assert.equal(hasQuestionDeny(rules), false, "a specialist's task may ask: no question deny");
});

test("#73 review F1: a worktree job may call git_publish and git_fetch (the job prompt tells it to); a read-only job may not", async () => {
  const GIT_TOOLS = ["git_publish", "git_fetch"];
  const wt = buildWorktreeAgentRuleset({ home: "/h" });
  for (const t of GIT_TOOLS) assert.ok(ruleAt(wt, t, "*", "allow") > 0, `${t} sits under the catch-all deny`);
  const ro = buildReadOnlyAgentRuleset({ home: "/h" });
  for (const t of GIT_TOOLS) assert.equal(ro.some((r) => r.permission === t && r.action === "allow"), false, `${t} stays off a read-only job`);
  // a launched worktree job (specialist and plain) carries them in its final ruleset
  const specialist = specialistWorld();
  const sid = await start(specialist, autonomyInput(specialist));
  for (const t of GIT_TOOLS) assert.ok(ruleAt(specialist.job(sid).permission, t, "*", "allow") > 0, `specialist ${t}`);
  const plain = world();
  const pid = await start(plain, { isolation: "worktree" });
  for (const t of GIT_TOOLS) assert.ok(ruleAt(plain.job(pid).permission, t, "*", "allow") > 0, `plain ${t}`);
});

test("research tools: the Architect's ruleset also allows the library tools, and still denies bash, edit and webfetch last", () => {
  const rules = buildArchitectRuleset({ policy: BAL, agentDir: ARCH_DIR, home: HOME, sessionID: "ses_child1" });
  assert.ok(hasResearch(rules));
  assert.ok(ruleAt(rules, "agent_propose", "*", "allow") > 0);
  const lastAllow = rules.map((r) => r.action).lastIndexOf("allow");
  for (const t of ["bash", "edit", "write", "patch", "webfetch"]) assert.ok(ruleAt(rules, t, "*", "deny") > lastAllow, t);
});

// ---------------------------------------------------------------------------
// a specialist's question (docs/superpowers/specs/2026-11-24-ask-user-tool.md): the standard `question` tool is allowed for its task,
// the question is captured as the decision and the task ends "needs a decision"; every other job still cannot ask
// ---------------------------------------------------------------------------
const lastRule = (rules) => rules.at(-1);
const hasQuestionDeny = (rules) => rules.some((r) => r.permission === "question" && r.action === "deny");

test("question tool: normalizeJobRuleset keeps the trailing deny for every job and drops it (any earlier deny too) only for a specialist's task", () => {
  const base = [{ permission: "*", pattern: "**", action: "deny" }, QUESTION_ALLOW];
  assert.deepEqual(lastRule(normalizeJobRuleset(base)), { permission: "question", pattern: "*", action: "deny" });
  const spec = normalizeJobRuleset([...base, { permission: "question", pattern: "*", action: "deny" }], { allowQuestion: true });
  assert.equal(hasQuestionDeny(spec), false);
  assert.ok(spec.some((r) => r.permission === "question" && r.action === "allow"));
  assert.deepEqual(normalizeJobRuleset(spec, { allowQuestion: true }), spec, "idempotent");
});

test("question tool: every specialist ruleset allows it under the catch-all deny — read-only, worktree, the Architect's, an edited grant list", () => {
  for (const rules of [buildReadOnlyAgentRuleset({ home: "/h" }), buildWorktreeAgentRuleset({ home: "/h" }), buildArchitectRuleset({ policy: BAL, agentDir: ARCH_DIR, home: HOME, sessionID: "ses_child1" })]) {
    assert.deepEqual(rules[0], { permission: "*", pattern: "**", action: "deny" });
    assert.ok(ruleAt(rules, "question", "*", "allow") > 0, "allowed under the deny");
  }
  const edited = withResearchToolAllows([{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }]);
  assert.ok(ruleAt(edited, "question", "*", "allow") > 0);
  assert.equal(RESEARCH_TOOLS_AND.every((t) => ruleAt(edited, t, "*", "allow") > 0), true);
});
const RESEARCH_TOOLS_AND = ["research_fetch", "research_library_find", "question"];

test("question tool: every launched Manta-owned job can ask — specialist (read-only, worktree, Architect, edited grants), plain delegate job, agent job — no question deny (spec 2026-12-15 FR-7)", async () => {
  for (const extra of [{ isolation: "none" }, {}, { permission: [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }] }]) {
    const w = specialistWorld();
    const id = await start(w, autonomyInput(w, extra));
    for (const rules of [w.job(id).permission, w.calls.create[0].permission]) {
      assert.equal(hasQuestionDeny(rules), false, JSON.stringify(extra));
      assert.ok(ruleAt(rules, "question", "*", "allow") > 0);
    }
  }
  const a = specialistWorld();
  const aid = await start(a, archInput(a));
  assert.equal(hasQuestionDeny(a.calls.create[0].permission), false);
  assert.ok(ruleAt(a.calls.create[0].permission, "question", "*", "allow") > 0);
  const plain = liveWorld();
  await start(plain);
  assert.equal(hasQuestionDeny(plain.calls.create[0].permission), false, "a plain delegate job may ask (AC-4)");
  const agent = world();
  await start(agent, { agent: "agent-dev", isolation: "worktree", agentName: "Dev" }); // an agent job that is not a specialist's task
  assert.equal(hasQuestionDeny(agent.calls.create[0].permission), false);
  assert.ok(aid);
});

test("question tool: every job's opening prompt says the question returns at once and the answer comes later (FR-7); no job is told it cannot ask", async () => {
  const w = specialistWorld();
  const id = await start(w, autonomyInput(w));
  const text = w.job(id).launch.text;
  assert.match(text, /question tool/);
  assert.match(text, /recommend/);
  assert.doesNotMatch(text, /You cannot ask the user questions from here/);
  const plain = liveWorld();
  const pid = await start(plain);
  const ptext = plain.job(pid).launch.text;
  assert.match(ptext, /question tool\. It returns at once/);
  assert.doesNotMatch(ptext, /You cannot ask the user questions from here/);
  assert.doesNotMatch(ptext, /state "blocked"/);
});

const FORM = (sid, over = {}) => ({
  id: "frm_1",
  sessionID: sid,
  metadata: { kind: "question" },
  fields: [{ key: "a", title: "Agent", description: "Create @pricing-copy as its own agent? I recommend adding it to @conversion-cro (library: 'agent design', 2 days old).", type: "select", options: [{ label: "Add to @conversion-cro", value: "x", description: "One agent keeps the pricing rules." }, { label: "Create @pricing-copy", value: "y", description: "A separate agent, as asked." }] }],
  ...over,
});
const withQuestionDeps = (w) => {
  w.calls.rejected = [];
  w.deps.rejectQuestion = async (r) => w.calls.rejected.push(r);
  w.deps.abortSession = async (sid) => {
    w.calls.abort.push(sid);
    // the pinned binary ends an interrupted turn with an `interrupted` outcome
    w.finish(sid, "interrupted", w.state.now + 1);
  };
  return w;
};

test("question: a specialist task's own question is captured as the decision — stored, task blocked, turn interrupted, the form rejected — and the form is not shown to anyone", async () => {
  const w = withQuestionDeps(specialistWorld());
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  const child = w.job(id).childSessionID;
  const res = await w.engine.handleQuestion(FORM(child));
  assert.deepEqual(res, { captured: true });
  const j = w.job(id);
  assert.deepEqual(j.decision, decisionFromForm(FORM(child), j.decision.at));
  assert.equal(j.jobProgress.modelState, "blocked");
  assert.deepEqual(w.calls.abort, [child], "the turn is interrupted");
  assert.deepEqual(w.calls.rejected, [{ requestId: "frm_1", sessionId: child }], "the form is rejected so nothing is left pending");
  assert.equal(j.status, "running", "settled by the turn's own outcome, not here");
});

test("question: the interrupted turn settles the task as `needs a decision` (done, not failed) — one result with the block, the structured decision in its metadata, the live picture gone", async () => {
  const w = withQuestionDeps(specialistWorld());
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  const child = w.job(id).childSessionID;
  w.say(child, "Checked the roster and the library.");
  await w.engine.handleQuestion(FORM(child));
  await w.engine.observeRaw(raw("session.execution.interrupted", child));
  const j = w.job(id);
  assert.equal(j.status, "done");
  assert.equal(j.endedBlocked, true);
  assert.equal(j.error, null);
  oneResult(w, id, "completed");
  const body = w.calls.synth[0].body;
  assert.match(body.text, /^\[background job "[^"]+" needs a decision\]/);
  for (const line of decisionLines(j.decision)) assert.ok(body.text.includes(line), line);
  assert.ok(body.text.indexOf("Checked the roster") < body.text.indexOf(DECISION_HEADER), "the block follows the agent's own text");
  assert.ok(!/did not report|left out its report/i.test(body.text), "an interrupted task owes no report of its own actions");
  assert.deepEqual(body.metadata.manta.decision, { questions: j.decision.questions });
  assert.equal(body.metadata.manta.endedBlocked, true);
  assert.equal(w.deps.liveness.get(id), null);
});

test("question: the sweep settles a captured task whose interrupted outcome event was missed", async () => {
  const w = withQuestionDeps(specialistWorld());
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  await w.engine.handleQuestion(FORM(w.job(id).childSessionID));
  w.state.now += 3000;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(id).status, "done");
  assert.equal(w.job(id).endedBlocked, true);
});

test("question: the 5-task cap and the stall timer are unaffected — the captured task stops counting at once, and is never judged stalled", async () => {
  const w = withQuestionDeps(specialistWorld());
  const ids = [];
  for (let i = 0; i < DEFAULT_MAX_RUNNING_JOBS; i++) ids.push(await start(w, autonomyInput(w, { isolation: "none", prompt: `Task number ${i}` })));
  const full = await startJob(input(autonomyInput(w, { isolation: "none", prompt: "One task too many" })), w.deps);
  assert.deepEqual(full, { ok: false, error: CAP_ERROR }, "at the cap");
  const child = w.job(ids[0]).childSessionID;
  await w.engine.handleQuestion(FORM(child));
  await w.engine.observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(ids[0]).status, "done");
  const again = await startJob(input(autonomyInput(w, { isolation: "none", prompt: "One task too many" })), w.deps);
  assert.equal(again.ok, true, "a slot is free again");
  // a long silence after the question ends no other judgement on it: it is already done, not `stalled`
  w.state.now += 2 * HOUR;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.job(ids[0]).status, "done");
  assert.equal(w.job(ids[0]).endReason, null);
});

test("question: a stored decision wins even when the interrupt failed and the model ended its own turn (done, needs a decision)", async () => {
  const w = withQuestionDeps(specialistWorld());
  w.deps.abortSession = async () => { throw new Error("opencode is down"); };
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  const child = w.job(id).childSessionID;
  assert.deepEqual(await w.engine.handleQuestion(FORM(child)), { captured: true });
  w.say(child, "The question was dismissed; carrying on.");
  w.finish(child, "succeeded", T0 + 9);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.equal(w.job(id).status, "done");
  assert.equal(w.job(id).endedBlocked, true);
  assert.ok(w.calls.synth[0].body.text.includes(DECISION_HEADER));
});

test("question: a user stop or a pause is still a stop or a pause, whatever was asked", async () => {
  const w = withQuestionDeps(specialistWorld());
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  const child = w.job(id).childSessionID;
  await w.engine.handleQuestion(FORM(child));
  w.jobs.find((j) => j.id === id).stopRequested = true;
  await w.engine.observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).status, "stopped");
});

test("question: not captured — a subagent's question, a plain delegate job's, a non-question form, an empty form, a finished task — is rejected exactly as before", async () => {
  const w = withQuestionDeps(specialistWorld());
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  const child = w.job(id).childSessionID;
  const kid = "ses_kid";
  w.sessions.set(kid, { id: kid, parentID: child, time: {} });
  w.engine.observeActivity({ type: "child", parentSessionId: child, childSessionId: kid, at: T0 });
  const rejectedAfter = async (form) => {
    w.calls.rejected.length = 0;
    const r = await w.engine.handleQuestion(form);
    return { r, rejected: [...w.calls.rejected] };
  };
  // a subagent of the task
  const sub = await rejectedAfter(FORM(kid, { id: "frm_sub" }));
  assert.deepEqual(sub.r, { captured: false });
  assert.deepEqual(sub.rejected, [{ requestId: "frm_sub", sessionId: kid }]);
  assert.equal(w.job(id).decision, undefined);
  assert.deepEqual(w.calls.abort, [], "nothing interrupted");
  // an empty form of the task itself
  const empty = await rejectedAfter(FORM(child, { id: "frm_empty", fields: [] }));
  assert.deepEqual(empty.r, { captured: false });
  assert.equal(empty.rejected.length, 1);
  assert.equal(w.job(id).decision, undefined);
  // a plain delegate job whose question can't be captured (no store here) takes the old path: the question is its decision and it ends "needs a decision"
  const plain = withQuestionDeps(liveWorld());
  const pid = await start(plain);
  const pc = plain.job(pid).childSessionID;
  const pr = await plain.engine.handleQuestion(FORM(pc));
  assert.deepEqual(pr, { captured: true });
  assert.deepEqual(plain.calls.rejected, [{ requestId: "frm_1", sessionId: pc }]);
  assert.ok(plain.job(pid).decision);
  assert.deepEqual(plain.calls.abort, [pc]);
});

test("question: a failed rejection is queued for the sweep's retry (as for any job); a captured question is still stored", async () => {
  const w = withQuestionDeps(specialistWorld());
  w.deps.rejectQuestion = async () => { throw new Error("busy"); };
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  const child = w.job(id).childSessionID;
  assert.deepEqual(await w.engine.handleQuestion(FORM(child)), { captured: true });
  assert.ok(w.job(id).decision);
  assert.deepEqual(w.deps.liveness.pendingRejections(), [{ kind: "question", requestId: "frm_1", sessionId: child }]);
});

test("question: the next round (continueJob) starts with no decision and no blocked state", async () => {
  const w = withQuestionDeps(specialistWorld());
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  const child = w.job(id).childSessionID;
  await w.engine.handleQuestion(FORM(child));
  await w.engine.observeRaw(raw("session.execution.interrupted", child));
  assert.equal(w.job(id).completionDelivery, "delivered");
  const res = await continueJob(id, { prompt: "the user chose option 1", sessionID: PARENT }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.job.decision, undefined);
  assert.equal(res.job.endedBlocked, false);
  assert.equal(res.job.jobProgress.modelState ?? null, null);
});

test("question: the job remembers that it asked the user — kept when the next round (continueJob) starts, though the decision itself is cleared", async () => {
  const w = withQuestionDeps(specialistWorld());
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  assert.ok(!w.job(id).askedUser, "nothing asked yet");
  const child = w.job(id).childSessionID;
  await w.engine.handleQuestion(FORM(child));
  assert.equal(w.job(id).askedUser, true);
  await w.engine.observeRaw(raw("session.execution.interrupted", child));
  const res = await continueJob(id, { prompt: "the user chose option 1", sessionID: PARENT }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.job.decision, undefined);
  assert.equal(res.job.askedUser, true, "the next round still knows the user was asked in this task");
});

test("question: buildCompletionText shows the block only for a finished task that asked; a failed one carries none", () => {
  const decision = decisionFromForm(FORM("ses_x"), 1);
  assert.ok(buildCompletionText({ name: "n", status: "done", result: "r", decision, endedBlocked: true }).includes(DECISION_HEADER));
  assert.ok(!buildCompletionText({ name: "n", status: "failed", error: "boom", decision, endedBlocked: false }).includes(DECISION_HEADER));
  assert.ok(!buildCompletionText({ name: "n", status: "done", result: "r" }).includes(DECISION_HEADER));
});

// ---------------------------------------------------------------------------
// Agent screens (docs/superpowers/specs/2026-11-26-agents-screens.md §4, §5.4, §6.1): the root of a task, questions that don't
// block it (capture, delivering an answer, the ending gate, the deferred round), results that are never posted, and the hook
// that tells the engine a round ended.
// ---------------------------------------------------------------------------
import { createTaskQuestions } from "./taskQuestions.mjs";
import { deliverToTask, rootJobOf, addJobMilestone, getJob } from "./delegate.mjs";
import { waitingLine, placeholderAnswer, TASK_GONE, TASK_PAUSED } from "./taskDecision.mjs";

// a plain job whose child succeeded, settled through the engine
const finishPlain = async (w, id, at = T0 + 1) => {
  const child = w.job(id).childSessionID;
  w.finish(child, "succeeded", at);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", child));
};

test("rootJobOf: the first round's id — the field, else the Architect stamp's root, else the record's own id", () => {
  assert.equal(rootJobOf({ id: "a" }), "a");
  assert.equal(rootJobOf({ id: "b", architect: { rootJobId: "a" } }), "a");
  assert.equal(rootJobOf({ id: "c", rootJobId: "z", architect: { rootJobId: "a" } }), "z");
});

test("rootJobId: every launched job carries its own id as the root; continueJob and resume copy it; an older record without it resolves through rootJobOf", async () => {
  const w = world();
  const id = await start(w);
  assert.equal(w.job(id).rootJobId, id);
  await finishPlain(w, id);
  const next = await continueJob(id, { prompt: "again", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.job.rootJobId, id, "the continuation shares the root, not its own id");
  // a record from before the field: the continuation gets the root the old one resolves to
  const old = world();
  const oid = await start(old);
  delete old.jobs.find((j) => j.id === oid).rootJobId;
  await finishPlain(old, oid);
  const cont = await continueJob(oid, { prompt: "again", sessionID: PARENT }, old.deps);
  assert.equal(cont.job.rootJobId, oid);
  // resume
  const p = world();
  const pid = await pausedJob(p);
  assert.equal(p.job(pid).rootJobId, pid);
  assert.equal((await resumeJob(pid, p.deps)).ok, true);
  assert.equal(p.job(pid).rootJobId, pid);
});

test("continueJob: the successor starts without the previous round's gate marks, seat note or waiting questions — and keeps deliverResult:false; the follow-up can carry its own message id", async () => {
  const w = world();
  const id = await start(w, { deliverResult: false });
  await finishPlain(w, id);
  Object.assign(w.jobs.find((j) => j.id === id), { ending: true, continueAfter: true, gateFailed: true, seatAdded: { project: "manta", projectName: "Manta" }, waiting: [{ question: "q" }] });
  const res = await continueJob(id, { prompt: "the answer", sessionID: PARENT, messageID: "msg_mine" }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  for (const k of ["ending", "continueAfter", "gateFailed", "seatAdded", "waiting"]) assert.equal(k in w.job(res.job.id), false, k);
  assert.equal(w.job(res.job.id).deliverResult, false);
  assert.equal(w.job(res.job.id).launch.messageId, "msg_mine");
  assert.equal(w.calls.send.at(-1).messageID, "msg_mine");
});

// ---- the wire never carries the server-only marks ----
test("wire: ending, continueAfter and gateFailed never leave the box", async () => {
  const w = world();
  const id = await start(w);
  Object.assign(w.jobs.find((j) => j.id === id), { ending: true, continueAfter: true, gateFailed: true });
  const one = await getJob(id, { load: w.deps.load, readProgress: async () => null });
  const [listed] = await listJobs({}, { load: w.deps.load, readAllProgress: async () => ({}) });
  for (const rec of [one, listed]) for (const k of ["ending", "continueAfter", "gateFailed"]) assert.equal(k in rec, false, k);
});

// ---- the question tool's footer ----
test("footer: every job is told the question returns at once, the answer arrives later as a message, and to mark the recommended option", () => {
  const spec = buildJobPrompt({ prompt: "do it", worktree: "/wt", branch: "job/x", ceilingMs: 60_000, specialist: true });
  const flat = spec.replace(/\s+/g, " ");
  assert.ok(flat.includes("If you need the user to decide, use the question tool. It returns at once with a note that the question is waiting; keep working on what doesn't depend on the answer. The answer arrives later as a message from the user. Put what you found and what you recommend in the question itself (mark the option you recommend \"(Recommended)\")."), flat);
  assert.doesNotMatch(flat, /It ends your task/);
  assert.doesNotMatch(flat, /You cannot wait for an answer/);
  const plain = buildJobPrompt({ prompt: "do it", worktree: "/wt", branch: "job/x", ceilingMs: 60_000 }).replace(/\s+/g, " ");
  assert.ok(plain.includes("If you need the user to decide, use the question tool. It returns at once with a note"), plain);
  assert.doesNotMatch(plain, /You cannot ask the user questions/);
});

// ---------------------------------------------------------------------------
// deliverToTask — steer into the running turn, or continue a finished task
// ---------------------------------------------------------------------------
const askerWorld = async (extra = {}) => {
  const w = withQuestionDeps(specialistWorld());
  const id = await start(w, autonomyInput(w, { isolation: "none", ...extra }));
  return { w, id, child: w.job(id).childSessionID };
};

test("deliverToTask: a running task whose child is busy gets the text STEERED into its turn under the given message id, and the task remembers it was answered", async () => {
  const { w, id, child } = await askerWorld();
  assert.ok(!w.job(id).askedUser);
  const res = await deliverToTask(id, "Answer from the user: A", { messageID: "msg_a" }, w.deps);
  assert.deepEqual(res, { delivery: "steer" });
  const sent = w.calls.send.at(-1);
  assert.deepEqual({ sessionId: sent.sessionId, text: sent.text, delivery: sent.delivery, messageID: sent.messageID }, { sessionId: child, text: "Answer from the user: A", delivery: "steer", messageID: "msg_a" });
  assert.equal(w.job(id).askedUser, true);
  assert.equal(w.job(id).status, "running", "nothing was interrupted");
  assert.deepEqual(w.calls.abort, []);
});

test("deliverToTask: a round that is ending is never steered into — continue-pending, and the round remembers an answer waits (continueAfter)", async () => {
  const { w, id } = await askerWorld();
  w.jobs.find((j) => j.id === id).ending = true;
  const before = w.calls.send.length;
  assert.deepEqual(await deliverToTask(id, "T", { messageID: "msg_a", kept: true }, w.deps), { delivery: "continue-pending" });
  assert.equal(w.calls.send.length, before, "nothing sent");
  assert.equal(w.job(id).continueAfter, true);
  assert.equal(w.job(id).askedUser, true);
});

test("deliverToTask: a running task whose child is not busy is re-read once after 2 s — busy by then → steer; still idle → continue-pending", async () => {
  const { w, id, child } = await askerWorld();
  const slept = [];
  w.active.delete(child);
  w.deps.sleep = async (ms) => { slept.push(ms); w.active.add(child); };
  assert.deepEqual(await deliverToTask(id, "T", { messageID: "msg_a" }, w.deps), { delivery: "steer" });
  assert.deepEqual(slept, [2000]);
  w.active.delete(child);
  w.deps.sleep = async (ms) => { slept.push(ms); };
  assert.deepEqual(await deliverToTask(id, "T2", { messageID: "msg_b", kept: true }, w.deps), { delivery: "continue-pending" });
  assert.deepEqual(slept, [2000, 2000]);
  assert.equal(w.job(id).continueAfter, true);
  // …and when the round finished during that wait, it is a plain continuation
  const again = await askerWorld();
  again.w.active.delete(again.child);
  again.w.deps.sleep = async () => {
    again.w.finish(again.child, "succeeded", T0 + 3);
    await again.w.engine.observeRaw(raw("session.execution.succeeded", again.child));
  };
  const res = await deliverToTask(again.id, "T3", { messageID: "msg_c" }, again.w.deps);
  assert.deepEqual(res, { delivery: "continue" });
});

test("deliverToTask: a finished task is CONTINUED with the text under the given message id; the successor inherits askedUser and the root, and the lock is not held twice (it completes)", async () => {
  const w = specialistWorld();
  const id = await finishedSpecialist(w, { isolation: "none" });
  const res = await deliverToTask(id, "Answer from the user: A", { messageID: "msg_c" }, w.deps);
  assert.deepEqual(res, { delivery: "continue" });
  const next = w.jobs.find((j) => j.continues === id);
  assert.ok(next, "a new round");
  assert.equal(next.rootJobId, id);
  assert.equal(next.askedUser, true, "marked before the continuation, so it is inherited");
  assert.equal(next.requestedBy, "manta");
  assert.equal(next.launch.messageId, "msg_c");
  assert.ok(next.launch.text.startsWith("Answer from the user: A"));
  assert.equal(w.job(id).supersededBy, next.id);
  // a later answer, by the task's ROOT id, reaches the newest round
  assert.deepEqual(await deliverToTask(id, "More", { messageID: "msg_d" }, w.deps), { delivery: "steer" });
  assert.equal(w.calls.send.at(-1).sessionId, next.childSessionID);
});

test("deliverToTask: refusals come back as sentences — a result still being delivered (unless the caller keeps the text), a paused task, a task that is gone", async () => {
  const w = specialistWorld();
  const id = await finishedSpecialist(w, { isolation: "none" });
  w.jobs.find((j) => j.id === id).completionDelivery = "pending";
  const busy = await deliverToTask(id, "T", { messageID: "msg_a" }, w.deps);
  assert.match(busy.error, /still being delivered/);
  assert.deepEqual(await deliverToTask(id, "T", { messageID: "msg_a", kept: true }, w.deps), { delivery: "continue-pending" });
  assert.equal(w.jobs.some((j) => j.continues === id), false, "nothing continued");
  const paused = specialistWorld();
  const pid = await pausedJob(paused, autonomyInput(paused, { isolation: "none" }));
  assert.deepEqual(await deliverToTask(pid, "T", { messageID: "msg_a" }, paused.deps), { error: TASK_PAUSED });
  assert.deepEqual(await deliverToTask("nope", "T", { messageID: "msg_a" }, w.deps), { error: TASK_GONE });
});

test("deliverToTask: a round that can't take the text now refuses it unless the caller keeps it — ending, idle, or being handed off; nothing is marked to send later", async () => {
  const cases = {
    ending: ({ w, id }) => void (w.jobs.find((j) => j.id === id).ending = true),
    idle: ({ w, child }) => {
      w.active.delete(child);
      w.deps.sleep = async () => {};
    },
    "handed off": ({ w, child }) => void (w.deps.deferSettlement = (sid) => sid === child),
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const world = await askerWorld();
    arrange(world);
    const { w, id } = world;
    const before = w.calls.send.length;
    const res = await deliverToTask(id, "T", { messageID: "msg_a" }, w.deps);
    assert.match(res.error ?? "", /finishing a round.*try again/, name);
    assert.equal(res.delivery, undefined, name);
    assert.equal(w.job(id).continueAfter, undefined, name);
    assert.equal(w.calls.send.length, before, name);
  }
});

test("deliverToTask: a failed steer is a sentence, not a throw", async () => {
  const { w, id } = await askerWorld();
  w.fail.send = new Error("fetch failed");
  const res = await deliverToTask(id, "T", { messageID: "msg_a" }, w.deps);
  assert.match(res.error, /Couldn't send your answer: fetch failed/);
});

test("deliverToTask steerOnly (a dismissal): steers a busy task, and for anything else says 'none' — it never starts a round and never marks the task answered", async () => {
  const { w, id } = await askerWorld();
  assert.deepEqual(await deliverToTask(id, "dismissed", { messageID: "msg_a", steerOnly: true }, w.deps), { delivery: "steer" });
  assert.ok(!w.job(id).askedUser);
  w.jobs.find((j) => j.id === id).ending = true;
  assert.deepEqual(await deliverToTask(id, "x", { steerOnly: true }, w.deps), { delivery: "none" });
  const done = specialistWorld();
  const did = await finishedSpecialist(done, { isolation: "none" });
  assert.deepEqual(await deliverToTask(did, "x", { steerOnly: true }, done.deps), { delivery: "none" });
  assert.equal(done.jobs.some((j) => j.continues === did), false);
  assert.deepEqual(await deliverToTask("nope", "x", { steerOnly: true }, done.deps), { error: TASK_GONE });
});

// ---------------------------------------------------------------------------
// handleQuestion, non-blocking
// ---------------------------------------------------------------------------
const OC_FAKE = (w) => ({
  replyQuestion: async (a) => {
    await w.replyGate;
    if (w.fail.reply) throw w.fail.reply;
    w.calls.replied.push(a);
  },
  readMessageStrict: async (sid, mid) => ({ state: (w.timelines.get(sid) ?? []).some((r) => r.id === mid) ? "found" : "missing" }),
  listQuestions: async () => [],
});
// a world with the REAL question store over this world's engine functions
async function tqWorld() {
  const w = withQuestionDeps(specialistWorld());
  w.calls.replied = [];
  w.calls.cancelled = [];
  w.fail.reply = null;
  w.deps.cancelInboxItem = async (sid, iid) => {
    w.calls.cancelled.push({ sid, iid });
    w.inboxes.set(sid, (w.inboxes.get(sid) ?? []).filter((i) => i.id !== iid));
  };
  w.tqRoot = await mkdtemp(joinPath(tmpdir(), "tq-delegate-"));
  w.tq = createTaskQuestions({
    root: w.tqRoot,
    now: () => w.state.now,
    publish: () => {},
    delegate: {
      rootJobOf,
      loadRecords: () => w.deps.load(),
      deliverToTask: (root, text, opts) => deliverToTask(root, text, opts, w.deps),
      addJobMilestone: (root, text) => addJobMilestone(root, text, w.deps),
    },
    oc: OC_FAKE(w),
    mutex: undefined,
  });
  w.deps.taskQuestions = w.tq;
  return w;
}
const closeTq = (w) => rm(w.tqRoot, { recursive: true, force: true });
// an answer and the delivery that follows its response (a refusal has no delivery)
const answerSettled = async (tq, id, answers) => {
  const ack = await tq.answer(id, answers);
  return ack.done ? ack.done : ack;
};
const tqTask = async (extra = {}) => {
  const w = await tqWorld();
  const id = await start(w, autonomyInput(w, { isolation: "none", ...extra }));
  return { w, id, child: w.job(id).childSessionID };
};

test("question (non-blocking): the question is captured and answered with the placeholder — the turn is NOT interrupted, nothing is rejected, no decision is stored, the task is not blocked — and the milestone says it asked", async () => {
  const { w, id, child } = await tqTask();
  assert.deepEqual(await w.engine.handleQuestion(FORM(child)), { captured: true });
  const j = w.job(id);
  assert.equal(j.decision, undefined);
  assert.notEqual(j.jobProgress.modelState, "blocked");
  assert.ok(!j.askedUser, "askedUser means the user ANSWERED");
  assert.deepEqual(w.calls.abort, [], "no interrupt");
  assert.deepEqual(w.calls.rejected, [], "no rejection: the form was answered");
  assert.deepEqual(w.calls.replied, [{ requestId: "frm_1", sessionId: child, answers: [[placeholderAnswer({ id: (await w.tq.listOpen({}))[0].id })]] }]);
  assert.equal(j.status, "running");
  assert.equal(w.tq.hasOpen(id), true);
  assert.ok(j.jobProgress.milestones.some((m) => /^Asked you: Create @pricing-copy as its own agent\?/.test(m.text)), JSON.stringify(j.jobProgress.milestones));
  await closeTq(w);
});

// a restart: the live picture is gone, and the sweep rebuilds it from reads (the form is still pending in opencode)
const restartWithPending = (w, forms) => {
  w.deps.liveness.resetAll(w.jobs);
  w.deps.listQuestionForms = async (sid) => forms.filter((f) => f.sessionID === sid);
  w.state.now += MIN;
  return sweepDelegateJobs(w.deps);
};

test("question after a restart: a question still pending in a job's session is stored for the user, not rejected", async () => {
  const { w, id, child } = await tqTask();
  await restartWithPending(w, [FORM(child)]);
  assert.deepEqual((await w.tq.listOpen()).map((q) => [q.jobId, q.sessionID]), [[id, child]]);
  assert.deepEqual(w.calls.replied, [{ requestId: "frm_1", sessionId: child, answers: [[placeholderAnswer({ id: (await w.tq.listOpen({}))[0].id })]] }]);
  assert.deepEqual(w.calls.rejected, []);
  assert.deepEqual(w.calls.abort, []);
  await closeTq(w);
});

test("question after a restart: a question being stored at that moment is left alone — not rejected, not stored twice", async () => {
  const { w, child } = await tqTask();
  let release;
  w.replyGate = new Promise((resolve) => (release = resolve));
  const storing = w.engine.handleQuestion(FORM(child));
  while (!(await w.tq.hasForm("frm_1"))) await new Promise((resolve) => setImmediate(resolve));
  await restartWithPending(w, [FORM(child)]);
  assert.deepEqual(w.calls.rejected, []);
  release();
  assert.deepEqual(await storing, { captured: true });
  assert.equal((await w.tq.listOpen()).length, 1);
  assert.equal(w.calls.replied.length, 1);
  await closeTq(w);
});

test("question after a restart: a background slash-command job's pending question is left alone — not stored, answered or rejected", async () => {
  const { w } = await tqTask();
  w.jobs.push({ id: "cmd00001", status: "running", engine: "v2", origin: "command", completionOwner: "manta", childSessionID: "ses_cmd", parentSessionID: PARENT, launchState: "running", startedAt: T0 });
  await restartWithPending(w, [FORM("ses_cmd")]);
  assert.notEqual(w.deps.liveness.get("cmd00001").reconstructedAt, null, "the command job was reconstructed, so its form was read");
  assert.deepEqual(await w.tq.listOpen(), []);
  assert.deepEqual(w.calls.replied, []);
  assert.deepEqual(w.calls.rejected, []);
  await closeTq(w);
});

test("question after a restart: pending forms that can't be read leave the job to the next sweep; a session that is gone has none", async () => {
  const { w, id, child } = await tqTask();
  w.deps.liveness.resetAll(w.jobs);
  w.deps.listQuestionForms = async () => {
    throw new Error("opencode is starting");
  };
  w.state.now += MIN;
  await sweepDelegateJobs(w.deps);
  assert.equal(w.deps.liveness.get(id).reconstructedAt, null);
  w.deps.listQuestionForms = async () => [FORM(child)];
  w.state.now += MIN;
  await sweepDelegateJobs(w.deps);
  assert.equal((await w.tq.listOpen()).length, 1);

  w.deps.liveness.resetAll(w.jobs);
  w.deps.listQuestionForms = async () => {
    throw Object.assign(new Error("not found"), { sessionGone: true });
  };
  w.state.now += MIN;
  await sweepDelegateJobs(w.deps);
  assert.notEqual(w.deps.liveness.get(id).reconstructedAt, null);
  await closeTq(w);
});

test("question (non-blocking): every case the new path can't take falls back to today's — no free-text field, a 4th open question; a refused reply for a settled form is NOT one (the question stays open)", async () => {
  const { w, id, child } = await tqTask();
  // no free text
  assert.deepEqual(await w.engine.handleQuestion(FORM(child, { fields: [{ ...FORM(child).fields[0], custom: false }] })), { captured: true });
  assert.ok(w.job(id).decision, "the old path stored the decision");
  assert.deepEqual(w.calls.abort, [child]);
  assert.equal(w.calls.rejected.length, 1);
  assert.deepEqual(w.calls.replied, []);
  assert.equal(w.job(id).askedUser, true);
  // a refused reply for a form that is no longer pending (spec 2026-12-17 §4.D1): the question is kept open, the task is neither blocked nor interrupted
  const { w: b, id: bid } = await tqTask();
  b.fail.reply = new Error("down");
  assert.deepEqual(await b.engine.handleQuestion(FORM(b.job(bid).childSessionID)), { captured: true });
  assert.equal(b.job(bid).decision, undefined, "no decision: the old path was not taken");
  assert.equal(b.tq.hasOpen(bid), true, "the stored question stays open");
  assert.equal(b.calls.rejected.length, 0);
  assert.deepEqual(b.calls.abort, []);
  // a 4th open question
  const { w: c, id: cid } = await tqTask();
  const asked = (id, n) => FORM(c.job(cid).childSessionID, { id, fields: [{ ...FORM("x").fields[0], description: `Distinct question ${n}?` }] });
  for (let i = 0; i < 3; i++) await c.engine.handleQuestion(asked(`frm_${i}`, i));
  assert.equal(c.calls.abort.length, 0);
  await c.engine.handleQuestion(asked("frm_4", 4));
  assert.ok(c.job(cid).decision, "the 4th takes the old path");
  assert.equal(c.calls.abort.length, 1);
  for (const t of [w, b, c]) await closeTq(t);
});

test("question (non-blocking): a task that ends with its question still open ends `done` (not `needs a decision`) and its result says it is waiting for the answer", async () => {
  const { w, id, child } = await tqTask();
  w.say(child, "Checked the roster. Everything else is done.");
  await w.engine.handleQuestion(FORM(child));
  w.finish(child, "succeeded", T0 + 9);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  const j = w.job(id);
  assert.equal(j.status, "done");
  assert.equal(j.endedBlocked, false);
  assert.equal(j.completionDelivery, "delivered");
  oneResult(w, id, "completed");
  const body = w.calls.synth[0].body;
  assert.match(body.text, /^\[background job "[^"]+" ended\]/);
  const question = w.job(id).waiting[0].question;
  assert.ok(body.text.includes(waitingLine([{ question }])), body.text);
  assert.ok(!body.text.includes("Question for the user"), "no decision block");
  assert.equal(body.metadata.manta.endedBlocked, undefined);
  await closeTq(w);
});

test("AC-4 question (plain job): a plain background job's question is captured — the job keeps running, no `needs a decision` — and its 4th open question ends it `needs a decision` as before", async () => {
  const plain = await tqWorld();
  const pid = await start(plain); // a plain delegate job: not a specialist's task
  const pc = plain.job(pid).childSessionID;
  assert.equal(plain.job(pid).specialist, undefined);
  assert.deepEqual(await plain.engine.handleQuestion(FORM(pc)), { captured: true });
  const j = plain.job(pid);
  assert.equal(j.status, "running");
  assert.equal(j.decision, undefined);
  assert.notEqual(j.jobProgress.modelState, "blocked");
  assert.deepEqual(plain.calls.abort, []);
  assert.deepEqual(plain.calls.rejected, []);
  assert.deepEqual(plain.calls.replied, [{ requestId: "frm_1", sessionId: pc, answers: [[placeholderAnswer({ id: (await plain.tq.listOpen({}))[0].id })]] }]);
  assert.equal(plain.tq.hasOpen(pid), true);
  for (const n of [2, 3]) await plain.engine.handleQuestion(FORM(pc, { id: `frm_${n}`, fields: [{ ...FORM(pc).fields[0], description: `Another question ${n}?` }] }));
  assert.equal(plain.calls.abort.length, 0, "three open questions are all captured");
  await plain.engine.handleQuestion(FORM(pc, { id: "frm_4", fields: [{ ...FORM(pc).fields[0], description: "A fourth question?" }] }));
  assert.ok(plain.job(pid).decision, "the 4th ends the job `needs a decision`");
  assert.deepEqual(plain.calls.abort, [pc]);
  await closeTq(plain);
});

test("AC-5 question (plain job): a job that ends its own turn after asking is done (not blocked) with a result naming the open question — and the user's answer starts a continuation round", async () => {
  const plain = await tqWorld();
  const pid = await start(plain);
  const pc = plain.job(pid).childSessionID;
  plain.say(pc, "Did what I could; the rest needs your answer.");
  await plain.engine.handleQuestion(FORM(pc));
  plain.finish(pc, "succeeded", T0 + 9);
  await plain.engine.observeRaw(raw("session.execution.succeeded", pc));
  const j = plain.job(pid);
  assert.equal(j.status, "done", "its slot is free: nothing holds it while it waits");
  assert.equal(j.endedBlocked, false);
  const question = j.waiting[0].question;
  assert.ok(plain.calls.synth[0].body.text.includes(waitingLine([{ question }])), plain.calls.synth[0].body.text);
  const [open] = await plain.tq.listOpen({});
  const sent = await answerSettled(plain.tq, open.id, [["Create @pricing-copy"]]);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.question.delivery, "continue", "a finished job's answer is a new round of it");
  assert.equal(plain.jobs.filter((x) => x.continues === pid).length, 1);
  await closeTq(plain);
});

test("AC-7 question (routine run): a routine run's job (#1931) captures its question like any job's — the run keeps going, nothing ends `needs a decision`, and the answer continues it through the same delivery", async () => {
  const w = await tqWorld();
  const id = await start(w, { routine: { routineId: "routine-1", runId: "run-1" } });
  const child = w.job(id).childSessionID;
  assert.deepEqual(w.job(id).routine, { routineId: "routine-1", runId: "run-1" });
  assert.deepEqual(await w.engine.handleQuestion(FORM(child)), { captured: true });
  assert.equal(w.job(id).status, "running");
  assert.equal(w.job(id).decision, undefined);
  assert.deepEqual(w.calls.abort, []);
  assert.deepEqual(w.calls.replied, [{ requestId: "frm_1", sessionId: child, answers: [[placeholderAnswer({ id: (await w.tq.listOpen({}))[0].id })]] }]);
  const [q] = await w.tq.listOpen({});
  assert.deepEqual([q.owner.kind, q.jobId, q.rootJobId], ["job", id, id]);
  w.active.add(child);
  const sent = await answerSettled(w.tq, q.id, [["Create @pricing-copy"]]);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.question.delivery, "steer", "a running run is steered, exactly as a task is");
  await closeTq(w);
});

test("AC-6 question (subagent of a job): a subagent's question is captured as the subagent's — owner subagent with its title and parent — not rejected", async () => {
  const w = await tqTask();
  const kid = "ses_kid";
  w.w.sessions.set(kid, { id: kid, parentID: w.child, title: "Check the roster", time: {} });
  w.w.engine.observeActivity({ type: "child", parentSessionId: w.child, childSessionId: kid, at: T0 });
  assert.deepEqual(await w.w.engine.handleQuestion(FORM(kid, { id: "frm_sub" })), { captured: true });
  const [q] = await w.w.tq.listOpen({});
  assert.equal(q.owner.kind, "subagent");
  assert.equal(q.owner.title, "Check the roster");
  assert.equal(q.sessionID, kid);
  assert.deepEqual(w.w.calls.rejected, []);
  assert.equal(w.w.job(w.id).decision, undefined, "the job itself is not blocked by its subagent's question");
  await closeTq(w.w);
});

test("buildCompletionText: the waiting line only for a finished task with waiting questions; a failed task carries none", () => {
  const waiting = [{ question: "Create it?" }, { question: "Rename it?" }];
  const text = buildCompletionText({ name: "n", status: "done", result: "r", waiting });
  assert.ok(text.includes('Waiting for the user\'s answer to: "Create it?" (the answer will continue this task).'));
  assert.ok(text.includes('Waiting for the user\'s answer to: "Rename it?" (the answer will continue this task).'));
  assert.ok(!buildCompletionText({ name: "n", status: "failed", error: "boom", waiting }).includes("Waiting for"));
  assert.ok(!buildCompletionText({ name: "n", status: "done", result: "r" }).includes("Waiting for"));
});

// ---------------------------------------------------------------------------
// the ending gate and the deferred round (spec §4.3)
// ---------------------------------------------------------------------------
const fakeTq = (log, over = {}) => ({
  waitingFor: () => [],
  hasOpen: () => false,
  capture: async () => ({ captured: false, reason: "free-text" }),
  pendingSteer: async () => [],
  markContinuePending: async () => {},
  hasContinuePending: async () => false,
  onRoundSettled: async () => ({ continued: false }),
  sweep: async () => {},
  ...over,
});
const gateWorld = (log, over = {}) => {
  const w = specialistWorld();
  let marked = [];
  w.deps.taskQuestions = fakeTq(log, {
    pendingSteer: async () => [{ id: "tq_1", messageID: "msg_steer", text: "A" }],
    markContinuePending: async (root, ids) => { marked = ids; log.push(["mark", ids]); },
    hasContinuePending: async () => marked.length > 0,
    onRoundSettled: async (job) => { log.push(["settled", job.completionDelivery]); return { continued: true }; },
    ...over,
  });
  w.deps.cancelInboxItem = async (sid, iid) => { log.push(["cancel", iid]); };
  w.deps.afterJobEnded = async () => log.push(["after"]);
  w.deps.clearProgress = async () => log.push(["clear"]);
  return w;
};

// a specialist's task in a gate world whose child is about to end (`end` ends it, through the engine)
const gateTask = async (w, { inbox = null, say = true } = {}) => {
  const id = await start(w, autonomyInput(w, { isolation: "none" }));
  const child = w.job(id).childSessionID;
  if (inbox) w.inboxes.set(child, inbox);
  if (say) w.say(child, "done");
  const end = async (outcome = "succeeded", extra = {}) => {
    w.finish(child, outcome, T0 + 5);
    await w.engine.observeRaw(raw(`session.execution.${outcome}`, child, extra));
  };
  return { id, child, end };
};
const STEERED = [{ id: "msg_steer", type: "user" }];

test("ending gate: a steered answer left unconsumed in the inbox is cancelled and becomes continue-pending; the round is written `deferred`, the hooks run in the pinned order, then the answers go out in a continuation — no result is posted and the cleanup is skipped", async () => {
  const log = [];
  const w = gateWorld(log);
  const t = await gateTask(w, { inbox: [...STEERED, { id: "msg_other", type: "user" }] });
  await t.end();
  assert.deepEqual(log, [["cancel", "msg_steer"], ["mark", ["tq_1"]], ["after"], ["clear"], ["settled", "deferred"]]);
  const j = w.job(t.id);
  assert.equal(j.status, "done");
  assert.equal(j.ending, true);
  assert.equal(j.continueAfter, true);
  assert.equal(j.completionDelivery, "not-needed", "its result is never posted: the continuation's is the one the chat gets");
  assert.equal(w.calls.synth.length, 0);
  assert.equal(w.calls.kill.length, 0, "the window belongs to the continuation");
});

test("ending gate: a continuation that is refused re-opens nothing here (the store does) — the round falls back to `pending`, its result IS posted and the cleanup runs", async () => {
  const log = [];
  const w = gateWorld(log, { onRoundSettled: async (job) => { log.push(["settled", job.completionDelivery]); return { continued: false, error: "that job's session is busy" }; } });
  const t = await gateTask(w, { inbox: STEERED });
  await t.end();
  assert.equal(w.job(t.id).completionDelivery, "delivered");
  oneResult(w, t.id, "completed");
  assert.equal(w.calls.kill.length, 1, "cleaned up as any finished task");
});

test("ending gate: nothing to do for a task with no steered answer — no inbox read, an ordinary result, no deferral", async () => {
  const log = [];
  const w = gateWorld(log, { pendingSteer: async () => [], hasContinuePending: async () => false });
  let inboxReads = 0;
  w.deps.listInbox = async () => { inboxReads++; return []; };
  const t = await gateTask(w, { say: false });
  await t.end();
  assert.equal(inboxReads, 1, "the wait for its commands looks once for a notice on its way; the gate reads nothing");
  assert.equal(w.job(t.id).completionDelivery, "delivered");
  assert.equal(w.job(t.id).continueAfter, undefined);
  oneResult(w, t.id, "completed");
});

test("ending gate: an answer that deliverToTask already marked continue-pending defers the round even when the inbox holds nothing", async () => {
  const log = [];
  const w = gateWorld(log, { pendingSteer: async () => [], hasContinuePending: async () => true });
  const t = await gateTask(w, { say: false });
  await t.end();
  assert.equal(w.job(t.id).continueAfter, true);
  assert.deepEqual(log.filter((l) => l[0] === "settled"), [["settled", "deferred"]]);
  assert.equal(w.calls.synth.length, 0);
});

test("ending gate: a failed round is never deferred (its failure is reported as always); an answer waiting for it is sent by the question sweep afterwards", async () => {
  const log = [];
  const w = gateWorld(log, { pendingSteer: async () => [], hasContinuePending: async () => true });
  const t = await gateTask(w, { say: false });
  w.jobs.find((j) => j.id === t.id).continueAfter = true; // deliverToTask marked it while it ran
  await t.end("failed", { error: { message: "boom" } });
  assert.equal(w.job(t.id).status, "failed");
  assert.equal(w.job(t.id).completionDelivery, "delivered");
  oneResult(w, t.id, "failed");
  assert.deepEqual(log.filter((l) => l[0] === "settled"), []);
});

test("ending gate: an inbox read that fails leaves the round `ending` + `gateFailed` and the questions as they are; the round finishes as usual; the sweep retries the gate and then the question sweep sends what is owed", async () => {
  const log = [];
  const w = gateWorld(log);
  let inboxDown = true;
  let inboxReads = 0; // (the first read is the wait's look for a notice; an inbox unreadable to that one holds the task instead)
  w.deps.listInbox = async () => { if (inboxDown && inboxReads++ > 0) throw new Error("down"); return STEERED; };
  w.deps.taskQuestions.sweep = async () => { log.push(["tq-sweep"]); };
  const t = await gateTask(w, { say: false });
  await t.end();
  const j = w.job(t.id);
  assert.equal(j.ending, true);
  assert.equal(j.gateFailed, true);
  assert.equal(j.completionDelivery, "delivered", "the round ended as an ordinary one");
  assert.deepEqual(log.filter((l) => l[0] === "mark" || l[0] === "cancel"), []);
  inboxDown = false;
  await sweepDelegateJobs(w.deps);
  assert.deepEqual(log.filter((l) => l[0] === "cancel" || l[0] === "mark"), [["cancel", "msg_steer"], ["mark", ["tq_1"]]]);
  assert.equal(w.job(t.id).gateFailed, undefined, "retried and settled");
  assert.ok(log.some((l) => l[0] === "tq-sweep"), "the delegate's sweep runs the question sweep too");
});

test("deferred round: a crash left it `deferred` — the sweep sends the answers (continued → `not-needed`), or when that is refused posts the result and cleans up (`pending` → delivered); a round whose continuation already exists is just settled", async () => {
  for (const mode of ["continued", "refused", "exists"]) {
    const log = [];
    const w = specialistWorld();
    w.deps.taskQuestions = fakeTq(log, { onRoundSettled: async () => { log.push(["settled"]); return mode === "continued" ? { continued: true } : { continued: false, error: "busy" }; } });
    const id = await finishedSpecialist(w, { isolation: "none" });
    Object.assign(w.jobs.find((j) => j.id === id), { completionDelivery: "deferred", continueAfter: true, ending: true });
    w.calls.synth.length = 0;
    w.records.clear();
    if (mode === "exists") {
      // the continuation's record is in the store (a superseded record whose successor is gone is a leftover the sweep drops)
      const old = w.jobs.find((j) => j.id === id);
      old.supersededBy = "someone";
      w.jobs.push({ ...structuredClone(old), id: "someone", continues: id, attempt: 2, supersededBy: undefined, completionDelivery: "delivered", continueAfter: undefined, ending: undefined });
    }
    await sweepDelegateJobs(w.deps);
    const j = w.job(id);
    if (mode === "continued") {
      assert.equal(j.completionDelivery, "not-needed");
      assert.equal(w.calls.synth.length, 0);
    } else if (mode === "refused") {
      assert.equal(j.completionDelivery, "delivered");
      assert.equal(w.calls.synth.length, 1, "the result is posted now");
    } else {
      assert.equal(j.completionDelivery, "not-needed");
      assert.deepEqual(log, [], "nothing to send: the continuation exists");
    }
  }
});

test("deferred: a `deferred` round is not an in-flight delivery — continueJob isn't refused for it, and the result sweep ignores it", async () => {
  const w = specialistWorld();
  const id = await finishedSpecialist(w, { isolation: "none" });
  w.jobs.find((j) => j.id === id).completionDelivery = "deferred";
  w.calls.synth.length = 0;
  assert.equal(await retryPendingDeliveries(w.deps), 0);
  assert.equal(w.calls.synth.length, 0);
  const res = await continueJob(id, { prompt: "answer", sessionID: PARENT }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
});

test("end to end: an answer steered into a running task that ended without consuming it is cancelled, the round is deferred, ONE continuation carries the answer, and only the continuation's result reaches the chat", async () => {
  const { w, id, child } = await tqTask();
  await w.engine.handleQuestion(FORM(child));
  const [asked] = await w.tq.listOpen({});
  const answered = await answerSettled(w.tq, asked.id, [["Add to @conversion-cro"]]);
  assert.equal(answered.ok, true, JSON.stringify(answered));
  assert.equal(answered.question.delivery, "steer");
  const steered = w.calls.send.at(-1);
  assert.equal(steered.delivery, "steer");
  // the turn ends before its next step could take the message: it is still in the inbox
  w.inboxes.set(child, [{ id: steered.messageID, type: "user" }]);
  w.say(child, "Done with what did not depend on the answer.");
  w.finish(child, "succeeded", T0 + 9);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));

  assert.deepEqual(w.calls.cancelled, [{ sid: child, iid: steered.messageID }]);
  const old = w.job(id);
  assert.equal(old.completionDelivery, "not-needed");
  const next = w.jobs.find((j) => j.continues === id);
  assert.ok(next, "the continuation exists");
  assert.equal(old.supersededBy, next.id);
  assert.equal(next.status, "running");
  assert.equal(next.rootJobId, id);
  assert.ok(next.launch.text.startsWith('Answer from the user to your question "'), next.launch.text);
  assert.ok(next.launch.text.includes("Add to @conversion-cro"));
  assert.equal(next.askedUser, true);
  assert.equal(w.calls.synth.length, 0, "the finished round posted nothing");
  assert.equal(w.calls.kill.length, 0, "and its window belongs to the continuation");
  const q = (await w.tq.listOpen({}))[0];
  assert.equal(q, undefined, "nothing is open any more");
  assert.equal(w.tq.hasOpen(id), false);

  // the continuation ends: it is the one result the chat gets
  w.say(child, "Applied the answer.");
  w.finish(child, "succeeded", T0 + 12);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.equal(w.job(next.id).status, "done");
  assert.equal(w.calls.synth.length, 1);
  assert.equal(w.calls.synth[0].body.id, w.job(next.id).completionMessageId);
  assert.ok(w.calls.synth[0].body.text.includes("Applied the answer."));
  await closeTq(w);
});

test("end to end: an answer after the task finished continues it (no steer); the question card clears", async () => {
  const { w, id, child } = await tqTask();
  await w.engine.handleQuestion(FORM(child));
  w.say(child, "Done.");
  w.finish(child, "succeeded", T0 + 9);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.equal(w.job(id).completionDelivery, "delivered", "ended with the question open: an ordinary result");
  const [asked] = await w.tq.listOpen({});
  const res = await answerSettled(w.tq, asked.id, [["Create @pricing-copy"]]);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.question.delivery, "continue");
  assert.equal(w.jobs.filter((j) => j.continues === id).length, 1);
  await closeTq(w);
});

// ---------------------------------------------------------------------------
// deliverResult:false and the hook that tells the engine a round ended (spec §5.4)
// ---------------------------------------------------------------------------
test("deliverResult:false: finishing writes `not-needed`, posts nothing (not through admission either), and still cleans up", async () => {
  const w = world();
  const id = await start(w, { deliverResult: false });
  assert.equal(w.job(id).deliverResult, false);
  w.say(w.job(id).childSessionID, "result");
  w.finish(w.job(id).childSessionID, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", w.job(id).childSessionID));
  const j = w.job(id);
  assert.equal(j.status, "done");
  assert.equal(j.completionDelivery, "not-needed");
  assert.deepEqual(results(w), { records: 0 });
  assert.equal(w.calls.rmWorktree.length, 1, "the worktree is cleaned up as for any finished job");
  assert.equal(await retryPendingDeliveries(w.deps), 0);
});

test("deliverResult:false: stopping writes `not-needed` and posts nothing; a failure too", async () => {
  const w = world();
  const stopped = await start(w, { deliverResult: false });
  assert.equal((await stopJob(stopped, w.deps)).ok, true);
  assert.equal(w.job(stopped).completionDelivery, "not-needed");
  const failed = await start(w, { deliverResult: false });
  w.finish(w.job(failed).childSessionID, "failed", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.failed", w.job(failed).childSessionID, { error: { message: "boom" } }));
  assert.equal(w.job(failed).completionDelivery, "not-needed");
  assert.deepEqual(results(w), { records: 0 });
  // an ordinary job still posts
  const plain = await start(w);
  await stopJob(plain, w.deps);
  assert.equal(w.job(plain).completionDelivery, "delivered");
  assert.equal(w.records.size, 1);
});

test("deliverResult:false survives continueJob and resume", async () => {
  const w = world();
  const id = await start(w, { deliverResult: false });
  await finishPlain(w, id);
  const next = await continueJob(id, { prompt: "again", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.job.deliverResult, false);
  await finishPlain(w, next.job.id, T0 + 4);
  assert.equal(w.job(next.job.id).completionDelivery, "not-needed");
  assert.deepEqual(results(w), { records: 0 });
  const p = world();
  const pid = await pausedJob(p, { deliverResult: false });
  assert.equal((await resumeJob(pid, p.deps)).ok, true);
  assert.equal(p.job(pid).deliverResult, false);
  p.finish(p.job(pid).childSessionID, "succeeded", T0 + 6);
  await createDelegateEngine(p.deps).observeRaw(raw("session.execution.succeeded", p.job(pid).childSessionID));
  assert.equal(p.job(pid).completionDelivery, "not-needed");
});

test("targetProject: a parent with no window of its own (a routine's headless session) still launches into the named workspace", async () => {
  const w = world();
  w.sessions.set("ses_headless", { id: "ses_headless", directory: REPO });
  const res = await startJob(input({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: "ses_headless", targetProject: "manta-agents", deliverResult: false }), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.calls.window[0].sessionName, "manta-agents");
  assert.equal(w.job(res.job.id).tmuxSession, "manta-agents");
  w.finish(res.job.childSessionID, "succeeded", T0 + 1);
  await createDelegateEngine(w.deps).observeRaw(raw("session.execution.succeeded", res.job.childSessionID));
  assert.equal(w.job(res.job.id).completionDelivery, "not-needed");
  assert.deepEqual(results(w), { records: 0 }, "nothing is posted into the headless session");
});

test("afterJobEnded: called once for every round that ends — finished, failed, stopped — for any job, after the Architect hook, with the job's final record; a throwing hook breaks nothing", async () => {
  const w = specialistWorld();
  const order = [];
  w.deps.onJobEnded = async (job) => { order.push(["onJobEnded", job.id]); };
  w.deps.afterJobEnded = async (job) => { order.push(["after", job.id, job.status]); };
  const arch = await start(w, archInput(w));
  w.finish(w.job(arch).childSessionID, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", w.job(arch).childSessionID));
  assert.deepEqual(order, [["onJobEnded", arch], ["after", arch, "done"]]);
  order.length = 0;
  const dev = await start(w, autonomyInput(w, { isolation: "none" }));
  w.finish(w.job(dev).childSessionID, "failed", T0 + 2);
  await w.engine.observeRaw(raw("session.execution.failed", w.job(dev).childSessionID, { error: { message: "boom" } }));
  assert.deepEqual(order, [["after", dev, "failed"]], "not only Architect jobs");
  order.length = 0;
  const stopped = await start(w, autonomyInput(w, { isolation: "none" }));
  await stopJob(stopped, w.deps);
  assert.deepEqual(order, [["after", stopped, "stopped"]]);
  order.length = 0;
  const plain = world();
  plain.deps.afterJobEnded = async (job) => { order.push(["after", job.id]); throw new Error("boom"); };
  const pid = await start(plain);
  await stopJob(pid, plain.deps);
  assert.deepEqual(order, [["after", pid]]);
  assert.equal(plain.records.size, 1, "the result was still posted");
});

test("deferred round: a sweep that runs while the answers are being sent leaves the round alone (it would read 'nothing left to send' and post the result of a round whose continuation is on its way)", async () => {
  const log = [];
  let release;
  const gate = new Promise((res) => (release = res));
  const w = gateWorld(log, { onRoundSettled: async () => { log.push(["settled"]); await gate; return { continued: true }; } });
  const t = await gateTask(w, { inbox: STEERED });
  const finishing = t.end();
  for (let i = 0; i < 200 && !log.some((l) => l[0] === "settled"); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.job(t.id).completionDelivery, "deferred");
  await sweepDelegateJobs(w.deps);
  assert.equal(log.filter((l) => l[0] === "settled").length, 1, "not sent a second time");
  assert.equal(w.job(t.id).completionDelivery, "deferred", "not flipped to pending under the first call");
  assert.equal(w.calls.synth.length, 0);
  release();
  await finishing;
  assert.equal(w.job(t.id).completionDelivery, "not-needed");
  assert.equal(w.calls.synth.length, 0);
  assert.equal(w.calls.kill.length, 0);
});

test("deliverToTask: a child with a handoff pending is never steered into — the answer waits for the round to end (continue-pending); a dismissal is just 'none'", async () => {
  const { w, id, child } = await askerWorld();
  w.deps.deferSettlement = (sid) => sid === child;
  const before = w.calls.send.length;
  assert.deepEqual(await deliverToTask(id, "T", { messageID: "msg_a", kept: true }, w.deps), { delivery: "continue-pending" });
  assert.equal(w.calls.send.length, before, "nothing steered into the child being replaced");
  assert.equal(w.job(id).continueAfter, true);
  assert.deepEqual(await deliverToTask(id, "x", { steerOnly: true }, w.deps), { delivery: "none" });
});

// ---- Architect v2 §3.4: a label the server sets on a running round ("Trial running · case 2 of 3") ----
import { setJobLabel } from "./delegate.mjs";

test("setJobLabel: sets a running round's label; null clears only a label with the given prefix; a finished round is left alone", async () => {
  const w = world();
  const id = await start(w);
  assert.equal(await setJobLabel(id, "Trial running · case 1 of 2", {}, w.deps), true);
  assert.equal(w.job(id).jobProgress.label, "Trial running · case 1 of 2");
  assert.equal(typeof w.job(id).jobProgress.labelAt, "number");
  assert.equal(await setJobLabel(id, null, { clearPrefix: "Trial running · " }, w.deps), true);
  assert.equal(w.job(id).jobProgress.label, "");
  // the model's own report since then is kept
  w.jobs.find((j) => j.id === id).jobProgress.label = "Writing the draft";
  assert.equal(await setJobLabel(id, null, { clearPrefix: "Trial running · " }, w.deps), false);
  assert.equal(w.job(id).jobProgress.label, "Writing the draft");
  await finishPlain(w, id);
  assert.equal(await setJobLabel(id, "Trial running · case 2 of 2", {}, w.deps), false, "not on a finished round");
});

// ---- a task's model: named at the start, kept by every later round unless a round names another ----

const APPROVED = [
  { providerID: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { providerID: "openai", id: "gpt-6-sol", name: "GPT-6 Sol" },
  { providerID: "openai", id: "gpt-6-luna", name: "GPT-6 Luna" },
];
const SONNET = { providerID: "anthropic", modelID: "claude-sonnet-5-5" };
const SOL = { providerID: "openai", modelID: "gpt-6-sol" };

/** A finished lead task that started on `model` (a "provider/model" string, or none), in a world whose approved models are APPROVED. */
async function finishedOnModel(model) {
  const w = liveWorld();
  w.deps.autonomyPolicy = async () => MODES.balanced;
  w.deps.listModels = async () => APPROVED;
  w.deps.configGet = async () => ({});
  const id = await start(w, { agent: "agent-dev", isolation: "worktree", requestedBy: "manta", allowPr: false, agentName: "Dev", request: "Fix login", specialist: true, autonomy: { load: async () => MODES.balanced, check: () => null }, model: model ?? "anthropic/claude-sonnet-5-5" });
  const child = w.job(id).childSessionID;
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.equal(w.job(id).completionDelivery, "delivered");
  w.calls.send.length = 0;
  return { w, id };
}

test("continueJob without a model: the next round runs on the model the task last ran on, and its record says so", async () => {
  const { w, id } = await finishedOnModel("openai/gpt-6-sol");
  const res = await continueJob(id, { prompt: "round two", sessionID: PARENT }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(w.calls.send.at(-1).model, SOL, "the prompt is sent on that model");
  assert.deepEqual(res.job.launch.model, SOL);
  assert.equal(res.job.requestedModel, "openai/gpt-6-sol");
  assert.equal(res.job.modelUsed, "openai/gpt-6-sol");
  // and a third round keeps it too
  w.finish(res.job.childSessionID, "succeeded", T0 + 2);
  await w.engine.observeRaw(raw("session.execution.succeeded", res.job.childSessionID));
  w.calls.send.length = 0;
  const third = await continueJob(res.job.id, { prompt: "round three", sessionID: PARENT }, w.deps);
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.deepEqual(w.calls.send.at(-1).model, SOL);
});

test("continueJob with a model: that round runs on the new model, the record says so, and later rounds keep it", async () => {
  const { w, id } = await finishedOnModel("anthropic/claude-sonnet-5-5");
  const res = await continueJob(id, { prompt: "review it", sessionID: PARENT, model: "openai/gpt-6-sol" }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(w.calls.send.at(-1).model, SOL);
  assert.deepEqual(res.job.launch.model, SOL);
  assert.equal(res.job.model, "openai/gpt-6-sol");
  assert.equal(res.job.requestedModel, "openai/gpt-6-sol");
  assert.equal(res.job.modelUsed, "openai/gpt-6-sol");
  assert.equal(w.job(id).requestedModel, "anthropic/claude-sonnet-5-5", "the earlier round's record is not rewritten");
  w.finish(res.job.childSessionID, "succeeded", T0 + 2);
  await w.engine.observeRaw(raw("session.execution.succeeded", res.job.childSessionID));
  w.calls.send.length = 0;
  const third = await continueJob(res.job.id, { prompt: "once more", sessionID: PARENT }, w.deps);
  assert.deepEqual(w.calls.send.at(-1).model, SOL);
  assert.equal(third.job.modelUsed, "openai/gpt-6-sol");
});

test("continueJob with a model nobody approved: refused naming the closest approved ones, no round starts and nothing is sent", async () => {
  const { w, id } = await finishedOnModel("anthropic/claude-sonnet-5-5");
  const before = w.jobs.length;
  const res = await continueJob(id, { prompt: "review it", sessionID: PARENT, model: "openai/gpt-7-sol" }, w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /gpt-7-sol/);
  assert.match(res.error, /openai\/gpt-6-sol/, "names a close approved model");
  assert.equal(w.jobs.length, before, "no successor record");
  assert.equal(w.job(id).supersededBy, undefined, "the old record is still the live one");
  assert.equal(w.calls.send.length, 0);
});

test("task model: the posted result carries the model the task ran on in its manta metadata (so the transcript keeps it); omitted when none", async () => {
  const named = await finishedOnModel("openai/gpt-6-sol");
  assert.equal(buildResultSynthetic(named.w.job(named.id)).metadata.manta.model, "openai/gpt-6-sol");
  const plain = await finishedOnModel(null);
  const { launch: _l, model: _m, requestedModel: _r, ...unrecorded } = plain.w.job(plain.id);
  assert.equal("model" in buildResultSynthetic(unrecorded).metadata.manta, false);
  // the round that ran on a new model says that one
  const { w, id } = await finishedOnModel("anthropic/claude-sonnet-5-5");
  const next = await continueJob(id, { prompt: "review it", sessionID: PARENT, model: "openai/gpt-6-sol" }, w.deps);
  assert.equal(buildResultSynthetic(next.job).metadata.manta.model, "openai/gpt-6-sol");
});

// ---------------------------------------------------------------------------
// Agent chat tasks (docs/superpowers/specs/2026-11-28-agent-chat-tasks.md §6.6–§6.8): the knowledge pin is awaited and verified
// BEFORE the opening prompt; the record carries the project and where the task started; a seat owed is on the record.
// ---------------------------------------------------------------------------

const RONDA = "ronda-0f9e8d7c6b";
const chatTask = (extra = {}) => input({ knowledgeProject: RONDA, project: { slug: RONDA, name: "Ronda" }, startedFrom: "agent-chat", ...extra });
const PIN_REFUSED = "Couldn't attach Ronda's notes to the task; nothing was sent to it";
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

test("AC-5.3a a pin that resolves slowly (2 s) delays the opening prompt: nothing is sent before it resolves", async () => {
  const w = world();
  let resolved = false;
  w.deps.pinKnowledgeSession = async (a) => {
    w.calls.pin = [...(w.calls.pin ?? []), a];
    await sleepMs(2000);
    resolved = true;
    return { slug: RONDA };
  };
  const started = startJob(chatTask(), w.deps);
  await sleepMs(900);
  assert.equal(w.calls.send.length, 0, "no prompt while the pin is pending");
  const res = await started;
  assert.equal(res.ok, true);
  assert.equal(resolved, true);
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.calls.pin[0].sessionID, res.job.childSessionID);
  assert.equal(w.calls.pin[0].force, true);
  assert.equal(w.calls.pin[0].directory, WT, "the worktree the child was moved into");
});

for (const [label, pin] of [
  ["throws", async () => { throw new Error("knowledge exploded"); }],
  ["returns null while knowledge is on", async () => null],
  ["returns another project's slug", async () => ({ slug: "mantaui-1a2b3c4d5e" })],
  ["never answers (10 s timeout)", () => new Promise(() => {})],
]) {
  test(`AC-5.3b a pin that ${label} refuses the launch: record, child, window and worktree removed, no prompt, the sentence returned`, async () => {
    const w = world();
    w.deps.pinTimeoutMs = 50;
    w.deps.pinKnowledgeSession = pin;
    await assertPinRefusedLaunch(w);
  });
}

test("a task started under a hidden (internal) parent never inherits its marker: the pin of a named project sees an ordinary task session and the launch goes on", async () => {
  const w = world();
  w.sessions.set("ses_hidden", { id: "ses_hidden", directory: REPO, metadata: { manta: { tracker: "p", internal: true } } });
  // the production pin refuses (null) a session Manta marked internal: `sessionExclusion` is its own check
  w.deps.pinKnowledgeSession = async ({ sessionID }) => (sessionExclusion(w.sessions.get(sessionID)) ? null : { slug: RONDA });
  const res = await startJob(chatTask({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, parentSessionID: "ses_hidden" }), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.calls.send.length, 1, "the opening prompt was sent");
  assert.equal(isMarkedInternal(w.sessions.get(res.job.childSessionID)), false, "the child is not an internal session");
});

test("AC-5.3c with the knowledge layer off (`{disabled:true}`) the launch goes on", async () => {
  const w = world();
  w.deps.pinKnowledgeSession = async () => ({ disabled: true });
  const res = await startJob(chatTask(), w.deps);
  assert.equal(res.ok, true);
  assert.equal(w.calls.send.length, 1);
});

test("AC-5.3 the pin is awaited for every delegate job, but without a knowledgeProject a failing pin still never fails the launch", async () => {
  for (const pin of [async () => { throw new Error("boom"); }, async () => null, () => { throw new Error("sync boom"); }]) {
    const w = world();
    w.deps.pinKnowledgeSession = pin;
    const res = await startJob(input(), w.deps);
    assert.equal(res.ok, true);
    assert.equal(w.calls.send.length, 1);
  }
  const w = world();
  const order = [];
  const send = w.deps.sendChildPrompt;
  w.deps.sendChildPrompt = async (a) => (order.push("prompt"), send(a));
  w.deps.pinKnowledgeSession = async () => { await sleepMs(30); order.push("pin"); return { slug: "x" }; };
  await startJob(input(), w.deps);
  assert.deepEqual(order, ["pin", "prompt"], "awaited: a slow pin can no longer lose the race");
});

test("AC-7.8 a restart between the record and the pin: the reconcile runs the same awaited pin; notes that can't be checked for 30 minutes RELEASE the launch — nothing is deleted, the slot is freed, the request can retry", async () => {
  const w = world();
  const abandoned = [];
  w.deps.requestDelivery = { abandonReservation: (operationId, message, opts) => abandoned.push({ operationId, message, opts }), afterJobEnded: async () => {} };
  w.fail.create = netErr();
  await startJob(chatTask(), w.deps);
  const job = w.jobs[0];
  assert.equal(job.launchState, "uncertain");
  w.job(job.id).requestTracking = { operationId: "op_pin" }; // the tracked variant: the request holds this launch as "couldn't confirm"
  w.sessions.set(job.childSessionID, { id: job.childSessionID, parentID: PARENT, directory: REPO });
  w.deps.pinKnowledgeSession = async () => { throw new Error("knowledge exploded"); };
  await reconcileV2Jobs(w.deps);
  assert.deepEqual([w.job(job.id).status, abandoned.length], ["running", 0], "not a refusal yet: it is tried again");
  at(w, 31);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.send.length, 0, "nothing was sent to the task");
  assert.equal(w.records.size, 1, "the chat gets the failed result");
  assert.deepEqual(w.calls.rmWorktree.concat(w.calls.del, w.calls.kill), [], "no worktree removed, no session deleted, no window closed");
  assert.ok(w.sessions.has(job.childSessionID));
  const kept = w.job(job.id);
  assert.ok(kept, "the record is kept: it still points at the session and the worktree");
  assert.deepEqual([kept.status, kept.launchState, kept.endReason, kept.cleanedUp], ["failed", "never_started", "never-started", false]);
  assert.equal(w.jobs.filter(countsTowardCap).length, 0, "the running slot is freed");
  assert.deepEqual(abandoned.map((a) => a.operationId), ["op_pin"], "the request operation is made retryable");
  assert.match(abandoned[0].message, /notes|nothing was started/);
  // the same restart with a pin that works completes the launch
  const ok = world();
  ok.fail.create = netErr();
  await startJob(chatTask(), ok.deps);
  ok.sessions.set(ok.jobs[0].childSessionID, { id: ok.jobs[0].childSessionID, parentID: PARENT, directory: REPO });
  ok.deps.pinKnowledgeSession = async () => ({ slug: RONDA });
  await reconcileV2Jobs(ok.deps);
  assert.equal(ok.jobs[0].launchState, "running");
  assert.equal(ok.calls.send.length, 1);
});

test("§6.8 the record carries project, startedFrom, knowledgeProject and seatOwed — only when well-formed", async () => {
  const w = world();
  w.deps.pinKnowledgeSession = async () => ({ slug: RONDA });
  const res = await startJob(chatTask({ seatOwed: { project: RONDA, projectName: "Ronda" } }), w.deps);
  const job = w.job(res.job.id);
  assert.deepEqual(job.project, { slug: RONDA, name: "Ronda" });
  assert.equal(job.startedFrom, "agent-chat");
  assert.equal(job.knowledgeProject, RONDA);
  assert.deepEqual(job.seatOwed, { project: RONDA, projectName: "Ronda" });
  assert.equal("seatAdded" in job, false, "no seatAdded at start");
  const bad = world();
  const r2 = await startJob(input({ project: { slug: 7 }, startedFrom: "somewhere", knowledgeProject: 5, seatOwed: { project: "x" } }), bad.deps);
  const j2 = bad.job(r2.job.id);
  for (const k of ["project", "startedFrom", "knowledgeProject", "seatOwed"]) assert.equal(k in j2, false, `${k} is not stored when malformed`);
});

test("§6.8 a continuation keeps the task's project, startedFrom and knowledgeProject, and never inherits seatOwed", async () => {
  const w = world();
  w.deps.pinKnowledgeSession = async () => ({ slug: RONDA });
  const res = await startJob(chatTask({ seatOwed: { project: RONDA, projectName: "Ronda" } }), w.deps);
  w.finish(res.job.childSessionID, "succeeded", T0 + 5);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(res.job.id).status, "done");
  const next = await continueJob(res.job.id, { prompt: "another round", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  const c = w.job(next.job.id);
  assert.deepEqual(c.project, { slug: RONDA, name: "Ronda" });
  assert.equal(c.startedFrom, "agent-chat");
  assert.equal(c.knowledgeProject, RONDA);
  assert.equal("seatOwed" in c, false);
});

test("AC-2.1 the completion text names the project right after the status line", () => {
  const text = buildCompletionText({ name: "fix-it", status: "done", result: "All good", project: { slug: RONDA, name: "Ronda" } });
  const lines = text.split("\n");
  assert.equal(lines[0], '[background job "fix-it" ended]');
  assert.equal(lines[1], "Project: Ronda");
  assert.equal(buildCompletionText({ name: "fix-it", status: "done", result: "x" }).includes("Project:"), false, "other tasks are unchanged");
});

test("§6.7 settleSeat: clears seatOwed once, sets seatAdded only when the caller made the file, is idempotent and never touches an ended record's other fields", async () => {
  const w = world();
  w.deps.pinKnowledgeSession = async () => ({ slug: RONDA });
  const engine = createDelegateEngine(w.deps);
  const a = await startJob(chatTask({ seatOwed: { project: RONDA, projectName: "Ronda" } }), w.deps);
  const out = await engine.settleSeat(a.job.id, { created: true });
  assert.equal(out.ok, true);
  assert.deepEqual(w.job(a.job.id).seatAdded, { project: RONDA, projectName: "Ronda" });
  assert.equal("seatOwed" in w.job(a.job.id), false);
  assert.equal((await engine.settleSeat(a.job.id, { created: true })).ok, true, "idempotent");
  const b = await startJob(chatTask({ name: "second", prompt: "A second task", seatOwed: { project: RONDA, projectName: "Ronda" } }), w.deps);
  await engine.settleSeat(b.job.id, { created: false });
  assert.equal("seatAdded" in w.job(b.job.id), false, "someone else made the file: no seatAdded");
  assert.equal("seatOwed" in w.job(b.job.id), false);
  assert.deepEqual(await engine.settleSeat("nope", { created: true }), { ok: false });
});

test("AC-2.2 the result the parent receives names the task's project, where it started, its branch and isolation, so the card needs no record", async () => {
  const w = world();
  w.deps.pinKnowledgeSession = async () => ({ slug: RONDA });
  const res = await startJob(chatTask({ isolation: "worktree" }), w.deps);
  const synthetic = buildResultSynthetic(w.job(res.job.id));
  assert.deepEqual(synthetic.metadata.manta.project, { slug: RONDA, name: "Ronda" });
  assert.equal(synthetic.metadata.manta.startedFrom, "agent-chat");
  assert.equal(synthetic.metadata.manta.branch, w.job(res.job.id).branch);
  assert.equal(synthetic.metadata.manta.isolation, "worktree");
  const plain = buildResultSynthetic({ id: "x", name: "n", status: "done", childSessionID: "c", completionMessageId: "m" });
  for (const k of ["project", "startedFrom", "branch", "isolation"]) assert.equal(k in plain.metadata.manta, false, `${k} only for a chat task`);
});

// ---------------------------------------------------------------------------
// The knowledge boundary fails CLOSED: "couldn't check" is not "off". The real knowledge engine is wired the way index.mjs wires it
// (`pinKnowledgeSession: engine.pinForTask`); only its settings read is made to fail.
// ---------------------------------------------------------------------------

async function knowledgeWorld({ stored, readable = () => true, clock = { t: 1_000 } } = {}) {
  const { createKnowledgeEngine } = await import("./knowledge/engine.mjs");
  const { execGitRunner, fakeBackgroundBudget, tmpDir } = await import("./knowledge/testHelpers.mjs");
  const dir = await tmpDir("knowledge-pin-");
  const engine = createKnowledgeEngine({
    backgroundBudget: fakeBackgroundBudget(),
    dir,
    git: execGitRunner(dir),
    config: { get: async () => { if (!readable()) throw new Error("config unreadable"); return { knowledge: stored }; }, update: async () => {} },
    now: () => clock.t,
    loadLint: async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) }),
    secretValues: () => [],
    fireNotify: async () => {},
    maintenanceMs: 3_600_000,
    log: () => {},
    listSessionsPage: async () => [],
  });
  await engine.start();
  const w = world();
  w.deps.pinKnowledgeSession = (a) => engine.pinForTask(a);
  return { w, engine, clock };
}

// A launch whose knowledge pin was refused: the sentence is returned and nothing of the task is left behind.
async function assertPinRefusedLaunch(w) {
  const res = await startJob(chatTask(), w.deps);
  assert.equal(res.ok, false);
  assert.equal(res.error, PIN_REFUSED);
  nothingLeft(w);
  assert.equal(w.calls.send.length, 0, "nothing was sent to the task");
  assert.deepEqual(w.calls.del, [w.calls.create[0].id]);
  assert.equal(w.calls.kill.length, 1, "the window was closed");
  assert.equal(w.records.size, 0, "no result message: the task never existed");
}

test("AC-5.3b the knowledge SETTINGS can't be read: the launch is refused like any failed pin — no prompt, record, child, window and worktree removed", async () => {
  let readable = true;
  const { w, clock, engine } = await knowledgeWorld({ readable: () => readable });
  readable = false;
  clock.t += 60_000; // the memo of the last good read has expired: the box really can't tell
  await assertPinRefusedLaunch(w);
  await engine.stop();
});

test("AC-5.3b the knowledge layer failed to start (not 'off'): the launch is refused the same way", async () => {
  const { createKnowledgeEngine } = await import("./knowledge/engine.mjs");
  const { execGitRunner, fakeBackgroundBudget, tmpDir } = await import("./knowledge/testHelpers.mjs");
  const dir = await tmpDir("knowledge-pin-broken-");
  const engine = createKnowledgeEngine({
    backgroundBudget: fakeBackgroundBudget(),
    dir,
    git: { run: async () => { throw new Error("git is broken"); } },
    config: { get: async () => ({}), update: async () => {} },
    log: () => {},
    listSessionsPage: async () => [],
    secretValues: () => [],
    loadLint: async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) }),
  });
  const w = world();
  w.deps.pinKnowledgeSession = (a) => engine.pinForTask(a);
  const res = await startJob(chatTask(), w.deps);
  assert.equal(res.ok, false);
  assert.equal(res.error, PIN_REFUSED);
  nothingLeft(w);
  assert.equal(w.calls.send.length, 0);
});

test("AC-5.3c an EXPLICITLY disabled knowledge layer still lets the launch go on (there are no notes to serve)", async () => {
  const { w, engine } = await knowledgeWorld({ stored: { enabled: false } });
  const res = await startJob(chatTask(), w.deps);
  assert.equal(res.ok, true);
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.jobs.length, 1);
  await engine.stop();
});

// ---------------------------------------------------------------------------
// the context report: which instruction sources a task received, and how big each one was
// ---------------------------------------------------------------------------

test("context report: a launched job records its AGENTS.md files, the named prompt parts, the remainder as the request and the job boilerplate", async () => {
  const w = world();
  const seen = [];
  w.deps.contextFiles = async (directory) => {
    seen.push(directory);
    return [
      { kind: "global-agents-md", name: "/h/.config/opencode/AGENTS.md", bytes: 60_000 },
      { kind: "agents-md", name: `${directory}/AGENTS.md`, bytes: 292_000 },
    ];
  };
  const prompt = `${"r".repeat(500)}`;
  const id = await start(w, { prompt, agent: "agent-dev", isolation: "worktree", contextParts: [{ kind: "seat-brief", bytes: 120 }, { kind: "learned-preferences", bytes: 300 }, { kind: "agent-instructions", bytes: 2_000 }] });
  const job = w.job(id);
  assert.deepEqual(seen, [WT], "measured where the task runs: its own worktree");
  const rep = job.contextReport;
  assert.equal(rep.v, 1);
  const by = Object.fromEntries(rep.sources.map((s) => [s.kind + (s.kind === "agents-md" ? "" : ""), s.bytes]));
  assert.equal(by["global-agents-md"], 60_000);
  assert.equal(by["agents-md"], 292_000);
  assert.equal(by["seat-brief"], 120);
  assert.equal(by["learned-preferences"], 300);
  assert.equal(by["agent-instructions"], 2_000, "the agent's own instructions are NOT part of the prompt: not subtracted from it");
  assert.equal(by.request, 500 - 120 - 300, "the prompt minus the parts it carries");
  const sent = w.calls.send[0].text;
  assert.equal(by["job-boilerplate"], Buffer.byteLength(sent) - 500, "everything the launch added around the prompt");
  assert.equal(rep.bytes, rep.sources.reduce((n, s) => n + s.bytes, 0));
  assert.equal(rep.tokens, Math.ceil(rep.bytes / 4));
});

test("context report: read-only agent jobs are measured in the parent's folder; a failing file read never blocks the launch", async () => {
  const w = world();
  const seen = [];
  w.deps.contextFiles = async (directory) => {
    seen.push(directory);
    throw new Error("disk on fire");
  };
  const id = await start(w, { agent: "agent-scout", isolation: "none" });
  assert.deepEqual(seen, [REPO]);
  const job = w.job(id);
  assert.equal(w.calls.send.length, 1);
  assert.ok(job.contextReport.sources.some((s) => s.kind === "job-boilerplate"), "the parts known without the files are still recorded");
  assert.ok(!job.contextReport.sources.some((s) => s.kind === "agents-md"));
});

test("context report: it reaches a reader of the task (listJobs) and a follow-up round keeps it", async () => {
  const w = world();
  w.deps.contextFiles = async () => [{ kind: "agents-md", name: "/repo/AGENTS.md", bytes: 1000 }];
  const id = await start(w, { agent: "agent-dev", isolation: "worktree" });
  const listed = await listJobs({ sessionID: PARENT }, { load: w.deps.load });
  assert.equal(listed.find((j) => j.id === id).contextReport.sources[0].bytes, 1000);
  w.finish(w.job(id).childSessionID, "succeeded");
  await settleV2Job(w.job(id), w.deps);
  const next = await continueJob(id, { prompt: "fix round", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.job.contextReport.sources[0].bytes, 1000);
});

test("context report: the knowledge briefing, served later, is added to the task that owns the session (and only that one)", async () => {
  const w = world();
  const id = await start(w);
  const engine = createDelegateEngine(w.deps);
  assert.equal(await engine.noteContextPart(w.job(id).childSessionID, { kind: "knowledge-briefing", bytes: 5_800 }), true);
  assert.equal(w.job(id).contextReport.sources.find((s) => s.kind === "knowledge-briefing").bytes, 5_800);
  const before = w.job(id).contextReport.bytes;
  await engine.noteContextPart(w.job(id).childSessionID, { kind: "knowledge-briefing", bytes: 5_800 });
  assert.equal(w.job(id).contextReport.bytes, before, "noting it twice changes nothing");
  assert.equal(await engine.noteContextPart("ses_nobody", { kind: "knowledge-briefing", bytes: 1 }), false);
});

// ---------------------------------------------------------------------------
// How a job ends: the agent's own line, and what its session still had running
// (spec 2026-12-05-honest-trials-job-ends-guidance, Part B)
// ---------------------------------------------------------------------------

const shell = (over = {}) => ({ id: "sh_1", status: "running", command: "sleep 360; echo long-finished", sessionID: null, startedAt: T0 - 12 * 60_000, ...over });
// (`outcome`: a turn that failed ends at once with its commands running; one that succeeded is held while they run: delegateCommandWait.test.mjs)
const endedWorld = async (shells, { say = "All set, waiting on the gate.\nSecond line.", outcome = "succeeded" } = {}) => {
  const w = world();
  w.shellReads = [];
  w.deps.redactText = async (t) => t; // (a scanner that finds nothing; the tests below that need one set their own)
  w.deps.listRunningShells = async (dir) => {
    w.shellReads.push(dir);
    if (shells instanceof Error) throw shells;
    return typeof shells === "function" ? shells(w) : shells;
  };
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.say(child, say);
  w.finish(child, outcome, T0 + 5);
  return { w, id, child };
};

test("B1 a command the job's session started is still running when its turn fails: the job ends at once and the result says so", async () => {
  const { w, id, child } = await endedWorld((w) => [shell({ sessionID: w.jobs[0].childSessionID })], { outcome: "failed" });
  await reconcileV2Jobs(w.deps);
  const j = w.job(id);
  assert.equal(j.status, "failed");
  assert.deepEqual(w.shellReads, [WT], "read for the folder the job ran in");
  assert.deepEqual(j.commandsAtEnd, { checked: true, running: [{ command: "sleep 360; echo long-finished", startedAt: T0 - 12 * 60_000 }] });
  const text = w.calls.synth[0].body.text;
  assert.match(text, /^\[background job "[^"]+" failed\]/);
  assert.match(text, /\nStill running when it ended: `sleep 360; echo long-finished` \(started 12 min before it ended\)\n/);
  assert.equal(w.calls.send.length, 1, "nothing is sent into the session about it: only the job's opening prompt");
  assert.equal(w.calls.synth.length, 1);
  assert.equal(child, j.childSessionID);
});

test("B7 a secret in a still-running command is redacted before it is stored or sent: the scanner's hits, the credential forms, and a command is withheld when no scanner can run", async () => {
  const token = "sk-exampleSecret123";
  const cmd = (w) => [shell({ sessionID: w.jobs[0].childSessionID, command: `curl -H "Authorization: Bearer ${token}" https://api.example.com && STORE_KEY=abcd1234efgh5678 run` })];
  // the box's scanner redacts a value it knows (here a stored secret); the pattern pass covers the header it has no rule for
  const a = await endedWorld(cmd, { outcome: "failed" });
  a.w.deps.redactText = async (t) => t.replaceAll("abcd1234efgh5678", "[REDACTED]");
  await reconcileV2Jobs(a.w.deps);
  const stored = JSON.stringify(a.w.job(a.id));
  const sent = a.w.calls.synth[0].body.text;
  for (const where of [stored, sent]) {
    assert.ok(!where.includes(token) && !where.includes("abcd1234efgh5678"), "no secret value");
  }
  assert.match(sent, /Still running when it ended: `curl -H "Authorization: Bearer \[REDACTED\]"/);
  // no scanner, a scanner that can't run, a scanner that throws: the command is withheld, never shown
  for (const redactText of [undefined, async () => null, async () => { throw new Error("down"); }]) {
    const b = await endedWorld(cmd, { outcome: "failed" });
    if (redactText) b.w.deps.redactText = redactText;
    else delete b.w.deps.redactText;
    await reconcileV2Jobs(b.w.deps);
    assert.ok(!JSON.stringify(b.w.job(b.id)).includes(token) && !b.w.calls.synth[0].body.text.includes(token));
    assert.match(b.w.calls.synth[0].body.text, /Still running when it ended: `\[command withheld: the secret scanner couldn't run\]`/);
  }
});

test("B7b quoted secrets in a still-running command (--token 'x', API_TOKEN='x', --flag=\"x\") never reach the stored job or the lead's result", async () => {
  const T = "veryPrivateToken123456789";
  for (const command of [`deploy --token '${T}' --env prod`, `env API_TOKEN='${T}' sleep 90`, `deploy --api-key="${T} with spaces" now`, `deploy --secret='${T}'`]) {
    const a = await endedWorld((w) => [shell({ sessionID: w.jobs[0].childSessionID, command })], { outcome: "failed" }); // (a scanner that finds nothing: only the pattern pass can catch these)
    await reconcileV2Jobs(a.w.deps);
    const stored = JSON.stringify(a.w.job(a.id));
    const sent = a.w.calls.synth[0].body.text;
    assert.ok(!stored.includes(T) && !sent.includes(T), `${command}\n${stored}\n${sent}`);
    assert.match(sent, /Still running when it ended: `[^`]*\[REDACTED\]/);
  }
});

test("B2 nothing running: no line, no field", async () => {
  const { w, id } = await endedWorld([]);
  await reconcileV2Jobs(w.deps);
  assert.equal("commandsAtEnd" in w.job(id) && w.job(id).commandsAtEnd !== undefined, false);
  assert.doesNotMatch(w.calls.synth[0].body.text, /Still running|Couldn't check/);
});

test("B1 a command another session started in the same folder, or one that names no session, is not the job's", async () => {
  const { w, id } = await endedWorld(() => [shell({ id: "sh_a", sessionID: "ses_someone_else" }), shell({ id: "sh_b", sessionID: null })]);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).commandsAtEnd, undefined);
  assert.doesNotMatch(w.calls.synth[0].body.text, /Still running/);
});

test("B3 the list can't be read when a turn fails: the job still ends at once and the result says it couldn't check", async () => {
  const { w, id } = await endedWorld(new Error("opencode shell list 500"), { outcome: "failed" });
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).status, "failed");
  assert.deepEqual(w.job(id).commandsAtEnd, { checked: false, running: [] });
  assert.match(w.calls.synth[0].body.text, /\nCouldn't check for commands still running\n/);
});

test("B1 a failed or stopped job says what was still running too", async () => {
  const w = world();
  w.deps.redactText = async (t) => t;
  w.deps.listRunningShells = async () => [shell({ sessionID: w.jobs[0].childSessionID })];
  const id = await start(w);
  await finishV2Job(w.job(id), "failed", "the run was cut off", w.deps);
  assert.equal(w.job(id).status, "failed");
  assert.match(w.calls.synth[0].body.text, /^\[background job "[^"]+" failed\]\nStill running when it ended: `sleep 360/);
});

test("B6 the late turn OpenCode starts when the command exits does not reopen or double-report the ended job", async () => {
  const { w, id, child } = await endedWorld((w) => [shell({ sessionID: w.jobs[0].childSessionID })], { outcome: "failed" });
  await reconcileV2Jobs(w.deps);
  const before = structuredClone(w.job(id));
  assert.equal(w.calls.synth.length, 1);
  // the command exits: OpenCode posts a synthetic message and runs another turn, which ends with an outcome of its own
  w.active.add(child);
  await reconcileV2Jobs(w.deps);
  w.say(child, "The gate passed.");
  w.finish(child, "succeeded", T0 + 60 * 60_000);
  w.state.now = T0 + 61 * 60_000;
  await w.engine?.observeRaw?.(raw("session.execution.succeeded", child));
  await reconcileV2Jobs(w.deps);
  await settleV2Job(w.job(id), w.deps);
  assert.deepEqual(await finishV2Job(w.job(id), "done", null, w.deps), { ok: true, alreadyTerminal: true });
  const j = w.job(id);
  assert.equal(j.status, "failed");
  assert.equal(j.finishedAt, before.finishedAt);
  assert.equal(j.result, before.result);
  assert.deepEqual(j.commandsAtEnd, before.commandsAtEnd, "the fact stays what it was at the end");
  assert.equal(w.calls.synth.length, 1, "one result, however many turns the session runs afterwards");
});

test("B4 the line is the label of the agent's last request_report; else the first line of its final message", async () => {
  const labelled = await endedWorld([]);
  labelled.w.setMessages(labelled.child, [
    { info: { role: "assistant" }, parts: [{ type: "tool", tool: "request_report", state: { status: "completed", input: { text: "full text", label: "draft sent to Ana for review" } } }, { type: "text", text: "Done and dusted\nmore" }] },
  ]);
  await reconcileV2Jobs(labelled.w.deps);
  assert.equal(labelled.w.job(labelled.id).endLine, "draft sent to Ana for review");
  assert.match(labelled.w.calls.synth[0].body.text, /\nIts own line: draft sent to Ana for review\n/);

  const plain = await endedWorld([], { say: "Researched three vendors.\nDetails follow." });
  plain.w.deps.pathExists = () => true; // (this world keeps no disk: the job's worktree is there, so the lock check has nothing to restore)
  await reconcileV2Jobs(plain.w.deps);
  assert.equal(plain.w.job(plain.id).endLine, "Researched three vendors.");
  assert.match(plain.w.calls.synth[0].body.text, /^\[background job "[^"]+" ended\]\nIts own line: Researched three vendors\.\nBranch: [^\n]+\nWorktree: [^\n]+\nMachine: the box\. Use per task isn't measured there\.\n\nResearched three vendors\.\nDetails follow\./);
});

test("B4 a continuation's round never keeps the earlier round's line or still-running commands", async () => {
  const { w, id, child } = await endedWorld((w) => [shell({ sessionID: w.jobs[0].childSessionID })], { say: "Round one summary" });
  w.state.now = T0 + 61 * 60_000; // (past its hour of waiting; this world has nothing that stops a command)
  await reconcileV2Jobs(w.deps);
  w.state.now = T0 + 67 * 60_000; // (and it couldn't be told either)
  await reconcileV2Jobs(w.deps);
  await settled(() => w.calls.synth.length === 1);
  assert.equal(w.job(id).endLine, "Round one summary");
  assert.ok(w.job(id).commandsAtEnd);
  w.deps.listRunningShells = async () => [];
  const next = await continueJob(id, { prompt: "another round", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  w.state.now = T0 + 70 * 60_000;
  w.finish(child, "succeeded");
  // the round's own messages: after its launch message
  w.setMessages(child, [{ info: { id: next.job.launch.messageId, role: "user" }, parts: [] }, { info: { role: "assistant" }, parts: [{ type: "text", text: "Round two summary" }] }]);
  await reconcileV2Jobs(w.deps);
  const round2 = w.job(next.job.id);
  assert.equal(round2.status, "done");
  assert.equal(round2.endLine, "Round two summary");
  assert.equal(round2.commandsAtEnd, undefined);
});

test("buildCompletionText: the header says ended; the agent's line and the fact come right after the header and Project; a needs-a-decision end carries no line", () => {
  const base = { name: "n", status: "done", result: "body", endLine: "sent it", finishedAt: 100 * 60_000, commandsAtEnd: { checked: true, running: [{ command: "make", startedAt: 90 * 60_000 }] } };
  assert.equal(buildCompletionText(base), '[background job "n" ended]\nIts own line: sent it\nStill running when it ended: `make` (started 10 min before it ended)\n\nbody');
  assert.equal(buildCompletionText({ ...base, project: { name: "Atlas" } }).split("\n").slice(0, 3).join("|"), '[background job "n" ended]|Project: Atlas|Its own line: sent it');
  assert.doesNotMatch(buildCompletionText({ ...base, endedBlocked: true, commandsAtEnd: undefined }), /Its own line/);
  assert.match(buildCompletionText({ ...base, endedBlocked: true }), /^\[background job "n" needs a decision\]/);
  assert.equal(buildCompletionText({ name: "n", status: "done", result: "ok" }), '[background job "n" ended]\n\nok');
});

// ---------------------------------------------------------------------------
// the tracker's launch: ids minted when a label committed, one task per id
// ---------------------------------------------------------------------------
const MINTED = { jobId: "job_aaaaaaaa-1111", childSessionId: "ses_bbbbbbbb-2222", launchMessageId: "msg_cccccccc-3333", completionMessageId: "msg_dddddddd-4444" };
const TRACKER_REF = { itemId: "itm_1", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_1", project: "proj-1" };

test("tracker launch: a task started with pre-minted ids uses exactly those ids and carries its item's ref; the same ids again start nothing", async () => {
  const w = world();
  const res = await startJob(input({ premint: MINTED, tracker: TRACKER_REF }), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  const job = w.job(MINTED.jobId);
  assert.equal(job.childSessionID, MINTED.childSessionId);
  assert.equal(job.completionMessageId, MINTED.completionMessageId);
  assert.equal(job.launch.messageId, MINTED.launchMessageId);
  assert.deepEqual(job.tracker, TRACKER_REF);
  assert.equal(w.calls.create[0].id, MINTED.childSessionId, "the child session is created with the minted id");
  assert.equal(w.calls.send[0].messageID, MINTED.launchMessageId);
  const again = await startJob(input({ premint: MINTED, tracker: TRACKER_REF }), w.deps);
  assert.deepEqual([again.ok, again.code, again.jobId], [false, "ALREADY_STARTED", MINTED.jobId]);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.calls.create.length, 1, "no second child session");
  assert.equal(w.calls.send.length, 1, "no second prompt");
});

test("tracker launch: ids that are not minted ids are refused before anything is created", async () => {
  for (const premint of [{ ...MINTED, jobId: "job_x" }, { ...MINTED, childSessionId: "not-a-session" }, { jobId: MINTED.jobId }, "nope"]) {
    const w = world();
    const res = await startJob(input({ premint }), w.deps);
    assert.deepEqual([res.ok, w.jobs.length, w.calls.create.length], [false, 0, 0], JSON.stringify(premint));
  }
});

test("tracker launch: a task started for a label may use all six tracker tools; an ordinary specialist task may file, read, suggest and set; a plain job none", async () => {
  const tools = (job) => job.permission.filter((r) => /^tracker_/.test(r.permission) && r.action === "allow").map((r) => r.permission).sort();
  const w = world();
  const dispatcher = await start(w, { premint: MINTED, tracker: TRACKER_REF, permission: [{ permission: "*", pattern: "**", action: "deny" }] });
  assert.deepEqual(tools(w.job(dispatcher)), ["tracker_comment", "tracker_file", "tracker_label", "tracker_read", "tracker_set", "tracker_suggest"]);
  const plain = await start(w, { prompt: "A plain job", permission: [{ permission: "*", pattern: "**", action: "deny" }] });
  assert.deepEqual(tools(w.job(plain)), []);
});

// ---------------------------------------------------------------------------
// the tracker's launch through the REAL agents host and the REAL delegate (fake I/O): parent, placement, approval
// ---------------------------------------------------------------------------
async function composed({ windowed = true, trust = true, mixed = false, wanted = () => true, diskShortage = undefined } = {}) {
  const base = await mkdtemp(joinPath(tmpdir(), "tracker-compose-"));
  const { templatesDir, folders, dirSlug } = await makeAgentProjectFixture(base, { scout: true, canonicalFolders: true, extra: "model: anthropic/claude-haiku-4-5\n" });
  const folder = folders[RONDA_PROJECT];
  const w = specialistWorld();
  const otherFolder = Object.values(folders).find((f) => f !== folder);
  const tmuxProjects = windowed ? [{ tmuxSession: "ronda", defaultCwd: folder, windows: [{ index: 0, opencodeSessionId: "ses_chat", paneCurrentPath: folder }, ...(mixed ? [{ index: 5, opencodeSessionId: "ses_other_chat", paneCurrentPath: otherFolder }] : [])] }] : [];
  const newSessions = [];
  w.deps.listProjects = async () => tmuxProjects.map((p) => ({ ...p }));
  w.deps.diskShortage = diskShortage; // before the engine is made
  w.deps.pinKnowledgeSession = async () => ({ slug: RONDA_PROJECT }); // the project's notes are pinned to the task before it is sent anything
  const agentsWorld = { projects: new Map([[RONDA_PROJECT, { slug: RONDA_PROJECT, canonicalId: "github.com/acme/ronda", displayName: "Ronda", paths: [folder] }]]), dirSlug, messages: {}, sessions: { ses_chat: { id: "ses_chat", directory: folder }, ses_other_chat: { id: "ses_other_chat", directory: otherFolder }, ses_tracker: { id: "ses_tracker", directory: folder, metadata: { manta: { internal: true } } } }, projectsList: null };
  const baseDeps = agentProjectEngineDeps(agentsWorld);
  w.sessions.set("ses_tracker", { id: "ses_tracker", directory: folder, metadata: { manta: { internal: true } } });
  const agents = createAgentsEngine({
    ...baseDeps, root: joinPath(base, "agents"), home: HOME, templatesDir, delegate: w.engine, registry: projectRegistry(agentsWorld),
    tmux: { listProjects: w.deps.listProjects, newSession: async (i) => { newSessions.push(i); tmuxProjects.push({ tmuxSession: i.name, defaultCwd: i.cwd, windows: [] }); return { windowIndex: 0 }; }, newWindow: async () => ({ windowIndex: 1 }), restampSessionId: async () => {} },
    jobSessionState: async () => "none", trackerStillWanted: async (spec) => wanted(spec), configGet: async () => ({ chatAutoAllow: trust }), autonomyPolicy: async () => BAL, listApprovedModels: async () => [], syncState: { refreshNow: async () => {} },
  });
  await agents.init();
  await writeFile(joinPath(base, "agents", "dev", "seats", `${RONDA_PROJECT}.md`), "---\nadded_at: 1\nadded_by: handoff\n---\n").catch(async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(joinPath(base, "agents", "dev", "seats"), { recursive: true });
    await writeFile(joinPath(base, "agents", "dev", "seats", `${RONDA_PROJECT}.md`), "---\nadded_at: 1\nadded_by: handoff\n---\n");
  });
  const spec = { handler: "dev", project: RONDA_PROJECT, label: { id: "lbl_1", name: "L1" }, number: 7, title: "Fix the table", prompt: "You are handling L1 on #7", background: false, ids: MINTED, trackerSessionId: "ses_tracker", tracker: { itemId: "itm_7", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_7", project: RONDA_PROJECT } };
  return { w, agents, spec, folder, newSessions, cleanup: () => rm(base, { recursive: true, force: true }) };
}

/** Waits (up to 5 s) until the launch has put its approval card up in `session`. */
async function cardAppears(c, session) {
  for (let n = 0; n < 500 && c.w.engine.listPendingApprovals(session).length === 0; n++) await new Promise((r) => setTimeout(r, 10));
}

test("tracker launch, composed: a project with a workspace open starts the task under the hidden parent, in that workspace", async () => {
  const c = await composed();
  try {
    const out = await c.agents.trackerHost.launch(c.spec);
    assert.equal(out.ok, true, JSON.stringify(out));
    const job = c.w.job(MINTED.jobId);
    assert.deepEqual([job.parentSessionID, job.childSessionID, job.deliverResult, job.tracker.itemId], ["ses_tracker", MINTED.childSessionId, false, "itm_7"]);
    assert.equal(c.w.calls.window[0].sessionName, "ronda", "the project's own workspace");
    assert.deepEqual(c.newSessions, [], "no workspace was made");
  } finally { await c.cleanup(); }
});

test("tracker launch, composed: a project with no workspace open lands in the server's own hidden workspace instead of being refused", async () => {
  const c = await composed({ windowed: false });
  try {
    const out = await c.agents.trackerHost.launch(c.spec);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(c.newSessions[0].name, AGENTS_TMUX_SESSION);
    assert.equal(c.w.calls.window[0].sessionName, AGENTS_TMUX_SESSION);
    assert.equal(c.w.job(MINTED.jobId).parentSessionID, "ses_tracker");
  } finally { await c.cleanup(); }
});

test("tracker launch, composed: with trust off the approval card shows in the project's open chat, not the hidden parent, and approving it starts the task", async () => {
  const c = await composed({ trust: false });
  try {
    const launching = c.agents.trackerHost.launch(c.spec);
    await cardAppears(c, "ses_chat");
    assert.deepEqual(c.w.engine.listPendingApprovals("ses_tracker"), [], "nothing is asked in a conversation nobody sees");
    const [card] = c.w.engine.listPendingApprovals("ses_chat");
    assert.ok(card, "the card is in the chat the user has open");
    c.w.engine.approve(card.id);
    const out = await launching;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(c.w.job(MINTED.jobId).parentSessionID, "ses_tracker", "the parent stays hidden");
  } finally { await c.cleanup(); }
});

test("tracker launch, composed: with trust off and no chat open to ask in, the item waits on the user instead of asking nobody", async () => {
  const c = await composed({ trust: false, windowed: false });
  try {
    const out = await c.agents.trackerHost.launch(c.spec);
    assert.equal(out.code, "DECLINED");
    assert.match(out.error, /needs your OK to start, and no chat of this project is open/);
    assert.equal(c.w.jobs.length, 0);
  } finally { await c.cleanup(); }
});

test("tracker launch, composed: a declined card is a decline; the same ids again are the same task", async () => {
  const c = await composed({ trust: false });
  try {
    const launching = c.agents.trackerHost.launch(c.spec);
    await cardAppears(c, "ses_chat");
    c.w.engine.decline(c.w.engine.listPendingApprovals("ses_chat")[0].id);
    assert.equal((await launching).code, "DECLINED");
    assert.equal(c.w.jobs.length, 0);
  } finally { await c.cleanup(); }
  const d = await composed();
  try {
    assert.equal((await d.agents.trackerHost.launch(d.spec)).ok, true);
    assert.equal((await d.agents.trackerHost.launch(d.spec)).code, "ALREADY_STARTED");
    assert.equal(d.w.jobs.length, 1);
  } finally { await d.cleanup(); }
});

test("tracker launch, composed: the approval card goes to a chat whose own folder is the same project, even when another project's newer chat is in the same workspace", async () => {
  const c = await composed({ trust: false, mixed: true });
  try {
    const launching = c.agents.trackerHost.launch(c.spec);
    await cardAppears(c, "ses_chat");
    assert.deepEqual(c.w.engine.listPendingApprovals("ses_other_chat"), [], "not in the other project's chat");
    const [card] = c.w.engine.listPendingApprovals("ses_chat");
    assert.ok(card);
    c.w.engine.approve(card.id);
    assert.equal((await launching).ok, true);
  } finally { await c.cleanup(); }
});

test("tracker launch, composed: an approval given after the work stopped being wanted admits no task", async () => {
  let wanted = true;
  const c = await composed({ trust: false, wanted: () => wanted });
  try {
    const launching = c.agents.trackerHost.launch(c.spec);
    await cardAppears(c, "ses_chat");
    wanted = false; // the item was dropped, or the label closed, while the card was open
    c.w.engine.approve(c.w.engine.listPendingApprovals("ses_chat")[0].id);
    const out = await launching;
    assert.deepEqual([out.ok, out.code], [false, "NOT_WANTED"]);
    assert.equal(c.w.jobs.length, 0, "nothing was created");
    assert.equal(c.w.calls.create.length, 0);
  } finally { await c.cleanup(); }
  // and with trust on (no card) the same check still runs before the task is admitted
  wanted = false;
  const d = await composed({ wanted: () => wanted });
  try {
    assert.equal((await d.agents.trackerHost.launch(d.spec)).code, "NOT_WANTED");
    assert.equal(d.w.jobs.length, 0);
    wanted = true;
    assert.equal((await d.agents.trackerHost.launch(d.spec)).ok, true, "wanted: it starts");
  } finally { await d.cleanup(); }
});

// ---------------------------------------------------------------------------
// Launch visibility: an unconfirmed launch is settled, never left "unknown"; the same work is never started twice
// (live evidence, 2026-12-08: a lost create sat "running" for 38 h, an opening prompt that never landed for 12 min and counting, each one held
// a running slot, and the caller — told "unconfirmed" — started the same work again)
// ---------------------------------------------------------------------------

const operationsOf = (w, id) => {
  const abandoned = [];
  w.deps.requestDelivery = { abandonReservation: (operationId, message, opts) => abandoned.push({ operationId, message, opts }), afterJobEnded: async () => {} };
  w.job(id).requestTracking = { operationId: "op_unconfirmed" };
  return abandoned;
};
const at = (w, minutes) => { w.state.now = T0 + minutes * MIN; };
// what the live box showed: the child's only execution is the one that applied the move into its worktree, and it ended BEFORE the prompt was
// submitted (the frozen test clock makes them equal, which would read as the prompt's own outcome)
// a released launch keeps everything it made: the record (failed, never started, kept from retention), the session and the worktree
const assertReleasedKeepingEverything = (w, id) => {
  const job = w.job(id);
  assert.ok(job, "the record is kept: it still points at the session and the worktree");
  assert.deepEqual([job.status, job.launchState, job.endReason, job.cleanedUp], ["failed", "never_started", "never-started", false]);
  assert.deepEqual(w.calls.del, [], "no session is deleted");
  assert.deepEqual(w.calls.rmWorktree, [], "no worktree is removed");
  assert.deepEqual(w.calls.kill, [], "no window is closed");
};
const moveRanBeforeTheSend = (w, id) => { w.sessions.get(w.job(id).childSessionID).time = { idle: T0 - 1000 }; };

test("settle: a create that stays lost is sent again at each sweep, then released after 30 minutes — slot and request operation given back, the chat told once, nothing deleted", async () => {
  const w = world();
  w.fail.create = netErr();
  const res = await startJob(input(), w.deps);
  assert.equal(res.uncertain, true);
  const abandoned = operationsOf(w, res.job.id);
  at(w, 29);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(res.job.id).status, "running", "inside the window nothing is given up");
  assert.deepEqual(abandoned, []);
  at(w, 31);
  await reconcileV2Jobs(w.deps);
  assertReleasedKeepingEverything(w, res.job.id);
  assert.equal(w.jobs.filter(countsTowardCap).length, 0, "the record no longer holds a running slot");
  assert.deepEqual(abandoned.map((a) => a.operationId), ["op_unconfirmed"]);
  assert.equal(abandoned[0].opts.resultSent, true, "the result tells the chat, so the next-turn notice doesn't");
  assert.match(abandoned[0].message, /never created; nothing was started\. Retry it by its operation id \(op_unconfirmed\)/);
  await reconcileV2Jobs(w.deps);
  await retryPendingDeliveries(w.deps);
  assert.equal(abandoned.length, 1, "settled once");
  assert.equal(w.calls.synth.length, 1, "the chat is told once");
  assert.equal(w.calls.synth[0].sid, PARENT);
  assert.match(w.calls.synth[0].body.text, /failed[^]*never created/);
  assert.equal(w.job(res.job.id).completionDelivery, "delivered");
});

// ---- a launch that got no answer is sent again (fix design 2026-12-22, brief 1) ----

// `createChildSession` answering per `plan`, one entry per call: "lost" (no session, no answer), "lost-response" (the session IS
// created, the answer is lost), an Error to throw, else it works.
function scriptCreates(w, plan) {
  const real = w.deps.createChildSession;
  w.deps.createChildSession = async (i) => {
    const step = plan.shift();
    if (step instanceof Error) { w.calls.create.push(i); throw step; }
    if (step === "lost") { w.calls.create.push(i); throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); }
    const out = await real(i);
    if (step === "lost-response") throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    return out;
  };
}
const children = (w) => [...w.sessions.values()].filter((s) => s.parentID === PARENT);
const sweepAt = async (w, ...minutes) => {
  for (const m of minutes) { at(w, m); await reconcileV2Jobs(w.deps); }
};
const ranOnce = (w, id) => {
  assert.equal(children(w).length, 1, "one session");
  assert.equal(w.calls.send.length, 1, "one prompt");
  assert.deepEqual([w.job(id).status, w.job(id).launchState], ["running", "running"]);
  assert.deepEqual(w.calls.create.map((c) => c.id), w.calls.create.map(() => w.job(id).childSessionID), "never a new id");
};

test("lost create: sent once more at once, with the same input — one session, one prompt, the task runs; the error code is logged", async (t) => {
  const warned = [];
  t.mock.method(console, "warn", (...a) => void warned.push(a.join(" ")));
  const w = world();
  scriptCreates(w, ["lost"]);
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, true);
  assert.equal(res.uncertain, undefined);
  assert.equal(w.calls.create.length, 2);
  assert.deepEqual(w.calls.create[1], w.calls.create[0]);
  ranOnce(w, res.job.id);
  assert.ok(warned.some((l) => l.includes("ECONNRESET")), warned.join("\n"));
});

test("lost create: lost for 5 minutes, then answered — the next pass after it finishes the launch, with no 3 minute wait", async () => {
  const w = world();
  scriptCreates(w, ["lost", "lost", "lost", "lost"]);
  const res = await startJob(input(), w.deps);
  assert.equal(res.uncertain, true);
  await sweepAt(w, 0, 2);
  assert.equal(w.calls.create.length, 4, "sent again at each sweep, the first one included");
  assert.equal(w.calls.send.length + w.calls.window.length + w.calls.move.length, 0, "only the create is sent again");
  await sweepAt(w, 5);
  assert.equal(w.calls.send.length, 0, "the pass that created the session does nothing else");
  await sweepAt(w, 5, 6);
  ranOnce(w, res.job.id);
  assert.equal(w.calls.synth.length, 0, "nothing to tell the chat");
});

test("lost create: the session was created and only the answers were lost — one session, one prompt, the task runs", async () => {
  const once = world();
  scriptCreates(once, ["lost-response"]);
  ranOnce(once, (await startJob(input(), once.deps)).job.id);

  const both = world();
  scriptCreates(both, ["lost-response", "lost-response"]);
  const res = await startJob(input(), both.deps);
  assert.equal(res.uncertain, true);
  await sweepAt(both, 1, 2);
  assert.equal(both.calls.create.length, 2, "found: nothing to create again");
  ranOnce(both, res.job.id);
});

test("lost create: OpenCode down for 5 minutes, then up — the task starts", async () => {
  const w = world();
  const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const { createChildSession, readSession } = w.deps;
  const down = async () => { throw refused(); };
  w.deps.createChildSession = down;
  w.deps.readSession = down;
  const res = await startJob(input(), w.deps);
  assert.equal(res.uncertain, true);
  await sweepAt(w, 1, 4);
  assert.equal(w.job(res.job.id).status, "running");
  Object.assign(w.deps, { createChildSession, readSession });
  await sweepAt(w, 5, 5.5);
  ranOnce(w, res.job.id);
});

test("lost create: a definite refusal of the create sent again releases the launch and tells the chat", async () => {
  const w = world();
  scriptCreates(w, ["lost", "lost", httpErr(400, "bad agent")]);
  const res = await startJob(input(), w.deps);
  await sweepAt(w, 1);
  assertReleasedKeepingEverything(w, res.job.id);
  assert.match(w.job(res.job.id).error, /bad agent/);
  assert.equal(w.calls.synth.length, 1);
});

test("lost create: a tracker task released as never started stays silent", async () => {
  const w = world();
  w.fail.create = netErr();
  const res = await startJob(input({ tracker: TRACKER_REF }), w.deps);
  await sweepAt(w, 31);
  await retryPendingDeliveries(w.deps);
  assert.equal(w.job(res.job.id).status, "failed");
  assert.equal(w.job(res.job.id).completionDelivery, "not-needed");
  assert.equal(w.calls.synth.length, 0);
});

test("lost create: stopped while the create was in flight — no second create, the session just made is deleted, nothing runs", async () => {
  for (const step of ["lost-response", undefined]) {
    const w = world();
    scriptCreates(w, [step]);
    const scripted = w.deps.createChildSession;
    w.deps.createChildSession = async (i) => {
      assert.equal((await stopJob(w.jobs[0].id, w.deps)).ok, true);
      return scripted(i);
    };
    const res = await startJob(input(), w.deps);
    assert.equal(res.ok, false);
    assert.equal(w.calls.create.length, 1);
    assert.equal(children(w).length, 0);
    assert.equal(w.calls.send.length + w.calls.window.length, 0);
    assert.equal(w.jobs[0].status, "stopped");
  }
});

test("lost create: stopped while a sweep's create was in flight — the session just made is deleted, nothing runs", async () => {
  const w = world();
  scriptCreates(w, ["lost", "lost"]);
  const res = await startJob(input(), w.deps);
  const scripted = w.deps.createChildSession;
  w.deps.createChildSession = async (i) => {
    assert.equal((await stopJob(res.job.id, w.deps)).ok, true);
    return scripted(i);
  };
  await sweepAt(w, 1, 2, 3);
  assert.equal(children(w).length, 0);
  assert.equal(w.calls.send.length + w.calls.window.length, 0);
  assert.equal(w.job(res.job.id).status, "stopped");
});

// ---- a task the user stopped never runs (owner review of brief 1, finding 1) ----

const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

for (const [what, plan, sessions] of [["the create never arrived", ["lost", "lost"], 0], ["the create landed and only its answer was lost", ["lost-response", "lost-response"], 1]]) {
  test(`stop with OpenCode down before any prompt was sent (${what}): recorded at once, and nothing runs once it is back`, async () => {
    const w = world();
    scriptCreates(w, plan);
    const id = (await startJob(input(), w.deps)).job.id;
    const abort = w.deps.abortSession;
    w.deps.abortSession = async () => { throw refused(); };
    assert.deepEqual(await stopJob(id, w.deps), { ok: true });
    w.deps.abortSession = abort;
    await sweepAt(w, 1, 4, 5);
    assert.equal(w.job(id).status, "stopped");
    assert.equal(w.calls.send.length, 0, "no prompt");
    assert.equal(children(w).length, sessions);
    oneResult(w, id, "cancelled");
  });
}

test("stop with OpenCode down once a prompt may have been sent: still refused", async () => {
  const w = world();
  w.fail.send = netErr();
  const id = (await startJob(input(), w.deps)).job.id;
  assert.equal(w.job(id).launchState, "uncertain");
  w.deps.abortSession = async () => { throw refused(); };
  const res = await stopJob(id, w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /still running/);
  assert.equal(w.job(id).status, "running");
});

// a lost create that landed, then a recovery pass that is waiting for the project's notes, about to send the opening prompt
async function waitingForNotes() {
  const w = world();
  scriptCreates(w, ["lost-response", "lost-response"]);
  const id = (await startJob(input(), w.deps)).job.id;
  let asked;
  const waiting = new Promise((r) => (asked = r));
  let attach;
  w.deps.pinKnowledgeSession = () => new Promise((r) => { attach = () => r({ slug: "widget" }); asked(); });
  const pass = reconcileV2Jobs(w.deps);
  await waiting;
  return { w, id, attach, pass };
}

test("stop while a recovery pass attaches the notes: the stopped task gets no prompt", async () => {
  const { w, id, attach, pass } = await waitingForNotes();
  assert.deepEqual(await stopJob(id, w.deps), { ok: true });
  attach();
  await pass;
  assert.equal(w.calls.send.length, 0, "no prompt");
  assert.equal(w.job(id).status, "stopped");
});

test("stop still interrupting when the notes are attached: the prompt waits for the stop, and is not sent", async () => {
  const { w, id, attach, pass } = await waitingForNotes();
  let interrupted;
  w.deps.abortSession = () => new Promise((r) => (interrupted = r));
  const stop = stopJob(id, w.deps);
  while (!interrupted) await new Promise((r) => setImmediate(r));
  attach();
  await new Promise((r) => setTimeout(r, 20));
  interrupted();
  assert.deepEqual(await stop, { ok: true });
  await pass;
  assert.equal(w.calls.send.length, 0, "no prompt");
});

// a record as a box restart leaves it, in the middle of a launch that asked for its project's notes
async function cutOffMidLaunch(w, { sent }) {
  const job = (await startJob(input({ knowledgeProject: "widget" }), { ...w.deps, pinKnowledgeSession: async () => ({ slug: "widget" }) })).job;
  w.timelines.delete(job.childSessionID);
  w.active.delete(job.childSessionID);
  w.calls.send.length = 0;
  Object.assign(w.job(job.id), sent ? { launchState: "submitting" } : { launchState: "creating", submittedAt: null });
  w.sessions.get(job.childSessionID).time = { idle: T0 - 1000 };
  return job.id;
}

for (const sent of [false, true]) {
  test(`box restart mid-launch (${sent ? "about to send" : "creating"}) with notes not ready: the launch waits and starts once they can be checked`, async () => {
    const w = world();
    const id = await cutOffMidLaunch(w, { sent });
    const answers = [async () => { throw new Error("couldn't check whether shared knowledge is on"); }, () => new Promise(() => {}), async () => null];
    w.deps.pinTimeoutMs = 5;
    let pins = 0;
    w.deps.pinKnowledgeSession = () => (answers[pins++] ?? (async () => ({ slug: "widget" })))();
    await sweepAt(w, 4, 5, 6);
    assert.deepEqual([w.job(id).status, w.job(id).launchState], ["running", "uncertain"]);
    assert.equal(w.calls.send.length, 0, "nothing is sent without the notes");
    assert.deepEqual(w.calls.del, []);
    await sweepAt(w, 7);
    assert.equal(w.calls.send.length, 1);
    assert.deepEqual([w.job(id).status, w.job(id).launchState], ["running", "running"]);
  });

  test(`box restart mid-launch (${sent ? "about to send" : "creating"}): notes still unchecked after 30 minutes release it`, async () => {
    const w = world();
    const id = await cutOffMidLaunch(w, { sent });
    w.deps.pinKnowledgeSession = async () => { throw new Error("not ready"); };
    await sweepAt(w, 4, 5, 6, 7, 8, 9, 10, 20, 29);
    assert.equal(w.job(id).status, "running", "retried for the whole window, not a few times");
    await sweepAt(w, 31);
    assertReleasedKeepingEverything(w, id);
    assert.equal(w.calls.synth.length, 1);
  });

  test(`box restart mid-launch (${sent ? "about to send" : "creating"}): a proven wrong project is still a refusal`, async () => {
    const w = world();
    const id = await cutOffMidLaunch(w, { sent });
    w.deps.pinKnowledgeSession = async () => ({ slug: "another" });
    await sweepAt(w, 4);
    assertReleasedKeepingEverything(w, id);
    assert.match(w.job(id).error, /notes/);
    assert.equal(w.calls.send.length, 0);
  });
}

test("settle: a create that landed late is not taken back — the existing recovery finishes the launch", async () => {
  const w = world();
  w.fail.create = netErr();
  const res = await startJob(input(), w.deps);
  const job = res.job;
  w.sessions.set(job.childSessionID, { id: job.childSessionID, parentID: PARENT, directory: REPO });
  at(w, 10);
  await reconcileV2Jobs(w.deps);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.job(job.id).launchState, "running");
  assert.equal(w.calls.send.length, 1);
});

test("settle: an opening prompt that never landed (child there, no user message) is sent again under its OWN message id, once the grace is over", async () => {
  const w = world();
  w.fail.send = netErr();
  const res = await startJob(input(), w.deps);
  assert.equal(res.uncertain, true);
  const id = res.job.id;
  moveRanBeforeTheSend(w, id);
  const messageId = w.job(id).launch.messageId;
  const abandoned = operationsOf(w, id);
  w.fail.send = null;
  at(w, 2);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.send.length, 1, "inside the grace the prompt may still be admitted: nothing is sent");
  at(w, 4);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.send.length, 2);
  assert.equal(w.calls.send[1].messageID, messageId, "the same id: opencode admits it once");
  assert.equal(w.job(id).launchState, "running", "the launch is confirmed");
  assert.equal(w.job(id).submittedAt, T0, "submittedAt is never rewritten");
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.send.length, 2, "confirmed: never sent again");
  assert.deepEqual(abandoned, [], "it started: the operation is not abandoned");
});

test("settle: a re-send that is definitely refused releases the launch as never started — and deletes nothing", async () => {
  const w = world();
  w.fail.send = netErr();
  const id = (await startJob(input(), w.deps)).job.id;
  moveRanBeforeTheSend(w, id);
  const abandoned = operationsOf(w, id);
  w.fail.send = httpErr(400, "bad model");
  at(w, 4);
  await reconcileV2Jobs(w.deps);
  assertReleasedKeepingEverything(w, id);
  assert.ok(w.sessions.has(w.job(id).childSessionID), "the child session is still there");
  assert.deepEqual(abandoned.map((a) => a.operationId), ["op_unconfirmed"]);
});

test("settle: a re-send whose answer is unknown again stays unconfirmed, is tried only a few times, and past 30 minutes is released instead of re-sent", async () => {
  const w = world();
  w.fail.send = netErr();
  const id = (await startJob(input(), w.deps)).job.id;
  moveRanBeforeTheSend(w, id);
  const abandoned = operationsOf(w, id);
  for (let m = 4; m <= 12; m++) { at(w, m); await reconcileV2Jobs(w.deps); }
  assert.equal(w.calls.send.length, 1 + 4, "the first send plus four re-sends, then no more");
  assert.equal(w.job(id).launchState, "uncertain");
  assert.deepEqual(abandoned, []);
  at(w, 31);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.send.length, 5, "too late to start it unasked");
  assertReleasedKeepingEverything(w, id);
  assert.deepEqual(abandoned.map((a) => a.operationId), ["op_unconfirmed"]);
});

test("settle: a re-send answered 'conflict' (opencode already holds that message id) is not a refusal — nothing is taken back", async () => {
  const w = world();
  w.fail.send = netErr();
  const id = (await startJob(input(), w.deps)).job.id;
  moveRanBeforeTheSend(w, id);
  const abandoned = operationsOf(w, id);
  w.fail.send = httpErr(409, "message already exists");
  at(w, 4);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.send.length, 2, "it was sent again");
  assert.equal(w.job(id).status, "running", "and nothing was released");
  assert.equal(w.calls.del.length, 0);
  assert.deepEqual(abandoned, []);
  assert.equal(w.job(id).launchState, "uncertain", "left for the next check, which finds the message");
});

test("settle: a launch is never taken back or re-sent on a read that failed — an unreadable source proves nothing", async () => {
  const w = world();
  w.fail.send = netErr();
  const id = (await startJob(input(), w.deps)).job.id;
  moveRanBeforeTheSend(w, id);
  const abandoned = operationsOf(w, id);
  w.deps.listRawTimeline = async () => { throw netErr(); };
  at(w, 60);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.calls.send.length, 1);
  assert.deepEqual(abandoned, []);
});

test("settle: a prompt that WAS admitted (its message is in the child) is confirmed, never re-sent and never taken back, however late", async () => {
  const w = world();
  w.fail.send = netErr();
  const id = (await startJob(input(), w.deps)).job.id;
  const abandoned = operationsOf(w, id);
  w.timelines.set(w.job(id).childSessionID, [{ type: "user", id: w.job(id).launch.messageId }]);
  at(w, 45);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).launchState, "running");
  assert.equal(w.calls.send.length, 1);
  assert.deepEqual(abandoned, []);
});

test("settle: a dirty worktree is never touched — the sweep removes no worktree at all, whatever git says", async () => {
  const w = world();
  w.fail.create = netErr();
  w.fail.dirty = true; // what `git worktree remove` would answer for uncommitted work: `{ removed: false, reason: "dirty" }`
  const res = await startJob(input(), w.deps);
  const abandoned = operationsOf(w, res.job.id);
  at(w, 40);
  await reconcileV2Jobs(w.deps);
  assertReleasedKeepingEverything(w, res.job.id);
  assert.equal(w.job(res.job.id).worktree, WT, "the record still names the worktree");
  assert.equal(abandoned.length, 1);
});

test("settle: a session that can't be read (a failed or unknown read) with every other reader empty changes nothing", async () => {
  for (const readSession of [async () => { throw netErr(); }, async () => ({ state: "unknown" })]) {
    const w = world();
    w.fail.send = netErr();
    const id = (await startJob(input(), w.deps)).job.id;
    moveRanBeforeTheSend(w, id);
    const abandoned = operationsOf(w, id);
    w.fail.send = null;
    const real = w.deps.readSession;
    w.deps.readSession = readSession;
    at(w, 40);
    await reconcileV2Jobs(w.deps);
    assert.equal(w.job(id).status, "running");
    assert.equal(w.job(id).launchState, "uncertain");
    assert.equal(w.calls.send.length, 1, "nothing was sent");
    assert.deepEqual(abandoned, []);
    // and the same for a create that was never confirmed
    const v = world();
    v.fail.create = netErr();
    const vid = (await startJob(input(), v.deps)).job.id;
    v.deps.readSession = readSession;
    at(v, 40);
    await reconcileV2Jobs(v.deps);
    assert.equal(v.job(vid).status, "running");
    assert.equal(v.job(vid).launchState, "uncertain");
    w.deps.readSession = real;
  }
});

test("settle: a prompt admitted between the reads is not released — the later read sees it, and the final write re-checks the live record", async () => {
  // the prompt lands after the inbox was read (empty): the timeline read that follows finds it
  const w = world();
  w.fail.send = netErr();
  const id = (await startJob(input(), w.deps)).job.id;
  moveRanBeforeTheSend(w, id);
  const abandoned = operationsOf(w, id);
  w.fail.send = null;
  const inbox = w.deps.listInbox;
  w.deps.listInbox = async (sid) => { const out = await inbox(sid); w.timelines.set(sid, [{ type: "user", id: w.job(id).launch.messageId }]); return out; };
  at(w, 40);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).status, "running", "not released");
  assert.equal(w.job(id).launchState, "running", "confirmed by the message that arrived");
  assert.equal(w.calls.send.length, 1);
  assert.deepEqual(abandoned, []);
  // the job changes under the sweep after its reads (it was confirmed running elsewhere): the write is refused by the live-record check
  const v = world();
  v.fail.send = netErr();
  const vid = (await startJob(input(), v.deps)).job.id;
  moveRanBeforeTheSend(v, vid);
  const vAbandoned = operationsOf(v, vid);
  v.fail.send = null;
  const active = v.deps.listActiveIds;
  let reads = 0;
  v.deps.listActiveIds = async () => { const out = await active(); if (++reads === 2) v.job(vid).launchState = "running"; return out; }; // the sweep's own read, after settleV2Job's
  at(v, 40);
  await reconcileV2Jobs(v.deps);
  assert.equal(v.job(vid).status, "running");
  assert.deepEqual(vAbandoned, []);
});

const dev = (extra = {}) => ({ agent: "agent-dev", agentName: "Dev", title: "Closed restaurants: send status + stamp (design B)", prompt: "Brief: send the status and stamp", ...extra });

test("dedupe: the same work started again 62 s later is refused — 'already running', naming the task, nothing started", async () => {
  const w = world();
  const first = await startJob(input(dev()), w.deps);
  assert.equal(first.ok, true);
  at(w, 1.03);
  const again = await startJob(input(dev({ prompt: "Brief: send the status and stamp.\n\nRecent chat: …" })), w.deps); // same title, a reworded brief
  assert.equal(again.ok, false);
  assert.equal(again.code, "ALREADY_RUNNING");
  assert.equal(again.jobId, first.job.id);
  assert.match(again.error, /^already running: Dev's "Closed restaurants: send status \+ stamp \(design B\)"/);
  assert.match(again.error, new RegExp(first.job.id));
  assert.match(again.error, /started 1 min ago/);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.calls.create.length, 1, "no second session");
});

test("dedupe: the same brief under another title is the same work; the title is compared as plain words", async () => {
  const w = world();
  await startJob(input(dev()), w.deps);
  assert.equal((await startJob(input(dev({ title: "something else", prompt: "brief: send the STATUS and stamp" })), w.deps)).code, "ALREADY_RUNNING");
  assert.equal((await startJob(input(dev({ title: "CLOSED restaurants - send status + stamp (design b)", prompt: "other brief" })), w.deps)).code, "ALREADY_RUNNING");
});

test("dedupe: a launch that is still unconfirmed counts as running (it may well be), and says so", async () => {
  const w = world();
  w.fail.send = netErr();
  const first = await startJob(input(dev()), w.deps);
  assert.equal(first.uncertain, true);
  const again = await startJob(input(dev()), w.deps);
  assert.equal(again.code, "ALREADY_RUNNING");
  assert.match(again.error, /launch isn't confirmed yet/);
  assert.equal(w.calls.create.length, 1);
});

test("dedupe: another title AND brief, another agent, another project, a finished task and a tracker launch are not duplicates", async () => {
  const w = world();
  const first = await startJob(input(dev()), w.deps);
  assert.equal(first.ok, true);
  assert.equal((await startJob(input(dev({ title: "Mockup of the closed stamp", prompt: "Design the stamp" })), w.deps)).ok, true, "other work, same agent");
  assert.equal((await startJob(input(dev({ agent: "agent-reviewer", agentName: "Reviewer" })), w.deps)).ok, true, "another agent");
  assert.equal((await startJob(input(dev({ parentDirectory: "/elsewhere", project: { slug: "other", name: "Other" } })), w.deps)).ok, true, "another project");
  // a finished task is never a duplicate
  const engine = createDelegateEngine(w.deps);
  w.finish(first.job.childSessionID, "succeeded", T0 + 5);
  await engine.observeRaw(raw("session.execution.succeeded", first.job.childSessionID));
  assert.equal(w.job(first.job.id).status, "done");
  const rerun = await startJob(input(dev()), w.deps);
  assert.equal(rerun.ok, true, JSON.stringify(rerun));
  // …and a launch carrying the tracker's own pre-minted ids is not asked, even with the same work running
  assert.equal((await startJob(input(dev({ premint: MINTED, tracker: TRACKER_REF })), w.deps)).ok, true, "the tracker names its own idempotency");
});

test("dedupe: an explicit continuation is never asked, even with the same work running", async () => {
  const w = world();
  const first = await startJob(input(dev({ agent: undefined })), w.deps);
  const engine = createDelegateEngine(w.deps);
  w.finish(first.job.childSessionID, "succeeded", T0 + 5);
  await engine.observeRaw(raw("session.execution.succeeded", first.job.childSessionID));
  const twin = await startJob(input(dev({ agent: undefined })), w.deps); // a rerun of the finished one: running now, same work
  assert.equal(twin.ok, true);
  const next = await continueJob(first.job.id, { prompt: "next round", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
});

test("dedupe: a duplicate on a FULL box is still 'already running', not 'no slot'; and the stored brief — not the wrapped prompt — is what is compared", async () => {
  const w = world();
  const twin = await startJob(input(dev({ taskBrief: "Send the status and stamp it.", prompt: "NOTES A\n\nChat excerpt one\n\nSend the status and stamp it." })), w.deps);
  assert.equal(twin.ok, true);
  for (let i = 1; i < DEFAULT_MAX_RUNNING_JOBS; i++) assert.equal((await startJob(input({ name: `filler ${i}`, prompt: `Filler work ${i}`, title: `Filler ${i}` }), w.deps)).ok, true);
  const again = await startJob(input(dev({ title: "Another title", taskBrief: "send the STATUS and stamp it", prompt: "NOTES A\n\nA different chat excerpt\n\nsend the STATUS and stamp it" })), w.deps);
  assert.deepEqual([again.ok, again.code, again.jobId], [false, "ALREADY_RUNNING", twin.job.id]);
  const other = await startJob(input({ prompt: "Genuinely new work", title: "New work" }), w.deps);
  assert.deepEqual(other, { ok: false, error: CAP_ERROR }, "other work on a full box is refused for the slot");
});

test("the brief as written is kept beside a wrapped prompt, on the box only, and a further round doesn't inherit it", async () => {
  const w = world();
  const first = await startJob(input(dev({ agent: undefined, taskBrief: "Send the status.", prompt: "Send the status.\n\nRecent chat: …" })), w.deps);
  assert.equal(w.job(first.job.id).taskBrief, "Send the status.");
  assert.equal(first.job.taskBrief, undefined, "not sent to clients");
  const plain = await startJob(input({ name: "other", title: "Other", prompt: "Other work", taskBrief: "Other work" }), w.deps);
  assert.equal("taskBrief" in w.job(plain.job.id), false, "the same text is not stored twice");
  const engine = createDelegateEngine(w.deps);
  w.finish(first.job.childSessionID, "succeeded", T0 + 5);
  await engine.observeRaw(raw("session.execution.succeeded", first.job.childSessionID));
  const next = await continueJob(first.job.id, { prompt: "next round", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal("taskBrief" in w.job(next.job.id), false);
});

test("dedupe: with the approval card in play a duplicate is refused BEFORE any card is raised", async () => {
  const w = world();
  const engine = createDelegateEngine(w.deps);
  await engine.startJobWithApproval({ ...input(dev()), trustMode: true });
  const raised = [];
  w.deps.publish = (e) => raised.push(e);
  const again = await createDelegateEngine({ ...w.deps, publish: (e) => raised.push(e) }).startJobWithApproval({ ...input(dev()), tools: [{ permission: "bash", pattern: "pytest *" }], trustMode: false });
  assert.equal(again.code, "ALREADY_RUNNING");
  assert.equal(raised.some((e) => e.kind === "delegate.approval.requested"), false, "the user was not asked to approve work that is refused");
});

// ---------------------------------------------------------------------------
// where a new job's branch starts (jobBase.mjs): the engine asks for the remote default branch, records it and says it in the first message
// ---------------------------------------------------------------------------

const SHA = "363048e8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
// what `gitAddWorktree` answers for a new job: the worktree and where its branch started (the real one is tested against real git in jobBase.test.mjs)
function baseWorktree(w, base) {
  const asked = [];
  w.deps.gitAddWorktree = async (args) => {
    asked.push(args);
    return { path: `/wt/${args.name}`, branch: `job/${args.name}`, base: typeof base === "function" ? base(args) : base };
  };
  return asked;
}

test("a new job asks for the remote default branch, records where it started and opens its first message with it", async () => {
  const w = world();
  const asked = baseWorktree(w, { ref: "origin/main", sha: SHA, source: "remote-default" });
  const id = await start(w);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].fromRemote, true, "a new job branches from the remote, not from the checkout's HEAD");
  assert.equal("base" in asked[0], false, "no base named: the default");
  assert.deepEqual(w.job(id).branchedFrom, { ref: "origin/main", sha: SHA, source: "remote-default" });
  assert.ok(w.job(id).launch.text.startsWith("Based on origin/main @ 363048e8\n\nFix the bug in the parser"), w.job(id).launch.text.slice(0, 120));
});

test("a stale or fallback start is stated in the first message", async () => {
  const w = world();
  baseWorktree(w, { ref: "origin/main", sha: SHA, source: "cached-remote", note: "fetching origin/main failed (git fetch timed out after 30s); this is the last fetched copy and may be behind origin" });
  const id = await start(w);
  assert.match(w.job(id).launch.text, /^Based on origin\/main @ 363048e8\. Note: fetching origin\/main failed .*may be behind origin\.\n\nFix the bug/);
  assert.equal(w.job(id).branchedFrom.source, "cached-remote");
});

test("an explicit base is handed to the worktree as named", async () => {
  const w = world();
  const asked = baseWorktree(w, (a) => ({ ref: a.base, sha: SHA, source: "explicit" }));
  const id = await start(w, { base: "  job-earlier  " });
  assert.equal(asked[0].base, "job-earlier");
  assert.match(w.job(id).launch.text, /^Based on job-earlier @ 363048e8\n\n/);
});

test("a base that names nothing refuses the launch whatever the isolation, and nothing is created (no fall back to the repository)", async () => {
  const w = world();
  w.fail.addWorktree = Object.assign(new Error('base "nope" is not a branch, a remote branch or a commit in this repository'), { code: "BASE_NOT_FOUND" });
  const res = await startJob(input({ base: "nope" }), w.deps); // (no isolationRequired: a plain worktree failure would run in the repository itself)
  assert.equal(res.ok, false);
  assert.equal(res.code, "base_not_found");
  assert.match(res.error, /base "nope" is not a branch.*the job was not started/);
  assertNothingCreated(w);
});

test("a follow-up round keeps its task's branch: no new worktree, no new base, the opening line is not repeated", async () => {
  const w = liveWorld();
  const asked = baseWorktree(w, { ref: "origin/main", sha: SHA, source: "remote-default" });
  const id = await start(w);
  const child = w.job(id).childSessionID;
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
  assert.equal(asked.length, 1);
  const res = await continueJob(id, { prompt: "next round", sessionID: PARENT }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(asked.length, 1, "the round made no worktree");
  assert.equal(res.job.branch, w.job(id).branch);
  assert.equal(res.job.worktree, w.job(id).worktree);
  assert.deepEqual(res.job.branchedFrom, { ref: "origin/main", sha: SHA, source: "remote-default" }, "the round still says where the branch started");
  assert.equal(String(res.job.launch?.text ?? "").includes("Based on"), false);
});

// ---------------------------------------------------------------------------
// every run of a project belongs to an item (spec 2026-12-18-work-modes-backend §1.3): the binder is called where a record is made
// ---------------------------------------------------------------------------

/** A world whose binder records what it was asked and answers `answer`; `bound` lists `{ id, ctx, status, created }` where `created` is how many child sessions existed by then. */
function bindingWorld(answer = (job) => ({ item: { id: "itm_1", number: 7, project: "p", how: "named" } })) {
  const w = liveWorld();
  w.bound = [];
  w.deps.bindRun = async (job, ctx) => {
    w.bound.push({ id: job.id, ctx, status: job.status, created: w.calls.create.length });
    return answer(job, ctx);
  };
  return w;
}
const finishTask = async (w, id) => {
  const child = w.job(id).childSessionID;
  w.finish(child, "succeeded", T0 + 1);
  await w.engine.observeRaw(raw("session.execution.succeeded", child));
};

test("run item: a launch is bound before the first network call, with the item it names, and the record carries the answer", async () => {
  const w = bindingWorld();
  const id = await start(w, { itemRef: { item: "#7", project: "p" } });
  assert.deepEqual(w.bound, [{ id, ctx: { named: { item: "#7", project: "p" } }, status: "running", created: 0 }]);
  assert.deepEqual(w.job(id).item, { id: "itm_1", number: 7, project: "p", how: "named" });
  assert.equal(w.calls.create.length, 1, "the launch went on");
});

test("run item: work that is no run of a project is marked so (nothing to bind again); no binder wired leaves the record as it was", async () => {
  const w = bindingWorld(() => ({ skip: "no-project" }));
  const id = await start(w);
  assert.deepEqual([w.job(id).item, w.job(id).itemSkip, w.job(id).itemPending], [undefined, true, undefined]);
  const plain = world();
  const pid = await start(plain);
  assert.deepEqual(["item", "itemSkip", "itemPending"].filter((k) => k in plain.job(pid)), []);
});

test("A1.9 run item: a binder that fails never holds the launch; the record is pending and the next sweep binds it", async () => {
  let fail = true;
  const w = bindingWorld(() => { if (fail) throw new Error("database is locked"); return { item: { id: "itm_2", number: 9, project: "p", how: "filed" } }; });
  const id = await start(w);
  assert.equal(w.calls.send.length, 1, "the opening prompt was sent");
  assert.deepEqual([w.job(id).itemPending, w.job(id).itemPendingAt, w.job(id).item], [true, T0, undefined]);
  // the sweep hands the binder the records and writes back what it answers
  const seen = [];
  w.deps.workSweep = async (records) => {
    seen.push(records.filter((j) => j.itemPending).map((j) => j.id));
    return { stamps: [{ id, patch: { item: { id: "itm_2", number: 9, project: "p", how: "filed" }, itemPending: undefined, itemPendingAt: undefined } }] };
  };
  fail = false;
  await sweepDelegateJobs(w.deps, { settle: false });
  assert.deepEqual(seen, [[id]]);
  assert.deepEqual([w.job(id).item.id, w.job(id).itemPending, w.job(id).itemPendingAt], ["itm_2", undefined, undefined]);
});

test("run item: a binder that doesn't answer in time doesn't hold the launch: the record is pending, and the late answer is idempotent for the sweep", async () => {
  const w = liveWorld();
  w.deps.bindTimeoutMs = 20;
  w.deps.bindRun = () => new Promise(() => {}); // never answers
  const started = Date.now();
  const id = await start(w);
  assert.ok(Date.now() - started < 1500, "the launch went on after the bind time");
  assert.equal(w.calls.send.length, 1, "the opening prompt was sent");
  assert.deepEqual([w.job(id).itemPending, w.job(id).item], [true, undefined]);
  w.deps.bindRun = async () => ({ item: { id: "itm_1", number: 2, project: "p", how: "filed" } });
  w.deps.workSweep = async (records) => ({ stamps: records.filter((j) => j.itemPending).map((j) => ({ id: j.id, patch: { item: { id: "itm_1", number: 2, project: "p", how: "filed" }, itemPending: undefined, itemPendingAt: undefined } })) });
  await sweepDelegateJobs(w.deps, { settle: false });
  assert.deepEqual([w.job(id).item.number, w.job(id).itemPending], [2, undefined]);
});

test("run item: a continuing round is bound with ITS own named item and never inherits the earlier round's stamp", async () => {
  const w = bindingWorld();
  const id = await start(w);
  await finishTask(w, id);
  w.bound.length = 0;
  w.deps.bindRun = async (job, ctx) => (w.bound.push({ id: job.id, ctx, continues: job.continues, inherited: job.item }), { skip: "no-project" });
  const res = await continueJob(id, { prompt: "next round", sessionID: PARENT, itemRef: { item: "#9", project: "p" } }, w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(w.bound, [{ id: res.job.id, ctx: { named: { item: "#9", project: "p" } }, continues: id, inherited: undefined }]);
  assert.equal(w.job(res.job.id).item, undefined, "the earlier round's item is not copied: the binder decides");
  assert.deepEqual(w.job(res.job.id).itemRef, { item: "#9", project: "p" });
});

test("run item: a resumed job is bound again under its own id, and a binder that failed once leaves the resume going", async () => {
  const w = bindingWorld();
  const id = await pausedJob(w);
  w.bound.length = 0;
  w.deps.bindRun = async (job) => (w.bound.push(job.id), Promise.reject(new Error("database is locked")));
  assert.equal((await resumeJob(id, w.deps)).ok, true);
  assert.deepEqual(w.bound, [id]);
  assert.equal(w.job(id).itemPending, true);
  assert.equal(w.job(id).status, "running");
});

test("A1.1 run item: with the real binder every launch path makes exactly one row with an item, and the end settles it", async (t) => {
  const rw = runWorld(t);
  rw.folders.set(REPO, P);
  const w = liveWorld();
  w.deps.bindRun = (job, ctx) => rw.binder.bindRun(job, ctx);
  w.deps.afterJobEnded = async (job) => void rw.binder.runEnded(job);
  const rows = () => Object.fromEntries(rw.rows().map((r) => [r.job_id, [r.how, r.status]]));
  const first = await start(w, { title: "Fix the parser" });
  assert.deepEqual(rows(), { [first]: ["filed", "running"] });
  assert.equal(w.job(first).item.how, "filed");
  await finishTask(w, first);
  assert.deepEqual(rows(), { [first]: ["filed", "done"] });
  assert.equal(rw.item(w.job(first).item.id).state_category, "open", "R6: nothing runs, the item is open again");
  assert.equal(w.job(first).completionDelivery, "delivered");
  const next = await continueJob(first, { prompt: "next round", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  const round = next.job;
  assert.deepEqual(rows(), { [first]: ["filed", "done"], [round.id]: ["continues", "running"] });
  assert.equal(rw.item(w.job(round.id).item.id).state_category, "active");
  assert.equal(w.job(round.id).item.id, w.job(first).item.id);
  const child = w.job(round.id).childSessionID;
  await pauseJob(round.id, w.deps);
  w.finish(child, "interrupted", T0 + 3);
  await w.engine.observeRaw(raw("session.execution.interrupted", child));
  assert.equal((await resumeJob(round.id, w.deps)).ok, true);
  assert.equal(rw.rows().length, 2, "a resume is the same run");
  await stopJob(round.id, w.deps);
  assert.deepEqual(rows(), { [first]: ["filed", "done"], [round.id]: ["continues", "stopped"] });
  assert.equal(rw.events(w.job(round.id).item.id, "work-ended").length, 2);
});

// A restart: the live index of running jobs starts from the job store, so it knows each job's own session and nothing below it until the first sweep.
const restarted = (w) => {
  const engine = createDelegateEngine({ ...w.deps, taskQuestions: w.tq });
  return engine;
};

test("question right after a restart: a subagent below a job's subagent is still the job's — stored with the job link, the milestone written", async () => {
  const { w, id, child } = await tqTask();
  w.sessions.set("ses_kid", { id: "ses_kid", parentID: child, title: "Check the roster", time: {} });
  w.sessions.set("ses_grandkid", { id: "ses_grandkid", parentID: "ses_kid", title: "Read the library", time: {} });
  const engine = restarted(w);
  assert.equal(await engine.takeQuestion(FORM("ses_grandkid")), true);
  const [q] = await w.tq.listOpen({});
  assert.deepEqual([q.owner.kind, q.jobId, q.rootJobId, q.sessionID], ["subagent", id, id, "ses_grandkid"]);
  assert.ok(w.job(id).jobProgress.milestones.some((m) => m.text.startsWith("Asked you:")));
  assert.equal(engine.ownsSession("ses_grandkid"), true, "and its later asks are known to be the job's");
  await closeTq(w);
});

test("question right after a restart: a chat's subagent is not a job's — left to the chat path, nothing stored or replied", async () => {
  const { w } = await tqTask();
  w.sessions.set("ses_chatkid", { id: "ses_chatkid", parentID: PARENT, time: {} });
  const engine = restarted(w);
  assert.equal(await engine.takeQuestion(FORM("ses_chatkid")), false);
  assert.deepEqual(await w.tq.listOpen({}), []);
  assert.deepEqual(w.calls.replied, []);
  await closeTq(w);
});

test("index.mjs asks the delegate engine to take a question form before the chat path (production wiring)", async () => {
  const src = await readFile(new URL("./index.mjs", import.meta.url), "utf8");
  assert.match(src, /delegateEngine\s*\.takeQuestion\(form\)/);
  assert.doesNotMatch(src, /delegateEngine\.handleQuestion\(/);
});

test("question right after a restart: a parent that can't be read leaves the question to the chat path (stored there, never dropped)", async () => {
  const { w } = await tqTask();
  for (const readSession of [async () => { throw netErr(); }, async () => ({ state: "unknown" })]) {
    const engine = createDelegateEngine({ ...w.deps, taskQuestions: w.tq, readSession });
    assert.equal(await engine.takeQuestion(FORM("ses_kid")), false);
  }
  await closeTq(w);
});

// ---- the folder of an ended job whose command still runs (tracker #275) ----

const runningWorld = async () => {
  const shells = [];
  const t = await endedWorld(() => shells, { outcome: "failed" });
  t.w.deps.pathExists = () => true;
  shells.push(shell({ sessionID: t.w.job(t.id).childSessionID }));
  // (the settle itself, awaited to its cleanup; the settle pass leaves the cleanup running behind it)
  const end = () => settleV2Job(t.w.job(t.id), t.w.deps);
  return { ...t, shells, end };
};

test("#275 a command still running when the job ends keeps its worktree and window: the result is delivered, nothing is removed", async () => {
  const { w, id, end } = await runningWorld();
  await end();
  assert.equal(w.job(id).status, "failed");
  assert.equal(w.calls.synth.length, 1);
  assert.deepEqual(w.calls.rmWorktree, []);
  assert.deepEqual(w.calls.kill, []);
  assert.equal(w.job(id).cleanedUp, false);
  await reconcileV2Jobs(w.deps);
  assert.deepEqual(w.calls.rmWorktree, [], "still running: still kept");
});

test("#275 the worktree goes once the commands have ended and the session has finished replying to them", async () => {
  const { w, id, child, shells, end } = await runningWorld();
  await end();
  shells.length = 0;
  w.active.add(child); // the turn OpenCode starts when the command exits
  await reconcileV2Jobs(w.deps);
  assert.deepEqual(w.calls.rmWorktree, [], "the woken turn works in that folder");
  w.active.delete(child);
  w.inboxes.set(child, [{ id: "msg_shell_done", type: "synthetic" }]); // the command's end, not yet taken up
  await reconcileV2Jobs(w.deps);
  assert.deepEqual(w.calls.rmWorktree, []);
  w.inboxes.set(child, []);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.rmWorktree.length, 1);
  assert.equal(w.calls.kill.length, 1);
  assert.equal(w.job(id).cleanedUp, true);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.rmWorktree.length, 1, "once");
});

test("#275 the list can't be read when the job ends: the worktree is kept until it can", async () => {
  const { w, id, shells, end } = await runningWorld();
  shells.length = 0;
  const read = w.deps.listRunningShells;
  w.deps.listRunningShells = async () => {
    throw new Error("opencode shell list 500");
  };
  await end();
  assert.equal(w.job(id).status, "failed");
  assert.deepEqual(w.calls.rmWorktree, []);
  w.deps.listRunningShells = read;
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.rmWorktree.length, 1);
  assert.equal(w.job(id).cleanedUp, true);
});

test("#275 uncommitted work found once the commands have ended keeps the worktree as any dirty one, and it is not retried", async () => {
  const { w, id, shells, end } = await runningWorld();
  await end();
  shells.length = 0;
  w.fail.dirty = true;
  await reconcileV2Jobs(w.deps);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.rmWorktree.length, 1);
  assert.equal(w.job(id).cleanedUp, false);
});

// ---- every ended task not cleaned up is retried until its folder is gone (no-trash design, brief B2) ----

const settleIt = async (t) => {
  await settleV2Job(t.w.job(t.id), t.w.deps);
};
// an ended task whose folder was kept because it had unsaved work
const keptDirty = async (extra = {}) => {
  const t = await endedWorld(() => []);
  t.w.deps.pathExists = () => true;
  Object.assign(t.w.deps, extra);
  t.w.fail.dirty = true;
  await settleIt(t);
  assert.equal(t.w.job(t.id).cleanedUp, false);
  t.w.calls.rmWorktree.length = 0;
  return t;
};

test("B2 a task kept for unsaved work that commits after it ended: the settle pass removes its folder and window", async () => {
  const { w, id } = await keptDirty();
  w.fail.dirty = false; // it woke up, committed, and really finished
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).cleanedUp, true);
  assert.equal(w.calls.rmWorktree.length, 1);
  assert.equal(w.calls.kill.length, 1);
});

test("B2 a folder that keeps refusing is tried again, but not at every pass", async () => {
  const { w } = await keptDirty();
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  await reconcileV2Jobs(w.deps);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.rmWorktree.length, 1);
  at(w, 12);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.calls.rmWorktree.length, 2);
});

test("B2 a folder git says is dirty is not asked of OpenCode at all (no command list read for it)", async () => {
  const { w } = await keptDirty();
  const run = w.deps.gitRun;
  w.deps.gitRun = async (args) => (args.includes("status") ? { stdout: " M a.txt\n" } : run(args));
  w.shellReads.length = 0;
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  assert.deepEqual(w.shellReads, []);
  assert.deepEqual(w.calls.rmWorktree, []);
});

for (const [what, block, unblock] of [
  ["its session is replying", (t) => t.w.active.add(t.child), (t) => t.w.active.delete(t.child)],
  ["a message waits in its inbox", (t) => t.w.inboxes.set(t.child, [{ id: "msg_x", type: "user" }]), (t) => t.w.inboxes.set(t.child, [])],
  ["a command of one of its subagents runs", (t) => { t.w.sessions.set("ses_kid", { id: "ses_kid", parentID: t.child }); t.shells.push(shell({ sessionID: "ses_kid" })); }, (t) => (t.shells.length = 0)],
  ["a subagent of it is replying", (t) => { t.w.sessions.set("ses_kid", { id: "ses_kid", parentID: t.child }); t.w.active.add("ses_kid"); }, (t) => t.w.active.delete("ses_kid")],
  ["its command list cannot be read", (t) => (t.broken.list = true), (t) => (t.broken.list = false)],
  ["its inbox cannot be read", (t) => (t.broken.inbox = true), (t) => (t.broken.inbox = false)],
  ["a process of its own is still in the folder", (t) => t.held.add(WT), (t) => t.held.clear()],
]) {
  test(`B2 the folder stays while ${what}, and goes once it does not`, async () => {
    const shells = [];
    const t = await endedWorld(() => shells);
    t.shells = shells;
    t.broken = {};
    t.held = new Set();
    const { w, id } = t;
    w.deps.pathExists = () => true;
    w.deps.heldPaths = async () => ({ supported: true, paths: t.held });
    const { listRunningShells, listInbox } = w.deps;
    w.deps.listRunningShells = async (d) => {
      if (t.broken.list) throw new Error("opencode shell list 500");
      return listRunningShells(d);
    };
    w.deps.listInbox = async (sid) => {
      if (t.broken.inbox) throw new Error("opencode inbox 500");
      return listInbox(sid);
    };
    block(t);
    await finishV2Job(w.job(id), "done", null, w.deps);
    assert.deepEqual(w.calls.rmWorktree, []);
    assert.equal(w.job(id).cleanedUp, false);
    at(w, 6);
    await reconcileV2Jobs(w.deps);
    assert.deepEqual(w.calls.rmWorktree, []);
    unblock(t);
    at(w, 12);
    await reconcileV2Jobs(w.deps);
    assert.equal(w.job(id).cleanedUp, true);
    assert.equal(w.calls.rmWorktree.length, 1);
  });
}

test("B2 the folder stays while the task's result is still being delivered, and goes once it arrived", async () => {
  const t = await endedWorld(() => []);
  const { w, id } = t;
  w.deps.pathExists = () => true;
  w.fail.synth.push("refuse", "refuse");
  await settleIt(t);
  assert.equal(w.job(id).completionDelivery, "pending");
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  assert.deepEqual(w.calls.rmWorktree, []);
  w.fail.synth.length = 0;
  await retryPendingDeliveries(w.deps);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).cleanedUp, true);
});

// a task whose unsaved work was committed since, with a window a person opened on its session
const keptWithPersonsWindow = async () => {
  const t = await keptDirty();
  t.w.fail.dirty = false;
  t.w.windows.push({ index: 40, opencodeSessionId: t.w.job(t.id).childSessionID });
  t.w.deps.getWindowOption = async (_s, i) => (i === 40 ? "user" : "job");
  return t;
};

test("B2 a kept task a person opened a window on keeps its folder for the hourly cleanup", async () => {
  const { w, id } = await keptWithPersonsWindow();
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  assert.deepEqual(w.calls.rmWorktree, []);
});

test("B2 a routine run's task is retried like any other", async () => {
  const { w, id } = await keptDirty();
  w.jobs.find((j) => j.id === id).routine = { routineId: "r1", runId: "run1" };
  w.fail.dirty = false;
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).cleanedUp, true);
});

test("B2 a stopped task whose command still runs keeps its folder until the command ends", async () => {
  const shells = [];
  const { w, id, child } = await endedWorld(() => shells);
  w.deps.pathExists = () => true;
  shells.push(shell({ sessionID: child }));
  w.sessions.get(child).outcome = undefined;
  w.active.add(child);
  assert.equal((await stopJob(id, w.deps)).ok, true);
  w.active.delete(child);
  assert.deepEqual(w.calls.rmWorktree, []);
  shells.length = 0;
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).status, "stopped");
  assert.equal(w.job(id).cleanedUp, true);
});

test("B2 a launch that never started is cleaned up once its session is proven absent; an unreadable session keeps it", async () => {
  const { w, id, child } = await endedWorld(() => []);
  w.deps.pathExists = () => true;
  Object.assign(w.jobs.find((j) => j.id === id), { status: "failed", launchState: "never_started", endReason: "never-started", cleanedUp: false, cleanupReason: "kept", completionDelivery: "delivered" });
  const read = w.deps.readSession;
  w.sessions.delete(child);
  w.deps.listInbox = async () => {
    throw new Error("opencode inbox 404");
  };
  w.deps.readSession = async () => {
    throw new Error("opencode 500");
  };
  await reconcileV2Jobs(w.deps);
  assert.deepEqual(w.calls.rmWorktree, []);
  w.deps.readSession = read;
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).cleanedUp, true);
  assert.equal(w.calls.rmWorktree.length, 1);
});

test("B2 a follow-up sent while the folder is being removed waits, then gets the folder back", async () => {
  const { w, id } = await keptDirty();
  w.fail.dirty = false;
  const exists = new Set([WT, `${WT}/.git`, REPO]);
  w.deps.pathExists = (p) => exists.has(p);
  const git = w.deps.gitRun;
  w.deps.gitRun = async (args) => {
    if (args.includes("add")) exists.add(WT).add(`${WT}/.git`);
    return git(args);
  };
  let release;
  let entered;
  const removing = new Promise((r) => (entered = r));
  w.deps.gitRemoveWorktree = async () => {
    entered();
    await new Promise((r) => (release = r));
    exists.delete(WT);
    return { removed: true };
  };
  at(w, 6);
  const pass = reconcileV2Jobs(w.deps);
  await removing;
  const follow = continueJob(id, { prompt: "one more thing", sessionID: PARENT }, w.deps);
  release();
  await pass;
  const res = await follow;
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(exists.has(WT), "put back for the new round");
});

test("B2 a folder removed by hand after its task ended: its window is closed and the record marked, no git removal", async () => {
  const { w, id } = await keptDirty();
  w.deps.env = {};
  w.deps.pathExists = (p) => p !== WT;
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).cleanedUp, true);
  assert.equal(w.calls.kill.length, 1);
  assert.deepEqual(w.calls.rmWorktree, []);
});

test("B2 a new task's worktree carries its id in git's own folder for that worktree", async () => {
  const root = await mkdtemp(joinPath(tmpdir(), "nt-mark-"));
  try {
    const run = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "pipe" });
    const repo = joinPath(root, "repo");
    run("init", "-q", repo);
    run("-C", repo, "commit", "-q", "--allow-empty", "-m", "i");
    const w = world();
    w.deps.gitAddWorktree = async ({ name }) => {
      const path = joinPath(root, `repo-${name}`);
      run("-C", repo, "worktree", "add", "-q", "-b", name, path);
      return { path, branch: name };
    };
    const id = await start(w);
    assert.equal((await readTaskMark(w.job(id).worktree))?.jobId, id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("B2 with brief 3: a cut-off round waiting to be resumed (result deferred) keeps its folder", async () => {
  const { w, id } = await endedWorld(() => []);
  w.deps.pathExists = () => true;
  Object.assign(w.jobs.find((j) => j.id === id), { status: "failed", cleanedUp: null, completionDelivery: "deferred" });
  await reconcileV2Jobs(w.deps);
  assert.deepEqual(w.calls.rmWorktree, []);
});

test("B2 a folder a process still sits in is not asked of OpenCode again (asking loads it and keeps those processes alive)", async () => {
  const held = new Set([WT]);
  const t = await endedWorld(() => []);
  const { w, id } = t;
  w.deps.pathExists = () => true;
  w.deps.heldPaths = async () => ({ supported: true, paths: held });
  await settleIt(t);
  assert.equal(w.job(id).cleanupReason, "in-use");
  w.shellReads.length = 0;
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  assert.deepEqual(w.shellReads, []);
  held.clear();
  at(w, 12);
  await reconcileV2Jobs(w.deps);
  assert.equal(w.job(id).cleanedUp, true);
});

test("B2 a leftover folder that is no checkout any more keeps its record as it is: nothing is asked or rewritten", async () => {
  const { w, id } = await keptDirty();
  w.fail.dirty = false;
  w.deps.pathExists = (p) => !p.endsWith(".git");
  w.shellReads.length = 0;
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  assert.deepEqual([w.shellReads, w.calls.rmWorktree, w.job(id).cleanupReason], [[], [], "dirty"]);
});

test("B2 a kept task with a person's window is not put to git again at every pass", async () => {
  const { w } = await keptWithPersonsWindow();
  const run = w.deps.gitRun;
  let asked = 0;
  w.deps.gitRun = async (args) => {
    if (args.includes("status")) asked++;
    return run(args);
  };
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  await reconcileV2Jobs(w.deps);
  assert.equal(asked, 1);
});

// ---- a missing folder, and a pass with nothing to do (owner review of B2) ----

// an ended task kept for unsaved work whose folder then vanished, with git still listing it (`rm -rf`)
const keptThenGone = async () => {
  const t = await keptDirty();
  t.w.deps.pathExists = (p) => p !== WT;
  t.w.deps.env = {};
  t.lists = 0;
  const run = t.w.deps.gitRun;
  t.w.deps.gitRun = async (args) => {
    if (args.includes("list") && args.includes("--porcelain")) {
      t.lists++;
      return { stdout: `worktree ${REPO}\n\nworktree ${WT}\n` };
    }
    return run(args);
  };
  return t;
};
for (const [what, breakIt] of [
  ["git still lists it", () => {}],
  ["its command list cannot be read", (t) => (t.w.deps.listRunningShells = async () => { throw new Error("opencode 500"); })],
  ["git cannot be asked", (t) => (t.w.deps.gitRun = async () => { t.lists++; throw new Error("git exited 128"); })],
]) {
  test(`B2 a missing folder that is kept because ${what} is asked about again after 5 minutes, not at every pass`, async () => {
    const t = await keptThenGone();
    breakIt(t);
    const { w, id } = t;
    let reads = 0;
    const session = w.deps.readSession;
    w.deps.readSession = async (sid) => (reads++, session(sid));
    // what one pass asks: of git (worktree lists) and of OpenCode (session reads)
    const pass = async () => {
      const before = [t.lists, reads];
      await reconcileV2Jobs(w.deps);
      return [t.lists - before[0], reads - before[1]];
    };
    at(w, 6);
    const tried = await pass();
    for (let i = 0; i < 9; i++) assert.deepEqual(await pass(), [1, 0], "only the worktree-lock check's own list, once per repository");
    assert.equal(w.job(id).cleanedUp, false);
    at(w, 12);
    assert.deepEqual(await pass(), tried);
    assert.ok(tried[0] + tried[1] > 1);
  });
}

test("B2 three tasks waiting for their commands: after the first pass, ten passes save nothing and publish nothing", async () => {
  const shells = [];
  const w = world();
  w.deps.redactText = async (t) => t;
  w.deps.listRunningShells = async () => shells;
  w.deps.pathExists = () => true;
  const ids = [];
  for (const name of ["one", "two", "three"]) {
    const id = await start(w, { name, prompt: `do ${name}` });
    const child = w.job(id).childSessionID;
    shells.push(shell({ id: `sh_${name}`, sessionID: child }));
    w.say(child, "ok");
    w.finish(child, "failed", T0 + 5);
    ids.push(id);
  }
  await reconcileV2Jobs(w.deps);
  await reconcileV2Jobs(w.deps);
  for (const id of ids) assert.deepEqual([w.job(id).status, w.job(id).cleanupReason], ["failed", "commands-running"]);
  let saves = 0;
  let published = 0;
  const { save } = w.deps;
  w.deps.save = async (j) => (saves++, save(j));
  w.deps.publish = () => published++;
  for (let i = 0; i < 10; i++) await reconcileV2Jobs(w.deps);
  assert.deepEqual([saves, published], [0, 0]);
});

// ---------------------------------------------------------------------------
// A task waits for its own commands (docs/reviews/2026-12-23-fix-design-task-waits-for-its-commands.md)
// ---------------------------------------------------------------------------

const MINUTE = 60_000;
// (a settle pass leaves a job's tail running behind it)
const settled = async (done) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 2));
  assert.ok(done(), "the job's end did not finish");
};
// A task whose first turn ended well at T0+5 with `commands` still running. `w.shells` is OpenCode's list; removing a command takes it off the
// list and wakes its session, which an interrupt puts back to idle. `w.down.list` makes the list fail (`"slow"`: it never answers).
const waitingWorld = async ({ commands = [{ id: "sh_1", command: "sleep 360; echo gate" }], say = "Waiting on the gate.", extra = {} } = {}) => {
  const w = world();
  w.shells = [];
  w.down = { list: false };
  w.removed = [];
  w.deps.redactText = async (t) => t;
  w.deps.pathExists = () => true;
  w.deps.listRunningShells = async () => {
    // (as `listRunningShells` answers a loaded OpenCode: it gives up after its time limit)
    if (w.down.list === "slow") return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })), 30));
    if (w.down.list) throw new Error("opencode shell list 500");
    return w.shells.map((s) => ({ ...s }));
  };
  w.deps.removeShell = async ({ id, sessionId }) => {
    const i = w.shells.findIndex((s) => s.id === id);
    if (i === -1) return;
    const [gone] = w.shells.splice(i, 1);
    w.removed.push(id);
    assert.equal(sessionId, gone.sessionID, "a stop says whose command it is");
    w.active.add(gone.sessionID);
  };
  w.deps.abortSession = async (sid) => {
    w.calls.abort.push(sid);
    w.active.delete(sid);
  };
  const id = await start(w, extra);
  const child = w.job(id).childSessionID;
  for (const c of commands) w.shells.push(shell({ sessionID: child, startedAt: T0, ...c }));
  w.say(child, say);
  w.finish(child, "succeeded", T0 + 5);
  w.state.now = T0 + 6;
  const at = (ms) => (w.state.now = T0 + ms);
  const pass = () => reconcileV2Jobs(w.deps);
  return { w, id, child, at, pass, job: () => w.job(id), text: () => w.calls.synth[0]?.body.text ?? "" };
};
// a foreground subagent of the task, over per the task's own timeline
const addSubagent = ({ w, child }) => {
  w.sessions.set("ses_kid", { id: "ses_kid", parentID: child });
  w.timelines.set(child, [...w.timelines.get(child), { type: "assistant", content: [{ type: "tool", state: { status: "completed", metadata: { sessionID: "ses_kid" } } }] }]);
};
const opening = 1; // the job's own opening prompt is the first thing sent to its child
// the woken task's last turn, and the pass that sees it end
const lastTurn = async (t, text, at) => {
  t.w.say(t.child, text);
  t.w.finish(t.child, "succeeded", T0 + at);
  t.at(at + 1);
  await t.pass();
  await settled(() => t.w.calls.synth.length === 1);
};

test("wait: a task whose command runs is not done; it ends with its last message once the command ended and the woken turn is over", async () => {
  const t = await waitingWorld();
  await t.pass();
  assert.equal(t.job().status, "running");
  assert.equal(t.job().commandWait.idleSince, T0 + 5);
  assert.deepEqual(t.job().commandWait.commands, [{ id: "sh_1", command: "sleep 360; echo gate", startedAt: T0 }]);
  assert.equal(t.w.calls.synth.length, 0);
  // the command ends: OpenCode puts its notice in the inbox, then runs a turn
  t.w.shells.length = 0;
  t.w.inboxes.set(t.child, [{ id: "msg_done", type: "synthetic" }]);
  t.at(6 * MINUTE);
  await t.pass();
  assert.equal(t.job().status, "running", "a notice on its way");
  t.w.inboxes.set(t.child, []);
  t.w.active.add(t.child);
  await t.pass();
  assert.equal(t.job().status, "running");
  assert.equal(t.job().commandWait, undefined, "awake again");
  t.w.say(t.child, "The gate passed.");
  t.w.finish(t.child, "succeeded", T0 + 7 * MINUTE);
  t.at(7 * MINUTE + 1);
  await t.pass();
  assert.equal(t.job().status, "done");
  assert.equal(t.job().result, "The gate passed.");
  assert.equal(t.w.calls.synth.length, 1);
  assert.doesNotMatch(t.text(), /Still running|Stopped/);
  assert.equal(t.w.removed.length, 0);
});

test("wait: waiting writes the record once, not at every pass", async () => {
  const t = await waitingWorld();
  await t.pass();
  let saves = 0;
  const { save } = t.w.deps;
  t.w.deps.save = async (j) => (saves++, save(j));
  for (let i = 0; i < 5; i++) await t.pass();
  assert.equal(saves, 0);
});

test("wait: each wake starts a new hour: three turns with a command 50 minutes each are never stopped", async () => {
  const t = await waitingWorld();
  let endedAt = 5;
  for (let round = 0; round < 3; round++) {
    t.at(endedAt + 50 * MINUTE);
    await t.pass();
    assert.equal(t.job().status, "running");
    endedAt += 50 * MINUTE;
    t.w.finish(t.child, "succeeded", T0 + endedAt); // woken, then ended again with the next check running
  }
  assert.deepEqual(t.w.removed, []);
});

test("wait: at the hour the commands are stopped and the task is told once; its next turn is the result, with the line, and the session is left idle", async () => {
  const t = await waitingWorld({ commands: [{ id: "sh_1", command: "npm run dev" }, { id: "sh_2", command: "sleep 100000" }] });
  await t.pass();
  t.at(5 + 60 * MINUTE);
  await t.pass();
  assert.equal(t.job().status, "running");
  assert.deepEqual(t.w.removed, ["sh_1", "sh_2"]);
  assert.ok(t.w.calls.abort.includes(t.child), "the turn the removal woke was interrupted");
  assert.equal(t.w.calls.send.length, opening + 1);
  const sent = t.w.calls.send.at(-1);
  assert.equal(sent.delivery, "steer");
  assert.match(sent.text, /stopped after an hour[^\n]*:\n- npm run dev\n- sleep 100000\n\nCommit your work now, say what is unverified, and don't start another long wait/);
  await t.pass();
  assert.equal(t.w.calls.send.length, opening + 1, "once");
  await lastTurn(t, "Committed; the gate is unverified.", 62 * MINUTE);
  assert.equal(t.job().status, "done");
  assert.equal(t.job().result, "Committed; the gate is unverified.");
  assert.match(t.text(), /^\[background job "[^"]+" ended\]\nIts own line: Committed; the gate is unverified\.\nStopped after waiting for it: `npm run dev` \(started 1 h 2 min before it ended\); `sleep 100000` \(started 1 h 2 min before it ended\)\n/);
  assert.equal(t.w.calls.synth.length, 1);
  assert.equal(t.job().commandsAtEnd.stopped, "wait");
  assert.equal(t.job().stopOwed, undefined);
  assert.equal(t.job().commandWait, undefined);
});

test("wait: the woken turn starting another command gets no second hour: it ends, and both are stopped and named", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.at(5 + 60 * MINUTE);
  await t.pass();
  t.w.shells.push(shell({ id: "sh_2", sessionID: t.child, startedAt: T0 + 61 * MINUTE, command: "sleep 9000" }));
  await t.pass(); // (its turn is seen running: the wake is not forgotten)
  await lastTurn(t, "Committed.", 62 * MINUTE);
  assert.equal(t.job().status, "done");
  assert.deepEqual(t.w.removed, ["sh_1", "sh_2"]);
  assert.match(t.text(), /Stopped after waiting for it: `sleep 360; echo gate`[^\n]*`sleep 9000`/);
  assert.equal(t.w.calls.send.length, opening + 1);
});

test("wait: a wake nothing answers ends the task done with its last message, as before, after five minutes", async () => {
  const t = await waitingWorld();
  await t.pass();
  // as OpenCode: the turn the removal woke is cut, and `interrupted` is then the session's last turn end
  t.w.deps.abortSession = async (sid) => {
    if (t.w.active.delete(sid)) t.w.finish(sid, "interrupted", t.w.state.now);
  };
  t.at(5 + 60 * MINUTE);
  await t.pass();
  t.w.active.delete(t.child); // the message is taken, but no turn starts
  t.at(64 * MINUTE);
  await t.pass();
  assert.equal(t.job().status, "running");
  t.at(5 + 65 * MINUTE);
  await t.pass();
  await settled(() => t.w.calls.synth.length === 1);
  assert.equal(t.job().status, "done");
  assert.equal(t.job().result, "Waiting on the gate.");
  assert.match(t.text(), /Stopped after waiting for it: `sleep 360; echo gate`/);
});

// (OpenCode cuts the turn the removal woke: `interrupted` is then the session's last turn end)
const cutTurns = (t) => {
  t.w.deps.abortSession = async (sid) => {
    if (t.w.active.delete(sid)) t.w.finish(sid, "interrupted", t.w.state.now);
  };
};
const passesUntil = async (t, minutes) => {
  for (const m of minutes) {
    t.at(5 + m * MINUTE);
    await t.pass();
  }
};

test("wait: an unread killed notice doesn't replace a wake nothing answers: the task ends done after the grace", async () => {
  const t = await waitingWorld();
  await t.pass();
  cutTurns(t);
  await passesUntil(t, [60]);
  t.w.active.delete(t.child); // the message is taken, but no turn starts
  t.w.inboxes.set(t.child, [killedNotice("sleep 360; echo gate")]);
  await passesUntil(t, [61, 62]);
  assert.equal(t.job().status, "running");
  await passesUntil(t, [65, 66]);
  await settled(() => t.w.calls.synth.length === 1);
  assert.equal(t.job().status, "done");
  assert.equal(t.job().result, "Waiting on the gate.");
  assert.match(t.text(), /Stopped after waiting for it: `sleep 360; echo gate`/);
  assert.equal(t.w.calls.send.length, opening + 1);
});

test("wait: a new killed notice after the last turn starts no other wait: the task ends with that turn's text", async () => {
  const t = await waitingWorld();
  await t.pass();
  await passesUntil(t, [60]);
  t.w.say(t.child, "Committed.");
  t.w.finish(t.child, "succeeded", T0 + 61 * MINUTE);
  t.w.inboxes.set(t.child, [killedNotice("sleep 9000")]);
  await passesUntil(t, [61.5, 63, 67]);
  await settled(() => t.w.calls.synth.length === 1);
  assert.equal(t.job().status, "done");
  assert.equal(t.job().result, "Committed.");
  assert.match(t.text(), /Stopped after waiting for it: `sleep 360; echo gate`/);
  assert.equal(t.w.calls.send.length, opening + 1);
});

test("wait: a removal that leaves the command listed is not a stop: no wake, and the task ends as before after the grace", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.w.deps.removeShell = async () => {};
  await passesUntil(t, [60, 62]);
  assert.equal(t.job().status, "running");
  await passesUntil(t, [65, 66]);
  await settled(() => t.w.calls.synth.length === 1);
  assert.equal(t.job().status, "done");
  assert.equal(t.job().result, "Waiting on the gate.");
  assert.equal(t.w.calls.send.length, opening, "never told it was stopped");
});

test("wait: a failed last turn is a failure that still carries the earlier report and the stopped line", async () => {
  const t = await waitingWorld();
  await t.pass();
  await passesUntil(t, [60]);
  t.w.finish(t.child, "failed", T0 + 61 * MINUTE);
  await passesUntil(t, [61.5]);
  await settled(() => t.w.calls.synth.length === 1);
  assert.equal(t.job().status, "failed");
  assert.equal(t.job().result, "Waiting on the gate.");
  assert.match(t.text(), /^\[background job "[^"]+" failed\]\nStopped after waiting for it: `sleep 360; echo gate`/);
  assert.match(t.text(), /\nError: The run failed\.\n\nIts last report before that:\nWaiting on the gate\.$/);
});

test("wait: a box restart during the woken turn sends no second wake and waits no other hour", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.at(5 + 60 * MINUTE);
  await t.pass();
  _resetLostRuns(); // (what the old process knew is gone; the record is what is left)
  await t.pass();
  assert.equal(t.w.calls.send.length, opening + 1);
  await lastTurn(t, "Committed.", 62 * MINUTE);
  assert.equal(t.job().status, "done");
  assert.equal(t.w.calls.send.length, opening + 1);
});

test("wait: a command of a subagent holds the task, and is stopped at the hour", async () => {
  const t = await waitingWorld({ commands: [] });
  addSubagent(t);
  t.w.shells.push(shell({ id: "sh_kid", sessionID: "ses_kid", startedAt: T0, command: "make review" }), shell({ id: "sh_other", sessionID: "ses_other", command: "theirs" }));
  await t.pass();
  assert.equal(t.job().status, "running");
  t.at(5 + 60 * MINUTE);
  await t.pass();
  await lastTurn(t, "Committed.", 62 * MINUTE);
  assert.deepEqual(t.w.removed, ["sh_kid"], "another session's command in the same folder stays");
  assert.match(t.text(), /Stopped after waiting for it: `make review`/);
  assert.ok(t.w.calls.abort.includes("ses_kid"));
});

test("wait: the task's time limit coming while it waits ends it the same way, not as out of time", async () => {
  const t = await waitingWorld();
  await t.pass();
  Object.assign(t.w.jobs[0], { ceilingMs: 30 * MINUTE, baseCeilingMs: 30 * MINUTE });
  t.at(31 * MINUTE);
  await sweepDelegateJobs(t.w.deps, { settle: false });
  await settled(() => t.w.calls.synth.length === 1);
  assert.equal(t.job().status, "done");
  assert.match(t.text(), /Stopped after waiting for it: `sleep 360; echo gate`/);
});

test("wait: a time limit while the task works stops its commands with it", async () => {
  const t = await waitingWorld();
  Object.assign(t.w.jobs[0], { ceilingMs: 30 * MINUTE, baseCeilingMs: 30 * MINUTE });
  t.w.active.add(t.child);
  t.at(31 * MINUTE);
  await sweepDelegateJobs(t.w.deps, { settle: false });
  await settled(() => t.w.calls.synth.length === 1);
  assert.equal(t.job().status, "failed");
  assert.match(t.text(), /Stopped with it: `sleep 360; echo gate`/);
  assert.deepEqual(t.w.removed, ["sh_1"]);
});

for (const [what, working] of [["waiting", false], ["working", true]]) {
  test(`wait: Stop while ${what} stops the task's commands and says so, before the result is posted`, async () => {
    const t = await waitingWorld();
    if (working) t.w.active.add(t.child);
    await t.pass();
    t.w.shells.push(shell({ id: "sh_theirs", sessionID: "ses_other" }));
    assert.equal((await stopJob(t.id, t.w.deps)).ok, true);
    assert.deepEqual(t.w.removed, ["sh_1"]);
    assert.equal(t.job().status, "stopped");
    assert.match(t.text(), /Stopped with it: `sleep 360; echo gate`/);
    assert.equal(t.w.calls.synth.length, 1);
    assert.equal(t.job().stopOwed, undefined);
    assert.equal(t.job().commandWait, undefined);
  });
}

test("wait: a failed turn ends at once and its commands are left for an hour, then stopped", async () => {
  const t = await waitingWorld();
  t.w.finish(t.child, "failed", T0 + 5);
  await t.pass();
  assert.equal(t.job().status, "failed");
  assert.equal(t.job().result, null);
  await settled(() => t.w.calls.synth.length === 1);
  assert.doesNotMatch(t.text(), /Waiting on the gate|last report/);
  assert.deepEqual(t.w.removed, []);
  t.at(59 * MINUTE);
  await t.pass();
  assert.deepEqual(t.w.removed, []);
  t.at(61 * MINUTE);
  await t.pass();
  assert.deepEqual(t.w.removed, ["sh_1"]);
  assert.equal(t.job().stopOwed, undefined);
});

test("wait: a command started after the task ended is not the task's to stop", async () => {
  const t = await waitingWorld();
  t.w.finish(t.child, "failed", T0 + 5);
  await t.pass();
  t.w.shells.push(shell({ id: "sh_later", sessionID: t.child, startedAt: T0 + 10 * MINUTE }));
  t.at(61 * MINUTE);
  await t.pass();
  assert.deepEqual(t.w.removed, ["sh_1"]);
});

test("wait: a task that was continued leaves the commands to the new round", async () => {
  const t = await waitingWorld();
  t.w.finish(t.child, "failed", T0 + 5);
  await t.pass();
  const next = await continueJob(t.id, { prompt: "carry on", sessionID: PARENT }, t.w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.job.stopOwed, undefined);
  t.at(61 * MINUTE);
  await t.pass();
  assert.deepEqual(t.w.removed, []);
  assert.equal(t.w.jobs.find((j) => j.id === t.id).stopOwed, undefined);
});

test("wait: a box restart between the end and the stop: the settle pass stops them before the result is posted", async () => {
  const t = await waitingWorld();
  await t.pass();
  const { removeShell } = t.w.deps;
  t.w.deps.removeShell = async () => {
    throw new Error("the box went down");
  };
  t.w.fail.synth.push("refuse"); // and the result did not get out either
  t.at(5 + 60 * MINUTE);
  await t.pass();
  assert.equal(t.job().status, "running", "no wake yet: its commands couldn't be stopped");
  t.at(5 + 65 * MINUTE);
  await t.pass();
  await settled(() => t.w.calls.synth.length === 1);
  assert.equal(t.job().stopOwed.why, "wait");
  t.w.deps.removeShell = removeShell;
  t.w.calls.synth.length = 0;
  _resetLostRuns();
  await retryPendingDeliveries(t.w.deps);
  assert.deepEqual(t.w.removed, ["sh_1"]);
  assert.match(t.text(), /Stopped after waiting for it: `sleep 360; echo gate`/);
  assert.equal(t.job().stopOwed, undefined);
});

for (const [what, mode] of [["fails", true], ["does not answer in time", "slow"]]) {
  test(`wait: a list that ${what} never ends the task before the hour; at the hour it ends, says it couldn't check, and the stop is tried again`, async () => {
    const t = await waitingWorld();
    await t.pass();
    t.w.down.list = mode;
    for (const m of [2, 30, 59]) {
      t.at(m * MINUTE);
      await t.pass();
      assert.equal(t.job().status, "running", `${m} min`);
    }
    assert.equal(t.job().commandWait.commands.length, 1, "what was known is kept");
    t.at(5 + 60 * MINUTE);
    await t.pass();
    await settled(() => t.w.calls.synth.length === 1);
    assert.equal(t.job().status, "done");
    assert.match(t.text(), /Couldn't check for commands still running/);
    assert.deepEqual(t.w.removed, []);
    assert.equal(t.job().stopOwed.why, "wait");
    t.w.down.list = false;
    await t.pass();
    assert.deepEqual(t.w.removed, ["sh_1"]);
    assert.equal(t.job().stopOwed, undefined);
  });
}

test("wait: a list never readable while the command ran and ended: the task carries on and ends as usual", async () => {
  const t = await waitingWorld();
  t.w.down.list = true;
  await t.pass();
  assert.equal(t.job().status, "running");
  assert.equal(t.job().commandWait.commands, null);
  t.w.shells.length = 0;
  t.w.down.list = false;
  t.w.finish(t.child, "succeeded", T0 + 2 * MINUTE);
  t.at(2 * MINUTE + 1);
  await t.pass();
  assert.equal(t.job().status, "done");
  assert.equal(t.w.calls.send.length, opening);
});

test("wait: commands that are gone without waking the task: after a second look 30 s later it is told once, and its last message is the result", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.w.shells.length = 0; // OpenCode restarted: the command died, the session was never told
  t.at(MINUTE);
  await t.pass();
  assert.equal(t.job().status, "running");
  assert.equal(t.w.calls.send.length, opening, "one look is not enough");
  t.at(MINUTE + 29_000);
  await t.pass();
  assert.equal(t.w.calls.send.length, opening);
  t.at(MINUTE + 30_000);
  await t.pass();
  assert.equal(t.w.calls.send.length, opening + 1);
  const sent = t.w.calls.send.at(-1);
  assert.equal(sent.sessionId, t.child);
  assert.equal(sent.delivery, "steer");
  assert.match(sent.messageID, /^msg_[0-9a-f]{32}$/);
  assert.match(sent.text, /- sleep 360; echo gate\n\nBefore running a command again: check for partial output/);
  await t.pass();
  assert.equal(t.w.calls.send.length, opening + 1, "once");
  assert.equal(t.job().status, "running");
  t.w.say(t.child, "Ran it again: green.");
  t.w.finish(t.child, "succeeded", T0 + 3 * MINUTE);
  t.at(3 * MINUTE + 1);
  await t.pass();
  assert.equal(t.job().status, "done");
  assert.equal(t.job().result, "Ran it again: green.");
});

test("wait: a command that still runs after 15 minutes: the task is asked once to look at it, and nothing is stopped", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.at(14 * MINUTE);
  await t.pass();
  assert.equal(t.w.calls.send.length, opening);
  t.at(16 * MINUTE);
  await t.pass();
  await t.pass();
  assert.equal(t.w.calls.send.length, opening + 1, "once");
  assert.match(t.w.calls.send.at(-1).text, /still running:\n- sleep 360; echo gate/);
  assert.equal(t.w.shells.length, 1);
  assert.equal(t.job().status, "running");
});

test("wait: the same message sent again after a crash is the same id, and 'already there' counts as sent", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.w.shells.length = 0;
  const ids = [];
  t.w.deps.sendChildPrompt = async (i) => {
    ids.push(i.messageID);
    throw Object.assign(new Error("socket hang up"), {});
  };
  for (const m of [1, 2, 3]) {
    t.at(m * MINUTE);
    await t.pass();
  }
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(t.job().status, "running", "a send that failed is tried again");
  t.w.deps.sendChildPrompt = async () => {
    throw Object.assign(new Error("already exists"), { status: 409 });
  };
  t.at(4 * MINUTE);
  await t.pass();
  assert.equal(t.job().commandWait.nudged, true);
});

test("wait: commands gone at the hour (OpenCode's own unload won): the task is still told, and the line names them", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.w.shells.length = 0;
  t.at(5 + 60 * MINUTE);
  await t.pass();
  assert.equal(t.w.calls.send.length, opening + 1);
  await lastTurn(t, "Committed.", 62 * MINUTE);
  assert.match(t.text(), /Stopped after waiting for it: `sleep 360; echo gate`/);
});

test("wait: an OpenCode restart just before the hour: the task is told and goes on, not closed as done", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.w.shells.length = 0;
  t.at(59 * MINUTE);
  await t.pass();
  t.at(61 * MINUTE);
  await t.pass();
  assert.equal(t.job().status, "running");
  assert.equal(t.w.calls.send.length, opening + 1);
  assert.match(t.w.calls.send.at(-1).text, /no longer running/);
  t.w.say(t.child, "Ran it again: green.");
  t.w.finish(t.child, "succeeded", T0 + 62 * MINUTE);
  t.at(62 * MINUTE + 1);
  await t.pass();
  assert.equal(t.job().status, "done");
  assert.equal(t.job().result, "Ran it again: green.");
});

// what OpenCode 2.6.7 leaves behind when it is stopped, read from the inboxes of real tasks: `killed` (23 Dec), or the signal and no `killed` (24 Dec)
const KILLED_FORMS = { killed: { killed: true }, SIGTERM: { signal: "SIGTERM" } };
const killedNotice = (command, how = KILLED_FORMS.killed) => ({
  id: "msg_killed", type: "synthetic", delivery: "steer",
  payload: { text: "Command was killed: the process daemon stopped", description: command, metadata: { source: "shell", shellID: "sh_1", state: "completed", ...how } },
});

for (const [form, how] of Object.entries(KILLED_FORMS)) {
  for (const [name, minute] of [["well before the hour", 10], ["just before the hour", 59]]) {
    test(`wait: a restart ${name} leaves an unread ${form} notice: the task is told and goes on`, async () => {
      const t = await waitingWorld();
      await t.pass();
      t.w.shells.length = 0;
      t.w.inboxes.set(t.child, [killedNotice("sleep 360; echo gate", how)]);
      t.at(minute * MINUTE);
      await t.pass();
      assert.equal(t.w.calls.send.length, opening, "not at the first look");
      t.at((minute + 2) * MINUTE);
      await t.pass();
      assert.equal(t.job().status, "running");
      assert.match(t.w.calls.send.at(-1).text, /- sleep 360; echo gate/);
      t.w.inboxes.set(t.child, []);
      t.w.say(t.child, "Ran it again: green.");
      t.w.finish(t.child, "succeeded", T0 + (minute + 3) * MINUTE);
      t.at((minute + 3) * MINUTE + 1);
      await t.pass();
      assert.equal(t.job().status, "done");
      assert.equal(t.job().result, "Ran it again: green.");
    });
  }

  test(`wait: a restart before any look saw the command (${form}): the notice says what the task was waiting for`, async () => {
    const t = await waitingWorld();
    t.w.shells.length = 0;
    t.w.inboxes.set(t.child, [killedNotice("sleep 360; echo gate", how)]);
    await t.pass();
    assert.equal(t.job().status, "running");
    t.at(MINUTE);
    await t.pass();
    assert.match(t.w.calls.send.at(-1).text, /- sleep 360; echo gate/);
  });

  test(`wait: a ${form} notice in a subagent's inbox tells the task nothing after its answer: it is told once`, async () => {
    const t = await waitingWorld();
    addSubagent(t);
    await t.pass();
    t.w.shells.length = 0;
    t.w.inboxes.set("ses_kid", [killedNotice("sleep 360; echo gate", how)]);
    t.at(10 * MINUTE);
    await t.pass();
    t.at(12 * MINUTE);
    await t.pass();
    assert.equal(t.w.calls.send.length, opening + 1);
    t.w.say(t.child, "Ran it again: green.");
    t.w.finish(t.child, "succeeded", T0 + 13 * MINUTE);
    for (const m of [14, 16, 18]) {
      t.at(m * MINUTE);
      await t.pass();
    }
    assert.equal(t.w.calls.send.length, opening + 1, "once");
    assert.equal(t.job().status, "done");
  });

  // a session with a subagent is asked for its inbox before the task's end is looked at: the notice must not read as "a subagent still working"
  for (const [name, noticed] of [["its own inbox", "task"], ["the inbox of a subagent that had a subagent", "kid"]]) {
    test(`wait: a task that used a subagent, a ${form} notice in ${name}: the task is told its commands are gone`, async () => {
      const t = await waitingWorld();
      addSubagent(t);
      if (noticed === "kid") {
        t.w.sessions.set("ses_grandkid", { id: "ses_grandkid", parentID: "ses_kid" });
        t.w.timelines.set("ses_kid", [{ type: "assistant", content: [{ type: "tool", state: { status: "completed", metadata: { sessionID: "ses_grandkid" } } }] }]);
      }
      await t.pass();
      t.w.shells.length = 0;
      t.w.inboxes.set(noticed === "kid" ? "ses_kid" : t.child, [killedNotice("sleep 360; echo gate", how)]);
      t.at(10 * MINUTE);
      await t.pass();
      t.at(12 * MINUTE);
      await t.pass();
      assert.equal(t.job().status, "running");
      assert.equal(t.w.calls.send.length, opening + 1);
      assert.match(t.w.calls.send.at(-1).text, /- sleep 360; echo gate/);
    });
  }
}

// outside a restart OpenCode does wake the session for such a notice: the turn starts before the box would say anything
test("wait: a command ended by SIGTERM whose turn starts is not reported as gone", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.w.shells.length = 0;
  t.w.inboxes.set(t.child, [killedNotice("sleep 360; echo gate", KILLED_FORMS.SIGTERM)]);
  t.at(10 * MINUTE);
  await t.pass();
  t.w.inboxes.set(t.child, []);
  t.w.active.add(t.child);
  t.at(12 * MINUTE);
  await t.pass();
  assert.equal(t.w.calls.send.length, opening);
  assert.equal(t.job().status, "running");
});

test("wait: a killed notice the task never reads ends it after the hour, it is not held for ever", async () => {
  const t = await waitingWorld();
  await t.pass();
  t.w.shells.length = 0;
  t.w.inboxes.set(t.child, [killedNotice("sleep 360; echo gate")]);
  t.w.deps.sendChildPrompt = async () => {}; // accepted, but no turn starts
  for (const m of [10, 12, 61, 62, 67, 68]) {
    t.at(m * MINUTE);
    await t.pass();
  }
  assert.equal(t.job().status, "done");
});

test("wait: a waiting task is not stalled after 16 minutes, and neither is one whose OpenCode can't be read", async () => {
  const t = await waitingWorld();
  t.w.deps.liveness = createJobLiveness({ now: () => t.w.state.now });
  await t.pass();
  await sweepDelegateJobs(t.w.deps, { settle: false });
  t.at(17 * MINUTE);
  await sweepDelegateJobs(t.w.deps, { settle: false });
  assert.equal(t.job().status, "running");
  const read = t.w.deps.readSession;
  t.w.deps.readSession = async () => {
    throw new Error("opencode 503");
  };
  t.at(35 * MINUTE);
  await sweepDelegateJobs(t.w.deps, { settle: false });
  assert.equal(t.job().status, "running");
  t.w.deps.readSession = read;
  // woken: its 15 minutes start now, not from before the wait
  t.w.active.add(t.child);
  await sweepDelegateJobs(t.w.deps, { settle: false });
  assert.equal(t.job().status, "running");
});

test("wait: a message to a waiting task is sent at once, into the same round", async () => {
  const t = await waitingWorld();
  await t.pass();
  const out = await deliverToTask(t.id, "also check the docs", {}, t.w.deps);
  assert.deepEqual(out, { delivery: "steer" });
  assert.equal(t.w.calls.send.at(-1).text, "also check the docs");
  assert.equal(t.w.jobs.length, 1);
  assert.equal(t.job().continueAfter, undefined);
});

test("wait: the waiting command is the task's live tool", async () => {
  const t = await waitingWorld();
  await t.pass();
  const view = createJobViews({ now: () => t.w.state.now }).viewFor(t.job());
  assert.equal(view.live.tool, "shell");
  assert.equal(view.live.target, "sleep 360; echo gate");
  assert.equal(view.live.startedAt, T0);
});

test("wait: a task that can run commands is told it is not done while one runs", () => {
  const said = /If a command you started in the background is still running when your turn ends, you are not done yet/;
  assert.match(buildJobPrompt({ prompt: "p", worktree: "/wt", branch: "b" }), said);
  assert.match(buildJobPrompt({ prompt: "p", worktree: null, readOnly: true, canRun: true }), said);
  assert.doesNotMatch(buildJobPrompt({ prompt: "p", worktree: null, readOnly: true }), said);
});

// ---- a folder that is verifiably gone is not asked about (68 records that never closed) ----

// an ended task whose folder was removed by someone else, git no longer listing it, on a box where OpenCode's command list times out
const goneAndSlow = async () => {
  const t = await keptDirty();
  t.w.deps.env = {};
  t.w.deps.pathExists = (p) => p !== WT;
  const run = t.w.deps.gitRun;
  t.w.deps.gitRun = async (args) => (args.includes("list") && args.includes("--porcelain") ? { stdout: `worktree ${REPO}\n` } : run(args));
  t.asked = [];
  t.w.deps.listRunningShells = async (dir) => {
    t.asked.push(dir);
    throw new Error("The operation was aborted");
  };
  t.w.calls.kill.length = 0;
  return t;
};

test("a finished task whose folder is gone closes without asking OpenCode about the folder, and later passes ask nothing", async () => {
  const t = await goneAndSlow();
  const { w, id } = t;
  const scratchGone = [];
  w.deps.removeTaskScratch = async (folder) => scratchGone.push(folder);
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  assert.deepEqual([t.asked, w.job(id).cleanedUp, w.calls.kill.length, w.calls.rmWorktree.length], [[], true, 1, 0]);
  assert.deepEqual(scratchGone, [WT]);
  let reads = 0;
  for (const name of ["readSession", "listChildSessions", "listInbox", "listActiveIds"]) {
    const read = w.deps[name];
    w.deps[name] = async (...a) => (reads++, read(...a));
  }
  for (let i = 1; i <= 10; i++) {
    at(w, 6 + i * 6);
    await reconcileV2Jobs(w.deps);
  }
  assert.deepEqual([t.asked, reads], [[], 0]);
});

test("a task whose folder is gone still keeps its window while a message waits in its session's inbox", async () => {
  const t = await goneAndSlow();
  t.w.inboxes.set(t.child, [{ id: "msg_x", type: "user" }]);
  at(t.w, 6);
  await reconcileV2Jobs(t.w.deps);
  assert.deepEqual([t.w.job(t.id).cleanedUp, t.w.calls.kill.length], [false, 0]);
});

for (const [what, doubt] of [
  ["its parent folder is missing too (a disk that is not mounted)", (deps) => (deps.pathExists = (p) => p !== WT && p !== "/wt")],
  ["its path cannot be read", (deps) => (deps.lstat = async () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); })],
  ["something is still at its path (a link to nowhere)", (deps) => (deps.lstat = async () => ({}))],
]) {
  test(`a task's missing folder is still asked about, and kept when that fails, while ${what}`, async () => {
    const { w, id } = await endedWorld(new Error("The operation was aborted"), { outcome: "failed" });
    w.deps.env = {};
    w.deps.pathExists = (p) => p !== WT;
    doubt(w.deps);
    await settleV2Job(w.job(id), w.deps);
    assert.ok(w.shellReads.includes(WT), "asked, as before");
    assert.deepEqual([w.job(id).cleanedUp, w.calls.kill.length, w.calls.rmWorktree.length], [false, 0, 0]);
  });
}

test("a folder that comes back is asked about again before it is removed, and a failed read keeps it", async () => {
  const t = await goneAndSlow();
  const { w, id, child } = t;
  w.inboxes.set(child, [{ id: "msg_x", type: "user" }]); // not over yet while the folder was away
  at(w, 6);
  await reconcileV2Jobs(w.deps);
  w.inboxes.set(child, []);
  w.deps.pathExists = () => true;
  w.fail.dirty = false;
  at(w, 12);
  await reconcileV2Jobs(w.deps);
  assert.deepEqual([t.asked, w.job(id).cleanedUp, w.calls.kill.length, w.calls.rmWorktree.length], [[WT], false, 0, 0]);
  w.deps.listRunningShells = async (dir) => (t.asked.push(dir), []);
  at(w, 18);
  await reconcileV2Jobs(w.deps);
  assert.deepEqual([t.asked, w.job(id).cleanedUp, w.calls.rmWorktree.length], [[WT, WT], true, 1]);
});

test("wait: Stop on a task that posts no result stops its commands at once too, not at the next pass", async () => {
  const t = await waitingWorld({ extra: { deliverResult: false } });
  await t.pass();
  assert.equal((await stopJob(t.id, t.w.deps)).ok, true);
  assert.deepEqual(t.w.removed, ["sh_1"]);
  assert.equal(t.job().stopOwed, undefined);
});

test("wait: an OpenCode restart while a resumed task waits, with every slot taken, asks for no second resume and queues nothing", async () => {
  const t = await waitingWorld();
  const resumed = [];
  t.w.deps.autoResume = async (job) => resumed.push(job.id);
  Object.assign(t.w.jobs[0], { autoResumedFrom: "round_before", origin: "delegate" }); // the box's own resume of a cut round
  for (let i = 1; i < DEFAULT_MAX_RUNNING_JOBS; i++) t.w.jobs.push({ ...structuredClone(t.w.jobs[0]), id: `full_${i}`, childSessionID: `ses_full_${i}`, launchState: "creating-elsewhere", pauseRequested: false });
  await t.pass();
  t.w.shells.length = 0; // the restart: the command died, the session keeps its ended turn and runs nothing
  for (const m of [1, 2, 3, 5, 10]) {
    t.at(m * MINUTE);
    await t.pass();
  }
  assert.equal(t.job().status, "running", "an ended turn is not a cut one");
  assert.deepEqual(resumed, []);
  assert.equal(t.w.jobs.filter((j) => j.status === "queued").length, 0);
  assert.equal(t.w.calls.send.length, opening + 1, "told once");
});

test("wait: a subagent's turn in between keeps what was waited for, and the two looks are counted anew after it", async () => {
  const t = await waitingWorld();
  addSubagent(t);
  await t.pass();
  t.w.shells.length = 0;
  t.at(MINUTE);
  await t.pass(); // first look: gone
  t.w.active.add("ses_kid");
  t.at(2 * MINUTE);
  await t.pass();
  assert.equal(t.job().commandWait.commands.length, 1);
  t.w.active.delete("ses_kid");
  t.at(3 * MINUTE);
  await t.pass();
  assert.equal(t.w.calls.send.length, opening, "one look since the subagent's turn is not enough");
  t.at(3 * MINUTE + 30_000);
  await t.pass();
  assert.equal(t.w.calls.send.length, opening + 1);
});

// ---- owner review of #323: a woken turn that is cut, and a message accepted as the hour expires ----

// OpenCode dies in the woken turn and comes back: the session is idle on the same turn end, its commands are gone
const cutWokenTurn = async ({ seen, saved = "assistant" }) => {
  const t = await waitingWorld({ say: "waiting for the run…" });
  t.resumed = [];
  t.w.deps.autoResume = async (job) => t.resumed.push(job.id);
  Object.assign(t.w.jobs[0], { origin: "delegate" });
  await t.pass();
  t.w.shells.length = 0; // the command ended: its notice woke a turn
  t.w.timelines.set(t.child, [...t.w.timelines.get(t.child), { type: saved, time: { created: T0 + 2 * MINUTE }, content: [] }]);
  t.at(2 * MINUTE);
  if (seen) {
    t.w.active.add(t.child);
    await t.pass();
    t.w.active.delete(t.child);
  }
  Object.assign(t.w.sessions.get(t.child).time, { updated: T0 + 2 * MINUTE });
  _resetLostRuns();
  return t;
};
// (a killed OpenCode does not save the turn that was running: its history then has only the command's notice)
for (const [what, how] of [["a look saw it", { seen: true }], ["no look saw it", { seen: false }], ["killed before the turn was saved", { seen: false, saved: "synthetic" }]]) {
  test(`wait: a woken turn cut by an OpenCode restart (${what}) is resumed once, never reported done`, async () => {
    const t = await cutWokenTurn(how);
    for (const m of [3, 3.5, 4, 4.5, 5, 6, 7]) {
      t.at(m * MINUTE);
      await t.pass();
    }
    await settled(() => t.resumed.length === 1);
    assert.equal(t.job().status, "failed", "the cut round");
    assert.equal(t.job().error, LOST_RUN_MESSAGE);
    assert.equal(t.w.calls.send.length, opening, "no 'commands are gone' message on top of the resume");
    assert.equal(t.w.calls.synth.length, 0, "the interim message is never posted");
    assert.deepEqual(t.resumed, [t.id]);
  });
}

test("wait: a woken turn that ends normally after a look saw it is the result", async () => {
  const t = await cutWokenTurn({ seen: true });
  t.w.say(t.child, "The gate passed.");
  t.w.finish(t.child, "succeeded", T0 + 3 * MINUTE);
  t.at(3 * MINUTE + 1);
  await t.pass();
  assert.equal(t.job().status, "done");
  assert.equal(t.job().result, "The gate passed.");
});

// a message accepted while the box is looking at the task at its hour: `after` puts the session where OpenCode has it then
const messageAtTheHour = async (after) => {
  const t = await waitingWorld();
  await t.pass();
  t.at(5 + 60 * MINUTE);
  const list = t.w.deps.listRunningShells;
  let out;
  let sent = false; // (once: a pass keeps the reader it started with)
  t.w.deps.listRunningShells = async (dir) => {
    t.w.deps.listRunningShells = list;
    const shells = await list(dir);
    if (sent) return shells;
    sent = true;
    out = await deliverToTask(t.id, "also check the docs", {}, t.w.deps);
    after(t);
    return shells;
  };
  await t.pass();
  assert.deepEqual(out, { delivery: "steer" });
  return t;
};

test("wait: a message accepted as the hour expires is not lost: the task is held, and it is answered in the one result", async () => {
  const t = await messageAtTheHour((t) => t.w.active.add(t.child));
  assert.equal(t.job().status, "running");
  assert.equal(t.job().ending, undefined, "it can take messages again");
  assert.deepEqual(t.w.removed, []);
  assert.equal(t.w.calls.synth.length, 0);
  await t.pass();
  t.w.say(t.child, "read your message");
  t.w.finish(t.child, "succeeded", T0 + 61 * MINUTE);
  t.at(61 * MINUTE + 1);
  await t.pass();
  assert.equal(t.job().status, "running", "its command still runs: a new hour");
  t.at(122 * MINUTE);
  await t.pass(); // told to commit
  await lastTurn(t, "read your message, committed", 123 * MINUTE);
  assert.equal(t.job().result, "read your message, committed");
  assert.deepEqual(t.w.removed, ["sh_1"]);
});

test("wait: a message still unread in an idle session holds the hour's end once, not for ever", async () => {
  const t = await messageAtTheHour((t) => {
    t.w.finish(t.child, "succeeded", T0 + 5); // no turn took it up
    t.w.inboxes.set(t.child, [{ id: "msg_stuck", type: "user" }]);
  });
  assert.equal(t.job().status, "running");
  t.w.active.delete(t.child);
  t.at(5 + 66 * MINUTE); // no turn took the wake either: ended as before
  await t.pass();
  t.at(5 + 67 * MINUTE);
  await t.pass();
  await settled(() => t.w.calls.synth.length === 1);
  assert.equal(t.job().status, "done");
});

// The same restart, for a permission ask (#268): the pump asks `claimSession` before trust mode or the user can see it.
test("permission right after a restart: a subagent below a job's subagent is known as the job's, and each parent is read once", async () => {
  const { w, child } = await tqTask();
  w.sessions.set("ses_kid", { id: "ses_kid", parentID: child, time: {} });
  w.sessions.set("ses_grandkid", { id: "ses_grandkid", parentID: "ses_kid", time: {} });
  w.sessions.set("ses_chatkid", { id: "ses_chatkid", parentID: PARENT, time: {} });
  const reads = [];
  const engine = createDelegateEngine({ ...w.deps, taskQuestions: w.tq, readSession: (sid) => (reads.push(sid), w.deps.readSession(sid)) });
  assert.equal(await engine.claimSession("ses_grandkid"), true);
  assert.equal(engine.ownsSession("ses_grandkid"), true, "indexed for the callers that only read the index");
  assert.equal(await engine.claimSession("ses_chatkid"), false);
  const seen = reads.length;
  assert.equal(await engine.claimSession("ses_chatkid"), false);
  assert.equal(reads.length, seen, "a chat's next ask costs no read");
  await closeTq(w);
});

test("index.mjs gives the permission pump and the status reconciler the parent-reading ownership check (production wiring)", async () => {
  const src = await readFile(new URL("./index.mjs", import.meta.url), "utf8");
  assert.match(src, /const claimUnattendedSession = async \(sid\) => agentTrials\.ownsSession\(sid\) \|\| \(await delegateEngine\.claimSession\(sid\)\);/);
  assert.equal(src.match(/ownsSession: claimUnattendedSession,/g)?.length, 2);
});

// ---------------------------------------------------------------------------
// a chat whose folder was deleted (parentFolder.mjs): moved before a child is created under it
// ---------------------------------------------------------------------------

const GONE = "/gone-worktree";

/** The parent chat sits in a deleted folder, and OpenCode refuses a child under it, as it does. `main`: the project's folder is there. */
function goneFolderWorld({ main = true } = {}) {
  const w = world();
  w.sessions.set(PARENT, { ...w.sessions.get(PARENT), directory: GONE });
  const there = (p) => p === "/" || (main && (p === REPO || p.startsWith("/wt")));
  const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  w.deps.parentFolders = {
    chatProjectOf: async () => "app",
    projectOf: async () => "app",
    projectFolders: async () => [REPO],
    lstat: async (p) => { if (!there(p)) throw missing(); },
    stat: async (p) => { if (!there(p)) throw missing(); return { isDirectory: () => true }; },
    unmountedDisks: async () => [],
    env: {},
  };
  const { createChildSession } = w.deps;
  w.deps.createChildSession = async (input) => {
    if (w.sessions.get(input.parentID)?.directory === GONE) throw httpErr(400, `Session folder ${GONE} no longer exists.`);
    return createChildSession(input);
  };
  return w;
}

const parentMoves = (w) => w.calls.move.filter((m) => m.sid === PARENT);

test("a handed-off task under a chat whose folder was deleted: the chat is moved, then the child is created and runs", async () => {
  const w = goneFolderWorld();
  const id = await start(w);
  assert.deepEqual(parentMoves(w), [{ sid: PARENT, directory: REPO }]);
  assert.equal(w.job(id).status, "running");
  assert.equal(w.calls.send.length, 1);
});

test("two tasks started at once under such a chat: one move, both start", async () => {
  const w = goneFolderWorld();
  await Promise.all([start(w), start(w, { prompt: "Write the release notes", name: "release notes" })]);
  assert.equal(parentMoves(w).length, 1);
  assert.equal(w.calls.send.length, 2);
});

test("a task under such a chat with no main folder left is refused with the reason, and nothing is created", async () => {
  const w = goneFolderWorld({ main: false });
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /\/gone-worktree no longer exists, and there is no main folder/);
  assert.equal(w.calls.create.length, 0);
  assert.equal(parentMoves(w).length, 0);
});

// ---- Never holds in a task with no named agent ------------------------------

// OpenCode's resolution of a session's rules: last match wins, `*` matches anything; no rule: allowed.
const allowed = (rules, permission, value) => {
  const re = (g) => new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, "[\\s\\S]*")}$`);
  let action = "allow";
  for (const r of rules ?? []) if (re(r.permission).test(permission) && re(r.pattern).test(value)) action = r.action;
  return action === "allow";
};
const SEND_NEVER = { ...BAL, send_external: "never" };
const NEVER_LINE = /Not allowed in this run \(the user's settings\): send messages or data[^\n]*report it instead\./;
const neverWorld = (policy, listed = []) => {
  const w = world();
  w.state.policy = policy;
  w.deps.autonomyPolicy = async () => w.state.policy;
  w.deps.projectActions = { listed: async () => listed };
  return w;
};
const trustRules = [{ permission: "*", pattern: "**", action: "allow" }];
const COMMENT = "gh issue comment 3 --body hi";

test("Never, no named agent: the session refuses the kind's commands and tools, other commands run, and the opening text says so", async () => {
  const launches = [{}, { permission: trustRules }, { permission: buildRoutineRuleset("read"), routine: { routineId: "r1", runId: "run1" } }, { agent: "build", isolation: "worktree" }];
  for (const extra of launches) {
    const w = neverWorld(SEND_NEVER);
    await start(w, extra);
    const rules = w.calls.create[0].permission;
    assert.equal(allowed(rules, "bash", COMMENT), false, JSON.stringify(extra));
    assert.equal(allowed(rules, "webhook_create", "x"), false);
    assert.match(w.calls.send[0].text, NEVER_LINE);
  }
  const w = neverWorld(SEND_NEVER);
  await start(w, { permission: trustRules });
  const rules = w.calls.create[0].permission;
  assert.equal(allowed(rules, "bash", "gh issue list"), true);
  assert.equal(allowed(rules, "bash", `cat ${HOME}/.manta-secrets/projects/ronda/KEY`), true, "a project's own key, by reference");
});

test("Never, no named agent: a command on the project's page for that kind is refused", async () => {
  const w = neverWorld(SEND_NEVER, [{ kind: "send_external", command: "scripts/post-digest.sh" }, { kind: "deploy", command: "make ship" }]);
  await start(w, { permission: trustRules });
  const rules = w.calls.create[0].permission;
  assert.equal(allowed(rules, "bash", "./scripts/post-digest.sh --now"), false);
  assert.equal(allowed(rules, "bash", "make ship"), true, "deploy is only Ask: unchanged");
});

test("nothing on Never (Ask, Tell me, Auto): the session's rules and opening text are exactly what they are with no settings read at all", async () => {
  for (const level of ["ask", "tell", "auto"]) {
    for (const extra of [{}, { permission: trustRules }]) {
      const before = world();
      await start(before, extra);
      const w = neverWorld({ ...BAL, send_external: level }, [{ kind: "send_external", command: "scripts/post-digest.sh" }]);
      const id = await start(w, extra);
      assert.deepEqual(w.calls.create[0].permission, before.calls.create[0].permission, level);
      assert.equal(w.calls.send[0].text, before.calls.send[0].text, level);
      assert.equal(w.job(id).neverRules, undefined);
    }
  }
});

const namedRoutine = { agent: "agent-dev", permission: trustRules, routine: { routineId: "r1", runId: "run1" } };

test("Never holds in a routine run that names an agent, also after a pause and resume", async () => {
  const w = neverWorld(SEND_NEVER);
  const id = await pausedJob(w, namedRoutine);
  assert.equal((await resumeJob(id, w.deps)).ok, true);
  assert.equal(w.calls.create.length, 2);
  for (const [i, created] of w.calls.create.entries()) {
    assert.equal(allowed(created.permission, "bash", COMMENT), false, `session ${i}`);
    assert.equal(allowed(created.permission, "webhook_create", "x"), false, `session ${i}`);
    assert.match(w.calls.send[i].text, NEVER_LINE);
  }
});

test("Never leaves a handed-off task to its own limits", async () => {
  const w = specialistWorld(SEND_NEVER);
  const id = await start(w, autonomyInput(w));
  assert.equal(w.job(id).neverRules, undefined);
  assert.doesNotMatch(w.calls.send[0].text, NEVER_LINE);
});

test("nothing on Never: a routine run that names an agent is exactly as with no settings read at all", async () => {
  const before = world();
  await start(before, namedRoutine);
  const w = neverWorld({ ...BAL, send_external: "ask" });
  await start(w, namedRoutine);
  assert.deepEqual(w.calls.create[0].permission, before.calls.create[0].permission);
  assert.equal(w.calls.send[0].text, before.calls.send[0].text);
});

test("Never can't be checked: nothing starts, and it says why", async () => {
  const w = neverWorld(SEND_NEVER);
  w.deps.autonomyPolicy = async () => {
    throw new Error("unreadable");
  };
  assert.deepEqual(await startJob(input(), w.deps), { ok: false, error: SETTINGS_UNREADABLE });
  const page = neverWorld(SEND_NEVER);
  page.deps.projectActions = {
    listed: async () => {
      throw new Error("EACCES");
    },
  };
  const res = await startJob(input(), page.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /Actions in this project/);
  assert.deepEqual([w.calls.create.length, page.calls.create.length, w.jobs.length, page.jobs.length], [0, 0, 0, 0]);
});

test("Never set after a plain task started: another round on its session is refused; under the same settings it runs", async () => {
  const finished = async (policy) => {
    const w = neverWorld(policy);
    const id = await start(w, { permission: trustRules });
    await finishPlain(w, id);
    return { w, id };
  };
  const tightened = await finished(BAL);
  tightened.w.state.policy = SEND_NEVER;
  assert.deepEqual(await continueJob(tightened.id, { prompt: "again", sessionID: PARENT }, tightened.w.deps), { ok: false, status: 409, error: POLICY_CHANGED });
  const same = await finished(SEND_NEVER);
  const res = await continueJob(same.id, { prompt: "again", sessionID: PARENT }, same.w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
});

test("a paused plain task resumes on a fresh session under the CURRENT Never", async () => {
  for (const [first, then] of [[BAL, SEND_NEVER], [SEND_NEVER, BAL]]) {
    const w = neverWorld(first);
    const id = await pausedJob(w, { permission: trustRules });
    w.state.policy = then;
    w.calls.create.length = w.calls.send.length = 0;
    const res = await resumeJob(id, w.deps);
    assert.equal(res.ok, true, JSON.stringify(res));
    const held = then === SEND_NEVER;
    assert.equal(allowed(w.calls.create[0].permission, "bash", COMMENT), !held);
    assert.equal(NEVER_LINE.test(w.calls.send[0].text), held);
  }
});

test("kept attached files: the read-only and Architect rulesets may open the kept folder, and nothing else under uploads", () => {
  const kept = joinPath(uploadRoot(), "proj", "kept", "1700-42");
  // OpenCode's matching: `*` is any run of characters, the last rule that matches wins.
  const verdict = (rules, permission, resource) =>
    rules.findLast((r) => [permission, "*"].includes(r.permission) && new RegExp(`^${r.pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(resource))?.action;
  for (const [who, rules] of [
    ["read-only", buildReadOnlyAgentRuleset({ home: HOME })],
    ["Architect", buildArchitectRuleset({ policy: BAL, agentDir: ARCH_DIR, home: HOME, sessionID: "ses_child1" })],
  ]) {
    assert.equal(verdict(rules, "external_directory", joinPath(kept, "*")), "allow", who);
    assert.equal(verdict(rules, "read", joinPath(kept, "clip.mp4")), "allow", who);
    assert.equal(verdict(rules, "external_directory", joinPath(uploadRoot(), "proj", "1700", "*")), "deny", who);
  }
});

// ---------------------------------------------------------------------------
// a routine's run whose project chat has no window, in a folder no workspace holds
// ---------------------------------------------------------------------------
const ROUTINE = { routineId: "routine-1", runId: "run-1" };
/** Nothing shows the parent chat and no workspace holds the folder; `openSessionChat` gives the chat a window in the agents' workspace. */
function windowlessChat(w) {
  const opened = [];
  w.windows.length = 0;
  w.deps.listProjects = async () => [{ tmuxSession: "agents", defaultCwd: "/elsewhere", windows: w.windows.map((x) => ({ ...x })) }];
  w.deps.openSessionChat = async ({ sessionId }) => {
    opened.push(sessionId);
    if (!w.windows.some((x) => x.opencodeSessionId === sessionId)) w.windows.push({ index: 1, opencodeSessionId: sessionId, paneCurrentPath: "/elsewhere" });
    return { tmuxSession: "agents", windowIndex: 1 };
  };
  return opened;
}

test("routine run: its chat has no window and no workspace holds the folder: the chat gets its window back and the run starts, reporting to that chat", async () => {
  const w = world();
  const opened = windowlessChat(w);
  const res = await startJob(input({ routine: ROUTINE }), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(opened, [PARENT]);
  assert.equal(w.job(res.job.id).parentSessionID, PARENT);
  assert.equal(w.job(res.job.id).tmuxSession, "agents");
});

test("routine run: a chat that is still shown, or a folder a workspace holds, opens nothing", async () => {
  const w = world();
  const opened = windowlessChat(w);
  w.deps.listProjects = async () => [{ tmuxSession: "proj", defaultCwd: REPO, windows: [] }];
  const res = await startJob(input({ routine: ROUTINE }), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(opened, []);
  assert.equal(w.job(res.job.id).tmuxSession, "proj");
});

test("routine run: a chat that can't be opened refuses the launch with why, and nothing is created", async () => {
  const w = world();
  windowlessChat(w);
  w.deps.openSessionChat = async () => {
    throw new Error("That conversation no longer exists.");
  };
  const res = await startJob(input({ routine: ROUTINE }), w.deps);
  assert.deepEqual(res, { ok: false, error: "Couldn't open the routine's chat: That conversation no longer exists." });
  assert.deepEqual([w.jobs.length, w.calls.create.length, w.calls.addWorktree.length], [0, 0, 0]);
});

test("a task that is not a routine run is still refused when no workspace can host it", async () => {
  const w = world();
  const opened = windowlessChat(w);
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /could not resolve the tmux session owning/);
  assert.deepEqual(opened, []);
});

test("routine run that waited in the queue: its chat's window was closed meanwhile, and it still starts", async () => {
  const { loadJobs, saveJobs } = await import("./delegate.mjs");
  await saveJobs([]);
  const w = world();
  delete w.deps.load;
  delete w.deps.save;
  const opened = windowlessChat(w);
  w.windows.push({ index: 0, opencodeSessionId: PARENT, paneCurrentPath: REPO });
  const engine = createDelegateEngine(w.deps);
  const record = async (id) => (await loadJobs()).find((j) => j.id === id);
  const { launch, ids } = await fillBox(engine);
  const queued = await launch(DEFAULT_MAX_RUNNING_JOBS, { routine: ROUTINE });
  assert.equal(queued.queued, true);
  w.windows.splice(w.windows.findIndex((x) => x.opencodeSessionId === PARENT), 1);
  assert.equal((await engine.stopJob(ids[0])).ok, true); // frees a slot: the queue starts the run
  await engine.startQueued();
  const run = await record(queued.job.id);
  assert.equal(run.status, "running", run.error ?? "");
  assert.equal(run.parentSessionID, PARENT);
  assert.deepEqual(opened, [PARENT]);
});

test("an ask's working conversation, with no window and no workspace on its folder, launches in the main conversation's workspace", async () => {
  const w = world();
  windowlessChat(w);
  const listed = await w.deps.listProjects();
  w.deps.listProjects = async () => [...listed, { tmuxSession: "shop", defaultCwd: "/elsewhere", windows: [{ index: 0, opencodeSessionId: "ses_main" }] }];
  w.deps.mainSessionOf = (sid) => (sid === PARENT ? "ses_main" : sid);
  const res = await startJob(input(), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.job(res.job.id).tmuxSession, "shop");
  assert.equal(w.job(res.job.id).parentSessionID, PARENT);
});

// ---- secret tools of handed-off tasks ----

const secretAllows = (job) => job.permission.filter((r) => SECRET_TOOLS.includes(r.permission) && r.action === "allow").map((r) => r.permission);
const handedOff = (w, extra) => start(w, { agent: "agent-dev", isolation: "worktree", specialist: true, autonomy: { load: async () => MODES.balanced, check: () => null }, ...extra });

test("a handed-off task with a shell is given the secret tools and recorded as such", async () => {
  const w = world();
  const job = w.job(await handedOff(w));
  assert.deepEqual(secretAllows(job), ["secrets_list", "secrets_provide"]);
  assert.equal(job.secretTools, true);
});

test("no secret tools without a shell, with explicit tool grants, or for a task that isn't a handed-off one", async () => {
  const noShell = [{ permission: "*", pattern: "**", action: "deny" }, { permission: "read", pattern: "**", action: "allow" }];
  for (const extra of [{ permission: noShell, secretTools: true }, { permission: [{ permission: "bash", pattern: "**", action: "allow" }] }, { readOnly: true, isolation: "none" }, { specialist: false }]) {
    const w = world();
    const job = w.job(await handedOff(w, extra));
    assert.deepEqual([secretAllows(job), job.secretTools], [[], undefined], JSON.stringify(extra));
  }
});

test("a relaunch of a task that had the secret tools keeps them though it passes its rules along", async () => {
  const w = world();
  const first = w.job(await handedOff(w));
  const again = w.job(await handedOff(w, { permission: first.basePermission, secretTools: true, name: "the next round", prompt: "Now fix the other one" }));
  assert.equal(again.secretTools, true);
  assert.deepEqual(secretAllows(again), ["secrets_list", "secrets_provide"]);
});

// ---------------------------------------------------------------------------
// the shared-knowledge test (knowledge/notesTrial.mjs): where the launch records a round
// ---------------------------------------------------------------------------

/** A world with the test on, and the row each created session already had when it was made. */
async function trialWorld({ db } = {}) {
  const w = world();
  const state = await memState();
  const file = joinPath(await mkdtemp(joinPath(tmpdir(), "notes-trial-")), "notes-trial.json");
  await writeFile(file, JSON.stringify({ id: "t1", startsAt: T0 - 1000, endsAt: T0 + 86_400_000 }));
  w.deps.notesTrial = createNotesTrial({ db: db ?? (() => state.db), now: () => w.state.now, file });
  const atCreate = [];
  const create = w.deps.createChildSession;
  w.deps.createChildSession = async (i) => {
    atCreate.push(state.db.prepare("SELECT job_id, unit, arm FROM notes_trial WHERE session_id = ?").get(i.id));
    return create(i);
  };
  const rows = () => state.db.prepare("SELECT job_id, unit, arm, session_id FROM notes_trial ORDER BY rowid").all().map((r) => ({ ...r }));
  return { w, rows, atCreate };
}

test("notes test: the row exists before the task's session is made, so a fetch racing the launch finds its group", async () => {
  const { w, atCreate } = await trialWorld();
  const id = await start(w);
  assert.equal(atCreate.length, 1);
  assert.equal(atCreate[0].job_id, id);
  assert.equal(atCreate[0].unit, id);
});

test("notes test: a follow-up round and a resume keep the task's unit and group", async () => {
  const { w, rows, atCreate } = await trialWorld();
  const id = await start(w);
  const [first] = rows();
  await finishV2Job(w.job(id), "done", null, w.deps);
  w.active.delete(w.job(id).childSessionID);
  const next = await continueJob(id, { prompt: "next round", sessionID: PARENT }, w.deps);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.deepEqual(rows().map((r) => [r.job_id, r.unit, r.arm]), [[id, id, first.arm], [next.job.id, id, first.arm]]);

  w.job(next.job.id).status = "paused";
  assert.equal((await resumeJob(next.job.id, w.deps)).ok, true);
  const resumed = rows()[1];
  assert.equal(resumed.session_id, w.job(next.job.id).childSessionID);
  assert.deepEqual([resumed.unit, resumed.arm], [id, first.arm]);
  assert.equal(atCreate.at(-1).job_id, next.job.id);
});

test("notes test: a broken test never blocks or fails a launch", async () => {
  const { w } = await trialWorld({ db: () => Promise.reject(new Error("disk full")) });
  const id = await start(w);
  assert.equal(w.job(id).launchState, "running");
});

// Files opened by their `projects/` path are for tasks whose secret tools hand out that path: started with explicit grants.
const granted = (w, extra = {}) => autonomyInput(w, { permission: [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }], ...extra });

test("secrets: a task is given its project's files at launch and on resume, worked out from the task itself (#997)", async () => {
  const w = specialistWorld();
  const asked = [];
  let files = ["projects/alpha/GH_TOKEN"];
  w.deps.projectSecretFiles = async (task) => (asked.push(task), files);
  const id = await start(w, granted(w));
  const job = w.job(id);
  const task = { workspace: job.tmuxSession, project: job.project, parentDirectory: job.parentDirectory };
  assert.deepEqual(asked, [task]);
  const allows = (file) => w.job(id).permission.some((r) => r.action === "allow" && r.permission === "bash" && r.pattern.endsWith(`/${file}`));
  assert.deepEqual(job.projectSecrets, files);
  assert.ok(allows("alpha/GH_TOKEN"));

  // the resumed session is new: the list of now
  files = ["projects/alpha/NEW_KEY"];
  w.job(id).status = "paused";
  assert.equal((await resumeJob(id, w.deps)).ok, true);
  assert.deepEqual(asked.at(-1), task);
  assert.deepEqual(w.job(id).projectSecrets, files);
  assert.ok(allows("alpha/NEW_KEY"));
  assert.ok(!allows("alpha/GH_TOKEN"));
});

test("secrets: a refused resume leaves the paused task the project files it had (#997)", async () => {
  const w = specialistWorld();
  let files = ["projects/alpha/GH_TOKEN"];
  w.deps.projectSecretFiles = async () => files;
  const id = await start(w, granted(w));
  w.job(id).status = "paused";
  files = ["projects/alpha/NEW_KEY"];
  w.fail.create = httpErr(400);
  assert.equal((await resumeJob(id, w.deps)).ok, false);
  assert.equal(w.job(id).status, "paused");
  assert.deepEqual(w.job(id).projectSecrets, ["projects/alpha/GH_TOKEN"]);
});

test("secrets: the list of a task's secret files never leaves the server (#997)", async () => {
  const [job] = await listJobs({}, { load: async () => [{ id: "j", status: "done", projectSecrets: ["projects/alpha/GH_TOKEN"] }], readAllProgress: async () => ({}) });
  assert.equal(job.id, "j");
  assert.equal("projectSecrets" in job, false);
});

test("secrets: a handed-off task is given copies, so no project file is opened to it, at launch or on resume", async () => {
  const w = specialistWorld();
  w.deps.projectSecretFiles = async () => ["projects/alpha/GH_TOKEN"];
  const id = await start(w, autonomyInput(w));
  assert.equal(w.job(id).secretTools, true);
  const opened = () => w.job(id).permission.filter((r) => r.action === "allow" && /\/projects(\/|$)/.test(r.pattern));
  assert.deepEqual([w.job(id).projectSecrets, opened()], [undefined, []]);
  w.job(id).status = "paused";
  assert.equal((await resumeJob(id, w.deps)).ok, true);
  assert.deepEqual([w.job(id).projectSecrets, opened()], [[], []]);
});

test("secrets: a refused command that used a given project file isn't reported as touching Manta's settings (#997)", async () => {
  const file = (project) => [HOME, ".manta" + "-secrets", "projects", project, "GH_TOKEN"].join("/");
  for (const [project, kinds] of [["alpha", ["merge"]], ["beta", ["protected", "merge"]]]) {
    const w = specialistWorld(BAL);
    w.deps.projectSecretFiles = async () => ["projects/alpha/GH_TOKEN"];
    const id = await start(w, granted(w, { requestedBy: "manta" }));
    const job = w.job(id);
    const command = `cat ${file(project)} && gh pr merge 12`;
    w.setMessages(job.childSessionID, msgs(job.launch.messageId, toolPart("bash", { command }, "error", "Permission denied: shell")));
    w.finish(job.childSessionID, "succeeded", T0 + 1);
    await w.engine.observeRaw(raw("session.execution.succeeded", job.childSessionID));
    assert.deepEqual(w.job(id).blockedActions.map((a) => a.kind), kinds, project);
  }
});

test("tracker launch, composed: a nearly full disk refuses with the plain fact and its own code, not as a full box", async () => {
  const c = await composed({ diskShortage: async () => ({ directory: "/", freeBytes: 0 }) });
  try {
    const out = await c.agents.trackerHost.launch(c.spec);
    assert.deepEqual([out.ok, out.code, out.error], [false, "DISK_LOW", "the disk is nearly full (less than 3 GB free)"]);
    assert.equal(c.w.jobs.length, 0);
  } finally { await c.cleanup(); }
});
