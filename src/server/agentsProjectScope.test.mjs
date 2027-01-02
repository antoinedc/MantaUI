// A project's chat, its tasks and its routines change that project only (docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md,
// brief 1). Real git repositories and the real project registry: what counts as one project is the registry's answer. Fakes for opencode and
// the delegate; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rename, rm, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";
import { createAgentsEngine } from "./agents.mjs";
import { createRequestStore } from "./requests/store.mjs";
import { createTrackerEngine } from "./tracker/engine.mjs";
import { createNotify } from "./notifyRoute.mjs";
import { decisionEntries } from "./work/pingReads.mjs";
import { createIdentityResolver, createProjectRegistry, emptyRegistry } from "./knowledge/identity.mjs";
import { createSessionMap } from "./knowledge/sessionMap.mjs";
import { openState } from "./knowledge/state.mjs";
import { saveRulesFromTool } from "./forgeRules.mjs";
import { execGitRunner } from "./knowledge/testHelpers.mjs";
import { scopeRefusal, movedRefusal, routineMarkRead, MARK_READ_BAD_IDS, SCOPE_AFTER_UPDATE, SCOPE_FOLDER_GONE, SCOPE_UNREADABLE, routineToolRefusal } from "./projectScope.mjs";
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

async function fixture({ userTurns = [], routines } = {}) {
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
  const resolver = createIdentityResolver({ git: execGitRunner(), cacheMs: 0, home, isBoxFolder: (d) => d.startsWith(join(home, ".manta")) });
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
  // where each chat started: the real map over a real state database
  const state = await openState({ path: ":memory:" });
  const sessionMap = createSessionMap({ state, registry, getSession: async (id) => world.sessions[id] ?? null, log: () => {} });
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
    ...(routines ? { routines } : {}),
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: {
      identify: (d) => registry.identify(d),
      lookup: (d) => registry.lookup(d),
      list: () => registry.list(),
      get: (s) => registry.get(s),
      remove: async (s) => (calls.removed.push(s), registry.remove(s)),
    },
    chatOrigin: sessionMap.origin,
    jobSessionState: async (sid) => (world.records.some((j) => j.childSessionID === sid && j.status === "running") ? "live" : "none"),
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => ["anthropic/claude-sonnet-5-5"],
    isUserAuthored: async (id) => userTurns.includes(id),
    syncState: { refreshNow: async () => {} },
  });
  await engine.init();
  return { base, root, home, folders, engine, world, calls, unreadable, registry, sessionMap, state, RONDA_ID, MANTAUI_ID, delegate, cleanup: () => rm(base, { recursive: true, force: true }) };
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
    assert.deepEqual(await handoff(f, { project: f.MANTAUI_ID }, gone), { ok: false, error: SCOPE_FOLDER_GONE });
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
    assert.equal(await routine(f, { id: "bbbbbbbb", sessionID: undefined }), SCOPE_AFTER_UPDATE, "tools from before the update send no session");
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

// ---- a chat's project is the one it started in ---------------------------------------------------------------------------------

/** The chat ran once (the box recorded where it started) and was then moved with opencode's move tool: only its folder changes. */
async function moved(f, to, sessionID = RONDA) {
  await f.sessionMap.observeOrigin({ type: "session.execution.started", data: { sessionID } });
  f.world.sessions[sessionID] = { ...f.world.sessions[sessionID], directory: to };
}
const started = "ronda";
const tracked = async (f, sessionID) => f.engine.trackerHost.caller("file", call(f, "tracker_file", { title: "T", why: "w" }, sessionID, { parentID: "msg_typed" }));

