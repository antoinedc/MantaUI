// A project's chat, its tasks and its routines change that project only (docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md,
// brief 1). Real git repositories and the real project registry: what counts as one project is the registry's answer. Fakes for opencode and
// the delegate; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createAgentsEngine } from "./agents.mjs";
import { createRequestStore } from "./requests/store.mjs";
import { createTrackerEngine } from "./tracker/engine.mjs";
import { createIdentityResolver, createProjectRegistry, emptyRegistry } from "./knowledge/identity.mjs";
import { execGitRunner } from "./knowledge/testHelpers.mjs";
import { scopeRefusal, SCOPE_UNREADABLE, routineToolRefusal } from "./projectScope.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { agentProjectEngineDeps, makeAgentProjectFixture } from "./fixtures/agentProjectFixture.mjs";

const LEAD = "ses_lead"; // Manta's own conversation
const RONDA = "ses_ronda"; // a chat in Ronda's folder
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });

async function repo(path, remote) {
  await mkdir(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  git(path, "commit", "-q", "--allow-empty", "-m", "first");
  git(path, "remote", "add", "origin", remote);
  return realpath(path);
}

async function fixture({ userTurns = [] } = {}) {
  const base = await mkdtemp(join(tmpdir(), "agents-scope-"));
  const home = join(base, "home");
  const root = join(home, ".manta", "agents");
  await mkdir(root, { recursive: true });
  const { templatesDir } = await makeAgentProjectFixture(base);
  const folders = {
    ronda: await repo(join(base, "work", "ronda"), "git@github.com:acme/ronda.git"),
    mantaui: await repo(join(base, "work", "mantaui"), "git@github.com:acme/mantaui.git"),
  };
  folders.rondaWorktree = join(base, "work", "ronda-fix");
  git(folders.ronda, "worktree", "add", "-q", "-b", "fix", folders.rondaWorktree);
  folders.rondaClone = await repo(join(base, "elsewhere", "ronda-again"), "https://github.com/acme/ronda.git");
  folders.rondaLink = join(base, "ronda-link");
  await symlink(folders.ronda, folders.rondaLink);

  let doc = emptyRegistry();
  const resolver = createIdentityResolver({ git: execGitRunner(), home, isBoxFolder: (d) => d.startsWith(join(home, ".manta")) });
  const registry = createProjectRegistry({ resolver, load: async () => doc, save: async (d) => { doc = d; } });
  const RONDA_ID = (await registry.identify(folders.ronda)).slug;
  const MANTAUI_ID = (await registry.identify(folders.mantaui)).slug;

  const world = { messages: {}, records: [], sessions: { [LEAD]: { id: LEAD, directory: join(root, "manta", "home") }, [RONDA]: { id: RONDA, directory: folders.ronda } } };
  const calls = { startJob: [], continueJob: [], removed: [] };
  const unreadable = new Set();
  const delegate = {
    startJob: async (i) => (calls.startJob.push(i), { ok: true, job: { id: "new" } }),
    startJobWithApproval: async (i) => (calls.startJob.push(i), { ok: true, job: { id: "new" } }),
    continueJob: async (id, input) => (calls.continueJob.push({ id, input }), { ok: true, job: { id: "next" } }),
    loadRecords: async () => structuredClone(world.records),
    loadRecordsStrict: async () => structuredClone(world.records),
    settleSeat: async () => ({ ok: true }),
  };
  const baseDeps = agentProjectEngineDeps(world);
  const engine = createAgentsEngine({
    ...baseDeps,
    root,
    home,
    templatesDir,
    oc: {
      ...baseDeps.oc,
      readSession: async (sid) => {
        if (unreadable.has(sid)) throw new Error("opencode down");
        return baseDeps.oc.readSession(sid);
      },
      listQuestions: async () => [],
    },
    delegate,
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: {
      identify: (d) => registry.identify(d),
      lookup: (d) => registry.lookup(d),
      list: () => registry.list(),
      get: (s) => registry.get(s),
      remove: async (s) => (calls.removed.push(s), registry.remove(s)),
    },
    jobSessionState: async (sid) => (world.records.some((j) => j.childSessionID === sid && j.status === "running") ? "live" : "none"),
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => ["anthropic/claude-sonnet-5-5"],
    isUserAuthored: async (id) => userTurns.includes(id),
    syncState: { refreshNow: async () => {} },
  });
  await engine.init();
  return { base, root, home, folders, engine, world, calls, unreadable, registry, RONDA_ID, MANTAUI_ID, delegate, cleanup: () => rm(base, { recursive: true, force: true }) };
}

async function withFixture(fn, opts) {
  const f = await fixture(opts);
  try {
    await fn(f);
  } finally {
    await f.cleanup();
  }
}

let seq = 0;
/** A live tool call of the lead in `sessionID`: its running part's input is the call's own arguments. */
function call(f, tool, args, sessionID, { agent = "build", parentID } = {}) {
  const n = ++seq;
  const body = { sessionID, messageID: `msg_${n}`, callID: `call_${n}`, ...args };
  (f.world.messages[sessionID] ??= []).push({ info: { id: body.messageID, role: "assistant", agent, ...(parentID ? { parentID } : {}) }, parts: [{ type: "tool", tool, callID: body.callID, state: { status: "running", input: args } }] });
  return body;
}
const handoff = (f, over = {}, sessionID = RONDA) => f.engine.handoff(call(f, "agent_handoff", { agent: "dev", title: "Fix the send button", brief: "Fix it.", ...over }, sessionID));
const chatIn = (f, id, directory) => ((f.world.sessions[id] = { id, directory }), id);
const refusedFor = (f, done = "started") => scopeRefusal("ronda", "mantaui", done);

test("the refusal reads as agreed", () => {
  assert.equal(
    scopeRefusal("Ronda", "MantaUI", "started"),
    "This chat works on Ronda only, so nothing was started in MantaUI. If something is broken there, tell the user in one line. If they want it changed, they can ask in Manta's own conversation or in a MantaUI chat.",
  );
});

test("a project chat can't hand work to another project: nothing starts", () =>
  withFixture(async (f) => {
    const r = await handoff(f, { project: f.MANTAUI_ID });
    assert.deepEqual(r, { ok: false, error: refusedFor(f) });
    assert.equal(f.calls.startJob.length, 0);
  }));

test("an id the box doesn't know (its own project's name, a typo) is answered as unknown, not as another project", () =>
  withFixture(async (f) => {
    assert.deepEqual(await handoff(f, { project: "ronda" }), { ok: false, error: "No project with that id; call agent_projects and use an id from its list" });
    assert.equal(f.calls.startJob.length, 0);
  }));

test("its own project, named or not, still starts; Manta's own conversation hands off anywhere", () =>
  withFixture(async (f) => {
    assert.equal((await handoff(f)).ok, true);
    assert.equal((await handoff(f, { project: f.RONDA_ID, title: "Second" })).ok, true);
    assert.equal((await handoff(f, { project: f.MANTAUI_ID, title: "Third" }, LEAD)).ok, true);
    assert.deepEqual(f.calls.startJob.map((j) => j.parentDirectory), [f.folders.ronda, f.folders.ronda, f.folders.mantaui]);
  }));

test("a symlinked folder, a second clone and a worktree are the same project", () =>
  withFixture(async (f) => {
    for (const [i, folder] of [f.folders.rondaLink, f.folders.rondaClone, f.folders.rondaWorktree].entries()) {
      const chat = chatIn(f, `ses_same${i}`, folder);
      assert.equal((await handoff(f, { project: f.RONDA_ID, title: `Own ${i}` }, chat)).ok, true, folder);
      assert.deepEqual(await handoff(f, { project: f.MANTAUI_ID }, chat), { ok: false, error: refusedFor(f) }, folder);
    }
    assert.equal(f.calls.startJob.length, 3);
  }));

test("a chat whose project can't be told is refused, not given full reach", () =>
  withFixture(async (f) => {
    const gone = chatIn(f, "ses_gone", join(f.base, "removed-folder"));
    assert.deepEqual(await handoff(f, { project: f.MANTAUI_ID }, gone), { ok: false, error: SCOPE_UNREADABLE });
    assert.equal(await f.engine.jobScopeRefusal("ses_nobody", "j1"), SCOPE_UNREADABLE);
    f.unreadable.add(RONDA);
    assert.equal((await handoff(f, { project: f.MANTAUI_ID })).ok, false);
    assert.equal(f.calls.startJob.length, 0);
  }));

const earlierTask = (f, project, over = {}) =>
  f.world.records.push({ id: "old", status: "done", agent: "agent-dev", requestedBy: "manta", parentSessionID: RONDA, project: { slug: project, name: project }, parentDirectory: f.folders.ronda, isolation: "worktree", ...over });

test("a fix round of an earlier task in another project is refused, by handoff and by delegate_send", () =>
  withFixture(async (f) => {
    earlierTask(f, f.MANTAUI_ID);
    assert.deepEqual(await handoff(f, { continueJob: "old" }), { ok: false, error: refusedFor(f) });
    assert.equal(await f.engine.jobScopeRefusal(RONDA, "old"), refusedFor(f));
    assert.equal(f.calls.continueJob.length, 0);
    assert.equal(await f.engine.jobScopeRefusal(LEAD, "old"), null, "Manta's own conversation keeps full reach");
  }));

test("a fix round of its own task still goes", () =>
  withFixture(async (f) => {
    earlierTask(f, f.RONDA_ID);
    assert.equal(await f.engine.jobScopeRefusal(RONDA, "old"), null);
    assert.equal((await handoff(f, { continueJob: "old" })).ok, true);
    assert.equal(f.calls.continueJob.length, 1);
  }));

const remove = (f, project, sessionID) => f.engine.projectRemove(call(f, "project_remove", { project }, sessionID));

test("a project chat can't remove another project; Manta's own conversation can", () =>
  withFixture(async (f) => {
    assert.deepEqual(await remove(f, f.MANTAUI_ID, RONDA), { ok: false, error: refusedFor(f, "removed") });
    assert.deepEqual(f.calls.removed, []);
    assert.equal((await remove(f, f.MANTAUI_ID, LEAD)).ok, true);
    assert.deepEqual(f.calls.removed, [f.MANTAUI_ID]);
  }));

const projects = (f, sessionID) => f.engine.chatProjects(call(f, "agent_projects", {}, sessionID));

test("agent_projects lists a project chat its own project only, Manta's conversation all of them", () =>
  withFixture(async (f) => {
    const own = await projects(f, RONDA);
    assert.deepEqual(own.projects.map((p) => p.id), [f.RONDA_ID]);
    assert.equal(own.total, 1);
    assert.deepEqual((await projects(f, LEAD)).projects.map((p) => p.id).sort(), [f.MANTAUI_ID, f.RONDA_ID].sort());
  }));

const change = (f, sessionID, parentID) => f.engine.change(call(f, "agent_change", { action: "update", agent: "dev", draft: { description: "Writes code." } }, sessionID, { parentID }));
const AGENT_TURN = "This chat works on ronda only, and an agent is shared by every project, so it is changed here only when the user asks for it in the message being answered. Nothing was changed. Tell the user in one line; they can ask here or in Manta's own conversation.";

test("agent_change from a project chat needs a turn the user typed", () =>
  withFixture(
    async (f) => {
      assert.deepEqual(await change(f, RONDA, "msg_task_result"), { ok: false, error: AGENT_TURN });
      assert.notEqual((await change(f, RONDA, "msg_typed")).error, AGENT_TURN);
      assert.notEqual((await change(f, LEAD, "msg_task_result")).error, AGENT_TURN);
    },
    { userTurns: ["msg_typed"] },
  ));

// ---- routines ------------------------------------------------------------------------------------------------------------------

const routine = (f, over) => routineToolRefusal({ routines: { list: async () => [{ id: "aaaaaaaa", directory: f.folders.mantaui }, { id: "bbbbbbbb", directory: f.folders.ronda }] }, refusalOf: f.engine.routineScopeRefusal, sessionID: RONDA, done: "changed", ...over });

test("a routine tool call for another project's folder is refused; its own, and Manta's conversation, go through", () =>
  withFixture(async (f) => {
    assert.equal(await routine(f, { directory: f.folders.mantaui, done: "scheduled" }), refusedFor(f, "scheduled"));
    assert.equal(await routine(f, { id: "aaaaaaaa" }), refusedFor(f, "changed"), "an existing routine of another project");
    assert.equal(await routine(f, { id: "bbbbbbbb", directory: f.folders.mantaui }), refusedFor(f, "changed"), "moving its own routine out");
    assert.equal(await routine(f, { directory: f.folders.rondaWorktree }), null);
    assert.equal(await routine(f, { id: "bbbbbbbb" }), null);
    assert.equal(await routine(f, { id: "aaaaaaaa", sessionID: LEAD }), null);
    assert.equal(await routine(f, { id: "bbbbbbbb", sessionID: undefined }), SCOPE_UNREADABLE);
  }));

test("a routine of Manta's own folders (the team check-up) is Manta's: a project chat can't change it", () =>
  withFixture(async (f) => {
    const routines = { list: async () => [{ id: "cccccccc", directory: f.home }] };
    assert.equal(await routine(f, { routines, id: "cccccccc", done: "removed" }), scopeRefusal("ronda", "Manta", "removed"));
    assert.equal(await routine(f, { routines, id: "cccccccc", sessionID: LEAD }), null);
  }));

test("a project's task and routine run are held to their project too", () =>
  withFixture(async (f) => {
    const run = "ses_run";
    f.world.sessions[run] = { id: run, directory: f.folders.ronda, metadata: { manta: { internal: true, routineId: "r1", runId: "u1" } } };
    const task = chatIn(f, "ses_task", f.folders.rondaWorktree);
    for (const sessionID of [run, task]) assert.equal(await routine(f, { sessionID, id: "aaaaaaaa" }), refusedFor(f, "changed"), sessionID);
  }));

// ---- the tracker, from the live tool call to the store -------------------------------------------------------------------------

test("tracker_file into another project is refused from a chat, a task and a routine run; Manta's own conversation files and moves", () =>
  withFixture(async (f) => {
    const store = createRequestStore({ path: join(f.base, "tracker.sqlite") });
    const tracker = createTrackerEngine({
      requestStore: store, setup: async () => ({ labels: [], rules: [] }), capabilities: async () => [], hasSeat: async () => false, autoKick: false,
      ensureTrackerSession: async () => "ses_tracker", launch: async () => ({ ok: false }), jobById: async () => null, ask: async () => ({ ok: false }),
      setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn: () => {} }, projectChoices: f.engine.trackerHost.projectChoices,
    });
    try {
      f.world.sessions.ses_task = { id: "ses_task", parentID: RONDA, directory: join(f.base, "gone-worktree") };
      f.world.records.push({ id: "job_t", childSessionID: "ses_task", status: "running", agent: "agent-dev", project: { slug: f.RONDA_ID, name: "ronda" } });
      f.world.sessions.ses_run = { id: "ses_run", directory: f.folders.ronda, metadata: { manta: { internal: true, routineId: "r1", runId: "u1" } } };
      const file = async (sessionID, args) => tracker.file((await f.engine.trackerHost.caller("file", call(f, "tracker_file", args, sessionID, { parentID: "msg_typed" }))).caller, args);
      const args = { title: "The send button does nothing", why: "seen while working", project: f.MANTAUI_ID };
      for (const sessionID of [RONDA, "ses_task", "ses_run"]) {
        await assert.rejects(file(sessionID, args), { code: "NOT_ALLOWED", message: refusedFor(f, "filed") }, sessionID);
      }
      assert.equal((await file("ses_task", { ...args, project: undefined })).item.project, f.RONDA_ID, "a task files in its own project");
      const filed = await file(LEAD, args);
      assert.equal(filed.item.project, f.MANTAUI_ID);
      const move = { item: filed.item.id, project: f.RONDA_ID };
      const caller = (await f.engine.trackerHost.caller("set", call(f, "tracker_set", move, LEAD, { parentID: "msg_typed" }))).caller;
      assert.equal((await tracker.set(caller, move)).item.project, f.RONDA_ID, "and moves between projects");
    } finally {
      tracker.stop();
      store.close();
    }
  }, { userTurns: ["msg_typed"] }));
