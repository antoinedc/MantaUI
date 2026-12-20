// `project_remove`: Manta, in a chat it leads, takes a project out of the box's project list. The folder, the repository and the tracker items
// stay; it is refused while a task runs in the project, for Manta's own folders, and for anyone but the lead. A real project registry over real
// folders (a stored document, no git needed: a folder outside any repository is a project of its own); fakes for opencode and the delegate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentsEngine, PROJECT_REMOVE_BOX, PROJECT_REMOVE_NOT_LEAD } from "./agents.mjs";
import { createIdentityResolver, createProjectRegistry, emptyRegistry } from "./knowledge/identity.mjs";
import { execGitRunner } from "./knowledge/testHelpers.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { agentProjectEngineDeps, makeAgentProjectFixture } from "./fixtures/agentProjectFixture.mjs";

const LEAD_SES = "ses_lead"; // Manta's own conversation
const CHAT_SES = "ses_chat"; // an ordinary chat in a project folder

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "agents-project-remove-"));
  const home = join(base, "home");
  const root = join(home, ".manta", "agents");
  await mkdir(root, { recursive: true });
  const { templatesDir } = await makeAgentProjectFixture(base, { canonicalFolders: true });
  const real = async (name) => { const p = join(base, "folders", name); await mkdir(p, { recursive: true }); return realpath(p); };
  const [handbook, recipes] = [await real("handbook"), await real("recipes")];
  const boxHome = await real("box-home");
  let doc = emptyRegistry();
  const saves = [];
  const registry = createProjectRegistry({
    resolver: createIdentityResolver({ git: execGitRunner(), cacheMs: 0, home: boxHome }),
    load: async () => doc,
    save: async (d, message) => { saves.push(message); doc = JSON.parse(JSON.stringify(d)); },
  });
  const [a, b, box] = [await registry.identify(handbook), await registry.identify(recipes), await registry.identify(boxHome)];
  const world = {
    messages: {},
    sessions: { [LEAD_SES]: { id: LEAD_SES, directory: join(root, "manta", "home") }, [CHAT_SES]: { id: CHAT_SES, directory: handbook } },
    records: [],
  };
  const delegate = {
    loadRecords: async () => world.records.map((j) => structuredClone(j)),
    loadRecordsStrict: async () => world.records.map((j) => structuredClone(j)),
    settleSeat: async () => ({ ok: true }),
  };
  const baseDeps = agentProjectEngineDeps(world);
  const engine = createAgentsEngine({
    ...baseDeps, root, home, templatesDir, delegate,
    oc: { ...baseDeps.oc, listQuestions: async () => [] },
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: { identify: (d) => registry.identify(d), lookup: (d) => registry.lookup(d), list: () => registry.list(), get: (s) => registry.get(s), remove: (s) => registry.remove(s) },
    jobSessionState: async () => "none",
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => ["anthropic/claude-sonnet-5-5"],
    syncState: { refreshNow: async () => {} },
  });
  await engine.init();
  return { base, engine, world, registry, saves, saved: () => JSON.parse(JSON.stringify(doc)), handbook, recipes, boxHome, a: a.slug, b: b.slug, box: box.slug, cleanup: () => rm(base, { recursive: true, force: true }) };
}

let seq = 0;
/** A `project_remove` call in `sessionID` by the assistant `agent`, with its live tool part in the transcript (its input is the call's own). */
function call(f, project, sessionID = LEAD_SES, agent = "build") {
  const n = ++seq;
  const body = { sessionID, messageID: `msg_${n}`, callID: `call_${n}`, project };
  (f.world.messages[sessionID] ??= []).push({ info: { id: body.messageID, role: "assistant", agent }, parts: [{ type: "tool", tool: "project_remove", callID: body.callID, state: { status: "running", input: { project } } }] });
  return body;
}
const slugs = async (f) => (await f.registry.list()).map((p) => p.slug).sort();

test("the lead removes a project from the list: the folder stays, nothing else in the list changes, the sentence says what was kept", async () => {
  const f = await fixture();
  try {
    const r = await f.engine.projectRemove(call(f, f.a));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.project, f.a);
    assert.match(r.kept, /folder, the git repository and the project's tracker items were not touched/);
    assert.deepEqual(await slugs(f), [f.b, f.box].sort());
    assert.equal(await f.registry.get(f.a), null);
    assert.ok((await stat(f.handbook)).isDirectory(), "the folder is still there");
    assert.deepEqual(f.saves.at(-1), `Remove project ${f.a}`);
    // it is gone: a second removal says there is no such project
    const again = await f.engine.projectRemove(call(f, f.a));
    assert.deepEqual([again.ok, again.error], [false, "No project with that id; call agent_projects and use an id from its list"]);
  } finally {
    await f.cleanup();
  }
});