test("a chat moved to another project, a plain folder or home is still held to the project it started in: nothing changes", () =>
  withFixture(
    async (f) => {
      const plain = join(f.base, "plain");
      await mkdir(plain);
      earlierTask(f, f.RONDA_ID);
      const refusal = { ok: false, error: movedRefusal(started) };
      for (const to of [f.folders.mantaui, plain, f.home]) {
        f.world.sessions[RONDA] = { id: RONDA, directory: f.folders.ronda };
        await moved(f, to);
        assert.deepEqual(await handoff(f, { project: f.MANTAUI_ID }), refusal, to);
        assert.deepEqual(await handoff(f), refusal, `${to}: an unnamed handoff would run in the new folder`);
        assert.deepEqual(await handoff(f, { continueJob: "old" }), refusal, to);
        assert.equal(await f.engine.jobScopeRefusal(RONDA, "old"), movedRefusal(started), to);
        assert.equal(await f.engine.delegateScopeRefusal(RONDA), movedRefusal(started), to);
        assert.deepEqual(await tracked(f, RONDA), { refused: movedRefusal(started) }, to);
        assert.equal(await routine(f, { directory: to, done: "scheduled" }), movedRefusal(started), to);
        assert.deepEqual(await remove(f, f.MANTAUI_ID, RONDA), refusal, to);
        assert.deepEqual(await change(f, RONDA, "msg_typed"), refusal, to);
      }
      assert.equal(f.calls.startJob.length + f.calls.continueJob.length + f.calls.removed.length, 0);
    },
    { userTurns: ["msg_typed"] },
  ));

test("a move to a worktree or a second clone of the same project changes nothing", () =>
  withFixture(async (f) => {
    for (const [i, to] of [f.folders.rondaWorktree, f.folders.rondaClone].entries()) {
      f.world.sessions[RONDA] = { id: RONDA, directory: f.folders.ronda };
      await moved(f, to);
      assert.equal((await handoff(f, { title: `Own ${i}` })).ok, true, to);
      assert.equal(await f.engine.delegateScopeRefusal(RONDA), null, to);
      assert.deepEqual(await handoff(f, { project: f.MANTAUI_ID }), { ok: false, error: refusedFor(f) }, to);
    }
  }));

test("the fresh chat that replaces a moved one (handoff, clear) inherits the first project, even once its own events were seen", () =>
  withFixture(async (f) => {
    await moved(f, f.folders.mantaui);
    const next = chatIn(f, "ses_next", f.folders.mantaui);
    await f.sessionMap.observeOrigin({ type: "session.created", data: { sessionID: next } });
    await f.sessionMap.inheritOrigin(RONDA, next, f.folders.mantaui);
    assert.deepEqual(await handoff(f, {}, next), { ok: false, error: movedRefusal(started) });
    // and a second hop, this time inherited before the new chat's events
    const third = chatIn(f, "ses_third", f.folders.mantaui);
    await f.sessionMap.inheritOrigin(next, third, f.folders.mantaui);
    await f.sessionMap.observeOrigin({ type: "session.created", data: { sessionID: third } });
    assert.deepEqual(await handoff(f, {}, third), { ok: false, error: movedRefusal(started) });
    assert.equal(f.calls.startJob.length, 0);
  }));

test("a chat from before the update gets its project from the session map, else from its folder; a failed read refuses", () =>
  withFixture(async (f) => {
    // mapped to ronda when it first ran, moved since: the next message must not make the new folder its origin
    await f.sessionMap.pin({ sessionID: RONDA, directory: f.folders.ronda });
    f.world.sessions[RONDA] = { id: RONDA, directory: f.folders.mantaui };
    await f.sessionMap.pin({ sessionID: RONDA, directory: f.folders.mantaui, force: true });
    assert.equal(f.sessionMap.get(RONDA).slug, f.MANTAUI_ID, "the map itself follows the chat while nothing is captured");
    assert.deepEqual(await handoff(f), { ok: false, error: movedRefusal(started) });
    // never mapped: its folder is where it is taken to have started
    const unmapped = chatIn(f, "ses_unmapped", f.folders.mantaui);
    assert.equal((await handoff(f, {}, unmapped)).ok, true);
    f.unreadable.add(unmapped);
    assert.equal(await f.engine.jobScopeRefusal(unmapped, "old"), SCOPE_UNREADABLE);
    // where it started can't be read: refused, not taken to be where it is now
    const lost = chatIn(f, "ses_lost", f.folders.ronda);
    f.state.db.exec("DROP TABLE session_origin");
    assert.equal(await f.engine.jobScopeRefusal(lost, "old"), SCOPE_UNREADABLE);
  }));

test("Manta's own conversation keeps full reach wherever it is moved; a subagent is held where its caller started", () =>
  withFixture(async (f) => {
    await moved(f, f.folders.mantaui, LEAD);
    assert.equal((await handoff(f, { project: f.RONDA_ID }, LEAD)).ok, true);
    await moved(f, f.folders.mantaui);
    const sub = "ses_0123456789abABCDEFGHIJKLMN"; // an id opencode mints: a subagent's
    f.world.sessions[sub] = { id: sub, parentID: RONDA, directory: f.folders.mantaui };
    assert.equal(await routine(f, { sessionID: sub, directory: f.folders.mantaui }), movedRefusal(started));
  }));

test("a task is held to the project on its job record, whatever its folder", () =>
  withFixture(async (f) => {
    const task = chatIn(f, "ses_task", f.folders.mantaui);
    f.world.records.push({ id: "job_t", childSessionID: task, status: "done", project: { slug: f.RONDA_ID, name: "ronda" } });
    assert.equal(await routine(f, { sessionID: task, id: "aaaaaaaa" }), refusedFor(f, "changed"));
    assert.equal(await routine(f, { sessionID: task, id: "bbbbbbbb" }), null);
  }));

test("a task's scope is its own project, before the folder it was asked from (#997)", () =>
  withFixture(async (f) => {
    const scope = async (project) => (await f.engine.taskScope({ project, parentDirectory: f.folders.ronda })).project;
    assert.equal(await scope({ slug: f.MANTAUI_ID, name: "mantaui" }), f.MANTAUI_ID);
    assert.equal(await scope(undefined), f.RONDA_ID);
  }));

// ---- the folder moved, not the chat --------------------------------------------------------------------------------------------

/** A project with no git remote (a repository, or a plain folder): its identity IS its folder's real path. */
async function localProject(f, name, { git: isRepo }) {
  const folder = join(f.base, "work", name);
  await mkdir(folder, { recursive: true });
  if (isRepo) {
    git(folder, "init", "-q", "-b", "main");
    git(folder, "commit", "-q", "--allow-empty", "-m", `first of ${name}`); // two repositories never share a first commit
  }
  return realpath(folder);
}
/** To another disk, with a link left where it was: the same folder by every path that led to it, and a new identity. */
async function moveToAnotherDisk(f, folder) {
  const to = join(f.base, "disk2", basename(folder));
  await mkdir(join(f.base, "disk2"), { recursive: true });
  await rename(folder, to);
  await symlink(to, folder);
  return to;
}
const works = async (f, sessionID, folder) => [await f.engine.delegateScopeRefusal(sessionID), await routine(f, { sessionID, directory: folder })];
const ran = (f, sessionID) => f.sessionMap.observeOrigin({ type: "session.execution.started", data: { sessionID } });

for (const [what, isRepo] of [["a repository without a remote", true], ["a plain folder", false]]) {
  test(`${what} moved to another disk with a link left behind: its chats and their successors keep working; a real move stays refused`, () =>
    withFixture(async (f) => {
      const folder = await localProject(f, "handbook", { git: isRepo });
      const chat = chatIn(f, "ses_local", folder);
      await ran(f, chat);
      assert.deepEqual(await works(f, chat, folder), [null, null]);
      const to = await moveToAnotherDisk(f, folder);
      assert.deepEqual(await works(f, chat, folder), [null, null]);
      assert.equal(await routine(f, { sessionID: chat, directory: f.folders.mantaui }), scopeRefusal("handbook", "mantaui", "changed"));
      // the chat that replaces it, in the old spelling of the folder or the new one
      for (const [i, directory] of [folder, to].entries()) {
        const next = chatIn(f, `ses_local_next${i}`, directory);
        await f.sessionMap.inheritOrigin(chat, next, folder);
        assert.deepEqual(await works(f, next, directory), [null, null], directory);
      }
      f.world.sessions[chat] = { id: chat, directory: f.folders.mantaui }; // session_move
      assert.deepEqual(await works(f, chat, folder), [movedRefusal("handbook"), movedRefusal("handbook")]);
    }));
}