test("a removed project stays removed through the reads that run by themselves (Fleet with a finished task in its folder, the project list's own refresh); a conversation the user opens in its folder lists it again", async () => {
  const f = await fixture();
  try {
    const at = Date.now();
    f.world.records.push({ id: "done1", rootJobId: "done1", name: "fix the table", agent: "agent-dev", agentName: "Dev", specialist: true, parentSessionID: CHAT_SES, parentDirectory: f.handbook, status: "done", isolation: "worktree", createdAt: at - 3600_000, finishedAt: at - 1800_000, result: "Done.", error: null, attempt: 1 });
    assert.equal((await f.engine.projectRemove(call(f, f.a))).ok, true);
    // the remove itself asks Fleet to refresh, and the page reads the task's folder: neither lists the project again
    const fleet = await f.engine.fleetTasks();
    assert.deepEqual(await slugs(f), [f.b, f.box].sort(), "still gone after a Fleet read");
    assert.equal(fleet.projects.some((p) => p.slug === f.a), false, "the page doesn't show it");
    assert.equal(await f.registry.identify(f.handbook), null, "a background lookup of the folder says: no project");
    assert.equal(await f.registry.lookup(f.handbook), null);
    // the removal outlives a restart: a registry loaded from the saved document still has it gone
    const again = createProjectRegistry({ resolver: createIdentityResolver({ git: execGitRunner(), cacheMs: 0, home: f.boxHome }), load: async () => f.saved(), save: async () => {} });
    assert.equal(await again.identify(f.handbook), null);
    // the user opens a conversation in that folder: it is listed again, under the same id
    assert.equal((await f.registry.identify(f.handbook, { userOpened: true })).slug, f.a);
    assert.deepEqual(await slugs(f), [f.a, f.b, f.box].sort());
    assert.equal((await f.registry.identify(f.handbook)).slug, f.a, "and background reads see it again");
  } finally {
    await f.cleanup();
  }
});

test("a project with a task running, queued or paused is refused and stays listed; once the task has ended it goes", async () => {
  const f = await fixture();
  try {
    f.world.records.push({ id: "job1", status: "running", title: "Fix the table", project: { slug: f.a, name: "handbook" }, parentDirectory: f.handbook });
    const r = await f.engine.projectRemove(call(f, f.a));
    assert.equal(r.ok, false);
    assert.match(r.error, /^A task is still running in handbook \("Fix the table"\)\. Stop or wait for it, then remove the project$/);
    for (const status of ["queued", "paused"]) {
      f.world.records[0].status = status;
      assert.equal((await f.engine.projectRemove(call(f, f.a))).ok, false, status);
    }
    // a task of another project doesn't block this one, and one found only by its folder counts too
    f.world.records.push({ id: "job2", status: "running", title: "Other", project: { slug: f.b, name: "recipes" }, parentDirectory: f.recipes });
    f.world.records[0] = { id: "job1", status: "running", title: "By folder", parentDirectory: f.handbook };
    assert.equal((await f.engine.projectRemove(call(f, f.a))).ok, false, "a task with no project field, in the project's folder");
    assert.deepEqual(await slugs(f), [f.a, f.b, f.box].sort(), "nothing was removed");
    f.world.records[0].status = "done";
    assert.equal((await f.engine.projectRemove(call(f, f.a))).ok, true);
    assert.deepEqual(await slugs(f), [f.b, f.box].sort());
  } finally {
    await f.cleanup();
  }
});

test("Manta's own folders (the Box project) can't be removed, and it stays listed", async () => {
  const f = await fixture();
  try {
    const r = await f.engine.projectRemove(call(f, f.box));
    assert.deepEqual([r.ok, r.error], [false, PROJECT_REMOVE_BOX]);
    assert.ok((await slugs(f)).includes(f.box));
  } finally {
    await f.cleanup();
  }
});

test("only the lead, in a chat it leads: another assistant, a made-up call and an unknown id are refused and nothing is removed", async () => {
  const f = await fixture();
  try {
    // the assistant of a project chat that isn't the lead's own (a team agent @-mentioned there)
    assert.deepEqual([(await f.engine.projectRemove(call(f, f.a, CHAT_SES, "agent-dev"))).error], [PROJECT_REMOVE_NOT_LEAD]);
    // a call with no live tool part, and one whose argument differs from the part's
    const made = { sessionID: LEAD_SES, messageID: "msg_made_up", callID: "call_made_up", project: f.a };
    assert.equal((await f.engine.projectRemove(made)).ok, false);
    const live = call(f, f.b);
    assert.equal((await f.engine.projectRemove({ ...live, project: f.a })).ok, false, "the project must be the one the call names");
    assert.equal((await f.engine.projectRemove(call(f, "nope-0000000000"))).ok, false);
    assert.equal((await f.engine.projectRemove(call(f, "../etc"))).ok, false);
    assert.deepEqual(await slugs(f), [f.a, f.b, f.box].sort());
  } finally {
    await f.cleanup();
  }
});