test("a chat that started in a worktree since removed works on its moved project from the project's own folder", () =>
  withFixture(async (f) => {
    const folder = await localProject(f, "handbook", { git: true });
    const worktree = join(f.base, "work", "handbook-wt");
    git(folder, "worktree", "add", "-q", "-b", "wt", worktree);
    const chat = chatIn(f, "ses_wt", worktree);
    await ran(f, chat);
    git(folder, "worktree", "remove", worktree);
    await moveToAnotherDisk(f, folder);
    f.world.sessions[chat] = { id: chat, directory: folder };
    assert.deepEqual(await works(f, chat, folder), [null, null]);
  }));

test("a chat whose folder was deleted is told so, and to start a new chat; the same chat, its folder still there, is told to try again", () =>
  withFixture(async (f) => {
    await ran(f, RONDA); // the chat ran there: the box recorded where it started
    f.unreadable.add(RONDA); // the folder is there and opencode can't answer: another try can work
    assert.equal(await f.engine.jobScopeRefusal(RONDA, "old"), SCOPE_UNREADABLE);
    f.unreadable.clear();
    await rm(f.folders.ronda, { recursive: true, force: true });
    assert.deepEqual(await handoff(f, { project: f.MANTAUI_ID }), { ok: false, error: SCOPE_FOLDER_GONE });
    assert.deepEqual(await handoff(f), { ok: false, error: SCOPE_FOLDER_GONE });
    assert.equal(await f.engine.delegateScopeRefusal(RONDA), SCOPE_FOLDER_GONE);
    assert.deepEqual(await tracked(f, RONDA), { refused: SCOPE_FOLDER_GONE });
    assert.equal(f.calls.startJob.length, 0);
  }));

test("a chat whose folder can't be read is told to try again, not that it is gone", () =>
  withFixture(async (f) => {
    const loop = join(f.base, "loop");
    await symlink(loop, loop); // stat fails with ELOOP: something is there
    assert.deepEqual(await handoff(f, { project: f.MANTAUI_ID }, chatIn(f, "ses_loop", loop)), { ok: false, error: SCOPE_UNREADABLE });
  }));

test("what is left of a removed worktree is not the chat's own project: the rule for a moved folder needs both projects to have no remote", () =>
  withFixture(async (f) => {
    const chat = chatIn(f, "ses_leftover", f.folders.rondaWorktree);
    await ran(f, chat);
    assert.deepEqual(await works(f, chat, f.folders.ronda), [null, null]);
    git(f.folders.ronda, "worktree", "remove", f.folders.rondaWorktree);
    await mkdir(join(f.folders.rondaWorktree, "node_modules"), { recursive: true });
    assert.equal(await f.engine.delegateScopeRefusal(chat), movedRefusal(started));
    assert.deepEqual(await handoff(f, {}, chat), { ok: false, error: movedRefusal(started) });
    assert.equal(f.calls.startJob.length, 0);
  }));

/** `folder` swapped for a link to `target`. */
async function swapForLink(folder, target) {
  await rename(folder, `${folder}-aside`);
  await symlink(target, folder);
}

test("a folder swapped for a link to another repository without a remote is not the chat's project: its first commit differs", () =>
  withFixture(async (f) => {
    const folder = await localProject(f, "handbook", { git: true });
    const other = await localProject(f, "diary", { git: true });
    const chat = chatIn(f, "ses_swap", folder);
    await ran(f, chat);
    await f.registry.identify(other);
    await swapForLink(folder, other);
    assert.deepEqual(await works(f, chat, folder), [movedRefusal("handbook"), movedRefusal("handbook")]);
    assert.deepEqual(await handoff(f, {}, chat), { ok: false, error: movedRefusal("handbook") });
    assert.equal(f.calls.startJob.length, 0);
  }));

test("nor is a clone with a remote, though its first commit is the same: a moved folder's project has no remote", () =>
  withFixture(async (f) => {
    const folder = await localProject(f, "handbook", { git: true });
    const chat = chatIn(f, "ses_swap_remote", folder);
    await ran(f, chat);
    const clone = join(f.base, "work", "published");
    git(f.base, "clone", "-q", folder, clone);
    git(clone, "remote", "set-url", "origin", "git@github.com:acme/published.git");
    await swapForLink(folder, clone);
    assert.deepEqual(await works(f, chat, folder), [movedRefusal("handbook"), movedRefusal("handbook")]);
  }));

// ---- records from before a folder without git was a project (#1842) ------------------------------------------------------------

/** The session map's row of that time: "no project", whatever folder the chat was in. */
async function oldNoProjectRecord(f, sessionID, directory) {
  const box = (await f.registry.identify(f.home)).slug;
  f.state.db.prepare("INSERT INTO session_project (session_id, slug, canonical_id, directory, source, captured, pinned_at) VALUES (?, ?, 'box', ?, 'backfill', 1, 0)").run(sessionID, box, directory);
  return chatIn(f, sessionID, directory);
}

test("an old \"no project\" record of a plain folder gives that folder only, to the chat and to its successor", () =>
  withFixture(async (f) => {
    const folder = await localProject(f, "handbook", { git: false });
    const chat = await oldNoProjectRecord(f, "ses_old", folder);
    const next = chatIn(f, "ses_old_next", folder);
    await f.sessionMap.inheritOrigin(chat, next, folder);
    for (const sessionID of [chat, next]) {
      assert.equal(await routine(f, { sessionID, directory: f.folders.mantaui }), scopeRefusal("handbook", "mantaui", "changed"), sessionID);
      assert.deepEqual(await forge(f, sessionID, "github.com/acme/mantaui"), { status: 403, body: { error: scopeRefusal("handbook", "mantaui", "saved") }, written: 0 }, sessionID);
      assert.deepEqual(await works(f, sessionID, folder), [null, null], sessionID);
    }
  }));

test("an old \"no project\" record of the home folder or one of Manta's own keeps full reach", () =>
  withFixture(async (f) => {
    const mantas = join(f.home, ".manta", "notes");
    await mkdir(mantas, { recursive: true });
    for (const [i, folder] of [f.home, mantas].entries()) {
      const chat = await oldNoProjectRecord(f, `ses_box${i}`, folder);
      assert.equal(await routine(f, { sessionID: chat, directory: f.folders.mantaui }), null, folder);
    }
  }));

// ---- forge rules (a saved rule starts tasks in its repository) -------------------------------------------------------------------

const RULES = "on:\n  issue.labeled:\n    label: bug\n    do: inbox\n";
function forge(f, sessionID, repo) {
  const written = new Map();
  const io = { write: async (path, data) => void written.set(path, data) };
  return saveRulesFromTool({ sessionID, repo, yaml: RULES }, { scopeOf: f.engine.forgeRulesScope, io, resolveToken: async () => null, publicBase: () => null }).then((r) => ({ ...r, written: written.size }));
}

test("a project chat, task or routine run saves forge rules for its own repository only", () =>
  withFixture(async (f) => {
    f.world.sessions.ses_run = { id: "ses_run", directory: f.folders.ronda, metadata: { manta: { internal: true, routineId: "r1", runId: "u1" } } };
    f.world.sessions.ses_task = { id: "ses_task", directory: f.folders.rondaWorktree };
    f.world.records.push({ id: "job_t", childSessionID: "ses_task", status: "running", project: { slug: f.RONDA_ID, name: "ronda" } });
    for (const sessionID of [RONDA, "ses_task", "ses_run"]) {
      const own = await forge(f, sessionID, "github.com/Acme/Ronda");
      assert.deepEqual([own.status, own.body.repo, own.written], [200, "github.com/acme/ronda", 1], sessionID);
      assert.deepEqual(await forge(f, sessionID, "github.com/acme/mantaui"), { status: 403, body: { error: refusedFor(f, "saved") }, written: 0 }, sessionID);
      assert.deepEqual(await forge(f, sessionID, "github.com/acme/unknown"), { status: 403, body: { error: scopeRefusal("ronda", "github.com/acme/unknown", "saved") }, written: 0 }, sessionID);
    }
  }));

test("forge rules: an unreadable chat or one moved out is refused; Manta's own conversation saves any repository", () =>
  withFixture(async (f) => {
    assert.deepEqual(await forge(f, "ses_nobody", "github.com/acme/ronda"), { status: 403, body: { error: SCOPE_UNREADABLE }, written: 0 });
    assert.deepEqual(await forge(f, undefined, "github.com/acme/ronda"), { status: 403, body: { error: SCOPE_AFTER_UPDATE }, written: 0 });
    await moved(f, f.folders.mantaui);
    assert.deepEqual(await forge(f, RONDA, "github.com/acme/mantaui"), { status: 403, body: { error: movedRefusal(started) }, written: 0 });
    const any = await forge(f, LEAD, "github.com/acme/unknown");
    assert.deepEqual([any.status, any.written], [200, 1]);
  }));

// ---- the tracker, from the live tool call to the store -------------------------------------------------------------------------

/** The real tracker over a store in the fixture's folder. */
function trackerOn(f) {
  const store = createRequestStore({ path: join(f.base, "tracker.sqlite") });
  const tracker = createTrackerEngine({
    requestStore: store, setup: async () => ({ labels: [], rules: [] }), capabilities: async () => [], hasSeat: async () => false, autoKick: false,
    ensureTrackerSession: async () => "ses_tracker", launch: async () => ({ ok: false }), jobById: async () => null, ask: async () => ({ ok: false }),
    setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn: () => {} }, projectChoices: f.engine.trackerHost.projectChoices,
  });
  return { tracker, close: () => (tracker.stop(), store.close()) };
}

// A task on a machine runs out of a checkout under Manta's own folder, which is no project's: its record says whose task it is.
for (const [what, recorded] of [["its record's project", true], ["the folder it was started for, when its record names no project", false]]) {
  test(`a task on a machine files into ${what}, and nowhere else`, () =>
    withFixture(async (f) => {
      const checkout = join(f.home, ".manta", "request-checkouts", "job_m");
      await mkdir(checkout, { recursive: true });
      f.world.sessions.ses_machine = { id: "ses_machine", parentID: RONDA, directory: checkout };
      // with a recorded project the folder it was started for says another one: the record wins
      const where = recorded ? { projectKey: f.RONDA_ID, parentDirectory: f.folders.mantaui } : { parentDirectory: f.folders.ronda };
      f.world.records.push({ id: "job_m", childSessionID: "ses_machine", status: "running", agent: "agent-dev", place: { on: "machine" }, executionDirectory: checkout, ...where });
      const caller = async (args) => f.engine.trackerHost.caller("file", call(f, "tracker_file", args, "ses_machine", { parentID: "msg_typed" }));
      const filer = (await caller({ title: "T", why: "w" })).caller;
      assert.equal(filer.project, f.RONDA_ID);
      assert.equal(filer.scope?.project, f.RONDA_ID);
      const { tracker, close } = trackerOn(f);
      try {
        const file = async (args) => tracker.file((await caller(args)).caller, args);
        const args = { title: "A follow-up", why: "seen while working" };
        assert.equal((await file(args)).item.project, f.RONDA_ID);
        await assert.rejects(file({ ...args, project: f.MANTAUI_ID }), { code: "NOT_ALLOWED", message: refusedFor(f, "filed") });
      } finally {
        close();
      }
    }, { userTurns: ["msg_typed"] }));
}

test("tracker_file into another project is refused from a chat, a task and a routine run; Manta's own conversation files and moves", () =>
  withFixture(async (f) => {
    const { tracker, close } = trackerOn(f);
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
      close();
    }
  }, { userTurns: ["msg_typed"] }));

test("notify: Manta's own and an agent's own conversation can notify for a project's question; another project's chat can't", () =>
  withFixture(async (f) => {
    const own = join(f.root, "dev", "home");
    await mkdir(own, { recursive: true });
    await mkdir(join(f.root, "manta", "home"), { recursive: true });
    const AGENT = chatIn(f, "ses_dev_own", own);
    const OTHER = chatIn(f, "ses_mantaui", f.folders.mantaui);
    const cards = decisionEntries({
      questions: [{ id: "sq_1", state: "open", project: f.RONDA_ID, sessionID: "ses_job", rootJobId: "job_1", askedAt: 1, questions: [{ question: "Deploy?" }] }],
      reviews: [{ jobId: "job_2", endedBlocked: true, project: f.RONDA_ID, name: "Fix", finishedAt: 2 }],
    });
    const sent = [];
    const noted = new Set();
    const notify = createNotify({
      conversationKind: async () => "human",
      projectOfSession: async (sid) => (await f.registry.identify(f.world.sessions[sid].directory))?.slug ?? null,
      reachOf: async (sid) => (await f.engine.projectScope(sid)).kind,
      openCards: async () => cards,
      isViewing: () => false,
      send: async () => {},
      sendCard: async ({ entry }) => sent.push(entry.id),
      news: { withdraw() {}, refused() {} },
      ledger: { wasNotified: (c) => noted.has(c), noteCard: (c) => noted.add(c), forgetCard: (c) => noted.delete(c), sendsInDay: () => sent.length },
      log: () => {},
    });
    for (const sessionID of [LEAD, AGENT]) {
      for (const card of ["question:sq_1", "review:job_2"]) {
        noted.clear();
        assert.equal((await notify({ message: "Waiting on you", card, sessionID })).sent, true, `${sessionID} ${card}`);
      }
    }
    noted.clear();
    for (const card of ["question:sq_1", "review:job_2"]) {
      assert.deepEqual(await notify({ message: "Waiting", card, sessionID: OTHER }), { sent: false, message: "Not sent: that card isn't an open question of this project." });
    }
    assert.equal(sent.length, 4);
  }));

// ---- routine_mark_read: the lead marks given runs read -------------------------------------------------------------------------------

/** A routines engine as `routineMarkRead` uses it: the runs it knows, and what was marked. */
function fakeRoutines() {
  const w = { runs: {}, marked: [], live: {} };
  w.engine = {
    runStates: async (ids) => ids.map((id) => (w.runs[id] ? { id, found: true, ...w.runs[id] } : { id, found: false })),
    markRead: async (ids) => (w.marked.push(...ids), { updated: ids.length }),
    runFacts: async (id) => w.live[id] ?? null,
  };
  return w;
}
const ended = (directory, over = {}) => ({ directory, ended: true, read: false, ...over });
const withRuns = (fn) => {
  const routines = fakeRoutines();
  return withFixture(async (f) => {
    const theirs = join(f.base, "work", "mantaui");
    Object.assign(routines.runs, {
      own1: ended(f.folders.ronda),
      own2: ended(f.folders.rondaWorktree),
      theirs: ended(theirs),
      mantas: ended(join(f.root, "manta", "home")),
      orphan: ended(null),
      lost: ended(join(f.base, "removed-folder")),
      seen: ended(f.folders.ronda, { read: true }),
      going: ended(f.folders.ronda, { ended: false }),
    });
    await fn(f, routines);
  }, { routines: routines.engine });
};
const markArgs = (f, routines, runIds, sessionID, over) =>
  routineMarkRead({ routines: routines.engine, agents: f.engine, input: call(f, "routine_mark_read", { runIds }, sessionID, over) });

test("routine_mark_read: Manta's own conversation marks runs of several projects, and says what it did with each id", () =>
  withRuns(async (f, w) => {
    const r = await markArgs(f, w, ["own1", "theirs", "mantas", "orphan", "seen", "going", "nope", "own1"], LEAD);
    assert.deepEqual(r, { ok: true, marked: ["own1", "theirs", "mantas", "orphan"], alreadyRead: ["seen"], notEnded: ["going"], notFound: ["nope"] });
    assert.deepEqual(w.marked, ["own1", "theirs", "mantas", "orphan"]);
  }));

test("routine_mark_read: a project's chat marks its own project's runs", () =>
  withRuns(async (f, w) => {
    const r = await markArgs(f, w, ["own1", "own2", "seen", "going", "nope"], RONDA);
    assert.deepEqual(r, { ok: true, marked: ["own1", "own2"], alreadyRead: ["seen"], notEnded: ["going"], notFound: ["nope"] });
    assert.deepEqual(w.marked, ["own1", "own2"]);
  }));

test("routine_mark_read: a project's chat is refused another project's runs, and a mixed list marks nothing", () =>
  withRuns(async (f, w) => {
    for (const runIds of [["theirs"], ["own1", "theirs"], ["own1", "mantas"], ["own1", "orphan"], ["own1", "lost"]]) {
      const r = await markArgs(f, w, runIds, RONDA);
      assert.equal(r.ok, false, runIds.join());
    }
    assert.equal((await markArgs(f, w, ["own1", "theirs"], RONDA)).error, refusedFor(f, "marked read"));
    assert.deepEqual(w.marked, []);
  }));

test("routine_mark_read: a project's chat moved to another folder is refused, with nothing marked", () =>
  withRuns(async (f, w) => {
    await moved(f, f.folders.mantaui);
    assert.deepEqual(await markArgs(f, w, ["own1", "theirs"], RONDA), { ok: false, error: movedRefusal("ronda") });
    assert.deepEqual(w.marked, []);
  }));

test("routine_mark_read: a task, a specialist, a live routine run and an agent's own conversation are refused", () =>
  withRuns(async (f, w) => {
    const task = chatIn(f, "ses_task", f.folders.ronda);
    f.world.records.push({ id: "t1", status: "running", childSessionID: task, parentDirectory: f.folders.ronda });
    const run = chatIn(f, "ses_run", f.folders.ronda);
    f.world.sessions[run].metadata = { manta: { internal: true, routineId: "rt1", runId: "live1" } };
    w.live.live1 = { sessionID: run, ended: false };
    const own = chatIn(f, "ses_own", join(f.root, "dev", "home"));
    for (const [who, session, over] of [["task", task], ["specialist", RONDA, { agent: "agent-dev" }], ["routine run", run], ["agent chat", own]]) {
      const r = await markArgs(f, w, ["own1"], session, over);
      assert.equal(r.ok, false, who);
      assert.match(r.error, /Only Manta, in a chat it leads/, who);
    }
    // a made-up call (no live tool part) and another call's ids
    assert.equal((await routineMarkRead({ routines: w.engine, agents: f.engine, input: { sessionID: LEAD, runIds: ["own1"] } })).ok, false);
    const live = call(f, "routine_mark_read", { runIds: ["own1"] }, LEAD);
    assert.equal((await routineMarkRead({ routines: w.engine, agents: f.engine, input: { ...live, runIds: ["theirs"] } })).ok, false);
    assert.deepEqual(w.marked, []);
  }));

test("routine_mark_read: \"all\", an empty list and anything that isn't a list of ids are refused", () =>
  withRuns(async (f, w) => {
    for (const runIds of ["all", ["all"], [], undefined, "own1", [""], ["own1", 7], [null], { 0: "own1" }, Array.from({ length: 51 }, (_, i) => `r${i}`)]) {
      assert.deepEqual(await markArgs(f, w, runIds, LEAD), { ok: false, error: MARK_READ_BAD_IDS }, JSON.stringify(runIds));
    }
    assert.deepEqual(w.marked, []);
  }));
